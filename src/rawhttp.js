'use strict';
/**
 * Raw HTTP text <-> structured message.
 *
 * Everything the user edits in the Intercept / Repeater panels goes through
 * here. Headers are kept as ordered [name, value] pairs so the original casing,
 * order and duplicates survive a round-trip, and nothing stops the user from
 * writing an unknown method (PROPFIND, QUERY, FOO...) or an exotic version
 * (HTTP/1.0, HTTP/2, HTTP/0.9, ICY/1.0...): we only parse, we never police.
 */
const zlib = require('zlib');

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);

/**
 * Methods offered in the UI dropdowns: the standard set (RFC 9110).
 * This list is only a convenience — the request line stays free text, so a
 * method typed by hand (PROPFIND, QUERY, or an invented one) is sent as-is and
 * the dropdown then shows it as "(personnalisé)".
 */
const METHODS = [
  'GET', 'PUT', 'POST', 'TRACE', 'DELETE', 'OPTIONS', 'HEAD', 'CONNECT', 'PATCH',
];

const VERSIONS = ['HTTP/1.1', 'HTTP/2', 'HTTP/1.0', 'HTTP/0.9', 'HTTP/3'];

// ---------------------------------------------------------------- headers ---

function headerPairsFromRaw(rawHeaders) {
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) out.push([rawHeaders[i], rawHeaders[i + 1]]);
  return out;
}

function getHeader(pairs, name) {
  const lower = name.toLowerCase();
  for (const [k, v] of pairs) if (k.toLowerCase() === lower) return v;
  return undefined;
}

function getAllHeaders(pairs, name) {
  const lower = name.toLowerCase();
  return pairs.filter(([k]) => k.toLowerCase() === lower).map(([, v]) => v);
}

function removeHeader(pairs, name) {
  const lower = name.toLowerCase();
  return pairs.filter(([k]) => k.toLowerCase() !== lower);
}

function setHeader(pairs, name, value) {
  const lower = name.toLowerCase();
  let done = false;
  const out = [];
  for (const [k, v] of pairs) {
    if (k.toLowerCase() === lower) {
      if (done) continue;
      out.push([k, String(value)]);
      done = true;
    } else out.push([k, v]);
  }
  if (!done) out.push([name, String(value)]);
  return out;
}

function stripHopByHop(pairs) {
  return pairs.filter(([k]) => !HOP_BY_HOP.has(k.toLowerCase()));
}

function flatten(pairs) {
  const out = [];
  for (const [k, v] of pairs) out.push(k, v);
  return out;
}

// ------------------------------------------------------------- serialising ---

function headersToText(pairs) {
  return pairs.map(([k, v]) => k + ': ' + v).join('\n');
}

/** Structured request -> editable text. */
function requestToRaw(r) {
  const line = (r.version === '' || r.version == null)
    ? r.method + ' ' + r.target
    : r.method + ' ' + r.target + ' ' + r.version;
  const head = [line, headersToText(r.headers || [])].filter(Boolean).join('\n');
  return head + '\n\n' + bodyToText(r.body);
}

function responseToRaw(r) {
  const line = (r.version || 'HTTP/1.1') + ' ' + r.status +
    (r.statusMessage ? ' ' + r.statusMessage : '');
  const head = [line, headersToText(r.headers || [])].filter(Boolean).join('\n');
  return head + '\n\n' + bodyToText(r.body);
}

function bodyToText(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  return body.toString('utf8');
}

// ----------------------------------------------------------------- parsing ---

function splitMessage(text) {
  const norm = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const idx = norm.indexOf('\n\n');
  if (idx < 0) return { head: norm, body: '' };
  return { head: norm.slice(0, idx), body: norm.slice(idx + 2) };
}

function parseHeaderLines(lines) {
  const pairs = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (/^[ \t]/.test(line) && pairs.length) {          // obs-fold continuation
      pairs[pairs.length - 1][1] += ' ' + line.trim();
      continue;
    }
    const i = line.indexOf(':');
    if (i < 0) { pairs.push([line.trim(), '']); continue; }
    pairs.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return pairs;
}

/** Editable text -> structured request. Accepts anything; never throws. */
function parseRawRequest(text) {
  const { head, body } = splitMessage(text);
  const lines = head.split('\n');
  const first = (lines.shift() || '').trim();
  const parts = first.split(/\s+/);
  return {
    method: parts[0] || 'GET',
    target: parts[1] || '/',
    version: parts[2] || '',
    headers: parseHeaderLines(lines),
    body: Buffer.from(body, 'utf8'),
  };
}

function parseRawResponse(text) {
  const { head, body } = splitMessage(text);
  const lines = head.split('\n');
  const first = (lines.shift() || '').trim();
  const m = first.match(/^(\S+)\s+(\d{3})(?:\s+([\s\S]*))?$/);
  return {
    version: m ? m[1] : 'HTTP/1.1',
    status: m ? Number(m[2]) : 200,
    statusMessage: (m && m[3]) ? m[3] : '',
    headers: parseHeaderLines(lines),
    body: Buffer.from(body, 'utf8'),
  };
}

/** Parse raw bytes read straight off a socket (raw / HTTP-0.9 upstream path). */
function parseResponseBuffer(buf) {
  const sepCRLF = buf.indexOf('\r\n\r\n');
  const sepLF = buf.indexOf('\n\n');
  let headEnd = -1;
  let bodyStart = -1;
  if (sepCRLF >= 0 && (sepLF < 0 || sepCRLF <= sepLF)) { headEnd = sepCRLF; bodyStart = sepCRLF + 4; }
  else if (sepLF >= 0) { headEnd = sepLF; bodyStart = sepLF + 2; }
  if (headEnd < 0) {
    return { version: 'HTTP/0.9', status: 200, statusMessage: '', headers: [], body: buf };
  }
  const head = buf.slice(0, headEnd).toString('latin1');
  let body = buf.slice(bodyStart);
  const lines = head.split(/\r?\n/);
  const first = lines.shift() || '';
  const m = first.match(/^(\S+)\s+(\d{3})(?:\s+(.*))?$/);
  const headers = parseHeaderLines(lines);
  if (String(getHeader(headers, 'transfer-encoding') || '').toLowerCase().includes('chunked')) {
    body = dechunk(body);
  }
  return {
    version: m ? m[1] : 'HTTP/1.1',
    status: m ? Number(m[2]) : 0,
    statusMessage: (m && m[3]) ? m[3] : '',
    headers,
    body,
  };
}

function dechunk(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i);
    if (nl < 0) break;
    const size = parseInt(buf.slice(i, nl).toString('latin1').split(';')[0], 16);
    if (!Number.isFinite(size) || size === 0) break;
    out.push(buf.slice(nl + 2, nl + 2 + size));
    i = nl + 2 + size + 2;
  }
  return Buffer.concat(out);
}

// ------------------------------------------------------- content encodings ---

function decodeBody(body, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  if (!body || !body.length || !enc || enc === 'identity') {
    return { body, decoded: false, encoding: enc };
  }
  try {
    let out;
    if (enc === 'gzip' || enc === 'x-gzip') out = zlib.gunzipSync(body);
    else if (enc === 'deflate') {
      try { out = zlib.inflateSync(body); } catch { out = zlib.inflateRawSync(body); }
    } else if (enc === 'br') out = zlib.brotliDecompressSync(body);
    else if (enc === 'zstd' && zlib.zstdDecompressSync) out = zlib.zstdDecompressSync(body);
    else return { body, decoded: false, encoding: enc, error: 'encodage non supporte: ' + enc };
    return { body: out, decoded: true, encoding: enc };
  } catch (e) {
    return { body, decoded: false, encoding: enc, error: e.message };
  }
}

function encodeBody(body, encoding) {
  const enc = String(encoding || '').toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gzipSync(body);
    if (enc === 'deflate') return zlib.deflateSync(body);
    if (enc === 'br') return zlib.brotliCompressSync(body);
    if (enc === 'zstd' && zlib.zstdCompressSync) return zlib.zstdCompressSync(body);
  } catch { /* fall through */ }
  return null;
}

const TEXTISH = /^(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|ld\+json|xhtml\+xml|rss\+xml|atom\+xml|x-ndjson)|image\/svg)/i;

function isTextLike(contentType, body) {
  const ct = String(contentType || '');
  if (ct && TEXTISH.test(ct)) return true;
  if (ct) return false;
  if (!body || !body.length) return true;
  const n = Math.min(body.length, 1024);
  let weird = 0;
  for (let i = 0; i < n; i++) {
    const c = body[i];
    if (c === 0) return false;
    if (c < 9 || (c > 13 && c < 32)) weird++;
  }
  return weird / n < 0.1;
}

/**
 * Describe a body for the "Rendu" preview tab: HTML to drop straight into the
 * preview frame, text to show pre-formatted, or an image as a data: URL.
 * History, repeater and cache all go through this so the three preview panes
 * behave the same way.
 */
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

function makePreview(contentType, body, url, about) {
  const ct = String(contentType || '').split(';')[0].trim().toLowerCase();
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(String(body == null ? '' : body), 'utf8');
  const base = {
    contentType: ct,
    url: String(url || ''),
    size: buf.length,
    method: (about && about.method) || '',
    status: (about && about.status) || 0,
  };
  if (!buf.length) return Object.assign(base, { kind: 'empty' });
  if (buf.length > PREVIEW_MAX_BYTES) return Object.assign(base, { kind: 'too-big' });
  if (ct.startsWith('image/') && ct !== 'image/svg+xml') {
    return Object.assign(base, {
      kind: 'image',
      dataUrl: 'data:' + ct + ';base64,' + buf.toString('base64'),
    });
  }
  if (!isTextLike(contentType, buf)) return Object.assign(base, { kind: 'binary' });
  const text = buf.toString('utf8');
  // SVG and XHTML are markup too: the frame renders them as a document.
  const markup = /html|xml|image\/svg/.test(ct) ||
    (!ct && /^\s*<(!doctype|html|svg|\?xml)/i.test(text));
  return Object.assign(base, { kind: markup ? 'html' : 'text', text });
}

function charsetOf(contentType) {
  const m = /charset=\s*"?([\w-]+)"?/i.exec(String(contentType || ''));
  return m ? m[1].toLowerCase() : null;
}

function hexDump(buf, limit) {
  limit = limit || 4096;
  const b = buf.slice(0, limit);
  const lines = [];
  for (let i = 0; i < b.length; i += 16) {
    const slice = b.slice(i, i + 16);
    const hex = Array.from(slice).map((c) => c.toString(16).padStart(2, '0')).join(' ').padEnd(47, ' ');
    const ascii = Array.from(slice).map((c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : '.')).join('');
    lines.push(i.toString(16).padStart(8, '0') + '  ' + hex + '  |' + ascii + '|');
  }
  if (buf.length > limit) lines.push('... (' + (buf.length - limit) + ' octets de plus)');
  return lines.join('\n');
}

module.exports = {
  HOP_BY_HOP, METHODS, VERSIONS,
  headerPairsFromRaw, getHeader, getAllHeaders, setHeader, removeHeader,
  stripHopByHop, flatten, headersToText,
  requestToRaw, responseToRaw, bodyToText,
  parseRawRequest, parseRawResponse, parseResponseBuffer, dechunk,
  decodeBody, encodeBody, isTextLike, charsetOf, hexDump,
  makePreview, PREVIEW_MAX_BYTES,
};
