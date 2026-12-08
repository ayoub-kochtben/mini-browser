'use strict';
/* Mini Browser — renderer. Talks to the engine only through window.mb. */

const $ = (id) => document.getElementById(id);
const call = (action, payload) => window.mb.call(action, payload);

// ------------------------------------------------------------------ helpers ---

function bytes(n) {
  if (n == null) return '—';
  if (n < 1024) return n + ' o';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' Ko';
  return (n / 1048576).toFixed(2) + ' Mo';
}
function ms(n) {
  if (n == null) return '—';
  if (n < 1000) return Math.round(n) + ' ms';
  return (n / 1000).toFixed(2) + ' s';
}
function secs(n) {
  if (n == null) return '—';
  const a = Math.abs(n);
  if (a < 60) return n + ' s';
  if (a < 3600) return (n / 60).toFixed(1) + ' min';
  if (a < 86400) return (n / 3600).toFixed(1) + ' h';
  return (n / 86400).toFixed(1) + ' j';
}
function clock(t) {
  const d = new Date(t);
  return d.toLocaleTimeString('fr-FR', { hour12: false }) + '.' +
    String(d.getMilliseconds()).padStart(3, '0');
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function statusClass(s) {
  if (!s) return 's0';
  return 's' + String(s)[0];
}
function cacheChip(status) {
  const map = {
    hit: ['hit', 'HIT'],
    stocke: ['store', 'STOCKÉ'],
    'non stocke': ['miss', 'non stocké'],
    revalide: ['reval', 'REVALIDÉ'],
    revalidation: ['reval', 'revalidation'],
    miss: ['miss', 'miss'],
    contourne: ['miss', 'contourné'],
  };
  const [cls, label] = map[status] || ['miss', status || ''];
  return label ? `<span class="chip ${cls}">${esc(label)}</span>` : '';
}
let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2600);
}
function dl(pairs) {
  return '<dl>' + pairs.filter(Boolean)
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('') + '</dl>';
}
/* ------------------------------------------------------- apercu « Rendu » ---
 * The preview frame is sandboxed (no scripts, opaque origin) and inherits this
 * window's CSP, so a previewed page cannot pull anything off the network
 * behind the proxy's back. It is filled through `srcdoc`: navigating it to a
 * `data:` URL is refused by the CSP ("the scheme 'data:' must be added
 * explicitly"), which is what used to leave the tab stuck on an error page.
 */
const PREVIEW_KINDS = {
  html: 'rendu HTML', text: 'texte', image: 'image',
  empty: 'corps vide', binary: 'binaire', 'too-big': 'trop volumineux',
};

function renderInto(wrapId, preview) {
  const wrap = $(wrapId);
  if (!wrap) return;
  const p = preview && preview.kind ? preview : { kind: 'none', size: null, contentType: '' };
  // Say out loud which single request this is the body of: the pane shows that
  // response and nothing else — no site around it.
  const who = [p.method, p.url].filter(Boolean).join(' ') + (p.status ? ' → ' + p.status : '');
  wrap.querySelector('.renderbar').textContent = [
    who || null,
    p.contentType || 'type inconnu',
    p.size == null ? null : bytes(p.size),
    PREVIEW_KINDS[p.kind] || 'rien à afficher',
    'corps seul, sans scripts ni ressources distantes',
  ].filter(Boolean).join(' · ');
  wrap.querySelector('iframe.render').srcdoc = previewDoc(p);
}

/**
 * Show or hide a preview pane. Hiding also empties the frame: the preview is
 * built on demand and dropped as soon as the pane is closed, so no page stays
 * loaded behind a tab nobody is looking at.
 */
function setRenderVisible(wrapId, on, preview) {
  const wrap = $(wrapId);
  if (!wrap) return;
  wrap.hidden = !on;
  if (on) renderInto(wrapId, preview);
  else {
    wrap.querySelector('iframe.render').srcdoc = '';
    wrap.querySelector('.renderbar').textContent = '';
  }
}

function previewShell(inner) {
  return '<!doctype html><html lang="fr"><head><meta charset="utf-8"><style>' +
    'html,body{margin:0;min-height:100%}' +
    'body{background:#0d0f13;color:#e8eaf0;padding:12px;' +
    'font:12px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word}' +
    '.msg{font-family:system-ui,sans-serif;color:#929bad;text-align:center;padding:32px 12px;white-space:normal}' +
    'img{max-width:100%;height:auto;display:block;margin:12px auto;' +
    'background:repeating-conic-gradient(#d8d8d8 0 25%,#fff 0 50%) 0 0/20px 20px}' +
    '</style></head><body>' + inner + '</body></html>';
}

/*
 * A previewed page is the body of ONE response, not the site it came from.
 *
 * - `<base href="about:blank">` makes every relative URL in it unresolvable,
 *   so the markup can never point back at the live site (or at a local file).
 * - the stylesheet appended last neutralises page-level layout — the viewport
 *   margins, the `60vw` centring and the full-height rules a real page uses —
 *   so the content starts at the top of the pane instead of being laid out for
 *   a full browser window. Colours, fonts and the page's own styling stay.
 */
const PREVIEW_INERT_BASE = '<base href="about:blank">';
const PREVIEW_FIT_CSS =
  '<style>html,body{margin:0 !important;width:auto !important;min-width:0 !important;' +
  'max-width:none !important;height:auto !important;min-height:0 !important;' +
  'position:static !important;float:none !important;overflow:visible !important}' +
  'body{padding:10px !important;box-sizing:border-box !important}</style>';

function asBodyOnly(html) {
  let out = String(html || '');
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + PREVIEW_INERT_BASE);
  else if (/<html[^>]*>/i.test(out)) {
    out = out.replace(/<html[^>]*>/i, (m) => m + '<head>' + PREVIEW_INERT_BASE + '</head>');
  } else out = PREVIEW_INERT_BASE + out;
  return out + PREVIEW_FIT_CSS;      // last stylesheet wins the !important ties
}

/** JSON bodies read far better re-indented. */
function prettyText(p) {
  const t = String(p.text || '');
  if (/json/.test(p.contentType || '') || /^\s*[[{]/.test(t)) {
    try { return JSON.stringify(JSON.parse(t), null, 2); } catch { /* keep the original */ }
  }
  return t;
}

function previewDoc(p) {
  switch (p.kind) {
    case 'html':
      return asBodyOnly(p.text);
    case 'text':
      return previewShell(esc(prettyText(p)));
    case 'image':
      return previewShell('<img src="' + esc(p.dataUrl) + '" alt="">');
    case 'empty':
      return previewShell('<div class="msg">Corps vide : il n&rsquo;y a rien à afficher.</div>');
    case 'binary':
      return previewShell('<div class="msg">Corps binaire (' + esc(p.contentType || 'type inconnu') +
        ', ' + bytes(p.size) + ').<br>L&rsquo;onglet « Brut » en donne la vue hexadécimale.</div>');
    case 'too-big':
      return previewShell('<div class="msg">Corps trop volumineux pour l&rsquo;aperçu (' +
        bytes(p.size) + ').</div>');
    default:
      return previewShell('<div class="msg">Aucune réponse à afficher.</div>');
  }
}

let STATE = null;

// --------------------------------------------------------------------- tabs ---

const tabs = [];
let activeTab = null;
let tabSeq = 0;

function newTab(url, background) {
  const id = ++tabSeq;
  const wv = document.createElement('webview');
  wv.setAttribute('partition', 'persist:mini-browser');
  wv.setAttribute('allowpopups', '');
  wv.setAttribute('src', url || STATE.homepage);
  $('views').appendChild(wv);

  const el = document.createElement('div');
  el.className = 'tab';
  el.innerHTML = '<span class="spin"></span><span class="ttl">Nouvel onglet</span><span class="x">×</span>';
  el.querySelector('.x').onclick = (e) => { e.stopPropagation(); closeTab(id); };
  el.onclick = () => selectTab(id);
  $('tabstrip').insertBefore(el, $('newtab'));

  const tab = {
    id, wv, el,
    title: 'Nouvel onglet',
    url: url || STATE.homepage,
    loading: true,
    // A <webview> only accepts method calls (canGoBack, loadURL, reload...)
    // once it is attached AND has emitted dom-ready. Before that we drive it
    // through its src attribute instead.
    ready: false,
  };
  tabs.push(tab);

  wv.addEventListener('dom-ready', () => {
    tab.ready = true;
    if (tab === activeTab) paintToolbar();
  });
  wv.addEventListener('destroyed', () => { tab.ready = false; });

  wv.addEventListener('page-title-updated', (e) => { tab.title = e.title; paintTab(tab); });
  wv.addEventListener('did-start-loading', () => { tab.loading = true; paintTab(tab); });
  wv.addEventListener('did-stop-loading', () => {
    tab.loading = false;
    tab.url = wv.getURL();
    paintTab(tab);
    if (tab === activeTab) paintToolbar();
  });
  wv.addEventListener('did-navigate', (e) => {
    tab.url = e.url;
    if (tab === activeTab) paintToolbar();
  });
  wv.addEventListener('did-navigate-in-page', (e) => {
    if (e.isMainFrame) { tab.url = e.url; if (tab === activeTab) paintToolbar(); }
  });
  wv.addEventListener('did-fail-load', (e) => {
    if (e.errorCode === -3) return;                       // aborted
    tab.loading = false;
    paintTab(tab);
    if (e.validatedURL === tab.url) toast('Échec du chargement : ' + e.errorDescription);
  });

  if (!background) selectTab(id);
  paintTab(tab);
  return tab;
}

function paintTab(tab) {
  tab.el.querySelector('.ttl').textContent = tab.title || tab.url;
  tab.el.querySelector('.ttl').title = tab.url;
  tab.el.querySelector('.spin').textContent = tab.loading ? '◌' : '';
}

function selectTab(id) {
  activeTab = tabs.find((t) => t.id === id) || null;
  for (const t of tabs) {
    t.el.classList.toggle('on', t === activeTab);
    t.wv.classList.toggle('on', t === activeTab);
  }
  $('blank').style.display = tabs.length ? 'none' : 'grid';
  paintToolbar();
  repaintActiveView();
}

function closeTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [tab] = tabs.splice(i, 1);
  tab.el.remove();
  tab.wv.remove();
  if (activeTab === tab) {
    const next = tabs[i] || tabs[i - 1];
    if (next) selectTab(next.id);
    else { activeTab = null; $('blank').style.display = 'grid'; paintToolbar(); }
  }
}

/** Call a <webview> method only when the guest is alive; never throw. */
function wvCall(tab, method, ...args) {
  if (!tab || !tab.ready || !tab.wv.isConnected) return undefined;
  try { return tab.wv[method](...args); } catch { return undefined; }
}

/** Navigate a tab whether or not its guest is ready yet. */
function tabGo(tab, url) {
  if (!tab) return;
  tab.url = url;
  tab.loading = true;
  paintTab(tab);
  if (tab.ready) wvCall(tab, 'loadURL', url);
  else tab.wv.setAttribute('src', url);
}

function paintToolbar() {
  const t = activeTab;
  $('url').value = t ? t.url : '';
  $('back').disabled = !wvCall(t, 'canGoBack');
  $('fwd').disabled = !wvCall(t, 'canGoForward');
  $('reload').disabled = !t;
  const lock = $('lock');
  if (!t) { lock.textContent = '—'; lock.className = ''; }
  else if (String(t.url).startsWith('https://')) {
    lock.textContent = '🔓 MITM';
    lock.className = 'mitm';
    lock.title = 'TLS déchiffré par le proxy local (certificat signé par ta CA)';
  } else {
    lock.textContent = '⚠ http';
    lock.className = '';
    lock.title = 'Connexion en clair';
  }
}

function navigate(input) {
  let v = String(input || '').trim();
  if (!v) return;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(v) || /^[^\s/]+\.[^\s/]{2,}(\/|:|$)/.test(v)) {
      v = 'http' + (/^localhost|^127\.|^\[::1\]/.test(v) ? '' : 's') + '://' + v;
    } else {
      v = 'https://duckduckgo.com/?q=' + encodeURIComponent(v);
    }
  }
  if (!activeTab) newTab(v);
  else tabGo(activeTab, v);
}

$('newtab').onclick = () => newTab();
$('back').onclick = () => wvCall(activeTab, 'goBack');
$('fwd').onclick = () => wvCall(activeTab, 'goForward');
$('reload').onclick = () => wvCall(activeTab, 'reload');
$('home').onclick = () => navigate(STATE.homepage);
$('url').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') navigate($('url').value);
});
$('url').addEventListener('focus', () => $('url').select());

// -------------------------------------------------------------------- panel ---

let panelView = 'history';
function showPanel(v) {
  panelView = v;
  $('panel').classList.remove('closed');
  for (const b of document.querySelectorAll('#paneltabs button[data-v]')) {
    b.classList.toggle('on', b.dataset.v === v);
  }
  for (const el of document.querySelectorAll('.view')) {
    el.classList.toggle('on', el.id === 'v-' + v);
  }
  if (v === 'cache') refreshCache();
  if (v === 'settings') paintSettings();
}
for (const b of document.querySelectorAll('#paneltabs button[data-v]')) {
  b.onclick = () => showPanel(b.dataset.v);
}
function panelHeight() { return $('panel').getBoundingClientRect().height; }
/*
 * The page above the panel always keeps a usable height. Squeezed to ~100 px,
 * real sites switch to their tiniest layout and pile elements on top of each
 * other (sidebar, sign-in card, header text all overlapping).
 */
function minPageHeight() { return Math.max(220, Math.round(window.innerHeight * 0.3)); }
function maxPanelHeight() {
  const chrome = $('stack').getBoundingClientRect().top + $('grip').offsetHeight;
  return Math.max(36, window.innerHeight - chrome - minPageHeight());
}
function setPanelHeight(h) {
  const clamped = Math.max(34, Math.min(maxPanelHeight(), h));
  $('panel').style.height = clamped + 'px';
  $('panel').classList.toggle('closed', clamped <= 36);
  return clamped;
}
let lastPanelHeight = 0;
function togglePanel() {
  if ($('panel').classList.contains('closed')) setPanelHeight(lastPanelHeight || defaultPanelHeight());
  else { lastPanelHeight = panelHeight(); setPanelHeight(34); }
  repaintActiveView();
}
function toggleMaxPanel() {
  const max = maxPanelHeight();
  if (panelHeight() >= max - 12) setPanelHeight(lastPanelHeight || defaultPanelHeight());
  else { lastPanelHeight = panelHeight(); setPanelHeight(max); }
  repaintActiveView();
}
function defaultPanelHeight() {
  const saved = STATE && STATE.config && STATE.config.ui && STATE.config.ui.panelHeight;
  return saved && saved > 120 ? saved : Math.round(window.innerHeight * 0.4);
}
$('panelbtn').onclick = togglePanel;
document.querySelector('#paneltabs button[data-act=toggle-panel]').onclick = togglePanel;
document.querySelector('#paneltabs button[data-act=max-panel]').onclick = toggleMaxPanel;

/** Generic vertical drag handle: `grip` resizes the element before it. */
/*
 * A <webview> is a separate guest page: once the pointer is over it, mousemove
 * and mouseup go to the guest, not to this window. Dragging the grip upward
 * (over the page) used to freeze the drag, or leave it stuck "on" after the
 * button was released. While a drag is running, a transparent shield covers
 * the whole window so every pointer event stays here.
 */
function dragShield() {
  let s = $('dragshield');
  if (!s) {
    s = document.createElement('div');
    s.id = 'dragshield';
    document.body.appendChild(s);
  }
  return s;
}

/** Generic vertical drag handle: `grip` resizes the element before it. */
function dragResizer(gripId, apply) {
  const grip = $(gripId);
  if (!grip) return;
  let on = false;
  let last = null;
  let raf = 0;
  const flush = () => { raf = 0; if (on && last) apply(last); };
  const stop = () => {
    if (!on) return;
    on = false;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (last) apply(last);
    grip.classList.remove('drag');
    dragShield().hidden = true;
    document.body.style.userSelect = '';
    savePanelLayout();
    repaintActiveView();
  };
  grip.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    on = true;
    last = null;
    grip.classList.add('drag');
    const shield = dragShield();
    shield.style.cursor = getComputedStyle(grip).cursor;
    shield.hidden = false;
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!on) return;
    if (!(e.buttons & 1)) { stop(); return; }     // button released elsewhere
    last = { clientX: e.clientX, clientY: e.clientY };
    if (!raf) raf = requestAnimationFrame(flush); // one resize per frame
  });
  window.addEventListener('mouseup', stop);
  window.addEventListener('blur', stop);
}

/*
 * After its box changes size, a <webview> can keep showing pieces of the frame
 * it painted at the old size on top of the new one (text drawn twice, layers
 * overlapping). Nudging its height by one pixel for a frame makes the guest
 * lay out and paint again from scratch.
 */
let repaintTimer = null;
function repaintActiveView() {
  clearTimeout(repaintTimer);
  repaintTimer = setTimeout(() => {
    const wv = activeTab && activeTab.wv;
    if (!wv || !wv.isConnected) return;
    wv.style.height = 'calc(100% - 1px)';
    requestAnimationFrame(() => requestAnimationFrame(() => { wv.style.height = ''; }));
  }, 60);
}
window.addEventListener('resize', () => {
  // keep the page's minimum height when the window itself shrinks
  if (!$('panel').classList.contains('closed') && panelHeight() > maxPanelHeight()) {
    setPanelHeight(panelHeight());
  }
  repaintActiveView();
});

let saveTimer = null;
function savePanelLayout() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const h = Math.round(panelHeight());
    if (h > 120) call('config.patch', { ui: { panelHeight: h } }).catch(() => {});
  }, 400);
}

// panel height
dragResizer('grip', (e) => setPanelHeight(window.innerHeight - e.clientY));

// table / detail split inside the Historique and Cache views
function splitResizer(gripId, wrapId) {
  dragResizer(gripId, (e) => {
    const wrap = $(wrapId);
    const top = wrap.getBoundingClientRect().top;
    const h = Math.max(60, e.clientY - top);
    wrap.style.flex = '0 0 ' + h + 'px';
  });
}
splitResizer('hgrip', 'htablewrap');
splitResizer('cgrip', 'ctablewrap');

/** Table-only / split / detail-only buttons. */
function viewModes(group, splitId) {
  const wrap = document.querySelector('.viewmodes[data-group=' + group + ']');
  if (!wrap) return;
  for (const b of wrap.querySelectorAll('button')) {
    b.onclick = () => {
      for (const x of wrap.querySelectorAll('button')) x.classList.remove('on');
      b.classList.add('on');
      const el = $(splitId);
      el.classList.toggle('only-table', b.dataset.m === 'table');
      el.classList.toggle('only-detail', b.dataset.m === 'detail');
    };
  }
}
viewModes('hmode', 'hsplit');
viewModes('cmode', 'csplit');

// sub-tab groups (Brut / Rendu / Infos)
function subtabs(group, onPick) {
  const wrap = document.querySelector(`.subtabs[data-group=${group}]`);
  for (const b of wrap.querySelectorAll('button')) {
    b.onclick = () => {
      for (const x of wrap.querySelectorAll('button')) x.classList.remove('on');
      b.classList.add('on');
      onPick(b.dataset.t);
    };
  }
}

// ---------------------------------------------------------------- historique ---

const flows = new Map();
let selectedFlow = null;
let hDetail = null;
let repaintQueued = false;

function queueHistoryRepaint() {
  if (repaintQueued) return;
  repaintQueued = true;
  setTimeout(() => { repaintQueued = false; paintHistory(); }, 120);
}

function historyRows() {
  const q = $('hq').value.trim().toLowerCase();
  let rows = [...flows.values()];
  if (q) {
    rows = rows.filter((f) => (f.url || '').toLowerCase().includes(q) ||
      String(f.method).toLowerCase().includes(q) ||
      String(f.status || '').includes(q) ||
      (f.responseContentType || '').toLowerCase().includes(q));
  }
  if ($('h-int').checked) rows = rows.filter((f) => f.heldRequestMs || f.heldResponseMs);
  if ($('h-mod').checked) rows = rows.filter((f) => f.requestModified || f.responseModified);
  if ($('h-cache').checked) rows = rows.filter((f) => f.cacheStatus === 'hit' || f.cacheStatus === 'revalide');
  return rows.sort((a, b) => b.id - a.id).slice(0, 600);
}

function paintHistory() {
  const rows = historyRows();
  const tb = $('htable').querySelector('tbody');
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="13" class="empty">Aucun flux — navigue dans un onglet.</td></tr>';
    return;
  }
  tb.innerHTML = rows.map((f) => {
    const flags = [
      f.requestModified ? '<span class="chip mod">req modifiée</span>' : '',
      f.responseModified ? '<span class="chip mod">rép modifiée</span>' : '',
      (f.heldRequestMs || f.heldResponseMs)
        ? `<span class="chip held">gelé ${ms((f.heldRequestMs || 0) + (f.heldResponseMs || 0))}</span>` : '',
      f.error ? `<span class="chip err">${esc(f.error.slice(0, 40))}</span>` : '',
      f.origin === 'repeater' ? '<span class="chip store">repeater</span>' : '',
      f.websocket ? '<span class="chip v2">ws</span>' : '',
      f.tunnel ? '<span class="chip miss">tunnel</span>' : '',
    ].filter(Boolean).join(' ');
    const ver = f.httpVersion === 'HTTP/2' ? '<span class="chip v2">h2</span>'
      : esc(String(f.httpVersion || '').replace('HTTP/', ''));
    return `<tr data-id="${f.id}" class="${selectedFlow === f.id ? 'sel' : ''}">
      <td class="num">${f.id}</td>
      <td class="mono">${clock(f.startedAt)}</td>
      <td class="mono">${esc(f.method)}</td>
      <td class="mono">${esc(f.host)}</td>
      <td class="mono" title="${esc(f.target)}">${esc(f.target)}</td>
      <td class="mono ${statusClass(f.status)}">${f.status == null ? '…' : f.status}</td>
      <td class="mono">${ver}</td>
      <td>${esc(String(f.responseContentType || '').split(';')[0])}</td>
      <td class="num">${f.size == null ? '—' : bytes(f.size)}</td>
      <td class="num">${ms(f.totalMs)}</td>
      <td>${cacheChip(f.cacheStatus)}</td>
      <td>${flags}</td>
      <td class="act">
        <button class="rowbtn" data-act="rep" title="Envoyer au Repeater">↪</button>
        <button class="rowbtn" data-act="curl" title="Copier en commande curl">⧉</button>
      </td>
    </tr>`;
  }).join('');
  for (const tr of tb.querySelectorAll('tr[data-id]')) {
    const id = Number(tr.dataset.id);
    tr.onclick = () => selectFlow(id);
    tr.querySelector('[data-act=rep]').onclick = (e) => { e.stopPropagation(); toRepeater(id); };
    tr.querySelector('[data-act=curl]').onclick = async (e) => {
      e.stopPropagation();
      await call('history.curl', id);
      toast('Commande curl du flux #' + id + ' copiée.');
    };
  }
}

async function selectFlow(id) {
  selectedFlow = id;
  paintHistory();
  hDetail = await call('history.detail', id);
  if (!hDetail) return;
  $('hreq').textContent = hDetail.rawRequest;
  $('hsent').textContent = hDetail.sentRequest ||
    "Rien n'a encore été envoyé au serveur pour ce flux\n" +
    '(requête abandonnée, servie depuis le cache, ou tunnel non déchiffré).';
  $('hres').textContent = hDetail.rawResponse || '(pas de réponse)';
  const m = hDetail.meta;
  $('hreqinfo').innerHTML =
    '<h4>Cible</h4>' + dl([
      ['URL', m.url],
      ['Méthode', m.method],
      ['Version client → amont', (m.clientVersion || '?') + ' → ' + (m.upstreamVersion || '?')],
      ['Origine', m.origin],
      ['Taille requête', bytes(m.sizes.request)],
      m.decoded.request && ['Corps décompressé', 'oui'],
      !m.bodiesKept.request && ['Corps tronqué en mémoire', 'oui'],
    ]) +
    (m.tls ? '<h4>TLS vers le serveur</h4>' + dl([
      ['Protocole', m.tls.protocol], ['Chiffrement', m.tls.cipher], ['ALPN', m.tls.alpn],
      ['Certificat', m.tls.subject], ['Émetteur', m.tls.issuer],
      ['Valide jusqu\'au', m.tls.validTo], ['Vérifié', m.tls.authorized ? 'oui' : 'non (vérification désactivée)'],
      m.tls.authorizationError && ['Erreur de chaîne', m.tls.authorizationError],
    ]) : '');
  $('hresinfo').innerHTML =
    '<h4>Chronologie</h4>' + dl([
      ['Connexion', ms(m.timings.connectMs)],
      ['TTFB (1er octet)', ms(m.timings.ttfbMs)],
      ['Total', ms(m.timings.totalMs)],
      ['Amont', ms(m.timings.upstreamMs)],
      m.timings.heldRequestMs && ['Gel de la requête', ms(m.timings.heldRequestMs)],
      m.timings.heldResponseMs && ['Gel de la réponse', ms(m.timings.heldResponseMs)],
    ]) +
    '<h4>Cache</h4>' + dl([
      ['Statut', m.cacheStatus || '—'],
      ['Détail', m.cacheReason || '—'],
      m.cacheKey && ['Clé', m.cacheKey],
      ['Taille réponse', bytes(m.sizes.response)],
      m.decoded.response && ['Corps décompressé', 'oui'],
    ]) +
    (m.error ? '<h4>Erreur</h4>' + dl([['Message', m.error]]) : '');
  if (!$('hrenderwrap').hidden) renderInto('hrenderwrap', hDetail.responsePreview);
}

subtabs('hreq', (t) => {
  $('hreq').hidden = t !== 'raw';
  $('hsent').hidden = t !== 'sent';
  $('hreqinfo').hidden = t !== 'info';
});
subtabs('hres', (t) => {
  $('hres').hidden = t !== 'raw';
  $('hresinfo').hidden = t !== 'info';
  setRenderVisible('hrenderwrap', t === 'render', hDetail && hDetail.responsePreview);
});

$('hq').oninput = queueHistoryRepaint;
for (const id of ['h-int', 'h-mod', 'h-cache']) $(id).onchange = paintHistory;
$('h-clear').onclick = async () => {
  await call('history.clear');
  flows.clear();
  selectedFlow = null;
  hDetail = null;
  $('hreq').textContent = 'Historique vidé.';
  $('hres').textContent = '';
  paintHistory();
};
$('h-curl').onclick = async () => {
  if (!selectedFlow) return toast('Sélectionne d\'abord une ligne.');
  await call('history.curl', selectedFlow);
  toast('Commande curl copiée dans le presse-papiers.');
};
$('h-har').onclick = async () => {
  const r = await call('history.har');
  if (r.canceled) return;
  toast(r.entries + ' échanges exportés → ' + r.file);
};
$('h-repeater').onclick = async () => {
  if (!selectedFlow) return toast('Sélectionne d\'abord une ligne.');
  await toRepeater(selectedFlow);
};

// --------------------------------------------------------------- interception ---

let queue = [];
let iSel = null;

function paintQueue() {
  $('iqn').textContent = queue.length;
  const n = queue.length;
  for (const el of [$('icount'), $('icount2')]) {
    el.hidden = !n;
    el.textContent = n;
  }
  $('ipill').classList.toggle('live', n > 0);
  const list = $('iqlist');
  if (!queue.length) {
    list.innerHTML = '<div class="empty">Rien n\'est gelé.<br><br>Choisis un mode ci-dessus, ' +
      'puis charge une page : la requête s\'arrêtera ici.</div>';
    if (iSel) clearEditor();
    return;
  }
  list.innerHTML = queue.map((it) => `
    <div class="qitem ${iSel === it.id ? 'sel' : ''}" data-id="${it.id}">
      <div class="l1">
        <span class="ikind ${it.kind === 'request' ? 'req' : 'res'}">${it.kind === 'request' ? 'req' : 'rép'}</span>
        <b class="mono">${esc(it.flow.method)}</b>
        <span class="mono" style="color:var(--mut)">${esc(it.flow.host)}</span>
        <span class="w" data-since="${it.createdAt}">0 s</span>
      </div>
      <div class="l2">${esc(it.flow.target)}</div>
    </div>`).join('');
  for (const el of list.querySelectorAll('.qitem')) {
    el.onclick = () => selectQueueItem(el.dataset.id);
  }
  if (!iSel || !queue.some((it) => it.id === iSel)) selectQueueItem(queue[0].id);
}

function clearEditor() {
  iSel = null;
  $('iraw').value = '';
  $('ititle').textContent = 'Éditeur';
  $('imeta').textContent = '';
  $('inote').hidden = true;
  for (const id of ['i-fwd', 'i-drop', 'i-torep']) $(id).disabled = true;
}

function selectQueueItem(id) {
  const it = queue.find((x) => x.id === id);
  if (!it) return clearEditor();
  iSel = id;
  $('iraw').value = it.raw;
  $('iraw').classList.remove('edited');
  $('ititle').textContent = (it.kind === 'request' ? 'Requête gelée' : 'Réponse gelée') +
    ' — ' + it.flow.method + ' ' + it.flow.host + it.flow.target;
  const meta = it.meta || {};
  $('imeta').textContent = [
    meta.scheme + '://' + meta.host + ':' + meta.port,
    'corps ' + bytes(meta.bodyBytes || 0),
  ].join(' · ');
  const notes = [];
  if (meta.decodedFrom) {
    notes.push('Corps affiché décompressé (' + meta.decodedFrom + '). Si tu le modifies, ' +
      'il sera envoyé en clair et l\'en-tête Content-Encoding sera retiré.');
  }
  if (meta.binaryBody) {
    notes.push('Corps binaire non affiché (' + bytes(meta.bodyBytes) +
      ') : il est conservé tel quel si tu ne touches pas au corps.');
  }
  if (it.kind === 'request') {
    notes.push('Content-Length est recalculé automatiquement, sauf en mode « octets exacts ». ' +
      'Tu peux aussi réécrire la cible en absolu (GET http://autre.hote/x HTTP/1.1) pour rerouter.');
  }
  $('inote').innerHTML = notes.map(esc).join('<br>');
  $('inote').hidden = !notes.length;
  for (const id2 of ['i-fwd', 'i-drop', 'i-torep']) $(id2).disabled = false;
  $('imethod').disabled = it.kind !== 'request';
  $('iversion').disabled = it.kind !== 'request';
  syncSelectsFromRaw();
  showPanel('intercept');
}

/** Keep the method/version dropdowns in sync with line 1 of the editor. */
function syncSelectsFromRaw() {
  const line = String($('iraw').value).split('\n')[0] || '';
  const parts = line.trim().split(/\s+/);
  const it = queue.find((x) => x.id === iSel);
  if (!it || it.kind !== 'request') return;
  setSelect($('imethod'), parts[0] || 'GET');
  setSelect($('iversion'), parts[2] || 'auto');
}

function setSelect(sel, value) {
  const v = String(value);
  if (![...sel.options].some((o) => o.value === v)) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v + ' (personnalisé)';
    sel.appendChild(o);
  }
  sel.value = v;
}

/** Rewrite line 1 when a dropdown changes. */
function rewriteRequestLine(method, version) {
  const lines = String($('iraw').value).split('\n');
  const parts = (lines[0] || '').trim().split(/\s+/);
  const m = method || parts[0] || 'GET';
  const target = parts[1] || '/';
  const v = version === 'auto' ? 'HTTP/1.1' : (version || parts[2] || 'HTTP/1.1');
  lines[0] = m + ' ' + target + ' ' + v;
  $('iraw').value = lines.join('\n');
  $('iraw').classList.add('edited');
}

$('imethod').onchange = () => rewriteRequestLine($('imethod').value, null);
$('iversion').onchange = () => rewriteRequestLine(null, $('iversion').value);
$('iraw').oninput = () => { $('iraw').classList.add('edited'); syncSelectsFromRaw(); };
$('iraw').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); forwardCurrent(); }
});

async function forwardCurrent() {
  if (!iSel) return;
  const it = queue.find((x) => x.id === iSel);
  const decision = {
    action: 'forward',
    raw: $('iraw').value,
    exact: $('iexact').checked,
    stopIntercepting: $('istop').checked,
  };
  if (it && it.kind === 'request') decision.version = $('iversion').value;
  await call('intercept.resolve', { id: iSel, decision });
  toast('Transmis' + (decision.raw !== (it && it.raw) ? ' (modifié)' : ''));
}

$('i-fwd').onclick = forwardCurrent;
$('i-drop').onclick = async () => {
  if (!iSel) return;
  await call('intercept.resolve', { id: iSel, decision: { action: 'drop' } });
  toast('Abandonné.');
};
$('i-fwdall').onclick = async () => {
  const r = await call('intercept.forwardAll');
  toast(r.n + ' message(s) transmis.');
};
$('i-dropall').onclick = async () => {
  const r = await call('intercept.dropAll');
  toast(r.n + ' message(s) abandonné(s).');
};
$('i-torep').onclick = () => {
  const it = queue.find((x) => x.id === iSel);
  if (!it) return;
  loadRepeater($('iraw').value, it.meta);
  toast('Copié dans le Repeater (le message reste gelé).');
};

$('imode').onchange = async () => {
  await call('intercept.mode', $('imode').value);
  paintInterceptPill();
};
$('ipill').onclick = async () => {
  const order = ['off', 'request', 'both', 'response'];
  const next = order[(order.indexOf($('imode').value) + 1) % order.length];
  $('imode').value = next;
  await call('intercept.mode', next);
  paintInterceptPill();
  if (next !== 'off') showPanel('intercept');
};

function paintInterceptPill() {
  const mode = $('imode').value;
  const label = { off: 'off', request: 'requêtes', response: 'réponses', both: 'req + rép' }[mode];
  $('itxt').textContent = 'Interception : ' + label;
  $('ipill').firstChild.textContent = mode === 'off' ? '⏸ ' : '⏺ ';
}

// live "waited" counters
setInterval(() => {
  for (const el of document.querySelectorAll('.qitem .w[data-since]')) {
    el.textContent = Math.round((Date.now() - Number(el.dataset.since)) / 1000) + ' s';
  }
}, 500);

// -------------------------------------------------------------------- cache ---

let cacheEntries = [];
let cSel = null;

async function refreshCache() {
  const r = await call('cache.list');
  cacheEntries = r.entries;
  paintCacheTiles(r.summary);
  paintCacheTable();
  const cfg = STATE.config.cache;
  $('cenabled').checked = !!r.summary.enabled;
  $('crespect').checked = !!cfg.respectHeaders;
  $('cforce').checked = !!cfg.forceStore;
}

function paintCacheTiles(s) {
  $('ctiles').innerHTML = [
    ['o', s.entries, 'entrées'],
    ['', bytes(s.bytes), 'sur disque'],
    ['g', s.hits, 'hits'],
    ['', s.misses, 'miss'],
    ['g', (s.hitRate * 100).toFixed(0) + ' %', 'taux de hit'],
    ['b', s.revalidations, 'revalidations (304)'],
    ['g', ms(s.msSaved), 'temps gagné'],
    ['b', bytes(s.bytesSaved), 'trafic évité'],
    ['', s.evictions, 'évictions'],
  ].map(([cls, n, l]) => `<div class="tile ${cls}"><div class="n">${esc(n)}</div><div class="l">${esc(l)}</div></div>`).join('') +
    `<div class="tile" style="flex:1;min-width:230px"><div class="l">dossier du cache</div>
     <div class="n" style="font-size:11px;word-break:break-all">${esc(s.dir)}</div></div>`;
}

function paintCacheTable() {
  const tb = $('ctable').querySelector('tbody');
  if (!cacheEntries.length) {
    tb.innerHTML = '<tr><td colspan="13" class="empty">Cache vide. Charge une page puis recharge-la.</td></tr>';
    return;
  }
  tb.innerHTML = cacheEntries.map((e) => {
    const st = e.state === 'frais' ? 'hit' : e.state === 'perime' ? 'reval' : 'miss';
    return `<tr data-key="${e.key}" class="${cSel === e.key ? 'sel' : ''}">
      <td class="mono" title="${esc(e.url)}">${esc(e.url)}</td>
      <td class="mono ${statusClass(e.status)}">${e.status}</td>
      <td>${esc(String(e.contentType || '').split(';')[0])}</td>
      <td class="num">${bytes(e.size)}</td>
      <td class="num">${secs(e.ageSec)}</td>
      <td class="num">${secs(e.ttlSec)}</td>
      <td><span class="chip ${st}">${esc(e.state)}</span></td>
      <td class="num">${e.hits}</td>
      <td class="num">${e.revalidations}</td>
      <td class="num">${ms(e.fetchMs)}</td>
      <td class="num">${ms(e.msSaved)}</td>
      <td title="${esc(e.lifetimeSource)}">${esc(e.lifetimeSource)}</td>
      <td class="act">
        <button class="rowbtn" data-act="rep" title="Envoyer au Repeater (requête conditionnelle → 304)">↪</button>
      </td>
    </tr>`;
  }).join('');
  for (const tr of tb.querySelectorAll('tr[data-key]')) {
    tr.onclick = () => selectCacheEntry(tr.dataset.key);
    tr.querySelector('[data-act=rep]').onclick = (e) => {
      e.stopPropagation();
      cacheToRepeater(tr.dataset.key);
    };
  }
}

let cDetail = null;

async function selectCacheEntry(key) {
  cSel = key;
  paintCacheTable();
  $('c-del').disabled = $('c-reveal').disabled = $('c-repeater').disabled = false;
  const d = await call('cache.detail', key);
  if (!d) return;
  const m = d.meta;
  $('cmeta').innerHTML =
    '<h4>Identité</h4>' + dl([
      ['URL', m.url], ['Méthode', m.method], ['Clé', m.key],
      ['Version amont', m.httpVersion || '—'],
      ['Vary', (m.varyHeaders || []).join(', ') || '(aucun)'],
      ['Fichier', m.file + '.json'],
      ['Corps stocké', (m.bodyEncoding === 'base64' ? 'base64 (binaire)' : 'texte lisible') +
        (m.storedDecodedFrom ? ' — décompressé depuis ' + m.storedDecodedFrom : '')],
    ]) +
    '<h4>Fraîcheur</h4>' + dl([
      ['Durée de vie', secs(m.lifetimeSec) + ' — ' + m.lifetimeSource],
      ['Âge actuel', secs(m.ageSec)],
      ['TTL restant', secs(m.ttlSec)],
      ['ETag', m.etag || '—'],
      ['Last-Modified', m.lastModified || '—'],
      ['must-revalidate', m.mustRevalidate ? 'oui' : 'non'],
      ['immutable', m.immutable ? 'oui' : 'non'],
      ['Dernier état', m.lastStatus],
    ]) +
    '<h4>Mesures</h4>' + dl([
      ['Taille stockée', bytes(m.size) +
        (m.transferSize != null && m.transferSize !== m.size
          ? ' (reçue compressée : ' + bytes(m.transferSize) + ')' : '')],
      ['Durée du fetch initial', ms(m.fetchMs)],
      ['TTFB initial', ms(m.ttfbMs)],
      ['Hits', String(m.hits)],
      ['Revalidations', String(m.revalidations)],
      ['Temps total gagné', ms(m.msSaved)],
      ['Trafic évité', bytes(m.bytesSaved)],
      ['Stocké le', new Date(m.storedAt).toLocaleString('fr-FR')],
      ['Dernier accès', new Date(m.lastAccess).toLocaleString('fr-FR')],
    ]);
  $('cbody').textContent = d.rawResponse + (d.decoded ? '\n\n(corps décompressé pour l\'affichage)' : '');
  cDetail = d;
  if (!$('crenderwrap').hidden) renderInto('crenderwrap', d.preview);
}

subtabs('cres', (t) => {
  $('cbody').hidden = t !== 'raw';
  setRenderVisible('crenderwrap', t === 'render', cDetail && cDetail.preview);
});

$('c-open').onclick = async () => { await call('cache.open'); };
$('c-reveal').onclick = async () => { if (cSel) await call('cache.openEntry', cSel); };
$('c-repeater').onclick = () => { if (cSel) cacheToRepeater(cSel); };
$('c-del').onclick = async () => {
  if (!cSel) return;
  await call('cache.remove', cSel);
  cSel = null;
  $('c-repeater').disabled = true;
  $('cmeta').textContent = 'Entrée supprimée.';
  $('cbody').textContent = '';
  cDetail = null;
  if (!$('crenderwrap').hidden) renderInto('crenderwrap', null);
  refreshCache();
};
$('c-clear').onclick = async () => {
  const r = await call('cache.clear');
  toast(r.n + ' entrée(s) supprimée(s) du dossier.');
  cSel = null;
  refreshCache();
};
$('c-inval').onclick = async () => {
  const r = await call('cache.invalidate');
  toast(r.n + ' entrée(s) marquée(s) périmée(s) — la prochaine requête revalidera.');
  refreshCache();
};
$('cenabled').onchange = () => patchConfig({ cache: { enabled: $('cenabled').checked } });
$('crespect').onchange = () => patchConfig({ cache: { respectHeaders: $('crespect').checked } });
$('cforce').onchange = () => patchConfig({ cache: { forceStore: $('cforce').checked } });

// ----------------------------------------------------------------- repeater ---

/** Every send of this session, so you can compare attempts (like Burp tabs). */
const sends = [];
let sendSel = null;

const VERSION_HINTS = {
  auto: 'auto : une seule poignée de main TLS, ALPN choisit h2 ou http/1.1. ' +
    'La ligne de requête ne porte alors aucune version.',
  'HTTP/1.1': 'HTTP/1.1 : pile http(s) de Node, Content-Length recalculé.',
  'HTTP/2': 'HTTP/2 : client node:http2. La requête part en trame HEADERS ' +
    '(visible dans l\'onglet « Envoyé »), pas en texte.',
  'HTTP/1.0': 'HTTP/1.0 : envoyé en octets bruts sur la socket, réponse analysée à la main.',
  'HTTP/0.9': 'HTTP/0.9 : octets bruts, réponse sans en-têtes attendue.',
  'HTTP/3': 'HTTP/3 : non supporté par le moteur Node (QUIC) — l\'envoi renverra une erreur explicite.',
};

function paintTarget() {
  $('rtarget').textContent = '→ ' + $('rscheme').value + '://' + ($('rhost').value || '?') +
    ':' + $('rport').value;
  const v = $('rversion').value;
  const exact = $('rexact').checked;
  $('rhint').innerHTML = esc(VERSION_HINTS[v] || ('Version « ' + v + ' » : envoyée en octets bruts.')) +
    (exact ? ' <b>Octets exacts</b> : le message part tel quel, même mal formé.' : '');
}

/** Rewrite line 1 of the repeater editor from the method / version pickers. */
function rewriteRepeaterLine() {
  const lines = String($('rraw').value).split('\n');
  const parts = (lines[0] || '').trim().split(/\s+/);
  const method = $('rmethod').value || parts[0] || 'GET';
  const target = parts[1] || '/';
  const version = $('rversion').value;
  lines[0] = version === 'auto'
    ? method + ' ' + target                       // no version = negotiated
    : method + ' ' + target + ' ' + version;
  $('rraw').value = lines.join('\n');
  markStale();
  paintTarget();
}

/** Keep the pickers and the target fields in step with the typed text. */
function syncRepeaterFromRaw() {
  const lines = String($('rraw').value).split('\n');
  const parts = (lines[0] || '').trim().split(/\s+/);
  if (parts[0]) setSelect($('rmethod'), parts[0]);
  setSelect($('rversion'), parts[2] || 'auto');
  // a hand-edited Host retargets the connection, like in the intercept panel
  for (const line of lines.slice(1)) {
    if (!line.trim()) break;
    const m = /^host\s*:\s*(.+)$/i.exec(line.trim());
    if (!m) continue;
    const value = m[1].trim();
    const i = value.lastIndexOf(':');
    const host = i > 0 && /^\d+$/.test(value.slice(i + 1)) ? value.slice(0, i) : value;
    const port = i > 0 && /^\d+$/.test(value.slice(i + 1))
      ? Number(value.slice(i + 1))
      : ($('rscheme').value === 'https' ? 443 : 80);
    if (host && host !== $('rhost').value) $('rhost').value = host;
    if (port !== Number($('rport').value)) $('rport').value = port;
    break;
  }
  paintTarget();
}

/** Changing the target fields updates the Host header in the editor. */
function syncRawFromTarget() {
  const def = ($('rscheme').value === 'https' && Number($('rport').value) === 443) ||
    ($('rscheme').value === 'http' && Number($('rport').value) === 80);
  const value = def ? $('rhost').value : $('rhost').value + ':' + $('rport').value;
  const lines = String($('rraw').value).split('\n');
  let done = false;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) break;
    if (/^host\s*:/i.test(lines[i])) { lines[i] = 'Host: ' + value; done = true; break; }
  }
  if (done) $('rraw').value = lines.join('\n');
  paintTarget();
}

/** The response on screen belongs to the previous send: say so. */
function markStale() {
  if (!window.__lastRepeater) return;
  $('rstat').classList.add('stale');
  $('rstat').title = 'Cette réponse vient de l\'envoi précédent.';
}

function paintSends() {
  const strip = $('rhist');
  if (!sends.length) {
    strip.innerHTML = '<span class="hintline">Les envois de cette session apparaîtront ici — ' +
      'clique pour recharger la requête et sa réponse. Depuis l\'<b>Historique</b>, le <b>Cache</b> ou ' +
      'l\'<b>Interception</b>, le bouton ↪ envoie une requête ici.</span>';
    return;
  }
  strip.innerHTML = sends.map((s, i) => {
    const cls = s.ok ? statusClass(s.status) : 's5';
    return `<span class="sendchip ${sendSel === i ? 'on' : ''}" data-i="${i}">
      <span class="n">#${i + 1}</span> ${esc(s.method)}
      <b class="${cls}">${s.ok ? s.status : 'err'}</b>
      <span class="n">${esc(s.versionLabel)} · ${ms(s.totalMs)}</span></span>`;
  }).reverse().join('');
  for (const el of strip.querySelectorAll('.sendchip')) {
    el.onclick = () => restoreSend(Number(el.dataset.i));
  }
}

function restoreSend(i) {
  const s = sends[i];
  if (!s) return;
  sendSel = i;
  $('rraw').value = s.raw;
  $('rscheme').value = s.target.scheme;
  $('rhost').value = s.target.host;
  $('rport').value = s.target.port;
  setSelect($('rversion'), s.version);
  $('rexact').checked = !!s.exact;
  showResponse(s.result);
  paintTarget();
  paintSends();
}

function loadRepeater(raw, target) {
  $('rraw').value = raw;
  if (target) {
    $('rscheme').value = target.scheme || 'https';
    $('rhost').value = target.host || '';
    $('rport').value = target.port || (target.scheme === 'http' ? 80 : 443);
  }
  syncRepeaterFromRaw();
  paintTarget();
  showPanel('repeater');
}

/**
 * A cache entry goes to the repeater as a conditional request: the stored
 * validators let the server answer 304 Not Modified when nothing changed.
 */
async function cacheToRepeater(key) {
  const r = await call('repeater.fromCache', key);
  if (!r) return toast('Entrée de cache introuvable.');
  loadRepeater(r.raw, r.target);
  setSelect($('rversion'), r.version || 'auto');
  toast(r.fallback
    ? 'Chargé avec If-Modified-Since seulement (ni ETag ni Last-Modified stockés) : le serveur peut répondre 200.'
    : 'Requête conditionnelle chargée (' + r.validators.join(' + ') + ') : Envoyer → 304 attendu.');
}

async function toRepeater(flowId) {
  const r = await call('repeater.fromFlow', flowId);
  if (!r) return toast('Flux introuvable.');
  loadRepeater(r.raw, r.target);
  setSelect($('rversion'), r.version || 'auto');
  toast('Requête du flux #' + flowId + ' chargée dans le Repeater.');
}

function showResponse(r) {
  window.__lastRepeater = r;
  if (!r) return;
  if (!r.ok) {
    $('rres').textContent = 'ERREUR : ' + r.error + (r.code ? '\ncode: ' + r.code : '') +
      '\nchemin d\'envoi : ' + r.mode;
    $('rsent').textContent = r.sent || '';
    $('rstat').textContent = 'échec';
    $('rstat').className = 'mini s5';
    if (!$('rrenderwrap').hidden) renderInto('rrenderwrap', null);
    return;
  }
  $('rres').textContent = r.raw;
  $('rsent').textContent = r.sent || '';
  $('rstat').className = 'mini';
  $('rstat').title = '';
  const PATH = { h1: 'pile HTTP/1.1', h2: 'client HTTP/2', raw: 'octets bruts', auto: 'ALPN' };
  $('rstat').innerHTML = [
    '<b class="' + statusClass(r.status) + '">' + r.status + '</b>',
    esc(r.version),
    '<span class="chip ' + (r.mode === 'h2' ? 'v2' : 'miss') + '">' +
      esc(PATH[r.mode] || r.mode) + '</span>',
    bytes(r.sizes.body), ms(r.timings.totalMs),
    'ttfb ' + ms(r.timings.ttfbMs),
    'envoyé ' + bytes(r.sentBytes),
    r.tls && r.tls.alpn ? 'alpn ' + esc(r.tls.alpn) : '',
    r.decodedFrom ? 'décompressé ' + esc(r.decodedFrom) : '',
  ].filter(Boolean).join(' · ');
  if (!$('rrenderwrap').hidden) renderInto('rrenderwrap', r.preview);
}

async function sendRepeater() {
  $('r-send').disabled = true;
  $('rstat').textContent = 'envoi…';
  const payload = {
    raw: $('rraw').value,
    target: { scheme: $('rscheme').value, host: $('rhost').value, port: Number($('rport').value) },
    version: $('rversion').value,
    exact: $('rexact').checked,
  };
  try {
    const r = await call('repeater.send', payload);
    showResponse(r);
    sends.push({
      raw: payload.raw,
      target: payload.target,
      version: payload.version,
      exact: payload.exact,
      method: R_METHOD(payload.raw),
      ok: !!r.ok,
      status: r.status,
      versionLabel: r.ok ? String(r.version || '').replace('HTTP/', 'h') : (r.code || 'err'),
      totalMs: r.ok ? r.timings.totalMs : 0,
      result: r,
    });
    sendSel = sends.length - 1;
    paintSends();
  } finally {
    $('r-send').disabled = false;
  }
}

function R_METHOD(raw) {
  return (String(raw).trim().split(/\s+/)[0] || 'GET').slice(0, 12);
}

$('r-send').onclick = sendRepeater;
$('r-clearhist').onclick = () => { sends.length = 0; sendSel = null; paintSends(); };
$('rmethod').onchange = rewriteRepeaterLine;
$('rversion').onchange = rewriteRepeaterLine;
$('rexact').onchange = () => { paintTarget(); markStale(); };
$('rraw').addEventListener('input', () => { syncRepeaterFromRaw(); markStale(); });
for (const id of ['rhost', 'rport']) {
  $(id).addEventListener('input', () => { syncRawFromTarget(); markStale(); });
}
$('rraw').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); sendRepeater(); }
});
subtabs('rres', (t) => {
  $('rres').hidden = t !== 'raw';
  $('rsent').hidden = t !== 'sent';
  setRenderVisible('rrenderwrap', t === 'render', (window.__lastRepeater || {}).preview);
});
$('rscheme').onchange = () => {
  $('rport').value = $('rscheme').value === 'https' ? 443 : 80;
  syncRawFromTarget();
  markStale();
};

// ----------------------------------------------------------------- réglages ---

async function patchConfig(patch) {
  const r = await call('config.patch', patch);
  STATE.config = r.config;
  if (r.restartNeeded) {
    const out = await call('proxy.restart');
    toast('Proxy redémarré sur ' + out.host + ':' + out.port);
    $('pxtxt').textContent = 'proxy ' + out.host + ':' + out.port;
  }
  return r.config;
}

function field(label, control, hint) {
  return `<div class="field"><span class="lbl">${esc(label)}</span>${control}</div>` +
    (hint ? `<div class="hint">${hint}</div>` : '');
}
function num(id, value, step) {
  return `<input type="number" id="${id}" value="${esc(value)}" step="${step || 1}" style="width:140px">`;
}
function txt(id, value, ph) {
  return `<input type="text" id="${id}" value="${esc(value)}" placeholder="${esc(ph || '')}" class="wide" style="max-width:420px">`;
}
function chk(id, on, label) {
  return `<label><input type="checkbox" id="${id}" ${on ? 'checked' : ''}> ${esc(label)}</label>`;
}

function paintSettings() {
  const c = STATE.config;
  const ca = STATE.ca;
  $('settings').innerHTML = `
    <section>
      <h3>Proxy</h3>
      ${field('Écoute', `${txt('s-phost', c.proxy.host)} ${num('s-pport', c.proxy.port)}
        <button class="btn" id="s-prestart">Appliquer et redémarrer</button>`,
    'Le navigateur intégré est automatiquement reconfiguré. Tu peux aussi pointer un autre outil ' +
    'vers ce proxy : <code>curl -x http://' + esc(c.proxy.host) + ':' + esc(c.proxy.port) + ' ...</code>')}
      ${field('Hôtes jamais déchiffrés', txt('s-tunnel', (c.proxy.tunnelOnly || []).join(', '), 'ex. banque.fr, *.pinned.com'),
    'Tunnel CONNECT aveugle : utile pour les applications qui épinglent leur certificat.')}
      ${field('Vérifier les certificats serveur', chk('s-verify', c.proxy.verifyUpstream, 'rejeter les chaînes invalides'),
    'Désactivé par défaut pour pouvoir atteindre des cibles de test; le vrai certificat reste visible dans l\'onglet Infos.')}
      ${field('Délai amont (ms)', num('s-timeout', c.proxy.upstreamTimeoutMs, 500))}
      ${field('Corps max en mémoire (o)', num('s-maxbody', c.proxy.maxBodyBytes, 1048576),
    'Au-delà, la réponse est relayée en flux : pas d\'interception ni de mise en cache pour ce flux.')}
      ${field('Seuil de relais en flux (o)', num('s-stream', c.proxy.streamThresholdBytes, 262144))}
    </section>

    <section>
      <h3>Version HTTP vers le serveur</h3>
      ${field('Par défaut', `<select id="s-ver">
        <option value="auto" ${c.upstream.defaultVersion === 'auto' ? 'selected' : ''}>auto — ALPN décide (h2 si possible)</option>
        <option value="h1" ${c.upstream.defaultVersion === 'h1' ? 'selected' : ''}>HTTP/1.1 forcé</option>
        <option value="h2" ${c.upstream.defaultVersion === 'h2' ? 'selected' : ''}>HTTP/2 forcé</option>
      </select>`,
    'Le navigateur parle toujours HTTP/1.1 au proxy (c\'est ce qui rend le message lisible et modifiable). ' +
    'Cette option fixe ce que le proxy parle au serveur. Par message, la liste déroulante de l\'éditeur ' +
    'd\'interception a le dernier mot : HTTP/1.1, HTTP/2, ou HTTP/1.0 et HTTP/0.9 envoyés en octets bruts. ' +
    'HTTP/3 (QUIC) n\'est pas supporté par le moteur Node.')}
    </section>

    <section>
      <h3>Interception</h3>
      ${field('Hôtes concernés', txt('s-scope', (c.intercept.scopeHosts || []).join(', '), 'vide = tous · sous-chaîne ou /regex/'),
    'Exemples : <code>example.com</code>, <code>/\\.api\\./i</code>')}
      ${field('Méthodes concernées', txt('s-imethods', (c.intercept.methods || []).join(', '), 'vide = toutes · ex. POST, PUT, DELETE'))}
      ${field('Ignorer les ressources statiques', chk('s-static', c.intercept.skipStatic, 'images, polices, css, js'),
    'Évite de geler 40 fichiers pour une seule page.')}
      ${field('Extensions ignorées', txt('s-staticext', (c.intercept.skipStaticExt || []).join(', ')))}
    </section>

    <section>
      <h3>Cache</h3>
      ${field('Dossier', `<code>${esc(STATE.cache.dir)}</code>
        <button class="btn" id="s-copen">Ouvrir</button>`,
    'Un seul fichier <code>.json</code> par entrée : métadonnées, en-têtes et corps. ' +
    'Les corps compressés sont stockés décompressés (donc lisibles), les corps binaires en base64.')}
      ${field('Activé', chk('s-cen', c.cache.enabled, 'mettre en cache les réponses'))}
      ${field('Respecter Cache-Control', chk('s-crespect', c.cache.respectHeaders, 'no-store, max-age, Expires, Vary…'))}
      ${field('Forcer le stockage', chk('s-cforce', c.cache.forceStore, 'ignorer no-store / private (mode labo)'))}
      ${field('Taille max par entrée (o)', num('s-cmaxentry', c.cache.maxEntryBytes, 262144))}
      ${field('Taille max totale (o)', num('s-cmaxtotal', c.cache.maxTotalBytes, 1048576),
    'Au-delà, les entrées les moins récemment utilisées sont supprimées.')}
      ${field('Heuristique Last-Modified', `${num('s-cheur', c.cache.heuristicFraction, 0.05)}
        <span style="color:var(--mut)">× l'âge du document, plafonné à</span> ${num('s-cheurmax', c.cache.heuristicMaxSeconds, 3600)} s`,
    'Utilisée quand la réponse n\'annonce ni max-age ni Expires (comportement classique des caches HTTP).')}
    </section>

    <section>
      <h3>Autorité de certification locale</h3>
      ${field('Nom', `<code>${esc(ca.commonName)}</code>`)}
      ${field('Empreinte SHA-256', `<code style="word-break:break-all">${esc(ca.fingerprint)}</code>`)}
      ${field('Valide jusqu\'au', `<code>${esc(new Date(ca.validTo).toLocaleString('fr-FR'))}</code>`)}
      ${field('Fichier', `<code>${esc(ca.path)}</code>
        <button class="btn" id="s-careveal">Révéler</button>
        <button class="btn" id="s-caexport">Exporter…</button>`,
    'Ce certificat n\'est installé nulle part dans Windows : seul le navigateur intégré lui fait confiance. ' +
    'Exporte-le seulement si tu veux faire passer un autre outil par ce proxy.')}
    </section>

    <section>
      <h3>Navigation</h3>
      ${field('Page d\'accueil', txt('s-home', c.ui.homepage))}
      ${field('Dossier de données', `<code>${esc(STATE.dataDir)}</code>`,
    'Contient <code>config.json</code>, l\'autorité <code>ca/</code> et le cache.')}
      <div class="field"><span class="lbl"></span>
        <button class="btn acc" id="s-save">Enregistrer les réglages</button>
        <span class="mini" id="s-msg" style="color:var(--mut)"></span>
      </div>
    </section>`;

  $('s-prestart').onclick = async () => {
    await patchConfig({ proxy: { host: $('s-phost').value.trim(), port: Number($('s-pport').value) } });
    const out = await call('proxy.restart');
    $('pxtxt').textContent = 'proxy ' + out.host + ':' + out.port;
    toast('Proxy à l\'écoute sur ' + out.host + ':' + out.port);
  };
  $('s-copen').onclick = () => call('cache.open');
  $('s-careveal').onclick = () => call('ca.reveal');
  $('s-caexport').onclick = async () => {
    const r = await call('ca.export');
    if (!r.canceled) toast('Autorité exportée → ' + r.file);
  };
  $('s-save').onclick = async () => {
    const list = (v) => String(v).split(',').map((s) => s.trim()).filter(Boolean);
    await patchConfig({
      proxy: {
        host: $('s-phost').value.trim(),
        port: Number($('s-pport').value),
        tunnelOnly: list($('s-tunnel').value),
        verifyUpstream: $('s-verify').checked,
        upstreamTimeoutMs: Number($('s-timeout').value),
        maxBodyBytes: Number($('s-maxbody').value),
        streamThresholdBytes: Number($('s-stream').value),
      },
      upstream: { defaultVersion: $('s-ver').value },
      intercept: {
        scopeHosts: list($('s-scope').value),
        methods: list($('s-imethods').value).map((m) => m.toUpperCase()),
        skipStatic: $('s-static').checked,
        skipStaticExt: list($('s-staticext').value),
      },
      cache: {
        enabled: $('s-cen').checked,
        respectHeaders: $('s-crespect').checked,
        forceStore: $('s-cforce').checked,
        maxEntryBytes: Number($('s-cmaxentry').value),
        maxTotalBytes: Number($('s-cmaxtotal').value),
        heuristicFraction: Number($('s-cheur').value),
        heuristicMaxSeconds: Number($('s-cheurmax').value),
      },
      ui: { homepage: $('s-home').value.trim() },
    });
    STATE.homepage = STATE.config.ui.homepage;
    $('s-msg').textContent = 'enregistré dans data/config.json';
    toast('Réglages enregistrés.');
  };
}

// --------------------------------------------------------------- raccourcis ---

window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key === 't') { e.preventDefault(); newTab(); }
  else if (mod && e.key === 'w') { e.preventDefault(); if (activeTab) closeTab(activeTab.id); }
  else if (mod && e.key === 'l') { e.preventDefault(); $('url').focus(); }
  else if (e.key === 'F5' || (mod && e.key === 'r')) { e.preventDefault(); wvCall(activeTab, 'reload'); }
  else if (e.key === 'F12' || (mod && e.shiftKey && e.key.toLowerCase() === 'i')) { e.preventDefault(); togglePanel(); }
  else if (e.key === 'F11') { e.preventDefault(); toggleMaxPanel(); }
  else if (e.altKey && e.key === 'ArrowLeft') { wvCall(activeTab, 'goBack'); }
  else if (e.altKey && e.key === 'ArrowRight') { wvCall(activeTab, 'goForward'); }
});

// ----------------------------------------------------------------- démarrage ---

async function boot() {
  STATE = await call('state');

  $('pxtxt').textContent = 'proxy ' + STATE.proxy.host + ':' + STATE.proxy.port;
  $('pxpill').classList.toggle('live', STATE.proxy.listening);
  $('pxpill').title = 'Proxy d\'interception sur ' + STATE.proxy.host + ':' + STATE.proxy.port +
    ' — CA locale : ' + STATE.ca.commonName;

  // method / version dropdowns
  for (const sel of [$('imethod'), $('rmethod')]) {
    for (const m of STATE.methods) {
      const o = document.createElement('option');
      o.value = o.textContent = m;
      sel.appendChild(o);
    }
  }
  for (const sel of [$('iversion'), $('rversion')]) {
    const auto = document.createElement('option');
    auto.value = 'auto';
    auto.textContent = 'auto (ALPN)';
    sel.appendChild(auto);
    for (const v of STATE.versions) {
      const o = document.createElement('option');
      o.value = o.textContent = v;
      sel.appendChild(o);
    }
  }
  $('imode').value = STATE.intercept.mode || 'off';
  paintInterceptPill();
  setPanelHeight(defaultPanelHeight());
  syncRepeaterFromRaw();
  paintSends();

  queue = await call('intercept.list');
  paintQueue();
  for (const row of await call('history.list', {})) flows.set(row.id, row);
  paintHistory();
  $('panelstat').textContent = STATE.cache.entries + ' entrées en cache · ' +
    STATE.proxy.host + ':' + STATE.proxy.port;

  // live events
  window.mb.on('mb:flow', (row) => {
    if (!row) return;
    flows.set(row.id, row);
    queueHistoryRepaint();
    if (selectedFlow === row.id) selectFlow(row.id);
  });
  window.mb.on('mb:intercept', (list) => { queue = list; paintQueue(); });
  window.mb.on('mb:intercept-pending', () => {
    if (panelView !== 'intercept') showPanel('intercept');
  });
  window.mb.on('mb:intercept-mode', (mode) => {
    $('imode').value = mode;
    paintInterceptPill();
  });
  window.mb.on('mb:cache', (s) => {
    $('panelstat').textContent = s.entries + ' entrées en cache · ' + (s.hitRate * 100).toFixed(0) + ' % de hits';
    if (panelView === 'cache') refreshCache();
  });
  window.mb.on('mb:log', (l) => { if (l.level === 'error') toast(l.msg); });
  window.mb.on('mb:open-tab', (url) => newTab(url, false));

  newTab(STATE.homepage);
}

boot().catch((e) => {
  document.body.insertAdjacentHTML('afterbegin',
    '<div class="note">Erreur de démarrage : ' + esc(e.message) + '</div>');
});
