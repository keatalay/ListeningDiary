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
    if (!res.ok) throw new Error(body.error || res.statusText);
    return body;
  };

  LD.FORMAT_LABEL = { roon: 'Roon', vinyl: 'Vinyl', cd: 'CD', cassette: 'Cassette', streaming: 'Streaming', digital_file: 'Digital file', radio: 'Radio', live: 'Live', other: 'Other' };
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
  LD.plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // Artwork at a given size: Roon art is resized by the Core; Cover Art
  // Archive has fixed sizes.
  LD.art = function (url, size = 300) {
    if (!url) return null;
    if (url.startsWith('/art/')) return url.split('?')[0] + '?size=' + size;
    if (url.includes('coverartarchive.org')) return url.replace(/front-\d+$/, size > 300 ? 'front-500' : 'front-250');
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
      if (LD.status) { LD.status.pending_review = d.pending_review; updateHeader(LD.status); }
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
  const PAGES = [['/', 'Diary'], ['/albums', 'Albums'], ['/review', 'To Review'], ['/add', 'Add a Listen']];
  function renderHeader() {
    const top = document.getElementById('top');
    if (!top) return;
    const here = location.pathname.replace(/\/$/, '') || '/';
    const section = here.startsWith('/album/') || here.startsWith('/listen/') ? '/albums' : here;
    top.className = 'top';
    top.replaceChildren(el('div', { class: 'bar' },
      el('a', { class: 'brand', href: '/' }, 'Listening Diary'),
      el('nav', {}, ...PAGES.map(([href, label]) => el('a', { href, 'aria-current': section === href ? 'page' : null },
        label, href === '/review' ? el('span', { class: 'count', id: 'nav-count', hidden: true }) : null))),
      el('a', { class: 'np-pill', id: 'np-pill', href: '/now-playing', hidden: true })));
  }
  function updateHeader(s) {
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

  renderHeader();
  connect();
  refreshStatus();
  // Fallback for when the event stream isn't getting through (it reconnects
  // by itself; this just keeps the header honest).
  setInterval(refreshStatus, 60000);

  // ---- MusicBrainz details (album and Now Playing pages) ------------------------
  // info: from /api/albums/:id/info. opts.track: current track title to highlight.
  LD.renderMbInfo = function (info, opts = {}) {
    if (!info) return el('p', { class: 'muted' }, 'No MusicBrainz entry found for this album.');
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const facts = [
      ['Released', info.first_release_date],
      ['This edition', info.release_date && info.release_date !== info.first_release_date ? [info.release_date, info.country].filter(Boolean).join(' · ') : null],
      ['Type', info.type],
      ['Label', info.labels.map(l => l.name + (l.catalog_number ? ` (${l.catalog_number})` : '')).join(', ') || null],
      ['Genres', info.genres.join(', ') || null],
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
          el('span', { class: 'n' }, t.number), el('span', { class: 't' }, t.title,
            t.artist && norm(t.artist) !== norm(info.artist) ? el('span', { class: 'muted' }, ' · ' + t.artist) : null),
          el('span', { class: 'len muted' }, t.length_ms ? LD.fmtClock(t.length_ms / 1000) : ''));
      }),
    ]));

    const creditBlock = (title, list) => list.length ? el('section', { class: 'credits' }, el('h3', {}, title),
      el('ul', {}, ...list.map(c => el('li', {}, el('span', { class: 'who' }, c.name), el('span', { class: 'muted' }, c.roles.join(', ')))))) : null;
    const byKind = (list, kind) => list.filter(c => c.kind === kind);
    if (current && current.credits.length) {
      out.push(el('section', { class: 'credits this-track' }, el('h3', {}, 'On this track'),
        el('ul', {}, ...current.credits.map(c => el('li', {}, el('span', { class: 'who' }, c.name), el('span', { class: 'muted' }, c.roles.join(', ')))))));
    }
    out.push(el('div', { class: 'mb-cols' },
      el('section', {}, el('h3', {}, 'Tracks'), tracklist),
      el('div', {},
        creditBlock('Personnel', byKind(info.credits, 'performer')),
        creditBlock('Production', byKind(info.credits, 'production')),
        creditBlock('Writing', byKind(info.credits, 'writing')),
        info.credits.length ? null : el('p', { class: 'muted' }, 'MusicBrainz has no credits for this release yet.'))));
    out.push(el('p', { class: 'source muted' }, 'From ', el('a', { href: info.musicbrainz_url, target: '_blank', rel: 'noopener' }, 'MusicBrainz'), '.'));
    return el('div', { class: 'mb' }, ...out);
  };
})();
