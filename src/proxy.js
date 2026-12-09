'use strict';
/**
 * The intercepting proxy.
 *
 *   browser --(HTTP absolute-form)--> us --> origin
 *   browser --(CONNECT host:443)----> us: we answer 200, hand the browser a
 *                                     certificate minted by our own CA, read
 *                                     the plaintext request, and open our own
 *                                     TLS connection to the real origin.
 *
 * Every exchange goes through the same pipeline:
 *
 *   read request -> [INTERCEPT request] -> cache lookup -> upstream send
 *                -> [INTERCEPT response] -> cache store -> answer the browser
 *
 * "INTERCEPT" steps simply await the UI, so the TCP exchange stays open and the
 * tab keeps loading until the user forwards or drops.
 */
const http = require('http');
const net = require('net');
const tls = require('tls');
const { EventEmitter } = require('events');
const R = require('./rawhttp');
const upstream = require('./upstream');

const BRAND = 'Mini Browser';

/**
 * Internal (French, shown in the UI) cache status -> ASCII token for the
 * X-MiniBrowser-Cache header, so it stays readable in devtools and curl.
 */
const CACHE_TOKEN = {
  HIT: 'HIT',
  MISS: 'MISS',
  STOCKE: 'STORED',
  'NON STOCKE': 'NOT-STORED',
  REVALIDE: 'REVALIDATED',
  REVALIDATION: 'REVALIDATING',
  CONTOURNE: 'BYPASS',
  STREAMED: 'STREAMED',
};

function splitHostPort(authority, fallbackPort) {
  const s = String(authority || '');
  const m = /^\[(.+)\](?::(\d+))?$/.exec(s);              // [::1]:443
  if (m) return { host: m[1], port: Number(m[2] || fallbackPort) };
  const i = s.lastIndexOf(':');
  if (i > 0 && /^\d+$/.test(s.slice(i + 1))) {
    return { host: s.slice(0, i), port: Number(s.slice(i + 1)) };
  }
  return { host: s, port: fallbackPort };
}

function matchesAny(list, host) {
  for (const p of list || []) {
    const s = String(p).trim();
    if (!s) continue;
    if (s.startsWith('*.') && host.endsWith(s.slice(1))) return true;
    if (host === s || host.includes(s)) return true;
  }
  return false;
}

class MiniProxy extends EventEmitter {
  constructor(deps) {
    super();
    this.config = deps.config;          // Config instance
    this.ca = deps.ca;
    this.cache = deps.cache;
    this.intercept = deps.intercept;
    this.history = deps.history;
    this.server = null;
    this.tlsServer = null;
    this.sockets = new Set();
    this.listening = false;
  }

  get cfg() { return this.config.get(); }

  // ------------------------------------------------------------ lifecycle ---

  start() {
    const { host, port } = this.cfg.proxy;
    this.tlsServer = http.createServer();
    this.tlsServer.on('request', (req, res) => this._onRequest(req, res, true));
    this.tlsServer.on('upgrade', (req, socket, head) => this._onUpgrade(req, socket, head, true));
    this.tlsServer.on('clientError', (e, socket) => socket.destroy());

    this.server = http.createServer();
    this.server.on('request', (req, res) => this._onRequest(req, res, false));
    this.server.on('connect', (req, socket, head) => this._onConnect(req, socket, head));
    this.server.on('upgrade', (req, socket, head) => this._onUpgrade(req, socket, head, false));
    this.server.on('clientError', (e, socket) => {
      if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });

    return this._listen(host, port, 20);
  }

  /**
   * Listen on `port`, falling back to the next free one when it is taken
   * (port 8080 is popular). The port actually used is written back to the
   * config so the UI and the browser session agree on it.
   */
  _listen(host, port, attemptsLeft) {
    return new Promise((resolve, reject) => {
      // Note: listen(port, host, cb) would register cb as a persistent
      // 'listening' listener, so a failed attempt's callback would still fire
      // once a later port binds. We attach and detach both handlers by hand.
      const cleanup = () => {
        this.server.removeListener('error', onError);
        this.server.removeListener('listening', onListening);
      };
      const onError = (e) => {
        cleanup();
        // EADDRINUSE: taken by another process.
        // EACCES on Windows: the port sits in a reserved/excluded range
        // (Hyper-V, WinNAT...) even when nothing is listening on it.
        const busy = e.code === 'EADDRINUSE' || e.code === 'EACCES';
        if (busy && attemptsLeft > 0) {
          const next = port + 1;
          this.emit('log', {
            level: 'warn',
            msg: 'port ' + port + ' indisponible (' + e.code + '), essai sur ' + next,
          });
          this._listen(host, next, attemptsLeft - 1).then(resolve, reject);
        } else reject(e);
      };
      const onListening = () => {
        cleanup();
        const actual = this.server.address();
        const realPort = actual && actual.port ? actual.port : port;
        this.listening = true;
        this.port = realPort;
        if (Number(this.cfg.proxy.port) !== realPort) {
          this.config.patch({ proxy: { port: realPort } });
        }
        this.emit('listening', { host, port: realPort });
        resolve({ host, port: realPort });
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, host);
    });
  }

  stop() {
    this.listening = false;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  // -------------------------------------------------------------- CONNECT ---

  _onConnect(req, clientSocket, head) {
    const { host, port } = splitHostPort(req.url, 443);
    const blind = matchesAny(this.cfg.proxy.tunnelOnly, host);

    if (blind) return this._blindTunnel(req, clientSocket, head, host, port);

    clientSocket.on('error', () => clientSocket.destroy());
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n' +
      'Proxy-Agent: ' + BRAND + '\r\n\r\n');
    if (head && head.length) clientSocket.unshift(head);

    let pair;
    try {
      pair = this.ca.certFor(host);
    } catch (e) {
      this.emit('log', { level: 'error', msg: 'certificat impossible pour ' + host + ': ' + e.message });
      return clientSocket.destroy();
    }

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: pair.key,
      cert: pair.cert,
      // We deliberately offer only http/1.1 to the browser: the plaintext we
      // then show in the Intercept panel is readable, editable HTTP/1.1 text.
      // The version used towards the origin is chosen separately (see upstream).
      ALPNProtocols: ['http/1.1'],
      SNICallback: (servername, cb) => {
        try {
          const p = this.ca.certFor(servername || host);
          cb(null, tls.createSecureContext({ key: p.key, cert: p.cert }));
        } catch (e) { cb(e); }
      },
    });
    tlsSocket.__mitm = { host, port };
    tlsSocket.on('error', () => tlsSocket.destroy());
    this.tlsServer.emit('connection', tlsSocket);
  }

  _blindTunnel(req, clientSocket, head, host, port) {
    const flow = this.history.add({
      scheme: 'https', host, port, method: 'CONNECT',
      target: host + ':' + port, url: 'https://' + host + ':' + port,
      clientVersion: 'HTTP/' + req.httpVersion,
      requestHeaders: R.headerPairsFromRaw(req.rawHeaders),
      tunnel: true, status: 200, statusMessage: 'Tunnel (non intercepte)',
      cacheStatus: 'contourne', cacheReason: 'tunnel aveugle (hors MITM)',
      responseBytes: 0, requestBytes: 0,
    });
    this.emit('flow', flow.id);

    const srv = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) srv.write(head);
      srv.pipe(clientSocket);
      clientSocket.pipe(srv);
    });
    let bytes = 0;
    srv.on('data', (c) => { bytes += c.length; });
    const done = () => {
      this.history.update(flow.id, {
        responseBytes: bytes,
        totalMs: Date.now() - flow.startedAt,
      });
      this.emit('flow', flow.id);
    };
    srv.on('close', done);
    srv.on('error', (e) => {
      this.history.update(flow.id, { error: e.message, status: 502 });
      this.emit('flow', flow.id);
      clientSocket.destroy();
    });
    clientSocket.on('error', () => srv.destroy());
  }

  // ------------------------------------------------------------- WebSocket ---

  _onUpgrade(req, clientSocket, head, isTls) {
    const t = this._targetOf(req, isTls);
    if (!t) return clientSocket.destroy();
    const flow = this.history.add({
      scheme: t.scheme, host: t.host, port: t.port, method: req.method,
      target: t.target, url: t.url, clientVersion: 'HTTP/' + req.httpVersion,
      requestHeaders: R.headerPairsFromRaw(req.rawHeaders),
      websocket: true, cacheStatus: 'contourne', cacheReason: 'WebSocket (relais transparent)',
      requestBytes: 0, responseBytes: 0,
    });
    this.emit('flow', flow.id);

    const raw = upstream.buildRawBytes({
      method: req.method,
      target: t.target,
      version: 'HTTP/1.1',
      headers: R.headerPairsFromRaw(req.rawHeaders),
      body: Buffer.alloc(0),
    });

    const onReady = (srv) => {
      srv.write(raw);
      if (head && head.length) srv.write(head);
      srv.pipe(clientSocket);
      clientSocket.pipe(srv);
      let up = 0;
      let down = 0;
      srv.on('data', (c) => { down += c.length; });
      clientSocket.on('data', (c) => { up += c.length; });
      const done = () => {
        this.history.update(flow.id, {
          status: flow.status || 101,
          statusMessage: 'WebSocket ferme',
          requestBytes: up,
          responseBytes: down,
          totalMs: Date.now() - flow.startedAt,
        });
        this.emit('flow', flow.id);
      };
      srv.on('close', done);
      srv.on('error', done);
    };

    const srv = t.scheme === 'https'
      ? tls.connect({ host: t.host, port: t.port, servername: net.isIP(t.host) ? undefined : t.host, rejectUnauthorized: !!this.cfg.proxy.verifyUpstream }, () => onReady(srv))
      : net.connect(t.port, t.host, () => onReady(srv));
    srv.on('error', (e) => {
      this.history.update(flow.id, { error: e.message, status: 502 });
      this.emit('flow', flow.id);
      clientSocket.destroy();
    });
    clientSocket.on('error', () => srv.destroy());
  }

  // --------------------------------------------------------------- routing ---

  _targetOf(req, isTls) {
    if (isTls) {
      const m = req.socket.__mitm || {};
      const hostHeader = req.headers.host;
      const host = m.host || splitHostPort(hostHeader, 443).host;
      const port = m.port || 443;
      const def = Number(port) === 443;
      return {
        scheme: 'https', host, port, target: req.url,
        url: 'https://' + (def ? host : host + ':' + port) + req.url,
      };
    }
    if (/^https?:\/\//i.test(req.url)) {
      let u;
      try { u = new URL(req.url); } catch { return null; }
      const scheme = u.protocol.replace(':', '');
      const port = Number(u.port || (scheme === 'https' ? 443 : 80));
      return {
        scheme, host: u.hostname, port,
        target: (u.pathname || '/') + (u.search || ''),
        url: req.url,
      };
    }
    return null;   // origin-form: a direct hit on the proxy port
  }

  // --------------------------------------------------------------- request ---

  async _onRequest(req, res, isTls) {
    const t = this._targetOf(req, isTls);
    if (!t) return this._serveLocal(req, res);

    const t0 = Date.now();
    const cfg = this.cfg;
    let body;
    try {
      body = await this._readBody(req, cfg.proxy.maxBodyBytes);
    } catch (e) {
      return this._error(res, 400, 'Corps de requete illisible', e.message);
    }

    const reqHeaders = R.headerPairsFromRaw(req.rawHeaders);
    const kept = this.history.keepBody(body);
    const flow = this.history.add({
      scheme: t.scheme, host: t.host, port: t.port,
      method: req.method, target: t.target, url: t.url,
      clientVersion: 'HTTP/' + req.httpVersion,
      requestHeaders: reqHeaders,
      requestBody: kept.body,
      requestBodyKept: kept.kept,
      requestBytes: body.length,
      requestContentType: R.getHeader(reqHeaders, 'content-type') || '',
      requestContentEncoding: R.getHeader(reqHeaders, 'content-encoding') || '',
      startedAt: t0,
      origin: 'navigateur',
    });
    this.emit('flow', flow.id);

    let spec = {
      scheme: t.scheme, host: t.host, port: t.port,
      method: req.method, target: t.target,
      version: '',                             // '' = auto (ALPN)
      headers: R.stripHopByHop(reqHeaders),
      body,
    };
    let exact = false;

    // ---- 1. intercept the request -----------------------------------------
    const summary = this._summary(flow);
    if (this.intercept.inScope(summary, 'request')) {
      const dec = R.decodeBody(body, R.getHeader(reqHeaders, 'content-encoding'));
      const textish = R.isTextLike(R.getHeader(reqHeaders, 'content-type'), dec.body);
      const rawText = R.requestToRaw({
        method: spec.method, target: spec.target,
        version: 'HTTP/' + req.httpVersion,
        headers: spec.headers,
        body: textish ? dec.body : Buffer.alloc(0),
      });
      const decision = await this.intercept.hold('request', {
        flow: summary,
        raw: rawText,
        meta: {
          scheme: t.scheme, host: t.host, port: t.port,
          decodedFrom: dec.decoded ? dec.encoding : null,
          binaryBody: !textish && body.length > 0,
          bodyBytes: body.length,
          defaultVersion: cfg.upstream.defaultVersion,
        },
      });
      this.history.update(flow.id, { heldRequestMs: decision.heldMs || 0 });

      if (decision.action === 'drop') {
        this.history.update(flow.id, {
          status: 0, statusMessage: 'abandonnee', error: 'Requete abandonnee (drop)',
          totalMs: Date.now() - t0, cacheStatus: 'contourne', cacheReason: 'requete abandonnee',
        });
        this.emit('flow', flow.id);
        if (!res.headersSent) {
          this._error(res, 499, 'Requete abandonnee', 'Tu as cliqué « Abandonner » dans le panneau Interception.');
        }
        return;
      }
      if (typeof decision.raw === 'string' && decision.raw !== rawText) {
        spec = this._applyEditedRequest(spec, decision.raw, dec.decoded ? dec.encoding : null, textish ? null : body);
        this.history.update(flow.id, {
          requestModified: true,
          method: spec.method,
          target: spec.target,
          host: spec.host,
          port: spec.port,
          scheme: spec.scheme,
          url: this.cache.urlOf(spec),
          requestHeaders: spec.headers,
          requestBody: this.history.keepBody(spec.body).body,
          requestBytes: spec.body.length,
          clientVersion: spec.version || 'HTTP/1.1',
        });
      }
      // 'auto' means: let ALPN pick h2 or http/1.1 towards the origin.
      if (decision.version) spec.version = decision.version === 'auto' ? '' : decision.version;
      exact = !!decision.exact;
      if (decision.stopIntercepting) this.intercept.setMode('off');
    } else if (cfg.upstream.defaultVersion === 'h1') spec.version = 'HTTP/1.1';
    else if (cfg.upstream.defaultVersion === 'h2') spec.version = 'HTTP/2';

    // ---- 2. cache lookup ---------------------------------------------------
    let candidate = null;
    const hit = this.cache.lookup(spec);
    if (hit && hit.state === 'fresh') {
      return this._serveFromCache(flow, spec, hit, res, t0);
    }
    if (hit) {
      candidate = hit;
      for (const [k, v] of hit.conditional) spec.headers = R.setHeader(spec.headers, k, v);
      this.history.update(flow.id, {
        cacheStatus: 'revalidation',
        cacheReason: 'entree ' + hit.state + ' -> requete conditionnelle',
        cacheKey: hit.entry.key,
      });
    } else {
      this.cache.miss();
    }

    // ---- 3. send upstream --------------------------------------------------
    let holdResponse = this.intercept.inScope(
      Object.assign({}, summary, { method: spec.method, host: spec.host }), 'response',
    );
    let headWritten = false;
    let streamNote = '';

    // Start writing to the browser straight away (no buffering, so no intercept
    // and no caching for this flow).
    const startStreaming = (ctx, why) => {
      if (res.writableEnded || res.destroyed || res.headersSent) return null;
      const headers = this._clientHeaders(ctx.headers, null, {
        cache: 'STREAMED', flowId: flow.id,
      });
      try {
        res.writeHead(ctx.status, ctx.statusMessage || undefined, R.flatten(headers));
      } catch { return null; }
      headWritten = true;
      streamNote = why;
      holdResponse = false;
      return res;
    };

    const opts = {
      timeoutMs: cfg.proxy.upstreamTimeoutMs,
      verifyUpstream: cfg.proxy.verifyUpstream,
      maxBodyBytes: cfg.proxy.maxBodyBytes,
      defaultVersion: cfg.upstream.defaultVersion === 'auto' ? 'auto' : cfg.upstream.defaultVersion,
      exact,
      // Decision taken when the response headers arrive.
      sink: (ctx) => {
        const why = this._streamReason(ctx, holdResponse || !!candidate);
        return why ? startStreaming(ctx, why) : null;
      },
      // Safety net: body turned out bigger than we are willing to hold.
      lateSink: (ctx) => startStreaming(ctx, 'corps > ' + cfg.proxy.maxBodyBytes + ' octets'),
    };

    let up;
    try {
      up = await upstream.send(spec, opts);
    } catch (e) {
      this.history.update(flow.id, {
        error: e.message, status: 502, statusMessage: 'Erreur proxy',
        totalMs: Date.now() - t0, cacheStatus: 'contourne', cacheReason: 'echec amont',
      });
      this.emit('flow', flow.id);
      if (!headWritten && !res.headersSent) {
        this._error(res, 502, 'Impossible de joindre ' + spec.host,
          e.message + (e.code ? ' (' + e.code + ')' : ''));
      } else res.destroy();
      return;
    }

    let resHeaders = up.headers;
    let resBody = up.body;
    let status = up.status;
    let statusMessage = up.statusMessage;
    let modified = false;
    let cacheStatus = candidate ? 'revalidation' : 'miss';
    let cacheReason = '';

    // ---- 4. 304 on a conditional request -> serve the stored body ----------
    if (candidate && status === 304) {
      this.cache.refresh(candidate.entry, { headers: resHeaders });
      status = candidate.entry.status;
      statusMessage = candidate.entry.statusMessage;
      resHeaders = candidate.entry.headers;
      resBody = candidate.body;
      cacheStatus = 'revalide';
      cacheReason = '304 du serveur -> corps repris du cache (' + candidate.body.length + ' o)';
      this.cache.hit(candidate.entry, Date.now() - t0);
    }

    this.history.update(flow.id, {
      upstreamVersion: up.version,
      sentRaw: up.sent,
      connectMs: up.timings.connectMs,
      ttfbMs: up.timings.ttfbMs,
      upstreamMs: up.timings.totalMs,
      tls: up.tls,
      responseContentType: R.getHeader(resHeaders, 'content-type') || '',
      responseContentEncoding: R.getHeader(resHeaders, 'content-encoding') || '',
    });

    // ---- 5. intercept the response ----------------------------------------
    if (holdResponse && !up.piped) {
      const ctEnc = R.getHeader(resHeaders, 'content-encoding');
      const dec = R.decodeBody(resBody, ctEnc);
      const ct = R.getHeader(resHeaders, 'content-type');
      const textish = R.isTextLike(ct, dec.body);
      const rawText = R.responseToRaw({
        version: up.version, status, statusMessage,
        headers: resHeaders,
        body: textish ? dec.body : Buffer.alloc(0),
      });
      const decision = await this.intercept.hold('response', {
        flow: Object.assign({}, this._summary(this.history.get(flow.id)), {
          status, statusMessage, responseContentType: ct || '',
        }),
        raw: rawText,
        meta: {
          scheme: spec.scheme, host: spec.host, port: spec.port,
          decodedFrom: dec.decoded ? dec.encoding : null,
          binaryBody: !textish && dec.body.length > 0,
          bodyBytes: dec.body.length,
          hexPreview: textish ? null : R.hexDump(dec.body, 2048),
        },
      });
      this.history.update(flow.id, { heldResponseMs: decision.heldMs || 0 });

      if (decision.action === 'drop') {
        this.history.update(flow.id, {
          status: 0, statusMessage: 'reponse abandonnee',
          error: 'Reponse abandonnee (drop)', totalMs: Date.now() - t0,
        });
        this.emit('flow', flow.id);
        res.destroy();
        return;
      }
      if (typeof decision.raw === 'string' && decision.raw !== rawText) {
        const edited = R.parseRawResponse(decision.raw);
        status = edited.status;
        statusMessage = edited.statusMessage;
        resHeaders = edited.headers;
        resBody = edited.body;
        modified = true;
        if (dec.decoded) resHeaders = R.removeHeader(resHeaders, 'content-encoding');
      } else if (dec.decoded && textish) {
        // not modified: keep the original compressed bytes as-is
      }
    }

    // ---- 6. store in cache -------------------------------------------------
    if (!up.piped && !up.truncated) {
      const storeRes = {
        status, statusMessage, version: up.version,
        headers: resHeaders, body: resBody,
        truncated: up.truncated,
        timings: up.timings,
      };
      if (cacheStatus !== 'revalide') {
        const out = this.cache.store(spec, storeRes, { fetchMs: up.timings.totalMs });
        if (out.stored) {
          cacheStatus = 'stocke';
          cacheReason = 'duree de vie: ' + out.reason + ' (' + out.entry.lifetimeSec + ' s)';
          this.history.update(flow.id, { cacheKey: out.entry.key });
        } else if (!cacheReason) {
          cacheStatus = 'non stocke';
          cacheReason = out.reason;
        }
      }
    } else {
      cacheStatus = 'non stocke';
      cacheReason = up.piped
        ? 'reponse relayee en flux (' + (streamNote || 'flux continu') + ')'
        : 'corps tronque a ' + cfg.proxy.maxBodyBytes + ' octets';
    }

    // ---- 7. answer the browser --------------------------------------------
    const totalMs = Date.now() - t0;
    const fromCache = cacheStatus === 'revalide' && !modified;
    this.history.update(flow.id, {
      // revalidated by the server (304) -> history shows 304, browser gets the stored body
      status: fromCache ? 304 : status,
      statusMessage: fromCache ? 'Not Modified' : statusMessage,
      servedStatus: status,
      responseHeaders: resHeaders,
      responseBody: this.history.keepBody(resBody).body,
      responseBodyKept: this.history.keepBody(resBody).kept,
      responseBytes: up.piped ? up.bodyBytes : resBody.length,
      responseModified: modified,
      responseContentType: R.getHeader(resHeaders, 'content-type') || '',
      responseContentEncoding: R.getHeader(resHeaders, 'content-encoding') || '',
      totalMs,
      cacheStatus,
      cacheReason,
    });
    this.emit('flow', flow.id);

    if (up.piped) return;                       // already streamed by the sink
    if (res.writableEnded || res.destroyed) return;

    const headers = this._clientHeaders(resHeaders, resBody, {
      cache: cacheStatus.toUpperCase(),
      flowId: flow.id,
      modified,
      held: (this.history.get(flow.id).heldRequestMs || 0) + (this.history.get(flow.id).heldResponseMs || 0),
    });
    try {
      res.writeHead(status || 502, statusMessage || undefined, R.flatten(headers));
      if (String(spec.method).toUpperCase() === 'HEAD' || status === 204 || status === 304) res.end();
      else res.end(resBody);
    } catch (e) {
      this.emit('log', { level: 'error', msg: 'reponse non envoyee: ' + e.message });
      res.destroy();
    }
  }

  // ------------------------------------------------------- cache responses ---

  _serveFromCache(flow, spec, hit, res, t0) {
    const servedMs = Date.now() - t0;
    this.cache.hit(hit.entry, servedMs);
    const headers = this._clientHeaders(hit.entry.headers, hit.body, {
      cache: 'HIT',
      flowId: flow.id,
      age: this.cache.ageOf(hit.entry),
      ttl: this.cache.ttlOf(hit.entry),
      savedMs: Math.max(0, (hit.entry.fetchMs || 0) - servedMs),
    });
    // History shows 304: the page came from the cache, nothing was re-downloaded.
    // The browser itself still receives the stored status + body (servedStatus).
    this.history.update(flow.id, {
      status: 304,
      statusMessage: 'Not Modified',
      servedStatus: hit.entry.status,
      upstreamVersion: hit.entry.httpVersion || 'HTTP/1.1',
      responseHeaders: hit.entry.headers,
      responseBody: this.history.keepBody(hit.body).body,
      responseBytes: hit.body.length,
      responseContentType: hit.entry.contentType,
      responseContentEncoding: hit.entry.contentEncoding,
      totalMs: servedMs,
      ttfbMs: servedMs,
      connectMs: 0,
      cacheStatus: 'hit',
      cacheKey: hit.entry.key,
      cacheReason: 'age ' + this.cache.ageOf(hit.entry) + ' s / duree ' + hit.entry.lifetimeSec +
        ' s — servi en ' + servedMs + ' ms au lieu de ' + (hit.entry.fetchMs || '?') + ' ms',
    });
    this.emit('flow', flow.id);
    this.emit('cache-change');
    try {
      res.writeHead(hit.entry.status, hit.entry.statusMessage || undefined, R.flatten(headers));
      if (String(spec.method).toUpperCase() === 'HEAD') res.end();
      else res.end(hit.body);
    } catch { res.destroy(); }
  }

  /**
   * Should this response be relayed as a stream instead of buffered?
   * Buffering is the default (that is what makes intercept + cache possible);
   * we only stream what we cannot or should not hold in memory.
   * @returns {string|null} the reason, or null to buffer
   */
  _streamReason(ctx, mustBuffer) {
    const ct = String(R.getHeader(ctx.headers, 'content-type') || '').toLowerCase();
    // Endless responses: holding them would freeze the page for good.
    if (/^text\/event-stream|^multipart\/x-mixed-replace/.test(ct)) {
      return 'flux continu (' + ct.split(';')[0] + ')';
    }
    if (mustBuffer) return null;
    const threshold = this.cfg.proxy.streamThresholdBytes || 2 * 1024 * 1024;
    const len = Number(R.getHeader(ctx.headers, 'content-length'));
    if (Number.isFinite(len) && len > threshold) return 'Content-Length ' + len + ' o';
    if (/^(video|audio)\//.test(ct) && !Number.isFinite(len)) return 'media sans longueur';
    return null;
  }

  /** Headers actually sent to the browser (+ our own diagnostics headers). */
  _clientHeaders(pairs, body, info) {
    let out = R.stripHopByHop(pairs || []);
    out = R.removeHeader(out, 'content-length');
    if (body) out = R.setHeader(out, 'Content-Length', String(body.length));
    if (info.age != null) out = R.setHeader(out, 'Age', String(info.age));
    out.push(['X-MiniBrowser-Cache', CACHE_TOKEN[info.cache] || info.cache || 'MISS']);
    out.push(['X-MiniBrowser-Flow', String(info.flowId)]);
    if (info.ttl != null) out.push(['X-MiniBrowser-Cache-TTL', String(info.ttl) + 's']);
    if (info.savedMs) out.push(['X-MiniBrowser-Cache-Saved', String(Math.round(info.savedMs)) + 'ms']);
    if (info.modified) out.push(['X-MiniBrowser-Modified', 'response']);
    if (info.held) out.push(['X-MiniBrowser-Held', String(info.held) + 'ms']);
    return out;
  }

  // --------------------------------------------------------------- helpers ---

  _readBody(req, cap) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > cap) { reject(new Error('corps > ' + cap + ' octets')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  _summary(flow) {
    return {
      id: flow.id,
      method: flow.method,
      scheme: flow.scheme,
      host: flow.host,
      port: flow.port,
      target: flow.target,
      url: flow.url,
      clientVersion: flow.clientVersion,
      requestBytes: flow.requestBytes,
      requestContentType: flow.requestContentType,
      startedAt: flow.startedAt,
    };
  }

  /**
   * Apply the text the user edited. Handles a retarget when the request line
   * was rewritten in absolute form (GET http://other.host/x HTTP/1.1).
   */
  _applyEditedRequest(spec, rawText, decodedFrom, originalBinaryBody) {
    const edited = R.parseRawRequest(rawText);
    const out = {
      scheme: spec.scheme, host: spec.host, port: spec.port,
      method: edited.method,
      target: edited.target,
      version: edited.version,
      headers: edited.headers,
      body: edited.body,
    };
    if (/^https?:\/\//i.test(edited.target)) {
      try {
        const u = new URL(edited.target);
        out.scheme = u.protocol.replace(':', '');
        out.host = u.hostname;
        out.port = Number(u.port || (out.scheme === 'https' ? 443 : 80));
        out.target = (u.pathname || '/') + (u.search || '');
      } catch { /* keep as typed */ }
    }
    // A hand-written Host header retargets the connection too (handy for
    // virtual-host testing).
    const hostHeader = R.getHeader(out.headers, 'host');
    if (hostHeader && !/^https?:\/\//i.test(edited.target)) {
      const hp = splitHostPort(hostHeader, out.port);
      if (hp.host && hp.host !== spec.host) { out.host = hp.host; out.port = hp.port; }
    }
    // Body was shown decoded: we send it decoded and drop the encoding header.
    if (decodedFrom) out.headers = R.removeHeader(out.headers, 'content-encoding');
    // Binary body that we did not display: keep the original bytes unless the
    // user typed something.
    if (originalBinaryBody && out.body.length === 0) out.body = originalBinaryBody;
    return out;
  }

  _error(res, code, title, detail) {
    const html = '<!doctype html><html lang="fr"><meta charset="utf-8">' +
      '<title>' + code + ' — ' + BRAND + '</title>' +
      '<style>body{font:15px/1.6 system-ui,sans-serif;background:#0f1115;color:#e6e8ee;' +
      'margin:0;display:grid;place-items:center;height:100vh}div{max-width:620px;padding:28px;' +
      'border:1px solid #2a2f3a;border-radius:12px;background:#181b22}h1{font-size:19px;margin:0 0 10px}' +
      'code{background:#0f1115;padding:2px 6px;border-radius:4px;color:#ff9a6a;' +
      'font:13px ui-monospace,monospace;display:block;white-space:pre-wrap;margin-top:12px;padding:10px}' +
      'p{color:#8b93a5;margin:0}</style><div><h1>' + code + ' — ' + esc(title) + '</h1>' +
      '<p>Erreur signalée par le proxy ' + BRAND + '.</p><code>' + esc(detail || '') + '</code></div></html>';
    try {
      res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
      res.end(html);
    } catch { res.destroy(); }
  }

  /** Someone pointed a browser/tool straight at the proxy port. */
  _serveLocal(req, res) {
    const url = (req.url || '/').split('?')[0];
    if (url === '/ca.crt' || url === '/ca.pem') {
      const pem = this.ca.caCertPem;
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="mini-browser-ca.crt"',
        'Content-Length': Buffer.byteLength(pem),
      });
      return res.end(pem);
    }
    const { host, port } = this.cfg.proxy;
    const html = '<!doctype html><html lang="fr"><meta charset="utf-8"><title>' + BRAND + ' — proxy</title>' +
      '<style>body{font:15px/1.7 system-ui,sans-serif;background:#0f1115;color:#e6e8ee;margin:0;' +
      'display:grid;place-items:center;min-height:100vh}div{max-width:640px;padding:28px;border:1px solid #2a2f3a;' +
      'border-radius:12px;background:#181b22}h1{font-size:20px;margin:0 0 6px}a{color:#ff9a6a}' +
      'code{background:#0f1115;padding:2px 6px;border-radius:4px;font:13px ui-monospace,monospace}' +
      'ul{padding-left:18px;color:#8b93a5}</style><div><h1>' + BRAND + ' — proxy d\'interception</h1>' +
      '<p>Le proxy écoute sur <code>' + host + ':' + port + '</code>.</p><ul>' +
      '<li>Flux interceptés : ' + this.history.stats().flows + '</li>' +
      '<li>Entrées en cache : ' + this.cache.summary().entries + '</li>' +
      '<li>Interception : <code>' + this.intercept.mode + '</code></li></ul>' +
      '<p>Pour utiliser ce proxy depuis un autre outil (curl, un autre navigateur), ' +
      'installe l\'autorité locale : <a href="/ca.crt">télécharger mini-browser-ca.crt</a></p>' +
      '<p style="color:#8b93a5">Exemple : <code>curl -x http://' + host + ':' + port +
      ' --cacert mini-browser-ca.crt https://example.com</code></p></div></html>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
    res.end(html);
  }
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

module.exports = { MiniProxy, splitHostPort };
