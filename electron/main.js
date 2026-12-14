'use strict';
// Mac menu bar app with two modes:
// - "server" (the Mac that keeps the diary, e.g. the home server): runs the diary
//   and Roon tracking in the background and announces itself on the network.
// - "client" (any other Mac): runs nothing itself and shows the diary of a
//   server found on the network, with the same window, menu and notifications.
// Either way the diary opens in its own window, and other devices can use a
// browser at http://<server>:8080.
const fs = require('fs');
const path = require('path');
const { app, Tray, Menu, shell, dialog, nativeImage, BrowserWindow, screen, nativeTheme, Notification } = require('electron');

// The app was called Listening Diary before v0.7.0. Keep using that data folder
// (diary database, Roon pairing, settings) when it exists, so the rename loses
// nothing. Must run before anything reads userData, the single-instance lock included.
{
  const legacy = path.join(app.getPath('appData'), 'Listening Diary');
  if (fs.existsSync(legacy)) app.setPath('userData', legacy);
}
// Diaries announce themselves as "Fermata on <Mac>" ("Listening Diary on <Mac>" before v0.7.0).
const DIARY_PREFIX = /^(Fermata|Listening Diary) on /;
if (!app.requestSingleInstanceLock()) { app.quit(); return; }

const dataDir = app.getPath('userData'); // ~/Library/Application Support/Listening Diary, or Fermata on new installs
const settingsFile = path.join(dataDir, 'settings.json');
const logFile = path.join(dataDir, 'fermata.log');

function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { return {}; }
}
function writeSettings(s) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2));
}

// Append to a log file the user can open from the menu, and rotate it at ~1 MB.
function log(...args) {
  const line = `${new Date().toISOString()} ${args.map(a => a instanceof Error ? a.stack : String(a)).join(' ')}\n`;
  process.stdout.write(line);
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1e6) fs.renameSync(logFile, logFile + '.1');
    fs.appendFileSync(logFile, line);
  } catch { /* ignore logging failures */ }
}

let tray = null;
let win = null;
let diary = null;   // server mode: result of startApp
let url = null;     // base URL of the diary being shown (local or remote)
let mode = null;    // 'server' | 'client'
let remote = null;  // client mode: { name, url }
// Client mode: listens added while the diary Mac can't be reached wait in
// outbox.json and are sent when it's back (src/outbox.js).
let outbox = null;
let offline = null; // { url, changed } of the local Add a Listen server
// Latest status, same shape in both modes: { reachable, roon, in_progress, pending_review }
let status = { reachable: false, roon: null, in_progress: [], pending_review: 0 };

function localStatus() {
  const db = require('../src/db');
  return {
    reachable: true,
    roon: diary.roon ? { paired: diary.roon.state.paired, core_name: diary.roon.state.core_name } : null,
    in_progress: diary.tracker.current(),
    pending_review: db.countPending(diary.db),
  };
}

// The window's pairing cookie, so the menu (and outbox) see what the window sees.
// base: the address in use, the home network one or the Tailscale one.
async function remoteHeaders(base = url) {
  const { session } = require('electron');
  let cookies = await session.defaultSession.cookies.get({ url: base, name: 'ld_device' });
  if (!cookies.length && base !== remote.url) {
    // Over Tailscale: the same pairing works, so carry it over from the home
    // network address instead of pairing again.
    const home = await session.defaultSession.cookies.get({ url: remote.url, name: 'ld_device' });
    if (home.length) {
      await session.defaultSession.cookies.set({ url: base, name: 'ld_device', value: home[0].value, httpOnly: true, secure: base.startsWith('https:'),
        sameSite: 'lax', expirationDate: home[0].expirationDate || (Date.now() / 1000 + 10 * 365 * 24 * 3600) }).catch(e => log('[app] cookie copy failed', e));
      cookies = home;
    }
  }
  return cookies.length ? { Cookie: `ld_device=${cookies[0].value}` } : {};
}

async function remoteStatus(base = remote.url) {
  try {
    const headers = await remoteHeaders(base);
    const r = await fetch(`${base}/api/status`, { headers, signal: AbortSignal.timeout(4000) });
    if (r.status === 401) return { reachable: true, unpaired: true, roon: null, in_progress: [], pending_review: 0 };
    if (!r.ok) throw new Error(r.statusText);
    const info = await fetch(`${base}/api/info`, { signal: AbortSignal.timeout(4000) }).then(x => x.json()).catch(() => ({}));
    return { reachable: true, ...(await r.json()), diaryVersion: info.version || null, tailscaleUrl: info.tailscale_url || null };
  } catch {
    return { ...status, reachable: false };
  }
}

// Words used across the app: the "diary Mac" keeps the diary (database, Roon
// tracking, Discogs account); other Macs and devices are "connected" to it.
function diaryMacName() { return remote ? remote.name.replace(DIARY_PREFIX, '') : 'this Mac'; }
function olderThan(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  return false;
}

function outboxLines() {
  if (!outbox) return [];
  const list = outbox.list();
  const refused = list.filter(e => e.error).length, waiting = list.length - refused;
  return [
    ...(waiting ? [`${waiting} ${waiting === 1 ? 'listen' : 'listens'} saved here, waiting for ${diaryMacName()}`] : []),
    ...(refused ? [`${refused} saved ${refused === 1 ? 'listen' : 'listens'} couldn't be added: see Add a Listen`] : []),
  ];
}

function statusLines() {
  const lines = [];
  if (mode === 'client') {
    if (!status.reachable) return [`Can't reach ${diaryMacName()}`, offline ? 'You can still add listens: they wait here until it’s back' : 'Make sure Fermata is running there', ...outboxLines()];
    if (status.unpaired) return [`Not paired with ${diaryMacName()} yet`, 'Choose “Pair This Mac…” and enter the code it shows', ...outboxLines()];
    lines.push(`Connected to the diary on ${diaryMacName()}${status.viaTailscale ? ' over Tailscale' : ''}`);
    if (status.diaryVersion && olderThan(status.diaryVersion, app.getVersion())) {
      lines.push(`${diaryMacName()} runs ${status.diaryVersion}: update it there to get what's new`);
    }
  } else if (!diary) {
    return ['Starting…'];
  } else {
    lines.push('This Mac keeps your diary');
  }
  const st = status.roon;
  if (!st) lines.push('Roon tracking is off');
  else if (st.paired) lines.push(`Connected to ${st.core_name}`);
  else lines.push('Waiting for Roon: enable “Fermata” in Roon > Settings > Extensions');
  for (const p of status.in_progress || []) lines.push(`${p.playing ? '▶' : '❚❚'} ${p.album} (${p.zone_name})`);
  return [...lines, ...outboxLines()];
}

let menuOpen = false;

function pending() { return status.pending_review || 0; }

function notifyPending(body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: 'Heard in Roon', body, silent: true });
  n.on('click', () => openWindow('/review'));
  n.show();
}

function relaunchWith(changes) {
  writeSettings({ ...readSettings(), ...changes });
  if (diary) { diary.stop(); diary = null; }
  app.relaunch();
  app.exit(0);
}

// Let the user pick a diary on the network. Returns the chosen {name,url}, 'here', or null.
async function chooseDiary({ found, intro, allowHere = true }) {
  if (!found.length) {
    await dialog.showMessageBox({ type: 'info', message: 'No other Fermata found', detail: 'Make sure Fermata is running on the other Mac and that both are on the same network.' });
    return null;
  }
  app.focus({ steal: true }); // menu bar apps have no window yet; bring the dialog to the front
  const buttons = [...found.map(f => `Use ${f.name.replace(DIARY_PREFIX, '')}`), ...(allowHere ? ['Keep a Separate Diary Here'] : []), 'Cancel'];
  const { response } = await dialog.showMessageBox({
    type: 'question', message: intro, buttons, defaultId: 0, cancelId: buttons.length - 1,
    detail: 'Using it shows that diary here, with the same Heard in Roon list and history. A separate diary on this Mac would also track Roon, so every listen would be recorded twice.',
  });
  if (response < found.length) return { name: found[response].name, url: found[response].url };
  if (allowHere && response === found.length) return 'here';
  return null;
}

function buildMenu() {
  const settings = readSettings();
  const openAtLogin = app.getLoginItemSettings().openAtLogin;
  const reachable = mode === 'server' ? !!url : status.reachable;
  const menu = Menu.buildFromTemplate([
    ...statusLines().map(label => ({ label: label.length > 70 ? label.slice(0, 69) + '…' : label, enabled: false })),
    { type: 'separator' },
    ...(pending() > 0 ? [{ label: `Heard in Roon (${pending()})…`, click: () => openWindow('/review') }] : []),
    ...((status.in_progress || []).length ? [{ label: 'Now Playing…', enabled: !!url && reachable, click: () => openWindow('/now-playing') }] : []),
    { label: 'Open Diary', enabled: !!url && reachable, click: () => openWindow('/') },
    { label: 'Add a Listen…', enabled: !!url && (reachable || !!offline), click: () => openWindow('/add') },
    { label: 'Settings…', enabled: !!url && reachable, click: () => openWindow('/settings') },
    { label: 'Discogs…', enabled: !!url && reachable, click: () => openWindow('/discogs') },
    ...(mode === 'client' && status.unpaired
      ? [{ label: 'Pair This Mac…', enabled: !!url, click: () => openWindow('/pair') }]
      : [{ label: mode === 'server' ? 'Pair a Device…' : 'Devices…', enabled: !!url && reachable, click: () => openWindow('/devices') }]),
    { type: 'separator' },
    { label: 'Start at Login', type: 'checkbox', checked: openAtLogin, click: item => app.setLoginItemSettings({ openAtLogin: item.checked }) },
    { label: 'Advanced', submenu: [
      { label: `Web address: ${url || '…'}`, enabled: false },
      { label: 'Open in Browser', enabled: !!url, click: () => shell.openExternal(url) },
      { type: 'separator' },
      ...(mode === 'server' ? [
        { label: settings.roonCore ? `Roon Core: ${settings.roonCore}` : 'Roon Core: found automatically', enabled: false },
        { label: 'Connect to a Diary on Another Mac…', click: async () => {
          const pick = await chooseDiary({ found: await discovery().browse(), intro: 'Use a Fermata from another Mac?', allowHere: false });
          if (pick && pick !== 'here') relaunchWith({ mode: 'client', remote: pick });
        } },
      ] : [
        { label: 'Connect to a Different Diary Mac…', click: async () => {
          const pick = await chooseDiary({ found: await discovery().browse(), intro: 'Which Fermata should this Mac use?', allowHere: false });
          if (pick && pick !== 'here') relaunchWith({ mode: 'client', remote: pick });
        } },
        { label: 'Make This Mac a Diary Mac…', click: async () => {
          const { response } = await dialog.showMessageBox({ type: 'warning', buttons: ['Run Here', 'Cancel'], cancelId: 1,
            message: 'Keep a separate diary on this Mac?', detail: `This Mac will keep its own diary and track Roon itself. It won't show the history from ${diaryMacName()}, and listens may be recorded twice.` });
          if (response === 0) relaunchWith({ mode: 'server' });
        } },
      ]),
      { type: 'separator' },
      ...(mode === 'server' ? [{ label: 'Open Data Folder', click: () => shell.openPath(dataDir) }] : []),
      { label: 'Open Log', click: () => shell.openPath(logFile) },
      { label: 'Edit Settings (restart to apply)', click: () => { if (!fs.existsSync(settingsFile)) writeSettings({ port: 8080, roonCore: '' }); shell.openPath(settingsFile); } },
    ] },
    { type: 'separator' },
    ...(updateReady ? updateMenuItems() : []),
    { label: `Fermata ${app.getVersion()}`, enabled: false },
    ...(updateReady ? [] : updateMenuItems()),
    { label: 'Quit Fermata', accelerator: 'Command+Q', click: () => app.quit() },
  ]);
  menu.on('menu-will-show', () => { menuOpen = true; });
  menu.on('menu-will-close', () => { menuOpen = false; });
  return menu;
}

function discovery() { return require('../src/discovery'); }

// ---- Auto-update ------------------------------------------------------------
// Only for Developer ID signed builds (macOS refuses to swap in an update
// otherwise). Checks GitHub Releases at launch and every 6 hours, downloads in
// the background, and offers "Restart to Update" in the menu.

let updateReady = null;   // version downloaded and ready to install
let updateStatus = null;  // short text for the menu while checking/downloading
let updater = null;

function updatesSupported() {
  return app.isPackaged && require('../package.json').ldSigned === true;
}

function setupUpdates() {
  if (!updatesSupported()) return;
  const { autoUpdater } = require('electron-updater');
  updater = autoUpdater;
  autoUpdater.logger = { info: m => log('[update]', m), warn: m => log('[update]', m), error: m => log('[update] error', m), debug: () => {} };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => { updateStatus = 'Checking for updates…'; refreshMenu(); });
  autoUpdater.on('update-not-available', () => { updateStatus = null; refreshMenu(); });
  autoUpdater.on('download-progress', p => { updateStatus = `Downloading update… ${Math.round(p.percent)}%`; refreshMenu(); });
  autoUpdater.on('error', e => { log('[update] failed', e); updateStatus = null; refreshMenu(); });
  autoUpdater.on('update-downloaded', info => {
    updateStatus = null;
    updateReady = info.version;
    refreshMenu();
    if (Notification.isSupported()) {
      const n = new Notification({ title: `Fermata ${info.version} is ready`, body: 'Restart to update. It also installs the next time the app quits.', silent: true });
      n.on('click', () => autoUpdater.quitAndInstall());
      n.show();
    }
  });
  const check = () => autoUpdater.checkForUpdates().catch(e => log('[update] check failed', e));
  setTimeout(check, 10000);
  setInterval(check, 6 * 60 * 60 * 1000).unref();
}

function updateMenuItems() {
  if (!updatesSupported()) return [];
  if (updateReady) return [{ label: `Restart to Update to ${updateReady}`, click: () => updater.quitAndInstall() }, { type: 'separator' }];
  if (updateStatus) return [{ label: updateStatus, enabled: false }];
  return [{ label: 'Check for Updates', click: () => updater.checkForUpdates().catch(e => log('[update] check failed', e)) }];
}

// Don't swap the menu out while it's open. The number next to the icon is the review queue.
function refreshMenu() {
  if (!tray) return;
  if (mode === 'server' && diary) { try { status = localStatus(); } catch (e) { log('[app] status failed', e); } }
  const n = pending();
  tray.setTitle(n > 0 ? String(n) : '');
  tray.setToolTip(n > 0 ? `Fermata: ${n} heard in Roon` : 'Fermata');
  if (!menuOpen) tray.setContextMenu(buildMenu());
}

// ---- App window -----------------------------------------------------------

function isOurUrl(u) {
  try {
    const o = new URL(u).origin;
    const ours = [url, remote && remote.url, remote && remote.tsUrl, offline && offline.url].filter(Boolean);
    return ours.some(b => o === new URL(b).origin);
  } catch { return false; }
}
// Connected Mac, diary Mac out of reach: Add a Listen comes from this Mac.
function useOffline(pathname) {
  return mode === 'client' && offline && (!status.reachable || status.unpaired) && /^\/add(\?|$)/.test(pathname);
}

// Discogs sign-in runs in a window of the app rather than the browser: Discogs
// then sends it back to the diary through the same connection the app already
// uses, so it works the same on the diary Mac and on connected Macs (a browser
// may not be allowed to reach the diary Mac on the local network).
function discogsSignIn(authorizeUrl) {
  const w = new BrowserWindow({ width: 560, height: 760, parent: win || undefined, title: 'Connect Discogs', backgroundColor: '#161617',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  w.webContents.setWindowOpenHandler(({ url: u }) => { shell.openExternal(u); return { action: 'deny' }; });
  w.webContents.on('did-navigate', (e, u) => {
    if (isOurUrl(u) && new URL(u).pathname === '/discogs/callback') setTimeout(() => { if (!w.isDestroyed()) w.close(); }, 1500);
  });
  w.loadURL(authorizeUrl);
}

function savedBounds() {
  const b = readSettings().windowBounds;
  if (!b) return { width: 900, height: 820 };
  // Ignore saved bounds that are no longer on any screen (e.g. a disconnected monitor).
  const visible = screen.getAllDisplays().some(d => {
    const a = d.workArea;
    return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y;
  });
  return visible ? b : { width: b.width, height: b.height };
}

function openWindow(pathname = '/') {
  if (!url) return;
  const target = (useOffline(pathname) ? offline.url : url) + pathname;
  if (win && !win.isDestroyed()) {
    if (win.webContents.getURL() !== target) win.loadURL(target);
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
    return;
  }
  win = new BrowserWindow({
    ...savedBounds(),
    minWidth: 420, minHeight: 400,
    title: 'Fermata',
    show: false,
    backgroundColor: '#161617', // dark, matching the pages, so there's no white flash
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  // Pages of the diary stay in the window; anything else (MusicBrainz, GitHub…) opens in the browser.
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (isOurUrl(u)) { win.loadURL(u); }
    else if (/^https:\/\/(www\.)?discogs\.com\/oauth\/authorize/.test(u)) discogsSignIn(u);
    else { shell.openExternal(u); }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, u) => { if (!isOurUrl(u)) { e.preventDefault(); shell.openExternal(u); } });

  win.once('ready-to-show', () => win.show());
  // Moved on to the offline Add a Listen: don't reload away from it when the diary Mac is back.
  win.webContents.on('did-navigate', (e, u) => { if (offline && u.startsWith(offline.url)) win.__offline = null; });
  win.webContents.on('did-fail-load', (e, code, desc, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: navigation aborted, not a failure
    const who = mode === 'client' ? remote.name : 'Fermata';
    const addAnyway = mode === 'client' && offline
      ? `<p><a href="${offline.url}/add" style="color:#e8805f">Add a listen anyway ›</a><br><span style="color:#9a9aa0;font-size:14px">It waits on this Mac and goes into your diary when ${diaryMacName()} is back.</span></p>` : '';
    const html = `<html><body style="background:#161617;color:#ececec;font:16px system-ui;padding:48px">
      <h2>Can't reach ${who}</h2><p style="color:#9a9aa0">Make sure Fermata is running there and that this Mac is on the same network.
      This window will reload when it's back.</p>${addAnyway}</body></html>`;
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    win.__offline = failedUrl;
  });
  const save = () => {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    writeSettings({ ...readSettings(), windowBounds: win.getBounds() });
  };
  win.on('resized', save);
  win.on('moved', save);
  win.on('close', save);
  win.on('closed', () => {
    win = null;
    // Back to a menu-bar-only app when the window is closed.
    if (process.platform === 'darwin' && app.dock) app.dock.hide();
  });

  if (process.platform === 'darwin' && app.dock) app.dock.show();
  win.loadURL(target);
}

function buildAppMenu() {
  // A standard menu so Cmd-C/V/A, Cmd-W, Cmd-R and friends work in the window.
  const nav = p => () => openWindow(p);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: [
      { role: 'about' }, { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
      { label: 'Quit Fermata', accelerator: 'Command+Q', click: () => app.quit() },
    ] },
    { label: 'File', submenu: [
      { label: 'Add a Listen…', accelerator: 'CmdOrCtrl+N', click: nav('/add') },
      { type: 'separator' },
      { role: 'close' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { label: 'Diary', accelerator: 'CmdOrCtrl+1', click: nav('/') },
      { label: 'Heard in Roon', accelerator: 'CmdOrCtrl+2', click: nav('/review') },
      { label: 'Add a Listen', accelerator: 'CmdOrCtrl+3', click: nav('/add') },
      { label: 'Albums', accelerator: 'CmdOrCtrl+4', click: nav('/albums') },
      { label: 'Now Playing', accelerator: 'CmdOrCtrl+5', click: nav('/now-playing') },
      { label: 'Devices', click: nav('/devices') },
      { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: nav('/settings') },
      { type: 'separator' },
      { role: 'reload' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
      { role: 'togglefullscreen' },
    ] },
    { label: 'History', submenu: [
      { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => win && win.webContents.navigationHistory.canGoBack() && win.webContents.navigationHistory.goBack() },
      { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => win && win.webContents.navigationHistory.canGoForward() && win.webContents.navigationHistory.goForward() },
    ] },
    { role: 'windowMenu' },
  ]));
}

async function startServer(settings) {
  mode = 'server';
  try {
    // Keep the Discogs sign-in encrypted with the macOS Keychain.
    const { safeStorage } = require('electron');
    require('../src/discogs').setCipher({
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: str => safeStorage.encryptString(str).toString('base64'),
      decrypt: b64 => safeStorage.decryptString(Buffer.from(b64, 'base64')),
    });
    const { startApp } = require('../src/app');
    diary = await startApp({ dataDir, port: settings.port || 8080, roonCore: settings.roonCore || '', log });
    url = `http://localhost:${diary.port}`;
    // A Roon listen just landed in the review queue: update the count and notify.
    diary.tracker.onPending = ({ album, zone_name }) => {
      refreshMenu();
      notifyPending(`${album}${zone_name ? ` · ${zone_name}` : ''}`);
    };
  } catch (e) {
    log('[app] failed to start', e);
    const msg = e.code === 'EADDRINUSE'
      ? `Port ${settings.port || 8080} is already in use by another app.\n\nChoose “Edit Settings” from the menu bar icon, change "port" (for example to 8090), then quit and reopen Fermata.`
      : `${e.message}\n\nSee the log in ${logFile}.`;
    dialog.showErrorBox('Fermata could not start', msg);
  }
}

// Offline mode for this connected Mac (src/outbox.js).
async function startOffline() {
  try {
    const ob = require('../src/outbox');
    outbox = ob.createOutbox(path.join(dataDir, 'outbox.json'), { onChange: () => { if (offline) offline.changed(); refreshMenu(); } });
    const srv = ob.createOfflineServer({
      outbox, cacheFile: path.join(dataDir, 'offline-albums.json'), log,
      state: () => ({ diary: diaryMacName(), reachable: status.reachable && !status.unpaired, diaryUrl: url }),
    });
    const { url: u } = await srv.listen(0);
    offline = { url: u, changed: srv.changed };
    log(`[outbox] offline Add a Listen at ${u}; ${outbox.count()} waiting`);
  } catch (e) { log('[outbox] could not start', e); }
}

let syncing = false, cacheAt = 0;
const CACHE_EVERY_MS = 30 * 60 * 1000;
// The diary Mac is reachable: send what waited, and keep the copy of its albums fresh.
async function whileConnected() {
  if (!outbox || syncing) return;
  syncing = true;
  try {
    const ob = require('../src/outbox');
    const headers = await remoteHeaders();
    if (outbox.list().some(e => !e.error)) {
      const r = await ob.syncOutbox(outbox, { baseUrl: url, headers, log });
      if (r.sent) {
        log(`[outbox] added ${r.sent} to the diary`);
        if (Notification.isSupported()) {
          const n = new Notification({ title: 'Added to your diary', body: `${r.sent === 1 ? 'The listen' : `${r.sent} listens`} you saved while ${diaryMacName()} was out of reach ${r.sent === 1 ? 'is' : 'are'} in your diary now.`, silent: true });
          n.on('click', () => openWindow('/'));
          n.show();
        }
      }
    }
    if (Date.now() - cacheAt > CACHE_EVERY_MS) {
      const n = await ob.refreshCache(path.join(dataDir, 'offline-albums.json'), { baseUrl: url, headers });
      cacheAt = Date.now();
      log(`[outbox] kept ${n} albums for searching offline`);
    }
  } catch (e) { log('[outbox] sync failed', e); }
  finally { syncing = false; }
}

async function startClient(settings) {
  mode = 'client';
  remote = settings.remote;
  url = remote.url;
  log(`[app] using ${remote.name} at ${remote.url}`);
  await startOffline();
  let failures = 0;
  const poll = async () => {
    const before = status;
    const was = url;
    status = await remoteStatus(remote.url);
    if (status.reachable) {
      url = remote.url;
      // Remember the diary's Tailscale address, for when the home network one doesn't answer.
      if (status.tailscaleUrl !== (remote.tsUrl || null)) { remote = { ...remote, tsUrl: status.tailscaleUrl || undefined }; writeSettings({ ...readSettings(), remote }); }
    } else if (remote.tsUrl) {
      // Away from home: the same diary over Tailscale, when this Mac is on it.
      const viaTs = await remoteStatus(remote.tsUrl);
      if (viaTs.reachable) { status = { ...viaTs, viaTailscale: true }; url = remote.tsUrl; }
    }
    if (url !== was) {
      log(`[app] using ${url}`);
      // Keep the window on the same page at the new address.
      if (win && !win.isDestroyed()) {
        const cur = win.webContents.getURL();
        if (cur.startsWith(was)) win.loadURL(url + cur.slice(was.length));
        else if (win.__offline && win.__offline.startsWith(was)) win.__offline = url + win.__offline.slice(was.length);
      }
    }
    if (!status.reachable && ++failures >= 2) {
      // The server's address may have changed: look it up again by name.
      const again = (await discovery().browse({ timeoutMs: 2500 })).find(f => f.name.replace(DIARY_PREFIX, '') === remote.name.replace(DIARY_PREFIX, ''));
      if (again && again.url !== remote.url) {
        log(`[app] ${remote.name} moved to ${again.url}`);
        remote = { ...remote, url: again.url };
        url = remote.url;
        writeSettings({ ...readSettings(), remote });
        status = await remoteStatus(remote.url);
      }
    }
    if (status.reachable) {
      failures = 0;
      if (before.reachable && status.pending_review > (before.pending_review || 0)) {
        const k = status.pending_review - before.pending_review;
        notifyPending(k === 1 ? 'A new album is waiting in Heard in Roon' : `${k} new albums are waiting in Heard in Roon`);
      }
      if (!status.unpaired) whileConnected();
      // Back online: reload the window if it was showing the offline page.
      if (win && !win.isDestroyed() && win.__offline) {
        const u = win.__offline; win.__offline = null;
        win.loadURL(u.startsWith(url) ? u : u.startsWith(remote.url) ? url + u.slice(remote.url.length) : url + '/');
      }
    }
    refreshMenu();
    setTimeout(poll, status.reachable ? 5000 : 15000);
  };
  await poll();
}

async function start() {
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  // Always dark: the pages switch to their dark palette via prefers-color-scheme,
  // and the window frame and menus follow too.
  nativeTheme.themeSource = 'dark';
  buildAppMenu();
  setupUpdates();

  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Fermata');
  refreshMenu();

  let settings = readSettings();
  const firstRun = !settings.firstRunDone;
  if (!settings.mode) {
    // Existing installs (from before client mode) keep running their own diary.
    let chosen = 'server';
    if (firstRun) {
      // First launch: if a diary already runs elsewhere on the network, offer to use it.
      const found = await discovery().browse({ timeoutMs: 3000 });
      if (found.length) {
        const pick = await chooseDiary({ found, intro: found.length === 1 ? `${found[0].name} found on your network. Use it on this Mac?` : 'Fermata is running on other Macs on your network. Use one of them here?' });
        if (pick && pick !== 'here') { chosen = 'client'; settings.remote = pick; }
      }
      // The Mac that keeps the diary should start at login; a client doesn't need to.
      if (app.isPackaged && chosen === 'server') app.setLoginItemSettings({ openAtLogin: true });
    }
    settings = { port: 8080, roonCore: '', ...settings, mode: chosen, firstRunDone: true };
    writeSettings(settings);
  }

  if (settings.mode === 'client' && settings.remote && settings.remote.url) await startClient(settings);
  else await startServer(settings);

  refreshMenu();

  // This Mac runs its own diary but has nothing in it, while another Mac on the
  // network has one (typically: the app was installed here before that Mac was
  // set up, or before v0.3). Offer once to use that one instead.
  if (mode === 'server' && diary && !readSettings().remoteOffered) {
    const empty = diary.db.prepare('SELECT COUNT(*) AS n FROM listens').get().n === 0;
    if (empty) {
      const found = await discovery().browse({ timeoutMs: 3000 });
      if (found.length) {
        writeSettings({ ...readSettings(), remoteOffered: true });
        const pick = await chooseDiary({ found, intro: `This Mac's diary is empty, but ${found.length === 1 ? found[0].name : 'Fermata on another Mac'} is on your network. Use it here?` });
        if (pick && pick !== 'here') return relaunchWith({ mode: 'client', remote: pick });
      }
    }
  }

  if (firstRun && url) openWindow('/');

  // Keep the status lines fresh while the app runs (server mode; client mode polls itself).
  setInterval(() => { if (mode === 'server') refreshMenu(); }, 5000).unref();
}

app.on('second-instance', () => openWindow('/'));
// Opening the app again from Finder/Spotlight/Dock while it runs shows the window.
app.on('activate', () => openWindow('/'));
app.on('window-all-closed', e => e.preventDefault()); // there are no windows; stay running
app.on('before-quit', () => { if (diary) { log('[app] quitting'); diary.stop(); diary = null; } });
app.whenReady().then(start);
