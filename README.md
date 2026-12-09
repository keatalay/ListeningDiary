# Listening Diary

A self-hosted diary of the albums you listen to. It runs as a Roon extension and
records an album listen automatically when you play an album in Roon, and you can
add listens by hand for vinyl, CDs, tapes and anything played outside Roon.

## Run it

With Docker (recommended, on any always-on Linux box or NAS on the same network as your Roon Core):

```sh
docker compose up -d --build
```

Without Docker (Node 20+ and git):

```sh
npm ci
npm start
```

Then:

1. In Roon, open **Settings > Extensions** and click **Enable** next to **Listening Diary**.
2. Open `http://<host>:8080` for the diary, and `http://<host>:8080/add` to add a listen by hand.

Data (the SQLite database and the Roon pairing token) lives in `./data`. Back up that folder.

If the app can't find your Core (common with Docker Desktop on Mac/Windows, where host
networking doesn't reach the LAN), set `ROON_CORE=<core-ip>:9330`.

## What counts as an album listen

Each Roon zone is followed separately and only time spent actually playing counts.
Consecutive tracks from the same album in a zone form a session; it ends when a track
from another album starts or after 30 minutes with nothing playing. A session is saved
as a listen if it played **3 or more tracks** (each for at least 30 seconds) **or 15+ minutes**
in total. Shuffled libraries, playlists and radio therefore don't create listens.

| Variable | Default | Meaning |
|---|---|---|
| `MIN_TRACKS` | 3 | Tracks from one album needed to count |
| `MIN_TRACK_SECONDS` | 30 | A track counts after this much play |
| `MIN_ALBUM_MINUTES` | 15 | Or this much total time on the album |
| `SESSION_GAP_MINUTES` | 30 | Idle time that closes a session |

Every track played is also logged in the `track_plays` table, so thresholds can be
tuned later against real history. A wrongly counted listen can be removed from the
diary page (hover, ×).

## Other settings

`PORT` (8080), `DB_PATH`, `ROON_CONFIG_DIR`, `ROON_DISABLED=1` (web UI only).

## Development

```sh
npm test
```

`src/db.js` owns the schema; add changes as `src/migrations/NNN_name.sql`, applied once in order.
Feature routes live in `src/routes/*.js` and are mounted automatically.
