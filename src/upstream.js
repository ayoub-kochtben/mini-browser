'use strict';
/**
 * Sending a (possibly hand-edited) request to the real server.
 *
 * Four paths, picked from the version written in the request line:
 *   HTTP/1.1  -> node:http / node:https   (h1)
 *   HTTP/2    -> node:http2               (h2 over TLS/ALPN, or h2c in clear)
 *   auto      -> one TLS handshake, ALPN decides between h2 and http/1.1
 *   anything else (HTTP/1.0, HTTP/0.9, ICY/1.0, garbage...) or `exact` mode
 *             -> raw bytes written on the socket, response parsed by hand
 *
 * HTTP/3 is refused with a clear message: it needs QUIC, which the Node
 * runtime shipped with Electron does not expose.
 */
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const http2 = require('http2');
const R = require('./rawhttp');

const H2_FORBIDDEN = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding',
  'upgrade', 'host', 'te',
]);

function tlsInfo(socket) {
  if (!socket || typeof socket.getProtocol !== 'function') return null;
  let cert = {};
  try { cert = socket.getPeerCertificate() || {}; } catch { /* ignore */ }
  const cipher = (typeof socket.getCipher === 'function' && socket.getCipher()) || {};
  return {
    protocol: socket.getProtocol(),
    cipher: cipher.name || null,
    alpn: socket.alpnProtocol || null,
    authorized: socket.authorized === true,
    authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
    subject: cert.subject ? (cert.subject.CN || JSON.stringify(cert.subject)) : null,
    issuer: cert.issuer ? (cert.issuer.CN || JSON.stringify(cert.issuer)) : null,
    validFrom: cert.valid_from || null,
    validTo: cert.valid_to || null,
    san: cert.subjectaltname || null,
    fingerprint: cert.fingerprint256 || null,
  };
}

/** Open a TCP (or TLS) connection; resolves with the connected socket. */
function openSocket(spec, opts) {
  const { scheme, host, port } = spec;
  const timeoutMs = opts.timeoutMs || 30000;
  return new Promise((resolve, reject) => {
    let socket;
    const onError = (e) => { cleanup(); reject(e); };
    const onTimeout = () => { cleanup(); socket.destroy(); reject(new Error('timeout de connexion (' + timeoutMs + ' ms)')); };
    const cleanup = () => {
      socket.removeListener('error', onError);
      socket.removeListener('timeout', onTimeout);
      socket.setTimeout(0);
    };
    if (scheme === 'https') {
      socket = tls.connect({
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        ALPNProtocols: opts.alpn || ['http/1.1'],
        rejectUnauthorized: !!opts.verifyUpstream,
        minVersion: 'TLSv1',
      }, () => { cleanup(); resolve(socket); });
    } else {
      socket = net.connect({ host, port }, () => { cleanup(); resolve(socket); });
    }
    socket.setTimeout(timeoutMs, onTimeout);
    socket.once('error', onError);
  });
}

function pickVersion(spec, opts) {
  const v = String(spec.version || '').toUpperCase().replace(/\s+/g, '');
  if (opts.exact) return 'raw';
  if (v === 'HTTP/3' || v === 'H3') return 'h3';
  if (v === 'HTTP/2' || v === 'HTTP/2.0' || v === 'H2' || v === 'H2C') return 'h2';
  if (v === 'HTTP/1.1') return 'h1';
  if (v === '' || v === 'AUTO') return opts.defaultVersion === 'h1' ? 'h1'
    : opts.defaultVersion === 'h2' ? 'h2' : 'auto';
  // HTTP/1.0, HTTP/0.9, ICY/1.0, nonsense -> send the bytes verbatim
  return 'raw';
}

/**
 * Chunked / content-length aware collector shared by the h1 and h2 paths.
 *
 * Two ways to end up streaming instead of buffering:
 *   - opts.sink decided so when the headers arrived (big or endless body);
 *   - we were buffering and blew past maxBodyBytes, in which case opts.lateSink
 *     lets the caller start the response late: we flush what we hold and pipe
 *     the rest, so a huge download is never truncated.
 */
function collect(stream, ctx, opts, resolve, reject) {
  const cap = opts.maxBodyBytes || 32 * 1024 * 1024;
  let chunks = [];
  let buffered = 0;
  let total = 0;
  let truncated = false;
  let lateSwitched = false;
  let ttfb = null;

  stream.on('data', (chunk) => {
    if (ttfb === null) ttfb = Date.now() - ctx.t0;
    total += chunk.length;
    if (ctx.out) { ctx.out.write(chunk); return; }
    if (buffered + chunk.length <= cap) {
      chunks.push(chunk);
      buffered += chunk.length;
      return;
    }
    const late = opts.lateSink ? opts.lateSink(ctx) : null;
    if (late) {
      ctx.out = late;
      lateSwitched = true;
      for (const c of chunks) late.write(c);
      chunks = [];
      late.write(chunk);
    } else truncated = true;
  });
  stream.on('aborted', () => reject(new Error('reponse interrompue par le serveur')));
  stream.on('error', reject);
  stream.on('end', () => {
    if (ctx.out && ctx.endOut !== false) ctx.out.end();
    resolve({
      version: ctx.version,
      status: ctx.status,
      statusMessage: ctx.statusMessage || '',
      headers: ctx.headers,
      body: Buffer.concat(chunks),
      bodyBytes: total,
      truncated,
      piped: !!ctx.out,
      lateSwitched,
      tls: ctx.tls,
      timings: {
        connectMs: ctx.connectMs,
        ttfbMs: ttfb === null ? Date.now() - ctx.t0 : ttfb,
        totalMs: Date.now() - ctx.t0,
      },
    });
  });
}

// --------------------------------------------------------------------- h1 ---

async function sendH1(spec, opts) {
  const t0 = Date.now();
  const socket = await openSocket(spec, Object.assign({}, opts, { alpn: ['http/1.1'] }));
  const connectMs = Date.now() - t0;
  const info = spec.scheme === 'https' ? tlsInfo(socket) : null;

  return new Promise((resolve, reject) => {
    const mod = spec.scheme === 'https' ? https : http;
    const req = mod.request({
      createConnection: () => socket,
      method: spec.method,
      path: spec.target,
      host: spec.host,
      port: spec.port,
      setHost: false,
      insecureHTTPParser: !!opts.lenientParser,
      // Node needs a plain object; duplicates are expressed as arrays below.
      headers: h1Headers(spec),
    });
    req.on('error', reject);
    req.setTimeout(opts.timeoutMs || 30000, () => {
      req.destroy(new Error('timeout de reponse (' + (opts.timeoutMs || 30000) + ' ms)'));
    });
    req.on('response', (res) => {
      const ctx = {
        t0,
        connectMs,
        tls: info,
        version: 'HTTP/' + res.httpVersion,
        status: res.statusCode,
        statusMessage: res.statusMessage,
        headers: R.headerPairsFromRaw(res.rawHeaders),
      };
      ctx.out = opts.sink ? opts.sink(ctx) : null;
      collect(res, ctx, opts, resolve, reject);
    });
    if (spec.body && spec.body.length) req.end(spec.body);
    else req.end();
  });
}

/** Build the header object for Node, preserving case and duplicates. */
function h1Headers(spec) {
  const out = {};
  let sawHost = false;
  let sawConnection = false;
  let sawLength = false;
  for (const [k, v] of spec.headers || []) {
    const lower = k.toLowerCase();
    if (lower === 'transfer-encoding') continue;        // we always send a length
    if (lower === 'content-length') { sawLength = true; continue; }
    if (lower === 'host') sawHost = true;
    if (lower === 'connection') sawConnection = true;
    if (lower === 'proxy-connection') continue;
    if (out[k] === undefined) out[k] = v;
    else if (Array.isArray(out[k])) out[k].push(v);
    else out[k] = [out[k], v];
  }
  if (!sawHost) out.Host = defaultHost(spec);
  if (!sawConnection) out.Connection = 'close';
  const len = spec.body ? spec.body.length : 0;
  if (len || sawLength || /^(POST|PUT|PATCH)$/i.test(spec.method)) {
    out['Content-Length'] = String(len);
  }
  return out;
}

function defaultHost(spec) {
  const isDefault = (spec.scheme === 'http' && Number(spec.port) === 80) ||
    (spec.scheme === 'https' && Number(spec.port) === 443);
  return isDefault ? spec.host : spec.host + ':' + spec.port;
}

// --------------------------------------------------------------------- h2 ---

async function sendH2(spec, opts, preSocket, preConnectMs) {
  const t0 = preSocket ? (opts.t0 || Date.now()) : Date.now();
  const socket = preSocket || await openSocket(spec, Object.assign({}, opts, { alpn: ['h2'] }));
  const connectMs = preConnectMs != null ? preConnectMs : Date.now() - t0;
  const info = spec.scheme === 'https' ? tlsInfo(socket) : null;

  return new Promise((resolve, reject) => {
    const origin = spec.scheme + '://' + spec.host + ':' + spec.port;
    const client = http2.connect(origin, {
      createConnection: () => socket,
      protocol: spec.scheme + ':',
    });
    client.on('error', reject);

    const headers = { ':method': spec.method, ':path': spec.target };
    if (spec.method !== 'CONNECT') {
      headers[':scheme'] = spec.scheme;
      headers[':authority'] = R.getHeader(spec.headers || [], 'host') || defaultHost(spec);
    }
    const cookies = [];
    for (const [k, v] of spec.headers || []) {
      const lower = k.toLowerCase();
      if (H2_FORBIDDEN.has(lower) || lower.startsWith(':')) continue;
      if (lower === 'content-length') continue;
      if (lower === 'cookie') { cookies.push(v); continue; }
      if (headers[lower] === undefined) headers[lower] = v;
      else if (Array.isArray(headers[lower])) headers[lower].push(v);
      else headers[lower] = [headers[lower], v];
    }
    if (cookies.length) headers.cookie = cookies.join('; ');
    if (spec.body && spec.body.length) headers['content-length'] = String(spec.body.length);

    const stream = client.request(headers, { endStream: !(spec.body && spec.body.length) });
    stream.setTimeout(opts.timeoutMs || 30000, () => {
      stream.destroy(new Error('timeout de reponse HTTP/2'));
    });
    stream.on('error', reject);
    stream.on('response', (h) => {
      const pairs = [];
      for (const k of Object.keys(h)) {
        if (k === ':status' || k === http2.sensitiveHeaders) continue;
        const v = h[k];
        if (Array.isArray(v)) v.forEach((x) => pairs.push([k, String(x)]));
        else pairs.push([k, String(v)]);
      }
      const ctx = {
        t0,
        connectMs,
        tls: info,
        version: 'HTTP/2',
        status: Number(h[':status']),
        statusMessage: '',
        headers: pairs,
      };
      ctx.out = opts.sink ? opts.sink(ctx) : null;
      collect(stream, ctx, opts, (r) => { client.close(); resolve(r); }, (e) => { client.destroy(); reject(e); });
    });
    if (spec.body && spec.body.length) stream.end(spec.body);
  });
}

// ------------------------------------------------------------------- auto ---

/** One TLS handshake with ALPN ['h2','http/1.1'], then speak what was agreed. */
async function sendAuto(spec, opts) {
  if (spec.scheme !== 'https') return sendH1(spec, opts);
  const t0 = Date.now();
  const socket = await openSocket(spec, Object.assign({}, opts, { alpn: ['h2', 'http/1.1'] }));
  const connectMs = Date.now() - t0;
  if (socket.alpnProtocol === 'h2') {
    return sendH2(spec, Object.assign({}, opts, { t0 }), socket, connectMs);
  }
  // Re-use the open socket on the h1 path.
  const info = tlsInfo(socket);
  return new Promise((resolve, reject) => {
    const req = https.request({
      createConnection: () => socket,
      method: spec.method,
      path: spec.target,
      host: spec.host,
      port: spec.port,
      setHost: false,
      insecureHTTPParser: !!opts.lenientParser,
      headers: h1Headers(spec),
    });
    req.on('error', reject);
    req.setTimeout(opts.timeoutMs || 30000, () => req.destroy(new Error('timeout de reponse')));
    req.on('response', (res) => {
      const ctx = {
        t0,
        connectMs,
        tls: info,
        version: 'HTTP/' + res.httpVersion,
        status: res.statusCode,
        statusMessage: res.statusMessage,
        headers: R.headerPairsFromRaw(res.rawHeaders),
      };
      ctx.out = opts.sink ? opts.sink(ctx) : null;
      collect(res, ctx, opts, resolve, reject);
    });
    if (spec.body && spec.body.length) req.end(spec.body);
    else req.end();
  });
}

// -------------------------------------------------------------------- raw ---

/**
 * Write the exact bytes of the message and read whatever comes back.
 * Used for HTTP/1.0, HTTP/0.9, chunked bodies the user wrote by hand, bogus
 * methods, or when the user ticks "octets exacts".
 */
async function sendRaw(spec, opts) {
  const t0 = Date.now();
  const socket = await openSocket(spec, Object.assign({}, opts, { alpn: ['http/1.1'] }));
  const connectMs = Date.now() - t0;
  const info = spec.scheme === 'https' ? tlsInfo(socket) : null;
  const payload = buildRawBytes(spec);

  return new Promise((resolve, reject) => {
    const cap = opts.maxBodyBytes || 32 * 1024 * 1024;
    const chunks = [];
    let size = 0;
    let truncated = false;
    let ttfb = null;
    let idle = null;
    const finish = () => {
      if (idle) clearTimeout(idle);
      socket.destroy();
      const parsed = R.parseResponseBuffer(Buffer.concat(chunks));
      resolve({
        version: parsed.version,
        status: parsed.status,
        statusMessage: parsed.statusMessage,
        headers: parsed.headers,
        body: parsed.body,
        bodyBytes: parsed.body.length,
        truncated,
        piped: false,
        tls: info,
        raw: true,
        timings: { connectMs, ttfbMs: ttfb === null ? Date.now() - t0 : ttfb, totalMs: Date.now() - t0 },
      });
    };
    socket.on('data', (c) => {
      if (ttfb === null) ttfb = Date.now() - t0;
      size += c.length;
      if (size <= cap) chunks.push(c); else truncated = true;
      // The peer may keep the connection open (keep-alive): stop on silence.
      if (idle) clearTimeout(idle);
      idle = setTimeout(finish, opts.rawIdleMs || 1200);
    });
    socket.on('end', finish);
    socket.on('close', () => { if (chunks.length) finish(); });
    socket.on('error', (e) => { if (chunks.length) finish(); else reject(e); });
    socket.setTimeout(opts.timeoutMs || 30000, () => {
      if (chunks.length) finish();
      else { socket.destroy(); reject(new Error('timeout (aucune donnee recue)')); }
    });
    socket.write(payload);
  });
}

/**
 * Human-readable rendering of what we actually put on the wire, so the UI can
 * show "sent" next to "received". HTTP/2 has no textual form: we show the
 * pseudo-headers the way the h2 client framed them.
 */
function describeSent(spec, mode) {
  const body = spec.body && spec.body.length ? spec.body : Buffer.alloc(0);
  const bodyText = body.length ? body.toString('utf8') : '';
  if (mode === 'h2') {
    const lines = [
      ':method: ' + spec.method,
      ':scheme: ' + spec.scheme,
      ':authority: ' + (R.getHeader(spec.headers || [], 'host') || defaultHost(spec)),
      ':path: ' + spec.target,
    ];
    const cookies = [];
    for (const [k, v] of spec.headers || []) {
      const lower = k.toLowerCase();
      if (H2_FORBIDDEN.has(lower) || lower.startsWith(':') || lower === 'content-length') continue;
      if (lower === 'cookie') { cookies.push(v); continue; }
      lines.push(lower + ': ' + v);
    }
    if (cookies.length) lines.push('cookie: ' + cookies.join('; '));
    if (body.length) lines.push('content-length: ' + body.length);
    return '# trame HEADERS (HTTP/2)\n' + lines.join('\n') + '\n\n' + bodyText;
  }
  if (mode === 'raw') return buildRawBytes(spec).toString('latin1');
  // h1: rebuild what Node serialises (request line forced to HTTP/1.1)
  const h = h1Headers(spec);
  const lines = [spec.method + ' ' + spec.target + ' HTTP/1.1'];
  for (const k of Object.keys(h)) {
    const v = h[k];
    if (Array.isArray(v)) v.forEach((x) => lines.push(k + ': ' + x));
    else lines.push(k + ': ' + v);
  }
  return lines.join('\n') + '\n\n' + bodyText;
}

/** Serialise exactly what the user typed, CRLF-terminated. */
function buildRawBytes(spec) {
  const line = spec.version
    ? spec.method + ' ' + spec.target + ' ' + spec.version
    : spec.method + ' ' + spec.target;
  const head = [line]
    .concat((spec.headers || []).map(([k, v]) => k + ': ' + v))
    .join('\r\n');
  const body = spec.body && spec.body.length ? spec.body : Buffer.alloc(0);
  return Buffer.concat([Buffer.from(head + '\r\n\r\n', 'latin1'), body]);
}

// ------------------------------------------------------------------ entry ---

/**
 * @param {object} spec  {scheme, host, port, method, target, version, headers, body}
 * @param {object} opts  {timeoutMs, verifyUpstream, maxBodyBytes, sink, exact,
 *                        defaultVersion, lenientParser}
 */
async function send(spec, opts) {
  opts = opts || {};
  const mode = pickVersion(spec, opts);
  if (mode === 'h3') {
    const e = new Error('HTTP/3 (QUIC) non supporte par le moteur Node embarque. ' +
      'Utilise HTTP/2 ou HTTP/1.1.');
    e.code = 'EH3UNSUPPORTED';
    throw e;
  }
  const started = Date.now();
  try {
    const r = mode === 'h1' ? await sendH1(spec, opts)
      : mode === 'h2' ? await sendH2(spec, opts)
        : mode === 'raw' ? await sendRaw(spec, opts)
          : await sendAuto(spec, opts);
    // With 'auto' the real protocol is only known after ALPN.
    r.sent = describeSent(spec, r.raw ? 'raw' : (r.version === 'HTTP/2' ? 'h2' : 'h1'));
    r.mode = mode;
    return r;
  } catch (e) {
    e.elapsedMs = Date.now() - started;
    e.mode = mode;
    throw e;
  }
}

module.exports = { send, pickVersion, buildRawBytes, describeSent, tlsInfo, defaultHost };
