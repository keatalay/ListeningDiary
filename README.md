# Listening Diary

A self-hosted diary of the albums you listen to. It runs as a Roon extension and
records an album listen automatically when you play an album in Roon, and you can
add listens by hand for vinyl, CDs, tapes and anything played outside Roon.

## Run it

You need Docker (Docker Desktop, Colima, or Docker on a Linux box/NAS) on a machine
on the same network as your Roon Core.

1. Find the IP address of the computer running Roon Server (your Core), for example
   from your router's device list, or in System Settings > Network on that computer.
2. Create your settings file and put that address in it:

   ```sh
   cp .env.example .env
   # edit .env:  ROON_CORE=192.168.1.50:9330
   ```

3. Start it:

   ```sh
   docker compose up -d --build
   docker compose logs -f     # should say "paired with core ..." after step 4
   ```

4. In Roon, open **Settings > Extensions** and click **Enable** next to **Listening Diary**.
5. Open http://localhost:8080 (or `http://<host>:8080` from another device) for the diary,
   and `/add` to add a listen by hand.

Data (the SQLite database and the Roon pairing token) lives in `./data`. Back up that folder.

**Linux host alternative:** on a Linux machine you can skip `ROON_CORE` and let the app
discover the Core by itself: in `docker-compose.yml` remove `ports:` and uncomment
`network_mode: host`. This doesn't work with Docker Desktop or Colima on a Mac, because
containers there run inside a VM that can't see your network's multicast traffic.

**Without Docker** (Node 20+, git, and on some platforms python3 + a C++ compiler):

```sh
npm ci
ROON_CORE=192.168.1.50:9330 npm start
```

**Port 9330** is the Roon extension port in Roon 2.x. If you run an old Roon 1.x Core, use 9100.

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

`ROON_CORE` (Core address; empty = auto-discovery), `PORT` (8080), `DB_PATH`, `ROON_CONFIG_DIR`, `ROON_DISABLED=1` (web UI only).

## Development

```sh
npm test
```

`src/db.js` owns the schema; add changes as `src/migrations/NNN_name.sql`, applied once in order.
Feature routes live in `src/routes/*.js` and are mounted automatically.
