# Mini Browser

Desktop browser with a **built-in intercepting proxy** (in the spirit of Burp Suite).
You browse normally, and at the same time you can:

- see every HTTP/HTTPS exchange (history);
- **hold** a request or a response and edit it before it goes out (method, headers, body, HTTP version);
- **replay** a request in the **Repeater**;
- inspect the **on-disk HTTP cache** (one readable JSON file per entry).

## Architecture

```
Electron window (Chromium + UI)
        │  all browser traffic
        ▼
Local proxy 127.0.0.1:8899
  interception → cache → sent to the server (HTTP/1.1, HTTP/2, raw bytes) → interception
        │  HTTPS: certificate generated on the fly by a local authority (MITM)
        ▼
Internet
```

| Folder / file | Role |
|---|---|
| `main.js`, `preload.js` | Electron main process, window, bridge to the UI |
| `src/proxy.js` | the proxy: CONNECT/MITM, request pipeline |
| `src/upstream.js` | sending to the server: h1, h2, ALPN, raw bytes |
| `src/cache.js` | disk cache (RFC 9111 rules, 304 revalidation) |
| `src/intercept.js`, `src/history.js` | interception queue, history, HAR/curl export |
| `src/ca.js` | local certificate authority |
| `ui/` | user interface: HTML, CSS, JavaScript |
| `test/` | engine tests |

## Tools and languages

- **JavaScript** (Node.js) for the engine and the UI, **HTML/CSS** for the UI
- **Electron** (Chromium) for the window and the browser
- **node-forge** to generate certificates (the only runtime dependency)
- **Python** (Pillow) to draw the icon, **PowerShell** to create the shortcut

## Installation

Requirements: [Node.js](https://nodejs.org) 18 or newer, on Windows.

```bash
git clone https://github.com/ayoub-kochtben/mini-browser.git
cd mini-browser
npm install
npm start              # launch the app
npm run shortcut       # optional: "Mini Browser" icon on the Desktop
npm test               # optional: engine tests
```

---

Full documentation: [GUIDE.md](GUIDE.md) (features, panels, limits) ·
[EXPLICATIONS.md](EXPLICATIONS.md) (internals).
Only use it on sites you own or are authorized to test.
