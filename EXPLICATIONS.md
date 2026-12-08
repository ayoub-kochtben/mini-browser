# Mini Browser — ce qui a été demandé et comment c'est fait

Ce document reprend **chaque point demandé** et explique le mécanisme qui le
réalise, avec le fichier et la fonction correspondants. Le `README.md` explique
comment *utiliser* l'outil ; celui-ci explique comment il *fonctionne*.

---

## Vue d'ensemble

Une seule application Electron. Le processus principal (Node) héberge le moteur,
la fenêtre affiche le navigateur et les panneaux.

```
                     ┌──────────────── processus principal (Node) ─────────────────┐
  fenêtre Electron   │                                                             │
  ┌──────────────┐   │   proxy.js  ──  ca.js        certificats à la volée          │
  │ onglets      │   │      │                                                       │
  │ <webview>    │───┼──────┤  intercept.js  gèle les échanges (promesses)          │
  │  Chromium    │   │      │  cache.js      lit/écrit data/cache/                  │
  ├──────────────┤   │      │  upstream.js   parle h1 / h2 / octets bruts           │
  │ panneaux     │◄──┼── IPC│  history.js    journal + export HAR/curl              │
  └──────────────┘   │      └──────────────────────────────► internet               │
                     └─────────────────────────────────────────────────────────────┘
```

Chemin d'un échange, de bout en bout (`src/proxy.js`, méthode `_onRequest`) :

```
1. lecture de la requête du navigateur      _readBody()
2. INTERCEPTION requête (gel)               intercept.hold('request', …)
3. recherche dans le cache                  cache.lookup(spec)
4. envoi au serveur                         upstream.send(spec, opts)
5. INTERCEPTION réponse (gel)               intercept.hold('response', …)
6. écriture dans le cache                   cache.store(spec, res)
7. réponse au navigateur                    res.writeHead() / res.end()
```

---

## 1. « Un navigateur qu'on utilise comme n'importe quel navigateur »

**Fait avec** Electron, donc le moteur **Chromium** réel : rendu complet,
JavaScript, cookies persistants, onglets, historique de navigation.

| aspect | où | comment |
|---|---|---|
| fenêtre et onglets | `ui/app.js` → `newTab()`, `selectTab()`, `closeTab()` | chaque onglet est une balise `<webview>` dans la même partition de session `persist:mini-browser`, donc les cookies et le stockage survivent |
| barre d'adresse | `ui/app.js` → `navigate()` | si le texte ressemble à un domaine on préfixe `https://`, sinon on bascule sur une recherche DuckDuckGo |
| navigation | `wvCall(tab, 'goBack' / 'goForward' / 'reload')` | **garde-fou** : un `<webview>` n'accepte ses méthodes qu'après l'évènement `dom-ready`. `wvCall()` vérifie `tab.ready` et `tabGo()` passe par l'attribut `src` tant que l'invité n'est pas prêt. C'est ce qui corrige l'erreur *« The WebView must be attached to the DOM and the dom-ready event emitted »* |
| raccourcis | `ui/app.js`, écouteur `keydown` | `Ctrl+T`, `Ctrl+W`, `Ctrl+L`, `F5`, `F12`, `F11`, `Alt+←/→` |

Deux réglages rendent ce navigateur **honnête vis-à-vis du proxy**
(`main.js` → `setupSession()`) :

- la session est créée avec `{ cache: false }` : Chromium ne répond **jamais**
  depuis son propre cache, donc le seul cache observable est le nôtre ;
- QUIC est désactivé (`app.commandLine.appendSwitch('disable-quic')`) pour
  qu'aucune requête ne contourne le proxy en HTTP/3.

---

## 2. « Un proxy, pour pouvoir agir sur le trafic »

**Fait avec** un serveur HTTP Node qui écoute en local (`src/proxy.js`,
`start()` / `_listen()`), et vers lequel la session du navigateur est dirigée
(`ses.setProxy({ proxyRules: 'http=…;https=…' })`).

### HTTP en clair
Le navigateur envoie une requête en **forme absolue**
(`GET http://site/page HTTP/1.1`). `_targetOf()` en extrait schéma, hôte, port
et chemin, et la requête entre dans le pipeline.

### HTTPS : interception TLS (MITM)
C'est le cœur du projet (`_onConnect()` + `src/ca.js`) :

1. le navigateur demande `CONNECT example.com:443` ;
2. on répond `200 Connection Established` — le navigateur croit avoir un tunnel ;
3. au lieu de relayer, on **termine le TLS nous-mêmes** : `new tls.TLSSocket(…, { isServer: true, key, cert })` avec un certificat **fabriqué à la volée pour cet hôte** et signé par notre autorité locale ;
4. la socket déchiffrée est injectée dans un second serveur HTTP interne
   (`this.tlsServer.emit('connection', tlsSocket)`) : on lit donc du HTTP en clair,
   lisible et modifiable ;
5. en sortie, `upstream.js` rouvre **sa propre connexion TLS** vers le vrai serveur.

L'autorité locale (`src/ca.js`) est créée au premier lancement dans `data/ca/` :
RSA 2048, valable 10 ans, `basicConstraints cA:true`. Une **seule** paire de
clés de feuille est réutilisée pour tous les hôtes (comme mitmproxy/Burp), donc
émettre un certificat pour un nouveau domaine coûte quelques millisecondes au
lieu de quelques secondes : seule la signature change.

Côté confiance, `main.js` installe `setCertificateVerifyProc` : il accepte
(code `0`) **uniquement** les certificats dont l'émetteur est `Mini Browser CA`,
et renvoie tout le reste au jugement de Chromium (code `-3`). Conséquences :
l'interception marche sans rien installer dans Windows, et une vraie erreur TLS
reste visible.

Cas particuliers gérés :
- **WebSocket** (`_onUpgrade`) : relayé de façon transparente, journalisé
  (hôte, octets montants/descendants, durée) mais non modifiable ;
- **hôtes jamais déchiffrés** (réglage `tunnelOnly`) : `_blindTunnel()` fait un
  tunnel aveugle, utile pour une application qui épingle son certificat ;
- **port occupé** : `_listen()` réessaie sur le port suivant quand Windows
  renvoie `EADDRINUSE` *ou* `EACCES` (plage réservée) et écrit le port retenu
  dans `data/config.json`.

---

## 3. « Stopper la requête pour voir les en-têtes, le corps, tout ça »

**Fait avec** une file d'attente de promesses (`src/intercept.js`).

Quand un échange est dans le périmètre, le proxy appelle :

```js
const decision = await this.intercept.hold('request', { flow, raw, meta });
```

`hold()` range l'échange dans une `Map` et renvoie une promesse **qu'il ne
résout pas**. Le `await` suspend le pipeline : la connexion TCP du navigateur
reste ouverte, l'onglet tourne, et rien ne repart tant que l'interface n'a pas
répondu. Aucun minuteur : un message peut rester gelé indéfiniment.

L'interface reçoit l'évènement `pending`, bascule sur l'onglet Interception et
affiche le message brut. Trois réponses possibles :

| bouton | effet |
|---|---|
| **Transmettre** | `resolve({ action: 'forward', raw: <texte éventuellement modifié> })` |
| **Abandonner** | `resolve({ action: 'drop' })` → le proxy renvoie une page `499` au navigateur |
| **↪ Repeater** | copie le message dans le repeater, **sans** le libérer |

Le temps de gel est mesuré et conservé (`heldRequestMs`, `heldResponseMs`), il
apparaît dans l'historique (`gelé 1.12 s`) et dans l'en-tête `X-MiniBrowser-Held`.

Le périmètre est filtrable (`inScope()`) : mode (`off` / requêtes / réponses /
les deux), hôtes (sous-chaîne ou `/regex/`), méthodes, et une option
« ignorer les ressources statiques » pour ne pas geler 40 fichiers par page.

> L'interception démarre **toujours** sur `off` (`main.js`, `buildEngine()`) :
> sinon, reprendre avec un mode actif figerait la première page et l'application
> aurait l'air cassée.

---

## 4. « Agir sur les requêtes envoyées ET les réponses reçues — tout modifier »

### L'éditeur
Le panneau d'interception montre le **message brut complet** : ligne de requête,
en-têtes, ligne vide, corps. Tout est éditable, parce que tout est du texte.
`src/rawhttp.js` fait l'aller-retour texte ⇄ structure :

- `parseRawRequest()` / `parseRawResponse()` n'imposent **aucune** validation :
  n'importe quel mot est accepté comme méthode, n'importe quoi comme version ;
- les en-têtes sont des paires ordonnées `[nom, valeur]` : la casse, l'ordre et
  les doublons (deux `Set-Cookie`, deux `X-Dup`) survivent au round-trip ;
- les corps compressés (gzip, deflate, brotli, zstd) sont décompressés pour
  l'affichage ; si tu les modifies, ils repartent en clair et
  `Content-Encoding` est retiré — l'éditeur le signale.

### Les méthodes
Liste déroulante des **9 méthodes standard** (`rawhttp.js`, constante
`METHODS`) : `GET`, `PUT`, `POST`, `TRACE`, `DELETE`, `OPTIONS`, `HEAD`,
`CONNECT`, `PATCH`. La liste n'est qu'un raccourci : la ligne de requête reste
du texte libre, donc une méthode écrite à la main (`PROPFIND`, `QUERY`, un mot
inventé) est envoyée telle quelle — `parseRawRequest()` ne valide rien — et la
liste l'affiche alors comme « personnalisé » (`setSelect()`, `ui/app.js`).

### Les versions HTTP
C'est `upstream.pickVersion()` qui choisit le chemin d'envoi d'après la version
écrite dans la ligne de requête (ou la liste déroulante) :

| version choisie | chemin pris | implémentation |
|---|---|---|
| `auto` | ALPN décide | `sendAuto()` : **une seule** poignée de main TLS avec `ALPNProtocols: ['h2','http/1.1']`, puis on parle ce qui a été négocié |
| `HTTP/1.1` | h1 | `sendH1()` via `node:http`/`node:https` |
| `HTTP/2` | h2 | `sendH2()` via `node:http2` (ALPN sur TLS, `h2c` en clair) : la requête devient une trame HEADERS avec `:method`, `:scheme`, `:authority`, `:path` |
| `HTTP/1.0`, `HTTP/0.9`, version inconnue, ou case **octets exacts** | brut | `sendRaw()` écrit les octets **tels quels** sur la socket et analyse la réponse à la main (`parseResponseBuffer`) — c'est ce qui permet d'envoyer un message volontairement non conforme |
| `HTTP/3` | refus | erreur explicite `EH3UNSUPPORTED` : le Node embarqué n'a pas de client QUIC |

Le navigateur, lui, parle **toujours** HTTP/1.1 au proxy (notre serveur TLS
n'annonce que `http/1.1` en ALPN) : c'est précisément ce qui rend le message
lisible comme du texte. La version vers le serveur est un choix séparé.

### Côté réponse
Même éditeur : code et texte de statut, en-têtes, corps, modifiables avant que
le navigateur ne les voie (`_onRequest`, étape 5). Le test automatique
réécrit par exemple un `200` en `418 Je suis une théière` et vérifie que c'est
bien ce que reçoit le client.

### Détails qui évitent les pièges
- `Content-Length` est **recalculé** automatiquement — sauf en mode « octets
  exacts », où rien n'est touché ;
- les en-têtes *hop-by-hop* (`Connection`, `Transfer-Encoding`…) sont retirés
  avant réémission (`stripHopByHop`) ;
- écrire une **cible absolue** (`GET http://autre.hote/x HTTP/1.1`) ou changer
  l'en-tête `Host` **reroute** réellement la connexion (`_applyEditedRequest`).

### Voir ce qui est vraiment parti
`upstream.describeSent()` reconstruit le message tel qu'il a été émis. Il
s'affiche dans l'onglet **« Envoyée au serveur »** de l'historique et dans
l'onglet **« Envoyé »** du repeater. En HTTP/2, il n'existe pas de forme
textuelle : on affiche la trame HEADERS avec ses pseudo-en-têtes.

### L'onglet « Rendu » (aperçu de la réponse)
À côté de la réponse brute, un onglet **Rendu** montre le corps tel qu'il se
lit. Il existe aux trois endroits : historique, repeater et entrée de cache.

`rawhttp.makePreview()` décrit le corps une bonne fois pour toutes, et les trois
panneaux s'en servent de la même façon :

| Corps | Ce que montre l'aperçu |
|---|---|
| HTML / XHTML / SVG | le contenu rendu, **seul** : `<base href="about:blank">` rend toute URL relative irrésolvable (le balisage ne peut plus désigner le site en ligne ni un fichier local) et une feuille de style ajoutée en dernier neutralise la mise en page plein écran (marges en `vh`, centrage en `vw`, hauteurs pleines) pour que le contenu commence en haut du volet |
| JSON | réindenté (`JSON.stringify(…, null, 2)`) |
| autre texte (CSS, JS, texte brut) | tel quel, en police à chasse fixe |
| image | reconstituée depuis ses octets (`data:` URL) sur un damier |
| binaire / vide / > 4 Mo | un message clair qui renvoie à l'onglet **Brut** (vue hexadécimale) |

L'aperçu s'affiche dans une `<iframe sandbox="">` : **origine opaque, aucun
script exécuté**. Comme elle hérite de la CSP de la fenêtre, elle ne peut
charger **aucune ressource distante** : un aperçu ne déclenche jamais de trafic
dans le dos du proxy. C'est bien **le corps d'une seule réponse**, pas le site
autour. Le bandeau au-dessus du cadre nomme d'ailleurs la requête concernée :
`GET https://example.com/ → 200 · text/html · 577 o · rendu HTML · corps seul,
sans scripts ni ressources distantes`.

L'aperçu n'existe que tant qu'on le demande : fermer l'onglet **Rendu** vide le
cadre (`srcdoc = ''`) et le retire de la mise en page — rien ne reste chargé
derrière un onglet que personne ne regarde.

Détail qui a son importance : le cadre est rempli par **`srcdoc`**, pas par
`src="data:text/html,…"`. La CSP refuse les cadres `data:` (`frame-src *` ne
couvre que les schémas réseau — « the scheme 'data:' must be added
explicitly »), et c'est exactement ce qui faisait échouer l'aperçu : le cadre
restait sur une page d'erreur Chromium. Trois étapes du test d'interface
vérifient maintenant que les trois aperçus s'affichent sans violation de CSP.

---

## 5. « Gérer le cache, et le cache enregistré dans un dossier »

**Fait avec** `src/cache.js`, un cache HTTP écrit dans **`data/cache/`**, à
raison d'**un seul fichier `.json` par entrée** qui contient tout —
métadonnées, en-têtes **et** corps :

```
example.com_index.786e85f0.json   tout : métadonnées + en-têtes + corps
_stats.json                       compteurs conservés entre deux lancements
```

Le nom est `hôte_dernier-segment.hash8` : on retrouve une entrée à l'œil, et le
hash (SHA-256 de `méthode + URL + valeurs des en-têtes Vary`) garantit l'unicité.

Pour que le fichier soit **réellement lisible** (`store()`) :

- une réponse compressée (gzip, deflate, brotli, zstd) est **décompressée avant
  stockage** (`R.decodeBody`), et `Content-Encoding` est retiré des en-têtes
  enregistrés avec un `Content-Length` recalculé — ce qui est resservi
  correspond donc exactement à ce qui est stocké ;
- `bodyEncoding` vaut `"utf8"` quand le corps est du texte (il apparaît tel quel
  dans le JSON) et `"base64"` sinon (image, police…) ;
- `storedDecodedFrom` garde la trace de l'encodage d'origine, et `transferSize`
  la taille réellement passée sur le réseau, à côté de `size` (taille stockée) ;
- la clé `body` est écrite **en dernier**, pour que les métadonnées restent
  visibles en haut du fichier quand on l'ouvre.

Relecture : `_readBody()` reconstruit le `Buffer` depuis le JSON (et sait encore
lire les anciennes entrées accompagnées d'un `.bin`). Sur un **miss**, le
navigateur reçoit les octets d'origine tels quels (toujours compressés) ; sur un
**hit**, il reçoit la version stockée, décompressée, sans `Content-Encoding` —
les deux sont corrects et cohérents avec les en-têtes envoyés.

Fraîcheur : sous-ensemble de la **RFC 9111** (`lifetimeOf()`, `lookup()`) —
`Cache-Control` (`no-store`, `no-cache`, `private`, `public`, `max-age`,
`s-maxage`, `must-revalidate`, `immutable`), `Expires`, `Age`, `Vary`, et
l'**heuristique Last-Modified** (10 % de l'âge du document) quand le serveur
n'annonce aucune durée — c'est le cas d'`example.com`.

Revalidation : une entrée périmée mais munie d'un `ETag` ou d'un
`Last-Modified` déclenche une requête conditionnelle. Si le serveur répond
`304`, `refresh()` met à jour les métadonnées et **le corps stocké est réutilisé**
(`cacheStatus = revalide`).

Autres mécanismes : éviction **LRU** au-delà d'une taille totale, entrée
ignorée si trop grosse, réponses *streamées* (flux sans fin, gros téléchargements)
jamais mises en cache, et un mode labo « forcer le stockage » qui ignore
`no-store`.

Chaque réponse porte des en-têtes de diagnostic, visibles aussi dans curl :

```
X-MiniBrowser-Cache: HIT | MISS | STORED | NOT-STORED | REVALIDATED | STREAMED | BYPASS
X-MiniBrowser-Cache-TTL: 35702s
X-MiniBrowser-Cache-Saved: 199ms
```

---

## 6. « Voir tout le cache, la durée, et tout ça »

Le panneau **Cache** affiche neuf tuiles de synthèse (entrées, octets sur
disque, hits, miss, taux de hit, revalidations, temps gagné, trafic évité,
évictions) plus le chemin du dossier, et un tableau par entrée :

| colonne | sens |
|---|---|
| Corps stocké | texte lisible ou base64, et l'encodage d'origine s'il a été décompressé |
| Âge / TTL | âge courant (`ageOf()` = temps en cache + `Age` initial) et temps de vie restant |
| État | frais / périmé / à revalider |
| Hits, Reval. | nombre de fois servie depuis le disque, nombre de `304` |
| **Fetch** | durée du **téléchargement initial** qui a produit l'entrée |
| **Gagné** | temps cumulé économisé : `(durée initiale − durée du hit)` à chaque hit |
| Durée de vie | *d'où* vient la fraîcheur : `max-age=…`, `Expires`, heuristique… |

Et pour chaque flux, l'historique donne la **chronologie complète**
(connexion, TTFB, total, temps de gel) ainsi que la raison exacte de la décision
de cache (« âge 4 s / durée 35 702 s — servi en 2 ms au lieu de 208 ms »,
« Cache-Control: no-store », « Set-Cookie présent »…).

Mesuré en vrai sur `example.com` : **234 ms** au premier chargement, **30 ms**
sur les suivants.

Boutons : ouvrir le dossier, révéler le fichier d'une entrée, supprimer une
entrée, **tout invalider** (force la revalidation sans effacer les corps),
vider, activer/désactiver, forcer le stockage.

---

## 7. Le repeater

Panneau **Repeater** : on y renvoie n'importe quelle requête et on la rejoue
autant de fois qu'on veut, en changeant ce qu'on veut.

- **Y envoyer une requête** : bouton **↪** sur chaque ligne de l'historique, ou
  depuis l'éditeur d'interception (le message reste gelé pendant ce temps) ;
- **les options agissent vraiment, et ça se voit** : changer la méthode ou la
  version **réécrit la ligne de requête** sous tes yeux, une ligne d'aide
  explique ce que fait la version choisie, et après l'envoi le bandeau affiche
  le chemin réellement emprunté (`pile HTTP/1.1`, `client HTTP/2`,
  `octets bruts`) à côté du statut, de la taille, du total, du TTFB et de l'ALPN ;
- **cible synchronisée** : modifier l'en-tête `Host` met à jour les champs
  hôte/port, et inversement ;
- trois onglets : **Réponse**, **Envoyé** (les octets réellement émis) et
  **Rendu** (aperçu dans une iframe isolée) ;
- **liste des envois** : chaque envoi laisse une pastille
  (`#2 PROPFIND 405 h1.1 · 245 ms`) ; un clic recharge la requête *et* sa
  réponse, pour comparer deux tentatives ;
- les envois du repeater apparaissent aussi dans l'historique, marqués
  `repeater`.

C'est la reprise — en plus complet — du `app.py` du projet précédent : même
idée de requête brute éditable, avec en plus le choix de la version HTTP, les
octets exacts et la liste des tentatives.

---

## 8. L'interface

- **Panneau** sous la page : il s'ouvre à 55 % de la fenêtre, se redimensionne à
  la souris (poignée), s'agrandit à 86 % avec `F11`, se masque avec `F12`, et la
  hauteur choisie est **mémorisée** dans `data/config.json`.
- **Trois dispositions** par vue (Historique, Cache) : tableau seul ▤,
  tableau + détail ◫, détail seul ▣, avec une poignée pour déplacer la
  séparation.
- **Tableau de l'historique** : largeurs de colonnes fixes (le chemin garde de
  la place), chiffres en chasse tabulaire, lignes alternées, ligne sélectionnée
  marquée par un liseré orange, et deux boutons par ligne (**↪** repeater,
  **⧉** copier en `curl`).
- **Style** : un seul accent orange, une teinte secondaire bleue, trois niveaux
  de surface, rayons et espacements normalisés, barres de défilement sombres,
  pastilles de statut lisibles (vert/bleu/jaune/rouge).

---

## 9. Lancer l'application d'un clic

`npm run shortcut` (`scripts/create-shortcut.ps1`) crée un raccourci
**Mini Browser** sur le Bureau et dans le dossier du projet. Il pointe
directement sur `node_modules/electron/dist/electron.exe` avec le dossier du
projet en argument : pas de console, pas de npm.

L'icône (`build/icon.ico`, 16 → 256 px) est dessinée par
`scripts/make-icon.py` (Pillow) : une fenêtre de navigateur sombre barrée d'un
badge « pause » orange — un navigateur qui peut arrêter le trafic. Elle sert
aussi d'icône de fenêtre et de barre des tâches.

---

## 10. Comment c'est vérifié

| commande | ce qu'elle prouve |
|---|---|
| `npm test` | **22 scénarios** du moteur, sans interface : serveurs HTTP/TLS/h2 locaux, cache miss → hit → `304`, `no-store`, entrée JSON contenant le corps (texte, base64, décompressé), gel/modification/abandon, filtres de périmètre, validation de la chaîne MITM, négociation ALPN, envoi d'octets exacts, description des aperçus |
| `npm run smoke` | **20 étapes** qui pilotent la vraie interface dans l'application : navigation, historique, détail, onglets **Rendu** des trois panneaux (aucune violation de CSP, cadre non bloqué), cache, dispositions, repeater (dont « les options changent vraiment l'envoi » : `HTTP/1.1→h1`, `HTTP/2→h2`, exact→`raw`), gel réel d'une requête réécrite `GET → HEAD`, abandon, export |

`npm run smoke` dépose aussi une capture de chaque panneau dans
`data/screenshots/`, plus une capture de l'onglet **Rendu** ouvert
(`history-render.png`).

Essais en conditions réelles : 10 requêtes parallèles au travers du proxy
(Wikipédia 600 Ko, Google, MDN, gzip, brotli, chaînes de redirection, 404) —
toutes correctes.

---

## 11. Ce que ça ne fait pas

- **HTTP/3 / QUIC** : pas de client QUIC dans le Node d'Electron. Choisir
  `HTTP/3` renvoie une erreur explicite ; QUIC est désactivé côté Chromium pour
  que rien ne contourne le proxy.
- **WebSocket** : relayé et journalisé, mais les trames ne sont ni affichées ni
  modifiables.
- **Flux sans fin** (`text/event-stream`) et réponses au-delà du seuil
  configuré : relayés en flux, donc ni interceptables ni mis en cache (c'est
  indiqué dans l'historique).
- **Authentification HTTP** (`401` Basic/Digest) : annulée proprement plutôt que
  d'ouvrir une boîte de dialogue.
- L'historique vit en mémoire (3 000 flux, corps tronqués au-delà de 2 Mo) ;
  seul le cache est persistant — d'où l'export HAR.
- Pas de certificat client, pas de chaînage vers un proxy amont.

---

## 12. Rappel d'usage

L'outil déchiffre le trafic TLS du navigateur intégré. À n'utiliser que sur des
cibles qu'on possède ou qu'on est autorisé à tester. La clé privée de l'autorité
est dans `data/ca/` : ne pas la partager, ne pas l'installer dans le magasin de
certificats du système.
