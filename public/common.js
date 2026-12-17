'use strict';
// Shared by every page: header and navigation, live updates from the server,
// and small formatting helpers. Pages put <header id="top"></header> where
// the header goes and use the LD object.
(function () {
  const LD = (window.LD = {});

  LD.el = function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
    return e;
  };
  const el = LD.el;

  LD.api = async function api(url, opts) {
    const res = await fetch(url, opts);
    if (res.status === 204) return null;
    const body = await res.json().catch(() => ({}));
    // This device was removed from the diary's paired devices: pair again.
    if (res.status === 401 && body.pair) location.href = body.pair + '?next=' + encodeURIComponent(location.pathname + location.search);
    if (!res.ok) throw new Error(body.error || res.statusText);
    return body;
  };

  LD.FORMAT_LABEL = { roon: 'Roon', vinyl: 'Vinyl', cd: 'CD', cassette: 'Cassette', streaming: 'Streaming', digital_file: 'Digital file', radio: 'Radio', live: 'Live', other: 'Other' };
  // MusicBrainz genres are lower case ("hard bop"); show them in Title Case.
  const GENRE_SPECIAL = { 'r&b': 'R&B', 'edm': 'EDM', 'idm': 'IDM', 'uk garage': 'UK Garage', 'j-pop': 'J-Pop', 'k-pop': 'K-Pop', 'dj mix': 'DJ Mix' };
  LD.genreLabel = g => GENRE_SPECIAL[g] || String(g).replace(/(^|[\s\-\/(])([a-z])/g, (m, a, b) => a + b.toUpperCase());
  // The genre tags shown for an album, the same everywhere: its top two.
  LD.topGenres = json => { try { return (JSON.parse(json || '[]') || []).slice(0, 2); } catch { return []; } };
  // The app's mark: a fermata (arch over a dot), drawn in the current text colour.
  LD.fermataMark = () => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 100 100'); svg.setAttribute('class', 'mark'); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M4,78 C4,36 25,18 50,18 C75,18 96,36 96,78 L84,78 C82,48 70,34 50,34 C30,34 18,48 16,78 Z');
    const c = document.createElementNS(ns, 'circle'); c.setAttribute('cx', '50'); c.setAttribute('cy', '70'); c.setAttribute('r', '11');
    svg.append(p, c);
    return svg;
  };
  LD.formatLabel = l => LD.FORMAT_LABEL[l.format] || l.format || (l.source === 'roon' ? 'Roon' : 'Manual');

  // Date-only manual entries ('YYYY-MM-DD') have no time; keep them on their own calendar day.
  LD.parseWhen = function (s) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { const [y, m, d] = s.split('-').map(Number); return { date: new Date(y, m - 1, d), hasTime: false }; }
    return { date: new Date(s), hasTime: true };
  };
  const fmtDate = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const fmtDateTime = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  LD.fmtTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  LD.fmtWhen = s => { if (!s) return ''; const w = LD.parseWhen(s); return (w.hasTime ? fmtDateTime : fmtDate).format(w.date); };
  LD.fmtDay = s => fmtDate.format(LD.parseWhen(s).date);
  LD.fmtClock = function (sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  };
  LD.fmtMinutes = function (sec) {
    const m = Math.round((sec || 0) / 60);
    return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
  };
  // Date range presets shared by Stats and Export: { from, to } as local
  // 'YYYY-MM-DD' days, inclusive; '' means open-ended. null for 'custom'.
  LD.DATE_PRESETS = [['all', 'All time'], ['this-year', 'This year'], ['last-year', 'Last year'], ['last-12-months', 'Last 12 months'], ['last-30-days', 'Last 30 days'], ['custom', 'Custom…']];
  LD.ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  LD.dateRange = function (preset, now = new Date()) {
    const y = now.getFullYear(), today = LD.ymd(now);
    const back = (days) => { const d = new Date(now); d.setDate(d.getDate() - days); return LD.ymd(d); };
    switch (preset) {
      case 'all': return { from: '', to: '' };
      case 'this-year': return { from: y + '-01-01', to: today };
      case 'last-year': return { from: (y - 1) + '-01-01', to: (y - 1) + '-12-31' };
      case 'last-12-months': { const d = new Date(now); d.setFullYear(y - 1); d.setDate(d.getDate() + 1); return { from: LD.ymd(d), to: today }; }
      case 'last-30-days': return { from: back(29), to: today };
      default: return null;
    }
  };
  LD.plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // Artwork at a given size: Roon art is resized by the Core; Cover Art
  // Archive has fixed sizes.
  LD.art = function (url, size = 300) {
    if (!url) return null;
    if (url.startsWith('/art/')) return url.split('?')[0] + '?size=' + size;
    if (url.includes('coverartarchive.org')) return url.replace(/front-\d+$/, size > 500 ? 'front-1200' : size > 300 ? 'front-500' : 'front-250');
    return url;
  };
  LD.cover = function (url, size, cls = 'cover') {
    const src = LD.art(url, size);
    if (!src) return el('div', { class: cls + ' noart', 'aria-hidden': 'true' });
    const img = el('img', { class: cls, src, alt: '', loading: 'lazy' });
    img.onerror = () => img.replaceWith(el('div', { class: cls + ' noart', 'aria-hidden': 'true' }));
    return img;
  };

  // ---- Live updates ---------------------------------------------------------
  // LD.on('changed' | 'nowplaying' | 'status', fn). 'status' fires with the full
  // /api/status on load and whenever it's refreshed.
  const handlers = {};
  LD.on = (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); };
  const fire = (ev, data) => (handlers[ev] || []).forEach(fn => { try { fn(data); } catch (e) { console.error(e); } });
  LD.status = null;

  async function refreshStatus() {
    try { LD.status = await LD.api('/api/status'); fire('status', LD.status); updateHeader(LD.status); } catch { /* offline */ }
  }
  LD.refreshStatus = refreshStatus;

  function connect() {
    if (!window.EventSource) return;
    const es = new EventSource('/api/events');
    es.addEventListener('changed', e => {
      const d = JSON.parse(e.data);
      if (LD.status && LD.status.offline) { LD.status.offline.queued = d.queued; updateHeader(LD.status); }
      else if (LD.status) { LD.status.pending_review = d.pending_review; updateHeader(LD.status); }
      fire('changed', d);
    });
    es.addEventListener('nowplaying', e => {
      LD.status = JSON.parse(e.data);
      updateHeader(LD.status);
      fire('nowplaying', LD.status.now_playing);
      fire('status', LD.status);
    });
    // After a reconnect (server restarted, Mac woke up) catch up on anything missed.
    let opened = false;
    es.onopen = () => { if (opened) { refreshStatus(); fire('changed', {}); } opened = true; };
  }

  // ---- Header -----------------------------------------------------------------
  // [href, label, short label for the phone tab bar, icon path (24px, stroked)]
  const PAGES = [
    ['/', 'Diary', 'Diary', 'M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5zM5 19.5A1.5 1.5 0 0 0 6.5 21H19M9 7.5h6'],
    ['/albums', 'Albums', 'Albums', 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z'],
    ['/stats', 'Stats', 'Stats', 'M5 20v-8M12 20V5M19 20v-5'],
    ['/review', 'Heard in Roon', 'In Roon', 'M3 13h5l1.5 3h5l1.5-3h5M5.5 5h13L21 13v6H3v-6z'],
    ['/add', 'Add a Listen', 'Add', 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zM12 8v8M8 12h8'],
    ['/settings', 'Settings', 'Settings', 'M4 7h8M16 7h4M14 9a2 2 0 1 1 0-4 2 2 0 0 1 0 4zM4 17h4M12 17h8M10 19a2 2 0 1 1 0-4 2 2 0 0 1 0 4z'],
  ];
  function navIcon(d) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'nav-icon'); svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path'); p.setAttribute('d', d);
    svg.append(p);
    return svg;
  }
  function renderHeader() {
    const top = document.getElementById('top');
    if (!top) return;
    const here = location.pathname.replace(/\/$/, '') || '/';
    const section = /^\/(album|listen|person)\//.test(here) ? '/albums' : here === '/export' ? '/stats' : /^\/(discogs|devices)$/.test(here) ? '/settings' : here;
    top.className = 'top';
    // Opened from a phone's home screen there's no browser Back button: pages
    // below a tab (an album, a listen, a person…) get one in the header.
    const standalone = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
    const back = standalone && section !== here && history.length > 1
      ? el('button', { class: 'back-btn', type: 'button', 'aria-label': 'Back', onclick: () => history.back() }, '‹') : null;
    top.replaceChildren(el('div', { class: 'bar' },
      back,
      el('a', { class: 'brand', href: '/' }, LD.fermataMark(), 'Fermata'),
      // On a phone the nav becomes a tab bar along the bottom of the screen (style.css).
      el('nav', { 'aria-label': 'Main' }, ...PAGES.map(([href, label, short, icon]) => el('a', { href, 'aria-current': section === href ? 'page' : null },
        navIcon(icon), el('span', { class: 'nav-label' }, label), el('span', { class: 'nav-short', 'aria-hidden': 'true' }, short),
        href === '/review' ? el('span', { class: 'count', id: 'nav-count', hidden: true }) : null))),
      el('a', { class: 'np-pill', id: 'np-pill', href: '/now-playing', hidden: true })));
  }
  // Offline (a connected Mac that can't reach the diary Mac): only Add a
  // Listen works, and listens wait on this Mac until the diary Mac is back.
  function showOffline(o) {
    document.documentElement.classList.add('offline');
    let b = document.getElementById('offline-banner');
    if (!b) {
      b = el('div', { class: 'offline-banner', id: 'offline-banner', role: 'status' });
      const top = document.getElementById('top');
      if (top) top.after(b); else document.body.prepend(b);
    }
    const waiting = o.queued ? ` ${LD.plural(o.queued, 'listen')} waiting.` : '';
    b.replaceChildren(o.reachable
      ? el('span', {}, `${o.diary} is back. Listens saved here are being added to your diary.${waiting} `, o.diary_url ? el('a', { href: o.diary_url + '/' }, 'Open your diary ›') : null)
      : el('span', {}, el('strong', {}, 'Offline. '), `Can't reach ${o.diary}. Listens you add are kept on ${o.device || 'this device'} and added to your diary when it's back.${waiting}`));
  }
  function updateHeader(s) {
    if (s.offline) showOffline(s.offline);
    const c = document.getElementById('nav-count');
    if (c) { c.textContent = s.pending_review; c.hidden = !s.pending_review; }
    const pill = document.getElementById('np-pill');
    if (pill) {
      const np = (s.now_playing || []).find(p => p.playing) || (s.now_playing || [])[0];
      const onPage = location.pathname === '/now-playing';
      pill.hidden = !np || onPage || location.pathname === '/';
      if (np) {
        pill.href = '/now-playing?zone=' + encodeURIComponent(np.zone_id || '');
        pill.replaceChildren(el('span', { class: 'eq' + (np.playing ? '' : ' paused'), 'aria-hidden': 'true' }, el('i'), el('i'), el('i')),
          el('span', {}, np.album));
        pill.title = `Now playing in ${np.zone_name}: ${np.track || np.album}`;
      }
    }
  }

  // Offline mode for phones (public/sw.js). Browsers allow it on HTTPS only,
  // which is how phones open the diary once set up (/phone).
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('/sw.js').catch(e => console.warn('offline mode unavailable', e));
    navigator.serviceWorker.addEventListener('message', e => {
      if (e.data && e.data.type === 'outbox') { fire('changed', {}); refreshStatus(); }
    });
    const nudge = () => navigator.serviceWorker.ready.then(r => r.active && r.active.postMessage({ type: 'sync' }));
    nudge();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) nudge(); });
    window.addEventListener('online', nudge);
  }
  // Back online: drop the offline look.
  LD.on('status', s => { if (!s.offline) { document.documentElement.classList.remove('offline'); const b = document.getElementById('offline-banner'); if (b) b.remove(); } });

  renderHeader();
  // A home screen icon added from the http address keeps opening it, and can
  // never work offline: point to /phone, which explains adding it again.
  if (location.protocol === 'http:' && location.pathname !== '/phone'
      && (navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches))) {
    fetch('/api/phone').then(r => r.json()).then(p => {
      if (!p.https && !(p.tailscale && p.tailscale.url)) return;
      const top = document.getElementById('top');
      const b = el('div', { class: 'offline-banner', role: 'status' },
        'This home screen icon opens the home network address, so it can\'t work offline. ', el('a', { href: '/phone' }, 'Fix it ›'));
      if (top) top.after(b); else document.body.prepend(b);
    }).catch(() => {});
  }
  connect();
  refreshStatus();
  // Fallback for when the event stream isn't getting through (it reconnects
  // by itself; this just keeps the header honest).
  setInterval(() => { if (!LD.status || !LD.status.offline) refreshStatus(); }, 60000);
  // Offline: check more often, to say so when the diary Mac is back.
  setInterval(() => { if (LD.status && LD.status.offline) refreshStatus(); }, 5000);

  // ---- MusicBrainz details (album and Now Playing pages) ------------------------
  // info: from /api/albums/:id/info. opts.track: current track title to highlight.
  // opts.discogs: /api/albums/:id/discogs-credits: personnel Discogs adds,
  // and the whole album from Discogs when MusicBrainz has no entry for it.
  // A Wikipedia introduction ({title, url, paragraphs, license, license_url}
  // from /api/.../about) into box: first paragraph, Read more for the rest,
  // and the CC BY-SA credit. Empties box when there's none.
  LD.renderAbout = function (box, a, open = false) {
    if (!a || !a.paragraphs || !a.paragraphs.length) { box.replaceChildren(); return; }
    const more = a.paragraphs.length > 1;
    const toggle = more ? el('button', { class: 'linkbtn', type: 'button', onclick: () => LD.renderAbout(box, a, !open) }, open ? 'Show less' : 'Read more') : null;
    box.replaceChildren(el('div', { class: 'about' },
      el('div', { class: 'about-text' }, ...a.paragraphs.map((p, i) => el('p', { hidden: i > 0 && !open }, p))),
      el('p', { class: 'about-credit muted' }, toggle, toggle ? ' · ' : null, 'From the Wikipedia article ',
        el('a', { href: a.url, target: '_blank', rel: 'noopener' }, `“${a.title}” ↗`), ', ',
        el('a', { href: a.license_url, target: '_blank', rel: 'noopener license' }, a.license), '.')));
  };

  // Preferences from the Settings page (shared by every device on this diary).
  let settingsP = null;
  LD.settings = (fresh = false) => {
    if (!settingsP || fresh) settingsP = LD.api('/api/settings').then(r => r.settings).catch(() => { settingsP = null; return {}; });
    return settingsP;
  };

  // Tag entry: chips for the tags given, a text box, and a dropdown of tags
  // already used elsewhere that match what's typed. Enter, Tab or a comma adds
  // what's typed (an existing tag keeps its spelling); Backspace in an empty
  // box removes the last chip. onChange(tags) after every add or remove.
  LD.tagInput = function (box, { tags = [], onChange = () => {}, placeholder = 'Add a tag' } = {}) {
    let list = [...tags], known = null, active = -1, shown = [];
    const id = 'tagopts-' + Math.random().toString(36).slice(2, 8);
    const input = el('input', { class: 'tag-entry', type: 'text', maxlength: '40', autocomplete: 'off', spellcheck: 'false',
      role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': id, 'aria-label': 'Tags' });
    const chips = el('span', { class: 'tag-chips' });
    const menu = el('ul', { class: 'tag-menu', id, role: 'listbox', hidden: '' });
    const field = el('div', { class: 'tag-field', onclick: e => { if (e.target === field || e.target === chips) input.focus(); } }, chips, input);
    box.replaceChildren(field, menu);
    const lower = t => t.toLowerCase();
    const has = t => list.some(x => lower(x) === lower(t));
    const fetchKnown = () => (known = LD.api('/api/tags').then(ts => ts.map(t => ({ tag: t.tag, n: t.listens }))).catch(() => { known = null; return []; }));
    function drawChips() {
      chips.replaceChildren(...list.map(t => el('span', { class: 'tag-chip' }, t,
        el('button', { type: 'button', class: 'tag-x', 'aria-label': `Remove ${t}`, title: 'Remove',
          onclick: e => { e.stopPropagation(); remove(t); input.focus(); } }, '×'))));
      input.placeholder = list.length ? '' : placeholder;
    }
    function add(raw) {
      const t = String(raw || '').replace(/[\s,]+/g, ' ').trim().slice(0, 40).trim();
      input.value = '';
      if (!t || has(t)) { close(); return; }
      list.push(t); drawChips(); close(); onChange([...list]);
    }
    function remove(t) { list = list.filter(x => x !== t); drawChips(); onChange([...list]); }
    function close() { menu.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; shown = []; }
    function highlight() {
      [...menu.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
      input.setAttribute('aria-activedescendant', active >= 0 ? `${id}-${active}` : '');
    }
    async function open() {
      const q = input.value.replace(/[\s,]+/g, ' ').trim();
      const ks = await (known || fetchKnown());
      const ql = lower(q);
      const matches = ks.filter(k => !has(k.tag) && (!ql || lower(k.tag).includes(ql)))
        .sort((a, b) => (lower(b.tag).startsWith(ql) - lower(a.tag).startsWith(ql)) || b.n - a.n).slice(0, 8);
      const exact = ks.some(k => lower(k.tag) === ql);
      shown = matches.map(k => ({ tag: k.tag, label: k.tag, n: k.n }));
      if (q && !exact && !has(q)) shown.push({ tag: q, label: `Add “${q}”`, isNew: true });
      if (!shown.length || document.activeElement !== input) { close(); return; }
      active = q ? 0 : -1;
      menu.replaceChildren(...shown.map((o, i) => el('li', { id: `${id}-${i}`, role: 'option', class: o.isNew ? 'new' : '',
        onmousedown: e => { e.preventDefault(); add(o.tag); input.focus(); } },
        el('span', {}, o.label), o.n ? el('span', { class: 'n' }, LD.plural(o.n, 'listen')) : null)));
      menu.hidden = false; input.setAttribute('aria-expanded', 'true'); highlight();
    }
    input.addEventListener('input', e => { e.stopPropagation(); if (/,/.test(input.value)) { input.value.split(',').slice(0, -1).forEach(add); input.value = input.value.split(',').pop(); } open(); });
    input.addEventListener('change', e => e.stopPropagation());
    input.addEventListener('focus', open);
    input.addEventListener('blur', () => { if (input.value.trim()) add(input.value); close(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (menu.hidden) { open(); e.preventDefault(); return; }
        e.preventDefault();
        active = (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length + 1) % (shown.length + 1);
        if (active === shown.length) active = -1;
        highlight();
      } else if (e.key === 'Enter' || (e.key === 'Tab' && input.value.trim())) {
        if (!input.value.trim() && active < 0) return;
        e.preventDefault();
        add(active >= 0 && shown[active] ? shown[active].tag : (shown.find(o => !o.isNew && lower(o.tag) === lower(input.value.trim())) || { tag: input.value }).tag);
        open();
      } else if (e.key === 'Escape' && !menu.hidden) { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'Backspace' && !input.value && list.length) remove(list[list.length - 1]);
    });
    drawChips();
    return {
      get tags() { return [...list]; },
      set(tags) { list = [...(tags || [])]; drawChips(); },
      refresh() { known = null; },
      focused: () => document.activeElement === input,
    };
  };

  // Same normalization as src/stars.js, so a star finds its track.
  LD.trackKey = t => String(t || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // stars: { keys: Set of track keys, toggle(title, starred) → Promise }
  LD.starButton = function (title, stars) {
    const b = el('button', { type: 'button', class: 'star' });
    const show = on => {
      b.classList.toggle('on', on);
      b.textContent = on ? '★' : '☆';
      b.setAttribute('aria-pressed', String(on));
      b.title = on ? 'Starred. Click to unstar' : 'Star this track';
      b.setAttribute('aria-label', (on ? 'Unstar ' : 'Star ') + title);
    };
    show(stars.keys.has(LD.trackKey(title)));
    b.onclick = async e => {
      e.stopPropagation();
      const on = !b.classList.contains('on');
      show(on); b.disabled = true;
      try { await stars.toggle(title, on); } catch { show(!on); }
      b.disabled = false;
    };
    return b;
  };

  LD.renderMbInfo = function (info, opts = {}) {
    const d = opts.discogs && opts.discogs.release ? opts.discogs : null;
    const fromDiscogs = !info && d && d.info;
    if (fromDiscogs) info = d.info;
    const dgx = d && (fromDiscogs || d.credits.length) ? d : null;
    if (!info) return el('p', { class: 'muted' }, 'No MusicBrainz or Discogs entry found for this album.');
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const facts = [
      ['Released', info.first_release_date],
      ['This edition', info.release_date && info.release_date !== info.first_release_date ? [info.release_date, info.country].filter(Boolean).join(' · ') : null],
      ['Type', info.type],
      ['Label', info.labels.map(l => l.name + (l.catalog_number ? ` (${l.catalog_number})` : '')).join(', ') || null],
      ['Genres', opts.hideGenres ? null : info.genres.map(LD.genreLabel).join(', ') || null],
    ].filter(f => f[1]);
    const out = [el('dl', { class: 'facts' }, ...facts.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]))];

    let current = null;
    const multi = info.media.length > 1;
    const tracklist = el('ol', { class: 'tracklist' }, ...info.media.flatMap(m => [
      multi ? el('li', { class: 'disc' }, [m.format, m.position ? `Disc ${m.position}` : null, m.title].filter(Boolean).join(' · ')) : null,
      ...m.tracks.map(t => {
        const isNow = opts.track && norm(t.title) === norm(opts.track);
        if (isNow) current = t;
        const heard = opts.heard && opts.heard.has(norm(t.title));
        return el('li', { class: [isNow ? 'now' : '', heard ? 'heard' : ''].join(' ').trim() || null },
          el('span', { class: 'n' }, t.number),
          opts.heard ? el('span', { class: 'chk', title: heard ? 'Heard in Roon' : null, 'aria-label': heard ? 'Heard in Roon' : null }, heard ? '✓' : '') : null,
          el('span', { class: 't' }, t.title,
            t.artist && norm(t.artist) !== norm(info.artist) ? el('span', { class: 'muted' }, ' · ' + t.artist) : null),
          el('span', { class: 'len muted' }, t.length_ms ? LD.fmtClock(t.length_ms / 1000) : ''),
          opts.stars ? LD.starButton(t.title, opts.stars) : null);
      }),
    ]));

    // opts.people: { mbid: other diary albums they're on }. Those names link
    // to the person's page, with a count of the other albums.
    const people = opts.people || {};
    const who = c => {
      const key = c.key || c.id, n = c.others != null ? c.others : c.id && people[c.id];
      if (!n || !key) return el('span', { class: 'who' }, c.name);
      return el('span', { class: 'who' }, el('a', { class: 'person-link', href: '/person/' + key, title: `${c.name} is on ${LD.plural(n, 'other album')} in your diary` }, c.name),
        el('span', { class: 'also' }, '+' + n));
    };
    const creditItem = c => el('li', {}, who(c), c.roles.length || c.from ? el('span', { class: 'muted' }, c.roles.join(', '),
      c.from ? el('span', { class: 'from', title: 'Credited on Discogs, not MusicBrainz' }, c.roles.length ? ' · Discogs' : 'Discogs') : null) : null);
    const creditBlock = (title, list) => list.length ? el('section', { class: 'credits' }, el('h3', {}, title),
      el('ul', {}, ...list.map(creditItem))) : null;
    const byKind = (list, kind) => list.filter(c => c.kind === kind);
    if (current && current.credits.length) {
      out.push(el('section', { class: 'credits this-track' }, el('h3', {}, 'On this track'),
        el('ul', {}, ...current.credits.map(creditItem))));
    }
    // Discogs personnel MusicBrainz doesn't credit, after MusicBrainz's own.
    const extra = dgx ? dgx.credits.map(c => ({ ...c, from: fromDiscogs ? null : 'discogs' })) : [];
    // The album's own artists lead the personnel when they're on other albums
    // you've heard and aren't credited by instrument already.
    const performers = [...byKind(info.credits, 'performer'), ...byKind(extra, 'performer')];
    const leaders = [
      ...(info.artists || []).filter(a => people[a.id] && !performers.some(c => c.id === a.id)),
      ...byKind(extra, 'artist').filter(a => a.others && !performers.some(c => c.key === a.key)),
    ].map(a => ({ ...a, kind: 'performer', roles: ['album artist'] }));
    const production = [...byKind(info.credits, 'production'), ...byKind(extra, 'production')];
    const writing = [...byKind(info.credits, 'writing'), ...byKind(extra, 'writing')];
    const credits = el('div', {},
      creditBlock('Personnel', [...leaders, ...performers]),
      creditBlock('Production', production),
      creditBlock('Writing', writing),
      performers.length + production.length + writing.length ? null : el('p', { class: 'muted' }, fromDiscogs ? 'Discogs lists no credits for this release.' : 'MusicBrainz has no credits for this release yet.'));
    out.push(el('div', { class: 'mb-cols' }, el('section', {}, el('h3', {}, 'Tracks'), tracklist), credits));
    out.push(el('p', { class: 'source muted' },
      fromDiscogs ? [d.identified ? 'Identified manually via Discogs.' : opts.mbError ? 'Couldn’t reach MusicBrainz, so this is from Discogs.' : 'Not on MusicBrainz; this is from Discogs.', LD.discogsCredit(dgx.release.url)]
        : ['From ', el('a', { href: info.musicbrainz_url, target: '_blank', rel: 'noopener' }, 'MusicBrainz'), dgx ? ' and Discogs' : null, '.',
          dgx ? LD.discogsCredit(dgx.release.url) : null]));
    return el('div', { class: 'mb' }, ...out);
  };
})();

// ---- Discogs ------------------------------------------------------------------------
(function () {
  const LD = window.LD, el = LD.el;
  let statusP = null;
  LD.discogs = () => (statusP = statusP || LD.api('/api/discogs/status').catch(() => ({ configured: false, account: null })));
  LD.on('changed', () => { statusP = null; });
  const PHYSICAL = new Set(['vinyl', 'cd', 'cassette']);
  LD.pressingFormats = PHYSICAL;

  // Discogs' API terms ask for "Data provided by Discogs." with a link to the
  // source page next to anything shown from Discogs.
  LD.DISCOGS_DISCLAIMER = 'This application uses Discogs’ API but is not affiliated with, sponsored or endorsed by Discogs. ‘Discogs’ is a trademark of Zink Media, LLC.';
  LD.discogsCredit = url => el('span', { class: 'discogs-credit' }, 'Data provided by ',
    el('a', { href: url || 'https://www.discogs.com', target: '_blank', rel: 'noopener', onclick: e => e.stopPropagation() }, 'Discogs'), '.');

  // A list of an album's pressings to pick from. opts: { masterId, format,
  // selectedId, onChange(version|null) }. Returns { setFormat(f), selected() }.
  LD.pressingPicker = function (root, opts) {
    let lastTotal = null;
    let format = opts.format || null, page = 1, pages = 1, items = [], selected = opts.selectedId ? { discogs_release_id: opts.selectedId } : null, allFormats = false, gen = 0;
    const filter = el('input', { type: 'search', placeholder: matchMedia('(max-width: 700px)').matches ? 'Filter pressings' : 'Filter by label, catalog number, country or year', 'aria-label': 'Filter pressings' });
    const list = el('ul', { class: 'pressings', role: 'listbox' });
    const foot = el('div', { class: 'meta pressing-foot' });
    const fmtToggle = el('button', { type: 'button', class: 'linkbtn' });
    root.replaceChildren(el('div', { class: 'pressing-tools' }, filter, fmtToggle), list, foot);

    async function load(reset) {
      const my = ++gen;
      if (reset) { page = 1; items = []; list.replaceChildren(el('li', { class: 'muted' }, 'Loading pressings from Discogs…')); }
      const f = allFormats ? '' : (format || '');
      try {
        const r = await LD.api(`/api/discogs/masters/${opts.masterId}/versions?page=${page}${f ? '&format=' + f : ''}`);
        if (my !== gen) return;
        items = items.concat(r.versions); pages = r.pages; render(r.total);
      } catch (e) { if (my === gen) list.replaceChildren(el('li', { class: 'muted' }, 'Couldn’t load pressings: ' + e.message)); }
    }
    function render(total) {
      const q = filter.value.trim().toLowerCase();
      const shown = q ? items.filter(v => v.summary.toLowerCase().includes(q) || (v.title || '').toLowerCase().includes(q)) : items;
      const pick = v => { selected = v; render(total); opts.onChange && opts.onChange(v); };
      list.replaceChildren(...[
        el('li', { role: 'option', 'aria-selected': !selected ? 'true' : 'false', onclick: () => pick(null) }, el('span', { class: 'radio' }), el('div', { class: 'info' }, 'Not sure / any pressing')),
        ...shown.map(v => el('li', { role: 'option', 'aria-selected': selected && selected.discogs_release_id === v.discogs_release_id ? 'true' : 'false', onclick: () => pick(v) },
          el('span', { class: 'radio' }),
          LD.cover(v.thumb, 80, 'art'),
          el('div', { class: 'info' }, el('div', {}, v.summary || v.title,
            v.in_collection ? el('span', { class: 'badge', title: 'In your Discogs collection' }, '✓ In your collection') : null,
            !v.in_collection && v.in_wantlist ? el('span', { class: 'badge muted-badge', title: 'In your Discogs wantlist' }, 'In your wantlist') : null),
            v.title ? el('div', { class: 'meta' }, v.title) : null),
          el('a', { href: v.discogs_url, target: '_blank', rel: 'noopener', class: 'meta', onclick: e => e.stopPropagation(), title: 'Open on Discogs' }, 'Discogs ↗'))),
        !shown.length && items.length ? el('li', { class: 'muted' }, 'No pressings match.') : null,
        !items.length ? el('li', { class: 'muted' }, allFormats || !format ? 'Discogs lists no pressings.' : `No ${LD.FORMAT_LABEL[format] || format} pressings on Discogs.`) : null,
      ].filter(Boolean));
      if (total != null) lastTotal = total;
      foot.replaceChildren(...[
        lastTotal != null ? `${LD.plural(lastTotal, 'pressing')}${allFormats || !format ? '' : ' on ' + (LD.FORMAT_LABEL[format] || format)}` : '',
        page < pages ? el('button', { type: 'button', class: 'linkbtn', style: 'margin-left:12px', onclick: () => { page++; load(false); } }, 'Load more') : null,
        LD.discogsCredit(`https://www.discogs.com/master/${opts.masterId}`),
      ].filter(Boolean));
      fmtToggle.textContent = allFormats ? 'Only this format' : 'All formats';
      fmtToggle.hidden = !format;
    }
    filter.addEventListener('input', () => render(null));
    fmtToggle.onclick = () => { allFormats = !allFormats; load(true); };
    load(true);
    return {
      setFormat(f) { if (f !== format) { format = f; load(true); } },
      selected: () => selected,
    };
  };

  // "View on Discogs", and collection/wantlist buttons for a release.
  LD.discogsActions = async function (root, { releaseId, discogsUrl, onAdded }) {
    const st = await LD.discogs();
    if (!st.configured) { root.replaceChildren(); return; }
    const kids = [];
    if (discogsUrl) kids.push(el('a', { class: 'btn secondary small', href: discogsUrl, target: '_blank', rel: 'noopener' }, 'View on Discogs ↗'));
    if (releaseId && st.account) {
      const col = el('button', { class: 'btn secondary small', type: 'button' }, 'Add to Collection');
      const want = el('button', { class: 'btn secondary small', type: 'button' }, 'Add to Wantlist');
      const act = (b, url, done) => async () => {
        b.disabled = true;
        try { await LD.api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ release_id: releaseId }) }); b.textContent = done; if (onAdded) onAdded(); }
        catch (e) { b.disabled = false; alert('Discogs: ' + e.message); }
      };
      col.onclick = act(col, '/api/discogs/collection', '✓ In Collection');
      want.onclick = act(want, '/api/discogs/wantlist', '✓ In Wantlist');
      kids.push(col, want);
      LD.api('/api/discogs/collection/' + releaseId).then(s => { if (s && s.in_collection) { col.textContent = '✓ In Collection'; col.disabled = true; } }).catch(() => {});
    } else if (releaseId && !st.account) {
      kids.push(el('a', { class: 'meta', href: '/discogs' }, 'Connect Discogs to add it to your collection'));
    }
    root.replaceChildren(...kids);
  };
})();

// Notes on a listen, edited in place: click the note (or "Add a note"), type,
// and it saves by itself; Done or Escape closes the editor.
window.LD.inlineNotes = function (root, listen) {
  const LD = window.LD, el = LD.el;
  let timer = null, pending = null;
  function view() {
    root.replaceChildren(listen.notes
      ? el('div', { class: 'notes editable', tabindex: '0', title: 'Click to edit', onclick: edit, onkeydown: e => { if (e.key === 'Enter') edit(); } }, listen.notes)
      : el('button', { class: 'linkbtn add-note', type: 'button', onclick: edit }, '+ Add a note'));
  }
  function edit() {
    const ta = el('textarea', { class: 'note-input', rows: '3', maxlength: '2000', placeholder: 'What stood out?' });
    ta.value = listen.notes || '';
    const st = el('span', { class: 'save-state' }, 'Saves automatically');
    const done = el('button', { class: 'btn small secondary', type: 'button' }, 'Done');
    const save = async () => {
      clearTimeout(timer);
      if ((ta.value.trim() || null) === (listen.notes || null)) { st.textContent = '✓ Saved'; st.className = 'save-state ok'; return; }
      st.textContent = 'Saving…'; st.className = 'save-state';
      pending = LD.api('/api/listens/' + listen.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notes: ta.value }) })
        .then(r => { listen.notes = r.notes; st.textContent = '✓ Saved'; st.className = 'save-state ok'; })
        .catch(e => { st.textContent = 'Not saved: ' + e.message; st.className = 'save-state err'; throw e; });
      return pending;
    };
    const close = async () => { try { await save(); view(); } catch { /* keep editing */ } };
    ta.addEventListener('input', () => { st.textContent = 'Editing…'; st.className = 'save-state'; clearTimeout(timer); timer = setTimeout(save, 900); });
    ta.addEventListener('keydown', e => { if (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) { e.preventDefault(); close(); } });
    done.onclick = close;
    root.replaceChildren(el('div', { class: 'note-edit' }, ta, el('div', { class: 'edit-actions', style: 'margin-top:6px' }, done, st)));
    root.editing = true;
    ta.focus();
  }
  root.isEditing = () => !!root.querySelector('textarea');
  view();
};

// ---- Photos in a listen's notes (src/photos.js) ------------------------------
// A photo is shrunk here before it's sent: at most 2048 px for viewing and a
// 480 px thumbnail, as JPEG. iPhones hand pages HEIC photos as JPEG already.
window.LD.shrinkImage = async function (file, max) {
  let src, w, h;
  try {
    src = await createImageBitmap(file, { imageOrientation: 'from-image' });
    w = src.width; h = src.height;
  } catch {
    src = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('That file isn’t a photo this browser can open.'));
      img.src = URL.createObjectURL(file);
    });
    w = src.naturalWidth; h = src.naturalHeight;
  }
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return { dataUrl: c.toDataURL('image/jpeg', max > 1000 ? 0.85 : 0.8), width: c.width, height: c.height };
};
window.LD.uploadPhoto = async function (listenId, file) {
  const LD = window.LD;
  const [big, small] = [await LD.shrinkImage(file, 2048), await LD.shrinkImage(file, 480)];
  return LD.api(`/api/listens/${listenId}/photos`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: big.dataUrl, thumb: small.dataUrl, width: big.width, height: big.height }) });
};
// Full size; arrows or swipes move between a listen's photos. onDelete: a
// Delete button that calls it with the photo.
window.LD.photoViewer = function (list, start, { onDelete } = {}) {
  const LD = window.LD;
  let i = start;
  const big = LD.el('img', { alt: '' });
  const count = LD.el('span', { class: 'pv-count' });
  const del = onDelete ? LD.el('button', { class: 'btn secondary small', type: 'button' }, 'Delete Photo') : null;
  const bar = LD.el('div', { class: 'pv-bar' }, count, del);
  const box = LD.el('div', { class: 'lightbox photo-viewer', role: 'dialog', 'aria-label': 'Photo' }, big, bar);
  const show = () => { big.src = list[i].url; count.textContent = list.length > 1 ? `${i + 1} of ${list.length}` : ''; };
  const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
  const step = d => { i = (i + d + list.length) % list.length; show(); };
  const onKey = e => { if (e.key === 'Escape') close(); else if (e.key === 'ArrowRight') step(1); else if (e.key === 'ArrowLeft') step(-1); };
  let x0 = null;
  box.addEventListener('pointerdown', e => { x0 = e.clientX; });
  box.addEventListener('pointerup', e => { if (x0 != null && Math.abs(e.clientX - x0) > 40 && list.length > 1) { e.stopPropagation(); step(e.clientX < x0 ? 1 : -1); x0 = null; box.__swiped = true; } });
  box.onclick = e => { if (box.__swiped) { box.__swiped = false; return; } if (e.target === big && list.length > 1) { step(1); return; } if (!bar.contains(e.target)) close(); };
  if (del) del.onclick = async e => {
    e.stopPropagation();
    if (del.textContent !== 'Confirm Delete') { del.textContent = 'Confirm Delete'; return; }
    del.disabled = true;
    try { await onDelete(list[i]); } catch (err) { del.disabled = false; del.textContent = 'Delete Photo'; alert(err.message); return; }
    list.splice(i, 1);
    if (!list.length) return close();
    i = Math.min(i, list.length - 1); del.disabled = false; del.textContent = 'Delete Photo'; show();
  };
  document.addEventListener('keydown', onKey);
  document.body.append(box);
  show();
};
// A listen's photos as thumbnails, with Add Photos when editable.
window.LD.photoStrip = function (root, listenId, { editable = false } = {}) {
  const LD = window.LD;
  let list = [];
  const grid = LD.el('div', { class: 'photo-grid' });
  const msg = LD.el('span', { class: 'meta', role: 'status' });
  const input = LD.el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  const addBtn = LD.el('button', { class: 'btn secondary small', type: 'button' }, '+ Add Photos');
  addBtn.onclick = () => input.click();
  input.onchange = async () => {
    const files = [...input.files]; input.value = '';
    for (const [k, f] of files.entries()) {
      msg.textContent = files.length > 1 ? `Adding photo ${k + 1} of ${files.length}…` : 'Adding photo…';
      try { await LD.uploadPhoto(listenId, f); await load(); }
      catch (e) { msg.textContent = 'Couldn’t add that photo: ' + e.message; return; }
    }
    msg.textContent = '';
  };
  const render = () => {
    grid.replaceChildren(...list.map((p, i) => LD.el('button', { type: 'button', class: 'photo-thumb', 'aria-label': `Photo ${i + 1}`,
      onclick: () => LD.photoViewer(list.slice(), i, editable ? { onDelete: async ph => { await LD.api(`/api/listens/${listenId}/photos/${ph.id}`, { method: 'DELETE' }); await load(); } } : {}) },
      LD.el('img', { src: p.thumb_url, alt: '', loading: 'lazy' }))));
    grid.hidden = !list.length;
  };
  async function load() { list = await LD.api(`/api/listens/${listenId}/photos`).catch(() => list); render(); }
  root.replaceChildren(grid, editable ? LD.el('div', { class: 'photo-actions' }, addBtn, msg, input) : null);
  load();
  return { reload: load };
};

// Click a cover to see it large; click anywhere or press Escape to close.
window.LD.zoomable = function (img, url) {
  const LD = window.LD;
  if (!img || img.tagName !== 'IMG' || !url) return img;
  img.classList.add('zoomable');
  img.title = 'Click to enlarge';
  img.addEventListener('click', () => {
    const big = LD.el('img', { src: LD.art(url, 1200), alt: '' });
    big.onerror = () => { big.src = img.src; };
    const box = LD.el('div', { class: 'lightbox', role: 'dialog', 'aria-label': 'Album cover' }, big);
    const close = () => { box.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = e => { if (e.key === 'Escape') close(); };
    box.onclick = close;
    document.addEventListener('keydown', onKey);
    document.body.append(box);
  });
  return img;
};
