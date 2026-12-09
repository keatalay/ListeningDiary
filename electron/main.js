'use strict';
// Mac menu bar app: runs the Listening Diary server in the background, puts a
// record icon in the menu bar, and shows the diary in its own app window.
// The server also stays reachable from other devices' browsers on the network.
const fs = require('fs');
const path = require('path');
const { app, Tray, Menu, shell, dialog, nativeImage, BrowserWindow, screen, nativeTheme, Notification } = require('electron');

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

const dataDir = app.getPath('userData'); // ~/Library/Application Support/Listening Diary
const settingsFile = path.join(dataDir, 'settings.json');
const logFile = path.join(dataDir, 'listeningdiary.log');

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
let diary = null; // result of startApp
let url = null;

function statusLines() {
  if (!diary) return ['Starting…'];
  const st = diary.roon && diary.roon.state;
  const lines = [];
  if (!st) lines.push('Roon tracking is off');
  else if (st.paired) lines.push(`Connected to ${st.core_name}`);
  else lines.push('Waiting for Roon: enable “Listening Diary” in Roon > Settings > Extensions');
  for (const p of diary.tracker.current()) lines.push(`${p.playing ? '▶' : '❚❚'} ${p.album} (${p.zone_name})`);
  return lines;
}

let menuOpen = false;

function pending() {
  try { return diary ? require('../src/db').countPending(diary.db) : 0; } catch { return 0; }
}

function buildMenu() {
  const settings = readSettings();
  const openAtLogin = app.getLoginItemSettings().openAtLogin;
  const menu = Menu.buildFromTemplate([
    ...statusLines().map(label => ({ label: label.length > 70 ? label.slice(0, 69) + '…' : label, enabled: false })),
    { type: 'separator' },
    ...(pending() > 0 ? [{ label: `Review ${pending()} Listen${pending() === 1 ? '' : 's'}…`, click: () => openWindow('/review') }] : []),
    { label: 'Open Diary', enabled: !!url, click: () => openWindow('/') },
    { label: 'Add a Listen…', enabled: !!url, click: () => openWindow('/add') },
    { type: 'separator' },
    { label: 'Start at Login', type: 'checkbox', checked: openAtLogin, click: item => app.setLoginItemSettings({ openAtLogin: item.checked }) },
    { label: 'Advanced', submenu: [
      { label: `Web address: ${url || '…'}`, enabled: false },
      { label: 'Open in Browser', enabled: !!url, click: () => shell.openExternal(url) },
      { label: settings.roonCore ? `Roon Core: ${settings.roonCore}` : 'Roon Core: found automatically', enabled: false },
      { label: 'Open Data Folder', click: () => shell.openPath(dataDir) },
      { label: 'Open Log', click: () => shell.openPath(logFile) },
      { label: 'Edit Settings (restart to apply)', click: () => { if (!fs.existsSync(settingsFile)) writeSettings({ port: 8080, roonCore: '' }); shell.openPath(settingsFile); } },
    ] },
    { type: 'separator' },
    { label: `Listening Diary ${app.getVersion()}`, enabled: false },
    { label: 'Quit Listening Diary', accelerator: 'Command+Q', click: () => app.quit() },
  ]);
  menu.on('menu-will-show', () => { menuOpen = true; });
  menu.on('menu-will-close', () => { menuOpen = false; });
  return menu;
}

// Don't swap the menu out while it's open. The number next to the icon is the review queue.
function refreshMenu() {
  if (!tray) return;
  const n = pending();
  tray.setTitle(n > 0 ? String(n) : '');
  tray.setToolTip(n > 0 ? `Listening Diary: ${n} to review` : 'Listening Diary');
  if (!menuOpen) tray.setContextMenu(buildMenu());
}

// ---- App window -----------------------------------------------------------

function isOurUrl(u) {
  try { return url && new URL(u).origin === new URL(url).origin; } catch { return false; }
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
  const target = url + pathname;
  if (win && !win.isDestroyed()) {
    if (win.webContents.getURL() !== target) win.loadURL(target);
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
    return;
  }
  win = new BrowserWindow({
    ...savedBounds(),
    minWidth: 420, minHeight: 400,
    title: 'Listening Diary',
    show: false,
    backgroundColor: '#161617', // dark, matching the pages, so there's no white flash
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });

  // Pages of the diary stay in the window; anything else (MusicBrainz, GitHub…) opens in the browser.
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (isOurUrl(u)) { win.loadURL(u); } else { shell.openExternal(u); }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, u) => { if (!isOurUrl(u)) { e.preventDefault(); shell.openExternal(u); } });

  win.once('ready-to-show', () => win.show());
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
      { label: 'Quit Listening Diary', accelerator: 'Command+Q', click: () => app.quit() },
    ] },
    { label: 'File', submenu: [
      { label: 'Add a Listen…', accelerator: 'CmdOrCtrl+N', click: nav('/add') },
      { type: 'separator' },
      { role: 'close' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { label: 'Diary', accelerator: 'CmdOrCtrl+1', click: nav('/') },
      { label: 'To Review', accelerator: 'CmdOrCtrl+2', click: nav('/review') },
      { label: 'Add a Listen', accelerator: 'CmdOrCtrl+3', click: nav('/add') },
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

async function start() {
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  // Always dark: the pages switch to their dark palette via prefers-color-scheme,
  // and the window frame and menus follow too.
  nativeTheme.themeSource = 'dark';
  buildAppMenu();

  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Listening Diary');
  refreshMenu();

  const settings = readSettings();
  // First launch: start at login by default and open the diary once.
  const firstRun = !settings.firstRunDone;
  if (firstRun) {
    if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: true });
    writeSettings({ port: 8080, roonCore: '', ...settings, firstRunDone: true });
  }

  try {
    const { startApp } = require('../src/app');
    diary = await startApp({
      dataDir,
      port: settings.port || 8080,
      roonCore: settings.roonCore || '',
      log,
    });
    url = `http://localhost:${diary.port}`;
    // A Roon listen just landed in the review queue: update the count and notify.
    diary.tracker.onPending = ({ album, zone_name }) => {
      refreshMenu();
      if (Notification.isSupported()) {
        const n = new Notification({ title: 'Listen to review', body: `${album}${zone_name ? ` · ${zone_name}` : ''}`, silent: true });
        n.on('click', () => openWindow('/review'));
        n.show();
      }
      if (win && !win.isDestroyed() && win.webContents.getURL().endsWith('/review')) win.webContents.reload();
    };
  } catch (e) {
    log('[app] failed to start', e);
    const msg = e.code === 'EADDRINUSE'
      ? `Port ${settings.port || 8080} is already in use by another app.\n\nChoose “Edit Settings” from the menu bar icon, change "port" (for example to 8090), then quit and reopen Listening Diary.`
      : `${e.message}\n\nSee the log in ${logFile}.`;
    dialog.showErrorBox('Listening Diary could not start', msg);
  }
  refreshMenu();
  if (firstRun && url) openWindow('/');

  // Keep the status lines fresh while the app runs.
  setInterval(refreshMenu, 5000).unref();
}

app.on('second-instance', () => openWindow('/'));
// Opening the app again from Finder/Spotlight/Dock while it runs shows the window.
app.on('activate', () => openWindow('/'));
app.on('window-all-closed', e => e.preventDefault()); // there are no windows; stay running
app.on('before-quit', () => { if (diary) { log('[app] quitting'); diary.stop(); diary = null; } });
app.whenReady().then(start);
