// Local wallpaper library. Each wallpaper is a folder with a project.json:
//   { id, title, type: 'video' | 'image' | 'web', file, tags, createdAt }
// plus the media file (or a whole web folder) and a generated preview.jpg.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VIDEO_EXT = ['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.ogv'];
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif'];
const WEB_EXT = ['.html', '.htm'];

function typeOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (VIDEO_EXT.includes(ext)) return 'video';
  if (IMAGE_EXT.includes(ext)) return 'image';
  if (WEB_EXT.includes(ext)) return 'web';
  return null;
}

function newId() {
  return Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

function prettyTitle(file) {
  return path.basename(file, path.extname(file)).replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Sem título';
}

function dirSize(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((sum, f) => sum + dirSize(path.join(p, f)), 0);
}

class Library {
  constructor(root) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
    this.items = new Map();
  }

  dirOf(id) { return path.join(this.root, id); }

  scan() {
    this.items.clear();
    for (const name of fs.readdirSync(this.root)) {
      const dir = path.join(this.root, name);
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
        meta.id = name;
        this.items.set(name, this.describe(meta));
      } catch { /* not a wallpaper folder */ }
    }
    return this.list();
  }

  describe(meta) {
    const dir = this.dirOf(meta.id);
    const previewPath = path.join(dir, 'preview.jpg');
    const hasPreview = fs.existsSync(previewPath);
    let size = meta.size;
    if (size == null) {
      try { size = dirSize(dir); } catch { size = 0; }
    }
    return {
      ...meta,
      size,
      tags: meta.tags || [],
      filePath: path.join(dir, meta.file),
      previewPath: hasPreview ? previewPath : null,
      previewVersion: hasPreview ? fs.statSync(previewPath).mtimeMs : 0,
    };
  }

  list() { return [...this.items.values()]; }
  get(id) { return this.items.get(id); }

  writeMeta(id, meta) {
    const clean = {
      id, title: meta.title, type: meta.type, file: meta.file, tags: meta.tags || [], createdAt: meta.createdAt, size: meta.size, builtin: !!meta.builtin,
      description: meta.description || '', rating: meta.rating || 'everyone', author: meta.author || '',
    };
    fs.writeFileSync(path.join(this.dirOf(id), 'project.json'), JSON.stringify(clean, null, 2));
    const item = this.describe(clean);
    this.items.set(id, item);
    return item;
  }

  /** Copies a single video / image / html file into the library. */
  importFile(src) {
    const type = typeOf(src);
    if (!type) throw new Error(`Formato não suportado: ${path.basename(src)}`);
    // A lone .html file is copied by itself; wallpapers with assets are imported as a folder.
    const id = newId();
    const dir = this.dirOf(id);
    fs.mkdirSync(dir, { recursive: true });
    const file = type === 'web' ? 'index.html' : 'media' + path.extname(src).toLowerCase();
    fs.copyFileSync(src, path.join(dir, file));
    return this.writeMeta(id, { title: prettyTitle(src), type, file, createdAt: Date.now(), size: fs.statSync(src).size });
  }

  /** Copies a web wallpaper folder (must contain index.html, or `entry`). */
  importFolder(srcDir, entry) {
    entry = entry || ['index.html', 'index.htm'].find((f) => fs.existsSync(path.join(srcDir, f)));
    if (!entry) throw new Error('A pasta precisa conter um index.html');
    let title = path.basename(srcDir);
    let tags = [];
    try {
      // Reuse metadata if the folder is itself an exported wallpaper.
      const meta = JSON.parse(fs.readFileSync(path.join(srcDir, 'project.json'), 'utf8'));
      if (meta.title) title = meta.title;
      if (Array.isArray(meta.tags)) tags = meta.tags;
    } catch { /* plain folder */ }
    const id = newId();
    const dir = this.dirOf(id);
    fs.cpSync(srcDir, dir, { recursive: true, filter: (s) => path.basename(s) !== 'preview.jpg' });
    return this.writeMeta(id, { title, type: 'web', file: entry, tags, createdAt: Date.now(), size: dirSize(dir) });
  }

  /** Installs a bundled sample, keeping its stable id so it is only copied once. */
  installSample(srcDir) {
    const meta = JSON.parse(fs.readFileSync(path.join(srcDir, 'project.json'), 'utf8'));
    const dir = this.dirOf(meta.id);
    if (fs.existsSync(dir)) return null;
    // Manual copy: inside the packaged app the samples live in app.asar, which fs.cpSync can't read.
    const copy = (from, to) => {
      fs.mkdirSync(to, { recursive: true });
      for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        const a = path.join(from, e.name); const b = path.join(to, e.name);
        if (e.isDirectory()) copy(a, b); else fs.writeFileSync(b, fs.readFileSync(a));
      }
    };
    copy(srcDir, dir);
    return this.writeMeta(meta.id, { ...meta, builtin: true, createdAt: meta.createdAt || 0, size: dirSize(dir) });
  }

  /**
   * Upload: adds a wallpaper (video, image/GIF, HTML file or web folder) with full metadata and an
   * optional custom preview image.
   */
  create({ src, title, tags, description, rating, author, preview }) {
    if (!src || !fs.existsSync(src)) throw new Error('Arquivo não encontrado');
    const item = fs.statSync(src).isDirectory() ? this.importFolder(src) : this.importFile(src);
    const meta = { ...item };
    if (title && String(title).trim()) meta.title = String(title).trim().slice(0, 120);
    if (Array.isArray(tags)) meta.tags = [...new Set(tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 20);
    if (description) meta.description = String(description).slice(0, 4000);
    if (rating) meta.rating = ['everyone', 'questionable', 'mature'].includes(rating) ? rating : 'everyone';
    if (author) meta.author = String(author).slice(0, 80);
    if (preview && fs.existsSync(preview)) {
      const { nativeImage } = require('electron');
      const img = nativeImage.createFromPath(preview);
      if (!img.isEmpty()) fs.writeFileSync(path.join(this.dirOf(item.id), 'preview.jpg'), img.resize({ width: 640, quality: 'good' }).toJPEG(88));
    }
    return this.writeMeta(item.id, meta);
  }

  update(id, patch) {
    const cur = this.items.get(id);
    if (!cur) throw new Error('Wallpaper não encontrado');
    const next = { ...cur };
    if (typeof patch.description === 'string') next.description = patch.description.slice(0, 4000);
    if (['everyone', 'questionable', 'mature'].includes(patch.rating)) next.rating = patch.rating;
    if (typeof patch.title === 'string' && patch.title.trim()) next.title = patch.title.trim().slice(0, 120);
    if (Array.isArray(patch.tags)) next.tags = [...new Set(patch.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 20);
    return this.writeMeta(id, next);
  }

  remove(id) {
    fs.rmSync(this.dirOf(id), { recursive: true, force: true });
    this.items.delete(id);
  }

  refreshPreview(id) {
    const cur = this.items.get(id);
    if (!cur) return null;
    const item = this.describe(cur);
    this.items.set(id, item);
    return item;
  }
}

module.exports = { Library, typeOf, VIDEO_EXT, IMAGE_EXT, WEB_EXT };
