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
// Switching: the new wallpaper's preview image appears at once (crossfade) while the live one loads;
// the live one then crossfades over it. Audio fades out and in instead of cutting.
const FADE_MS = 450;
const AUDIO_OUT_MS = 380;
const AUDIO_IN_MS = 700;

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
    lowMemory: ctxPenalty < 1, // a lost context: load textures at screen-size mip levels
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
    if (canvas !== el || scene.destroyed) { scene.destroy(); return; }
    applyScene(scene);
    scene.play();
    canvas.dataset.stats = JSON.stringify(stats);
    reveal(canvas);
  } catch (err) {
    const aborted = scene.destroyed;
    scene.destroy();
    canvas.__scene = null;
    if (aborted || canvas !== el) return; // superseded by another wallpaper
    console.warn('[player] cena não pôde ser renderizada:', err.message);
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
  clearInterval(node.__fadeT);
  if (node.__scene) { node.__scene.destroy(); node.__scene = null; }
  if (node.tagName === 'VIDEO') { node.pause(); node.removeAttribute('src'); node.load(); }
  node.remove();
}

function reveal(node) {
  if (node !== el) return;
  const preview = cfg && cfg.preview;
  if (!preview) node.__gain = 0;
  apply();
  if (!preview) fadeAudio(node, 1, AUDIO_IN_MS);
  requestAnimationFrame(() => node.classList.add('on'));
  // Remove the layers this one replaces once the fade is done. Newer layers (a switch
  // made during the fade) sit after it in the stage and stay.
  setTimeout(() => {
    if (!node.isConnected) return;
    for (const old of [...stage.children]) { if (old === node) break; disposeNode(old); }
  }, preview ? 0 : FADE_MS + 60);
  if (preview) signalPreviewReady(node);
}

// ---------------------------------------------------------------- switching
/** Preview image shown right away for wallpapers that take a moment to load (scenes, web pages). */
function bridgeFor(c) {
  if (c.preview || !c.previewUrl || (c.type !== 'scene' && c.type !== 'web')) return null;
  const img = document.createElement('img');
  img.className = 'layer bridge fit-cover';
  img.draggable = false;
  img.decoding = 'async';
  img.addEventListener('load', () => {
    if (!img.isConnected) return;
    requestAnimationFrame(() => img.classList.add('on'));
    // Once it covers the old wallpaper, the old one goes away (frees the GPU for the new scene).
    setTimeout(() => {
      if (!img.isConnected) return;
      for (const n of [...stage.children]) { if (n === img) break; if (n !== el) disposeNode(n); }
    }, FADE_MS + 60);
  }, { once: true });
  img.src = c.previewUrl;
  return img;
}

/** The outgoing wallpaper: audio fades out; one that never appeared is dropped at once. */
function retire(node) {
  if (node.__retired) return;
  node.__retired = true;
  if (!node.classList.contains('on')) { disposeNode(node); return; }
  fadeAudio(node, 0, AUDIO_OUT_MS, () => {
    if (node.tagName === 'IFRAME') {
      try { node.contentWindow.postMessage({ lumina: 'state', paused: false, muted: true, volume: 0, rate: 1, fps: cfg.fps ?? 30 }, '*'); } catch { /* gone */ }
    }
  });
}

// ---------------------------------------------------------------- audio levels
/** Volume of one layer = its wallpaper's volume x its fade gain. */
function nodeAudio(node) {
  const g = node.__gain ?? 1;
  const vol = Math.max(0, Math.min(1, (node.__vol ?? 0) * g));
  const muted = !!node.__muted || g <= 0.001;
  if (node.tagName === 'VIDEO') { node.volume = vol; node.muted = muted; } else if (node.__scene) node.__scene.setAudio(vol, muted);
}

function fadeAudio(node, to, ms, done) {
  clearInterval(node.__fadeT);
  const from = node.__gain ?? 1;
  const t0 = performance.now();
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / ms);
    node.__gain = from + (to - from) * (1 - (1 - k) * (1 - k));
    nodeAudio(node);
    if (k >= 1) { clearInterval(node.__fadeT); node.__fadeT = 0; if (done) done(); }
  };
  node.__fadeT = setInterval(step, 25);
  step();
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
  if (el && el.__scene === scene) { el.__vol = effectiveVolume(); el.__muted = isMuted(); nodeAudio(el); } else scene.setAudio(effectiveVolume(), isMuted());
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
    el.__vol = effectiveVolume();
    el.__muted = isMuted();
    nodeAudio(el);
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

let lastMedia = null;
window.addEventListener('message', (e) => {
  if (!el || el.tagName !== 'IFRAME' || e.source !== el.contentWindow) return;
  const d = e.data;
  if (d && d.lumina === 'we-audio-request' && !cfg.preview) wantAudio();
  if (d && d.lumina === 'we-media-request' && !cfg.preview) {
    el.__wantsMedia = true;
    if (lastMedia) sendMedia(el, lastMedia);
    if (window.player.wantsMedia) window.player.wantsMedia();
  }
});

function sendMedia(node, m) {
  try { node.contentWindow.postMessage({ lumina: 'we-media', data: m }, '*'); } catch { /* gone */ }
}

window.addEventListener('error', (e) => console.warn('[player] erro:', e.error && e.error.stack ? e.error.stack.split('\n').slice(0, 3).join(' | ') : e.message));

window.player.onPointer((p) => { if (el && el.__scene) el.__scene.setPointer(p); });
if (window.player.onMedia) {
  window.player.onMedia((m) => {
    lastMedia = m;
    if (el && el.__scene && el.__scene.scripts) el.__scene.scripts.dispatchMedia(m);
    else if (el && el.__wantsMedia) sendMedia(el, m);
  });
}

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
  for (const n of [...stage.children]) retire(n);
  const bridge = bridgeFor(c);
  if (bridge) stage.appendChild(bridge);
  el = build(c);
  stage.appendChild(el);
});

// Watchdog: when frames stop being produced while the wallpaper should be playing (the layer lost
// its compositor, e.g. after sleep), the main process rebuilds it. One frame request every 8 s.
// Videos are watched too: a decoder that stops (GPU busy or reset) leaves a frozen picture while the
// sound goes on. First a nudge (seek + play), then a rebuild if the picture is still stuck.
let videoStuck = 0;
setInterval(() => {
  if (!cfg || cfg.preview || state.paused || !el || !window.player.stalled) return;
  let fired = false;
  requestAnimationFrame(() => { fired = true; });
  const v = el.tagName === 'VIDEO' && !el.paused ? el : null;
  const q0 = v && v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : 0;
  const t0 = v ? v.currentTime : 0;
  setTimeout(() => {
    if (state.paused) return;
    if (!fired) { window.player.stalled(); return; }
    if (!v || v !== el || v.paused) { videoStuck = 0; return; }
    const moved = v.currentTime !== t0 || (v.getVideoPlaybackQuality && v.getVideoPlaybackQuality().totalVideoFrames !== q0);
    if (moved) { videoStuck = 0; return; }
    videoStuck++;
    console.warn('[player] vídeo parado (' + videoStuck + ')');
    if (videoStuck >= 2) { videoStuck = 0; window.player.stalled(); return; }
    try { v.currentTime = v.currentTime + 0.001; } catch { /* not seekable */ }
    v.play().catch(() => {});
  }, 2500);
}, 8000);

window.player.onState((s) => {
  state = s;
  apply();
});
