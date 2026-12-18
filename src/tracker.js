'use strict';
// Turns a stream of Roon zone snapshots into album listens.
//
// How a listen is decided (all thresholds configurable via env):
// - Each zone is followed separately. Time is counted only while the zone is
//   in the "playing" state, so pauses don't inflate it.
// - Consecutive tracks from the same album in the same zone form a session.
//   A session ends when a track from a different album starts, or when the
//   zone has not played anything for SESSION_GAP_MINUTES.
// - A session becomes a listen once it meets the listen criterion
//   (Settings page, COUNT_BY):
//     albumPercent  ALBUM_PERCENT of the album's running time heard (default 75%)
//     trackPercent  TRACK_PERCENT of the album's tracks played
//     tracks        MIN_TRACKS tracks played
//     minutes       MIN_ALBUM_MINUTES of playing time
//   A track counts as played after MIN_TRACK_SECONDS. The album's length and
//   track count come from its MusicBrainz or Discogs lookup (src/albumshape.js);
//   until that's known, the percentage modes use the tracks-or-minutes rule
//   (MIN_TRACKS tracks or MIN_ALBUM_MINUTES). Only tracks from one album in a
//   row count, so shuffled libraries and playlists don't produce listens.
// - One play-through is one listen. A session that picks an album up again in
//   the same zone within CONTINUE_HOURS (an app restart, a long pause for
//   dinner) is merged into the listen it continues, and tracks played before
//   a break that were too few to count on their own are folded in too.
//   Starting the album over from its first track after a full listen's worth
//   (the criterion above) is a new listen.
// - Grouping or ungrouping zones in Roon replaces the zone; a session moves to
//   the new zone when the same album carries on there.
const { EventEmitter } = require('events');
const { upsertAlbum, insertListen, normalize, matchKey } = require('./db');

const COUNT_BY = ['albumPercent', 'trackPercent', 'tracks', 'minutes'];
const DEFAULTS = {
  countBy: COUNT_BY.includes(process.env.COUNT_BY) ? process.env.COUNT_BY : 'albumPercent',
  albumPercent: num(process.env.ALBUM_PERCENT, 75),
  trackPercent: num(process.env.TRACK_PERCENT, 75),
  minTracks: num(process.env.MIN_TRACKS, 3),
  minTrackSeconds: num(process.env.MIN_TRACK_SECONDS, 30),
  minAlbumMinutes: num(process.env.MIN_ALBUM_MINUTES, 15),
  sessionGapMinutes: num(process.env.SESSION_GAP_MINUTES, 30),
  continueHours: num(process.env.CONTINUE_HOURS, 6),
};

// A track first seen this far in (seconds) continues an earlier play of it.
const RESUME_SECONDS = 5;

function num(v, d) { const n = Number(v); return v === undefined || v === '' || Number.isNaN(n) ? d : n; }

function nowPlayingInfo(zone) {
  const np = zone && zone.now_playing;
  if (!np || !np.three_line) return null;
  const { line1: track, line2: artist, line3: album } = np.three_line;
  if (!album || !track) return null; // radio streams etc. have no album
  return {
    track, artist: artist || '', album,
    image_key: np.image_key || null,
    length: np.length || null,
    seek: typeof np.seek_position === 'number' ? np.seek_position : null,
  };
}

// Album title only: Roon's image_key can differ from track to track.
function albumIdentity(info) {
  return normalize(info.album);
}

// Most common first-listed artist across the session's tracks; Roon's line2 is
// the track artist(s), joined by " / ".
function pickAlbumArtist(tracks) {
  const counts = new Map();
  for (const t of tracks) {
    const a = (t.artist || '').split(' / ')[0].trim();
    if (a) counts.set(a, (counts.get(a) || 0) + 1);
  }
  if (counts.size === 0) return 'Unknown Artist';
  const sorted = [...counts.entries()].sort((x, y) => y[1] - x[1]);
  // Many different artists with no clear majority -> compilation
  if (counts.size >= 3 && sorted[0][1] / tracks.length < 0.5) return 'Various Artists';
  return sorted[0][0];
}

// Seconds of the album heard: each track's playing time, capped at its length
// (so repeating one track doesn't add up to the album).
function heardSeconds(tracks) {
  const by = new Map();
  for (const t of tracks) {
    const cur = by.get(t.track) || { played: 0, length: 0 };
    cur.played += t.played || 0;
    cur.length = Math.max(cur.length, t.length || 0);
    by.set(t.track, cur);
  }
  let sum = 0;
  for (const { played, length } of by.values()) sum += length ? Math.min(played, length) : played;
  return sum;
}

// Track rows from the database in the shape the tracker keeps them.
const fromRows = rows => rows.map(r => ({ track: r.track, played: r.played_seconds, length: r.length_seconds }));

// Events: 'change' (what's playing changed: track, play/pause, a session
// started or ended), 'listen' (a listen was added or extended) and
// 'pending' ({id, album, zone_name}: a new listen waits for review).
class ListenTracker extends EventEmitter {
  constructor(db, opts = {}) {
    super();
    this.db = db;
    this.opts = { ...DEFAULTS, ...opts };
    this.zones = new Map(); // zone_id -> state
    this.log = opts.log || (() => {});
    this.albumShape = opts.albumShape || ((db, album) => require('./albumshape').albumShape(db, album));
  }

  // The album's length and track count, when known (looked up again now and
  // then until it is, since lookups finish in the background).
  _shape(s, tracks) {
    if (s.shape) return s.shape;
    const now = Date.now();
    if (s.shapeAt && now - s.shapeAt < 15000) return null;
    s.shapeAt = now;
    try { s.shape = this.albumShape(this.db, { artist: pickAlbumArtist(tracks.length ? tracks : s.tracks), title: s.album, image_key: s.image_key }) || null; }
    catch { s.shape = null; }
    return s.shape;
  }

  // Whether these tracks of the session's album make a listen. Returns
  // { ok, counted, played, heard, need, of } for logs and Now Playing.
  _check(s, tracks) {
    const o = this.opts;
    const counted = new Set(tracks.filter(t => t.played >= o.minTrackSeconds).map(t => t.track)).size;
    const played = tracks.reduce((a, t) => a + (t.played || 0), 0);
    const classic = counted >= o.minTracks || played >= o.minAlbumMinutes * 60;
    const out = { counted, played, ok: classic, by: 'fallback' };
    if (o.countBy === 'tracks') return { ...out, ok: counted >= o.minTracks, by: 'tracks', need: o.minTracks };
    if (o.countBy === 'minutes') return { ...out, ok: played >= o.minAlbumMinutes * 60, by: 'minutes', need: o.minAlbumMinutes * 60 };
    const shape = this._shape(s, tracks);
    if (o.countBy === 'trackPercent' && shape && shape.tracks) {
      const need = Math.max(1, Math.ceil(shape.tracks * o.trackPercent / 100));
      return { ...out, ok: counted >= need, by: 'trackPercent', need, of: shape.tracks };
    }
    if (o.countBy === 'albumPercent' && shape && shape.seconds) {
      const heard = heardSeconds(tracks), need = shape.seconds * o.albumPercent / 100;
      return { ...out, heard, ok: heard >= need, by: 'albumPercent', need: Math.round(need), of: shape.seconds };
    }
    return out;
  }

  // zones: array of Roon zone objects (full current list). now: Date.
  update(zones, now = new Date()) {
    const seen = new Set(zones.map(z => z.zone_id));
    // Zones that disappeared are treated as stopped (first, so a session can
    // move from a zone that was just grouped into another).
    for (const [id, st] of this.zones) {
      if (!seen.has(id)) { this._accrue(st, now); st.playing = false; st.gone = true; }
    }
    const before = this._fingerprint();
    this._seekJumped = false;
    for (const z of zones) this._updateZone(z, now);
    this.tick(now);
    // Pages extrapolate the track position from the last update, so a skip
    // within a track (not just a new track) needs to reach them too.
    if (this._fingerprint() !== before || this._seekJumped) this.emit('change');
  }

  _fingerprint() {
    return [...this.zones.values()].map(st => [st.zone_id, st.zone_name, st.playing, st.session && st.session.album, st.track && st.track.track].join('\u0001')).join('\u0002');
  }

  // Close sessions whose zone has been idle longer than the gap.
  tick(now = new Date()) {
    const gapMs = this.opts.sessionGapMinutes * 60000;
    for (const [id, st] of this.zones) {
      this._accrue(st, now);
      if (st.session && st.playing) this._queueEarly(st, now);
      if (st.session && !st.playing && now - st.lastPlayedAt >= gapMs) {
        this._endSession(st);
        this.emit('change');
      }
      if (!st.session && !st.playing) this.zones.delete(id);
    }
  }

  // Finish everything (on shutdown).
  flush(now = new Date()) {
    for (const st of this.zones.values()) { this._accrue(st, now); this._endSession(st); }
    this.zones.clear();
  }

  _state(zone) {
    let st = this.zones.get(zone.zone_id);
    if (!st) {
      st = { zone_id: zone.zone_id, zone_name: zone.display_name, playing: false, lastAt: null, lastPlayedAt: null, track: null, session: null };
      this.zones.set(zone.zone_id, st);
    }
    st.zone_name = zone.display_name || st.zone_name;
    st.gone = false;
    return st;
  }

  _accrue(st, now) {
    if (st.playing && st.track && st.lastAt) {
      st.track.played += Math.max(0, (now - st.lastAt) / 1000);
      if (st.track.length) st.track.played = Math.min(st.track.played, st.track.length);
      st.lastPlayedAt = now;
    }
    st.lastAt = now;
  }

  _updateZone(zone, now) {
    const st = this._state(zone);
    const wasPlaying = st.playing;
    this._accrue(st, now);
    const info = nowPlayingInfo(zone);
    const playing = zone.state === 'playing' && !!info;

    const sameTrack = st.track && info && st.track.track === info.track && st.track.album === info.album && st.track.artist === info.artist;
    if (info && !sameTrack && (playing || st.track)) {
      // A different track is loaded: close the old one, then maybe the session.
      if (st.track) this._endTrack(st, now);
      let repeat = false;
      if (st.session && st.session.identity !== albumIdentity(info)) this._endSession(st);
      else if (st.session && this._isRestart(st.session, info)) { this._endSession(st); repeat = true; }
      if (!st.session) st.session = this._adoptSession(st, info) ||
        { identity: albumIdentity(info), album: info.album, image_key: info.image_key, started_at: now, tracks: [], repeat };
      st.track = { ...info, played: 0, started_at: now, start_seek: info.seek || 0 };
      // Tracks of this album played just before (say, before the app
      // restarted): shown and counted with the session from the start.
      const s = st.session;
      if (!s.tracks.length && !s.repeat && !s.folded && s.earlier === undefined) s.earlier = this._earlierTracks(st, { ...s, tracks: [st.track] });
      // A new track starts at its beginning unless Roon says otherwise; Roon
      // often sends the new track before its first seek update, and the old
      // track's position would otherwise carry over.
      st.seek = info.seek != null ? info.seek : 0; st.seekAt = now;
    } else if (!info && st.track) {
      this._endTrack(st, now);
    }
    st.playing = playing;
    if (playing) st.lastPlayedAt = now;
    if (st.track && info && info.seek != null) {
      const expected = st.seek == null ? null : st.seek + (wasPlaying && st.seekAt ? (now - st.seekAt) / 1000 : 0);
      if (expected != null && Math.abs(info.seek - expected) > 3) this._seekJumped = true;
      st.seek = info.seek; st.seekAt = now;
    }
    if (st.session) this._queueEarly(st, now);
  }

  // The album is starting over: its first track comes round again after a
  // full listen's worth of tracks has played.
  _isRestart(session, info) {
    if (!session.tracks.length || session.tracks[0].track !== info.track) return false;
    return this._check(session, session.tracks).ok;
  }

  // A zone that just disappeared (grouped or ungrouped in Roon) with this
  // album in progress: carry its session over to the new zone.
  _adoptSession(st, info) {
    for (const [id, other] of this.zones) {
      if (other === st || !other.gone || !other.session || other.session.identity !== albumIdentity(info)) continue;
      if (other.track) this._endTrack(other, other.lastAt);
      const s = other.session;
      other.session = null;
      this.zones.delete(id);
      this.log(`[tracker] "${s.album}" moved from ${other.zone_name} to ${st.zone_name}`);
      return s;
    }
    return null;
  }

  // Whether `tracks` begin the album again after a full listen in `before`
  // (track_plays rows of session `s`'s album).
  _startsOver(s, before, tracks) {
    if (!before.length || !tracks.length || before[0].track !== tracks[0].track) return false;
    return this._check(s, fromRows(before)).ok;
  }

  _since(s) { return new Date(s.started_at.getTime() - this.opts.continueHours * 3600000).toISOString(); }

  // The Roon listen this session continues, if any: same album, same zone,
  // ended within CONTINUE_HOURS before this session started, and this session
  // doesn't start the album over.
  _continuedListen(st, s, artist) {
    if (s.repeat) return null;
    const album = this.db.prepare('SELECT id FROM albums WHERE match_key = ? OR (roon_key IS NOT NULL AND roon_key = ?)')
      .get(matchKey(artist, s.album), s.image_key || '');
    if (!album) return null;
    const prev = this.db.prepare(`SELECT * FROM listens WHERE album_id = ? AND source = 'roon' AND zone_name IS ? AND ended_at >= ?
      ORDER BY ended_at DESC LIMIT 1`).get(album.id, st.zone_name, this._since(s));
    if (!prev) return null;
    const before = this.db.prepare('SELECT track, played_seconds, length_seconds FROM track_plays WHERE listen_id = ? ORDER BY started_at, id').all(prev.id);
    return this._startsOver(s, before, s.tracks) ? null : prev;
  }

  // Tracks of this album played in this zone shortly before the session, too
  // few to count by themselves (e.g. two tracks, then a long break).
  _earlierTracks(st, s) {
    const rows = this.db.prepare(`SELECT id AS row_id, track, artist, album, played_seconds, length_seconds, started_at, ended_at FROM track_plays
      WHERE listen_id IS NULL AND zone_name IS ? AND ended_at >= ? AND started_at < ? ORDER BY started_at, id`)
      .all(st.zone_name, this._since(s), s.tracks[0].started_at.toISOString());
    // Only the run of this album right before the session.
    let i = rows.length;
    while (i > 0 && normalize(rows[i - 1].album) === s.identity) i--;
    const run = rows.slice(i);
    // Picked up partway into the track the run stopped on (the app restarted
    // or was updated mid-track): the same play-through, not a fresh start.
    const resumed = run.length && s.tracks[0].start_seek >= RESUME_SECONDS && run[run.length - 1].track === s.tracks[0].track;
    if (resumed) return run.map(r => ({ ...r, played: r.played_seconds, length: r.length_seconds, started_at: new Date(r.started_at), ended_at: new Date(r.ended_at) }));
    if (this._startsOver(s, run, s.tracks) || (run.length && run[0].track === s.tracks[0].track)) return [];
    return run.map(r => ({ ...r, played: r.played_seconds, length: r.length_seconds, started_at: new Date(r.started_at), ended_at: new Date(r.ended_at) }));
  }

  _endTrack(st, now) {
    const t = st.track;
    st.track = null;
    if (!t || !st.session) return;
    t.ended_at = now;
    if (t.played < 1) return; // loaded but never played
    const r = this.db.prepare(`INSERT INTO track_plays (zone_id, zone_name, track, artist, album, image_key, length_seconds, played_seconds, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(st.zone_id, st.zone_name, t.track, t.artist, t.album, t.image_key,
      t.length ? Math.round(t.length) : null, Math.round(t.played), t.started_at.toISOString(), now.toISOString());
    t.row_id = r.lastInsertRowid;
    st.session.tracks.push(t);
  }

  _endSession(st) {
    if (st.track) this._endTrack(st, st.lastAt || new Date());
    const s = st.session;
    st.session = null;
    if (!s || s.tracks.length === 0) return null;
    let prev = null;
    if (s.saved) {
      prev = this.db.prepare('SELECT * FROM listens WHERE id = ?').get(s.saved);
      // Rejected or removed while it was still playing: don't bring it back.
      if (!prev) { this.log(`[tracker] ${st.zone_name}: "${s.album}" was removed while playing; not recorded`); return null; }
    } else prev = this._continuedListen(st, s, pickAlbumArtist(s.tracks));
    if (!prev && !s.repeat && !s.folded) s.tracks = [...this._earlierTracks(st, s), ...s.tracks];
    const check = this._check(s, s.tracks);
    const { played, counted } = check;
    const qualifies = check.ok;
    const first = s.tracks[0];
    const last = s.tracks[s.tracks.length - 1];
    const endedAt = (last.ended_at || st.lastPlayedAt || new Date()).toISOString();
    const link = this.db.prepare('UPDATE track_plays SET listen_id = ? WHERE id = ?');

    // Same play-through as a listen already recorded (an app restart, a long pause): extend it.
    if (prev) {
      const names = new Set(this.db.prepare('SELECT DISTINCT track FROM track_plays WHERE listen_id = ? AND played_seconds >= ?')
        .all(prev.id, this.opts.minTrackSeconds).map(r => r.track));
      for (const t of s.tracks) if (t.played >= this.opts.minTrackSeconds) names.add(t.track);
      const added = s.tracks.filter(t => !t.linked).reduce((a, t) => a + t.played - (t.played_before_save || 0), 0);
      this.db.prepare('UPDATE listens SET ended_at = ?, tracks_played = ?, played_seconds = ? WHERE id = ?')
        .run(endedAt, Math.max(names.size, prev.tracks_played || 0), Math.round((prev.played_seconds || 0) + added), prev.id);
      for (const t of s.tracks) if (t.row_id) link.run(prev.id, t.row_id);
      this.log(`[tracker] ${st.zone_name}: "${s.album}" continued the listen from ${prev.listened_at}`);
      this.emit('listen', { id: prev.id });
      return prev.id;
    }
    if (!qualifies) {
      this.log(`[tracker] ${st.zone_name}: "${s.album}" not counted (${counted} tracks, ${Math.round(played / 60)} min${describe(check)})`);
      return null;
    }
    const albumId = upsertAlbum(this.db, {
      title: s.album,
      artist: pickAlbumArtist(s.tracks),
      roon_key: s.image_key,
      artwork_url: s.image_key ? `/art/${encodeURIComponent(s.image_key)}` : null,
    });
    const listenId = insertListen(this.db, {
      album_id: albumId, source: 'roon', format: 'roon', status: 'pending', // waits for review
      listened_at: first.started_at.toISOString(),
      ended_at: endedAt,
      zone_name: st.zone_name, tracks_played: counted, played_seconds: Math.round(played),
    });
    for (const t of s.tracks) if (t.row_id) link.run(listenId, t.row_id);
    this.log(`[tracker] ${st.zone_name}: "${s.album}" added to the review queue (${counted} tracks, ${Math.round(played / 60)} min)`);
    const ev = { id: listenId, album: s.album, zone_name: st.zone_name };
    if (this.onPending) try { this.onPending(ev); } catch { /* ignore */ }
    this.emit('listen', ev);
    this.emit('pending', ev);
    return listenId;
  }

  // "Add to diary now" from the Now Playing page: put what's playing in a zone
  // straight into the diary (accepting it if it's already waiting for review).
  saveNow(zoneId, now = new Date()) {
    const st = this.zones.get(zoneId);
    if (!st || !st.session) return null;
    this._accrue(st, now);
    const s = st.session;
    const row = s.saved && this.db.prepare('SELECT id, status FROM listens WHERE id = ?').get(s.saved);
    if (row) {
      if (row.status !== 'accepted') { this.db.prepare("UPDATE listens SET status = 'accepted' WHERE id = ?").run(row.id); this.emit('listen', { id: row.id }); this.emit('change'); }
      return row.id;
    }
    const id = this._record(st, now, 'accepted');
    this.log(`[tracker] ${st.zone_name}: "${s.album}" added to the diary from Now Playing`);
    return id;
  }

  // As soon as a session is long enough to count, it goes into the review
  // queue (or continues the listen it belongs to); the rest of the play-through
  // keeps extending that entry.
  _queueEarly(st, now) {
    const s = st.session;
    if (!s || s.saved) return;
    const all = st.track ? [...s.tracks, st.track] : s.tracks;
    if (!all.length) return;
    if (!this._check(s, [...this._unfolded(s), ...all]).ok) return;
    const prev = this._continuedListen(st, { ...s, tracks: all }, pickAlbumArtist(all));
    if (prev) { s.saved = prev.id; this.emit('change'); return; } // tracks get added to it when the session ends
    const id = this._record(st, now, 'pending');
    this.log(`[tracker] ${st.zone_name}: "${s.album}" added to the review queue`);
    const ev = { id, album: s.album, zone_name: st.zone_name };
    if (this.onPending) try { this.onPending(ev); } catch { /* ignore */ }
    this.emit('pending', ev);
  }

  // Write the session so far as a listen with this status and remember it on
  // the session, so the end of the session extends it.
  _record(st, now, status) {
    const s = st.session;
    if (!s.repeat && !s.folded) { s.tracks = [...this._earlierTracks(st, { ...s, tracks: st.track ? [...s.tracks, st.track] : s.tracks }), ...s.tracks]; s.folded = true; }
    const all = st.track ? [...s.tracks, st.track] : s.tracks;
    const played = all.reduce((a, t) => a + t.played, 0);
    const counted = new Set(all.filter(t => t.played >= this.opts.minTrackSeconds).map(t => t.track)).size;
    const albumId = upsertAlbum(this.db, {
      title: s.album, artist: pickAlbumArtist(all), roon_key: s.image_key,
      artwork_url: s.image_key ? `/art/${encodeURIComponent(s.image_key)}` : null,
    });
    const id = insertListen(this.db, {
      album_id: albumId, source: 'roon', format: 'roon', status,
      listened_at: ((all[0] && all[0].started_at) || s.started_at).toISOString(), ended_at: now.toISOString(),
      zone_name: st.zone_name, tracks_played: counted, played_seconds: Math.round(played),
    });
    const link = this.db.prepare('UPDATE track_plays SET listen_id = ? WHERE id = ?');
    for (const t of s.tracks) { if (t.row_id) link.run(id, t.row_id); t.linked = true; }
    // The track playing now is recorded when it ends; count only what's still to come.
    if (st.track) st.track.played_before_save = st.track.played;
    s.saved = id;
    this.emit('listen', { id });
    this.emit('change');
    return id;
  }

  // Earlier tracks not yet folded into the session (see _earlierTracks).
  _unfolded(s) { return s.folded || s.repeat ? [] : (s.earlier || []); }

  // For the status endpoint: what's in progress right now. played_seconds is
  // actual playing time on the album so far (pauses excluded), as of `now`.
  current(now = new Date()) {
    return [...this.zones.values()].filter(st => st.session).map(st => {
      const earlier = this._unfolded(st.session);
      let all = [...earlier, ...st.session.tracks];
      let played = all.reduce((a, t) => a + t.played, 0);
      if (st.track) {
        let cur = st.track.played;
        if (st.playing && st.lastAt) cur += Math.max(0, (now - st.lastAt) / 1000);
        if (st.track.length) cur = Math.min(cur, st.track.length);
        played += cur;
        all = [...all, { ...st.track, played: cur }];
      }
      const check = this._check(st.session, all);
      const albumArtist = pickAlbumArtist(all);
      const t = st.track || st.session.tracks[st.session.tracks.length - 1];
      let seek = null;
      if (st.track && st.seek != null) {
        seek = st.seek + (st.playing && st.seekAt ? Math.max(0, (now - st.seekAt) / 1000) : 0);
        if (st.track.length) seek = Math.min(seek, st.track.length);
      }
      const known = this.db.prepare('SELECT id FROM albums WHERE match_key = ? OR (roon_key IS NOT NULL AND roon_key = ?)')
        .get(matchKey(albumArtist, st.session.album), st.session.image_key || '');
      return {
        zone_id: st.zone_id, zone_name: st.zone_name, album: st.session.album, playing: st.playing,
        album_artist: albumArtist,
        album_id: known ? known.id : null,
        track: t ? t.track : null, artist: t ? t.artist : null,
        image_key: (t && t.image_key) || st.session.image_key || null,
        track_length: t && t.length ? Math.round(t.length) : null,
        track_seek: seek == null ? null : Math.round(seek),
        tracks: new Set(all.map(x => x.track)).size,
        started_at: st.session.started_at.toISOString(),
        played_seconds: Math.round(played),
        // Whether it's already long enough to land in the review queue when it ends.
        will_count: check.ok,
        // How it's being counted: by (albumPercent, trackPercent, tracks,
        // minutes, or fallback when the album's length isn't known yet),
        // need (seconds or tracks), of (the album's seconds or tracks).
        counting: { by: check.by, need: check.need == null ? null : check.need, of: check.of == null ? null : check.of,
          heard: check.heard == null ? null : Math.round(check.heard), tracks_counted: check.counted },
        saved_listen_id: st.session.saved || null,
        saved_status: st.session.saved ? ((this.db.prepare('SELECT status FROM listens WHERE id = ?').get(st.session.saved) || {}).status || null) : null,
      };
    });
  }
}

function describe(c) {
  if (c.by === 'albumPercent') return `, ${Math.round(c.heard / 60)} of ${Math.round(c.need / 60)} min needed`;
  if (c.by === 'trackPercent') return `, ${c.need} of ${c.of} tracks needed`;
  return '';
}

module.exports = { ListenTracker, pickAlbumArtist, nowPlayingInfo, heardSeconds, DEFAULTS, COUNT_BY };
