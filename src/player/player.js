// Hosts one wallpaper (video, image, web page or Wallpaper Engine scene) and crossfades between them.
// Web wallpapers receive state via postMessage: { lumina: 'state', paused, muted, volume, rate, fps }.
// Wallpaper Engine web wallpapers also get { lumina: 'we-props' } and { lumina: 'we-audio' } (see we-shim.js).
/* global WeScene, LuminaAudio */
const stage = document.getElementById('stage');
let cfg = null;
let el = null;
let state = { paused: false, muted: false };
let propsKey = '';
let audioTimer = null;
let audioWanted = false;
// GPU resets (driver timeout / out of video memory) lose the WebGL context. Each loss rebuilds the
// scene at a lower internal resolution; after a few, the wallpaper's preview is shown instead.
let ctxLosses = 0;
let ctxPenalty = 1;

function build(c) {
  let node;
  if (c.type === 'video') {
    node = document.createElement('video');
    node.src = c.url;
    node.loop = true;
    node.muted = true;
    node.playsInline = true;
    node.preload = 'auto';
    node.disablePictureInPicture = true;
    node.addEventListener('loadeddata', () => reveal(node), { once: true });
    node.addEventListener('error', () => reveal(node), { once: true });
  } else if (c.type === 'image') {
    node = document.createElement('img');
    node.src = c.url;
    node.draggable = false;
    node.addEventListener('load', () => reveal(node), { once: true });
    node.addEventListener('error', () => reveal(node), { once: true });
  } else if (c.type === 'scene') {
    node = document.createElement('canvas');
    loadScene(node, c);
  } else {
    node = document.createElement('iframe');
    node.src = c.url;
    node.setAttribute('allow', 'autoplay');
    // Third-party pages: no popups or top-level navigation.
    if (c.source === 'we') node.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    node.addEventListener('load', () => { instrument(node); sendWeb(node, true); reveal(node); }, { once: true });
  }
  node.className = 'layer';
  return node;
}

async function loadScene(canvas, c) {
  // The canvas must be in the DOM (and sized) before the renderer measures it.
  await new Promise((r) => requestAnimationFrame(r));
  const scene = new WeScene(canvas, c.url, {
    props: c.weProps || {}, fps: c.fps ?? 30, sceneFile: c.sceneFile || 'scene.json',
    renderScale: (c.renderScale ?? 1) * ctxPenalty, adaptive: c.adaptive !== false,
  });
  canvas.__scene = scene;
  canvas.addEventListener('webglcontextlost', (e) => {
    if (scene.destroyed) return; // our own destroy() releases the context on purpose
    e.preventDefault();
    if (canvas !== el) return;
    ctxLosses++;
    ctxPenalty = Math.max(0.5, ctxPenalty * 0.75);
    console.warn('[player] contexto WebGL perdido (' + ctxLosses + '); recriando a cena');
    try { scene.destroy(); } catch { /* already gone */ }
    canvas.__scene = null;
    setTimeout(() => {
      if (canvas !== el) return;
      if (ctxLosses >= 3) { showPreview(canvas, c, 'contexto WebGL perdido repetidamente'); return; }
      const fresh = document.createElement('canvas');
      fresh.className = 'layer';
      canvas.replaceWith(fresh);
      el = fresh;
      loadScene(fresh, c);
    }, 1500);
  }, { once: true });
  try {
    const stats = await scene.load();
    if (canvas !== el) { scene.destroy(); return; }
    applyScene(scene);
    scene.play();
    canvas.dataset.stats = JSON.stringify(stats);
    reveal(canvas);
  } catch (err) {
    console.warn('[player] cena não pôde ser renderizada:', err.message);
    scene.destroy();
    canvas.__scene = null;
    if (canvas !== el) return;
    showPreview(canvas, c, err.message);
  }
}

/** Fallback: the wallpaper's own preview image, so the desktop is never black. */
function showPreview(node, c, reason) {
  const img = document.createElement('img');
  img.className = 'layer fit-cover';
  img.dataset.fallback = reason;
  img.src = c.previewUrl || '';
  img.addEventListener('load', () => reveal(img), { once: true });
  img.addEventListener('error', () => reveal(img), { once: true });
  node.replaceWith(img);
  el = img;
}

function disposeNode(node) {
  if (node.__scene) { node.__scene.destroy(); node.__scene = null; }
  if (node.tagName === 'VIDEO') { node.pause(); node.removeAttribute('src'); node.load(); }
  node.remove();
}

function reveal(node) {
  if (node !== el) return;
  apply();
  requestAnimationFrame(() => node.classList.add('on'));
  // Remove previous layers once the fade is done.
  setTimeout(() => {
    for (const old of [...stage.children]) if (old !== node) disposeNode(old);
  }, cfg && cfg.preview ? 0 : 700);
  if (cfg && cfg.preview) signalPreviewReady(node);
}

function signalPreviewReady(node) {
  if (cfg.type === 'video') {
    const dur = Number.isFinite(node.duration) ? node.duration : 1;
    const t = Math.min(dur * 0.15, 5);
    const done = () => setTimeout(() => window.player.ready(), 250);
    if (t > 0.1) { node.addEventListener('seeked', done, { once: true }); node.currentTime = t; }
    else done();
  } else if (cfg.type === 'web') {
    setTimeout(() => window.player.ready(), 1800);
  } else {
    setTimeout(() => window.player.ready(), 400);
  }
}

function effectiveVolume() {
  const p = cfg.props || {};
  return Math.max(0, Math.min(1, ((p.volume ?? 50) / 100) * ((cfg.masterVolume ?? 100) / 100)));
}

function isMuted() {
  return !!(state.muted || (cfg.props && cfg.props.muted) || effectiveVolume() === 0);
}

// ---------------------------------------------------------------- web wallpaper control
// Lumina's own web wallpapers are same-origin (file://), so we can wrap their requestAnimationFrame
// to cap the frame rate and truly stop them while paused. WE wallpapers do the same via we-shim.js.
function instrument(node) {
  let w;
  try { w = node.contentWindow; if (!w || w.__luminaCtl || w.__luminaShim) return; } catch { return; }
  const nativeRaf = w.requestAnimationFrame.bind(w);
  let queue = new Map();
  let nextId = 1;
  let pending = 0;
  let last = 0;
  const ctl = { fps: 30, paused: false, held: [] };

  function pump(ts) {
    pending = 0;
    if (ctl.paused) return; // callbacks stay queued until resume
    const interval = ctl.fps > 0 ? 1000 / ctl.fps : 0;
    if (interval && ts - last < interval - 2) { pending = nativeRaf(pump); return; }
    last = interval && ts - last < interval * 2 ? last + interval : ts;
    const cbs = queue;
    queue = new Map();
    for (const cb of cbs.values()) {
      try { cb(ts); } catch (err) { console.error(err); }
    }
  }
  const schedule = () => { if (!pending && !ctl.paused && queue.size) pending = nativeRaf(pump); };

  w.requestAnimationFrame = (cb) => { const id = nextId++; queue.set(id, cb); schedule(); return id; };
  w.cancelAnimationFrame = (id) => { queue.delete(id); };
  w.__luminaCtl = ctl;

  ctl.apply = ({ fps, paused, muted, volume }) => {
    ctl.fps = fps;
    const doc = w.document;
    const media = [...doc.querySelectorAll('video, audio')];
    for (const m of media) { m.muted = muted; m.volume = volume; }
    if (paused && !ctl.paused) {
      ctl.paused = true;
      // Freeze CSS animations/transitions and media too.
      ctl.held = doc.getAnimations ? doc.getAnimations().filter((a) => a.playState === 'running') : [];
      for (const a of ctl.held) a.pause();
      ctl.heldMedia = media.filter((m) => !m.paused);
      for (const m of ctl.heldMedia) m.pause();
    } else if (!paused && ctl.paused) {
      ctl.paused = false;
      for (const a of ctl.held) { try { a.play(); } catch { /* removed */ } }
      for (const m of ctl.heldMedia || []) m.play().catch(() => {});
      ctl.held = [];
      ctl.heldMedia = [];
      schedule();
    }
  };
}

function sendWeb(node, withProps) {
  const fps = cfg.fps ?? 30;
  try {
    const ctl = node.contentWindow.__luminaCtl;
    if (ctl) ctl.apply({ fps, paused: !!state.paused, muted: isMuted(), volume: effectiveVolume() });
  } catch { /* cross-origin or gone */ }
  try {
    node.contentWindow.postMessage({
      lumina: 'state',
      paused: !!state.paused,
      muted: isMuted(),
      volume: effectiveVolume(),
      rate: (cfg.props && cfg.props.rate) || 1,
      fps,
    }, '*');
    if (withProps && cfg.source === 'we') node.contentWindow.postMessage({ lumina: 'we-props', props: cfg.weProps || {} }, '*');
  } catch { /* frame not ready */ }
}

function applyScene(scene) {
  scene.setFps(cfg.fps ?? 30);
  const rs = (cfg.renderScale ?? 1) * ctxPenalty;
  const ad = cfg.adaptive !== false;
  if (scene.opts.renderScale !== rs || scene.opts.adaptive !== ad) scene.setQuality(rs, ad);
  scene.setAudio(effectiveVolume(), isMuted());
  scene.setPaused(!!state.paused);
  if (scene.wantsAudio) wantAudio();
  if (scene.wantsMedia && !scene.mediaRequested && !cfg.preview && window.player.wantsMedia) {
    scene.mediaRequested = true;
    window.player.wantsMedia();
  }
}

function apply() {
  if (!el || !cfg) return;
  const p = cfg.props || {};
  if (cfg.type === 'video' || cfg.type === 'image') {
    el.classList.remove('fit-cover', 'fit-contain', 'fit-fill', 'fit-center');
    el.classList.add(`fit-${p.fit || 'cover'}`);
  }
  if (cfg.type === 'video') {
    el.volume = effectiveVolume();
    el.muted = isMuted();
    el.playbackRate = p.rate || 1;
    if (state.paused || cfg.preview) el.pause();
    else el.play().catch(() => {});
  } else if (cfg.type === 'web' && el.tagName === 'IFRAME') {
    const key = JSON.stringify(cfg.weProps || {});
    sendWeb(el, key !== propsKey);
    propsKey = key;
  } else if (cfg.type === 'scene' && el.__scene) {
    applyScene(el.__scene);
  }
  updateAudioLoop();
}

// ---------------------------------------------------------------- audio for reactive wallpapers
function wantAudio() {
  audioWanted = true;
  LuminaAudio.start().then(updateAudioLoop);
}

function updateAudioLoop() {
  const run = audioWanted && LuminaAudio.active && !state.paused && el;
  if (run && !audioTimer) {
    audioTimer = setInterval(() => {
      if (!el) return;
      if (el.tagName === 'IFRAME') {
        const b = LuminaAudio.bands(64);
        const arr = Array.from(b[0]).concat(Array.from(b[1]));
        try { el.contentWindow.postMessage({ lumina: 'we-audio', data: arr }, '*'); } catch { /* gone */ }
      } else if (el.__scene) {
        el.__scene.feedAudio((n) => LuminaAudio.bands(n));
      }
    }, 33);
  } else if (!run && audioTimer) {
    clearInterval(audioTimer);
    audioTimer = null;
  }
}

window.addEventListener('message', (e) => {
  if (!el || el.tagName !== 'IFRAME' || e.source !== el.contentWindow) return;
  const d = e.data;
  if (d && d.lumina === 'we-audio-request' && !cfg.preview) wantAudio();
});

window.addEventListener('error', (e) => console.warn('[player] erro:', e.error && e.error.stack ? e.error.stack.split('\n').slice(0, 3).join(' | ') : e.message));

window.player.onPointer((p) => { if (el && el.__scene) el.__scene.setPointer(p); });
if (window.player.onMedia) window.player.onMedia((m) => { if (el && el.__scene && el.__scene.scripts) el.__scene.scripts.dispatchMedia(m); });

window.addEventListener('resize', () => { if (el && el.__scene) el.__scene.onResize(); });

window.player.onConfig((c) => {
  const sameSource = cfg && el && cfg.url === c.url && cfg.type === c.type
    && (c.type !== 'scene' || JSON.stringify(cfg.weProps || {}) === JSON.stringify(c.weProps || {}));
  cfg = c;
  if (c.state) state = c.state;
  document.body.classList.toggle('preview', !!c.preview);
  if (sameSource) { apply(); return; }
  // New wallpaper: stop audio capture until the new one asks for it.
  audioWanted = false;
  propsKey = '';
  ctxLosses = 0;
  ctxPenalty = 1;
  if (audioTimer) { clearInterval(audioTimer); audioTimer = null; }
  LuminaAudio.stop();
  el = build(c);
  stage.appendChild(el);
});

window.player.onState((s) => {
  state = s;
  apply();
});
