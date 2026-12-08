'use strict';
/**
 * Persistent configuration. Stored as JSON next to the app so the user can
 * inspect / edit it by hand (data/config.json).
 */
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  proxy: {
    host: '127.0.0.1',
    // 8080 is often already taken (and on Windows it can even be in a
    // reserved range); if this one is busy the proxy moves to the next free
    // port on its own and writes the choice back here.
    port: 8899,
    // Hosts we never MITM (blind CONNECT tunnel). Useful for cert-pinned apps.
    tunnelOnly: [],
    // Verify upstream server certificates. Off by default so the browser can
    // still reach hosts with broken chains (the real cert info is reported).
    verifyUpstream: false,
    // Max body size (bytes) we are willing to buffer for intercept/cache.
    maxBodyBytes: 32 * 1024 * 1024,
    // Above this announced Content-Length we relay as a stream (no intercept,
    // no caching) instead of holding the body in memory.
    streamThresholdBytes: 2 * 1024 * 1024,
    upstreamTimeoutMs: 30000,
  },
  intercept: {
    // 'off' | 'request' | 'response' | 'both'
    mode: 'off',
    // Only pause flows matching these filters (empty = everything).
    scopeHosts: [],          // substring or /regex/ entries
    methods: [],             // [] = all methods
    skipStatic: true,        // do not pause images/fonts/css/js
    skipStaticExt: ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg',
      '.ico', '.woff', '.woff2', '.ttf', '.otf', '.css', '.js', '.mjs', '.map'],
  },
  cache: {
    enabled: true,
    dir: 'data/cache',
    maxEntryBytes: 8 * 1024 * 1024,
    maxTotalBytes: 512 * 1024 * 1024,
    // Honour Cache-Control / Expires (RFC 9111 subset).
    respectHeaders: true,
    // Store even responses that say no-store / no-cache (lab mode).
    forceStore: false,
    // Heuristic freshness when no explicit lifetime (fraction of Last-Modified age).
    heuristicFraction: 0.1,
    heuristicMaxSeconds: 86400,
    // Serve a stale entry while revalidating in background.
    staleWhileRevalidate: false,
  },
  upstream: {
    // 'auto' (ALPN) | 'h1' | 'h2'
    defaultVersion: 'auto',
  },
  ui: {
    homepage: 'https://example.com',
    // 0 = automatic (55% of the window). Any drag of the panel saves the
    // chosen height here.
    panelHeight: 0,
    language: 'fr',
  },
};

function deepMerge(base, over) {
  if (Array.isArray(base)) return Array.isArray(over) ? over.slice() : base.slice();
  if (base && typeof base === 'object') {
    const out = {};
    for (const k of Object.keys(base)) {
      out[k] = (over && k in over) ? deepMerge(base[k], over[k]) : base[k];
    }
    // keep unknown keys the user added
    if (over && typeof over === 'object') {
      for (const k of Object.keys(over)) if (!(k in out)) out[k] = over[k];
    }
    return out;
  }
  return over === undefined ? base : over;
}

/** Recursive assign that keeps the identity of existing sub-objects. */
function deepAssign(target, over) {
  for (const k of Object.keys(over || {})) {
    const v = over[k];
    if (Array.isArray(v)) target[k] = v.slice();
    else if (v && typeof v === 'object') {
      if (!target[k] || typeof target[k] !== 'object' || Array.isArray(target[k])) target[k] = {};
      deepAssign(target[k], v);
    } else if (v !== undefined) target[k] = v;
  }
  return target;
}

class Config {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'config.json');
    this.values = deepMerge(DEFAULTS, this._read());
  }

  _read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  get() { return this.values; }

  /**
   * Patch by section, e.g. patch({ intercept: { mode: 'both' } }).
   *
   * The merge happens IN PLACE: the cache and the interceptor hold live
   * references to config.values.cache / .intercept, so replacing those
   * sub-objects would leave them reading a stale copy.
   */
  patch(partial) {
    deepAssign(this.values, partial);
    this.save();
    return this.values;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.values, null, 2), 'utf8');
  }
}

module.exports = { Config, DEFAULTS, deepAssign };
