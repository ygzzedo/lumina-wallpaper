// Reads the user's local Wallpaper Engine library (subscribed Workshop items and own projects)
// in place, without copying, and serves it to the player through the `lumina-we://` protocol.
//
//   lumina-we://w/<id>/<relative path>        files of a web wallpaper (HTML gets the compat shim injected)
//   lumina-we://w/<id>/vfs/<path>             scene virtual filesystem: scene.pkg -> project dir -> WE assets
//   lumina-we://w/<id>/__lumina/shim.js       the Wallpaper Engine web API compatibility shim
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const WE_APP_ID = '431960';
const SUPPORTED = new Set(['video', 'web', 'scene']);
const MIME = {
  '.html': 'text/html', '.htm': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.frag': 'text/plain', '.vert': 'text/plain', '.h': 'text/plain', '.glsl': 'text/plain', '.txt': 'text/plain',
};
const KNOWN_LABELS = {
  ui_browse_properties_scheme_color: 'Cor do esquema',
  ui_browse_properties_alignment: 'Alinhamento',
  ui_browse_properties_volume: 'Volume',
};
const LANGS = ['pt-br', 'pt-pt', 'pt', 'en-us', 'en'];

// ---------------------------------------------------------------- discovery

function steamRoot() {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { encoding: 'utf8', windowsHide: true });
    const m = out.match(/SteamPath\s+REG_\w+\s+(.+)/);
    if (m) return path.normalize(m[1].trim());
  } catch { /* Steam not installed */ }
  return null;
}

function steamLibraries() {
  const root = steamRoot();
  const libs = new Set();
  if (root) {
    libs.add(root);
    try {
      const vdf = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(path.normalize(m[1].replace(/\\\\/g, '\\')));
    } catch { /* no extra libraries */ }
  }
  return [...libs];
}

/** Finds workshop folders, WE's own project folders and the assets directory. */
function locate(extraDirs = []) {
  const contentDirs = [];
  let assets = null;
  let appDir = null;
  for (const lib of steamLibraries()) {
    const ws = path.join(lib, 'steamapps', 'workshop', 'content', WE_APP_ID);
    if (fs.existsSync(ws)) contentDirs.push({ dir: ws, kind: 'workshop' });
    const app = path.join(lib, 'steamapps', 'common', 'wallpaper_engine');
    if (fs.existsSync(app)) {
      appDir = appDir || app;
      if (!assets && fs.existsSync(path.join(app, 'assets'))) assets = path.join(app, 'assets');
      for (const sub of ['myprojects', 'defaultprojects']) {
        const p = path.join(app, 'projects', sub);
        if (fs.existsSync(p)) contentDirs.push({ dir: p, kind: sub });
      }
    }
  }
  for (const d of extraDirs) if (d && fs.existsSync(d)) contentDirs.push({ dir: d, kind: 'extra' });
  return { contentDirs, assets, appDir };
}

// ---------------------------------------------------------------- project.json helpers

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

function stripMarkup(s) {
  return String(s ?? '').replace(/<[^>]*>/g, '').replace(/\[[^\]]*\]/g, '').replace(/&nbsp;/g, ' ').trim();
}

function localize(text, loc) {
  if (typeof text !== 'string') return '';
  if (KNOWN_LABELS[text]) return KNOWN_LABELS[text];
  for (const lang of LANGS) {
    const table = loc && (loc[lang] || loc[lang.toUpperCase()]);
    if (table && table[text]) return stripMarkup(table[text]);
  }
  if (/^ui_/i.test(text)) {
    return text.replace(/^ui_(browse_properties_|editor_properties_)?/i, '').replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  }
  return stripMarkup(text);
}

/** Converts WE's general.properties into editable property definitions. */
function parseProperties(general) {
  const props = (general && general.properties) || {};
  const loc = general && general.localization;
  const out = [];
  for (const [name, p] of Object.entries(props)) {
    if (!p || typeof p !== 'object') continue;
    const type = String(p.type || '').toLowerCase();
    const def = {
      name,
      type,
      label: localize(p.text, loc) || name,
      order: Number(p.order) || 0,
      value: p.value,
    };
    if (type === 'slider') Object.assign(def, { min: Number(p.min ?? 0), max: Number(p.max ?? 100), step: p.fraction ? Number(p.step || 0.01) || 0.01 : 1 });
    if (type === 'combo') def.options = (p.options || []).map((o) => ({ label: localize(o.label, loc) || String(o.value), value: o.value }));
    // file/directory pickers are still delivered (empty when unset): wallpapers fall back to their bundled media.
    if (type === 'file' || type === 'directory') def.value = p.value ?? '';
    else if (!['slider', 'combo', 'bool', 'color', 'textinput', 'text'].includes(type)) continue;
    out.push(def);
  }
  return out.sort((a, b) => a.order - b.order);
}

// ---------------------------------------------------------------- scene.pkg

class Pkg {
  constructor(file) {
    this.file = file;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 4 * 1024 * 1024));
      fs.readSync(fd, head, 0, head.length, 0);
      let o = 0;
      const u32 = () => { const v = head.readUInt32LE(o); o += 4; return v; };
      const str = () => { const n = u32(); const s = head.toString('utf8', o, o + n); o += n; return s; };
      this.magic = str();
      const count = u32();
      this.entries = new Map();
      for (let i = 0; i < count; i++) {
        const name = str().replace(/\\/g, '/');
        this.entries.set(name.toLowerCase(), { name, off: u32(), len: u32() });
      }
      this.base = o;
    } finally {
      fs.closeSync(fd);
    }
  }

  read(name) {
    const e = this.entries.get(name.toLowerCase());
    if (!e) return null;
    const buf = Buffer.alloc(e.len);
    const fd = fs.openSync(this.file, 'r');
    try { fs.readSync(fd, buf, 0, e.len, this.base + e.off); } finally { fs.closeSync(fd); }
    return buf;
  }
}

// ---------------------------------------------------------------- library

class WallpaperEngineLibrary {
  constructor({ shimFile, onChange }) {
    this.shimFile = shimFile;
    this.onChange = onChange;
    this.items = new Map();
    this.watchers = [];
    this.pkgs = new Map();
    this.assetIndex = null;
    this.info = { found: false, contentDirs: [], assets: null };
  }

  scan(extraDirs = []) {
    const { contentDirs, assets, appDir } = locate(extraDirs);
    this.info = { found: contentDirs.length > 0 || !!appDir, contentDirs: contentDirs.map((c) => c.dir), assets, appDir };
    if (assets !== this.assets) { this.assets = assets; this.assetIndex = null; }
    this.items.clear();
    this.pkgs.clear();
    for (const { dir, kind } of contentDirs) {
      let names = [];
      // A folder that is itself a project (has project.json) counts as one wallpaper.
      const single = fs.existsSync(path.join(dir, 'project.json'));
      try { names = single ? [`${path.basename(path.dirname(dir))}_${path.basename(dir)}`] : fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        const pdir = single ? dir : path.join(dir, name);
        let pj;
        try { pj = readJson(path.join(pdir, 'project.json')); } catch { continue; }
        const type = String(pj.type || '').toLowerCase();
        if (!SUPPORTED.has(type) || !pj.file) continue;
        const id = 'we-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
        if (this.items.has(id)) continue;
        const mainFile = type === 'scene' && fs.existsSync(path.join(pdir, 'scene.pkg')) ? path.join(pdir, 'scene.pkg') : path.join(pdir, pj.file);
        if (!fs.existsSync(mainFile)) continue;
        let size = 0;
        try { size = fs.statSync(mainFile).size; } catch { /* ignore */ }
        const preview = pj.preview && fs.existsSync(path.join(pdir, pj.preview)) ? path.join(pdir, pj.preview) : null;
        const workshopId = pj.workshopid || (kind === 'workshop' && /^\d+$/.test(name) ? name : null);
        this.items.set(id, {
          id,
          source: 'we',
          title: stripMarkup(pj.title) || name,
          type,
          dir: pdir,
          file: pj.file,
          filePath: type === 'video' ? path.join(pdir, pj.file) : mainFile,
          previewPath: preview,
          previewVersion: 0,
          tags: (pj.tags || []).map((t) => String(t).toLowerCase()),
          size,
          createdAt: (() => { try { return fs.statSync(pdir).mtimeMs; } catch { return 0; } })(),
          workshopId: workshopId ? String(workshopId) : null,
          contentRating: pj.contentrating || null,
          weProps: parseProperties(pj.general),
          readOnly: true,
        });
      }
    }
    this.watch(contentDirs.map((c) => c.dir));
    return this.list();
  }

  watch(dirs) {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    let timer = null;
    for (const dir of dirs) {
      try {
        // New subscriptions appear as new folders; rescan once things settle.
        this.watchers.push(fs.watch(dir, () => {
          clearTimeout(timer);
          timer = setTimeout(() => this.onChange && this.onChange(), 2500);
        }));
      } catch { /* folder not watchable */ }
    }
  }

  list() { return [...this.items.values()]; }
  get(id) { return this.items.get(id); }

  pkgFor(item) {
    if (!this.pkgs.has(item.id)) {
      const file = path.join(item.dir, 'scene.pkg');
      this.pkgs.set(item.id, fs.existsSync(file) ? new Pkg(file) : null);
    }
    return this.pkgs.get(item.id);
  }

  /** Index of WE's built-in assets, including the per-effect folders (assets/effects/<name>/...). */
  buildAssetIndex() {
    const index = new Map();
    if (!this.assets) return index;
    const walk = (base, dir) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name === 'preview') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(base, full);
        else {
          const rel = path.relative(base, full).replace(/\\/g, '/').toLowerCase();
          if (!index.has(rel)) index.set(rel, full);
        }
      }
    };
    const effects = path.join(this.assets, 'effects');
    try {
      for (const e of fs.readdirSync(effects, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(effects, e.name), path.join(effects, e.name));
    } catch { /* no effects dir */ }
    return index;
  }

  resolveAsset(rel) {
    if (!this.assets) return null;
    const direct = path.join(this.assets, rel);
    if (isInside(this.assets, direct) && fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
    if (!this.assetIndex) this.assetIndex = this.buildAssetIndex();
    return this.assetIndex.get(rel.toLowerCase()) || null;
  }

  /** Scene virtual filesystem lookup. Returns a Buffer or null. */
  readVfs(item, rel) {
    rel = rel.replace(/\\/g, '/').replace(/^\/+/, '');
    const pkg = this.pkgFor(item);
    if (pkg) {
      const buf = pkg.read(rel);
      if (buf) return buf;
    }
    const loose = path.join(item.dir, rel);
    if (isInside(item.dir, loose) && fs.existsSync(loose) && fs.statSync(loose).isFile()) return fs.readFileSync(loose);
    const asset = this.resolveAsset(rel);
    return asset ? fs.readFileSync(asset) : null;
  }

  /** Protocol handler for lumina-we:// (registered by main.js). */
  async handle(request, userProps) {
    const url = new URL(request.url);
    const parts = decodeURIComponent(url.pathname).split('/').filter(Boolean);
    const id = parts.shift();
    const item = this.items.get(id);
    if (!item) return new Response('not found', { status: 404 });
    const rel = parts.join('/');
    const type = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
    const headers = (p) => ({ 'content-type': type(p), 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });

    if (rel === '__lumina/shim.js') return new Response(fs.readFileSync(this.shimFile), { headers: headers('x.js') });

    if (parts[0] === 'vfs') {
      const buf = this.readVfs(item, parts.slice(1).join('/'));
      return buf ? new Response(buf, { headers: headers(rel) }) : new Response('not found', { status: 404 });
    }

    const file = path.join(item.dir, rel);
    if (!isInside(item.dir, file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response('not found', { status: 404 });
    if (/\.html?$/i.test(file)) {
      let html = fs.readFileSync(file, 'utf8');
      const cfg = JSON.stringify({ id: item.id, props: userProps || {} }).replace(/</g, '\\u003c');
      const inject = `<script>window.__LUMINA_WE__=${cfg};</script><script src="lumina-we://w/${item.id}/__lumina/shim.js"></script>`;
      if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m) => m + inject);
      else if (/<html[^>]*>/i.test(html)) html = html.replace(/<html[^>]*>/i, (m) => m + inject);
      else html = inject + html;
      return new Response(html, { headers: headers(file) });
    }
    // Stream other files (videos inside web wallpapers can be large); keeps range requests working.
    const { net } = require('electron');
    return net.fetch(pathToFileURL(file).href, { headers: request.headers });
  }
}

function isInside(root, p) {
  const rel = path.relative(root, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

module.exports = { WallpaperEngineLibrary, WE_APP_ID };
