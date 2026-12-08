'use strict';
/**
 * In-memory flow log (the "HTTP history" tab) with export helpers.
 *
 * Bodies are kept up to `bodyCap` per message so a long browsing session does
 * not eat the heap; anything bigger is counted but not retained (flagged in
 * the UI as "corps non conserve").
 */
const fs = require('fs');
const R = require('./rawhttp');

class History {
  constructor(opts) {
    opts = opts || {};
    this.max = opts.max || 3000;
    this.bodyCap = opts.bodyCap || 2 * 1024 * 1024;
    this.flows = [];
    this.byId = new Map();
    this.seq = 0;
  }

  nextId() { return ++this.seq; }

  add(flow) {
    flow.id = flow.id || this.nextId();
    flow.startedAt = flow.startedAt || Date.now();
    this.flows.push(flow);
    this.byId.set(flow.id, flow);
    while (this.flows.length > this.max) {
      const old = this.flows.shift();
      this.byId.delete(old.id);
    }
    return flow;
  }

  update(id, patch) {
    const f = this.byId.get(id);
    if (!f) return null;
    Object.assign(f, patch);
    return f;
  }

  keepBody(buf) {
    if (!buf) return { body: Buffer.alloc(0), kept: true, bytes: 0 };
    if (buf.length <= this.bodyCap) return { body: buf, kept: true, bytes: buf.length };
    return { body: buf.slice(0, this.bodyCap), kept: false, bytes: buf.length };
  }

  get(id) { return this.byId.get(Number(id)) || null; }

  clear() {
    const n = this.flows.length;
    this.flows = [];
    this.byId.clear();
    return n;
  }

  /** Compact rows for the table. */
  list(filter) {
    filter = filter || {};
    const q = (filter.q || '').toLowerCase();
    let rows = this.flows;
    if (q) {
      rows = rows.filter((f) => (f.url || '').toLowerCase().includes(q) ||
        String(f.method).toLowerCase().includes(q) ||
        String(f.status || '').includes(q) ||
        (f.responseContentType || '').toLowerCase().includes(q));
    }
    if (filter.onlyIntercepted) rows = rows.filter((f) => f.heldRequestMs || f.heldResponseMs);
    if (filter.onlyModified) rows = rows.filter((f) => f.requestModified || f.responseModified);
    if (filter.onlyCache) rows = rows.filter((f) => f.cacheStatus === 'hit' || f.cacheStatus === 'revalide');
    if (filter.host) rows = rows.filter((f) => f.host === filter.host);
    return rows.slice(-1000).map((f) => ({
      id: f.id,
      startedAt: f.startedAt,
      method: f.method,
      scheme: f.scheme,
      host: f.host,
      port: f.port,
      target: f.target,
      url: f.url,
      status: f.status,
      statusMessage: f.statusMessage,
      httpVersion: f.upstreamVersion || f.clientVersion,
      clientVersion: f.clientVersion,
      responseContentType: f.responseContentType,
      size: f.responseBytes,
      requestBytes: f.requestBytes,
      totalMs: f.totalMs,
      ttfbMs: f.ttfbMs,
      connectMs: f.connectMs,
      heldRequestMs: f.heldRequestMs || 0,
      heldResponseMs: f.heldResponseMs || 0,
      requestModified: !!f.requestModified,
      responseModified: !!f.responseModified,
      cacheStatus: f.cacheStatus || '',
      cacheReason: f.cacheReason || '',
      error: f.error || null,
      tunnel: !!f.tunnel,
      websocket: !!f.websocket,
      origin: f.origin || 'navigateur',
    })).reverse();
  }

  /** Full detail for the inspector, with bodies rendered as editable text. */
  detail(id) {
    const f = this.get(id);
    if (!f) return null;
    const reqDec = R.decodeBody(f.requestBody || Buffer.alloc(0), f.requestContentEncoding);
    const reqText = R.isTextLike(f.requestContentType, reqDec.body);
    const resDec = R.decodeBody(f.responseBody || Buffer.alloc(0), f.responseContentEncoding);
    const resText = R.isTextLike(f.responseContentType, resDec.body);
    return {
      meta: {
        id: f.id,
        startedAt: f.startedAt,
        url: f.url,
        scheme: f.scheme,
        host: f.host,
        port: f.port,
        method: f.method,
        target: f.target,
        clientVersion: f.clientVersion,
        upstreamVersion: f.upstreamVersion,
        status: f.status,
        statusMessage: f.statusMessage,
        timings: {
          connectMs: f.connectMs,
          ttfbMs: f.ttfbMs,
          totalMs: f.totalMs,
          heldRequestMs: f.heldRequestMs || 0,
          heldResponseMs: f.heldResponseMs || 0,
          upstreamMs: f.upstreamMs,
        },
        sizes: { request: f.requestBytes, response: f.responseBytes },
        cacheStatus: f.cacheStatus,
        cacheReason: f.cacheReason,
        cacheKey: f.cacheKey,
        requestModified: !!f.requestModified,
        responseModified: !!f.responseModified,
        error: f.error || null,
        tls: f.tls || null,
        tunnel: !!f.tunnel,
        websocket: !!f.websocket,
        origin: f.origin || 'navigateur',
        bodiesKept: { request: f.requestBodyKept !== false, response: f.responseBodyKept !== false },
        decoded: { request: reqDec.decoded, response: resDec.decoded },
      },
      rawRequest: R.requestToRaw({
        method: f.method,
        target: f.target,
        version: f.clientVersion || 'HTTP/1.1',
        headers: f.requestHeaders || [],
        body: reqText ? reqDec.body : Buffer.from(R.hexDump(reqDec.body)),
      }),
      // what the proxy actually wrote on the wire (may differ from the
      // browser's request: edits, hop-by-hop headers, HTTP/2 framing...)
      sentRequest: f.sentRaw || '',
      rawResponse: f.status == null ? '' : R.responseToRaw({
        version: f.upstreamVersion || 'HTTP/1.1',
        status: f.status,
        statusMessage: f.statusMessage,
        headers: f.responseHeaders || [],
        body: resText ? resDec.body : Buffer.from(R.hexDump(resDec.body)),
      }),
      isText: { request: reqText, response: resText },
      // what the "Rendu" tab displays (HTML, text, image data: URL...)
      responsePreview: R.makePreview(f.responseContentType, resDec.body, f.url,
        { method: f.method, status: f.status }),

      curl: this.toCurl(id),
    };
  }

  /** Reconstruct a spec the repeater / upstream module can send again. */
  specOf(id) {
    const f = this.get(id);
    if (!f) return null;
    return {
      scheme: f.scheme,
      host: f.host,
      port: f.port,
      method: f.method,
      target: f.target,
      version: f.clientVersion || 'HTTP/1.1',
      headers: (f.requestHeaders || []).map(([k, v]) => [k, v]),
      body: f.requestBody || Buffer.alloc(0),
    };
  }

  toCurl(id) {
    const f = this.get(id);
    if (!f) return '';
    const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
    const parts = ['curl -i', '-X ' + f.method, q(f.url)];
    for (const [k, v] of f.requestHeaders || []) {
      if (/^(host|content-length|connection|proxy-connection)$/i.test(k)) continue;
      parts.push('-H ' + q(k + ': ' + v));
    }
    if (f.requestBody && f.requestBody.length) {
      const dec = R.decodeBody(f.requestBody || Buffer.alloc(0), f.requestContentEncoding);
      parts.push('--data-binary ' + q(dec.body.toString('utf8')));
    }
    if (f.upstreamVersion === 'HTTP/2') parts.push('--http2');
    if (f.clientVersion === 'HTTP/1.0') parts.push('--http1.0');
    return parts.join(' ');
  }

  /** HAR 1.2 export of everything currently in the log. */
  toHar() {
    const entries = this.flows.filter((f) => f.status != null).map((f) => {
      const headers = (pairs) => (pairs || []).map(([name, value]) => ({ name, value }));
      const qs = [];
      const qIdx = String(f.target || '').indexOf('?');
      if (qIdx >= 0) {
        for (const [k, v] of new URLSearchParams(f.target.slice(qIdx + 1))) qs.push({ name: k, value: v });
      }
      const resDec = R.decodeBody(f.responseBody || Buffer.alloc(0), f.responseContentEncoding);
      const textish = R.isTextLike(f.responseContentType, resDec.body);
      return {
        startedDateTime: new Date(f.startedAt).toISOString(),
        time: f.totalMs || 0,
        request: {
          method: f.method,
          url: f.url,
          httpVersion: f.clientVersion || 'HTTP/1.1',
          headers: headers(f.requestHeaders),
          queryString: qs,
          cookies: [],
          headersSize: -1,
          bodySize: f.requestBytes || 0,
          postData: (f.requestBody && f.requestBody.length) ? {
            mimeType: f.requestContentType || 'application/octet-stream',
            text: f.requestBody.toString('utf8'),
          } : undefined,
        },
        response: {
          status: f.status,
          statusText: f.statusMessage || '',
          httpVersion: f.upstreamVersion || 'HTTP/1.1',
          headers: headers(f.responseHeaders),
          cookies: [],
          content: {
            size: f.responseBytes || 0,
            mimeType: f.responseContentType || '',
            text: textish ? resDec.body.toString('utf8') : resDec.body.toString('base64'),
            encoding: textish ? undefined : 'base64',
          },
          redirectURL: R.getHeader(f.responseHeaders || [], 'location') || '',
          headersSize: -1,
          bodySize: f.responseBytes || 0,
        },
        cache: f.cacheStatus === 'hit' ? { beforeRequest: null, afterRequest: null, comment: 'servi depuis le cache Mini Browser' } : {},
        timings: {
          blocked: f.heldRequestMs || 0,
          dns: -1,
          connect: f.connectMs == null ? -1 : f.connectMs,
          send: 0,
          wait: f.ttfbMs == null ? -1 : f.ttfbMs,
          receive: f.totalMs && f.ttfbMs ? Math.max(0, f.totalMs - f.ttfbMs) : 0,
          ssl: -1,
        },
        serverIPAddress: '',
        connection: String(f.port || ''),
        comment: [
          f.cacheStatus ? 'cache=' + f.cacheStatus : '',
          f.requestModified ? 'requete modifiee' : '',
          f.responseModified ? 'reponse modifiee' : '',
        ].filter(Boolean).join(' '),
      };
    });
    return {
      log: {
        version: '1.2',
        creator: { name: 'Mini Browser', version: '1.0.0' },
        pages: [],
        entries,
      },
    };
  }

  saveHar(file) {
    fs.writeFileSync(file, JSON.stringify(this.toHar(), null, 2), 'utf8');
    return file;
  }

  stats() {
    let bytes = 0;
    let withStatus = 0;
    let errors = 0;
    const hosts = new Set();
    for (const f of this.flows) {
      bytes += f.responseBytes || 0;
      if (f.status != null) withStatus++;
      if (f.error) errors++;
      if (f.host) hosts.add(f.host);
    }
    return { flows: this.flows.length, completed: withStatus, errors, bytes, hosts: hosts.size };
  }
}

module.exports = { History };
