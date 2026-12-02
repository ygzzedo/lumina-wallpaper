const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  assignments: {},          // displayId -> wallpaperId
  props: {},                // wallpaperId -> { volume, rate, fit, muted }
  paused: false,
  muted: false,
  masterVolume: 80,
  onFocused: 'keep',        // other app focused:    keep | mute | pause
  onMaximized: 'keep',      // other app maximized:  keep | mute | pause
  onFullscreen: 'pause',    // other app fullscreen: keep | mute | pause
  startWithWindows: false,
  fps: 30,                  // frame cap for web wallpapers (0 = monitor refresh rate)
  accent: '#7c5cff',
  gridSize: 2,              // 1 small, 2 medium, 3 large
  sort: 'recent',
  samplesInstalled: false,
  // Appearance & behaviour
  language: 'auto',         // auto | pt-BR | en | es
  theme: 'graphite',        // graphite | midnight | slate | light | contrast | amoled
  uiScale: 1,               // 0.9 | 1 | 1.1 | 1.2
  density: 'comfortable',   // compact | comfortable
  radius: 'soft',           // sharp | soft | round
  reduceMotion: false,
  transparency: true,       // Windows 11 acrylic behind the UI window
  animatedThumbs: 'hover',  // always | hover | never
  showCardTitles: true,
  applyOnClick: true,       // clicking a wallpaper switches it right away (WE style); OK closes
  // Performance
  quality: 'high',          // low | medium | high | ultra (render scale for scenes)
  renderScale: 1,
  adaptive: true,           // lower internal resolution of heavy scenes instead of dropping frames
  onBattery: 'keep',
  priority: 'below',        // below | normal
  // Windows integration
  replaceWindowsWallpaper: false,
  originalWindowsWallpaper: '',
  // First run
  termsAccepted: 0,         // version of the terms the user accepted
  weEnabled: true,          // show the local Wallpaper Engine library
  weExtraDirs: [],          // extra folders with WE projects
};

const DEFAULT_PROPS = { volume: 50, rate: 1, fit: 'cover', muted: false };

class Settings {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    this.data = { ...DEFAULTS };
    try {
      Object.assign(this.data, JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch { /* first run */ }
    this.timer = null;
  }

  get(key) { return this.data[key]; }

  set(patch) {
    Object.assign(this.data, patch);
    this.save();
  }

  propsFor(id) { return { ...DEFAULT_PROPS, ...(this.data.props[id] || {}) }; }

  setProps(id, patch) {
    this.data.props[id] = { ...this.propsFor(id), ...patch };
    this.save();
    return this.data.props[id];
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 200);
  }

  flush() {
    clearTimeout(this.timer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
}

module.exports = { Settings, DEFAULT_PROPS };
