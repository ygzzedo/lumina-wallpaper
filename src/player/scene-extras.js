/* Wallpaper Engine scene extras: SceneScript runtime, text layers and particle systems.
 * Used by scene.js. Everything here degrades gracefully: a script or particle system that fails
 * is disabled on its own and logged, the rest of the scene keeps running.
 */
(function () {
  'use strict';
  const warn = (...a) => console.warn('[scene]', ...a);

  // ================================================================ math types (SceneScript API)
  function parts(v, n) {
    if (v == null) return new Array(n).fill(0);
    if (typeof v === 'number') return new Array(n).fill(v);
    if (Array.isArray(v)) return Array.from({ length: n }, (_, i) => Number(v[i] ?? 0));
    if (typeof v === 'string') { const a = v.trim().split(/[\s,]+/).map(Number); return Array.from({ length: n }, (_, i) => (Number.isFinite(a[i]) ? a[i] : 0)); }
    if (typeof v === 'object') return ['x', 'y', 'z', 'w'].slice(0, n).map((k) => Number(v[k] ?? 0));
    return new Array(n).fill(0);
  }

  function makeVec(n, name) {
    const keys = ['x', 'y', 'z', 'w'].slice(0, n);
    class V {
      constructor(...args) {
        const src = args.length === 1 ? parts(args[0], n) : args.length ? parts(args, n) : new Array(n).fill(0);
        keys.forEach((k, i) => { this[k] = src[i]; });
      }
      op(o, f) { const b = typeof o === 'number' ? new Array(n).fill(o) : parts(o, n); return new V(keys.map((k, i) => f(this[k], b[i]))); }
      add(o) { return this.op(o, (a, b) => a + b); }
      subtract(o) { return this.op(o, (a, b) => a - b); }
      multiply(o) { return this.op(o, (a, b) => a * b); }
      divide(o) { return this.op(o, (a, b) => (b === 0 ? 0 : a / b)); }
      length() { return Math.hypot(...keys.map((k) => this[k])); }
      lengthSqr() { return keys.reduce((s, k) => s + this[k] * this[k], 0); }
      normalize() { const l = this.length() || 1; return this.divide(l); }
      dot(o) { const b = parts(o, n); return keys.reduce((s, k, i) => s + this[k] * b[i], 0); }
      cross(o) { const b = parts(o, 3); return new V(this.y * b[2] - this.z * b[1], this.z * b[0] - this.x * b[2], this.x * b[1] - this.y * b[0]); }
      mix(o, t) { const b = parts(o, n); return new V(keys.map((k, i) => this[k] + (b[i] - this[k]) * t)); }
      negate() { return this.multiply(-1); }
      abs() { return new V(keys.map((k) => Math.abs(this[k]))); }
      round() { return new V(keys.map((k) => Math.round(this[k]))); }
      floor() { return new V(keys.map((k) => Math.floor(this[k]))); }
      ceil() { return new V(keys.map((k) => Math.ceil(this[k]))); }
      copy() { return new V(keys.map((k) => this[k])); }
      equals(o) { const b = parts(o, n); return keys.every((k, i) => this[k] === b[i]); }
      distance(o) { return this.subtract(o).length(); }
      toString() { return keys.map((k) => this[k]).join(' '); }
      toArray() { return keys.map((k) => this[k]); }
      static fromString(s) { return new V(s); }
    }
    Object.defineProperty(V, 'name', { value: name });
    return V;
  }
  const Vec2 = makeVec(2, 'Vec2');
  const Vec3 = makeVec(3, 'Vec3');
  const Vec4 = makeVec(4, 'Vec4');

  const WEMath = {
    PI: Math.PI,
    deg2rad: Math.PI / 180,
    rad2deg: 180 / Math.PI,
    mix: (a, b, t) => (typeof a === 'object' && a && a.mix ? a.mix(b, t) : a + (b - a) * t),
    lerp: (a, b, t) => a + (b - a) * t,
    clamp: (v, lo, hi) => Math.min(hi, Math.max(lo, v)),
    smoothStep: (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0 || 1))); return t * t * (3 - 2 * t); },
    fract: (x) => x - Math.floor(x),
    sign: Math.sign,
  };
  const WEColor = {
    normalizeColor: (c) => new Vec3(c).divide(255),
    expandColor: (c) => new Vec3(c).multiply(255),
    rgb2hsv(c) {
      const [r, g, b] = parts(c, 3);
      const max = Math.max(r, g, b); const min = Math.min(r, g, b); const d = max - min;
      let h = 0;
      if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return new Vec3(((h * 60 + 360) % 360) / 360, max ? d / max : 0, max);
    },
    hsv2rgb(c) {
      const [h, s, v] = parts(c, 3);
      const f = (k) => { const kk = (k + h * 6) % 6; return v - v * s * Math.max(0, Math.min(kk, 4 - kk, 1)); };
      return new Vec3(f(5), f(3), f(1));
    },
  };

  function createScriptProperties(overrides, resolve) {
    const values = {};
    const b = {};
    // Overrides may bind to user properties ({user, value}), possibly nested; resolve them like any value.
    const fallback = (o) => { let v = o; for (let i = 0; i < 8 && v && typeof v === 'object' && 'value' in v; i++) v = v.value; return v; };
    const adder = (def) => {
      if (def && def.name) {
        const o = overrides && overrides[def.name];
        let v = o;
        if (o && typeof o === 'object' && !Array.isArray(o)) v = resolve ? resolve(o) : fallback(o);
        values[def.name] = o !== undefined && v !== undefined ? v : def.value;
      }
      return b;
    };
    for (const m of ['addSlider', 'addCheckbox', 'addCombo', 'addText', 'addTextInput', 'addColor', 'addFile', 'addDirectory', 'addSceneTexture', 'addUserShortcut', 'addGroup']) b[m] = adder;
    b.finish = () => values;
    return b;
  }

  // ================================================================ SceneScript runtime
  function transformModule(code) {
    const exportsList = new Set();
    code = String(code)
      .replace(/^\s*import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/gm, (m, n, mod) => `var ${n} = __modules[${JSON.stringify(mod)}] || {};`)
      .replace(/^\s*import\s+\{([^}]*)\}\s+from\s+['"]([^'"]+)['"];?/gm, (m, names, mod) => `var {${names.replace(/\bas\b/g, ':')}} = __modules[${JSON.stringify(mod)}] || {};`)
      .replace(/^\s*import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/gm, (m, n, mod) => `var ${n} = __modules[${JSON.stringify(mod)}] || {};`)
      .replace(/\bexport\s+(async\s+function\*?|function\*?|class|var|let|const)\s+(\w+)/g, (m, kw, name) => { exportsList.add(name); return `${kw} ${name}`; })
      .replace(/\bexport\s+default\s+/g, 'var __default = ')
      .replace(/^\s*export\s*\{[^}]*\};?/gm, '');
    const getters = [...exportsList].map((n) => `get ${n}() { return typeof ${n} === 'undefined' ? undefined : ${n}; }`).join(', ');
    return `${code}\n;return { ${getters} };`;
  }

  const ARG_NAMES = ['engine', 'thisLayer', 'thisScene', 'thisObject', 'input', 'shared', 'localStorage', 'console', 'createScriptProperties', 'Vec2', 'Vec3', 'Vec4', 'WEMath', 'WEColor', '__modules', 'MediaPlaybackEvent'];

  const CURSOR_EVENTS = ['cursorEnter', 'cursorLeave', 'cursorMove', 'cursorDown', 'cursorUp', 'cursorClick'];

  // Point-in-quad against the layer's scene-space corners (two triangles of the strip order).
  function hitLayer(scene, l, x, y) {
    if (!scene.corners || !l.size) return false;
    let c;
    try { c = scene.corners(l); } catch { return false; }
    if (!c || c.length < 4) return false;
    const tri = (a, b, d) => {
      const s1 = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
      const s2 = (d[0] - b[0]) * (y - b[1]) - (d[1] - b[1]) * (x - b[0]);
      const s3 = (a[0] - d[0]) * (y - d[1]) - (a[1] - d[1]) * (x - d[0]);
      return (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0);
    };
    return tri(c[0], c[1], c[2]) || tri(c[2], c[1], c[3]);
  }

  class ScriptHost {
    constructor(scene) {
      this.scene = scene;
      this.shared = {};
      this.scripts = [];
      this.timers = new Set();
      const self = this;
      const store = (k) => `we:${scene.base}:${k}`;
      this.localStorage = {
        get: (k) => { try { const v = window.localStorage.getItem(store(k)); return v == null ? undefined : JSON.parse(v); } catch { return undefined; } },
        set: (k, v) => { try { window.localStorage.setItem(store(k), JSON.stringify(v)); } catch { /* full */ } },
        remove: (k) => { try { window.localStorage.removeItem(store(k)); } catch { /* ignore */ } },
        clear: () => {},
      };
      this.audioBuffers = [];
      this.engine = {
        AUDIO_RESOLUTION_16: 16,
        AUDIO_RESOLUTION_32: 32,
        AUDIO_RESOLUTION_64: 64,
        runtime: 0,
        frametime: 0,
        timeOfDay: 0,
        get screenResolution() { return new Vec2(scene.canvas.width, scene.canvas.height); },
        get canvasSize() { return new Vec2(scene.sceneW, scene.sceneH); },
        get userProperties() { const o = {}; for (const [k, v] of Object.entries(scene.props || {})) o[k] = v && typeof v === 'object' && 'value' in v ? v.value : v; return o; },
        colorScheme: new Vec3(0.5, 0.5, 0.5),
        registerAudioBuffers(res) {
          const n = [16, 32, 64].includes(res) ? res : 64;
          const buf = { left: new Float32Array(n), right: new Float32Array(n), average: new Float32Array(n), resolution: n };
          self.audioBuffers.push(buf);
          scene.wantsAudio = true;
          return buf;
        },
        setTimeout: (fn, ms) => { const t = setTimeout(() => { self.timers.delete(t); self.safe(fn); }, ms); self.timers.add(t); return t; },
        setInterval: (fn, ms) => { const t = setInterval(() => self.safe(fn), ms); self.timers.add(t); return t; },
        clearTimeout: (t) => { clearTimeout(t); self.timers.delete(t); },
        clearInterval: (t) => { clearInterval(t); self.timers.delete(t); },
        isDesktopDevice: () => true,
        isMobileDevice: () => false,
        isWallpaper: () => true,
        isScreensaver: () => false,
        isRunningInEditor: () => false,
        openUserShortcut: () => {},
        // Declares an asset dependency for packaging; at runtime it just hands the path back.
        registerAsset: (p) => p,
      };
      this.input = {
        get cursorWorldPosition() { const w = self.pointerWorld(); return new Vec3(w[0], w[1], 0); },
        get cursorScreenPosition() { const p = scene.pointer || [0.5, 0.5]; return new Vec2(p[0] * scene.canvas.width, p[1] * scene.canvas.height); },
        get cursorLeftDown() { const p = scene.pointer; return !!(p && p[2] && p[3]); },
      };
      this.thisScene = {
        getLayer: (name) => { const l = scene.layers.find((x) => x.name === name); return l ? self.proxy(l) : null; },
        getLayerIndex: (p) => scene.layers.indexOf(p && p.__layer),
        getLayerCount: () => scene.layers.length,
        enumerateLayers: () => scene.layers.map((l) => self.proxy(l)),
        createLayer: (def) => self.createLayer(def),
        destroyLayer: (p) => { const l = p && p.__layer; if (l) l.destroyed = true; },
        sortLayer: (p, idx) => {
          const l = p && p.__layer;
          const i = scene.layers.indexOf(l);
          if (i < 0) return;
          scene.layers.splice(i, 1);
          scene.layers.splice(Math.max(0, Math.min(scene.layers.length, idx)), 0, l);
        },
        get clearColor() { return new Vec3(scene.clear); },
        set clearColor(v) { scene.clear = parts(v, 3); },
      };
    }

    safe(fn, ...args) {
      try { return fn(...args); } catch (err) { warn('script', err && err.message); return undefined; }
    }

    proxy(l) {
      if (l.__proxy) return l.__proxy;
      const scene = this.scene;
      const vecProp = (key, n) => ({
        get: () => new (n === 2 ? Vec2 : Vec3)(l[key]),
        set: (v) => { l[key] = parts(v, n); },
        enumerable: true,
      });
      const p = { __layer: l };
      Object.defineProperties(p, {
        name: { get: () => l.name, enumerable: true },
        origin: vecProp('origin', 3),
        scale: vecProp('scale', 3),
        angles: {
          get: () => new Vec3(l.angles.map((a) => (a * 180) / Math.PI)),
          set: (v) => { l.angles = parts(v, 3).map((a) => (a * Math.PI) / 180); },
          enumerable: true,
        },
        size: vecProp('size', 2),
        color: vecProp('color', 3),
        alpha: { get: () => l.alpha, set: (v) => { l.alpha = Number(v); }, enumerable: true },
        visible: { get: () => scene.V.bool(l.visible, true), set: (v) => { l.visible = !!v; }, enumerable: true },
        alignment: { get: () => l.alignment, set: (v) => { l.alignment = String(v).toLowerCase(); }, enumerable: true },
        text: { get: () => l.textValue, set: (v) => { if (l.kind === 'text') l.textValue = String(v); }, enumerable: true },
        originalOrigin: { get: () => new Vec3(l.originalOrigin || l.origin), enumerable: true },
        parallaxDepth: { get: () => new Vec2(l.parallaxDepth || [0, 0]), set: (v) => { l.parallaxDepth = parts(v, 2); } },
      });
      p.getParent = () => {
        const par = l.parentId != null && scene.nodes ? scene.nodes.get(String(l.parentId)) : null;
        return par && par !== l ? this.proxy(par) : null;
      };
      p.getChildren = () => (scene.nodes ? [...new Set(scene.nodes.values())] : [])
        .filter((n) => n !== l && n.parentId != null && String(n.parentId) === String(l.objId))
        .map((n) => this.proxy(n));
      p.id = l.objId;
      p.getMaterial = (i) => this.material(l, Number(i) || 0);
      p.getTextureAnimation = () => this.textureAnimation(l);
      p.getAnimation = () => null;
      p.play = () => {}; p.stop = () => {}; p.pause = () => {};
      l.__proxy = p;
      return p;
    }

    /**
     * IMaterial: the shader constants of pass `i` (an effect's material passes, or a layer's own
     * material), read and written by their material names (e.g. mat.rayintensity = 0.4).
     */
    material(l, i) {
      const passes = l.passes ? l.passes.filter((x) => !x.copy) : l.basePass ? [l.basePass] : [];
      const pass = passes[i];
      if (!pass) return {};
      const names = pass.matNames || {};
      const uni = (k) => names[String(k).toLowerCase()];
      return new Proxy({}, {
        get: (_, k) => {
          const v = typeof k === 'string' && uni(k) ? pass.values[uni(k)] : undefined;
          if (!v) return undefined;
          return v.length === 1 ? v[0] : v.length === 2 ? new Vec2(v) : v.length === 3 ? new Vec3(v) : new Vec4(v);
        },
        set: (_, k, val) => {
          const u = typeof k === 'string' ? uni(k) : null;
          if (!u) return true;
          const n = (pass.values[u] || []).length || (typeof val === 'number' ? 1 : 3);
          pass.values[u] = n === 1 ? [Number(val) || 0] : parts(val, n);
          if (pass.anims) pass.anims = pass.anims.filter((a) => a.uname !== u); // a script value replaces keyframes
          this.scene.animated = true;
          return true;
        },
      });
    }

    textureAnimation(l) {
      const tex = l.tex;
      const frames = (tex && tex.frames) || [];
      const ctl = l.anim || (l.anim = { playing: true, frame: null, rate: 1, start: null, current: 0 });
      const scene = this.scene;
      const now = () => scene.lastTime || 0;
      const last = () => Math.max(0, (frames.length || 1) - 1);
      return {
        get frameCount() { return frames.length || 1; },
        get duration() { return (tex && tex.duration) || 0; },
        get rate() { return ctl.rate; }, set rate(v) { ctl.rate = Number(v) || 0; },
        play: () => { if (!ctl.playing || ctl.start == null) ctl.start = now(); ctl.playing = true; ctl.frame = null; },
        stop: () => { ctl.playing = false; ctl.frame = 0; ctl.current = 0; },
        pause: () => { ctl.frame = ctl.playing ? ctl.current || 0 : ctl.frame; ctl.playing = false; },
        isPlaying: () => ctl.playing,
        setFrame: (f) => { ctl.playing = false; ctl.frame = Math.max(0, Math.min(last(), Math.floor(f))); ctl.current = ctl.frame; },
        getFrame: () => (ctl.playing ? ctl.current || 0 : ctl.frame == null ? 0 : ctl.frame),
      };
    }

    createLayer(def) {
      // Supported: cloning an existing image layer (common in audio-bar scripts) or a model path.
      const scene = this.scene;
      let src = null;
      // Scripts name assets relative to their own workshop item ('models/bar.json' for
      // 'models/workshop/<id>/bar.json'), as WE resolves them.
      const byPath = (p) => {
        const want = String(p).replace(/\\/g, '/').toLowerCase();
        const rest = want.replace(/^models\//, '');
        return scene.layers.find((l) => l.modelPath && l.modelPath.toLowerCase() === want)
          || scene.layers.find((l) => l.modelPath && /^models\/workshop\/[^/]+\//i.test(l.modelPath) && l.modelPath.toLowerCase().replace(/^models\/workshop\/[^/]+\//, '') === rest);
      };
      if (def && def.__layer) src = def.__layer;
      else if (typeof def === 'string') src = byPath(def);
      else if (def && typeof def === 'object' && def.image) src = byPath(def.image);
      if (!src) return this.proxy({ name: 'dummy', kind: 'dummy', origin: [0, 0, 0], scale: [1, 1, 1], angles: [0, 0, 0], size: [0, 0], color: [1, 1, 1], alpha: 0, visible: false, effects: [] });
      const clone = { ...src, effects: [], __proxy: null, scripts: [], origin: src.origin.slice(), scale: src.scale.slice(), angles: src.angles.slice(), color: src.color.slice() };
      if (def && typeof def === 'object' && !def.__layer) {
        const V = scene.V;
        if (def.origin) clone.origin = V.vec(def.origin, 3, clone.origin);
        if (def.scale) clone.scale = V.vec(def.scale, 3, clone.scale);
        if (def.angles) clone.angles = V.vec(def.angles, 3, clone.angles);
        if (def.name) clone.name = def.name;
      }
      scene.layers.push(clone);
      scene.animated = true;
      return this.proxy(clone);
    }

    /** Compiles a script attached to `layer.prop` ('origin', 'visible', 'text', ...). */
    /** `target` is what the script's property belongs to when it isn't the layer itself (an effect). */
    add(layer, prop, spec, target) {
      const code = spec && spec.script;
      if (!code) return;
      let mod;
      try {
        const body = transformModule(code);
        const overrides = spec.scriptproperties || null;
        // eslint-disable-next-line no-new-func
        const fn = new Function(...ARG_NAMES, body);
        mod = fn(this.engine, this.proxy(layer), this.thisScene, this.proxy(target || layer), this.input, this.shared, this.localStorage, console,
          () => createScriptProperties(overrides, (v) => this.scene.V.resolve(v)), Vec2, Vec3, Vec4, WEMath, WEColor, { WEMath, WEColor, WEVector: { Vec2, Vec3, Vec4 } }, { PLAYBACK_STOPPED: 0, PLAYBACK_PLAYING: 1, PLAYBACK_PAUSED: 2 });
      } catch (err) {
        warn('script não compilou', layer.name, prop, err.message);
        return;
      }
      const s = { layer: target || layer, prop, mod, errors: 0, inited: false };
      this.scripts.push(s);
      if (mod && ['mediaPropertiesChanged', 'mediaPlaybackChanged', 'mediaStatusChanged'].some((k) => typeof mod[k] === 'function')) this.scene.wantsMedia = true;
      if (mod && CURSOR_EVENTS.some((k) => typeof mod[k] === 'function')) { s.cursor = true; this.scene.wantsPointer = true; }
      this.scene.animated = true;
    }

    getProp(s) {
      const p = this.proxy(s.layer);
      return p[s.prop] !== undefined ? p[s.prop] : s.layer[s.prop];
    }

    setProp(s, v) {
      if (v === undefined) return;
      // A script returning NaN components (e.g. a vector built before its inputs exist) must not wipe the layer.
      if (v && typeof v === 'object' && ['x', 'y', 'z'].some((k) => k in v && !Number.isFinite(Number(v[k])))) return;
      const p = this.proxy(s.layer);
      try { p[s.prop] = v; } catch { s.layer[s.prop] = v; }
    }

    run(fnName, s, value) {
      const f = s.mod && s.mod[fnName];
      if (typeof f !== 'function') return undefined;
      try { return f(value); } catch (err) {
        if (++s.errors <= 3) warn('script', s.layer.name, s.prop, fnName, err.message);
        if (s.errors > 20) s.mod = null;
        return undefined;
      }
    }

    update(time, dt, bands) {
      const d = new Date();
      Object.assign(this.engine, { runtime: time, frametime: dt, timeOfDay: (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400 });
      for (const b of this.audioBuffers) {
        if (!bands) continue;
        const src = bands(b.resolution);
        b.left.set(src[0]); b.right.set(src[1]);
        for (let i = 0; i < b.resolution; i++) b.average[i] = (src[0][i] + src[1][i]) / 2;
      }
      for (const s of this.scripts) {
        if (!s.mod) continue;
        if (!s.inited) {
          s.inited = true;
          const r = this.run('init', s, this.getProp(s));
          if (r !== undefined) this.setProp(s, r);
          // WE delivers every user property once right after init (scripts often finish setup there).
          this.run('applyUserProperties', s, this.engine.userProperties);
        }
        const r = this.run('update', s, this.getProp(s));
        if (r !== undefined) this.setProp(s, r);
      }
      this.dispatchPointer();
    }

    /** Cursor in scene units (y up), through the same cover-fit view the renderer uses. */
    pointerWorld() {
      const sc = this.scene;
      const p = sc.pointer || [0.5, 0.5];
      const v = sc.view;
      if (!v) return [p[0] * sc.sceneW, (1 - p[1]) * sc.sceneH];
      return [v.cx + ((p[0] - 0.5) * v.w) / v.s, v.cy + ((0.5 - p[1]) * v.h) / v.s];
    }

    /** WE cursor events (enter/leave/move/down/up/click) for scripts whose layer is under the cursor. */
    dispatchPointer() {
      const list = this.scripts.filter((s) => s.cursor && s.mod);
      if (!list.length) return;
      const sc = this.scene;
      const p = sc.pointer || [0.5, 0.5, 0, 0];
      const active = !!p[3]; // over the desktop, not over another window
      const down = !!(p[2] && active);
      const [wx, wy] = this.pointerWorld();
      const ev = { worldPosition: new Vec3(wx, wy, 0), screenPosition: new Vec2(p[0] * sc.canvas.width, p[1] * sc.canvas.height) };
      const moved = this.lastPtr && (this.lastPtr[0] !== wx || this.lastPtr[1] !== wy);
      const pressed = down && !this.lastDown; const released = !down && this.lastDown;
      this.lastPtr = [wx, wy]; this.lastDown = down;
      for (const s of list) {
        const l = s.layer;
        const hit = active && !l.destroyed && sc.shown(l) && hitLayer(sc, l, wx, wy);
        if (hit && !s.hover) { s.hover = true; this.run('cursorEnter', s, ev); } else if (!hit && s.hover) { s.hover = false; this.run('cursorLeave', s, ev); }
        if (hit && moved) this.run('cursorMove', s, ev);
        if (hit && pressed) { s.pressed = true; this.run('cursorDown', s, ev); }
        if (released && s.pressed) {
          s.pressed = false;
          this.run('cursorUp', s, ev);
          if (hit) this.run('cursorClick', s, ev);
        }
      }
    }

    applyUserProperties(props) {
      for (const s of this.scripts) this.run('applyUserProperties', s, props);
    }

    /** Windows media session -> WE media events (status, properties on track change, playback on state change). */
    dispatchMedia(m) {
      if (!m) return;
      const prev = this.media || {};
      this.media = m;
      const props = { title: m.title || '', artist: m.artist || '', subTitle: m.subTitle || '', albumTitle: m.albumTitle || '', albumArtist: m.albumArtist || '', genres: '', contentType: 'music' };
      const trackChanged = ['title', 'artist', 'subTitle', 'albumTitle', 'albumArtist'].some((k) => (prev[k] || '') !== (m[k] || ''));
      for (const s of this.scripts) {
        if (!prev.sent) this.run('mediaStatusChanged', s, { enabled: true });
        if (trackChanged || !prev.sent) this.run('mediaPropertiesChanged', s, props);
        if (prev.state !== m.state || !prev.sent) this.run('mediaPlaybackChanged', s, { state: m.state | 0 });
      }
      this.media.sent = true;
    }

    destroy() {
      for (const t of this.timers) { clearTimeout(t); clearInterval(t); }
      this.timers.clear();
    }
  }

  // ================================================================ text layers
  const fontCache = new Map();
  async function loadFont(scene, font) {
    if (!font) return 'sans-serif';
    const f = String(font);
    const sys = /^systemfont_(.+)$/i.exec(f);
    if (sys) return sys[1].replace(/_/g, ' ');
    if (!/\.(ttf|otf|woff2?)$/i.test(f)) return 'sans-serif';
    const key = scene.base + f;
    if (!fontCache.has(key)) {
      fontCache.set(key, (async () => {
        const buf = await scene.fetchBuf(f);
        if (!buf) return 'sans-serif';
        const family = 'wefont_' + Math.abs([...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7));
        const face = new FontFace(family, buf);
        await face.load();
        document.fonts.add(face);
        return family;
      })().catch((err) => { warn('fonte', f, err.message); return 'sans-serif'; }));
    }
    return fontCache.get(key);
  }

  // WE's point size maps to 25/6 scene units of font em per point: the text boxes WE's editor saves
  // (size = line height + 2 x padding) give em = pointsize x 4.1667 for every font whose box was
  // left as measured, with the line height taken from the font's own ascent + descent.
  const TEXT_UNITS_PER_POINT = 25 / 6;

  /**
   * Renders a text layer into its texture when the text (or style) changed. Text sits inside the
   * layer's box (`size`, in layer units) with WE's alignment and padding; it is rasterised at the
   * on-screen resolution (x2) so it stays sharp at any scale.
   */
  function renderText(scene, l) {
    const text = l.textValue == null ? '' : String(l.textValue);
    const W = scene.world ? scene.world(l) : { s: l.scale };
    const k = Math.min(8, Math.max(0.25, (scene.view ? scene.view.s : 1) * Math.max(Math.abs(W.s[0]), Math.abs(W.s[1])) * 2));
    const key = `${text}|${l.family}|${l.pointsize}|${k.toFixed(3)}`;
    if (l.textKey === key && l.tex) return;
    l.textKey = key;
    const gl = scene.gl;
    const fontUnits = l.pointsize * TEXT_UNITS_PER_POINT;
    const px = Math.max(2, fontUnits * k);
    const c = l.canvas || (l.canvas = document.createElement('canvas'));
    const ctx = c.getContext('2d');
    const font = `${px}px "${l.family}", sans-serif`;
    ctx.font = font;
    const lines = text.split('\n');
    // Line box = the font's ascent + descent (as WE lays text out), baseline at the ascent.
    const fm = ctx.measureText('Hg');
    const asc = fm.fontBoundingBoxAscent || px * 0.9;
    const desc = fm.fontBoundingBoxDescent || px * 0.25;
    const lineH = asc + desc;
    const textW = Math.max(1, ...lines.map((s) => ctx.measureText(s).width));
    const textH = lineH * lines.length;
    const pad = (l.padding || 0) * k;
    // Box: the layer's own size; grows (around its alignment) when the text doesn't fit.
    const box = l.box || [0, 0];
    const bw = Math.max(box[0] * k, textW + pad * 2);
    const bh = Math.max(box[1] * k, textH + pad * 2);
    c.width = Math.min(8192, Math.ceil(bw));
    c.height = Math.min(8192, Math.ceil(bh));
    ctx.font = font;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'alphabetic';
    const ha = l.halign;
    ctx.textAlign = ha === 'left' ? 'left' : ha === 'right' ? 'right' : 'center';
    const x = ha === 'left' ? pad : ha === 'right' ? c.width - pad : c.width / 2;
    const va = l.valign;
    const top = va === 'top' ? pad : va === 'bottom' ? c.height - pad - textH : (c.height - textH) / 2;
    lines.forEach((s, i) => ctx.fillText(s, x, top + lineH * i + asc));
    if (!l.glTex) l.glTex = scene.newTex(true);
    gl.bindTexture(gl.TEXTURE_2D, l.glTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    l.tex = { tex: l.glTex, w: c.width, h: c.height, tw: c.width, th: c.height, iw: c.width, ih: c.height, uvW: 1, uvH: 1 };
    l.size = [c.width / k, c.height / k];
  }

  // ================================================================ particles
  const rnd = (a, b) => a + Math.random() * (b - a);
  // WE random initializers: min + (max - min) * random^exponent (exponent > 1 favours small values).
  const rndExp = (a, b, e) => a + Math.pow(Math.random(), e > 0 ? e : 1) * (b - a);
  const rndVec = (V, min, max, n = 3) => { const a = V.vec(min, n, new Array(n).fill(0)); const b = V.vec(max, n, a); return a.map((x, i) => rnd(x, b[i])); };

  class ParticleSystem {
    constructor(scene, def, obj, tex, blending) {
      const V = scene.V;
      this.scene = scene;
      this.def = def;
      this.tex = tex;
      this.blending = blending;
      const io = obj.instanceoverride || {};
      const num = (k, d) => V.num(io[k], d);
      this.over = {
        count: num('count', 1), rate: num('rate', 1), size: num('size', 1), lifetime: num('lifetime', 1),
        speed: num('speed', 1), alpha: num('alpha', 1), color: io.color ? V.vec(io.color, 3, [1, 1, 1]) : io.colorn ? V.vec(io.colorn, 3, [1, 1, 1]) : null,
      };
      this.max = Math.max(1, Math.min(20000, Math.round((Number(def.maxcount) || 100) * this.over.count)));
      this.particles = [];
      this.emitters = (def.emitter || []).map((e) => ({ ...e, acc: 0, done: false }));
      this.init = def.initializer || [];
      this.ops = def.operator || [];
      this.renderer = (def.renderer || [])[0] || { name: 'sprite' };
      this.time = 0;
      const start = Math.min(30, Number(def.starttime) || 0);
      for (let t = 0; t < start; t += 1 / 20) this.step(1 / 20);
    }

    spawn(e) {
      const V = this.scene.V;
      const p = { pos: [0, 0, 0], vel: [0, 0, 0], life: 1, age: 0, size: 20, color: [1, 1, 1], alpha: 1, rot: 0, av: 0, seed: Math.random() };
      const origin = V.vec(e.origin, 3, [0, 0, 0]);
      const dirs = V.vec(e.directions, 3, [1, 1, 0]);
      const dmax = V.vec(e.distancemax, 3, [0, 0, 0]);
      const dmin = V.vec(e.distancemin, 3, [0, 0, 0]);
      if (e.name === 'boxrandom') {
        p.pos = origin.map((o, i) => o + rnd(-dmax[i], dmax[i]));
      } else {
        // sphererandom (measured against WE with probe scenes): a point uniform in the volume of a ball
        // of radius distancemax (shell from distancemin), then scaled per axis by "directions"
        // ("1.8 0.2 1" is a wide, flat ellipsoid; a 0 flattens that axis).
        const z = rnd(-1, 1); const a = rnd(0, Math.PI * 2); const r = Math.sqrt(1 - z * z);
        const u = [r * Math.cos(a), r * Math.sin(a), z];
        const dist = dmin[0] + (dmax[0] - dmin[0]) * Math.cbrt(Math.random());
        p.pos = origin.map((o, i) => o + u[i] * dirs[i] * dist);
      }
      for (const it of this.init) {
        switch (it.name) {
          case 'lifetimerandom': p.life = rndExp(V.num(it.min, 1), V.num(it.max, 1), V.num(it.exponent, 1)); break;
          case 'sizerandom': p.size = rndExp(V.num(it.min, 20), V.num(it.max, 20), V.num(it.exponent, 1)); break;
          case 'velocityrandom': p.vel = rndVec(V, it.min, it.max); break;
          case 'colorrandom': p.color = rndVec(V, it.min, it.max).map((x) => x / 255); break;
          case 'alpharandom': p.alpha = rndExp(V.num(it.min, 1), V.num(it.max, 1), V.num(it.exponent, 1)); break;
          case 'rotationrandom': p.rot = rndVec(V, it.min, it.max)[2] || V.num(it.min, 0); break;
          case 'angularvelocityrandom': p.av = rndVec(V, it.min, it.max)[2]; break;
          case 'turbulentvelocityrandom': {
            const sp = rnd(V.num(it.speedmin, 100), V.num(it.speedmax, 250)) * this.audioFactor(it);
            const a = Math.random() * Math.PI * 2;
            p.vel = [p.vel[0] + Math.cos(a) * sp, p.vel[1] + Math.sin(a) * sp, p.vel[2]];
            break;
          }
          default: break;
        }
      }
      p.life *= this.over.lifetime;
      p.size *= this.over.size;
      p.vel = p.vel.map((x) => x * this.over.speed);
      p.alpha *= this.over.alpha;
      // WE: the instance colour replaces the initializer colour (it is not a tint).
      if (this.over.color) p.color = this.over.color.slice();
      p.baseSize = p.size;
      p.baseAlpha = p.alpha;
      this.particles.push(p);
    }

    /** WE audio response (audioprocessingmode): 0..1 from the current level mapped through audioprocessingbounds. */
    audioFactor(o) {
      const mode = Number(o && o.audioprocessingmode) || 0;
      if (!mode) return 1;
      const bands = this.scene.audio && this.scene.audio[16];
      if (!bands) return 0;
      const V = this.scene.V;
      const s = Math.max(0, Math.min(15, V.num(o.audioprocessingfrequencystart, 0) | 0));
      const e = Math.max(s, Math.min(15, V.num(o.audioprocessingfrequencyend, 15) | 0));
      let l = 0;
      let r = 0;
      for (let i = s; i <= e; i++) { l += bands[0][i]; r += bands[1][i]; }
      const n = e - s + 1;
      const amp = mode === 2 ? l / n : mode === 3 ? r / n : Math.max(l, r) / n;
      const b = V.vec(o.audioprocessingbounds, 2, [0, 1]);
      const span = b[1] - b[0];
      return Math.max(0, Math.min(1, span > 0 ? (amp - b[0]) / span : amp >= b[0] ? 1 : 0));
    }

    step(dt) {
      const V = this.scene.V;
      this.time += dt;
      for (const e of this.emitters) {
        if (e.done) continue;
        const rate = V.num(e.rate, 5) * this.over.rate * this.audioFactor(e);
        if (e.instantaneous) {
          const n = Math.round(V.num(e.instantaneous, 0));
          for (let i = 0; i < n && this.particles.length < this.max; i++) this.spawn(e);
          e.done = true;
          continue;
        }
        e.acc += rate * dt;
        while (e.acc >= 1) {
          e.acc -= 1;
          if (this.particles.length < this.max) this.spawn(e);
        }
      }
      const alive = [];
      for (const p of this.particles) {
        p.age += dt;
        if (p.age >= p.life) continue;
        const t = p.age / p.life;
        let alphaMul = 1;
        for (const op of this.ops) {
          switch (op.name) {
            case 'movement': {
              const g = V.vec(op.gravity, 3, [0, 0, 0]);
              const drag = V.num(op.drag, 0);
              for (let i = 0; i < 3; i++) { p.vel[i] += g[i] * dt; p.vel[i] *= Math.max(0, 1 - drag * dt); }
              break;
            }
            case 'angularmovement': {
              const f = V.vec(op.force, 3, [0, 0, 0]);
              p.av += f[2] * dt;
              p.av *= Math.max(0, 1 - V.num(op.drag, 0) * dt);
              break;
            }
            case 'alphafade': {
              const fi = V.num(op.fadeintime, 0.5);
              const fo = V.num(op.fadeouttime, 0.5);
              if (fi > 0 && t < fi) alphaMul *= t / fi;
              if (fo > 0 && t > 1 - fo) alphaMul *= (1 - t) / fo;
              break;
            }
            case 'oscillateposition': {
              // Sway around the moving position: per-particle frequency/scale/phase, masked per axis.
              if (!p.osc) p.osc = { f: rnd(V.num(op.frequencymin, 0), V.num(op.frequencymax, 1)), s: rnd(V.num(op.scalemin, 0), V.num(op.scalemax, 1)), ph: rnd(V.num(op.phasemin, 0), V.num(op.phasemax, 1)), last: [0, 0, 0] };
              const mask = V.vec(op.mask, 3, [1, 1, 0]);
              const w = Math.sin((p.age * p.osc.f + p.osc.ph) * Math.PI * 2) * p.osc.s;
              for (let i = 0; i < 3; i++) { const o = w * mask[i]; p.pos[i] += o - p.osc.last[i]; p.osc.last[i] = o; }
              break;
            }
            case 'oscillatealpha': {
              const fr = (V.num(op.frequencymin, 1) + V.num(op.frequencymax, 1)) / 2;
              const lo = V.num(op.scalemin, 0); const hi = V.num(op.scalemax, 1);
              alphaMul *= lo + (hi - lo) * (0.5 + 0.5 * Math.sin((p.age * fr + p.seed) * Math.PI * 2));
              break;
            }
            case 'sizechange': {
              const st = V.num(op.starttime, 0); const et = V.num(op.endtime, 1);
              const k = Math.min(1, Math.max(0, (t - st) / ((et - st) || 1)));
              p.size = p.baseSize * (V.num(op.startvalue, 1) + (V.num(op.endvalue, 0) - V.num(op.startvalue, 1)) * k);
              break;
            }
            case 'turbulence': {
              const sp = (V.num(op.speedmin, 100) + V.num(op.speedmax, 250)) / 2;
              const sc = V.num(op.scale, 0.01) || 0.01;
              const ts = V.num(op.timescale, 1);
              const n1 = Math.sin(p.pos[1] * sc + this.time * ts + p.seed * 6.28);
              const n2 = Math.cos(p.pos[0] * sc - this.time * ts + p.seed * 3.14);
              p.vel[0] += n1 * sp * dt; p.vel[1] += n2 * sp * dt;
              break;
            }
            case 'vortex':
            case 'vortex_v2': {
              const sp = V.num(op.speedinner, V.num(op.speed, 100)) * (op.audioprocessingmode ? this.audioFactor(op) : 1);
              const ang = Math.atan2(p.pos[1], p.pos[0]) + Math.PI / 2;
              p.vel[0] += Math.cos(ang) * sp * dt; p.vel[1] += Math.sin(ang) * sp * dt;
              break;
            }
            case 'controlpointattract': {
              const sc = V.num(op.scale, 100);
              const len = Math.hypot(p.pos[0], p.pos[1]) || 1;
              p.vel[0] -= (p.pos[0] / len) * sc * dt; p.vel[1] -= (p.pos[1] / len) * sc * dt;
              break;
            }
            default: break;
          }
        }
        for (let i = 0; i < 3; i++) p.pos[i] += p.vel[i] * dt;
        p.rot += p.av * dt;
        p.alphaNow = p.baseAlpha * alphaMul;
        alive.push(p);
      }
      this.particles = alive;
    }
  }

  // ================================================================ puppet warp
  // WE puppet .mdl (reverse-engineered): "MDLVxxxx\0", u32 flags, u32, u32, material path, then a vertex
  // buffer (u32 bytes + vertices: position first; 4 x u32 bone indices at stride-40, 4 x f32 weights at
  // stride-24, uv at stride-8), an index buffer (u32 bytes + u16 triangles), "MDLS" skeleton
  // (u32, u32 count; per bone: name, u32 flags, i32 parent, u32 64, 4x4 local bind matrix, JSON) and
  // "MDLA" animations (per animation: u32 id, u32, name, mode, f32 fps, u32 length, u32, u32 tracks;
  // per track: u32 bone, u32 bytes, frames of 9 floats pos/rot(euler)/scale, local to the parent).
  const Puppet = (() => {
    const dec = new TextDecoder();
    const cstr = (bytes, o) => { const e = bytes.indexOf(0, o); if (e < 0 || e - o > 4096) return null; return [dec.decode(bytes.subarray(o, e)), e + 1]; };
    const tag = (bytes, t, from) => {
      const c = [...t].map((x) => x.charCodeAt(0));
      for (let i = bytes.indexOf(c[0], from); i >= 0 && i < bytes.length - 4; i = bytes.indexOf(c[0], i + 1)) {
        if (bytes[i + 1] === c[1] && bytes[i + 2] === c[2] && bytes[i + 3] === c[3]) return i;
      }
      return -1;
    };
    // 2D affine {a b c d x y}: x' = a*x + c*y + x0, y' = b*x + d*y + y0
    const mul = (A, B) => ({ a: A.a * B.a + A.c * B.b, b: A.b * B.a + A.d * B.b, c: A.a * B.c + A.c * B.d, d: A.b * B.c + A.d * B.d, x: A.a * B.x + A.c * B.y + A.x, y: A.b * B.x + A.d * B.y + A.y });
    const inv = (A) => {
      const det = A.a * A.d - A.b * A.c || 1e-9;
      const a = A.d / det; const b = -A.b / det; const c = -A.c / det; const d = A.a / det;
      return { a, b, c, d, x: -(a * A.x + c * A.y), y: -(b * A.x + d * A.y) };
    };
    const trs = (px, py, r, sx, sy) => { const cs = Math.cos(r); const sn = Math.sin(r); return { a: cs * sx, b: sn * sx, c: -sn * sy, d: cs * sy, x: px, y: py }; };

    function parseMesh(dv, bytes, start) {
      for (let p = start; p < start + 96 && p + 8 <= bytes.length; p++) {
        const V = dv.getUint32(p, true);
        if (V < 52 || p + 8 + V > bytes.length) continue;
        const I = dv.getUint32(p + 4 + V, true);
        if (!I || I % 6 || p + 8 + V + I > bytes.length) continue;
        let fallback = null;
        for (const s of [96, 92, 88, 84, 80, 76, 72, 68, 64, 60, 56, 52]) {
          if (V % s) continue;
          const nv = V / s;
          let ok = true; let skinned = true;
          for (let i = 0; i < nv && ok; i++) {
            const q = p + 4 + i * s;
            const u = dv.getFloat32(q + s - 8, true); const v = dv.getFloat32(q + s - 4, true);
            if (!(u > -0.05 && u < 1.05 && v > -0.05 && v < 1.05)) ok = false;
            if (skinned) {
              let sum = 0;
              for (let k = 0; k < 4; k++) { const w = dv.getFloat32(q + s - 24 + k * 4, true); if (!(w >= -0.001 && w <= 1.001)) skinned = false; sum += w; }
              for (let k = 0; k < 4; k++) if (dv.getUint32(q + s - 40 + k * 4, true) > 4096) skinned = false;
              if (Math.abs(sum - 1) > 0.05) skinned = false;
            }
          }
          if (!ok) continue;
          const idx = new Uint16Array(I / 2);
          let mx = 0;
          for (let k = 0; k < idx.length; k++) { idx[k] = dv.getUint16(p + 8 + V + k * 2, true); if (idx[k] > mx) mx = idx[k]; }
          if (mx >= nv) continue;
          const mesh = { nv, idx, pos: new Float32Array(nv * 2), uv: new Float32Array(nv * 2), end: p + 8 + V + I };
          if (skinned) { mesh.joints = new Uint16Array(nv * 4); mesh.weights = new Float32Array(nv * 4); }
          for (let i = 0; i < nv; i++) {
            const q = p + 4 + i * s;
            mesh.pos[i * 2] = dv.getFloat32(q, true); mesh.pos[i * 2 + 1] = dv.getFloat32(q + 4, true);
            mesh.uv[i * 2] = dv.getFloat32(q + s - 8, true); mesh.uv[i * 2 + 1] = dv.getFloat32(q + s - 4, true);
            if (skinned) {
              let sum = 0;
              for (let k = 0; k < 4; k++) { mesh.joints[i * 4 + k] = dv.getUint32(q + s - 40 + k * 4, true); sum += (mesh.weights[i * 4 + k] = dv.getFloat32(q + s - 24 + k * 4, true)); }
              if (sum > 0) for (let k = 0; k < 4; k++) mesh.weights[i * 4 + k] /= sum;
            }
          }
          if (skinned) return mesh;
          fallback = fallback || mesh;
        }
        if (fallback) return fallback;
      }
      return null;
    }

    function parseSkeleton(dv, bytes, from) {
      const at = tag(bytes, 'MDLS', from);
      if (at < 0) return null;
      let o = bytes.indexOf(0, at) + 1;
      o += 4; // section end / size
      const n = dv.getUint32(o, true); o += 4;
      if (!n || n > 4096) return null;
      const bones = [];
      for (let i = 0; i < n; i++) {
        const nm = cstr(bytes, o); if (!nm) return null; o = nm[1];
        o += 4; // flags
        const parent = dv.getInt32(o, true); o += 4;
        const msz = dv.getUint32(o, true); o += 4;
        if (msz !== 64 || parent >= i || o + 64 > bytes.length) return null;
        const m = []; for (let k = 0; k < 16; k++) { m.push(dv.getFloat32(o, true)); o += 4; }
        const js = cstr(bytes, o); if (!js) return null; o = js[1];
        const bind = { a: m[0], b: m[1], c: m[4], d: m[5], x: m[12], y: m[13] };
        bones.push({ parent, bind, trs: [m[12], m[13], Math.atan2(m[1], m[0]), Math.hypot(m[0], m[1]), Math.hypot(m[4], m[5])] });
      }
      const world = [];
      for (let i = 0; i < n; i++) world[i] = bones[i].parent >= 0 ? mul(world[bones[i].parent], bones[i].bind) : bones[i].bind;
      for (let i = 0; i < n; i++) bones[i].invBind = inv(world[i]);
      return { bones, end: o };
    }

    function findAnimation(dv, bytes, from, id, boneCount) {
      const at = tag(bytes, 'MDLA', from);
      if (at < 0) return null;
      for (let p = at + 9; p + 32 < bytes.length; p++) {
        if (dv.getUint32(p, true) !== id) continue;
        let o = p + 8;
        const nm = cstr(bytes, o); if (!nm) continue; o = nm[1];
        const md = cstr(bytes, o); if (!md || !/^(loop|mirror|single)$/.test(md[0])) continue; o = md[1];
        const fps = dv.getFloat32(o, true); const len = dv.getUint32(o + 4, true); const nt = dv.getUint32(o + 12, true); o += 16;
        if (!(fps > 0 && fps <= 1000) || !len || len > 1e6 || !nt || nt > boneCount) continue;
        const tracks = [];
        let ok = true;
        for (let i = 0; i < nt; i++) {
          if (o + 8 > bytes.length) { ok = false; break; }
          // Tracks follow bone order; the leading u32 is not a bone index (observed 0).
          const bone = i; const sz = dv.getUint32(o + 4, true); o += 8;
          if (sz % 36 || o + sz > bytes.length) { ok = false; break; }
          const fr = new Float32Array(sz / 4);
          for (let k = 0; k < fr.length; k++) fr[k] = dv.getFloat32(o + k * 4, true);
          o += sz;
          tracks.push({ bone, fr });
        }
        if (ok) return { id, name: nm[0], mode: md[0], fps, len, tracks };
      }
      return null;
    }

    function parse(buf, animIds = []) {
      const bytes = new Uint8Array(buf);
      const dv = new DataView(buf);
      if (bytes.length < 24 || dec.decode(bytes.subarray(0, 4)) !== 'MDLV') return null;
      let o = bytes.indexOf(0) + 1 + 12;
      o = bytes.indexOf(0, o) + 1;
      const mesh = parseMesh(dv, bytes, o);
      if (!mesh) return null;
      const out = { mesh, skeleton: null, anims: new Map() };
      if (!mesh.joints) return out;
      const sk = parseSkeleton(dv, bytes, mesh.end);
      if (!sk) return out;
      for (let i = 0; i < mesh.joints.length; i++) if (mesh.joints[i] >= sk.bones.length) mesh.joints[i] = 0;
      out.skeleton = sk;
      for (const id of animIds) {
        const a = findAnimation(dv, bytes, sk.end, Number(id), sk.bones.length);
        if (a) out.anims.set(Number(id), a);
      }
      return out;
    }

    /** Skins the mesh at time t with WE animation layers; writes 2D positions into `out`. */
    function pose(model, layers, t, out) {
      const { mesh, skeleton } = model;
      const bones = skeleton.bones;
      const n = bones.length;
      const loc = bones.map((b) => b.trs.slice());
      for (const L of layers) {
        if (L.visible === false) continue;
        const an = model.anims.get(Number(L.animation));
        if (!an) continue;
        const rate = Number(L.rate ?? 1);
        let f = t * an.fps * rate;
        if (an.mode === 'single') f = Math.min(Math.max(f, 0), an.len);
        else if (an.mode === 'mirror') { const m = ((f % (2 * an.len)) + 2 * an.len) % (2 * an.len); f = m > an.len ? 2 * an.len - m : m; }
        else f = ((f % an.len) + an.len) % an.len;
        const f0 = Math.floor(f); const k = f - f0;
        const w = Number(L.blend ?? 1);
        for (const tr of an.tracks) {
          const nf = tr.fr.length / 9;
          const i0 = Math.min(f0, nf - 1) * 9; const i1 = Math.min(f0 + 1, nf - 1) * 9;
          const fr = tr.fr;
          const px = fr[i0] + (fr[i1] - fr[i0]) * k;
          const py = fr[i0 + 1] + (fr[i1 + 1] - fr[i0 + 1]) * k;
          let dr = fr[i1 + 5] - fr[i0 + 5];
          if (dr > Math.PI) dr -= 2 * Math.PI; else if (dr < -Math.PI) dr += 2 * Math.PI;
          const rz = fr[i0 + 5] + dr * k;
          const sx = fr[i0 + 6] + (fr[i1 + 6] - fr[i0 + 6]) * k;
          const sy = fr[i0 + 7] + (fr[i1 + 7] - fr[i0 + 7]) * k;
          const b = bones[tr.bone].trs; const l = loc[tr.bone];
          if (L.additive) {
            l[0] += (px - b[0]) * w; l[1] += (py - b[1]) * w; l[2] += (rz - b[2]) * w;
            l[3] *= 1 + (sx / (b[3] || 1) - 1) * w; l[4] *= 1 + (sy / (b[4] || 1) - 1) * w;
          } else {
            l[0] += (px - l[0]) * w; l[1] += (py - l[1]) * w; l[2] += (rz - l[2]) * w; l[3] += (sx - l[3]) * w; l[4] += (sy - l[4]) * w;
          }
        }
      }
      const world = new Array(n);
      const skin = new Float64Array(n * 6);
      for (let i = 0; i < n; i++) {
        const l = loc[i];
        const L = trs(l[0], l[1], l[2], l[3], l[4]);
        world[i] = bones[i].parent >= 0 ? mul(world[bones[i].parent], L) : L;
        const K = mul(world[i], bones[i].invBind);
        skin.set([K.a, K.b, K.c, K.d, K.x, K.y], i * 6);
      }
      const { pos, joints, weights } = mesh;
      for (let v = 0; v < mesh.nv; v++) {
        const x = pos[v * 2]; const y = pos[v * 2 + 1];
        let ox = 0; let oy = 0;
        for (let j = 0; j < 4; j++) {
          const w = weights[v * 4 + j];
          if (!w) continue;
          const q = joints[v * 4 + j] * 6;
          ox += w * (skin[q] * x + skin[q + 2] * y + skin[q + 4]);
          oy += w * (skin[q + 1] * x + skin[q + 3] * y + skin[q + 5]);
        }
        out[v * 2] = ox; out[v * 2 + 1] = oy;
      }
      return out;
    }

    return { parse, pose };
  })();

  // ================================================================ static 3D models
  // WE .mdl (static): "MDLVxxxx\0", u32 vertex-format flags, u32, u32 sub-mesh count; per sub-mesh:
  // material path, u32 (0), u32 vertex bytes + interleaved vertices, u32 index bytes + u16 indices.
  // Vertex layout from the flags: position (always), normal (0x2), tangent vec4 (0x4), uv (0x8) or
  // uv pair as vec4 (0x20, for lightmaps).
  const Model3D = (() => {
    const dec = new TextDecoder();
    function parse(buf) {
      const bytes = new Uint8Array(buf);
      const dv = new DataView(buf);
      if (bytes.length < 24 || dec.decode(bytes.subarray(0, 4)) !== 'MDLV') return null;
      const version = Number(dec.decode(bytes.subarray(4, 8))) || 0;
      let o = bytes.indexOf(0) + 1;
      const flags = dv.getUint32(o, true); const count = dv.getUint32(o + 8, true); o += 12;
      if (!count || count > 256) return null;
      const layout = { position: 0 };
      let stride = 12;
      if (flags & 0x2) { layout.normal = stride; stride += 12; }
      if (flags & 0x4) { layout.tangent = stride; stride += 16; }
      if (flags & 0x10) { layout.color = stride; stride += 16; }
      if (flags & 0x8) { layout.uv = stride; stride += 8; } else if (flags & 0x20) { layout.uv4 = stride; stride += 16; }
      const meshes = [];
      for (let m = 0; m < count; m++) {
        while (o < bytes.length && bytes[o] === 0) o++; // MDLV0026 pads between sub-meshes
        const e = bytes.indexOf(0, o);
        if (e < 0) return null;
        const material = dec.decode(bytes.subarray(o, e)); o = e + 1;
        // MDLV0026+ (WE recompiles older models into it): u32 0, a bounding box (6 floats) and a u32
        // vertex format sit between the material and the vertex block.
        if (version >= 26) o += 28;
        let found = null;
        for (let p = o; p < o + 16 && p + 8 <= bytes.length; p++) {
          const V = dv.getUint32(p, true);
          if (!V || V % stride || p + 8 + V > bytes.length) continue;
          const I = dv.getUint32(p + 4 + V, true);
          if (!I || I % 2 || p + 8 + V + I > bytes.length) continue;
          found = { p, V, I }; break;
        }
        if (!found) return null;
        const { p, V, I } = found;
        const nv = V / stride;
        const vertices = bytes.slice(p + 4, p + 4 + V);
        const wide = nv > 65535 && I % 4 === 0;
        const ib = bytes.slice(p + 8 + V, p + 8 + V + I);
        const indices = wide ? new Uint32Array(ib.buffer) : new Uint16Array(ib.buffer);
        meshes.push({ material, nv, vertices, indices });
        o = p + 8 + V + I;
      }
      return { flags, stride, layout, meshes };
    }
    return { parse };
  })();

  // ================================================================ 4x4 matrices (column-major, GL convention: M * v)
  const Mat4 = {
    sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
    cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
    norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
    dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
    mul(a, b) {
      const o = new Float32Array(16);
      for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
      }
      return o;
    },
    lookAt(eye, center, up) {
      const f = Mat4.norm(Mat4.sub(center, eye));
      const s = Mat4.norm(Mat4.cross(f, up));
      const u = Mat4.cross(s, f);
      return new Float32Array([s[0], u[0], -f[0], 0, s[1], u[1], -f[1], 0, s[2], u[2], -f[2], 0, -Mat4.dot(s, eye), -Mat4.dot(u, eye), Mat4.dot(f, eye), 1]);
    },
    perspective(fovy, aspect, near, far) {
      const f = 1 / Math.tan(fovy / 2);
      return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
    },
    /** translate * rotate (euler radians, X then Y then Z) * scale */
    trs(t, r, s) {
      const [cx, cy, cz] = [Math.cos(r[0]), Math.cos(r[1]), Math.cos(r[2])];
      const [sx, sy, sz] = [Math.sin(r[0]), Math.sin(r[1]), Math.sin(r[2])];
      // R = Rz * Ry * Rx
      const m00 = cz * cy; const m01 = cz * sy * sx - sz * cx; const m02 = cz * sy * cx + sz * sx;
      const m10 = sz * cy; const m11 = sz * sy * sx + cz * cx; const m12 = sz * sy * cx - cz * sx;
      const m20 = -sy; const m21 = cy * sx; const m22 = cy * cx;
      return new Float32Array([m00 * s[0], m10 * s[0], m20 * s[0], 0, m01 * s[1], m11 * s[1], m21 * s[1], 0, m02 * s[2], m12 * s[2], m22 * s[2], 0, t[0], t[1], t[2], 1]);
    },
    mat3: (m) => [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]],
    invert(m) {
      const inv = new Float32Array(16);
      inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
      inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
      inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
      inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
      inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
      inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
      inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
      inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
      inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
      inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
      inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
      inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
      inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
      inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
      inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
      inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
      const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
      if (!det) return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      for (let i = 0; i < 16; i++) inv[i] /= det;
      return inv;
    },
    transform(m, v) {
      const x = v[0]; const y = v[1]; const z = v[2]; const w = v.length > 3 ? v[3] : 1;
      return [m[0] * x + m[4] * y + m[8] * z + m[12] * w, m[1] * x + m[5] * y + m[9] * z + m[13] * w, m[2] * x + m[6] * y + m[10] * z + m[14] * w, m[3] * x + m[7] * y + m[11] * z + m[15] * w];
    },
  };

  window.WeSceneExtras = { ScriptHost, ParticleSystem, loadFont, renderText, Vec2, Vec3, Vec4, WEMath, WEColor, Puppet, Model3D, Mat4 };
})();
