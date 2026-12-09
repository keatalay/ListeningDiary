'use strict';
// Album lookup against MusicBrainz release groups (free, no API key; limit 1 req/s).
const UA = process.env.LD_USER_AGENT || 'ListeningDiary/0.1 ( self-hosted )';
let last = 0;

async function searchReleaseGroups(q, { limit = 8, fetchImpl = fetch } = {}) {
  const wait = Math.max(0, last + 1100 - Date.now());
  if (wait) await new Promise(r => setTimeout(r, wait));
  last = Date.now();
  const query = `${q} AND (primarytype:album OR primarytype:ep)`;
  const url = `https://musicbrainz.org/ws/2/release-group?fmt=json&limit=${limit}&query=${encodeURIComponent(query)}`;
  const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`MusicBrainz ${res.status}`);
  const body = await res.json();
  return (body['release-groups'] || []).map(rg => ({
    title: rg.title,
    artist: (rg['artist-credit'] || []).map(c => c.name + (c.joinphrase || '')).join('') || 'Unknown artist',
    year: rg['first-release-date'] ? parseInt(rg['first-release-date'].slice(0, 4), 10) || null : null,
    type: [rg['primary-type'], ...(rg['secondary-types'] || [])].filter(Boolean).join(' + '),
    musicbrainz_release_group_id: rg.id,
    artwork_url: `https://coverartarchive.org/release-group/${rg.id}/front-250`,
  }));
}

module.exports = { searchReleaseGroups };
