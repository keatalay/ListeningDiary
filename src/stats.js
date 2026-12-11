'use strict';
// Summary statistics for the Stats page: totals and breakdowns of accepted
// listens, narrowed by a date range and the same filters as the diary.
//
// Dates: from/to are 'YYYY-MM-DD', inclusive, as calendar days on this
// machine. Date-only manual listens count on their own day; timestamped ones
// on their local day (same rule as listenMonths in db.js).

const LOCAL_DAY = "(CASE WHEN length(l.listened_at) = 10 THEN l.listened_at ELSE date(l.listened_at, 'localtime') END)";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// WHERE clauses and params for { from, to, format, genre, source }.
function statsWhere({ from = null, to = null, format = null, genre = null, source = null } = {}) {
  const p = {};
  const where = ["l.status = 'accepted'"];
  if (from && DAY_RE.test(from)) { p.from = from; where.push(`${LOCAL_DAY} >= @from`); }
  if (to && DAY_RE.test(to)) { p.to = to; where.push(`${LOCAL_DAY} <= @to`); }
  if (format) { p.format = String(format); where.push('l.format = @format'); }
  if (source === 'roon' || source === 'manual') { p.source = source; where.push('l.source = @source'); }
  if (genre) { p.genre = String(genre).toLowerCase(); where.push('EXISTS (SELECT 1 FROM json_each(a.genres) WHERE value = @genre)'); }
  return { where: where.join(' AND '), p };
}

// Bucket size for the listens-over-time chart: days for up to about two
// months, months up to ten years, then years.
function pickGrain(first, last) {
  if (!first || !last) return 'month';
  const days = (Date.parse(last) - Date.parse(first)) / 86400000;
  if (days <= 62) return 'day';
  if (days <= 366 * 10) return 'month';
  return 'year';
}

// Every bucket key from first to last day, so empty periods show as zero.
function buckets(grain, first, last) {
  const out = [];
  const [y0, m0, d0] = first.split('-').map(Number);
  const [y1, m1, d1] = last.split('-').map(Number);
  if (grain === 'year') for (let y = y0; y <= y1; y++) out.push(String(y));
  else if (grain === 'month') {
    for (let y = y0, m = m0; y < y1 || (y === y1 && m <= m1); m === 12 ? (y++, m = 1) : m++) out.push(`${y}-${String(m).padStart(2, '0')}`);
  } else {
    const end = Date.UTC(y1, m1 - 1, d1);
    for (let t = Date.UTC(y0, m0 - 1, d0); t <= end && out.length < 400; t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

function libraryStats(db, filters = {}) {
  const { where, p } = statsWhere(filters);
  const FROM = 'FROM listens l JOIN albums a ON a.id = l.album_id';
  const all = sql => db.prepare(sql).all(p);
  const one = sql => db.prepare(sql).get(p);

  const t = one(`SELECT COUNT(*) AS listens, COUNT(DISTINCT l.album_id) AS albums,
      COUNT(DISTINCT lower(a.artist)) AS artists, COUNT(DISTINCT ${LOCAL_DAY}) AS days,
      COALESCE(SUM(l.played_seconds), 0) AS roon_seconds, SUM(l.source = 'roon') AS roon_listens,
      MIN(${LOCAL_DAY}) AS first_day, MAX(${LOCAL_DAY}) AS last_day
    ${FROM} WHERE ${where}`);
  // Albums heard for the first time ever (in any listen) within this range.
  t.new_albums = one(`SELECT COUNT(*) AS n FROM (SELECT l.album_id ${FROM} WHERE ${where} GROUP BY l.album_id
      HAVING MIN(${LOCAL_DAY}) = (SELECT MIN(CASE WHEN length(x.listened_at) = 10 THEN x.listened_at ELSE date(x.listened_at, 'localtime') END)
        FROM listens x WHERE x.album_id = l.album_id AND x.status = 'accepted'))`).n;
  t.roon_listens = t.roon_listens || 0;

  // Over time: the chosen range, or the span of the data when open-ended.
  const first = (filters.from && DAY_RE.test(filters.from)) ? filters.from : t.first_day;
  // An open end runs to today when a start was chosen ("last 30 days"), else to the latest listen.
  const last = (filters.to && DAY_RE.test(filters.to)) ? filters.to
    : filters.from && t.last_day && t.last_day < localToday() ? localToday() : t.last_day;
  const grain = filters.grain && ['day', 'month', 'year'].includes(filters.grain) ? filters.grain : pickGrain(first, last);
  const keyExpr = grain === 'day' ? LOCAL_DAY : grain === 'month' ? `substr(${LOCAL_DAY}, 1, 7)` : `substr(${LOCAL_DAY}, 1, 4)`;
  const counts = new Map(all(`SELECT ${keyExpr} AS k, COUNT(*) AS n ${FROM} WHERE ${where} GROUP BY k`).map(r => [r.k, r.n]));
  const over_time = first && last && first <= last ? buckets(grain, first, last).map(k => ({ period: k, listens: counts.get(k) || 0 })) : [];

  const by_format = all(`SELECT COALESCE(l.format, l.source) AS format, COUNT(*) AS listens, COUNT(DISTINCT l.album_id) AS albums
    ${FROM} WHERE ${where} GROUP BY 1 ORDER BY listens DESC, format`);
  const by_source = all(`SELECT l.source, COUNT(*) AS listens ${FROM} WHERE ${where} GROUP BY 1 ORDER BY listens DESC`);

  // Genres: an album counts toward its top two (the tags shown in the diary),
  // so a listen is never spread over a long tail of minor genres.
  const by_genre = all(`SELECT g.value AS genre, COUNT(*) AS listens, COUNT(DISTINCT l.album_id) AS albums
    ${FROM}, json_each(a.genres) g WHERE ${where} AND a.genres IS NOT NULL AND g.key < 2
    GROUP BY g.value ORDER BY listens DESC, genre LIMIT 30`);
  const no_genre = one(`SELECT COUNT(*) AS n ${FROM} WHERE ${where} AND (a.genres IS NULL OR json_array_length(a.genres) = 0)`).n;

  const by_decade = all(`SELECT (a.year / 10) * 10 AS decade, COUNT(*) AS listens, COUNT(DISTINCT l.album_id) AS albums
    ${FROM} WHERE ${where} AND a.year IS NOT NULL AND a.year > 1000 GROUP BY 1 ORDER BY decade`);
  const no_year = one(`SELECT COUNT(*) AS n ${FROM} WHERE ${where} AND (a.year IS NULL OR a.year <= 1000)`).n;

  const wd = new Map(all(`SELECT CAST(strftime('%w', ${LOCAL_DAY}) AS INTEGER) AS d, COUNT(*) AS n ${FROM} WHERE ${where} GROUP BY d`).map(r => [r.d, r.n]));
  const by_weekday = [1, 2, 3, 4, 5, 6, 0].map(d => ({ weekday: d, listens: wd.get(d) || 0 }));
  // Time of day: only listens with a time (Roon, or manual ones entered with one).
  const hr = new Map(all(`SELECT CAST(strftime('%H', l.listened_at, 'localtime') AS INTEGER) AS h, COUNT(*) AS n ${FROM}
    WHERE ${where} AND length(l.listened_at) > 10 GROUP BY h`).map(r => [r.h, r.n]));
  const by_hour = Array.from({ length: 24 }, (_, h) => ({ hour: h, listens: hr.get(h) || 0 }));

  const top_artists = all(`SELECT MIN(a.artist) AS artist, COUNT(*) AS listens, COUNT(DISTINCT l.album_id) AS albums
    ${FROM} WHERE ${where} GROUP BY lower(a.artist) ORDER BY listens DESC, albums DESC, artist COLLATE NOCASE LIMIT 10`);
  const top_albums = all(`SELECT a.id, a.title, a.artist, a.year, a.artwork_url, COUNT(*) AS listens, MAX(l.listened_at) AS last_listened
    ${FROM} WHERE ${where} GROUP BY a.id ORDER BY listens DESC, last_listened DESC LIMIT 10`);

  return { filters: { from: p.from || null, to: p.to || null, format: p.format || null, genre: p.genre || null, source: p.source || null },
    totals: t, grain, over_time, by_format, by_source, by_genre, no_genre, by_decade, no_year, by_weekday, by_hour, top_artists, top_albums };
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

module.exports = { libraryStats, statsWhere, pickGrain, buckets, LOCAL_DAY };
