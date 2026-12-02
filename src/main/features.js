// Main-process features: Wallpaper Engine migration, Windows wallpaper sync, cursor feed, uploads.
const fs = require('fs');
const path = require('path');
const desktop = require('./desktop');

// ---------------------------------------------------------------- Wallpaper Engine migration

const PLAYBACK = { run: 'keep', mute: 'mute', pause: 'pause', stop: 'pause' };
const LANG = { brazilian: 'pt-BR', portuguese: 'pt-BR', english: 'en', spanish: 'es', latam: 'es' };

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

/** Reads WE's config.json and returns what Lumina can take over. */
function readWeConfig(appDir) {
  if (!appDir) return null;
  const file = path.join(appDir, 'config.json');
  if (!fs.existsSync(file)) return null;
  let cfg;
  try { cfg = readJson(file); } catch { return null; }
  // config.json is keyed by Windows user name; take the first profile that has settings.
  const profile = Object.values(cfg).find((v) => v && v.general && v.general.user);
  if (!profile) return null;
  const u = profile.general.user;
  const patch = {};
  if (Number.isFinite(Number(u.fps)) && Number(u.fps) > 0) patch.fps = Math.min(144, Number(u.fps));
  if (PLAYBACK[u.playbackfocus]) patch.onFocused = PLAYBACK[u.playbackfocus];
  if (PLAYBACK[u.playbackmaximized]) patch.onMaximized = PLAYBACK[u.playbackmaximized];
  if (PLAYBACK[u.playbackfullscreen]) patch.onFullscreen = PLAYBACK[u.playbackfullscreen];
  if (PLAYBACK[u.playbackonbattery]) patch.onBattery = PLAYBACK[u.playbackonbattery];
  if (typeof u.autostart === 'boolean') patch.startWithWindows = u.autostart;
  if (typeof u.overridewallpaper === 'boolean') patch.replaceWindowsWallpaper = u.overridewallpaper;
  if (u.resolution === 'half') patch.renderScale = 0.5;
  else if (u.resolution === 'full') patch.renderScale = 1;
  if (u.preset) patch.quality = { low: 'low', medium: 'medium', high: 'high', ultra: 'ultra' }[u.preset] || 'medium';
  if (u.processpriority) patch.priority = /below|low/i.test(u.processpriority) ? 'below' : 'normal';
  const lang = LANG[String(u.steamlanguage || '').toLowerCase()] || (u.language && u.language !== 'default' ? LANG[u.language] : null);
  if (lang) patch.language = lang;
  if (u.uiskin) patch.theme = u.uiskin === 'light' ? 'light' : 'graphite';
  const selected = ((profile.general.wallpaperconfig || {}).selectedwallpapers) || {};
  // Monitor0, Monitor1... -> wallpaper file paths
  const wallpapers = Object.entries(selected)
    .map(([k, v]) => ({ monitor: Number(String(k).replace(/\D/g, '')) || 0, file: v && v.file }))
    .filter((x) => x.file);
  return { patch, wallpapers, raw: { fps: u.fps, playbackfocus: u.playbackfocus, playbackmaximized: u.playbackmaximized, playbackfullscreen: u.playbackfullscreen, autostart: u.autostart, overridewallpaper: u.overridewallpaper, resolution: u.resolution, preset: u.preset } };
}

/** Maps WE's selected wallpaper files to Lumina item ids. */
function matchWeWallpapers(wallpapers, weItems) {
  const norm = (p) => path.normalize(String(p)).toLowerCase();
  return wallpapers.map((w) => {
    const dir = norm(path.dirname(w.file));
    const item = weItems.find((i) => norm(i.dir) === dir);
    return { monitor: w.monitor, id: item ? item.id : null, file: w.file };
  });
}

// ---------------------------------------------------------------- Windows wallpaper sync

/**
 * Optional: makes the regular Windows wallpaper a snapshot of the live one (like WE's
 * "override wallpaper"), so the desktop looks right before Lumina starts, after it quits,
 * on the lock screen transition and in Task View.
 */
class WindowsWallpaperSync {
  constructor({ dir, settings }) {
    this.dir = dir;
    this.settings = settings;
    this.timer = null;
  }

  enable() {
    if (!this.settings.get('originalWindowsWallpaper')) {
      const cur = desktop.getStaticWallpaper();
      // Do not remember our own snapshot as the "original".
      if (cur && !cur.startsWith(this.dir)) this.settings.set({ originalWindowsWallpaper: cur });
    }
  }

  restore() {
    clearTimeout(this.timer);
    const orig = this.settings.get('originalWindowsWallpaper');
    if (orig && fs.existsSync(orig)) desktop.setStaticWallpaper(orig);
    this.settings.set({ originalWindowsWallpaper: '' });
  }

  /** Captures the wallpaper window after it settled and sets it as the Windows wallpaper. */
  schedule(getWin, delay = 3000) {
    clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      try {
        const win = getWin();
        if (!win || win.isDestroyed()) return;
        const img = await win.webContents.capturePage();
        if (img.isEmpty()) return;
        fs.mkdirSync(this.dir, { recursive: true });
        // Alternate file names: Windows caches by path and would not refresh otherwise.
        const name = `lumina-desktop-${Date.now() % 2 ? 'a' : 'b'}.jpg`;
        for (const f of fs.readdirSync(this.dir)) if (f.startsWith('lumina-desktop-') && f !== name) { try { fs.unlinkSync(path.join(this.dir, f)); } catch { /* in use */ } }
        const file = path.join(this.dir, name);
        fs.writeFileSync(file, img.toJPEG(92));
        desktop.setStaticWallpaper(file);
      } catch (err) {
        console.warn('windows wallpaper sync', err.message);
      }
    }, delay);
  }
}

// ---------------------------------------------------------------- cursor feed

/** Sends the cursor position (normalized per display, top-left origin) to scene wallpapers. */
function startPointerFeed({ getWalls, isPaused }) {
  let last = '';
  return setInterval(() => {
    if (isPaused()) return;
    const scenes = [...getWalls().values()].filter((e) => e.ready && e.isScene && !e.state.paused);
    if (!scenes.length) return;
    const c = desktop.cursorPos();
    if (!c) return;
    const key = `${c.x},${c.y}`;
    if (key === last) return;
    last = key;
    for (const e of scenes) {
      const p = e.phys;
      e.win.webContents.send('player:pointer', [(c.x - p.x) / p.width, (c.y - p.y) / p.height]);
    }
  }, 33);
}

module.exports = { readWeConfig, matchWeWallpapers, WindowsWallpaperSync, startPointerFeed };
