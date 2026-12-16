# Fermata

Fermata (formerly Listening Diary) is a self-hosted diary of the albums you listen to. It runs as a Roon extension and
records an album listen automatically when you play an album in Roon, and you can
add listens by hand for vinyl, CDs, tapes and anything played outside Roon.

Website and docs: [fermata.am](https://fermata.am)

## Install on a Mac (recommended)

1. Download `Fermata-<version>-arm64.dmg` (Apple Silicon) or `Fermata-<version>-x64.dmg` (Intel) from the
   [Releases page](../../releases), or from the latest run on the Actions tab (Artifacts).
2. Open the .dmg and drag **Fermata** to Applications.
3. Open it. Releases built with Apple signing set up (see [docs/apple-signing.md](docs/apple-signing.md))
   open normally and update themselves. Unsigned builds are blocked the first time: open
   **System Settings > Privacy & Security**, scroll down and click **Open Anyway**.
4. If macOS asks whether Fermata may find devices on your local network, click **Allow**
   (that's how it finds your Roon Core).
5. In Roon, open **Settings > Extensions** and click **Enable** next to **Fermata**.

A record icon appears in the menu bar. From there: **Open Diary** and **Add a Listen…** open
the diary in its own window, **Start at Login** (on by default), and **Advanced** for the data
folder, log and settings. While the window is open the app also shows in the Dock and Cmd-Tab;
closing the window leaves it running in the menu bar. Shortcuts: ⌘1 diary, ⌘2 Heard in Roon, ⌘3 / ⌘N add a listen.

**Review queue.** Roon can't tell which household member is listening, so albums detected in
Roon don't go straight into the diary. They wait under **To review** (the number next to the
menu bar icon, plus a notification). **Accept** puts a listen in the diary; **Reject** deletes it.
Listens you add by hand skip the queue.

Other devices on your network can still open the diary in a browser at `http://<mac-name>.local:8080`
(or `http://<mac-ip>:8080`).

### Using the diary from your other Macs

Two words describe the setup:

- The **diary Mac** keeps the diary: the database, Roon tracking and the Discogs connection. It's
  usually an always-on Mac such as a Mac mini. It doesn't have to be the Mac running Roon Core;
  it finds the Core on the network.
- **Connected Macs** (and phones or browsers) open the diary Mac's diary after pairing once. They
  track nothing themselves; their window, menu bar status, Heard in Roon count and notifications
  all come from the diary Mac.

Everything in the diary's window works the same from any of them, including connecting Discogs.
What's tied to one Mac is that Mac's own app: its settings, log, start at login and updates. The
diary's pages come from the diary Mac, so **update the diary Mac first** to see new features; a
connected Mac's menu says when the diary Mac is behind.

Install the app on the diary Mac first. Then install it on any other Mac: on first launch it finds
that diary on your network and offers to connect to it. Switch later under **Advanced > Connect to
a Different Diary Mac…** or **Make This Mac a Diary Mac…**.

If the other Mac can't find it (e.g. a different subnet), choose **Advanced > Edit Settings** and set
`"mode": "client"` and `"remote": { "name": "Mac mini", "url": "http://192.168.1.20:8080" }`, then
quit and reopen.

**Away from home:** a connected Mac that can't reach the diary Mac still opens **Add a Listen**
(served by the app itself from `src/outbox.js`). Search covers a copy of the diary's albums plus
Discogs/MusicBrainz; listens wait in `outbox.json` in the app's data folder and are sent when the
diary Mac is reachable again. Each carries a `client_id`, so a resend never adds it twice.

### Troubleshooting network access

- **Firefox/Chrome on another Mac shows “Unable to connect” but Safari works:** macOS needs to let that
  browser reach your local network. On that Mac: System Settings > Privacy & Security > **Local Network**,
  turn the browser on, then quit and reopen it.
- Same for Fermata itself: if it can't find your Roon Core or the diary on another Mac, check
  that it's switched on in that Local Network list.

Your data lives in `~/Library/Application Support/Fermata/` (back it up, Time Machine does). Macs that ran
the app before it was renamed keep using `~/Library/Application Support/Listening Diary/`.

### Finding your Roon Core

The app finds the Core automatically. Only if it doesn't (for example, the Core is on another
subnet), choose **Advanced > Edit Settings**, set `"roonCore": "<core-ip>:9330"`, then quit and reopen.

### Settings file

`settings.json` in the data folder: `port` (default 8080) and `roonCore` (empty = find automatically).

## Run without the Mac app

**Node directly** (Node 20+, git; macOS needs Xcode command line tools):

```sh
npm ci
npm start                      # finds the Core automatically
# ROON_CORE=192.168.1.50:9330 npm start   # or point it at the Core
```

**Docker** (NAS, Raspberry Pi, Linux server; also the way to go with a Roon Nucleus or ROCK,
which can't run extensions themselves). A ready-made image for Intel and 64-bit ARM:

```sh
docker run -d --name fermata --restart unless-stopped \
  --network host -v fermata-data:/data \
  ghcr.io/keatalay/fermata:latest
docker exec fermata node src/pair-cli.js   # pairing code for your browser
```

Then enable Fermata in Roon under Settings > Extensions and open `http://<host>:8080`.
Host networking lets it discover the Core. Where that isn't available (Docker Desktop or
Colima on a Mac), use `-p 8080:8080 -e ROON_CORE=<core-ip>:9330` instead of `--network host`.
To build the image yourself, use `docker compose up -d --build` with `docker-compose.yml`.

**Port 9330** is the Roon extension port in Roon 2.x. For an old Roon 1.x Core, use 9100.

## Using the diary

- **Diary**: every listen, newest first, grouped by month and day. Scroll to load older
  listens; jump to any year or month from the timeline on the right (or "Jump to…" in a
  narrow window); search by artist or album and filter by format. Pages update by
  themselves when a listen is added, accepted or removed anywhere.
- **Now Playing**: the card at the top of the diary opens a page with the album cover,
  the current track and its position, and the album's release details, track list and
  credits from MusicBrainz.
- **Albums**: everything you've listened to, by most recent, most played, artist or title.
  Click any album (here or in the diary) for its page: every listen of it with format,
  time, Roon zone, tracks heard and notes, plus the MusicBrainz details.
- **Heard in Roon** and **Add a Listen** as before. Each listen has its own page (click it on
  the album page) where notes can be added, including to listens recorded from Roon.
  Photos can be added to a listen too (listen page or Add a Listen); they are resized in
  the browser, stored in the data folder under `photos/`, and shown as thumbnails in the diary.
- MusicBrainz details are fetched in the background as soon as an album plays or a
  listen is saved, plus a slow sweep through the library, and kept in the database. Busy
  or failed lookups are retried later (1 min, 5 min, 30 min, 2 h, 6 h). `PREFETCH=0` turns
  the background fetching off (also a switch on the Settings page).
- **Settings** (`/settings`): listen-counting thresholds, checking off heard tracks on album
  pages (off by default) and background lookups. Stored in the diary's `settings` table, so
  every device shares them. Album pages also let you star tracks (`track_stars`).

## Discogs

With a Discogs key in the build, **Add a Listen** searches Discogs and lets you pick the
exact pressing (filtered by the format you choose). Album pages link to Discogs, and after
**Connect Discogs** (menu bar icon > Discogs…) you can add a pressing to your Discogs
collection or wantlist from an album or listen page.

The key comes from registering the app once at https://www.discogs.com/settings/developers
("Create an application"). Put its Consumer Key and Consumer Secret in the GitHub secrets
`DISCOGS_KEY` and `DISCOGS_SECRET`; CI writes them to `build/discogs.json` inside the app.
When running from source, set the same names as environment variables. Without a key the app
uses MusicBrainz for search and hides the Discogs features.

This application uses Discogs’ API but is not affiliated with, sponsored or endorsed by
Discogs. ‘Discogs’ is a trademark of Zink Media, LLC.

## What counts as an album listen

Each Roon zone is followed separately and only time spent actually playing counts.
Consecutive tracks from the same album in a zone form a session; it ends when a track
from another album starts or after 30 minutes with nothing playing. A session is saved
as a listen if it played **3 or more tracks** (each for at least 30 seconds) **or 15+ minutes**
in total. Shuffled libraries, playlists and radio therefore don't create listens.
A listen lands in Heard in Roon as soon as it qualifies, and keeps updating while the album plays.

One play-through is one listen, even with long breaks: picking the album up again in the
same zone within 6 hours (after dinner, after a restart) continues the same listen, and a
couple of tracks played before a break are added to it. Playing the album again from its
first track after a full listen is a new listen (shown as ×2 in the diary). Grouping or
ungrouping zones in Roon mid-album doesn't split it.

These are also on the Settings page; a value saved there wins over the environment variable.

| Variable | Default | Meaning |
|---|---|---|
| `COUNT_BY` | albumPercent | What counts as a listen: `albumPercent`, `trackPercent`, `tracks` or `minutes` |
| `ALBUM_PERCENT` | 75 | Share of the album's running time to hear (`albumPercent`) |
| `TRACK_PERCENT` | 75 | Share of the album's tracks to play (`trackPercent`) |
| `MIN_TRACKS` | 3 | Tracks from one album needed to count (`tracks`, and the percentage modes until the album's length is known) |
| `MIN_TRACK_SECONDS` | 30 | A track counts after this much play |
| `MIN_ALBUM_MINUTES` | 15 | Minutes on the album needed (`minutes`; with the percentage modes, "or this much" until the album is known) |
| `SESSION_GAP_MINUTES` | 30 | Idle time that closes a session |
| `CONTINUE_HOURS` | 6 | How long after a break the same album still continues the listen |

Every track played is also logged in the `track_plays` table, so thresholds can be
tuned later against real history. A wrongly counted listen can be removed on its
album's page.

## Other devices on your network

The Mac that keeps the diary can always open it. Any other computer, phone or browser on
your network pairs once: on the diary's Mac, choose **Pair a Device…** from the menu bar icon
to show a 6-digit code, then enter it on the other device when it asks. A code lasts 10
minutes and works once. Paired devices are listed on the same page, where you can remove one.

Without the Mac app (Docker or `npm start`), get a code with `npm run pair`
(`docker exec <container> node src/pair-cli.js`). `PAIRING=off` turns pairing off and
leaves the diary open to everyone on the network, as before v0.6.3.

### From anywhere, with Tailscale

With [Tailscale](https://tailscale.com) on the diary Mac and your devices (same account), the
Devices page offers **Turn On Tailscale Access**, which runs
`tailscale serve --bg --https=443 http://127.0.0.1:<port>` (tailnet only, never Funnel). The diary
is then at `https://<mac>.<tailnet>.ts.net` with a real certificate: phones skip the certificate
install, and connected Macs switch to that address by themselves when the home network one doesn't
answer. Requests through Serve come from 127.0.0.1 but carry Tailscale's headers, so those devices
still pair (`src/tailscale.js`, `src/pairing.js`). `TAILSCALE_CLI` overrides where the `tailscale`
command is looked for.

### Phones: home screen app that works offline

The diary is also served over HTTPS on port 8443 with a certificate the diary Mac makes itself
(its own certificate authority in `<data folder>/https/`, covering `<name>.local` and its LAN
addresses). Phones only allow offline web apps over HTTPS. Open **Devices** on the diary Mac and
scan the QR code with the phone: `/phone` walks through installing the certificate
(`/fermata.mobileconfig` for iPhone and iPad, `/fermata-ca.crt` for Android), trusting it,
pairing at `https://<name>.local:8443`, and **Add to Home Screen**. A service worker
(`public/sw.js`) then opens Add a Listen when the diary can't be reached and keeps listens on the
phone until it can.

## Other settings

`ROON_CORE` (Core address; empty = auto-discovery), `PORT` (8080), `DB_PATH`, `ROON_CONFIG_DIR`, `ROON_DISABLED=1` (web UI only), `PAIRING=off`,
`HTTPS_PORT` (8443; `off` disables HTTPS), `HTTPS_HOSTS` (extra names/addresses for the certificate, e.g. in Docker).

## Development

```sh
npm test          # tests
npm run app       # run the menu bar app from source
npm run dist:mac  # build the .dmg locally (on a Mac)
```

Signing, notarization and auto-update: [docs/apple-signing.md](docs/apple-signing.md).

Releases: the "Mac app" GitHub Actions workflow builds both .dmg files on every push to main.
To publish a release, bump `version` in package.json and push to main; the workflow creates
release `v<version>` with the .dmg files attached.

`src/db.js` owns the schema; add changes as `src/migrations/NNN_name.sql`, applied once in order.
Feature routes live in `src/routes/*.js` and are mounted automatically.

## License

MIT. See [LICENSE](LICENSE).
