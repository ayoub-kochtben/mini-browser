'use strict';
/**
 * On-disk HTTP cache.
 *
 * Layout (data/cache/ by default) - deliberately browsable by hand: ONE JSON
 * file per entry, body included, so an entry can be opened and read as-is.
 *
 *   data/cache/
 *     example.com_index.a1b2c3d4.json   <- metadata + headers + body
 *     _stats.json                       <- counters kept across restarts
 *
 * A compressed response (gzip/br/deflate/zstd) is decompressed before being
 * stored, and its Content-Encoding header is dropped from the stored headers,
 * so the JSON holds readable text. Anything still binary after that (images,
 * fonts...) is stored base64 with "bodyEncoding": "base64".
 *
 * Freshness is an RFC 9111 subset: Cache-Control (no-store, no-cache, private,
 * max-age, s-maxage, must-revalidate, immutable), Expires, Age, Vary,
 * ETag / Last-Modified revalidation, plus an optional Last-Modified heuristic.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const R = require('./rawhttp');

const CACHEABLE_STATUS = new Set([200, 203, 204, 300, 301, 308, 404, 405, 410, 414, 501]);

function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function slug(s, max) {
  return String(s).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max || 48) || 'root';
}

/** Parse a Cache-Control header into a flat object. */
function parseCacheControl(value) {
  const out = {};
  for (const part of String(value || '').split(',')) {
    const [rawK, rawV] = part.split('=');
    const k = String(rawK || '').trim().toLowerCase();
    if (!k) continue;
    const v = rawV === undefined ? true : String(rawV).trim().replace(/^"|"$/g, '');
    out[k] = v;
  }
  return out;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

class HttpCache {
  constructor(dir, config) {
    this.dir = dir;
    this.config = config;                 // live reference to config.values.cache
    this.entries = new Map();             // key -> metadata
    this.stats = {
      hits: 0, misses: 0, stores: 0, revalidations: 0, evictions: 0,
      bytesServed: 0, bytesSaved: 0, msSaved: 0,
    };
    fs.mkdirSync(this.dir, { recursive: true });
    this._load();
  }

  get cfg() { return this.config; }

  // --------------------------------------------------------------- loading ---

  _load() {
    let files = [];
    try { files = fs.readdirSync(this.dir); } catch { return; }
    for (const f of files) {
      if (!f.endsWith('.json') || f === '_stats.json') continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (meta && meta.key) this.entries.set(meta.key, meta);
      } catch { /* ignore corrupt entry */ }
    }
    try {
      const s = JSON.parse(fs.readFileSync(path.join(this.dir, '_stats.json'), 'utf8'));
      Object.assign(this.stats, s);
    } catch { /* first run */ }
  }

  _saveStats() {
    try {
      fs.writeFileSync(path.join(this.dir, '_stats.json'), JSON.stringify(this.stats, null, 2));
    } catch { /* non fatal */ }
  }

  // ------------------------------------------------------------------ keys ---

  /** Cache key: method + absolute URL + the values of the Vary headers. */
  keyFor(spec, varyHeaders) {
    const url = this.urlOf(spec);
    let varyKey = '';
    if (varyHeaders && varyHeaders.length) {
      varyKey = varyHeaders
        .map((h) => h.toLowerCase() + '=' + (R.getHeader(spec.headers || [], h) || ''))
        .join('|');
    }
    return { key: sha(spec.method + ' ' + url + ' ' + varyKey).slice(0, 40), url, varyKey };
  }

  urlOf(spec) {
    const def = (spec.scheme === 'http' && Number(spec.port) === 80) ||
      (spec.scheme === 'https' && Number(spec.port) === 443);
    const host = def ? spec.host : spec.host + ':' + spec.port;
    return spec.scheme + '://' + host + spec.target;
  }

  _files(meta) {
    const base = path.join(this.dir, meta.file);
    // `bin` is only kept to clean up entries written by an older version.
    return { json: base + '.json', bin: base + '.bin' };
  }

  /** Body of a stored entry, as a Buffer, whatever the on-disk encoding. */
  _readBody(meta) {
    if (typeof meta.body === 'string') {
      return Buffer.from(meta.body, meta.bodyEncoding === 'base64' ? 'base64' : 'utf8');
    }
    // entry written by an older version: body in a side .bin file
    try { return fs.readFileSync(this._files(meta).bin); } catch { return null; }
  }

  // ---------------------------------------------------------------- lookup ---

  /**
   * Find a stored response for this request.
   * @returns {null | {entry, state, body, conditional}}
   *   state: 'fresh' | 'stale' | 'must-revalidate'
   */
  lookup(spec) {
    if (!this.cfg.enabled) return null;
    const method = String(spec.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return null;

    const reqCC = parseCacheControl(R.getHeader(spec.headers || [], 'cache-control'));
    if (this.cfg.respectHeaders && reqCC['no-store']) return null;

    // Range requests are served by the origin (we never store partials).
    if (R.getHeader(spec.headers || [], 'range')) return null;

    // Try the Vary-less key first, then any key recorded for this URL.
    const plain = this.keyFor(spec, null);
    let meta = this.entries.get(plain.key);
    if (!meta) {
      for (const m of this.entries.values()) {
        if (m.url !== plain.url || m.method !== method) continue;
        const k = this.keyFor(spec, m.varyHeaders || []);
        if (k.key === m.key) { meta = m; break; }
      }
    }
    if (!meta) return null;

    const body = this._readBody(meta);
    if (body === null) { this.remove(meta.key); return null; }

    const age = this.ageOf(meta);
    // A zero (or negative) lifetime means "always ask the origin": such an
    // entry is only useful as a validator for a conditional request.
    let state = (meta.lifetimeSec > 0 && age <= meta.lifetimeSec) ? 'fresh' : 'stale';
    if (meta.mustRevalidate && state === 'stale') state = 'must-revalidate';
    if (this.cfg.respectHeaders) {
      if (reqCC['no-cache'] || String(R.getHeader(spec.headers || [], 'pragma') || '').includes('no-cache')) {
        state = 'must-revalidate';
      }
      const maxAge = num(reqCC['max-age']);
      if (maxAge !== null && age > maxAge) state = 'must-revalidate';
      const minFresh = num(reqCC['min-fresh']);
      if (minFresh !== null && age + minFresh > meta.lifetimeSec) state = 'must-revalidate';
      const maxStale = num(reqCC['max-stale']);
      if (state === 'stale' && reqCC['max-stale'] === true) state = 'fresh';
      else if (state === 'stale' && maxStale !== null && age - meta.lifetimeSec <= maxStale) state = 'fresh';
    }
    if (meta.immutable && age <= meta.lifetimeSec) state = 'fresh';

    return { entry: meta, state, body, conditional: this.conditionalHeaders(meta) };
  }

  /** Seconds since the response was generated (RFC 9111 current_age, simplified). */
  ageOf(meta) {
    const resident = (Date.now() - meta.storedAt) / 1000;
    return Math.max(0, Math.round(resident + (meta.initialAgeSec || 0)));
  }

  ttlOf(meta) {
    return Math.round(meta.lifetimeSec - this.ageOf(meta));
  }

  conditionalHeaders(meta) {
    const out = [];
    if (meta.etag) out.push(['If-None-Match', meta.etag]);
    if (meta.lastModified) out.push(['If-Modified-Since', meta.lastModified]);
    return out;
  }

  // ----------------------------------------------------------------- store ---

  /**
   * Decide whether `res` can be stored for `spec`, and store it.
   * @returns {{stored:boolean, reason?:string, entry?:object}}
   */
  store(spec, res, extra) {
    extra = extra || {};
    if (!this.cfg.enabled) return { stored: false, reason: 'cache desactive' };
    const method = String(spec.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return { stored: false, reason: 'methode ' + method + ' non cachable' };
    if (res.truncated) return { stored: false, reason: 'corps tronque (trop gros)' };
    if (res.body && res.body.length > this.cfg.maxEntryBytes) {
      return { stored: false, reason: 'corps > maxEntryBytes' };
    }

    const resCC = parseCacheControl(R.getHeader(res.headers || [], 'cache-control'));
    const reqCC = parseCacheControl(R.getHeader(spec.headers || [], 'cache-control'));
    const force = !!this.cfg.forceStore;

    if (this.cfg.respectHeaders && !force) {
      if (resCC['no-store'] || reqCC['no-store']) return { stored: false, reason: 'Cache-Control: no-store' };
      if (resCC.private) return { stored: false, reason: 'Cache-Control: private' };
      if (!CACHEABLE_STATUS.has(res.status)) return { stored: false, reason: 'statut ' + res.status + ' non cachable' };
      if (R.getHeader(spec.headers || [], 'authorization') && !resCC.public) {
        return { stored: false, reason: 'requete authentifiee sans Cache-Control: public' };
      }
      if (String(R.getHeader(res.headers || [], 'vary') || '').trim() === '*') {
        return { stored: false, reason: 'Vary: *' };
      }
      if (R.getHeader(res.headers || [], 'set-cookie')) {
        return { stored: false, reason: 'Set-Cookie present' };
      }
    }

    const varyHeaders = String(R.getHeader(res.headers || [], 'vary') || '')
      .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const { key, url, varyKey } = this.keyFor(spec, varyHeaders);
    const lifetime = this.lifetimeOf(res, resCC);
    // A zero-lifetime response is still worth storing when it carries a
    // validator: the next request becomes a cheap conditional GET (304).
    if (lifetime.sec <= 0 && !force && this.cfg.respectHeaders) {
      const hasValidator = R.getHeader(res.headers || [], 'etag') ||
        R.getHeader(res.headers || [], 'last-modified');
      if (!hasValidator) return { stored: false, reason: 'ni duree de vie ni validateur (ETag/Last-Modified)' };
    }

    // Store a readable representation: decompress when we can, and drop the
    // Content-Encoding header so what we serve matches what we stored.
    const rawBody = res.body || Buffer.alloc(0);
    const encoding = R.getHeader(res.headers || [], 'content-encoding') || '';
    const dec = R.decodeBody(rawBody, encoding);
    const body = dec.body;
    let headers = res.headers || [];
    if (dec.decoded) {
      headers = R.removeHeader(headers, 'content-encoding');
      headers = R.setHeader(headers, 'Content-Length', String(body.length));
    }
    const contentType = R.getHeader(headers, 'content-type') || '';
    const asText = R.isTextLike(contentType, body);

    const now = Date.now();
    const dateHeader = R.getHeader(res.headers || [], 'date');
    const ageHeader = num(R.getHeader(res.headers || [], 'age')) || 0;
    const apparentAge = dateHeader ? Math.max(0, (now - Date.parse(dateHeader)) / 1000) : 0;
    const prev = this.entries.get(key);

    const meta = {
      key,
      file: slug(spec.host, 40) + '_' + slug(spec.target.split('?')[0].split('/').filter(Boolean).pop() || 'index', 32) + '.' + key.slice(0, 8),
      url,
      method,
      scheme: spec.scheme,
      host: spec.host,
      port: Number(spec.port),
      target: spec.target,
      status: res.status,
      statusMessage: res.statusMessage || '',
      httpVersion: res.version || '',
      headers,
      requestHeaders: (spec.headers || []).filter(([k]) => /^(accept|accept-encoding|accept-language|user-agent|cookie|authorization|range)$/i.test(k)),
      varyHeaders,
      varyKey,
      contentType,
      contentEncoding: dec.decoded ? '' : encoding,
      // how the body sits in this very file
      bodyEncoding: asText ? 'utf8' : 'base64',
      storedDecodedFrom: dec.decoded ? dec.encoding : null,
      size: body.length,
      transferSize: rawBody.length,
      etag: R.getHeader(res.headers || [], 'etag') || null,
      lastModified: R.getHeader(res.headers || [], 'last-modified') || null,
      storedAt: now,
      initialAgeSec: Math.round(Math.max(ageHeader, apparentAge)),
      lifetimeSec: lifetime.sec,
      lifetimeSource: lifetime.source,
      mustRevalidate: !!(resCC['must-revalidate'] || resCC['proxy-revalidate']),
      immutable: !!resCC.immutable,
      noCache: !!resCC['no-cache'],
      // timings of the fetch that produced this entry
      fetchMs: extra.fetchMs != null ? extra.fetchMs : (res.timings ? res.timings.totalMs : null),
      ttfbMs: res.timings ? res.timings.ttfbMs : null,
      connectMs: res.timings ? res.timings.connectMs : null,
      // running counters
      hits: prev ? prev.hits : 0,
      revalidations: prev ? prev.revalidations : 0,
      msSaved: prev ? prev.msSaved : 0,
      bytesSaved: prev ? prev.bytesSaved : 0,
      lastAccess: now,
      lastStatus: 'stored',
      // The body lives in this JSON file: plain text when it is readable,
      // base64 otherwise. It is always the LAST key so the metadata stays
      // visible at the top when the file is opened.
      body: asText ? body.toString('utf8') : body.toString('base64'),
    };

    try {
      fs.writeFileSync(this._files(meta).json, JSON.stringify(meta, null, 2), 'utf8');
    } catch (e) {
      return { stored: false, reason: 'ecriture disque: ' + e.message };
    }
    this.entries.set(key, meta);
    this.stats.stores++;
    this._evictIfNeeded();
    this._saveStats();
    return { stored: true, entry: meta, reason: lifetime.source };
  }

  /** Freshness lifetime in seconds + where it came from (for the UI). */
  lifetimeOf(res, resCCin) {
    const resCC = resCCin || parseCacheControl(R.getHeader(res.headers || [], 'cache-control'));
    if (!this.cfg.respectHeaders) {
      return { sec: this.cfg.heuristicMaxSeconds, source: 'cache force (en-tetes ignores)' };
    }
    const sMaxAge = num(resCC['s-maxage']);
    if (sMaxAge !== null) return { sec: sMaxAge, source: 's-maxage=' + sMaxAge };
    const maxAge = num(resCC['max-age']);
    if (maxAge !== null) return { sec: maxAge, source: 'max-age=' + maxAge };
    const expires = R.getHeader(res.headers || [], 'expires');
    const date = R.getHeader(res.headers || [], 'date');
    if (expires) {
      const exp = Date.parse(expires);
      const base = date ? Date.parse(date) : Date.now();
      if (Number.isFinite(exp) && Number.isFinite(base)) {
        return { sec: Math.max(0, Math.round((exp - base) / 1000)), source: 'Expires' };
      }
    }
    const lm = R.getHeader(res.headers || [], 'last-modified');
    if (lm && this.cfg.heuristicFraction > 0) {
      const lmT = Date.parse(lm);
      const base = date ? Date.parse(date) : Date.now();
      if (Number.isFinite(lmT) && Number.isFinite(base) && base > lmT) {
        const sec = Math.min(
          Math.round(((base - lmT) / 1000) * this.cfg.heuristicFraction),
          this.cfg.heuristicMaxSeconds,
        );
        return { sec, source: 'heuristique Last-Modified (' + Math.round(this.cfg.heuristicFraction * 100) + '%)' };
      }
    }
    return { sec: 0, source: 'aucune duree indiquee (revalidation systematique)' };
  }

  // ------------------------------------------------------------ hit / 304 ---

  /** Record a cache hit; `originalMs` is what the first network fetch cost. */
  hit(meta, servedMs) {
    meta.hits++;
    meta.lastAccess = Date.now();
    meta.lastStatus = 'hit';
    const saved = Math.max(0, (meta.fetchMs || 0) - (servedMs || 0));
    meta.msSaved += saved;
    meta.bytesSaved += meta.size;
    this.stats.hits++;
    this.stats.msSaved += saved;
    this.stats.bytesSaved += meta.size;
    this.stats.bytesServed += meta.size;
    this._persist(meta);
    this._saveStats();
  }

  miss() { this.stats.misses++; this._saveStats(); }

  /** 304 from the origin: refresh the stored metadata, keep the body. */
  refresh(meta, res) {
    const resCC = parseCacheControl(R.getHeader(res.headers || [], 'cache-control'));
    const lifetime = this.lifetimeOf(res, resCC);
    meta.storedAt = Date.now();
    meta.initialAgeSec = num(R.getHeader(res.headers || [], 'age')) || 0;
    meta.lifetimeSec = lifetime.sec;
    meta.lifetimeSource = lifetime.source;
    meta.revalidations++;
    meta.lastAccess = Date.now();
    meta.lastStatus = 'revalide (304)';
    const etag = R.getHeader(res.headers || [], 'etag');
    if (etag) meta.etag = etag;
    // merge any updated headers (RFC 9111 4.3.4)
    for (const [k, v] of res.headers || []) {
      if (/^(content-length|content-encoding|transfer-encoding|connection)$/i.test(k)) continue;
      meta.headers = R.setHeader(meta.headers, k, v);
    }
    this.stats.revalidations++;
    this._persist(meta);
    this._saveStats();
  }

  _persist(meta) {
    try { fs.writeFileSync(this._files(meta).json, JSON.stringify(meta, null, 2), 'utf8'); }
    catch { /* non fatal */ }
  }

  // ------------------------------------------------------------ management ---

  bodyOf(key) {
    const meta = this.entries.get(key);
    return meta ? this._readBody(meta) : null;
  }

  remove(key) {
    const meta = this.entries.get(key);
    if (!meta) return false;
    const f = this._files(meta);
    try { fs.rmSync(f.bin, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(f.json, { force: true }); } catch { /* ignore */ }
    this.entries.delete(key);
    return true;
  }

  clear() {
    const n = this.entries.size;
    for (const key of [...this.entries.keys()]) this.remove(key);
    return n;
  }

  /** Mark every entry stale without deleting the bodies (forces revalidation). */
  invalidateAll() {
    for (const meta of this.entries.values()) {
      meta.lifetimeSec = 0;
      meta.lastStatus = 'invalide manuellement';
      this._persist(meta);
    }
    return this.entries.size;
  }

  totalBytes() {
    let n = 0;
    for (const m of this.entries.values()) n += m.size;
    return n;
  }

  _evictIfNeeded() {
    const max = this.cfg.maxTotalBytes;
    if (!max) return;
    let total = this.totalBytes();
    if (total <= max) return;
    const byAge = [...this.entries.values()].sort((a, b) => a.lastAccess - b.lastAccess);
    for (const meta of byAge) {
      if (total <= max) break;
      total -= meta.size;
      this.remove(meta.key);
      this.stats.evictions++;
    }
  }

  /** Snapshot for the Cache panel. */
  list() {
    return [...this.entries.values()].map((m) => ({
      key: m.key,
      url: m.url,
      method: m.method,
      host: m.host,
      status: m.status,
      contentType: m.contentType,
      contentEncoding: m.contentEncoding,
      size: m.size,
      ageSec: this.ageOf(m),
      ttlSec: this.ttlOf(m),
      lifetimeSec: m.lifetimeSec,
      lifetimeSource: m.lifetimeSource,
      state: (m.lifetimeSec > 0 && this.ttlOf(m) >= 0)
        ? (m.noCache || m.mustRevalidate ? 'a revalider' : 'frais')
        : (m.lifetimeSec > 0 ? 'perime' : 'a revalider'),
      storedAt: m.storedAt,
      lastAccess: m.lastAccess,
      hits: m.hits,
      revalidations: m.revalidations,
      fetchMs: m.fetchMs,
      ttfbMs: m.ttfbMs,
      msSaved: m.msSaved,
      bytesSaved: m.bytesSaved,
      etag: m.etag,
      lastModified: m.lastModified,
      varyHeaders: m.varyHeaders,
      bodyEncoding: m.bodyEncoding || 'bin',
      storedDecodedFrom: m.storedDecodedFrom || null,
      transferSize: m.transferSize != null ? m.transferSize : m.size,
      lastStatus: m.lastStatus,
      file: m.file,
      httpVersion: m.httpVersion,
    })).sort((a, b) => b.lastAccess - a.lastAccess);
  }

  detail(key) {
    const m = this.entries.get(key);
    if (!m) return null;
    const body = this.bodyOf(key) || Buffer.alloc(0);
    const dec = R.decodeBody(body, m.contentEncoding);   // no-op for new entries
    const text = R.isTextLike(m.contentType, dec.body);
    return {
      meta: Object.assign({}, m, { ageSec: this.ageOf(m), ttlSec: this.ttlOf(m) }),
      rawResponse: R.responseToRaw({
        version: m.httpVersion || 'HTTP/1.1',
        status: m.status,
        statusMessage: m.statusMessage,
        headers: m.headers,
        body: text ? dec.body : Buffer.from(R.hexDump(dec.body)),
      }),
      isText: text,
      preview: R.makePreview(m.contentType, dec.body, m.url,
        { method: m.method, status: m.status }),
      decoded: dec.decoded,
      files: { json: this._files(m).json },
    };
  }

  summary() {
    const total = this.stats.hits + this.stats.misses;
    return {
      entries: this.entries.size,
      bytes: this.totalBytes(),
      dir: this.dir,
      hits: this.stats.hits,
      misses: this.stats.misses,
      stores: this.stats.stores,
      revalidations: this.stats.revalidations,
      evictions: this.stats.evictions,
      hitRate: total ? this.stats.hits / total : 0,
      bytesSaved: this.stats.bytesSaved,
      msSaved: Math.round(this.stats.msSaved),
      enabled: !!this.cfg.enabled,
    };
  }

  resetStats() {
    this.stats = {
      hits: 0, misses: 0, stores: 0, revalidations: 0, evictions: 0,
      bytesServed: 0, bytesSaved: 0, msSaved: 0,
    };
    this._saveStats();
  }
}

module.exports = { HttpCache, parseCacheControl };
