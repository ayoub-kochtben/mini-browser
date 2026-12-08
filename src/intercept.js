'use strict';
/**
 * Intercept queue: the "stop the request" feature.
 *
 * The proxy calls hold() and simply awaits the returned promise, so the HTTP
 * exchange is literally frozen on the wire until the UI answers with
 * forward / forward-edited / drop. Nothing is time-limited: a held flow stays
 * held (the browser tab just keeps spinning) which is exactly what Burp does.
 */
const { EventEmitter } = require('events');

let seq = 0;

function matchHost(patterns, host) {
  if (!patterns || !patterns.length) return true;
  for (const p of patterns) {
    const s = String(p).trim();
    if (!s) continue;
    if (s.startsWith('/') && s.lastIndexOf('/') > 0) {
      const end = s.lastIndexOf('/');
      try {
        if (new RegExp(s.slice(1, end), s.slice(end + 1) || 'i').test(host)) return true;
      } catch { /* bad regex: ignore */ }
    } else if (host.toLowerCase().includes(s.toLowerCase())) return true;
  }
  return false;
}

class Interceptor extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;             // live reference to config.values.intercept
    this.pending = new Map();         // id -> item
  }

  get cfg() { return this.config; }
  get mode() { return this.cfg.mode || 'off'; }

  setMode(mode) {
    this.cfg.mode = mode;
    this.emit('mode', mode);
    if (mode === 'off') this.forwardAll();
    return mode;
  }

  /** Does this flow match the user's intercept filters? */
  inScope(flow, kind) {
    const mode = this.mode;
    if (mode === 'off') return false;
    if (kind === 'request' && mode !== 'request' && mode !== 'both') return false;
    if (kind === 'response' && mode !== 'response' && mode !== 'both') return false;
    if (!matchHost(this.cfg.scopeHosts, flow.host)) return false;
    const methods = this.cfg.methods || [];
    if (methods.length && !methods.map((m) => m.toUpperCase()).includes(String(flow.method).toUpperCase())) {
      return false;
    }
    if (this.cfg.skipStatic) {
      const pathOnly = String(flow.target || '').split('?')[0].toLowerCase();
      const ext = pathOnly.slice(pathOnly.lastIndexOf('.'));
      if (ext && (this.cfg.skipStaticExt || []).includes(ext)) return false;
      if (kind === 'response' && /^(image|font|video|audio)\//i.test(flow.responseContentType || '')) return false;
    }
    return true;
  }

  /**
   * Freeze a flow and wait for the user.
   * @param {'request'|'response'} kind
   * @param {object} item {flow, raw, meta}
   * @returns {Promise<{action:'forward'|'drop', raw?:string, exact?:boolean,
   *                    version?:string, note?:string}>}
   */
  hold(kind, item) {
    const id = 'i' + (++seq);
    return new Promise((resolve) => {
      const entry = Object.assign({
        id,
        kind,
        createdAt: Date.now(),
        resolve,
      }, item);
      this.pending.set(id, entry);
      this.emit('pending', this.publicItem(entry));
      this.emit('change', this.list());
    });
  }

  publicItem(entry) {
    return {
      id: entry.id,
      kind: entry.kind,
      createdAt: entry.createdAt,
      waitedMs: Date.now() - entry.createdAt,
      flow: entry.flow,
      raw: entry.raw,
      meta: entry.meta || {},
    };
  }

  list() {
    return [...this.pending.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((e) => this.publicItem(e));
  }

  get(id) {
    const e = this.pending.get(id);
    return e ? this.publicItem(e) : null;
  }

  /** Answer one held flow. */
  resolve(id, decision) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    entry.resolve(Object.assign({ action: 'forward', heldMs: Date.now() - entry.createdAt }, decision));
    this.emit('resolved', { id, kind: entry.kind, action: (decision && decision.action) || 'forward' });
    this.emit('change', this.list());
    return true;
  }

  forwardAll() {
    let n = 0;
    for (const id of [...this.pending.keys()]) { this.resolve(id, { action: 'forward' }); n++; }
    return n;
  }

  dropAll() {
    let n = 0;
    for (const id of [...this.pending.keys()]) { this.resolve(id, { action: 'drop' }); n++; }
    return n;
  }

  count() { return this.pending.size; }
}

module.exports = { Interceptor, matchHost };
