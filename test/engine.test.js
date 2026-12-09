'use strict';
/**
 * Headless test of the engine (no Electron, no UI).
 *
 *   node test/engine.test.js
 *
 * Spins up a local origin server, the Mini Browser proxy in front of it, then
 * drives the whole pipeline: plain HTTP, TLS interception through CONNECT,
 * cache miss/hit/revalidation, request editing and dropping, HTTP/2 upstream.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const http2 = require('http2');
const zlib = require('zlib');
const net = require('net');
const tls = require('tls');

const { Config } = require('../src/config');
const { CertAuthority } = require('../src/ca');
const { HttpCache } = require('../src/cache');
const { Interceptor } = require('../src/intercept');
const { History } = require('../src/history');
const { MiniProxy } = require('../src/proxy');
const R = require('../src/rawhttp');
const upstream = require('../src/upstream');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mini-browser-test-'));
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + '\n       ' + (e && e.message));
  }
}

// ---------------------------------------------------------------- origin ---

function startOrigin() {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/cacheable') {
      const etag = '"v1"';
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'max-age=2' });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Cache-Control': 'max-age=2',
        ETag: etag,
      });
      return res.end('cacheable-body-' + hits);
    }
    if (url.pathname === '/binaire') {
      const buf = Buffer.alloc(256);
      for (let i = 0; i < 256; i++) buf[i] = i;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'max-age=60',
        'Content-Length': buf.length,
      });
      return res.end(buf);
    }
    if (url.pathname === '/gzip') {
      const gz = zlib.gzipSync(Buffer.from('texte-compresse-lisible'));
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'max-age=60',
        'Content-Length': gz.length,
      });
      return res.end(gz);
    }
    if (url.pathname === '/nostore') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end('never-stored');
    }
    if (url.pathname === '/echo') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      return req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          version: req.httpVersion,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h1>origine</h1>');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      hitCount: () => hits,
    }));
  });
}

/** TLS origin with its own throwaway certificate, speaking h1 and h2. */
function startTlsOrigin(ca) {
  const pair = ca.certFor('localhost');
  const server = http2.createSecureServer({
    key: pair.key,
    cert: pair.cert,
    allowHTTP1: true,
  });
  server.on('request', (req, res) => {
    const version = req.httpVersion || '2.0';
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('tls-origine HTTP/' + version);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// ------------------------------------------------------------- client ---

/** Plain GET through the proxy (absolute-form). */
function viaProxy(proxyPort, url, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: opts.method || 'GET',
      path: url,
      headers: Object.assign({ Host: u.host }, opts.headers),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        raw: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** CONNECT + TLS through the proxy, trusting the Mini Browser CA. */
function viaProxyTls(proxyPort, host, port, pathname, caPem) {
  return new Promise((resolve, reject) => {
    const connectReq = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: host + ':' + port,
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) return reject(new Error('CONNECT -> ' + res.statusCode));
      const secured = tls.connect({
        socket,
        servername: host,
        ca: [caPem],
        // the proxy mints a cert for `host` signed by our CA
      }, () => {
        const r = https.request({
          createConnection: () => secured,
          method: 'GET',
          path: pathname,
          headers: { Host: host + ':' + port },
          setHost: false,
        }, (resp) => {
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => resolve({
            status: resp.statusCode,
            headers: resp.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            peer: secured.getPeerCertificate(),
            authorized: secured.authorized,
          }));
        });
        r.on('error', reject);
        r.end();
      });
      secured.on('error', reject);
    });
    connectReq.on('error', reject);
    connectReq.end();
  });
}

// --------------------------------------------------------------- scenario ---

(async () => {
  console.log('Mini Browser — tests du moteur\n');

  const origin = await startOrigin();
  const config = new Config(tmp);
  config.patch({
    proxy: { port: 0, host: '127.0.0.1' },
    cache: { dir: path.join(tmp, 'cache') },
  });
  const ca = new CertAuthority(tmp).init();
  const cache = new HttpCache(path.join(tmp, 'cache'), config.get().cache);
  const intercept = new Interceptor(config.get().intercept);
  const history = new History({});
  const proxy = new MiniProxy({ config, ca, cache, intercept, history });

  // listen on an ephemeral port
  await new Promise((resolve, reject) => {
    proxy.tlsServer = http.createServer();
    proxy.tlsServer.on('request', (req, res) => proxy._onRequest(req, res, true));
    proxy.server = http.createServer();
    proxy.server.on('request', (req, res) => proxy._onRequest(req, res, false));
    proxy.server.on('connect', (req, s, h) => proxy._onConnect(req, s, h));
    proxy.server.listen(0, '127.0.0.1', resolve);
    proxy.server.once('error', reject);
  });
  const proxyPort = proxy.server.address().port;
  const base = 'http://127.0.0.1:' + origin.port;

  // --- raw codec -----------------------------------------------------------
  await test('codec: methode et version exotiques survivent au round-trip', () => {
    const raw = 'PROPFIND /dav HTTP/1.0\nHost: a.b\nX-Dup: 1\nX-Dup: 2\n\ncorps';
    const parsed = R.parseRawRequest(raw);
    assert.strictEqual(parsed.method, 'PROPFIND');
    assert.strictEqual(parsed.version, 'HTTP/1.0');
    assert.strictEqual(parsed.headers.length, 3);
    assert.strictEqual(parsed.body.toString(), 'corps');
    assert.strictEqual(R.requestToRaw(parsed).replace(/\r/g, ''), raw);
  });

  await test('codec: choix du chemin d\'envoi selon la version', () => {
    const spec = (v) => ({ version: v });
    assert.strictEqual(upstream.pickVersion(spec('HTTP/1.1'), {}), 'h1');
    assert.strictEqual(upstream.pickVersion(spec('HTTP/2'), {}), 'h2');
    assert.strictEqual(upstream.pickVersion(spec('HTTP/1.0'), {}), 'raw');
    assert.strictEqual(upstream.pickVersion(spec('ICY/1.0'), {}), 'raw');
    assert.strictEqual(upstream.pickVersion(spec('HTTP/3'), {}), 'h3');
    assert.strictEqual(upstream.pickVersion(spec(''), {}), 'auto');
    assert.strictEqual(upstream.pickVersion(spec('HTTP/1.1'), { exact: true }), 'raw');
  });

  // --- plain HTTP ----------------------------------------------------------
  await test('proxy: GET http simple', async () => {
    const r = await viaProxy(proxyPort, base + '/');
    assert.strictEqual(r.status, 200);
    assert.match(r.body, /origine/);
    assert.strictEqual(r.headers['x-minibrowser-cache'], 'NOT-STORED',
      'page sans Cache-Control ni validateur: pas stockee');
  });

  // --- cache ---------------------------------------------------------------
  await test('cache: miss puis hit servi depuis le disque', async () => {
    const before = origin.hitCount();
    const first = await viaProxy(proxyPort, base + '/cacheable');
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.headers['x-minibrowser-cache'], 'STORED');
    const second = await viaProxy(proxyPort, base + '/cacheable');
    assert.strictEqual(second.headers['x-minibrowser-cache'], 'HIT');
    assert.strictEqual(second.body, first.body, 'meme corps servi depuis le cache');
    assert.ok(second.headers.age !== undefined, 'en-tete Age ajoute');
    assert.strictEqual(origin.hitCount(), before + 1, 'un seul aller a l\'origine');
  });

  await test('cache: une seule entree .json contenant le corps', () => {
    const dir = path.join(tmp, 'cache');
    const files = fs.readdirSync(dir);
    assert.ok(!files.some((f) => f.endsWith('.bin')), 'aucun fichier .bin ne doit rester');
    const file = files.find((f) => f.endsWith('.json') && f !== '_stats.json');
    assert.ok(file, 'une entree .json existe');
    const entry = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    assert.strictEqual(entry.bodyEncoding, 'utf8', 'corps texte stocke en clair');
    assert.match(entry.body, /cacheable-body/, 'le corps est lisible dans le JSON');
    assert.ok(Array.isArray(entry.headers) && entry.headers.length, 'en-tetes stockes');
    assert.ok(entry.lifetimeSec >= 1, 'duree de vie lue dans Cache-Control');
    assert.ok(entry.fetchMs >= 0, 'duree du fetch initial enregistree');
    assert.strictEqual(entry.size, Buffer.byteLength(entry.body), 'taille coherente');
  });

  await test('cache: corps binaire stocke en base64 dans le meme fichier', async () => {
    const r = await viaProxy(proxyPort, base + '/binaire');
    assert.strictEqual(r.status, 200);
    const meta = [...cache.entries.values()].find((m) => m.url.endsWith('/binaire'));
    assert.ok(meta, 'entree binaire stockee');
    assert.strictEqual(meta.bodyEncoding, 'base64');
    const back = cache.bodyOf(meta.key);
    assert.strictEqual(back.length, 256, 'corps binaire restitue a l identique');
    assert.strictEqual(back[0], 0);
    assert.strictEqual(back[255], 255);
  });

  await test('cache: reponse compressee stockee decompressee et lisible', async () => {
    const r = await viaProxy(proxyPort, base + '/gzip');
    assert.strictEqual(r.status, 200);
    // on a miss the original compressed bytes are relayed untouched
    assert.strictEqual(r.headers['content-encoding'], 'gzip');
    assert.strictEqual(zlib.gunzipSync(r.raw).toString(),
      'texte-compresse-lisible', 'le corps relaye reste le gzip du serveur');
    const meta = [...cache.entries.values()].find((m) => m.url.endsWith('/gzip'));
    assert.strictEqual(meta.storedDecodedFrom, 'gzip');
    assert.strictEqual(meta.bodyEncoding, 'utf8');
    assert.strictEqual(meta.body, 'texte-compresse-lisible');
    assert.ok(!R.getHeader(meta.headers, 'content-encoding'),
      'Content-Encoding retire des en-tetes stockes');
    const second = await viaProxy(proxyPort, base + '/gzip');
    assert.strictEqual(second.headers['x-minibrowser-cache'], 'HIT');
    assert.strictEqual(second.body, 'texte-compresse-lisible', 'le hit sert le corps decompresse');
    const hitFlow = history.list().find((f) => f.target === '/gzip');
    assert.strictEqual(hitFlow.status, 304, 'historique: un hit du cache s affiche en 304');
  });

  await test('cache: no-store n\'est pas stocke', async () => {
    const r = await viaProxy(proxyPort, base + '/nostore');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers['x-minibrowser-cache'], 'NOT-STORED');
    assert.ok(!cache.list().some((e) => e.url.endsWith('/nostore')));
  });

  await test('cache: revalidation 304 reutilise le corps stocke', async () => {
    const entry = cache.list().find((e) => e.url.endsWith('/cacheable'));
    // simulate 10 s of elapsed time: max-age=2 is now exceeded
    cache.entries.get(entry.key).storedAt = Date.now() - 10000;
    const r = await viaProxy(proxyPort, base + '/cacheable');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers['x-minibrowser-cache'], 'REVALIDATED');
    assert.match(r.body, /cacheable-body/);
    assert.ok(cache.entries.get(entry.key).revalidations >= 1);
    const flow = history.list().find((f) => f.target === '/cacheable');
    assert.strictEqual(flow.status, 304, 'historique: une revalidation s affiche en 304');
  });

  await test('cache: vidage du dossier', async () => {
    const n = cache.clear();
    assert.ok(n >= 1);
    const left = fs.readdirSync(path.join(tmp, 'cache'))
      .filter((f) => f.endsWith('.json') && f !== '_stats.json');
    assert.strictEqual(left.length, 0);
  });

  // --- interception --------------------------------------------------------
  await test('interception: requete gelee puis modifiee (methode, en-tete, corps)', async () => {
    intercept.setMode('request');
    config.get().intercept.skipStatic = false;
    const held = [];
    intercept.once('pending', (item) => {
      held.push(item);
      const edited = item.raw
        .replace(/^GET /, 'PATCH ')
        .replace('/echo', '/echo?modifie=1')
        + 'charge-utile-injectee';
      intercept.resolve(item.id, { action: 'forward', raw: edited });
    });
    const r = await viaProxy(proxyPort, base + '/echo');
    intercept.setMode('off');
    assert.strictEqual(held.length, 1, 'la requete a bien ete gelee');
    const echoed = JSON.parse(r.body);
    assert.strictEqual(echoed.method, 'PATCH', 'methode changee');
    assert.strictEqual(echoed.url, '/echo?modifie=1', 'cible changee');
    assert.strictEqual(echoed.body, 'charge-utile-injectee', 'corps injecte');
    assert.strictEqual(echoed.headers['content-length'], String('charge-utile-injectee'.length),
      'Content-Length recalcule');
    const flow = history.list().find((f) => f.target.startsWith('/echo'));
    assert.ok(flow.requestModified, 'le flux est marque comme modifie');
    assert.ok(flow.heldRequestMs >= 0, 'duree de gel enregistree');
  });

  await test('interception: reponse gelee puis modifiee (statut, en-tete, corps)', async () => {
    intercept.setMode('response');
    intercept.once('pending', (item) => {
      const edited = item.raw
        .replace(/^HTTP\/1\.1 200[^\n]*/, 'HTTP/1.1 418 Je suis une theiere')
        .replace(/\n\n[\s\S]*$/, '\nX-Ajoute: oui\n\ncorps-reecrit');
      intercept.resolve(item.id, { action: 'forward', raw: edited });
    });
    const r = await viaProxy(proxyPort, base + '/');
    intercept.setMode('off');
    assert.strictEqual(r.status, 418, 'statut reecrit');
    assert.strictEqual(r.headers['x-ajoute'], 'oui', 'en-tete ajoute');
    assert.strictEqual(r.body, 'corps-reecrit', 'corps reecrit');
    assert.strictEqual(r.headers['x-minibrowser-modified'], 'response');
  });

  await test('interception: abandon de la requete', async () => {
    intercept.setMode('request');
    intercept.once('pending', (item) => intercept.resolve(item.id, { action: 'drop' }));
    const r = await viaProxy(proxyPort, base + '/');
    intercept.setMode('off');
    assert.strictEqual(r.status, 499);
    assert.match(r.body, /Abandonner|abandonn/i);
  });

  await test('interception: hors scope = aucun gel', async () => {
    intercept.setMode('both');
    config.get().intercept.scopeHosts = ['exemple-absent.test'];
    let pended = false;
    const onPending = () => { pended = true; };
    intercept.on('pending', onPending);
    const r = await viaProxy(proxyPort, base + '/');
    intercept.off('pending', onPending);
    config.get().intercept.scopeHosts = [];
    intercept.setMode('off');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(pended, false);
  });

  // --- TLS interception ----------------------------------------------------
  const tlsOrigin = await startTlsOrigin(ca);
  await test('MITM: CONNECT intercepte, certificat signe par notre CA', async () => {
    const r = await viaProxyTls(proxyPort, 'localhost', tlsOrigin.port, '/', ca.caCertPem);
    assert.strictEqual(r.status, 200);
    assert.match(r.body, /tls-origine/);
    assert.strictEqual(r.authorized, true, 'le client valide la chaine via notre CA');
    assert.match(String(r.peer.issuer.CN), /Mini Browser CA/);
    const flow = history.list().find((f) => f.scheme === 'https' && f.host === 'localhost');
    assert.ok(flow, 'le flux https apparait dans l\'historique');
    assert.ok(flow.status === 200);
  });

  await test('MITM: HTTP/2 vers l\'origine, HTTP/1.1 vers le navigateur', async () => {
    config.patch({ upstream: { defaultVersion: 'h2' } });
    const r = await viaProxyTls(proxyPort, 'localhost', tlsOrigin.port, '/h2', ca.caCertPem);
    assert.strictEqual(r.status, 200);
    const flow = history.list().find((f) => f.target === '/h2');
    assert.strictEqual(flow.httpVersion, 'HTTP/2', 'amont en HTTP/2');
    assert.strictEqual(flow.clientVersion, 'HTTP/1.1', 'aval en HTTP/1.1');
    config.patch({ upstream: { defaultVersion: 'auto' } });
  });

  await test('amont: version auto negociee par ALPN', async () => {
    const r = await upstream.send({
      scheme: 'https', host: 'localhost', port: tlsOrigin.port,
      method: 'GET', target: '/', version: '',
      headers: [['Host', 'localhost']], body: Buffer.alloc(0),
    }, { verifyUpstream: false });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.tls.alpn, 'h2', 'ALPN a choisi h2');
    assert.strictEqual(r.version, 'HTTP/2');
  });

  await test('amont: envoi d\'octets exacts (HTTP/1.0 ecrit a la main)', async () => {
    const r = await upstream.send({
      scheme: 'http', host: '127.0.0.1', port: origin.port,
      method: 'GET', target: '/', version: 'HTTP/1.0',
      headers: [['Host', '127.0.0.1'], ['Connection', 'close']],
      body: Buffer.alloc(0),
    }, { exact: true });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.raw, true, 'chemin brut utilise');
  });

  // --- exports -------------------------------------------------------------
  await test('export: HAR et curl', () => {
    const har = history.toHar();
    assert.strictEqual(har.log.version, '1.2');
    assert.ok(har.log.entries.length > 3);
    const first = history.list().find((f) => f.status === 200);
    const curl = history.toCurl(first.id);
    assert.match(curl, /^curl -i -X GET/);
  });

  await test('historique: detail avec requete et reponse brutes', () => {
    const row = history.list().find((f) => f.status === 200 && !f.tunnel);
    const d = history.detail(row.id);
    assert.match(d.rawRequest, /^[A-Z]+ \S+ HTTP\//);
    assert.match(d.rawResponse, /^HTTP\/[\d.]+ \d{3}/);
    assert.ok(d.meta.timings.totalMs >= 0);
  });

  await test('apercu: HTML, texte, image et binaire decrits pour l onglet Rendu', () => {
    const page = R.makePreview('text/html; charset=utf-8',
      Buffer.from('<html><head></head><body>salut</body></html>'), 'https://ex.test/a',
      { method: 'GET', status: 200 });
    assert.strictEqual(page.kind, 'html');
    assert.strictEqual(page.url, 'https://ex.test/a');
    assert.strictEqual(page.method, 'GET');
    assert.strictEqual(page.status, 200);

    const json = R.makePreview('application/json', Buffer.from('{"a":1}'), '');
    assert.strictEqual(json.kind, 'text');

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const img = R.makePreview('image/png', png, '');
    assert.strictEqual(img.kind, 'image');
    assert.strictEqual(img.dataUrl, 'data:image/png;base64,' + png.toString('base64'));

    assert.strictEqual(R.makePreview('font/woff2', Buffer.from([0, 1, 2, 3]), '').kind, 'binary');
    assert.strictEqual(R.makePreview('text/html', Buffer.alloc(0), '').kind, 'empty');
    assert.strictEqual(
      R.makePreview('text/plain', Buffer.alloc(R.PREVIEW_MAX_BYTES + 1, 0x41), '').kind, 'too-big');
  });

  await test('apercu: le detail d un flux porte l apercu de la reponse', () => {
    const row = history.list().find((f) => f.status === 200 && !f.tunnel);
    const d = history.detail(row.id);
    assert.ok(d.responsePreview, 'apercu absent du detail');
    assert.ok(['html', 'text', 'image', 'binary', 'empty'].includes(d.responsePreview.kind),
      'genre inattendu: ' + d.responsePreview.kind);
  });

  // --- teardown ------------------------------------------------------------
  await new Promise((r) => proxy.server.close(r));
  origin.server.close();
  tlsOrigin.server.close();

  console.log('\n' + passed + ' reussis, ' + failed + ' echoues');
  console.log('dossier de test: ' + tmp);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('erreur fatale du scenario:', e);
  process.exit(1);
});
