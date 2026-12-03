const { app, BrowserWindow, ipcMain, dialog, screen, Tray, Menu, nativeImage, shell, protocol, session, desktopCapturer, powerMonitor, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const desktop = require('./desktop');
const { Library, VIDEO_EXT, IMAGE_EXT, WEB_EXT } = require('./library');
const { Settings } = require('./settings');
const { WallpaperEngineLibrary } = require('./wallpaper-engine');
const features = require('./features');
const i18n = require('../shared/i18n');

if (process.platform !== 'win32') {
  console.error('Lumina Wallpaper suporta apenas Windows.');
  app.exit(1);
}

app.setAppUserModelId('com.lumina.wallpaper');
// Dev/testing: run against a separate profile without touching the real library.
if (process.env.LUMINA_USER_DATA) app.setPath('userData', process.env.LUMINA_USER_DATA);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// - Media keys stay with real players.
// - Native occlusion tracking would treat the wallpaper (behind the icon layer) as hidden.
// - No spare renderer process kept warm in the background.
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,MediaSessionService,CalculateNativeWinOcclusion,SpareRendererForSitePerProcess');
app.commandLine.appendSwitch('disable-background-networking');
// After a GPU process crash (a heavy scene running out of video memory) Chromium would block WebGL
// for the page, leaving every later scene on its static preview until a restart.
app.disableDomainBlockingFor3DAPIs();

// Serves the local Wallpaper Engine library (see wallpaper-engine.js).
protocol.registerSchemesAsPrivileged([{ scheme: 'lumina-we', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

const ROOT = path.join(__dirname, '..', '..');
const ASSETS = path.join(ROOT, 'assets');
const PLAYER_HTML = path.join(__dirname, '..', 'player', 'player.html');
const PLAYER_PRELOAD = path.join(__dirname, 'player-preload.js');

let settings;
let library;
let we = null;
let winSync = null;
let mediaFeed = null;
const TERMS_VERSION = 1;
const QUALITY_SCALE = { low: 0.6, medium: 0.8, high: 1, ultra: 1 };
const lang = () => i18n.resolve(settings.get('language'), app.getLocale());
const tr = (key, vars) => i18n.t(lang(), key, vars);
let mainWin = null;
let tray = null;
let quitting = false;
const walls = new Map(); // displayId -> { win, wallpaperId, phys, host, ready, state }

// ---------------------------------------------------------------- helpers

const fileUrl = (p) => pathToFileURL(p).href;

function displaysInfo() {
  return screen.getAllDisplays()
    .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
    .map((d, i) => {
      const phys = screen.dipToScreenRect(null, d.bounds);
      return {
        id: String(d.id),
        index: i + 1,
        label: `Monitor ${i + 1}`,
        primary: d.id === screen.getPrimaryDisplay().id,
        bounds: d.bounds,
        phys,
        resolution: `${Math.round(d.size.width * d.scaleFactor)}×${Math.round(d.size.height * d.scaleFactor)}`,
      };
    });
}

const weEnabled = () => settings.get('weEnabled') !== false;
const getItem = (id) => library.get(id) || (weEnabled() && we ? we.get(id) : null);
const allItems = () => [...library.list(), ...(weEnabled() && we ? we.list() : [])];
const weUrl = (item, rel = '') => `lumina-we://w/${item.id}/${rel}`;

/** Current values of a WE wallpaper's user properties, in WE's { name: { value } } format. */
function weValues(item) {
  const saved = (settings.data.props[item.id] || {}).we || {};
  const out = {};
  // WE hands properties over sorted by name (some wallpapers rely on that order, e.g. "effect"
  // must arrive before "scene").
  const defs = (item.weProps || []).slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const p of defs) {
    if (p.type === 'text') continue;
    out[p.name] = { value: p.name in saved ? saved[p.name] : p.value, type: p.type };
  }
  return out;
}

function itemForUi(item) {
  if (item.source === 'we') {
    return {
      id: item.id, title: item.title, type: item.type, tags: item.tags, size: item.size, createdAt: item.createdAt,
      source: 'we', workshopId: item.workshopId, readOnly: true, weProps: item.weProps, contentRating: item.contentRating,
      fileUrl: item.type === 'video' ? fileUrl(item.filePath) : item.type === 'web' ? weUrl(item, item.file) : null,
      previewUrl: item.previewPath ? fileUrl(item.previewPath) : null,
    };
  }
  return {
    source: 'lumina',
    id: item.id,
    title: item.title,
    type: item.type,
    tags: item.tags,
    size: item.size,
    builtin: item.builtin,
    description: item.description || '',
    rating: item.rating || 'everyone',
    author: item.author || '',
    createdAt: item.createdAt,
    fileUrl: fileUrl(item.filePath),
    previewUrl: item.previewPath ? `${fileUrl(item.previewPath)}?v=${Math.round(item.previewVersion)}` : null,
  };
}

function buildState() {
  const s = settings.data;
  return {
    items: allItems().map(itemForUi),
    displays: displaysInfo().map(({ phys, ...d }) => d),
    assignments: s.assignments,
    props: s.props,
    settings: (() => { const { props, assignments, originalWindowsWallpaper, ...rest } = s; return { ...rest, weEnabled: s.weEnabled !== false }; })(),
    language: lang(),
    termsVersion: TERMS_VERSION,
    onBattery: powerMonitor.isOnBatteryPower(),
    libraryPath: library.root,
    we: { enabled: weEnabled(), found: !!(we && we.info.found), dirs: we ? we.info.contentDirs : [], count: we ? we.list().length : 0, extraDirs: settings.get('weExtraDirs') || [] },
    version: app.getVersion(),
    glass: GLASS_OK,
  };
}

let pushTimer = null;
function pushState() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('state', buildState());
    updateTrayMenu();
  }, 30);
}

// ---------------------------------------------------------------- wallpaper windows

function playerConfig(entry) {
  const item = getItem(entry.wallpaperId);
  if (!item) return null;
  let url = fileUrl(item.filePath);
  if (item.source === 'we' && item.type === 'web') url = weUrl(item, item.file);
  if (item.source === 'we' && item.type === 'scene') url = weUrl(item, 'vfs/');
  return {
    id: item.id,
    type: item.type,
    source: item.source || 'lumina',
    url,
    previewUrl: item.previewPath ? fileUrl(item.previewPath) : null,
    weProps: item.source === 'we' ? weValues(item) : null,
    sceneFile: item.type === 'scene' ? item.file : null,
    props: settings.propsFor(item.id),
    masterVolume: settings.get('masterVolume'),
    fps: settings.get('fps'),
    renderScale: QUALITY_SCALE[settings.get('quality')] ?? settings.get('renderScale') ?? 1,
    adaptive: settings.get('adaptive') !== false && settings.get('quality') !== 'ultra',
    state: entry.state,
  };
}

function sendConfig(entry) {
  const cfg = playerConfig(entry);
  entry.isScene = !!cfg && cfg.type === 'scene';
  if (cfg && entry.ready && !entry.win.isDestroyed()) entry.win.webContents.send('player:config', cfg);
}

function createWall(display, wallpaperId) {
  const win = new BrowserWindow({
    x: display.bounds.x,
    y: display.bounds.y,
    width: display.bounds.width,
    height: display.bounds.height,
    show: false,
    frame: false,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    hasShadow: false,
    backgroundColor: '#000000',
    title: 'Lumina Wallpaper Layer',
    webPreferences: {
      preload: PLAYER_PRELOAD,
      contextIsolation: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      spellcheck: false,
    },
  });
  const entry = { win, wallpaperId, phys: display.phys, host: null, ready: false, state: { paused: false, muted: false } };
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.LUMINA_SNAPSHOT || process.env.LUMINA_WALL_LOG) win.webContents.on('console-message', (e, ...args) => console.log('[wall]', e.message ?? args[1]));
  if (process.env.LUMINA_PASS_DEBUG) win.webContents.on('dom-ready', () => win.webContents.executeJavaScript('window.__luminaPassDebug = true'));
  if (process.env.LUMINA_WALL_JS) win.webContents.on('dom-ready', () => win.webContents.executeJavaScript(process.env.LUMINA_WALL_JS));
  // A crashed wallpaper renderer leaves a frozen frame on the desktop: bring the layer back.
  win.webContents.on('render-process-gone', (_e, details) => {
    if (quitting || details.reason === 'clean-exit') return;
    console.warn('wallpaper renderer gone:', details.reason);
    recoverWalls('render-process-gone');
  });
  win.webContents.once('did-finish-load', () => {
    entry.host = desktop.attach(win, display.phys);
    win.showInactive();
    // Games and real apps always win the CPU over the wallpaper.
    applyPriority(entry);
    entry.ready = true;
    entry.state = evaluateState(display.id, lastForeground);
    sendConfig(entry);
    entry.stopPowerWatch = desktop.watchDisplayPower(win, (on) => {
      if (process.env.LUMINA_POWER_LOG) console.log('POWER display', on ? 'on' : 'off');
      if (displayAsleep === !on) return;
      displayAsleep = !on;
      forceStateRefresh();
    });
  });
  win.loadFile(PLAYER_HTML);
  return entry;
}

function applyPriority(entry) {
  const pri = settings.get('priority') === 'normal' ? os.constants.priority.PRIORITY_NORMAL : os.constants.priority.PRIORITY_BELOW_NORMAL;
  try { os.setPriority(entry.win.webContents.getOSProcessId(), pri); } catch { /* best effort */ }
}

function destroyWall(displayId) {
  const entry = walls.get(displayId);
  if (!entry) return;
  walls.delete(displayId);
  if (entry.stopPowerWatch) entry.stopPowerWatch();
  if (!entry.win.isDestroyed()) entry.win.destroy();
}

function syncWalls({ rebuild = false } = {}) {
  const displays = displaysInfo();
  const assignments = settings.get('assignments');
  const live = new Set();
  let removedAny = false;

  for (const d of displays) {
    const wid = assignments[d.id];
    const item = wid && getItem(wid);
    if (!item) {
      if (walls.has(d.id)) { destroyWall(d.id); removedAny = true; }
      continue;
    }
    live.add(d.id);
    const entry = walls.get(d.id);
    const moved = entry && JSON.stringify(entry.phys) !== JSON.stringify(d.phys);
    if (entry && !rebuild && !moved) {
      if (entry.wallpaperId !== wid) {
        entry.wallpaperId = wid;
        sendConfig(entry);
      }
      continue;
    }
    if (entry) destroyWall(d.id);
    walls.set(d.id, createWall(d, wid));
  }

  for (const id of [...walls.keys()]) {
    if (!live.has(id)) { destroyWall(id); removedAny = true; }
  }
  // Without our layer Windows keeps the last frame; repaint the user's static wallpaper.
  if (removedAny) setTimeout(() => desktop.refreshStaticWallpaper(), 50);
}

// Rebuilds the wallpaper layers after a crash or a stall, at most a few times per few minutes
// (a wallpaper that crashes on load would otherwise loop).
const recoveries = [];
function recoverWalls(reason) {
  const now = Date.now();
  while (recoveries.length && now - recoveries[0] > 5 * 60 * 1000) recoveries.shift();
  if (recoveries.length >= 4) return;
  recoveries.push(now);
  console.warn('recovering wallpaper layers:', reason);
  scheduleRebuild();
}

let rebuildTimer = null;
function scheduleRebuild() {
  clearTimeout(rebuildTimer);
  rebuildTimer = setTimeout(() => { syncWalls({ rebuild: true }); pushState(); }, 600);
}

// ---------------------------------------------------------------- auto pause / mute

const LEVEL = { keep: 0, mute: 1, pause: 2 };
let lastForeground = { kind: 'desktop' };
// Nobody sees the wallpapers while the display is off or the session is locked: they pause until it
// comes back (test runs keep playing, whatever the display does).
let displayAsleep = false;
let sessionLocked = false;
const DEV_RUN = !!(process.env.LUMINA_SURVEY || process.env.LUMINA_SEQUENCE || process.env.LUMINA_SNAPSHOT);

function displayOfRect(rect, displays) {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  return displays.find((d) => cx >= d.phys.x && cx < d.phys.x + d.phys.width && cy >= d.phys.y && cy < d.phys.y + d.phys.height);
}

function evaluateState(displayId, fg, displays = displaysInfo()) {
  const s = settings.data;
  let level = 0;
  if (fg.kind === 'app') {
    level = Math.max(level, LEVEL[s.onFocused] || 0);
    const d = displayOfRect(fg.rect, displays);
    if (d && d.id === displayId) {
      const r = fg.rect;
      const covers = r.x <= d.phys.x && r.y <= d.phys.y && r.x + r.width >= d.phys.x + d.phys.width && r.y + r.height >= d.phys.y + d.phys.height;
      // A maximized window's rect overhangs the monitor by its invisible 8 px borders, so with an
      // auto-hidden taskbar it "covers" the screen: that is still a maximized window, not fullscreen.
      if (fg.maximized && fg.captioned !== false) level = Math.max(level, LEVEL[s.onMaximized] || 0);
      else if (covers) level = Math.max(level, LEVEL[s.onFullscreen] || 0);
    }
  }
  if (powerMonitor.isOnBatteryPower()) level = Math.max(level, LEVEL[s.onBattery] || 0);
  if ((displayAsleep || sessionLocked) && !DEV_RUN) level = Math.max(level, LEVEL.pause);
  // Dev: LUMINA_SURVEY_PLAY keeps wallpapers playing whatever is in front (performance checks).
  if (process.env.LUMINA_SURVEY_PLAY) level = 0;
  return { paused: s.paused || level >= 2, muted: s.muted || level >= 1, auto: level > 0 };
}

function ownHwnds() {
  return mainWin && !mainWin.isDestroyed() ? [desktop.hwndOf(mainWin)] : [];
}

function monitorTick() {
  if (!walls.size) return;
  const s = settings.data;
  const watching = s.onFocused !== 'keep' || s.onMaximized !== 'keep' || s.onFullscreen !== 'keep';
  // Explorer restarted (or the desktop host vanished): rebuild the layer.
  for (const entry of walls.values()) {
    if (entry.ready && !desktop.hostAlive(entry.host)) { syncWalls({ rebuild: true }); return; }
  }
  if (!watching) lastForeground = { kind: 'desktop' };
  else {
    try { lastForeground = desktop.foregroundInfo(ownHwnds()); } catch { lastForeground = { kind: 'desktop' }; }
  }
  const displays = displaysInfo();
  for (const [id, entry] of walls) {
    if (!entry.ready) continue;
    const next = evaluateState(id, lastForeground, displays);
    if (next.paused !== entry.state.paused || next.muted !== entry.state.muted) {
      entry.state = next;
      entry.win.webContents.send('player:state', next);
    }
  }
}

function forceStateRefresh() {
  for (const entry of walls.values()) entry.state = { paused: null, muted: null };
  monitorTick();
}

// ---------------------------------------------------------------- previews

const previewQueue = [];
let previewBusy = false;

function queuePreview(id) {
  if (!previewQueue.includes(id)) previewQueue.push(id);
  runPreviewQueue();
}

async function runPreviewQueue() {
  if (previewBusy) return;
  previewBusy = true;
  while (previewQueue.length) {
    const id = previewQueue.shift();
    const item = library.get(id);
    if (!item) continue;
    try {
      await makePreview(item);
      library.refreshPreview(id);
      pushState();
    } catch (err) {
      console.warn('preview failed', id, err.message);
    }
  }
  previewBusy = false;
}

async function makePreview(item) {
  const out = path.join(library.dirOf(item.id), 'preview.jpg');
  if (item.type === 'image') {
    const img = nativeImage.createFromPath(item.filePath);
    if (!img.isEmpty()) {
      fs.writeFileSync(out, img.resize({ width: 640, quality: 'good' }).toJPEG(85));
      return;
    }
  }
  const win = new BrowserWindow({
    width: 1280, height: 720, show: false, frame: false, skipTaskbar: true,
    webPreferences: { preload: PLAYER_PRELOAD, offscreen: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
  });
  try {
    win.webContents.setAudioMuted(true);
    await win.loadFile(PLAYER_HTML);
    const ready = new Promise((resolve) => {
      const onReady = (e) => { if (e.sender === win.webContents) { ipcMain.removeListener('player:ready', onReady); resolve(); } };
      ipcMain.on('player:ready', onReady);
      setTimeout(() => { ipcMain.removeListener('player:ready', onReady); resolve(); }, 8000);
    });
    win.webContents.send('player:config', {
      id: item.id, type: item.type, url: fileUrl(item.filePath), preview: true,
      props: { ...settings.propsFor(item.id), fit: 'cover', muted: true }, masterVolume: 0, state: { paused: false, muted: true },
    });
    await ready;
    const img = await win.webContents.capturePage();
    if (img.isEmpty()) throw new Error('captura vazia');
    fs.writeFileSync(out, img.resize({ width: 640, quality: 'good' }).toJPEG(85));
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

// ---------------------------------------------------------------- import

function importPaths(paths) {
  const imported = [];
  const errors = [];
  for (const p of paths) {
    try {
      const st = fs.statSync(p);
      const item = st.isDirectory() ? library.importFolder(p) : library.importFile(p);
      imported.push(item.id);
      queuePreview(item.id);
    } catch (err) {
      errors.push(`${path.basename(p)}: ${err.message}`);
    }
  }
  pushState();
  return { imported, errors };
}

function installSamples() {
  const dir = path.join(ROOT, 'samples');
  if (settings.get('samplesInstalled') || !fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    try { library.installSample(path.join(dir, name)); } catch (err) { console.warn('sample', name, err.message); }
  }
  settings.set({ samplesInstalled: true });
}

// ---------------------------------------------------------------- main UI window

// Windows 11 22H2+ draws an acrylic backdrop behind the UI window, so the live wallpaper shows
// through, blurred. Older systems (and the user's opt-out) get an opaque window.
const GLASS_OK = process.platform === 'win32' && Number(os.release().split('.')[2] || 0) >= 22621;
const glassOn = () => GLASS_OK && settings.get('transparency') !== false;
function applyGlass() {
  nativeTheme.themeSource = settings.get('theme') === 'light' ? 'light' : 'dark';
  if (!mainWin || mainWin.isDestroyed() || !GLASS_OK) return;
  mainWin.setBackgroundColor(glassOn() ? '#00000000' : '#0c0e16');
  mainWin.setBackgroundMaterial(glassOn() ? 'acrylic' : 'none');
}

function createMainWindow({ show = true } = {}) {
  nativeTheme.themeSource = settings.get('theme') === 'light' ? 'light' : 'dark';
  mainWin = new BrowserWindow({
    width: 1360,
    height: 840,
    minWidth: 980,
    minHeight: 620,
    show: false,
    frame: false,
    backgroundColor: glassOn() ? '#00000000' : '#0c0e16',
    ...(glassOn() ? { backgroundMaterial: 'acrylic' } : {}),
    title: 'Lumina Wallpaper',
    icon: path.join(ASSETS, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      autoplayPolicy: 'no-user-gesture-required',
      spellcheck: false,
    },
  });
  mainWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWin.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWin.once('ready-to-show', () => { if (show) mainWin.show(); });
  // Closing the UI destroys it completely (its renderer is the heaviest process);
  // the wallpapers and the tray keep running, and the UI is rebuilt on demand.
  mainWin.on('closed', () => { mainWin = null; });
  const send = (ch, v) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, v); };
  mainWin.on('maximize', () => send('window:maximized', true));
  mainWin.on('unmaximize', () => send('window:maximized', false));
  // The UI preview stops while the window is minimized.
  mainWin.on('minimize', () => send('window:visible', false));
  mainWin.on('restore', () => send('window:visible', true));
}

function showMain() {
  if (!mainWin || mainWin.isDestroyed()) { createMainWindow(); return; }
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

// ---------------------------------------------------------------- tray

function updateTrayMenu() {
  if (!tray) return;
  const s = settings.data;
  const items = allItems();
  const menu = Menu.buildFromTemplate([
    { label: tr('tray.open'), click: showMain },
    { type: 'separator' },
    { label: s.paused ? tr('tray.resume') : tr('tray.pause'), click: () => setGlobal({ paused: !s.paused }) },
    { label: s.muted ? tr('tray.unmute') : tr('tray.mute'), click: () => setGlobal({ muted: !s.muted }) },
    {
      label: tr('tray.random'),
      enabled: items.length > 0,
      click: () => {
        const pick = items[Math.floor(Math.random() * items.length)];
        applyWallpaper(pick.id, 'all');
      },
    },
    { label: tr('tray.clear'), enabled: walls.size > 0, click: () => clearWallpaper('all') },
    { type: 'separator' },
    { label: tr('tray.quit'), click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(s.paused ? 'Lumina Wallpaper (' + tr('tray.paused') + ')' : 'Lumina Wallpaper');
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, 'tray.png')));
  tray.on('click', showMain);
  tray.on('double-click', showMain);
  updateTrayMenu();
}

// ---------------------------------------------------------------- actions

function targetIds(target) {
  return target === 'all' ? displaysInfo().map((d) => d.id) : [String(target)];
}

function applyWallpaper(id, target) {
  if (!getItem(id)) throw new Error('Wallpaper não encontrado');
  const assignments = { ...settings.get('assignments') };
  for (const d of targetIds(target)) assignments[d] = id;
  settings.set({ assignments });
  syncWalls();
  pushState();
  scheduleWindowsSync();
}

/** Keeps the regular Windows wallpaper in sync with the live one (optional, off by default). */
function scheduleWindowsSync(delay) {
  if (!winSync || !settings.get('replaceWindowsWallpaper')) return;
  const primary = displaysInfo().find((d) => d.primary) || displaysInfo()[0];
  if (!primary || !walls.get(primary.id)) return;
  winSync.schedule(() => { const e = walls.get(primary.id); return e && e.win; }, delay);
}

function clearWallpaper(target) {
  const assignments = { ...settings.get('assignments') };
  for (const d of targetIds(target)) delete assignments[d];
  settings.set({ assignments });
  syncWalls();
  pushState();
}

function setGlobal(patch) {
  settings.set(patch);
  if ('startWithWindows' in patch) {
    const args = app.isPackaged ? ['--hidden'] : [ROOT, '--hidden'];
    app.setLoginItemSettings({ openAtLogin: !!patch.startWithWindows, path: process.execPath, args });
  }
  if (['masterVolume', 'fps', 'quality', 'adaptive', 'renderScale'].some((k) => k in patch)) for (const e of walls.values()) sendConfig(e);
  if ('weEnabled' in patch) syncWalls();
  if ('priority' in patch) for (const e of walls.values()) if (e.ready) applyPriority(e);
  if ('replaceWindowsWallpaper' in patch && winSync) {
    if (patch.replaceWindowsWallpaper) { winSync.enable(); scheduleWindowsSync(500); } else winSync.restore();
  }
  if ('language' in patch) updateTrayMenu();
  if ('transparency' in patch || 'theme' in patch) applyGlass();
  forceStateRefresh();
  pushState();
}

// ---------------------------------------------------------------- Wallpaper Engine + security

// Extra WE project folders: the user's, plus LUMINA_EXTRA_DIRS (dev: probe scenes, separated by ";").
const weDirs = () => [...(settings.get('weExtraDirs') || []), ...(process.env.LUMINA_EXTRA_DIRS ? process.env.LUMINA_EXTRA_DIRS.split(';') : [])];

function rescanWe() {
  if (!we) return;
  try { we.scan(weDirs()); } catch (err) { console.warn('WE scan', err.message); }
  syncWalls();
  pushState();
}

function setupSecurity() {
  const ses = session.defaultSession;
  const isPlayer = (url) => {
    try { return !!url && url.startsWith('file:') && decodeURIComponent(new URL(url).pathname).replace(/\\/g, '/').toLowerCase().endsWith('/src/player/player.html'); } catch { return false; }
  };
  // Third-party wallpapers get no camera, microphone, screen, location, notifications, etc.
  // Only the Lumina player itself may capture system audio (for audio-reactive wallpapers).
  const dbg = process.env.LUMINA_SNAPSHOT ? (...a) => console.log('[perm]', ...a) : () => {};
  ses.setPermissionRequestHandler((_wc, permission, cb, details) => {
    const ok = (permission === 'media' || permission === 'display-capture') && isPlayer(details.requestingUrl);
    dbg('request', permission, details.requestingUrl, JSON.stringify(details.mediaTypes), ok);
    cb(ok);
  });
  ses.setPermissionCheckHandler((_wc, permission, origin, details) => {
    const ok = (permission === 'media' || permission === 'display-capture') && isPlayer((details && details.requestingUrl) || origin);
    dbg('check', permission, origin, details && details.requestingUrl, ok);
    return ok;
  });
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (!isPlayer(request.frame && request.frame.url)) { callback({}); return; }
    desktopCapturer.getSources({ types: ['screen'] })
      .then((sources) => callback({ video: sources[0], audio: 'loopback' }))
      .catch(() => callback({}));
  });
}

// ---------------------------------------------------------------- IPC

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}

function registerIpc() {
  handle('state:get', () => buildState());
  handle('wallpaper:apply', (id, target) => applyWallpaper(id, target));
  handle('wallpaper:clear', (target) => clearWallpaper(target));
  handle('wallpaper:props', (id, patch) => {
    const props = settings.setProps(id, patch);
    for (const e of walls.values()) if (e.wallpaperId === id) sendConfig(e);
    pushState();
    return props;
  });
  handle('wallpaper:update', (id, patch) => {
    if (!library.get(id)) throw new Error('Wallpapers do Wallpaper Engine não podem ser editados aqui');
    library.update(id, patch);
    pushState();
  });
  handle('wallpaper:delete', (id) => {
    if (!library.get(id)) throw new Error('Para remover um wallpaper do Wallpaper Engine, cancele a inscrição no Workshop');
    const assignments = { ...settings.get('assignments') };
    for (const [d, w] of Object.entries(assignments)) if (w === id) delete assignments[d];
    const props = { ...settings.get('props') };
    delete props[id];
    settings.set({ assignments, props });
    syncWalls();
    // Give the wallpaper window a moment to release file handles before deleting.
    setTimeout(() => { try { library.remove(id); } catch (err) { console.warn(err); } pushState(); }, 400);
  });
  handle('wallpaper:reveal', (id) => {
    const weItem = !library.get(id) && we && we.get(id);
    return shell.openPath(weItem ? weItem.dir : library.dirOf(id));
  });
  handle('wallpaper:regenPreview', (id) => { if (library.get(id)) queuePreview(id); });
  handle('we:workshop', (workshopId) => {
    const target = workshopId && /^\d+$/.test(String(workshopId))
      ? `steam://url/CommunityFilePage/${workshopId}`
      : 'steam://url/SteamWorkshopPage/431960';
    return shell.openExternal(target);
  });
  handle('we:rescan', () => { rescanWe(); return we ? we.list().length : 0; });
  handle('we:addFolder', async () => {
    const res = await dialog.showOpenDialog(mainWin, { title: 'Pasta com wallpapers do Wallpaper Engine (ex.: workshop\\content\\431960)', properties: ['openDirectory'] });
    if (res.canceled) return null;
    const extra = [...new Set([...(settings.get('weExtraDirs') || []), res.filePaths[0]])];
    settings.set({ weExtraDirs: extra });
    rescanWe();
    return extra;
  });
  handle('library:import', async (paths) => {
    if (!paths || !paths.length) {
      const res = await dialog.showOpenDialog(mainWin, {
        title: 'Importar wallpapers',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'Wallpapers', extensions: [...VIDEO_EXT, ...IMAGE_EXT, ...WEB_EXT].map((e) => e.slice(1)) },
          { name: 'Vídeos', extensions: VIDEO_EXT.map((e) => e.slice(1)) },
          { name: 'Imagens', extensions: IMAGE_EXT.map((e) => e.slice(1)) },
          { name: 'Página web', extensions: WEB_EXT.map((e) => e.slice(1)) },
        ],
      });
      if (res.canceled) return { imported: [], errors: [] };
      paths = res.filePaths;
    }
    return importPaths(paths);
  });
  handle('library:importFolder', async () => {
    const res = await dialog.showOpenDialog(mainWin, {
      title: 'Escolha a pasta do wallpaper web (com index.html)',
      properties: ['openDirectory'],
    });
    if (res.canceled) return { imported: [], errors: [] };
    return importPaths(res.filePaths);
  });
  handle('library:open', () => shell.openPath(library.root));
  handle('settings:set', (patch) => setGlobal(patch));
  handle('app:acceptTerms', () => { settings.set({ termsAccepted: TERMS_VERSION }); pushState(); });
  handle('app:ok', () => mainWin?.close());
  handle('we:migrationPreview', () => {
    const cfg = features.readWeConfig(we && we.info.appDir);
    if (!cfg) return null;
    return { ...cfg, wallpapers: features.matchWeWallpapers(cfg.wallpapers, we ? we.list() : []) };
  });
  handle('we:migrate', ({ settings: takeSettings = true, wallpapers: takeWallpapers = true } = {}) => {
    const cfg = features.readWeConfig(we && we.info.appDir);
    if (!cfg) throw new Error(tr('err.weNotFound'));
    if (takeSettings) setGlobal(cfg.patch);
    let applied = 0;
    if (takeWallpapers) {
      const displays = displaysInfo();
      for (const w of features.matchWeWallpapers(cfg.wallpapers, we.list())) {
        const d = displays[w.monitor] || displays[0];
        if (w.id && d) { applyWallpaper(w.id, d.id); applied++; }
      }
    }
    return { settings: Object.keys(cfg.patch).length, wallpapers: applied };
  });
  handle('dialog:pickFile', async (kind) => {
    const filters = kind === 'image'
      ? [{ name: 'Image', extensions: IMAGE_EXT.map((e) => e.slice(1)) }]
      : [{ name: 'Wallpaper', extensions: [...VIDEO_EXT, ...IMAGE_EXT, ...WEB_EXT].map((e) => e.slice(1)) }];
    const res = await dialog.showOpenDialog(mainWin, { properties: [kind === 'folder' ? 'openDirectory' : 'openFile'], filters: kind === 'folder' ? undefined : filters });
    if (res.canceled || !res.filePaths[0]) return null;
    const p = res.filePaths[0];
    const st = fs.statSync(p);
    return { path: p, name: path.basename(p), url: fileUrl(p), size: st.isDirectory() ? 0 : st.size, dir: st.isDirectory() };
  });
  handle('library:create', (payload) => {
    const item = library.create(payload || {});
    if (!item.previewPath) queuePreview(item.id);
    pushState();
    return item.id;
  });
  handle('window:minimize', () => mainWin?.minimize());
  handle('window:maximize', () => (mainWin?.isMaximized() ? mainWin.unmaximize() : mainWin?.maximize()));
  handle('window:close', () => mainWin?.close());
  handle('app:quit', () => { quitting = true; app.quit(); });

  ipcMain.on('player:ready', () => {}); // handled per preview window
}

// ---------------------------------------------------------------- lifecycle

app.on('second-instance', showMain);

app.whenReady().then(() => {
  const userData = app.getPath('userData');
  settings = new Settings(userData);
  library = new Library(path.join(userData, 'library'));
  installSamples();
  library.scan();
  setupSecurity();
  we = new WallpaperEngineLibrary({ shimFile: path.join(__dirname, '..', 'player', 'we-shim.js'), onChange: () => rescanWe() });
  try { we.scan(weDirs()); } catch (err) { console.warn('WE scan', err.message); }
  protocol.handle('lumina-we', (req) => {
    try {
      const url = new URL(req.url);
      const id = decodeURIComponent(url.pathname.split('/')[1] || '');
      const item = we.get(id);
      return we.handle(req, item ? weValues(item) : {});
    } catch (err) {
      return new Response(String(err.message), { status: 500 });
    }
  });

  if (process.env.LUMINA_COMPILE_TEST) { devCompileTest(process.env.LUMINA_COMPILE_TEST); return; }
  registerIpc();
  createTray();
  // Started hidden (e.g. with Windows): no UI process at all until the tray icon is clicked.
  const hidden = process.argv.includes('--hidden');
  if (!hidden || process.env.LUMINA_SNAPSHOT) createMainWindow({ show: !hidden });
  syncWalls();

  for (const item of library.list()) if (!item.previewPath) queuePreview(item.id);

  screen.on('display-added', scheduleRebuild);
  screen.on('display-removed', scheduleRebuild);
  screen.on('display-metrics-changed', scheduleRebuild);
  setInterval(monitorTick, 750);
  features.startPointerFeed({ getWalls: () => walls, isPaused: () => settings.get('paused') });
  // Media events for scene scripts (track title widgets): the helper only runs while a wallpaper asks for it.
  mediaFeed = new features.MediaFeed({ getWalls: () => walls });
  // The player saw its frames stop while it should be playing (e.g. after the display slept):
  // rebuild the layer, but only while someone is at the PC.
  // A GPU process crash (driver reset, video memory exhausted) can leave videos frozen or black even
  // after Chromium restarts the GPU process: rebuild the layers.
  app.on('child-process-gone', (_e, d) => {
    if (d.type !== 'GPU' || d.reason === 'clean-exit' || quitting) return;
    console.warn('GPU process gone:', d.reason, d.exitCode);
    recoverWalls('gpu process gone');
  });
  ipcMain.on('player:stalled', (e) => {
    if (!walls.size || ![...walls.values()].some((w) => w.win && !w.win.isDestroyed() && w.win.webContents === e.sender)) return;
    if (powerMonitor.getSystemIdleState(60) !== 'active') return;
    recoverWalls('frames stalled');
  });
  ipcMain.on('player:wantsMedia', (e) => {
    const entry = [...walls.values()].find((w) => w.win && !w.win.isDestroyed() && w.win.webContents === e.sender);
    if (entry) mediaFeed.want(entry);
  });
  winSync = new features.WindowsWallpaperSync({ dir: path.join(app.getPath('userData'), 'desktop'), settings });
  if (settings.get('replaceWindowsWallpaper')) scheduleWindowsSync(5000);
  powerMonitor.on('on-battery', forceStateRefresh);
  powerMonitor.on('on-ac', forceStateRefresh);
  powerMonitor.on('lock-screen', () => { sessionLocked = true; forceStateRefresh(); });
  powerMonitor.on('unlock-screen', () => { sessionLocked = false; forceStateRefresh(); });

  if (process.env.LUMINA_SNAPSHOT) devSnapshot(process.env.LUMINA_SNAPSHOT);
  if (process.env.LUMINA_SEQUENCE) devSequence(process.env.LUMINA_SEQUENCE);
});

// Dev/testing: compiles every built-in WE effect shader in every combo variation (one option changed
// at a time, plus all-on), independent of which wallpapers the user happens to have.
async function devComboTest(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const assets = we.info.assets;
  const shaders = new Set();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'preview') walk(p); } else if (e.name.endsWith('.json') && p.includes(`${path.sep}materials${path.sep}`)) {
        try { for (const ps of JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '').replace(/^\s*\/\/.*$/gm, '')).passes || []) if (ps.shader) shaders.add(ps.shader); } catch { /* not a material */ }
      }
    }
  };
  walk(path.join(assets, 'effects'));
  const base = we.list().find((i) => i.type === 'scene');
  const win = new BrowserWindow({ show: false, webPreferences: { preload: PLAYER_PRELOAD, backgroundThrottling: false } });
  await win.loadFile(PLAYER_HTML);
  const list = [...shaders];
  const t0 = Date.now();
  const r = await win.webContents.executeJavaScript(`(async () => {
    const c = document.createElement('canvas'); c.style.cssText = 'position:fixed;width:64px;height:64px'; document.body.appendChild(c);
    const sc = new WeScene(c, ${JSON.stringify(`lumina-we://w/${base.id}/vfs/`)}, { compileOnly: true });
    sc.initGl();
    const out = [];
    for (const sh of ${JSON.stringify(list)}) {
      const ann = await sc.annotationsFor(sh);
      const variants = [{ ...ann.combos }];
      const texCombos = Object.values(ann.uniforms).map((u) => u.combo).filter(Boolean);
      for (const k of texCombos) variants.push({ ...ann.combos, [k]: 1 });
      for (const [k, opts] of Object.entries(ann.comboOptions)) for (const v of opts) variants.push({ ...ann.combos, [k]: v });
      for (const k of Object.keys(ann.combos)) if (!ann.comboOptions[k]) variants.push({ ...ann.combos, [k]: 1 });
      const allOn = { ...ann.combos }; for (const k of Object.keys(ann.combos)) allOn[k] = (ann.comboOptions[k] || [1]).slice(-1)[0]; for (const k of texCombos) allOn[k] = 1;
      variants.push(allOn);
      const seen = new Set();
      for (const v of variants) {
        const key = JSON.stringify(v);
        if (seen.has(key)) continue; seen.add(key);
        try { await sc.effectProgram(sh, v); out.push({ sh, v, ok: true }); } catch (e) { out.push({ sh, v, ok: false, error: String(e.message).slice(0, 400) }); }
      }
    }
    return out;
  })()`);
  fs.writeFileSync(path.join(dir, 'combos.json'), JSON.stringify(r, null, 1));
  const fails = r.filter((x) => !x.ok);
  console.log('COMBOS shaders', list.length, 'variants', r.length, 'ok', r.length - fails.length, 'failed', fails.length, 'ms', Date.now() - t0);
  for (const f of fails.slice(0, 40)) console.log('FAIL', f.sh, JSON.stringify(f.v), '::', f.error.slice(0, 220));
  quitting = true;
  app.quit();
}

// Dev/testing: compiles every effect of every WE scene (plus WE's own effect demos) without rendering.
async function devCompileTest(dir) {
  if (process.env.LUMINA_COMBOS) return devComboTest(dir);
  fs.mkdirSync(dir, { recursive: true });
  const assets = we.info.assets;
  const demos = [];
  if (assets && process.env.LUMINA_DEMOS !== '0') {
    for (const n of fs.readdirSync(path.join(assets, 'effects'))) {
      const d = path.join(assets, 'effects', n, 'preview');
      if (fs.existsSync(path.join(d, 'project.json'))) demos.push(d);
    }
  }
  we.scan([...(settings.get('weExtraDirs') || []), ...demos]);
  let scenes = we.list().filter((i) => i.type === 'scene');
  if (process.env.LUMINA_ONLY) scenes = scenes.filter((i) => process.env.LUMINA_ONLY.split(',').includes(i.id));
  const win = new BrowserWindow({ show: false, webPreferences: { preload: PLAYER_PRELOAD, backgroundThrottling: false } });
  await win.loadFile(PLAYER_HTML);
  const results = [];
  const t0 = Date.now();
  for (const it of scenes) {
    const base = JSON.stringify(`lumina-we://w/${it.id}/vfs/`);
    const r = await win.webContents.executeJavaScript(`(async () => {
      const c = document.createElement('canvas');
      c.style.cssText = 'position:fixed;width:64px;height:64px';
      document.body.appendChild(c);
      const sc = new WeScene(c, ${base}, { compileOnly: true, sceneFile: ${JSON.stringify(it.file || "scene.json")} });
      let out;
      try { const st = await sc.load(); out = { ok: true, ...st }; }
      catch (e) { out = { ok: false, error: e.message, failures: sc.stats.failures, compiled: sc.stats.compiled }; }
      sc.destroy(); c.remove();
      return out;
    })()`);
    results.push({ id: it.id, title: it.title, ...r });
  }
  fs.writeFileSync(path.join(dir, 'compile.json'), JSON.stringify(results, null, 1));
  const fails = results.flatMap((r) => (r.failures || []).map((x) => ({ id: r.id, ...x })));
  console.log('COMPILE scenes', results.length, 'ok', results.filter((r) => r.ok).length, 'effects', results.reduce((a, r) => a + (r.effects || 0), 0), 'failed', fails.length, 'programs', results.reduce((a, r) => a + (r.compiled || []).length, 0), 'ms', Date.now() - t0);
  quitting = true;
  app.quit();
}

// Dev/testing: renders every Wallpaper Engine scene once and reports what worked.
async function devSceneSurvey(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const display = displaysInfo()[0];
  if (process.env.LUMINA_DEMOS_ONLY) {
    const demos = fs.readdirSync(path.join(we.info.assets, 'effects')).map((n) => path.join(we.info.assets, 'effects', n, 'preview')).filter((d) => fs.existsSync(path.join(d, 'project.json')));
    we.scan(demos);
  }
  let scenes = we.list().filter((i) => i.type === 'scene' || (process.env.LUMINA_SURVEY_WEB && i.type === 'web') || (process.env.LUMINA_SURVEY_VIDEO && i.type === 'video'));
  if (process.env.LUMINA_DEMOS_ONLY) scenes = scenes.filter((i) => i.id.endsWith('_preview'));
  if (process.env.LUMINA_ONLY) scenes = scenes.filter((i) => process.env.LUMINA_ONLY.split(',').includes(i.id));
  const report = [];
  const logs = [];
  const savedAssignments = settings.get('assignments'); // the survey runs on the real profile
  await wait(3000);
  for (const item of scenes) {
    applyWallpaper(item.id, display.id);
    await wait(300);
    const entry = walls.get(display.id);
    const onLog = (e, ...args) => logs.push(`${item.id} ${e.message ?? args[1]}`);
    entry.win.webContents.on('console-message', onLog);
    let res = null;
    if (item.type === 'web' || item.type === 'video') res = { ok: true, stats: { layers: 0, effects: 0, effectsSkipped: 0, skipped: [] } };
    for (let i = 0; i < 40 && !res; i++) {
      await wait(250);
      res = await entry.win.webContents.executeJavaScript(`(() => { const c = document.querySelector('#stage .layer:last-child'); if (!c) return null; if (c.dataset.stats) return { ok: true, stats: JSON.parse(c.dataset.stats) }; if (c.dataset.fallback !== undefined) return { ok: false, error: c.dataset.fallback }; return null; })()`);
    }
    // LUMINA_SURVEY_FRAMEJS: evaluated in the wallpaper's own frames now and after the wait.
    const frameProbe = async (tag) => {
      if (!process.env.LUMINA_SURVEY_FRAMEJS) return;
      for (const fr of entry.win.webContents.mainFrame.framesInSubtree) {
        if (fr === entry.win.webContents.mainFrame) continue;
        try { logs.push(`${item.id} FRAME ${tag} ${JSON.stringify(await fr.executeJavaScript(process.env.LUMINA_SURVEY_FRAMEJS))}`); } catch (err) { logs.push(`${item.id} FRAME ${tag} error ${err.message}`); }
      }
    };
    await frameProbe('start');
    // WE reference captures were taken ~6 s into each scene.
    await wait(Number(process.env.LUMINA_SURVEY_WAIT || 6000));
    await frameProbe('end');
    const img = await entry.win.webContents.capturePage();
    // LUMINA_SNAPSHOT_FULL: full-resolution capture plus the real render size (sharpness checks).
    if (process.env.LUMINA_SNAPSHOT_FULL) {
      fs.writeFileSync(path.join(dir, `${item.id}.full.png`), img.toPNG());
      // Sharpness: mean luminance gradient at full resolution (higher = crisper).
      const fb = img.toBitmap(); const fw = img.getSize().width; let gsum = 0; let gn = 0;
      for (let y = 0; y < img.getSize().height - 1; y += 2) for (let x = 0; x < fw - 1; x += 2) {
        const o = (y * fw + x) * 4; const L = (p) => fb[p] + fb[p + 1] + fb[p + 2];
        gsum += Math.abs(L(o) - L(o + 4)) + Math.abs(L(o) - L(o + fw * 4)); gn++;
      }
      logs.push(`${item.id} SHARP ${(gsum / gn / 3).toFixed(3)}`);
      const m = await entry.win.webContents.executeJavaScript(`(async () => { const c = document.querySelector('#stage .layer:last-child'); const s = c && c.__scene; const v = c && c.tagName === 'VIDEO' ? c : null;
        const f0 = s ? s.frameNo : 0; const q0 = v && v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : 0;
        await new Promise((r) => setTimeout(r, 3000));
        const fps = s ? (s.frameNo - f0) / 3 : v && v.getVideoPlaybackQuality ? (v.getVideoPlaybackQuality().totalVideoFrames - q0) / 3 : null;
        return { fps, paused: s ? s.paused : v ? v.paused : null, vis: document.visibilityState, win: [innerWidth, innerHeight, devicePixelRatio], tag: c && c.tagName, canvas: c && c.tagName === 'CANVAS' ? [c.width, c.height] : null,
          scene: s ? { w: s.sceneW, h: s.sceneH, texScale: s.texScale, dynScale: s.dynScale ?? 1, fpsCap: s.fpsCap || 0, fxTier: s.fxTier || 0, renderScale: s.opts.renderScale, cost: s.costAvg, gpu: s.gpuAvg } : null,
          video: v ? { w: v.videoWidth, h: v.videoHeight, q: v.getVideoPlaybackQuality ? (({ totalVideoFrames, droppedVideoFrames }) => ({ totalVideoFrames, droppedVideoFrames }))(v.getVideoPlaybackQuality()) : null } : null }; })()`).catch((err) => ({ err: err.message }));
      logs.push(`${item.id} METRICS ${JSON.stringify({ img: img.getSize(), state: entry.state, ...m })}`);
      // Pacing: intervals between presented frames over 5 s (hitches show as a high p95/max).
      const pace = await entry.win.webContents.executeJavaScript(`(async () => { const c = document.querySelector('#stage .layer:last-child'); const s = c && c.__scene; const v = c && c.tagName === 'VIDEO' ? c : null;
        const t = []; const pf = []; const end = performance.now() + 5000;
        if (s) { const r = s.render.bind(s); s.render = (...a) => { t.push(performance.now()); return r(...a); }; await new Promise((ok) => setTimeout(ok, 5000)); delete s.render; }
        else if (v && v.requestVideoFrameCallback) { await new Promise((ok) => { const f = (now, md) => { t.push(now); pf.push(md.presentedFrames); if (now < end) v.requestVideoFrameCallback(f); else ok(); }; v.requestVideoFrameCallback(f); setTimeout(ok, 5500); }); }
        const d = []; for (let i = 1; i < t.length; i++) d.push(t[i] - t[i - 1]); d.sort((a, b) => a - b);
        const q = (p) => d.length ? +d[Math.min(d.length - 1, Math.floor(d.length * p))].toFixed(1) : null;
        return { frames: t.length, mean: d.length ? +(d.reduce((a, b) => a + b, 0) / d.length).toFixed(1) : null, p50: q(0.5), p95: q(0.95), max: d.length ? +d[d.length - 1].toFixed(1) : null, over80: d.filter((x) => x > 80).length, presentedFps: pf.length > 1 ? +((pf[pf.length - 1] - pf[0]) / ((t[t.length - 1] - t[0]) / 1000)).toFixed(1) : null }; })()`).catch((err) => ({ err: err.message }));
      logs.push(`${item.id} PACE ${JSON.stringify(pace)}`);
      // Motion: mean pixel change between captures 500 ms apart (0 = frozen picture).
      let prev = null; const motion = [];
      for (let k = 0; k < 8; k++) {
        const fr = (await entry.win.webContents.capturePage()).resize({ width: 240 });
        const bm = fr.toBitmap();
        if (prev) { let d = 0; for (let j = 0; j < bm.length; j += 4) d += Math.abs(bm[j] - prev[j]) + Math.abs(bm[j + 1] - prev[j + 1]) + Math.abs(bm[j + 2] - prev[j + 2]); motion.push(+(d / (bm.length / 4) / 3).toFixed(2)); }
        if (k === 0 || k === 7) fs.writeFileSync(path.join(dir, `${item.id}.m${k}.jpg`), fr.toJPEG(85));
        prev = bm;
        await wait(500);
      }
      logs.push(`${item.id} MOTION ${JSON.stringify(motion)}`);
    }
    // LUMINA_SNAPSHOT_PNG keeps tiny particles measurable (JPEG smears them).
    if (process.env.LUMINA_SNAPSHOT_PNG) fs.writeFileSync(path.join(dir, `${item.id}.png`), img.resize({ width: 480, quality: 'best' }).toPNG());
    fs.writeFileSync(path.join(dir, `${item.id}.jpg`), img.resize({ width: 480 }).toJPEG(80));
    entry.win.webContents.removeListener('console-message', onLog);
    // Image sanity: share of near-black pixels, mean brightness and colour spread.
    const small = img.resize({ width: 96 });
    const px = small.toBitmap();
    let black = 0; let sum = 0; let sq = 0; const n = px.length / 4;
    for (let k = 0; k < px.length; k += 4) { const l = (px[k] + px[k + 1] + px[k + 2]) / 3; if (l < 6) black++; sum += l; sq += l * l; }
    const mean = sum / n;
    const pix = { black: +(black / n).toFixed(3), mean: +mean.toFixed(1), spread: +Math.sqrt(Math.max(0, sq / n - mean * mean)).toFixed(1) };
    report.push({ id: item.id, title: item.title, pix, ...(res || { ok: false, error: 'timeout' }) });
    console.log('SCENE', item.id, JSON.stringify(res));
  }
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(dir, 'logs.txt'), logs.join('\n'));
  settings.set({ assignments: savedAssignments });
  quitting = true;
  app.quit();
}

// Dev/testing: LUMINA_SEQUENCE="we-1:12,we-2:20,..." switches wallpapers like a user would (id:seconds)
// and logs once a second whether the picture really moves (scene frames, video time), plus GPU crashes.
async function devSequence(spec) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const display = displaysInfo()[0];
  const saved = settings.get('assignments');
  const t0 = Date.now();
  const log = (...a) => console.log('SEQ', ((Date.now() - t0) / 1000).toFixed(1), ...a);
  app.on('child-process-gone', (_e, d) => log('CHILD-GONE', d.type, d.reason, d.exitCode));
  log('T0', t0);
  await wait(4000);
  for (const step of spec.split(',')) {
    const [id, secs] = step.split(':');
    const ta = Date.now();
    applyWallpaper(id, display.id);
    log('APPLY', id);
    // Time until the new wallpaper is live (scene rendered, video playing, page loaded).
    for (let k = 0; k < 150; k++) {
      await wait(100);
      const e = walls.get(display.id);
      const live = e && !e.win.isDestroyed() && await e.win.webContents.executeJavaScript(`(() => { const c = document.querySelector('#stage .layer:last-child'); if (!c) return false; if (c.__scene) return !!c.dataset.stats; if (c.tagName === 'VIDEO') return c.readyState >= 3 && !c.paused; if (c.tagName === 'IFRAME') return true; return !!c.dataset.fallback; })()`).catch(() => false);
      if (live) { log('LIVE', id, Date.now() - ta, 'ms'); break; }
    }
    let prev = null;
    for (let s = 0; s < Number(secs || 10); s++) {
      await wait(1000);
      const entry = walls.get(display.id);
      if (!entry || entry.win.isDestroyed()) { log('NO-WALL'); continue; }
      const st = await entry.win.webContents.executeJavaScript(`(() => { const c = document.querySelector('#stage .layer:last-child'); const sc = c && c.__scene; const v = c && c.tagName === 'VIDEO' ? c : null;
        return { tag: c && c.tagName, layers: document.querySelectorAll('#stage .layer').length, fallback: c && c.dataset.fallback, f: sc ? sc.frameNo : null, dyn: sc ? +(sc.dynScale ?? 1).toFixed(2) : null, cap: sc ? sc.fpsCap || 0 : null, tier: sc ? sc.fxTier || 0 : null, rs: sc ? sc.opts.renderScale : null, cost: sc && sc.costAvg != null ? +sc.costAvg.toFixed(1) : null, gpu: sc && sc.gpuAvg != null ? +sc.gpuAvg.toFixed(1) : null, paused: sc ? sc.paused : v ? v.paused : null,
          vt: v ? +v.currentTime.toFixed(2) : null, vf: v && v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : null, ready: v ? v.readyState : null }; })()`).catch((err) => ({ err: err.message }));
      const d = prev ? { df: st.f != null && prev.f != null ? st.f - prev.f : null, dvt: st.vt != null && prev.vt != null ? +(st.vt - prev.vt).toFixed(2) : null, dvf: st.vf != null && prev.vf != null ? st.vf - prev.vf : null } : {};
      log('STATE', id, `t+${((Date.now() - ta) / 1000).toFixed(0)}`, JSON.stringify({ ...st, ...d }));
      // Processes: type:pid:cpu% (of one core):working set MB:private MB ("wall" = this display's page).
      const wpid = entry.win.webContents.getOSProcessId();
      // LUMINA_SEQ_FRAMEJS: evaluated in the wallpaper's own frames (web wallpapers) every second.
      if (process.env.LUMINA_SEQ_FRAMEJS) {
        for (const fr of entry.win.webContents.mainFrame.framesInSubtree) {
          if (fr === entry.win.webContents.mainFrame) continue;
          try { log('FRAME', JSON.stringify(await fr.executeJavaScript(process.env.LUMINA_SEQ_FRAMEJS))); } catch (err) { log('FRAME error', err.message); }
        }
      }
      log('PROC', app.getAppMetrics().map((m) => `${m.pid === wpid ? 'wall' : m.type === 'Utility' ? 'U-' + String(m.serviceName || m.name || '').replace(/[^A-Za-z]/g, '') : m.type}:${m.pid}:${m.cpu.percentCPUUsage.toFixed(1)}:${Math.round(m.memory.workingSetSize / 1024)}:${Math.round((m.memory.privateBytes || 0) / 1024)}`).join(' '));
      prev = st;
    }
  }
  settings.set({ assignments: saved });
  quitting = true;
  app.quit();
}

// Dev/testing: saves PNGs of the UI and of each wallpaper layer, then quits.
async function devSnapshot(dir) {
  if (process.env.LUMINA_SURVEY) return devSceneSurvey(dir);
  fs.mkdirSync(dir, { recursive: true });
  await new Promise((r) => setTimeout(r, Number(process.env.LUMINA_SNAPSHOT_DELAY || 6000)));
  if (process.env.LUMINA_SNAPSHOT_JS) {
    try { console.log('js result', await mainWin.webContents.executeJavaScript(process.env.LUMINA_SNAPSHOT_JS)); } catch (err) { console.log('js error', err.message); }
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (process.env.LUMINA_SNAPSHOT_CLOSEUI && mainWin) { mainWin.close(); await new Promise((r) => setTimeout(r, 3000)); }
  if (mainWin) {
    const ui = await mainWin.webContents.capturePage();
    fs.writeFileSync(path.join(dir, 'ui.png'), ui.toPNG());
  }
  // LUMINA_SNAPSHOT_SCREEN: the window as composited on screen (acrylic backdrop included).
  if (process.env.LUMINA_SNAPSHOT_SCREEN && mainWin) {
    mainWin.setAlwaysOnTop(true);
    mainWin.show();
    mainWin.focus();
    await new Promise((r) => setTimeout(r, 1500));
    const b = mainWin.getBounds();
    const d = screen.getDisplayMatching(b);
    const sf = d.scaleFactor;
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: d.size.width * sf, height: d.size.height * sf } });
    const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[0];
    if (src) {
      const crop = src.thumbnail.crop({ x: Math.round((b.x - d.bounds.x) * sf), y: Math.round((b.y - d.bounds.y) * sf), width: Math.round(b.width * sf), height: Math.round(b.height * sf) });
      fs.writeFileSync(path.join(dir, 'screen.png'), crop.toPNG());
    }
    mainWin.setAlwaysOnTop(false);
    mainWin.hide();
  }
  for (const [id, entry] of walls) {
    const inner = await entry.win.webContents.executeJavaScript(`(async () => {
      const f = document.querySelector('iframe');
      let fps = null;
      if (f) try { const w = f.contentWindow; let c = 0; let on = true; (function k() { c++; if (on) w.requestAnimationFrame(k); })(); await new Promise((r) => setTimeout(r, 2000)); on = false; fps = c / 2; } catch { fps = "cross-origin"; }
      return [innerWidth, innerHeight, devicePixelRatio, fps];
    })()`);
    console.log('WALL', id, 'target', JSON.stringify(entry.phys), 'drawn', JSON.stringify(desktop.metrics(entry.win, entry.host)), 'viewport+fps', JSON.stringify(inner));
    if (process.env.LUMINA_SNAPSHOT_FRAMEJS) {
      for (const fr of entry.win.webContents.mainFrame.framesInSubtree) {
        if (!fr.url.startsWith('lumina-we:')) continue;
        try { console.log('FRAME', fr.url, JSON.stringify(await fr.executeJavaScript(process.env.LUMINA_SNAPSHOT_FRAMEJS))); } catch (err) { console.log('FRAME error', err.message); }
      }
    }
    const img = await entry.win.webContents.capturePage();
    fs.writeFileSync(path.join(dir, `wall-${id}.png`), img.resize({ width: 960 }).toPNG());
  }
  app.getAppMetrics(); // prime CPU counters
  await new Promise((r) => setTimeout(r, 3000));
  let total = 0;
  for (const m of app.getAppMetrics()) {
    total += m.memory.workingSetSize;
    console.log('PROC', m.type.padEnd(8), (m.serviceName || m.name || '').padEnd(24), 'private', ((m.memory.privateBytes || 0) / 1024).toFixed(0) + 'MB', `${(m.memory.workingSetSize / 1024).toFixed(0)} MB`, `cpu ${m.cpu.percentCPUUsage.toFixed(1)}%`);
  }
  console.log('TOTAL', `${(total / 1024).toFixed(0)} MB`);
  console.log('SNAPSHOT', JSON.stringify({ displays: displaysInfo().map((d) => d.id), walls: [...walls.keys()], items: allItems().length }));
  quitting = true;
  app.quit();
}

app.on('window-all-closed', () => { /* keep running in the tray */ });

app.on('before-quit', () => {
  quitting = true;
  settings?.flush();
  mediaFeed?.dispose();
  const had = walls.size > 0;
  for (const id of [...walls.keys()]) destroyWall(id);
  if (had && !settings?.get('replaceWindowsWallpaper')) desktop.refreshStaticWallpaper();
});
