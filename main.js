'use strict';
/**
 * Mini Browser — Electron main process.
 *
 * Wires the engine (proxy + CA + cache + intercept + history) to the window,
 * and routes every UI action through a single IPC channel ('mb').
 *
 * Two things make the embedded browser behave like a real client of our proxy:
 *   - its session is created with cache:false, so Chromium never answers from
 *     its own cache and *our* disk cache is the only one in play;
 *   - setCertificateVerifyProc accepts certificates issued by our local CA
 *     (and only those), so HTTPS interception works without touching the
 *     Windows certificate store.
 */
const path = require('path');
const fs = require('fs');

// Fatal errors are written to data/debug.log before anything else can go
// wrong: a GUI process on Windows has no usable stdout, so without this a
// startup crash would be invisible.
const LOG_FILE = path.join(__dirname, 'data', 'debug.log');
function logLine(tag, parts) {
  const line = new Date().toISOString() + ' ' + tag + ' ' +
    parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ') + '\n';
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line);
  } catch { /* nothing else we can do */ }
}
process.on('uncaughtException', (e) => logLine('FATAL', [e && e.stack ? e.stack : String(e)]));
process.on('unhandledRejection', (e) => logLine('REJET', [e && e.stack ? e.stack : String(e)]));

const { app, BrowserWindow, session, ipcMain, dialog, shell, clipboard, Menu } = require('electron');

const { Config } = require('./src/config');
const { CertAuthority, CA_CN } = require('./src/ca');
const { HttpCache } = require('./src/cache');
const { Interceptor } = require('./src/intercept');
const { History } = require('./src/history');
const { MiniProxy } = require('./src/proxy');
const upstream = require('./src/upstream');
const R = require('./src/rawhttp');

const DATA_DIR = path.join(__dirname, 'data');
const PARTITION = 'persist:mini-browser';

// Chromium must not keep its own HTTP cache or use QUIC: everything has to go
// through our HTTP/1.1+CONNECT proxy so it can be seen and edited.
app.commandLine.appendSwitch('disable-quic');
app.commandLine.appendSwitch('disable-features', 'HttpsUpgrades,HttpsFirstBalancedMode');

let win = null;
let engine = null;

/**
 * `npm run dev` writes a trace to data/debug.log (a GUI process on Windows has
 * no usable stdout, so a file is the only reliable channel) and forwards the
 * UI console into it.
 */
const DEBUG = process.argv.includes('--mb-debug');
function dbg(...parts) {
  if (DEBUG) logLine('TRACE', parts);
}

// ------------------------------------------------------------------ engine ---

function buildEngine() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const config = new Config(DATA_DIR);
  // Interception always starts disabled: resuming with a saved 'both' would
  // freeze the very first page load and make the app look broken. The scope
  // filters and every other setting are restored as saved.
  config.patch({ intercept: { mode: 'off' } });
  const cfg = config.get();
  const ca = new CertAuthority(DATA_DIR).init();
  const cacheDir = path.isAbsolute(cfg.cache.dir)
    ? cfg.cache.dir
    : path.join(__dirname, cfg.cache.dir);
  const cache = new HttpCache(cacheDir, cfg.cache);
  const intercept = new Interceptor(cfg.intercept);
  const history = new History({});
  const proxy = new MiniProxy({ config, ca, cache, intercept, history });
  return { config, ca, cache, intercept, history, proxy, cacheDir };
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function wireEvents() {
  const { proxy, intercept } = engine;
  proxy.on('flow', (id) => {
    const f = engine.history.get(id);
    if (f) send('mb:flow', engine.history.list({}).find((row) => row.id === id) || null);
  });
  proxy.on('cache-change', () => send('mb:cache', engine.cache.summary()));
  proxy.on('log', (l) => send('mb:log', l));
  proxy.on('listening', (info) => send('mb:proxy', Object.assign({ listening: true }, info)));
  intercept.on('pending', (item) => send('mb:intercept-pending', item));
  intercept.on('change', (list) => send('mb:intercept', list));
  intercept.on('mode', (mode) => send('mb:intercept-mode', mode));
}

// ----------------------------------------------------------------- session ---

async function setupSession() {
  const ses = session.fromPartition(PARTITION, { cache: false });
  const { host, port } = engine.config.get().proxy;
  await ses.setProxy({
    proxyRules: `http=${host}:${port};https=${host}:${port}`,
    // Do not bypass loopback: we want to be able to test local servers too.
    proxyBypassRules: '<-loopback>',
  });
  ses.setCertificateVerifyProc((request, callback) => {
    const issuer = (request.certificate && (request.certificate.issuerName ||
      (request.certificate.issuer && request.certificate.issuer.commonName))) || '';
    // 0 = accept. Only our own interception CA gets a free pass; anything else
    // falls back to Chromium's verdict (-3), so real TLS errors still show up.
    if (String(issuer).includes(CA_CN)) return callback(0);
    return callback(-3);
  });
  ses.setUserAgent(ses.getUserAgent().replace(/Electron\/[\d.]+\s*/, '') + ' MiniBrowser/1.0');
  return ses;
}

// ------------------------------------------------------------------ window ---

function createWindow() {
  win = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0f1115',
    title: 'Mini Browser',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false,
    },
  });
  Menu.setApplicationMenu(null);

  // `npm run dev` forwards the UI console to the terminal and opens devtools.
  if (process.argv.includes('--mb-debug') && !process.argv.includes('--mb-smoke')) {
    win.webContents.on('console-message', (e, level, message, line, source) => {
      dbg('[ui]', String(message != null ? message : (e && e.message)),
        '(' + String(source || (e && e.sourceId)) + ':' + String(line || (e && e.lineNumber)) + ')');
    });
    win.webContents.on('preload-error', (e, file, err) => {
      dbg('[preload]', file, err && err.message);
    });
    win.webContents.on('did-fail-load', (e, code, desc, url) => {
      dbg('[ui] chargement echoue', String(code), String(desc), String(url));
    });
    win.webContents.on('render-process-gone', (e, details) => dbg('[ui] process perdu', details));
    win.webContents.once('did-finish-load', () => dbg('[ui] page chargee'));
    win.webContents.openDevTools({ mode: 'bottom' });
  }

  if (process.argv.includes('--mb-smoke')) {
    win.webContents.on('console-message', (e, level, message) => {
      dbg('[ui]', String(message != null ? message : (e && e.message)));
    });
  }

  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.on('closed', () => { win = null; });
}

/**
 * `npm run smoke`: drive the UI from inside the renderer (test/ui-smoke.js),
 * write the report to data/debug.log, then quit. Exit code 1 if a step failed.
 */
/** Screenshot each panel into data/screenshots/ at the end of a smoke run. */
async function captureScreens(target) {
  const dir = path.join(DATA_DIR, 'screenshots');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  for (const view of ['history', 'intercept', 'cache', 'repeater', 'settings']) {
    try {
      await target.webContents.executeJavaScript('showPanel(' + JSON.stringify(view) + ');true', true);
      // capturePage() can hand back the frame painted before the panel switch,
      // so grab one, drop it, and keep the next. (requestAnimationFrame is no
      // help here: Chromium throttles it when the window is occluded.)
      await new Promise((r) => setTimeout(r, 450));
      // Reset scroll positions so the capture shows the top of each pane.
      await target.webContents.executeJavaScript(
        'document.querySelectorAll("#v-" + ' + JSON.stringify(view) +
        ' + " pre.out, #v-" + ' + JSON.stringify(view) +
        ' + " textarea, #v-" + ' + JSON.stringify(view) +
        ' + " .tablewrap").forEach((el) => { el.scrollTop = 0; });true', true);
      await target.webContents.capturePage();
      await new Promise((r) => setTimeout(r, 250));
      let png = (await target.webContents.capturePage()).toPNG();
      if (!png.length) {                       // occluded window: try once more
        await new Promise((r) => setTimeout(r, 500));
        png = (await target.webContents.capturePage()).toPNG();
      }
      if (!png.length) throw new Error('capture vide');
      fs.writeFileSync(path.join(dir, view + '.png'), png);
    } catch (e) {
      logLine('SMOKE', ['capture ' + view + ' impossible: ' + e.message]);
    }
  }
  // one more shot with the response preview open: the "Rendu" tab is the part
  // that is easiest to break and impossible to judge from the raw text.
  try {
    await target.webContents.executeJavaScript('(async () => {\n' +
      '  showPanel("history");\n' +
      '  for (const f of [...flows.values()].filter((x) => x.status === 200)) {\n' +
      '    await selectFlow(f.id);\n' +
      '    if (hDetail && hDetail.responsePreview && hDetail.responsePreview.kind === "html") break;\n' +
      '  }\n' +
      '  document.querySelector(".subtabs[data-group=hres] button[data-t=render]").click();\n' +
      '  return true;\n' +
      '})()', true);
    await new Promise((r) => setTimeout(r, 700));
    await target.webContents.capturePage();
    await new Promise((r) => setTimeout(r, 300));
    const img = await target.webContents.capturePage();
    fs.writeFileSync(path.join(dir, 'history-render.png'), img.toPNG());
  } catch (e) {
    logLine('SMOKE', ['capture du rendu impossible: ' + e.message]);
  }
  logLine('SMOKE', ['captures ecrites dans ' + dir]);
}

function runSmoke(target) {
  const script = fs.readFileSync(path.join(__dirname, 'test', 'ui-smoke.js'), 'utf8');
  target.webContents.once('did-finish-load', async () => {
    let lines;
    try {
      lines = await target.webContents.executeJavaScript(script, true);
    } catch (e) {
      lines = ['FAIL injection du script — ' + e.message];
    }
    const failed = (lines || []).filter((l) => String(l).startsWith('FAIL'));
    logLine('SMOKE', ['\n' + (lines || []).join('\n')]);
    await captureScreens(target);
    logLine('SMOKE', [failed.length ? failed.length + ' etape(s) en echec' : 'toutes les etapes passent']);
    if (engine) await engine.proxy.stop();
    app.exit(failed.length ? 1 : 0);
  });
}

// Pages opened with target=_blank become new tabs in our chrome.
app.on('web-contents-created', (event, contents) => {
  if (contents.getType() !== 'webview') return;
  contents.setWindowOpenHandler(({ url }) => {
    send('mb:open-tab', url);
    return { action: 'deny' };
  });
  contents.on('login', (e, details, authInfo, cb) => {
    // Basic/Digest auth prompts are not implemented; cancel cleanly instead of
    // leaving the tab hanging.
    e.preventDefault();
    cb();
  });
});

// --------------------------------------------------------------------- IPC ---

const handlers = {
  // ---- general state ----------------------------------------------------
  state() {
    const cfg = engine.config.get();
    return {
      proxy: Object.assign({ listening: engine.proxy.listening }, cfg.proxy),
      upstream: cfg.upstream,
      intercept: Object.assign({ count: engine.intercept.count() }, cfg.intercept),
      cache: engine.cache.summary(),
      history: engine.history.stats(),
      ca: {
        fingerprint: engine.ca.caFingerprint,
        path: engine.ca.caCertPath,
        validTo: engine.ca.caValidTo,
        commonName: CA_CN,
      },
      config: cfg,
      dataDir: DATA_DIR,
      methods: R.METHODS,
      versions: R.VERSIONS,
      homepage: cfg.ui.homepage,
    };
  },

  'config.patch'(p) {
    const before = engine.config.get();
    const portChanged = p.proxy && p.proxy.port && Number(p.proxy.port) !== Number(before.proxy.port);
    // Config.patch merges in place, so the cache and the interceptor see the
    // new values through the references they already hold.
    const cfg = engine.config.patch(p);
    return { config: cfg, restartNeeded: !!portChanged };
  },

  async 'proxy.restart'() {
    await engine.proxy.restart();
    const ses = session.fromPartition(PARTITION, { cache: false });
    const { host, port } = engine.config.get().proxy;
    await ses.setProxy({
      proxyRules: `http=${host}:${port};https=${host}:${port}`,
      proxyBypassRules: '<-loopback>',
    });
    return { listening: engine.proxy.listening, host, port };
  },

  // ---- history ----------------------------------------------------------
  'history.list'(filter) { return engine.history.list(filter || {}); },
  'history.detail'(id) { return engine.history.detail(id); },
  'history.clear'() { return { cleared: engine.history.clear() }; },
  'history.curl'(id) {
    const curl = engine.history.toCurl(id);
    clipboard.writeText(curl);
    return { curl, copied: true };
  },
  async 'history.har'() {
    const out = await dialog.showSaveDialog(win, {
      title: 'Exporter l\'historique en HAR',
      defaultPath: path.join(app.getPath('downloads'), 'mini-browser-' + Date.now() + '.har'),
      filters: [{ name: 'HTTP Archive', extensions: ['har'] }],
    });
    if (out.canceled) return { canceled: true };
    engine.history.saveHar(out.filePath);
    return { file: out.filePath, entries: engine.history.toHar().log.entries.length };
  },

  // ---- intercept --------------------------------------------------------
  'intercept.mode'(mode) {
    engine.intercept.setMode(mode);
    engine.config.patch({ intercept: { mode } });
    return { mode };
  },
  'intercept.list'() { return engine.intercept.list(); },
  'intercept.resolve'(p) { return { ok: engine.intercept.resolve(p.id, p.decision) }; },
  'intercept.forwardAll'() { return { n: engine.intercept.forwardAll() }; },
  'intercept.dropAll'() { return { n: engine.intercept.dropAll() }; },

  // ---- cache ------------------------------------------------------------
  'cache.list'() { return { entries: engine.cache.list(), summary: engine.cache.summary() }; },
  'cache.detail'(key) { return engine.cache.detail(key); },
  'cache.remove'(key) {
    const ok = engine.cache.remove(key);
    return { ok, summary: engine.cache.summary() };
  },
  'cache.clear'() { return { n: engine.cache.clear(), summary: engine.cache.summary() }; },
  'cache.invalidate'() { return { n: engine.cache.invalidateAll(), summary: engine.cache.summary() }; },
  'cache.resetStats'() { engine.cache.resetStats(); return engine.cache.summary(); },
  'cache.open'() { shell.openPath(engine.cacheDir); return { dir: engine.cacheDir }; },
  'cache.openEntry'(key) {
    const d = engine.cache.detail(key);
    if (d) shell.showItemInFolder(d.files.json);
    return { ok: !!d };
  },

  // ---- CA ---------------------------------------------------------------
  async 'ca.export'() {
    const out = await dialog.showSaveDialog(win, {
      title: 'Exporter l\'autorite de certification locale',
      defaultPath: path.join(app.getPath('downloads'), 'mini-browser-ca.crt'),
      filters: [{ name: 'Certificat', extensions: ['crt', 'pem'] }],
    });
    if (out.canceled) return { canceled: true };
    fs.writeFileSync(out.filePath, engine.ca.caCertPem, 'utf8');
    return { file: out.filePath };
  },
  'ca.reveal'() { shell.showItemInFolder(engine.ca.caCertPath); return { path: engine.ca.caCertPath }; },

  // ---- repeater ---------------------------------------------------------
  'repeater.fromFlow'(id) {
    const f = engine.history.get(id);
    if (!f) return null;
    const d = engine.history.detail(id);
    return {
      raw: d.rawRequest,
      target: { scheme: f.scheme, host: f.host, port: f.port },
      version: f.clientVersion || 'HTTP/1.1',
    };
  },

  /*
   * A cached entry -> a CONDITIONAL request for the repeater. It carries the
   * validators the cache holds (If-None-Match <- ETag, If-Modified-Since <-
   * Last-Modified), exactly what the proxy sends when it revalidates, so a
   * server that still has the same version answers 304 Not Modified.
   */
  'repeater.fromCache'(key) {
    const d = engine.cache.detail(key);
    if (!d) return null;
    const m = d.meta;
    const def = (m.scheme === 'http' && Number(m.port) === 80) ||
      (m.scheme === 'https' && Number(m.port) === 443);
    const headers = [['Host', def ? m.host : m.host + ':' + m.port]];
    for (const [k, v] of m.requestHeaders || []) {
      // Range would turn the answer into a 206; validators are added below.
      if (/^(host|range|if-none-match|if-modified-since)$/i.test(k)) continue;
      headers.push([k, v]);
    }
    const validators = engine.cache.conditionalHeaders(m);
    let fallback = false;
    if (!validators.length) {
      // No ETag / Last-Modified stored: the best we can do is ask "changed
      // since the response was stored?". Many servers ignore it (-> 200).
      const date = R.getHeader(m.headers || [], 'date') || new Date(m.storedAt).toUTCString();
      validators.push(['If-Modified-Since', date]);
      fallback = true;
    }
    headers.push(...validators);
    return {
      raw: R.requestToRaw({ method: m.method || 'GET', target: m.target, version: '', headers, body: '' }),
      target: { scheme: m.scheme, host: m.host, port: m.port },
      version: 'auto',
      url: m.url,
      validators: validators.map(([k]) => k),
      fallback,
    };
  },

  async 'repeater.send'(p) {
    const parsed = R.parseRawRequest(p.raw);
    const spec = {
      scheme: p.target.scheme,
      host: p.target.host,
      port: Number(p.target.port),
      method: parsed.method,
      target: parsed.target,
      version: p.version === 'auto' ? '' : (p.version || parsed.version),
      headers: parsed.headers,
      body: parsed.body,
    };
    if (/^https?:\/\//i.test(parsed.target)) {
      try {
        const u = new URL(parsed.target);
        spec.scheme = u.protocol.replace(':', '');
        spec.host = u.hostname;
        spec.port = Number(u.port || (spec.scheme === 'https' ? 443 : 80));
        spec.target = (u.pathname || '/') + (u.search || '');
      } catch { /* keep */ }
    }
    const cfg = engine.config.get();
    const flow = engine.history.add({
      scheme: spec.scheme, host: spec.host, port: spec.port,
      method: spec.method, target: spec.target,
      url: engine.cache.urlOf(spec),
      clientVersion: spec.version || 'HTTP/1.1',
      requestHeaders: spec.headers,
      requestBody: spec.body,
      requestBytes: spec.body.length,
      requestContentType: R.getHeader(spec.headers, 'content-type') || '',
      origin: 'repeater',
    });
    send('mb:flow', engine.history.list({}).find((r) => r.id === flow.id));

    try {
      const up = await upstream.send(spec, {
        timeoutMs: cfg.proxy.upstreamTimeoutMs,
        verifyUpstream: cfg.proxy.verifyUpstream,
        maxBodyBytes: cfg.proxy.maxBodyBytes,
        defaultVersion: cfg.upstream.defaultVersion,
        exact: !!p.exact,
      });
      const dec = R.decodeBody(up.body, R.getHeader(up.headers, 'content-encoding'));
      const textish = R.isTextLike(R.getHeader(up.headers, 'content-type'), dec.body);
      engine.history.update(flow.id, {
        status: up.status,
        statusMessage: up.statusMessage,
        upstreamVersion: up.version,
        responseHeaders: up.headers,
        sentRaw: up.sent,
        responseBody: engine.history.keepBody(up.body).body,
        responseBytes: up.bodyBytes,
        responseContentType: R.getHeader(up.headers, 'content-type') || '',
        responseContentEncoding: R.getHeader(up.headers, 'content-encoding') || '',
        connectMs: up.timings.connectMs,
        ttfbMs: up.timings.ttfbMs,
        totalMs: up.timings.totalMs,
        tls: up.tls,
        cacheStatus: 'contourne',
        cacheReason: 'envoi direct depuis le repeater',
      });
      send('mb:flow', engine.history.list({}).find((r) => r.id === flow.id));
      return {
        ok: true,
        flowId: flow.id,
        status: up.status,
        statusMessage: up.statusMessage,
        version: up.version,
        timings: up.timings,
        tls: up.tls,
        sizes: { body: up.bodyBytes, request: spec.body.length },
        raw: R.responseToRaw({
          version: up.version,
          status: up.status,
          statusMessage: up.statusMessage,
          headers: up.headers,
          body: textish ? dec.body : Buffer.from(R.hexDump(dec.body)),
        }),
        bodyText: textish ? dec.body.toString('utf8') : R.hexDump(dec.body),
        preview: R.makePreview(R.getHeader(up.headers, 'content-type'), dec.body,
          engine.cache.urlOf(spec), { method: spec.method, status: up.status }),
        isText: textish,
        decodedFrom: dec.decoded ? dec.encoding : null,
        sent: up.sent,
        sentBytes: upstream.buildRawBytes(spec).length,
        mode: upstream.pickVersion(spec, { exact: !!p.exact, defaultVersion: cfg.upstream.defaultVersion }),
      };
    } catch (e) {
      engine.history.update(flow.id, { error: e.message, status: 0, totalMs: e.elapsedMs || 0 });
      send('mb:flow', engine.history.list({}).find((r) => r.id === flow.id));
      return { ok: false, error: e.message, code: e.code || null, mode: e.mode };
    }
  },

  // ---- misc -------------------------------------------------------------
  'clipboard.write'(text) { clipboard.writeText(String(text)); return { ok: true }; },
  'shell.openPath'(p) { shell.openPath(p); return { ok: true }; },
};

ipcMain.handle('mb', async (event, msg) => {
  const fn = handlers[msg && msg.action];
  if (!fn) throw new Error('action inconnue: ' + (msg && msg.action));
  try {
    return await fn(msg.payload);
  } catch (e) {
    return { __error: e.message, stack: e.stack };
  }
});

// -------------------------------------------------------------------- boot ---

app.whenReady().then(async () => {
  dbg('app pret');
  engine = buildEngine();
  dbg('moteur construit, dossier', DATA_DIR);
  wireEvents();
  try {
    await engine.proxy.start();
  } catch (e) {
    dialog.showErrorBox('Proxy indisponible',
      'Impossible d\'ecouter sur ' + engine.config.get().proxy.host + ':' +
      engine.config.get().proxy.port + '\n\n' + e.message +
      '\n\nChange le port dans data/config.json puis relance.');
    app.quit();
    return;
  }
  dbg('proxy a l ecoute', engine.config.get().proxy);
  await setupSession();
  dbg('session configuree', PARTITION);
  createWindow();
  dbg('fenetre creee');
  if (process.argv.includes('--mb-smoke')) runSmoke(win);
});

app.on('window-all-closed', async () => {
  if (engine) await engine.proxy.stop();
  app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
