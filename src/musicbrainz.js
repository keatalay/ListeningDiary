'use strict';
// Album lookup against MusicBrainz release groups (free, no API key; limit 1 req/s).
const UA = process.env.LD_USER_AGENT || 'ListeningDiary/0.1 ( self-hosted )';
let queue = Promise.resolve();
let last = 0;

// GET a MusicBrainz web service path as JSON. Every caller in the app goes
// through here so together they stay under MusicBrainz's 1 request/second.
function mbGet(pathAndQuery, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const run = queue.then(async () => {
    const wait = Math.max(0, last + 1100 - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    last = Date.now();
    const sep = pathAndQuery.includes('?') ? '&' : '?';
    const res = await fetchImpl(`https://musicbrainz.org/ws/2/${pathAndQuery}${sep}fmt=json`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`MusicBrainz ${res.status}`);
    return res.json();
  });
  queue = run.catch(() => {});
  return run;
}

async function searchReleaseGroups(q, { limit = 8, fetchImpl = fetch } = {}) {
  const query = `${q} AND (primarytype:album OR primarytype:ep)`;
  const body = await mbGet(`release-group?limit=${limit}&query=${encodeURIComponent(query)}`, { fetchImpl });
  if (!body) throw new Error('MusicBrainz 404');
  return (body['release-groups'] || []).map(rg => ({
    title: rg.title,
    artist: (rg['artist-credit'] || []).map(c => c.name + (c.joinphrase || '')).join('') || 'Unknown artist',
    year: rg['first-release-date'] ? parseInt(rg['first-release-date'].slice(0, 4), 10) || null : null,
    type: [rg['primary-type'], ...(rg['secondary-types'] || [])].filter(Boolean).join(' + '),
    musicbrainz_release_group_id: rg.id,
    artwork_url: `https://coverartarchive.org/release-group/${rg.id}/front-250`,
  }));
}

module.exports = { searchReleaseGroups, mbGet };
