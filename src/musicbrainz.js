'use strict';
// Album lookup against MusicBrainz release groups (free, no API key; limit 1 req/s).
// MusicBrainz asks for an app name, version and a contact URL; anonymous-looking
// agents get throttled harder.
const UA = process.env.LD_USER_AGENT || `ListeningDiary/${require('../package.json').version} ( https://github.com/keatalay/ListeningDiary )`;
let queue = Promise.resolve();
let last = 0;

// GET a MusicBrainz web service path as JSON. Every caller in the app goes
// through here so together they stay under MusicBrainz's 1 request/second.
// MusicBrainz answers 503 when it's busy or we're over the rate limit, and
// connections sometimes drop: retry those a few times with growing pauses.
function mbGet(pathAndQuery, { fetchImpl = fetch, timeoutMs = 15000, retries = 3, retryDelayMs = 2000 } = {}) {
  const once = async () => {
    const wait = Math.max(0, last + 1100 - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    last = Date.now();
    const sep = pathAndQuery.includes('?') ? '&' : '?';
    const res = await fetchImpl(`https://musicbrainz.org/ws/2/${pathAndQuery}${sep}fmt=json`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return null;
    if (!res.ok) throw Object.assign(new Error(`MusicBrainz ${res.status}`), { retry: res.status === 503 || res.status === 429 || res.status >= 500 });
    return res.json();
  };
  const run = queue.then(async () => {
    for (let attempt = 0; ; attempt++) {
      try { return await once(); }
      catch (e) {
        const transient = e.retry || e.name === 'TimeoutError' || e.name === 'AbortError' || e instanceof TypeError; // TypeError: network failure in fetch
        if (!transient || attempt >= retries) throw e;
        await new Promise(r => setTimeout(r, retryDelayMs * 2 ** attempt));
      }
    }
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
