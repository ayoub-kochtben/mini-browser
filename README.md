# Mini Browser

Navigateur de bureau avec un **proxy d'interception intégré** (dans l'esprit de Burp Suite).
On navigue normalement, et en parallèle on peut :

- voir tous les échanges HTTP/HTTPS (historique) ;
- **geler** une requête ou une réponse et la modifier avant qu'elle parte (méthode, en-têtes, corps, version HTTP) ;
- **rejouer** une requête dans le **Repeater** ;
- inspecter le **cache HTTP sur disque** (un fichier JSON lisible par entrée).

## Architecture

```
Fenêtre Electron (Chromium + interface)
        │  tout le trafic du navigateur
        ▼
Proxy local 127.0.0.1:8899
  interception → cache → envoi au serveur (HTTP/1.1, HTTP/2, octets bruts) → interception
        │  HTTPS : certificat généré à la volée par une autorité locale (MITM)
        ▼
Internet
```

| Dossier / fichier | Rôle |
|---|---|
| `main.js`, `preload.js` | processus principal Electron, fenêtre, pont vers l'interface |
| `src/proxy.js` | le proxy : CONNECT/MITM, pipeline des requêtes |
| `src/upstream.js` | envoi vers le serveur : h1, h2, ALPN, octets bruts |
| `src/cache.js` | cache disque (règles RFC 9111, revalidation 304) |
| `src/intercept.js`, `src/history.js` | file d'interception, historique, export HAR/curl |
| `src/ca.js` | autorité de certification locale |
| `ui/` | interface : HTML, CSS, JavaScript |
| `test/` | tests du moteur |

## Outils et langages

- **JavaScript** (Node.js) pour le moteur et l'interface, **HTML/CSS** pour l'interface
- **Electron** (Chromium) pour la fenêtre et le navigateur
- **node-forge** pour générer les certificats (seule dépendance d'exécution)
- **Python** (Pillow) pour dessiner l'icône, **PowerShell** pour créer le raccourci

## Installation

Prérequis : [Node.js](https://nodejs.org) 18 ou plus récent, sous Windows.

```bash
git clone https://github.com/ayoub-kochtben/mini-browser.git
cd mini-browser
npm install
npm start              # lance l'application
npm run shortcut       # optionnel : icône "Mini Browser" sur le Bureau
npm test               # optionnel : tests du moteur
```

---

Documentation complète : [GUIDE.md](GUIDE.md) (fonctions, panneaux, limites) ·
[EXPLICATIONS.md](EXPLICATIONS.md) (fonctionnement interne).
Usage réservé aux sites qu'on possède ou qu'on est autorisé à tester.
