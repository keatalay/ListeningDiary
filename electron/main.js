'use strict';
// Mac menu bar app: runs the Listening Diary server in the background and puts
// a record icon in the menu bar. No windows; the diary opens in the browser.
const fs = require('fs');
const path = require('path');
const { app, Tray, Menu, shell, dialog, nativeImage } = require('electron');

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

function buildMenu() {
  const settings = readSettings();
  const openAtLogin = app.getLoginItemSettings().openAtLogin;
  const menu = Menu.buildFromTemplate([
    ...statusLines().map(label => ({ label: label.length > 70 ? label.slice(0, 69) + '…' : label, enabled: false })),
    { type: 'separator' },
    { label: 'Open Diary', enabled: !!url, click: () => shell.openExternal(url) },
    { label: 'Add a Listen…', enabled: !!url, click: () => shell.openExternal(url + '/add') },
    { type: 'separator' },
    { label: 'Start at Login', type: 'checkbox', checked: openAtLogin, click: item => app.setLoginItemSettings({ openAtLogin: item.checked }) },
    { label: 'Advanced', submenu: [
      { label: `Web address: ${url || '…'}`, enabled: false },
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

// Don't swap the menu out while it's open.
function refreshMenu() { if (tray && !menuOpen) tray.setContextMenu(buildMenu()); }

async function start() {
  if (process.platform === 'darwin' && app.dock) app.dock.hide();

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
  } catch (e) {
    log('[app] failed to start', e);
    const msg = e.code === 'EADDRINUSE'
      ? `Port ${settings.port || 8080} is already in use by another app.\n\nChoose “Edit Settings” from the menu bar icon, change "port" (for example to 8090), then quit and reopen Listening Diary.`
      : `${e.message}\n\nSee the log in ${logFile}.`;
    dialog.showErrorBox('Listening Diary could not start', msg);
  }
  refreshMenu();
  if (firstRun && url) shell.openExternal(url);

  // Keep the status lines fresh while the app runs.
  setInterval(refreshMenu, 5000).unref();
}

app.on('second-instance', () => { if (url) shell.openExternal(url); });
app.on('window-all-closed', e => e.preventDefault()); // there are no windows; stay running
app.on('before-quit', () => { if (diary) { log('[app] quitting'); diary.stop(); diary = null; } });
app.whenReady().then(start);
