# Mini Browser

Navigateur de bureau avec **proxy d'interception intégré** (façon Burp Suite),
**cache HTTP sur disque** et **repeater**.

On navigue normalement, et en parallèle on peut :

- voir **tous** les échanges HTTP/HTTPS (en-têtes, corps, chrono, tailles) ;
- **geler** une requête ou une réponse et **tout** modifier avant de la laisser
  passer : méthode, cible, version HTTP, en-têtes, corps ;
- **rejouer** n'importe quel échange dans le repeater ;
- inspecter le **cache**, entrée par entrée, avec âge, durée de vie, hits et
  temps gagné — les fichiers sont visibles dans un dossier.

```
┌──────────────── Mini Browser (Electron) ─────────────────┐
│  onglets + barre d'adresse        (Chromium, <webview>)  │
│                       │                                  │
│         proxy local 127.0.0.1:8899  ◄── le navigateur     │
│                       │                 y est configuré   │
│   ┌───────────────────┴────────────────────────────────┐  │
│   │ interception → cache → envoi amont → interception  │  │
│   │     (gel)                (h1/h2/brut)     (gel)    │  │
│   └───────────────────┬────────────────────────────────┘  │
│  panneau : Historique │ Interception │ Cache │ Repeater   │
└───────────────────────┼──────────────────────────────────┘
                        ▼  internet (TLS rétabli vers le vrai serveur)
```

## Démarrer

```bash
cd mini-browser
npm install
npm run shortcut     # cree l'icone "Mini Browser" sur le Bureau
npm start            # ou simplement double-cliquer l'icone
```

`npm run shortcut` depose un raccourci **Mini Browser** sur le Bureau et dans le
dossier du projet : un double-clic lance l'application directement, sans console
et sans passer par npm. Pour l'enlever, supprimer les deux fichiers `.lnk`.
L'icone elle-meme est regeneree par `npm run icon` (`scripts/make-icon.py`).

| commande           | effet                                                            |
|--------------------|------------------------------------------------------------------|
| `npm start`        | lance l'application                                              |
| `npm run shortcut` | cree le raccourci cliquable (Bureau + dossier du projet)          |
| `npm run icon`     | regenere `build/icon.ico` (necessite Pillow)                      |
| `npm test`         | tests du moteur sans interface (22 scenarios, serveurs locaux)    |
| `npm run smoke`    | lance l'app, pilote l'interface (16 etapes) et capture les ecrans |
| `npm run dev`      | idem `start` + devtools + trace dans `data/debug.log`             |

Raccourcis : `Ctrl+T` nouvel onglet · `Ctrl+W` fermer · `Ctrl+L` barre d'adresse
· `F5` recharger · `F12` afficher/masquer le panneau · `F11` agrandir le panneau
· `Ctrl+Entrée` transmettre (interception) ou envoyer (repeater).

Le panneau se redimensionne en glissant sa bordure haute, et chaque vue
(Historique, Cache) a trois dispositions : **tableau seul ▤**, **tableau +
détail ◫**, **détail seul ▣**. La hauteur choisie est mémorisée.

> L'interception démarre toujours sur `off`, même si elle était active à la
> fermeture : autrement la première page se figerait et l'application aurait
> l'air cassée.

> Pour le détail de *comment* chaque fonction est implémentée (fichiers,
> fonctions, mécanismes), voir **[EXPLICATIONS.md](EXPLICATIONS.md)**.

## Les quatre fonctions demandées

### 1. Un vrai navigateur

Chromium via Electron : onglets, historique de navigation, rendu complet,
JavaScript, cookies persistants. Rien n'est simulé — c'est le même moteur que
Chrome. La session du navigateur est créée avec `cache: false` pour que
Chromium ne réponde **jamais** depuis son propre cache : le seul cache en jeu
est le nôtre, celui qu'on peut inspecter.

### 2. Proxy d'interception

Tout le trafic du navigateur passe par le proxy local (`127.0.0.1:8899` par
défaut ; si le port est pris, le proxy prend le suivant libre et l'écrit dans
`data/config.json`).

- **HTTP** : requête en forme absolue, lue et relayée.
- **HTTPS** : sur `CONNECT`, le proxy répond `200`, présente au navigateur un
  certificat qu'il **fabrique à la volée** pour l'hôte demandé, signé par une
  autorité locale créée au premier lancement (`data/ca/`). Il lit donc le HTTP
  en clair, puis rouvre sa propre connexion TLS vers le vrai serveur.
- Cette autorité n'est **pas** installée dans Windows : seul le navigateur
  intégré lui fait confiance (`setCertificateVerifyProc` n'accepte qu'elle, et
  laisse Chromium juger tout le reste, donc les vraies erreurs TLS restent
  visibles).
- Les WebSockets et les hôtes listés dans « jamais déchiffrés » passent en
  tunnel transparent (journalisés, non modifiables).

Modes d'interception : `off`, `requêtes`, `réponses`, `requêtes + réponses`,
avec filtres par hôte (sous-chaîne ou `/regex/`), par méthode, et une option
« ignorer les ressources statiques » pour ne pas geler 40 fichiers par page.

Quand un message est gelé, **l'échange TCP reste réellement ouvert** : l'onglet
tourne jusqu'à ce que tu cliques. Trois actions : **Transmettre** (tel quel ou
modifié), **Abandonner**, **↪ Repeater**.

### 3. Tout est modifiable

L'éditeur est le message brut complet — ligne de requête, en-têtes, ligne vide,
corps — donc il n'y a rien qu'on ne puisse changer :

| ce que tu changes | comment |
|---|---|
| **méthode** | liste déroulante standard : `GET`, `PUT`, `POST`, `TRACE`, `DELETE`, `OPTIONS`, `HEAD`, `CONNECT`, `PATCH` — ou n'importe quel mot écrit à la main dans la ligne de requête (`PROPFIND`, `QUERY`, un mot inventé) : il part tel quel et la liste l'affiche alors comme « personnalisé » |
| **cible** | chemin, query… ou URL absolue (`GET http://autre.hote/x HTTP/1.1`) pour **rerouter** la requête ; changer l'en-tête `Host` reroute aussi |
| **version HTTP** | `HTTP/1.1`, `HTTP/2`, `HTTP/1.0`, `HTTP/0.9`, `auto (ALPN)` — ou une version exotique écrite à la main |
| **en-têtes** | ajout, suppression, réécriture, doublons, ordre et casse préservés |
| **corps** | texte libre ; `Content-Length` recalculé automatiquement |
| **réponses** | code et texte de statut, en-têtes, corps — avant que le navigateur ne les voie |

Trois chemins d'envoi vers le serveur, choisis d'après la version :

- `HTTP/1.1` → pile `node:http(s)` ;
- `HTTP/2` → `node:http2` (ALPN sur TLS, `h2c` en clair) ;
- `HTTP/1.0`, `HTTP/0.9`, version inconnue, ou case **« octets exacts »** →
  écriture **brute** des octets sur la socket et parsing manuel de la réponse
  (c'est ce qui permet d'envoyer un message volontairement non conforme).

Le navigateur parle toujours HTTP/1.1 au proxy — c'est ce qui rend le message
lisible et modifiable comme du texte — et le proxy choisit indépendamment ce
qu'il parle au serveur. Les corps compressés (gzip, deflate, brotli, zstd) sont
décompressés pour l'affichage ; si tu les modifies, ils repartent en clair et
`Content-Encoding` est retiré.

> **HTTP/3 (QUIC)** n'est pas supporté : le moteur Node embarqué dans Electron
> n'expose pas de client QUIC. Le choisir renvoie une erreur explicite au lieu
> d'échouer silencieusement. QUIC est aussi désactivé côté Chromium pour que
> rien ne contourne le proxy.

### 4. Cache sur disque

Le cache vit dans **`data/cache/`** : **un seul fichier `.json` par entrée**,
qui contient tout — métadonnées, en-têtes *et* corps — et s'ouvre dans
n'importe quel éditeur :

```
data/cache/
  example.com_index.786e85f0.json   métadonnées + en-têtes + corps
  _stats.json                       compteurs conservés entre deux lancements
```

```jsonc
{
  "url": "https://example.com/",
  "status": 200,
  "headers": [["content-type", "text/html; charset=utf-8"], ...],
  "size": 1256,
  "transferSize": 334,          // ce qui est passé sur le réseau (compressé)
  "lifetimeSec": 35694,
  "lifetimeSource": "heuristique Last-Modified (10%)",
  "fetchMs": 213,
  "hits": 6,
  "bodyEncoding": "utf8",
  "storedDecodedFrom": "br",    // décompressé avant stockage
  "body": "<!doctype html>..."  // lisible tel quel
}
```

Une réponse compressée (gzip, deflate, brotli, zstd) est **décompressée avant
d'être stockée** et son en-tête `Content-Encoding` est retiré des en-têtes
enregistrés : le JSON reste lisible, et ce qui est resservi correspond à ce qui
est stocké. Un corps resté binaire (image, police) est stocké en `base64` dans
le même fichier.

Implémentation d'un sous-ensemble de la RFC 9111 : `Cache-Control`
(`no-store`, `no-cache`, `private`, `public`, `max-age`, `s-maxage`,
`must-revalidate`, `immutable`), `Expires`, `Age`, `Vary`, revalidation
conditionnelle `ETag` / `Last-Modified` (un `304` rafraîchit les métadonnées et
ressert le corps stocké), heuristique `Last-Modified` quand le serveur
n'annonce aucune durée, éviction LRU au-delà d'une taille totale.

Le panneau **Cache** montre, par entrée : URL, statut, type, taille, **âge**,
**TTL restant**, état (frais / périmé / à revalider), **hits**,
**revalidations**, **durée du fetch initial**, **temps gagné**, origine de la
durée de vie (`max-age=…`, `Expires`, heuristique…), `ETag`, `Vary`, dates de
stockage et de dernier accès. Actions : ouvrir le dossier, révéler le fichier
d'une entrée, supprimer une entrée, tout invalider (force la revalidation),
vider, activer/désactiver, forcer le stockage (mode labo : ignore `no-store`).

Chaque réponse servie porte des en-têtes de diagnostic, visibles aussi dans
curl ou les devtools :

```
X-MiniBrowser-Cache: HIT | MISS | STORED | NOT-STORED | REVALIDATED | STREAMED | BYPASS
X-MiniBrowser-Cache-TTL: 35702s
X-MiniBrowser-Cache-Saved: 199ms
X-MiniBrowser-Flow: 42
X-MiniBrowser-Held: 1240ms
```

## Les panneaux

- **Historique** — toutes les requêtes : heure, méthode, hôte, chemin, statut,
  version (h2 signalé), type, taille, durée, statut de cache, marqueurs
  « modifié » / « gelé Xms ». Chaque ligne a deux boutons : **↪** (envoyer au
  repeater) et **⧉** (copier en `curl`). Détail : **requête reçue du
  navigateur**, **requête envoyée au serveur** (les octets réellement émis —
  utile quand elle a été modifiée, ou pour voir la trame HEADERS en HTTP/2),
  réponse brute, **Rendu** (aperçu du corps de cette réponse seule : HTML
  affiché sans sa mise en page plein écran ni lien vers le site en ligne, JSON
  réindenté, image reconstituée, message clair pour un corps binaire),
  chronologie (connexion / TTFB / total / temps de
  gel), infos TLS du **vrai** serveur (protocole, chiffrement, ALPN, certificat,
  émetteur, validité), raison exacte de la décision de cache. Export **HAR 1.2**.
- **Interception** — file d'attente avec compteur d'attente en secondes,
  éditeur brut, listes méthode/version, « octets exacts », « puis off »,
  tout transmettre / tout abandonner.
- **Cache** — décrit ci-dessus ; l'entrée sélectionnée a elle aussi ses onglets
  **Brut** / **Rendu**, donc on voit la page telle qu'elle est stockée.
- **Repeater** — cible (schéma/hôte/port), requête brute éditable, version,
  « octets exacts ». La réponse s'affiche avec son statut, sa taille, sa
  chronologie et son ALPN, et trois onglets : **Réponse**, **Envoyé** (ce qui
  est parti sur le fil) et **Rendu**. Chaque envoi de la session laisse une
  pastille en haut (`#2 PROPFIND 405 h1.1 · 245 ms`) : un clic recharge la
  requête *et* sa réponse, pour comparer deux tentatives. On remplit le repeater
  depuis le bouton **↪** d'une ligne d'historique ou depuis l'éditeur
  d'interception. Les envois apparaissent aussi dans l'historique (`repeater`).
- **Réglages** — port d'écoute (avec redémarrage à chaud), hôtes jamais
  déchiffrés, vérification des certificats serveur, délais, taille max en
  mémoire, seuil de relais en flux, version HTTP amont par défaut, filtres
  d'interception, tous les réglages du cache, empreinte SHA-256 de la CA locale
  (export / révéler), page d'accueil. Tout est écrit dans `data/config.json`.

## Scénarios de démonstration

**Geler et modifier une requête**
1. Panneau → **Interception** → mode `requêtes`.
2. Charger une page : la requête s'arrête dans la file.
3. Changer la méthode en `POST`, ajouter `X-Test: 1`, écrire un corps.
4. **Transmettre** → l'onglet reprend, l'historique marque « req modifiée ».

**Modifier une réponse avant affichage**
1. Mode `réponses`, recharger une page.
2. Remplacer le statut par `418 Je suis une théière`, réécrire le corps.
3. **Transmettre** → le navigateur affiche la réponse falsifiée.

**Voir le cache travailler**
1. Charger un site, puis le recharger.
2. Panneau → **Cache** : l'entrée a `hits = 1`, un TTL, et un « temps gagné ».
3. **Tout invalider** puis recharger → statut `REVALIDATED` (un `304` a suffi).
4. **Ouvrir le dossier** → un `.json` par entrée, corps compris, lisible tel quel.

**Rejouer une requête en HTTP/2**
1. Historique → une ligne → **↪ Repeater**.
2. Version `HTTP/2` → **Envoyer** : la réponse indique `alpn h2`.

## Utiliser le proxy depuis un autre outil

Le proxy est un proxy HTTP ordinaire sur `127.0.0.1:8899` (écoute locale
uniquement). Réglages → exporter la CA, puis :

```bash
curl -x http://127.0.0.1:8899 --cacert mini-browser-ca.crt https://example.com/
```

Ouvrir `http://127.0.0.1:8899/` dans un navigateur affiche un récapitulatif et
le lien de téléchargement `/ca.crt`.

> Sur Windows, curl utilise schannel et refuse une CA privée faute de pouvoir
> vérifier sa révocation : ajouter `--ssl-no-revoke`.

## Organisation du code

```
mini-browser/
  main.js            processus principal Electron : fenêtre, session proxifiée,
                     confiance à la CA locale, routage IPC
  preload.js         pont isolé : mb.call(action, payload) + mb.on(event)
  src/
    config.js        réglages persistants (data/config.json), fusion en place
    ca.js            autorité locale + certificats par hôte (node-forge)
    rawhttp.js       texte brut ⇄ message structuré, en-têtes ordonnés,
                     compressions, hexdump
    upstream.js      envoi amont : h1, h2, auto (ALPN), octets bruts
    cache.js         cache disque, fraîcheur RFC 9111, revalidation, LRU, stats
    intercept.js     file d'attente et gel des échanges
    history.js       journal des flux, détail, export HAR / curl
    proxy.js         le proxy : CONNECT/MITM, pipeline, WebSocket, tunnels
  ui/
    index.html       chrome du navigateur + panneaux
    app.js           logique de l'interface
    styles.css       thème sombre
  test/
    engine.test.js   tests du moteur (sans Electron)
    ui-smoke.js      scénario d'interface injecté par `npm run smoke`
  scripts/
    make-icon.py     dessine build/icon.ico (Pillow)
    create-shortcut.ps1  cree le raccourci cliquable
  build/icon.ico     icone de l'application et du raccourci
  data/              généré : config, CA, cache, captures, trace (git-ignoré)
```

Une seule dépendance d'exécution : `node-forge` (génération des certificats).
Electron est une dépendance de développement. Tout le reste est du Node standard.

`npm run smoke` dépose aussi une capture de chaque panneau dans
`data/screenshots/` — pratique pour un rapport ou une démo.

## Limites connues

- **HTTP/3 / QUIC** : non supporté (voir plus haut).
- **WebSockets** : relayés et journalisés (hôte, octets, durée), mais les trames
  ne sont ni affichées ni modifiables.
- Les réponses sans fin (`text/event-stream`) et celles dépassant le seuil
  configuré sont **relayées en flux** : ni interception ni mise en cache pour
  ces flux (signalé dans l'historique).
- L'authentification HTTP (`401` Basic/Digest) est annulée proprement plutôt que
  d'ouvrir une boîte de dialogue.
- L'historique vit en mémoire (3000 flux, corps tronqués au-delà de 2 Mo) ;
  seul le cache est persistant. Export HAR pour garder une trace.
- Pas de gestion des certificats clients ni de chaînage vers un proxy amont.

## Note d'usage

L'outil déchiffre le trafic TLS du navigateur intégré. À n'utiliser que sur des
cibles qu'on possède ou qu'on est autorisé à tester. La CA locale et sa clé
privée sont dans `data/ca/` : ne pas les partager, ne pas les installer dans le
magasin de certificats du système.

---

Le projet précédent (`../app.py`, `../index.html`) est un repeater HTTP en
Python pur ; sa fonction est reprise ici par le panneau **Repeater**, avec en
plus le choix de la version HTTP et l'envoi d'octets exacts.
