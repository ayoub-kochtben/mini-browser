/**
 * UI smoke test — runs INSIDE the renderer (injected by main.js when the app
 * is started with --mb-smoke, i.e. `npm run smoke`).
 *
 * It drives the panels the way a user would: opens each tab, selects rows,
 * sends a repeater request, then freezes a real request, edits it and forwards
 * it. Returns a list of "step: ok/ERREUR" lines that main.js writes to
 * data/debug.log and prints as the process exit status.
 *
 * Written as an expression (no exports): the whole file is the script passed to
 * webContents.executeJavaScript.
 */
(async () => {
  const out = [];
  const errors = [];
  window.addEventListener('error', (e) => errors.push('window.onerror: ' + e.message));
  window.addEventListener('unhandledrejection', (e) => errors.push('rejet: ' + (e.reason && e.reason.message)));
  // A blocked preview frame shows up here first: the CSP used to refuse the
  // data: URL the "Rendu" tab navigated to, leaving an error page behind.
  const cspHits = [];
  document.addEventListener('securitypolicyviolation',
    (e) => cspHits.push(e.violatedDirective + ' <- ' + String(e.blockedURI).slice(0, 24)));

  const step = async (name, fn) => {
    try {
      const extra = await fn();
      out.push('ok   ' + name + (extra ? ' — ' + extra : ''));
      return true;
    } catch (e) {
      out.push('FAIL ' + name + ' — ' + (e && e.message));
      return false;
    }
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (label, test, timeoutMs) => {
    const limit = Date.now() + (timeoutMs || 15000);
    while (Date.now() < limit) {
      if (test()) return true;
      await wait(150);
    }
    throw new Error('délai dépassé en attendant : ' + label);
  };
  const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

  /**
   * A closed preview must be gone from the layout, not merely flagged hidden:
   * `[hidden]` is only a `display: none` from the UA sheet, so a `.renderwrap`
   * styled `display: flex` used to stay on screen whatever the tab said.
   */
  const checkRenderClosed = (wrapId) => {
    const wrap = $(wrapId);
    assert(wrap.hidden, wrapId + ' : attribut hidden absent');
    assert(getComputedStyle(wrap).display === 'none',
      wrapId + ' : encore affiché (display ' + getComputedStyle(wrap).display + ')');
    assert(wrap.getBoundingClientRect().height === 0, wrapId + ' : occupe encore de la place');
    assert(!wrap.querySelector('iframe.render').srcdoc, wrapId + ' : aperçu toujours chargé');
  };

  /**
   * Check a "Rendu" pane. The frame is sandboxed, so its document is opaque to
   * us: reading its location must THROW. When the frame is blocked instead,
   * Chromium swaps in an error page whose location we can read — that is the
   * failure this looks for.
   */
  const checkRender = async (wrapId, expect) => {
    const wrap = $(wrapId);
    const frame = wrap.querySelector('iframe.render');
    cspHits.length = 0;
    assert(getComputedStyle(wrap).display !== 'none', wrapId + ' reste caché');
    await wait(400);
    assert(frame.srcdoc && frame.srcdoc.length > 0, 'aucun document passé à ' + wrapId);
    if (expect) assert(expect.test(frame.srcdoc), 'contenu inattendu dans ' + wrapId);
    let loc = 'opaque';
    try { loc = frame.contentWindow.location.href; } catch (e) { loc = 'opaque'; }
    assert(!/chrome-error/.test(loc), 'cadre bloqué (' + loc + ')');
    assert(cspHits.length === 0, 'violation CSP : ' + cspHits.join(' | '));
    return wrap.querySelector('.renderbar').textContent;
  };

  await step('interception desactivee au demarrage', async () => {
    assert(STATE.intercept.mode === 'off', 'mode au demarrage: ' + STATE.intercept.mode);
    assert(queue.length === 0, 'file non vide au demarrage');
    return 'aucun gel tant que le mode reste off';
  });

  await step('état initial chargé', () => {
    assert(STATE && STATE.proxy, 'STATE absent');
    assert(STATE.methods.length === 9, 'liste des méthodes: ' + STATE.methods.join(','));
    assert(STATE.methods.includes('CONNECT') && STATE.methods.includes('TRACE'),
      'methodes standard manquantes');
    assert(STATE.proxy.listening, 'proxy pas à l\'écoute');
    return STATE.methods.length + ' méthodes, proxy ' + STATE.proxy.host + ':' + STATE.proxy.port;
  });

  await step('un onglet existe et a chargé une page', async () => {
    // did-finish-load fires before boot() has finished its async wiring, so the
    // first tab may not exist yet when this script starts.
    await until('création du premier onglet', () => tabs.length >= 1, 20000);
    await until('fin de chargement', () => !tabs[0].loading, 30000);
    return tabs[0].url;
  });

  await step('aucun apercu affiché tant qu\'on ne le demande pas', () => {
    for (const id of ['hrenderwrap', 'crenderwrap', 'rrenderwrap']) checkRenderClosed(id);
    return 'les trois cadres « Rendu » sont fermés au démarrage';
  });

  await step('historique rempli par la navigation', async () => {
    await until('flux dans l\'historique', () => flows.size > 0, 20000);
    paintHistory();
    const rows = document.querySelectorAll('#htable tbody tr[data-id]');
    assert(rows.length > 0, 'tableau vide');
    return flows.size + ' flux, ' + rows.length + ' lignes';
  });

  await step('détail d\'un flux (requête + réponse brutes)', async () => {
    const done = [...flows.values()].find((f) => f.status === 200);
    assert(done, 'aucun flux terminé');
    await selectFlow(done.id);
    assert(/HTTP\//.test($('hreq').textContent), 'requête brute absente');
    assert(/^HTTP\//.test($('hres').textContent), 'réponse brute absente');
    assert($('hresinfo').innerHTML.includes('Chronologie'), 'panneau chrono absent');
    return 'flux #' + done.id;
  });

  await step('historique : onglet « Rendu » de la réponse', async () => {
    // pick a flow whose body really is a page, so the preview has HTML to show
    let html = null;
    for (const f of [...flows.values()].filter((x) => x.status === 200)) {
      await selectFlow(f.id);
      if (hDetail && hDetail.responsePreview && hDetail.responsePreview.kind === 'html') {
        html = f.id;
        break;
      }
    }
    assert(html, 'aucun flux HTML dans l\'historique');
    document.querySelector('.subtabs[data-group=hres] button[data-t=render]').click();
    const bar = await checkRender('hrenderwrap', /<base href="about:blank">/);
    document.querySelector('.subtabs[data-group=hres] button[data-t=raw]').click();
    checkRenderClosed('hrenderwrap');
    return bar;
  });

  await step('panneau cache (tuiles, table, détail)', async () => {
    showPanel('cache');
    await refreshCache();
    assert($('ctiles').children.length >= 9, 'tuiles manquantes');
    assert(cacheEntries.length > 0, 'cache vide après navigation');
    await selectCacheEntry(cacheEntries[0].key);
    assert($('cmeta').innerHTML.includes('Fraîcheur'), 'métadonnées de fraîcheur absentes');
    assert($('cbody').textContent.length > 0, 'corps stocké vide');
    return cacheEntries.length + ' entrées';
  });

  await step('cache : onglet « Rendu » de l\'entrée stockée', async () => {
    const htmlEntry = cacheEntries.find((e) => /html/.test(e.contentType || ''));
    assert(htmlEntry, 'aucune entrée HTML en cache');
    await selectCacheEntry(htmlEntry.key);
    document.querySelector('.subtabs[data-group=cres] button[data-t=render]').click();
    const bar = await checkRender('crenderwrap', /<base href="about:blank">/);
    // a non-HTML entry goes down the other branch (escaped, pre-formatted text)
    const other = cacheEntries.find((e) => !/html/.test(e.contentType || ''));
    if (other) {
      await selectCacheEntry(other.key);
      document.querySelector('.subtabs[data-group=cres] button[data-t=render]').click();
      const bar2 = await checkRender('crenderwrap', /<body>/);
      assert(/texte|image|binaire|corps vide/.test(bar2), 'genre d\'apercu inattendu : ' + bar2);
    }
    document.querySelector('.subtabs[data-group=cres] button[data-t=raw]').click();
    checkRenderClosed('crenderwrap');
    return bar;
  });

  await step('disposition : panneau redimensionnable et modes d\'affichage', () => {
    const opened = $('panel').getBoundingClientRect().height;
    assert(opened > 200, 'panneau trop petit au démarrage: ' + Math.round(opened));
    setPanelHeight(300);                       // known starting point
    const start = $('panel').getBoundingClientRect().height;
    toggleMaxPanel();
    const big = $('panel').getBoundingClientRect().height;
    assert(big > start, 'agrandir n\'a rien fait');
    toggleMaxPanel();
    showPanel('history');
    document.querySelector('.viewmodes[data-group=hmode] button[data-m=table]').click();
    assert($('hsplit').classList.contains('only-table'), 'mode tableau seul inactif');
    document.querySelector('.viewmodes[data-group=hmode] button[data-m=detail]').click();
    assert($('hsplit').classList.contains('only-detail'), 'mode détail seul inactif');
    document.querySelector('.viewmodes[data-group=hmode] button[data-m=both]').click();
    assert(!$('hsplit').classList.contains('only-table') &&
      !$('hsplit').classList.contains('only-detail'), 'retour en mode double raté');
    setPanelHeight(opened);
    return 'ouvert a ' + Math.round(opened) + 'px, agrandi ' + Math.round(start) +
      'px → ' + Math.round(big) + 'px';
  });

  await step('historique : colonne d\'actions et octets envoyés', async () => {
    const row = document.querySelector('#htable tbody tr[data-id]');
    assert(row, 'aucune ligne');
    assert(row.querySelector('[data-act=rep]'), 'bouton ↪ absent');
    assert(row.querySelector('[data-act=curl]'), 'bouton curl absent');
    assert(document.querySelectorAll('#htable thead th').length === 13, 'colonnes manquantes');
    // A flow served from the cache never reaches the network, so it has no
    // "sent bytes". Force one real fetch with a cache-busting URL.
    const tag = 'net=' + Date.now();
    tabGo(tabs[0], 'https://example.com/?' + tag);
    await until('une requete reseau', () => [...flows.values()]
      .some((f) => f.target.includes(tag) && f.status === 200), 25000);
    const done = [...flows.values()].find((f) => f.target.includes(tag) && f.status === 200);
    assert(done, 'aucun flux parti sur le reseau a inspecter');
    await selectFlow(done.id);
    assert(/HTTP\/1\.1|HEADERS \(HTTP\/2\)/.test($('hsent').textContent),
      'octets envoyés absents (flux #' + done.id + ', cache=' + done.cacheStatus + '): ' +
      $('hsent').textContent.slice(0, 80));
    return 'flux #' + done.id + ' montre ce qui est parti sur le fil';
  });

  await step('panneau réglages rendu', () => {
    showPanel('settings');
    assert($('settings').innerHTML.length > 2000, 'formulaire trop court');
    assert($('s-pport').value, 'champ port absent');
    assert($('s-ver'), 'sélecteur de version amont absent');
    return $('settings').querySelectorAll('input,select').length + ' champs';
  });

  await step('repeater : envoi et réponse', async () => {
    showPanel('repeater');
    loadRepeater('GET / HTTP/1.1\nHost: example.com\nUser-Agent: MiniBrowser-smoke\nAccept: */*\n\n',
      { scheme: 'https', host: 'example.com', port: 443 });
    setSelect($('rversion'), 'auto');
    await sendRepeater();
    assert(/^HTTP\/[\d.]+ \d{3}/.test($('rres').textContent), 'réponse brute inattendue: ' +
      $('rres').textContent.slice(0, 120));
    assert($('rstat').textContent.includes('ms') || $('rstat').textContent.includes('s'),
      'chronologie absente');
    return $('rstat').textContent;
  });

  await step('repeater : onglet « Rendu » de la réponse', async () => {
    document.querySelector('.subtabs[data-group=rres] button[data-t=render]').click();
    const bar = await checkRender('rrenderwrap', /Example Domain/i);
    const doc = $('rrenderwrap').querySelector('iframe.render').srcdoc;
    assert(!/<base href="http/i.test(doc), 'le cadre pointe encore vers le site en ligne');
    assert(/margin:0 !important/.test(doc), 'mise en page plein écran non neutralisée');
    assert(/GET https:\/\/example\.com/.test(bar), 'la requête d\'origine n\'est pas nommée : ' + bar);
    document.querySelector('.subtabs[data-group=rres] button[data-t=raw]').click();
    checkRenderClosed('rrenderwrap');
    return bar;
  });

  await step('repeater : liste des envois et onglet « Envoyé »', async () => {
    assert(sends.length >= 1, 'aucun envoi mémorisé');
    assert($('rhist').querySelectorAll('.sendchip').length >= 1, 'aucune pastille d\'envoi');
    assert(/HTTP\/1\.1|HEADERS \(HTTP\/2\)/.test($('rsent').textContent),
      'onglet Envoyé vide');
    assert($('rtarget').textContent.includes('example.com'), 'cible non affichée');
    const before = $('rres').textContent;
    restoreSend(0);
    assert($('rres').textContent === before, 'restauration incohérente');
    return sends.length + ' envoi(s) listé(s)';
  });

  await step('historique : le bouton ↪ charge la requête dans le repeater', async () => {
    showPanel('history');
    const row = document.querySelector('#htable tbody tr[data-id]');
    const id = Number(row.dataset.id);
    row.querySelector('[data-act=rep]').click();
    await until('chargement dans le repeater', () => panelView === 'repeater', 5000);
    assert($('rraw').value.includes('HTTP/'), 'requête non chargée');
    return 'flux #' + id + ' → repeater';
  });

  await step('repeater : les options changent vraiment l\'envoi', async () => {
    const results = {};
    const trial = async (label, version, exact) => {
      loadRepeater('GET / HTTP/1.1\nHost: example.com\nAccept: */*\n\n',
        { scheme: 'https', host: 'example.com', port: 443 });
      setSelect($('rversion'), version);
      $('rexact').checked = exact;
      await sendRepeater();
      const r = window.__lastRepeater;
      results[label] = r.ok ? (r.version + '/' + r.mode) : ('err:' + r.error);
      return r;
    };
    const h1 = await trial('HTTP/1.1', 'HTTP/1.1', false);
    const h2 = await trial('HTTP/2', 'HTTP/2', false);
    const ex = await trial('exact', 'HTTP/1.1', true);
    $('rexact').checked = false;
    assert(h1.ok && h1.version === 'HTTP/1.1', 'HTTP/1.1 force: ' + results['HTTP/1.1']);
    assert(h2.ok && h2.version === 'HTTP/2', 'HTTP/2 force: ' + results['HTTP/2']);
    assert(ex.ok && ex.mode === 'raw', 'octets exacts: ' + results.exact);
    assert($('rsent').textContent.length > 10, 'onglet Envoyé vide apres un envoi brut');
    // the response must not only exist, it must be on screen
    const box = $('rres').getBoundingClientRect();
    assert(!$('rres').hidden, 'le volet reponse est masque');
    assert(box.height > 40, 'volet reponse ecrase: hauteur ' + Math.round(box.height) +
      ', largeur ' + Math.round(box.width) + ', scrollHeight ' + $('rres').scrollHeight);
    return Object.entries(results).map(([k, v]) => k + '→' + v).join(' | ') +
      ' | volet ' + Math.round(box.width) + '×' + Math.round(box.height);
  });

  await step('repeater : méthode exotique acceptée', async () => {
    loadRepeater('PROPFIND / HTTP/1.1\nHost: example.com\nDepth: 1\n\n',
      { scheme: 'https', host: 'example.com', port: 443 });
    await sendRepeater();
    const m = /^HTTP\/[\d.]+ (\d{3})/.exec($('rres').textContent);
    assert(m, 'pas de ligne de statut pour PROPFIND');
    return 'le serveur répond ' + m[1] + ' (la méthode a bien été envoyée)';
  });

  await step('interception : geler, modifier, transmettre', async () => {
    await call('config.patch', { intercept: { skipStatic: true, scopeHosts: [], methods: [] } });
    await call('intercept.mode', 'request');
    $('imode').value = 'request';
    paintInterceptPill();

    tabGo(tabs[0], 'https://example.com/?smoke=' + Date.now());
    await until('une requête gelée', () => queue.length > 0, 20000);
    const item = queue[0];
    selectQueueItem(item.id);
    assert($('iraw').value.includes('Host:'), 'éditeur non rempli');
    assert(!$('i-fwd').disabled, 'bouton Transmettre inactif');

    // change the method via the dropdown and inject a header
    setSelect($('imethod'), 'HEAD');
    rewriteRequestLine('HEAD', null);
    $('iraw').value = $('iraw').value.replace(/\n\n/, '\nX-Smoke: injecte\n\n');
    const sentRaw = $('iraw').value;
    assert(/^HEAD /.test(sentRaw), 'ligne de requête non réécrite');

    await forwardCurrent();
    await until('file vidée', () => queue.length === 0, 10000);
    await until('flux marqué modifié', () =>
      [...flows.values()].some((f) => f.requestModified && f.method === 'HEAD'), 15000);
    await call('intercept.mode', 'off');
    $('imode').value = 'off';
    paintInterceptPill();
    const mod = [...flows.values()].find((f) => f.requestModified && f.method === 'HEAD');
    return 'flux #' + mod.id + ' : GET -> HEAD, en-tête injecté, gel ' + mod.heldRequestMs + ' ms';
  });

  await step('interception : abandon', async () => {
    await call('intercept.mode', 'request');
    tabGo(tabs[0], 'https://example.com/?drop=' + Date.now());
    await until('une requête gelée', () => queue.length > 0, 20000);
    await call('intercept.resolve', { id: queue[0].id, decision: { action: 'drop' } });
    await until('file vidée', () => queue.length === 0, 10000);
    await call('intercept.mode', 'off');
    return 'requête abandonnée sans blocage de l\'interface';
  });

  await step('export HAR disponible (sans boîte de dialogue)', async () => {
    const rows = await call('history.list', {});
    assert(rows.length > 0, 'historique vide');
    await call('history.curl', rows[0].id);
    return rows.length + ' flux exportables';
  });

  if (errors.length) out.push('FAIL erreurs JS non capturées — ' + errors.join(' | '));
  return out;
})();
