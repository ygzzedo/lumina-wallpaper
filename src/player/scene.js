/* Experimental Wallpaper Engine scene renderer (WebGL2).
 *
 * Supports: image layers (with transforms, alignment, color, alpha, blending), solid layers,
 * fullscreen/compose layers, sprite-sheet and MP4 textures, sounds, user property bindings and
 * effects — WE's own effect shaders (from scene.pkg or the WE install) are translated to
 * GLSL ES 3.00 at runtime; an effect that cannot be translated is skipped, never fatal.
 * Not supported yet: particles, text layers, 3D models/lighting, puppet animation.
 *
 * Texture convention used everywhere: row 0 = top of the image = v 0 (like WE / Direct3D).
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ helpers
  const log = (...a) => console.log('[scene]', ...a);
  const warn = (...a) => console.warn('[scene]', ...a);

  const lenientJson = (t) => window.WeShaderCompat.lenientJson(t);

  // LZ4 block decoder. Long literal runs and matches are copied natively (set / copyWithin / fill), short
  // ones byte by byte; a match that overlaps its own output repeats its pattern in growing chunks.
  function lz4(src, outSize) {
    const dst = new Uint8Array(outSize);
    const n = src.length;
    let s = 0;
    let d = 0;
    while (s < n) {
      const token = src[s++];
      let lit = token >> 4;
      if (lit === 15) { let b; do { b = src[s++]; lit += b; } while (b === 255); }
      if (lit) {
        if (lit > outSize - d) lit = outSize - d;
        if (lit < 24) { for (let i = 0; i < lit; i++) dst[d + i] = src[s + i]; } else dst.set(src.subarray(s, s + lit), d);
        s += lit; d += lit;
      }
      if (s >= n || d >= outSize) break;
      const off = src[s] | (src[s + 1] << 8);
      s += 2;
      let ml = token & 15;
      if (ml === 15) { let b; do { b = src[s++]; ml += b; } while (b === 255); }
      ml += 4;
      if (ml > outSize - d) ml = outSize - d;
      const m = d - off;
      if (off >= ml) {
        if (ml < 24) { for (let i = 0; i < ml; i++) dst[d + i] = dst[m + i]; } else dst.copyWithin(d, m, m + ml);
        d += ml;
      } else if (off === 1) {
        dst.fill(dst[m], d, d + ml);
        d += ml;
      } else {
        const end = d + ml;
        while (d < end) { const k = Math.min(end - d, d - m); dst.copyWithin(d, m, m + k); d += k; }
      }
    }
    return dst;
  }

  // Pixel size in a PNG or JPEG header, before any EXIF rotation (null if not found).
  function imageSize(u8) {
    if (u8.length > 24 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) {
      const w = ((u8[16] << 24) | (u8[17] << 16) | (u8[18] << 8) | u8[19]) >>> 0;
      const h = ((u8[20] << 24) | (u8[21] << 16) | (u8[22] << 8) | u8[23]) >>> 0;
      return w && h ? [w, h] : null;
    }
    if (u8.length > 4 && u8[0] === 0xff && u8[1] === 0xd8) {
      let i = 2;
      while (i + 9 < u8.length) {
        if (u8[i] !== 0xff) { i++; continue; }
        const m = u8[i + 1];
        if (m === 0xff) { i++; continue; }
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          const h = (u8[i + 5] << 8) | u8[i + 6];
          const w = (u8[i + 7] << 8) | u8[i + 8];
          return w && h ? [w, h] : null;
        }
        i += 2 + ((u8[i + 2] << 8) | u8[i + 3]);
      }
    }
    return null;
  }

  // Frame pacing for a capped rate: returns the frame's time budget (ms) when a frame is due, else 0.
  // The refresh period comes from rAF timestamps (a low percentile of recent gaps, so late frames do not
  // count). When a whole number of refreshes gives a rate at most 5% under the requested one, every n-th
  // refresh is drawn and each frame stays on screen equally long: 30 fps at 87 Hz becomes 29 fps, three
  // refreshes each, rather than 30 fps with three frames a second shown for two. Otherwise the frame
  // clock advances by whole intervals, so the requested rate holds where the refresh is not close to a
  // multiple of it (30 fps at 77 Hz).
  function pace(st, now, interval) {
    if (st.rafPrev != null) {
      const d = now - st.rafPrev;
      if (d > 2 && d < 100) {
        const g = st.rafGaps || (st.rafGaps = []);
        g.push(d);
        if (g.length > 60) g.shift();
        st.rafN = (st.rafN || 0) + 1;
        if (g.length >= 15 && st.rafN % 15 === 0) { const o = g.slice().sort((a, b) => a - b); st.vsync = o[Math.floor(o.length * 0.25)]; }
      }
    }
    st.rafPrev = now;
    if (!interval) { st.last = now; return 16.7; }
    const P = st.vsync || 0;
    const n = P ? Math.max(1, Math.ceil(interval / P - 0.02)) : 0;
    if (n && n * P <= interval * 1.05) {
      if (now - st.last < n * P - P / 2) return 0;
      st.last = now;
      return n * P;
    }
    if (now - st.last < interval - 2) return 0;
    st.last = now - st.last < interval * 2 ? st.last + interval : now;
    return interval;
  }

  // Largest power-of-two fraction (1, 1/2, 1/4, 1/8) that is still >= x. Buffers sized this way sample
  // their source from a whole mip level, which looks like WE's full-size buffers shown smaller.
  function pow2Fit(x) {
    const v = Math.max(0.125, Math.min(1, x || 1));
    return Math.pow(2, -Math.floor(Math.log2(1 / v) + 1e-3));
  }

  // Arguments of every call matched by `re` (which ends at the opening parenthesis) in `code`.
  function callArgs(code, re) {
    const out = [];
    let m;
    while ((m = re.exec(code))) {
      let depth = 1; let arg = ''; const args = [];
      for (let i = m.index + m[0].length; i < code.length; i++) {
        const c = code[i];
        if (c === '(') depth++;
        else if (c === ')' && --depth === 0) break;
        if (c === ',' && depth === 1) { args.push(arg.trim()); arg = ''; continue; }
        arg += c;
      }
      args.push(arg.trim());
      out.push(args);
    }
    return out;
  }

  // Does an effect shader read the layer image (g_Texture0) anywhere but at its own pixel? Displacement,
  // blur and distortion effects do: each such pass blurs a little at the resolution it runs at, so WE's
  // texture-resolution buffers keep them crisp. A vertex shader that moves v_TexCoord counts too.
  function resamplesImage(vs, fs) {
    const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const f = strip(fs); const v = strip(vs);
    const own = (a) => /^v_TexCoord(\.xy)?$/.test(a.replace(/\s+/g, ''));
    for (const args of callArgs(f, /\b(?:texSample2D|texSample2DLod|texture2D|texture2DLod|texture|textureLod)\s*\(/g)) {
      if (args[0] === 'g_Texture0' && !own(args[1] || '')) return true;
    }
    const asg = /\bv_TexCoord(\.xy|\.x|\.y)?\s*=\s*([^;]+);/g;
    let m;
    while ((m = asg.exec(v))) {
      const rhs = m[2].replace(/\s+/g, '');
      if (!/^a_TexCoord(\.xy|\.xyxy)?$/.test(rhs) && !/^vec4\(a_TexCoord(\.xy)?,/.test(rhs)) return true;
    }
    return false;
  }

  // Does a vertex shader move the quad (gl_Position other than the plain transform)? Each output pixel of
  // such a pass then shows the image from somewhere else, as with a resampling one.
  function movesGeometry(vs) {
    const v = vs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const re = /\bgl_Position\s*=\s*([^;]+);/g;
    let m;
    while ((m = re.exec(v))) {
      const rhs = m[1].replace(/\s+/g, '');
      if (!/^mul\(vec4\(a_Position(\.xyz)?,1(\.0)?\),g_ModelViewProjectionMatrix\)$/.test(rhs)
        && !/^g_ModelViewProjectionMatrix\*vec4\(a_Position(\.xyz)?,1(\.0)?\)$/.test(rhs)
        && !/^vec4\(a_Position(\.xyz)?,1(\.0)?\)$/.test(rhs)) return true;
    }
    return false;
  }

  // Built-in WE effects whose reach is known from their shader source (assets/effects/*/shaders):
  //   reach: how far (layer UV, per axis) a pass reads the previous image from its own pixel (Infinity = unknown);
  //   mask: textures that bound the pixels the pass can change ([{ slot, mode, grow }], all of them apply;
  //         mode 'mask': where it is not 0, 'inv': where it is not 1, 'flow': where a flow map is not
  //         neutral), or null when it can change any pixel.
  const fxNum = (p, u, d) => { const v = p.values[u]; return v && v.length && Number.isFinite(Number(v[0])) ? Number(v[0]) : d; };
  const sq = (x) => x * x;
  const REGION_FX = {
    // out = mix(in(uv), in(uv + o), mask(uv + o)), o = shake * amp^2 * flow(uv) with flow = (map - 0.498) * 2
    // (|shake| <= 1 without audio, |flow| <= 1.004): nothing moves where the flow map is neutral grey.
    shake: {
      reach: (p, d) => (d.AUDIOPROCESSING ? Infinity : 1.01 * sq(fxNum(p, 'g_Amp', 0.1))),
      mask: (p, d) => [{ slot: 1, mode: 'flow', grow: 0 }].concat(d.MASK && !d.AUDIOPROCESSING ? [{ slot: 3, mode: 'mask', grow: 1.01 * sq(fxNum(p, 'g_Amp', 0.1)) }] : []),
    },
    // uv += unit normal * strength^2 * mask; the specular highlight is added outside the mask too.
    waterripple: {
      reach: (p) => 1.01 * sq(fxNum(p, 'g_Strength', 0.1)),
      mask: (p, d) => (d.MASK && !d.SPECULAR ? [{ slot: 1, mode: 'mask', grow: 0 }] : null),
    },
    // uv += wave (|wave| <= 1) * unit perpendicular * strength^2 * mask.
    waterwaves: {
      reach: (p) => 1.01 * sq(fxNum(p, 'g_Strength', 0.1)),
      mask: (p, d) => (d.MASK ? [{ slot: 1, mode: 'mask', grow: 0 }] : null),
    },
    // MODE 0: uv += rotate(1/a, a) * (4 sines) * strength^2 * 0.005 * mask; MODE 1 moves the quad instead.
    foliagesway: {
      reach: (p, d, w, h) => {
        if (d.MODE) return Infinity;
        const a = Math.max(1e-3, (w / Math.max(1, h)) * fxNum(p, 'g_Ratio', 0.3));
        return 1.01 * 4 * 0.005 * sq(fxNum(p, 'g_Strength', 0.4)) * Math.hypot(1 / a, a);
      },
      mask: (p, d) => (!d.MODE && d.MASK ? [{ slot: 1, mode: 'mask', grow: 0 }] : null),
    },
    // alpha *= mask * userAlpha: with userAlpha 1, only pixels where the mask is below 1 change.
    opacity: {
      reach: () => 0,
      mask: (p, d) => (d.MASK && fxNum(p, 'g_UserAlpha', 1) === 1 ? [{ slot: 1, mode: 'inv', grow: 0 }] : null),
    },
  };

  // UV rectangles [u0, v0, u1, v1] (v down from the top of the layer); null = the whole buffer.
  const rectGrow = (r, gu, gv) => (r ? [Math.max(0, r[0] - gu), Math.max(0, r[1] - gv), Math.min(1, r[2] + gu), Math.min(1, r[3] + gv)] : null);
  const rectEmpty = (r) => !!r && (r[2] <= r[0] || r[3] <= r[1]);
  const rectIsect = (a, b) => {
    if (!a) return b; if (!b) return a;
    const r = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
    return rectEmpty(r) ? [0, 0, 0, 0] : r;
  };
  const rectUnion = (a, b) => {
    if (!a || !b) return null;
    if (rectEmpty(a)) return b; if (rectEmpty(b)) return a;
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  };
  const rectFull = (r) => !r || (r[0] <= 0 && r[1] <= 0 && r[2] >= 1 && r[3] >= 1);
  const rectSame = (a, b) => (!a && !b) || (!!a && !!b && a.every((x, i) => Math.abs(x - b[i]) < 1e-6));

  // ------------------------------------------------------------------ TEX parsing
  function parseTex(buf) {
    const dv = new DataView(buf);
    const u8 = new Uint8Array(buf);
    let o = 0;
    const i32 = () => { const v = dv.getInt32(o, true); o += 4; return v; };
    const f32 = () => { const v = dv.getFloat32(o, true); o += 4; return v; };
    const nstr = () => { let s = ''; while (o < u8.length) { const c = u8[o++]; if (!c) break; s += String.fromCharCode(c); } return s; };
    const m1 = nstr();
    if (!m1.startsWith('TEXV')) throw new Error('not a TEX file');
    nstr(); // TEXI0001
    const format = i32(); const flags = i32();
    const tw = i32(); const th = i32(); const iw = i32(); const ih = i32(); i32();
    const cont = nstr(); // TEXB000x
    const imageCount = i32();
    let fif = -1;
    let mp4 = false;
    if (cont === 'TEXB0003') fif = i32();
    else if (cont === 'TEXB0004') { fif = i32(); mp4 = i32() === 1; }
    const images = [];
    for (let im = 0; im < imageCount; im++) {
      const mipCount = i32();
      const mips = [];
      for (let m = 0; m < mipCount; m++) {
        const w = i32(); const h = i32();
        let compressed = false; let rawSize = 0;
        if (cont !== 'TEXB0001') { compressed = i32() === 1; rawSize = i32(); }
        const size = i32();
        mips.push({ w, h, compressed, rawSize, data: u8.subarray(o, o + size) });
        o += size;
      }
      images.push(mips);
    }
    let frames = null;
    if ((flags & 4) && o < u8.length) {
      const fc = nstr();
      const n = i32();
      if (fc === 'TEXS0003') { i32(); i32(); }
      if (fc === 'TEXS0002' || fc === 'TEXS0003') {
        frames = [];
        for (let i = 0; i < n; i++) {
          const imageId = i32(); const time = f32();
          const x = f32(); const y = f32(); const w = f32(); f32(); f32(); const h = f32();
          frames.push({ imageId, time, x, y, w, h });
        }
      }
    }
    return { format, flags, tw, th, iw, ih, fif, mp4, images, frames };
  }

  // ------------------------------------------------------------------ shader translation
  // See shader-compat.js (translation + compiler-guided repair).
  const { parseAnnotations } = window.WeShaderCompat;

  // ------------------------------------------------------------------ value helpers
  function makeVal(props) {
    const resolve = (v, depth = 0) => {
      if (v && typeof v === 'object' && !Array.isArray(v) && depth < 8) {
        if (v.user != null && props) {
          const name = typeof v.user === 'string' ? v.user : v.user.name;
          const p = props[name];
          if (p !== undefined) {
            const pv = p && typeof p === 'object' && 'value' in p ? p.value : p;
            if (typeof v.user === 'object' && v.user.condition !== undefined) return String(pv) === String(v.user.condition);
            return pv;
          }
        }
        // The fallback can itself be a binding ({user, value: {user, value}}).
        return 'value' in v ? resolve(v.value, depth + 1) : undefined;
      }
      return v;
    };
    const vec = (v, n, def) => {
      v = resolve(v);
      if (v == null || v === '') return def ? def.slice() : new Array(n).fill(0);
      if (typeof v === 'number') return new Array(n).fill(v);
      if (typeof v === 'boolean') return new Array(n).fill(v ? 1 : 0);
      const a = String(v).trim().split(/[\s,]+/).map(Number);
      while (a.length < n) a.push(def ? def[a.length] : a.length ? a[a.length - 1] : 0);
      return a.slice(0, n).map((x) => (Number.isFinite(x) ? x : 0));
    };
    const num = (v, def) => { const r = resolve(v); const x = typeof r === 'boolean' ? (r ? 1 : 0) : Number(r); return r == null || r === '' || !Number.isFinite(x) ? def : x; };
    const bool = (v, def) => { const r = resolve(v); return r == null ? def : r === true || r === 1 || r === '1' || r === 'true'; };
    return { resolve, vec, num, bool };
  }

  // 'previous', 'prev' and the layer's own composite buffer all mean: output of the previous pass.
  const isPrev = (n) => typeof n === 'string' && /^prev(ious)?$/i.test(n);

  // ------------------------------------------------------------------ renderer
  class WeScene {
    constructor(canvas, base, opts = {}) {
      this.canvas = canvas;
      this.base = base; // e.g. lumina-we://w/<id>/vfs/
      this.opts = opts;
      this.props = opts.props || {};
      this.V = makeVal(this.props);
      this.fps = opts.fps ?? 30;
      this.loadAdapt();
      this.paused = false;
      this.volume = 0.5;
      this.muted = false;
      this.textures = new Map();
      this.pool = new Map();
      // Test switches for exactness checks: noRegion computes every pixel of every pass and clears every
      // target (rendering before region planning); forceClear only brings the clears back.
      this.noRegion = false;
      this.forceClear = false;
      this.programs = new Map();
      this.layers = [];
      this.sounds = [];
      this.videos = [];
      this.animated = false;
      this.wantsAudio = false;
      this.audio = { 16: [new Float32Array(16), new Float32Array(16)], 32: [new Float32Array(32), new Float32Array(32)], 64: [new Float32Array(64), new Float32Array(64)] };
      this.start = performance.now();
      this.raf = 0;
      this.last = 0;
      this.dirty = true;
      this.stats = { layers: 0, effects: 0, effectsSkipped: 0, skipped: [], failures: [], compiled: [] };
    }

    url(rel) { return this.base + rel.split('/').map(encodeURIComponent).join('/'); }

    async fetchBuf(rel) {
      const r = await fetch(this.url(rel));
      if (!r.ok) return null;
      return r.arrayBuffer();
    }

    // Text files (JSON, shaders) are cached by path: the asset prefetch and the loader share them.
    fetchText(rel) {
      if (!this.textCache) this.textCache = new Map();
      let p = this.textCache.get(rel);
      if (!p) {
        p = fetch(this.url(rel)).then((r) => (r.ok ? r.text() : null)).catch(() => null);
        this.textCache.set(rel, p);
      }
      return p;
    }

    /**
     * Starts fetching (and decoding) everything the scene's objects reference, in parallel, so the
     * object-by-object build below mostly finds it ready: model/effect/material JSON, shader sources
     * and textures of visible objects.
     */
    prefetch(scene) {
      if (this.opts.compileOnly) return;
      const seen = new Set();
      const visit = (v, depth) => {
        if (depth > 8 || !v || typeof v !== 'object' || this.destroyed) return;
        if (Array.isArray(v)) { for (const x of v) visit(x, depth + 1); return; }
        for (const [k, x] of Object.entries(v)) {
          if (typeof x === 'string') {
            if (/\.json$/i.test(x) && !seen.has(x)) { seen.add(x); this.fetchJson(x).then((j) => visit(j, depth + 1)).catch(() => {}); }
            else if (k === 'shader' && !seen.has('s:' + x)) { seen.add('s:' + x); this.fetchText(`shaders/${x}.vert`); this.fetchText(`shaders/${x}.frag`); }
          } else if (k === 'textures' && Array.isArray(x)) {
            for (const tn of x) if (typeof tn === 'string' && tn && !/^_rt_/i.test(tn)) this.texture(tn);
          } else if (x && typeof x === 'object') visit(x, depth + 1);
        }
      };
      for (const o of scene.objects || []) if (o && o.visible !== false) visit(o, 0);
    }

    async fetchJson(rel) {
      const t = await this.fetchText(rel);
      return t == null ? null : lenientJson(t);
    }

    // ---------------------------------------------------------------- GL setup
    initGl() {
      const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'low-power' });
      if (!gl) throw new Error('WebGL2 indisponível');
      this.gl = gl;
      this.s3tc = gl.getExtension('WEBGL_compressed_texture_s3tc');
      // GPU time per frame (adaptive quality): heavy scenes are GPU-bound while the CPU side stays cheap.
      this.tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      this.tqPending = [];
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      this.vbo = gl.createBuffer();
      this.vao = gl.createVertexArray();
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferData(gl.ARRAY_BUFFER, 4 * 5 * 4, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 20, 12);
      this.basic = this.compile(
        '#version 300 es\nin vec3 a_Position; in vec2 a_TexCoord; out vec2 v; void main(){ v = a_TexCoord; gl_Position = vec4(a_Position, 1.0); }',
        '#version 300 es\nprecision highp float; in vec2 v; uniform sampler2D t; uniform vec4 c; uniform int f; out vec4 o; void main(){ vec4 s = texture(t, v); if (f == 8) s = vec4(s.rrr, s.g); else if (f == 9) s = vec4(1.0, 1.0, 1.0, s.r); o = vec4(s.rgb * c.rgb, s.a * c.a); }',
      );
      this.basicLoc = { t: gl.getUniformLocation(this.basic, 't'), c: gl.getUniformLocation(this.basic, 'c'), f: gl.getUniformLocation(this.basic, 'f') };
      this.white = this.solidTexture([255, 255, 255, 255]);
      this.black = this.solidTexture([0, 0, 0, 255]);
      this.whiteTex = { tex: this.white, w: 1, h: 1, tw: 1, th: 1, iw: 1, ih: 1, uvW: 1, uvH: 1 };
      this.blackTex = { tex: this.black, w: 1, h: 1, tw: 1, th: 1, iw: 1, ih: 1, uvW: 1, uvH: 1 };
    }

    solidTexture(rgba) {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      return t;
    }

    compile(vs, fs, quiet) {
      const gl = this.gl;
      const mk = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          const err = gl.getShaderInfoLog(s);
          gl.deleteShader(s);
          throw new Error(err);
        }
        return s;
      };
      const v = mk(gl.VERTEX_SHADER, vs);
      const f = mk(gl.FRAGMENT_SHADER, fs);
      const p = gl.createProgram();
      gl.attachShader(p, v);
      gl.attachShader(p, f);
      gl.bindAttribLocation(p, 0, 'a_Position');
      gl.bindAttribLocation(p, 1, 'a_TexCoord');
      gl.linkProgram(p);
      gl.deleteShader(v);
      gl.deleteShader(f);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        const err = gl.getProgramInfoLog(p);
        gl.deleteProgram(p);
        if (!quiet) warn('link', err);
        throw new Error(err);
      }
      return p;
    }

    // ---------------------------------------------------------------- textures
    async texture(name) {
      if (!name) return null;
      // Compile-only test mode: no texture decoding, just plausible metadata.
      if (this.opts.compileOnly) return { tex: this.white, w: 256, h: 256, tw: 256, th: 256, iw: 256, ih: 256, uvW: 1, uvH: 1 };
      if (this.textures.has(name)) return this.textures.get(name);
      const p = this.loadTexture(name).catch((err) => { warn('texture', name, err.message); return null; });
      this.textures.set(name, p);
      return p;
    }

    async loadTexture(name) {
      const clean = name.replace(/\.(tex|png|jpg|jpeg)$/i, '');
      let buf = await this.fetchBuf(`materials/${clean}.tex`);
      if (buf) return this.uploadTex(parseTex(buf));
      for (const ext of ['png', 'jpg', 'jpeg']) {
        buf = await this.fetchBuf(`materials/${clean}.${ext}`);
        if (buf) {
          // Images that need no shrinking (the usual case) are decoded once: the header gives their size.
          // Otherwise a first decode gives the exact (EXIF-rotated) size to shrink from.
          const dims = imageSize(new Uint8Array(buf));
          let ow; let oh; let bmp;
          if (dims && this.decodeScaleFor(dims[0], dims[1]) === 1) {
            bmp = await this.decodeImage(buf, dims[0], dims[1]);
            ow = bmp.width; oh = bmp.height;
          } else {
            const probe = await createImageBitmap(new Blob([buf]));
            ow = probe.width; oh = probe.height;
            probe.close();
            bmp = await this.decodeImage(buf, ow, oh);
          }
          const out = this.uploadBitmap(bmp, bmp.width, bmp.height, false, bmp.width, bmp.height, true);
          bmp.close();
          Object.assign(out, { tw: ow, th: oh, iw: ow, ih: oh });
          return out;
        }
      }
      throw new Error('não encontrada');
    }

    newTex(clamp) {
      const gl = this.gl;
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      const wrap = clamp ? gl.CLAMP_TO_EDGE : gl.REPEAT;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      return t;
    }

    mipmap() {
      const gl = this.gl;
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    }

    // Makes the bound texture allocate its GPU storage now (attaching it to a framebuffer does), so the
    // uploads that follow are written straight into it. Data uploaded into a texture that has no storage yet
    // stays in the GPU process as a CPU-side copy (ANGLE's staging images) for as long as the texture lives:
    // measured on 4K images, about 1.1x their size of resident memory.
    realize(tex) {
      const gl = this.gl;
      if (!this.scratchFb) this.scratchFb = gl.createFramebuffer();
      const prev = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.scratchFb);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prev);
    }

    // How many leading levels of a TEX mip chain have the standard sizes (level m = size >> m, at least 1).
    // A level of any other size would leave the texture incomplete, and immutable storage needs them.
    chainLevels(mip, chain) {
      let n = 1;
      if (chain) {
        for (let m = 1; m < chain.length; m++) {
          const c = chain[m];
          if (!c || c.w !== Math.max(1, mip.w >> m) || c.h !== Math.max(1, mip.h >> m)) break;
          n++;
        }
      }
      return n;
    }

    // Uploads `src` (w x h) at the top-left of an allocW x allocH texture. `mips`: build mip levels
    // (WE samples a TEX file's own levels with trilinear filtering, and none when the file has one level).
    uploadBitmap(src, w, h, clamp, allocW = w, allocH = h, mips = true) {
      const gl = this.gl;
      const tex = this.newTex(clamp);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, allocW, allocH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      this.realize(tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
      if (mips) this.mipmap();
      gl.flush();
      return { tex, w: allocW, h: allocH, tw: allocW, th: allocH, iw: w, ih: h, uvW: w / allocW, uvH: h / allocH };
    }

    // Textures load at full size, like WE with "texture resolution: full": the GPU picks the mip level.
    // (Shrinking them beforehand made the GPU blend in a blurrier level: 4K scenes looked soft.)
    // Only huge images (over 8K x 4K pixels) are halved, in powers of two. After a lost WebGL context
    // (`lowMemory`, usually video memory running out) images stop at the power-of-two fraction that
    // still covers the screen: the same mip level the GPU would show, for a quarter of the memory.
    decodeScaleFor(w, h) {
      let k = this.opts.lowMemory ? pow2Fit(this.texScale || 1) : 1;
      while (w * h * k * k > 7680 * 4320 && k > 0.125) k /= 2;
      return k;
    }

    async decodeImage(data, origW, origH) {
      const s = this.decodeScaleFor(origW, origH);
      const opts = { premultiplyAlpha: 'none', colorSpaceConversion: 'none' };
      if (s < 1) Object.assign(opts, { resizeWidth: Math.max(1, Math.round(origW * s)), resizeHeight: Math.max(1, Math.round(origH * s)), resizeQuality: 'high' });
      return createImageBitmap(new Blob([data]), opts);
    }

    async uploadTex(t) {
      const gl = this.gl;
      const clamp = !!(t.flags & 2);
      const mip = t.images[0] && t.images[0][0];
      if (!mip) throw new Error('sem imagem');
      let data = mip.data;
      if (mip.compressed) data = lz4(data, mip.rawSize);
      // Video textures: flagged with 0x20 (and the payload is an MP4: "....ftyp").
      const isMp4 = (t.flags & 32) || (data.length > 12 && data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70);
      if (isMp4) t.mp4 = true;
      const tw = Math.max(t.tw, mip.w);
      const th = Math.max(t.th, mip.h);
      let out;
      if (t.mp4) {
        out = await this.videoTexture(data, t, clamp);
      } else if (t.fif !== -1) {
        const bmp = await this.decodeImage(data, mip.w, mip.h);
        const k = bmp.width / mip.w;
        out = this.uploadBitmap(bmp, bmp.width, bmp.height, clamp, Math.max(bmp.width, Math.round(tw * k)), Math.max(bmp.height, Math.round(th * k)), t.images[0].length > 1);
        bmp.close();
        Object.assign(out, { tw, th, iw: t.iw, ih: t.ih });
      } else {
        const tex = this.uploadRaw(t, mip, data, clamp, t.images[0]);
        out = { tex, w: mip.w, h: mip.h, tw: mip.w, th: mip.h, iw: t.iw, ih: t.ih, uvW: Math.min(1, t.iw / mip.w) || 1, uvH: Math.min(1, t.ih / mip.h) || 1 };
        // Sprite sheets spread over several images (frames carry an imageId).
        if (t.images.length > 1 && t.frames && t.frames.some((fr) => fr.imageId > 0)) {
          out.images = [tex];
          for (let im = 1; im < t.images.length; im++) {
            const m = t.images[im] && t.images[im][0];
            if (!m) break;
            out.images.push(this.uploadRaw(t, m, m.compressed ? lz4(m.data, m.rawSize) : m.data, clamp, t.images[im]));
          }
        }
      }
      // TEX flag 1 = "nointerpolation" (pixel art, noise/lookup tables): WE samples these with nearest filtering.
      if (t.flags & 1) {
        for (const tx of out.images || [out.tex]) {
          gl.bindTexture(gl.TEXTURE_2D, tx);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        }
        out.nearest = true;
      }
      out.format = t.format;
      out.clamp = clamp;
      if (t.frames && t.frames.length) {
        out.frames = t.frames;
        out.duration = t.frames.reduce((sum, fr) => sum + fr.time, 0);
        if (t.frames.length > 1) this.animated = true;
      }
      return out;
    }

    /**
     * Uploads one raw/DXT image of a TEX file; returns the GL texture. `chain` is the image's list of mip
     * levels: like WE, a file with several levels is sampled with them (trilinear), one with a single
     * level without mipmaps.
     */
    uploadRaw(t, mip, data, clamp, chain) {
      const gl = this.gl;
      {
        const tex = this.newTex(clamp);
        const fmt = t.format;
        const levels = chain ? chain.length : 1;
        if (fmt === 0 || fmt === 8 || fmt === 9) {
          const ifmt = fmt === 0 ? gl.RGBA : fmt === 8 ? gl.RG8 : gl.LUMINANCE;
          const efmt = fmt === 0 ? gl.RGBA : fmt === 8 ? gl.RG : gl.LUMINANCE;
          let top = 0;
          if (fmt !== 9) {
            // The file's own smaller levels, exactly as WE samples them. All levels are defined empty and the
            // storage allocated before the data goes in (see realize()).
            const n = this.chainLevels(mip, chain);
            for (let m = 0; m < n; m++) gl.texImage2D(gl.TEXTURE_2D, m, ifmt, Math.max(1, mip.w >> m), Math.max(1, mip.h >> m), 0, efmt, gl.UNSIGNED_BYTE, null);
            this.realize(tex);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, mip.w, mip.h, efmt, gl.UNSIGNED_BYTE, data);
            gl.getError();
            for (let m = 1; m < n; m++) {
              const c = chain[m];
              gl.texSubImage2D(gl.TEXTURE_2D, m, 0, 0, c.w, c.h, efmt, gl.UNSIGNED_BYTE, c.compressed ? lz4(c.data, c.rawSize) : c.data);
              if (gl.getError() !== gl.NO_ERROR) break;
              top = m;
            }
          } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, mip.w, mip.h, 0, efmt, gl.UNSIGNED_BYTE, data);
            gl.getError();
            for (let m = 1; m < levels; m++) {
              const c = chain[m];
              if (!c || !c.w || !c.h) break;
              gl.texImage2D(gl.TEXTURE_2D, m, ifmt, c.w, c.h, 0, efmt, gl.UNSIGNED_BYTE, c.compressed ? lz4(c.data, c.rawSize) : c.data);
              if (gl.getError() !== gl.NO_ERROR) break;
              top = m;
            }
          }
          if (top > 0) {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, top);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          }
        } else if (fmt === 4 || fmt === 6 || fmt === 7) {
          if (!this.s3tc) throw new Error('DXT não suportado pela GPU');
          const internal = fmt === 4 ? this.s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT : fmt === 6 ? this.s3tc.COMPRESSED_RGBA_S3TC_DXT3_EXT : this.s3tc.COMPRESSED_RGBA_S3TC_DXT1_EXT;
          // The file's own smaller levels (compressed GPU textures cannot generate them), in immutable storage
          // of exactly those levels: built level by level, the texture gets storage for a whole mip chain, and
          // the GPU process holds about half the image's size more for single-level images (measured).
          const n = this.chainLevels(mip, chain);
          let top = 0;
          gl.getError();
          gl.texStorage2D(gl.TEXTURE_2D, n, internal, mip.w, mip.h);
          if (gl.getError() === gl.NO_ERROR) {
            gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, mip.w, mip.h, internal, data);
            gl.getError();
            for (let m = 1; m < n; m++) {
              const c = chain[m];
              gl.compressedTexSubImage2D(gl.TEXTURE_2D, m, 0, 0, c.w, c.h, internal, c.compressed ? lz4(c.data, c.rawSize) : c.data);
              if (gl.getError() !== gl.NO_ERROR) break;
              top = m;
            }
          } else {
            gl.compressedTexImage2D(gl.TEXTURE_2D, 0, internal, mip.w, mip.h, 0, data);
            gl.getError();
            for (let m = 1; m < levels; m++) {
              const c = chain[m];
              if (!c || !c.w || !c.h) break;
              gl.compressedTexImage2D(gl.TEXTURE_2D, m, internal, c.w, c.h, 0, c.compressed ? lz4(c.data, c.rawSize) : c.data);
              if (gl.getError() !== gl.NO_ERROR) break;
              top = m;
            }
          }
          if (top > 0) {
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, top);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          }
        } else {
          throw new Error(`formato ${fmt} não suportado`);
        }
        // Submitted at once, the upload's staging memory is reused by the next one; uploads queued without a
        // flush each keep their own (measured: 4 large DXT images in a row cost the GPU process 2.1x their
        // size, flushed one by one 1.3x).
        gl.flush();
        return tex;
      }
    }

    async videoTexture(data, t, clamp) {
      const gl = this.gl;
      const video = document.createElement('video');
      video.muted = true; video.loop = true; video.playsInline = true;
      video.src = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      await new Promise((res, rej) => { video.onloadeddata = res; video.onerror = () => rej(new Error('vídeo inválido')); });
      video.play().catch(() => {});
      const tex = this.newTex(clamp);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      const out = { tex, w: video.videoWidth, h: video.videoHeight, tw: video.videoWidth, th: video.videoHeight, iw: video.videoWidth, ih: video.videoHeight, uvW: 1, uvH: 1, video };
      this.videos.push(out);
      this.animated = true;
      return out;
    }

    // ---------------------------------------------------------------- FBOs
    /** Material pass of a model drawn in screen space (its vertex shader never uses the model/camera matrices), else null. */
    async screenModelPass(path) {
      const buf = await this.fetchBuf(path);
      if (!buf || buf.byteLength < 24) return null;
      const bytes = new Uint8Array(buf);
      if (String.fromCharCode(...bytes.slice(0, 4)) !== 'MDLV') return null;
      const start = bytes.indexOf(0) + 1 + 12;
      const end = bytes.indexOf(0, start);
      if (end <= start) return null;
      const matPath = new TextDecoder().decode(bytes.slice(start, end));
      const mat = await this.fetchJson(matPath);
      const pass = mat && mat.passes && mat.passes[0];
      if (!pass || !pass.shader) return null;
      // Raw text (no includes): headers declare the matrices even when the shader never uses them.
      const vs = await this.fetchText(`shaders/${pass.shader}.vert`);
      if (!vs || !/gl_Position\s*=/.test(vs) || /g_(ModelViewProjection|Model|ViewProjection)Matrix/.test(vs)) return null;
      return pass;
    }

    /** Full-scene background drawn by a screen-space model's own material shader. */
    async addScreenModel(obj, pass) {
      const layer = this.baseLayer(obj, 'image');
      Object.assign(layer, {
        tex: this.whiteTex,
        size: [this.sceneW, this.sceneH],
        origin: [this.sceneW / 2, this.sceneH / 2, 0],
        scale: [1, 1, 1],
        angles: [0, 0, 0],
        blending: String(pass.blending || 'translucent').toLowerCase(),
        effects: [],
      });
      layer.basePass = await this.buildPass(pass, {}, { base: true });
      if (window.__flipScreenModel !== false) layer.basePass.flipV = true; // screen quads: v = 0 at the top (WE)
      layer.modelPath = String(obj.model);
      this.registerNode(layer, obj);
      layer.originalOrigin = layer.origin.slice();
      layer.parallaxDepth = [0, 0];
      this.layers.push(layer);
      this.attachScripts(layer, obj);
    }

    /**
     * Puppet warp layer: the texture is an atlas of parts that the MDL mesh puts back together.
     * With a skeleton and animation layers the mesh is skinned on the CPU and redrawn every frame
     * (at a resolution matched to the screen); otherwise it is baked once.
     */
    async createPuppet(path, tex, animLayers) {
      const buf = await this.fetchBuf(path);
      const layers = Array.isArray(animLayers) ? animLayers.filter((l) => l && l.animation != null) : [];
      const model = buf && window.WeSceneExtras.Puppet.parse(buf, layers.map((l) => Number(l.animation)));
      if (!model) throw new Error('malha do puppet não reconhecida');
      const gl = this.gl;
      const w = tex.iw || tex.w; const h = tex.ih || tex.h;
      const animated = !!(model.skeleton && model.anims.size && layers.some((l) => l.visible !== false && model.anims.has(Number(l.animation))));
      // Animated puppets redraw every frame: their buffer is the power-of-two fraction of the atlas that
      // still covers the screen (sampled from the matching mip level, so it stays as sharp as WE's).
      const ps = animated ? Math.max(0.125, pow2Fit(this.texScale || 1) * Math.min(1, this.opts.renderScale ?? 1)) : 1;
      const pw = Math.max(1, Math.round(w * ps)); const ph = Math.max(1, Math.round(h * ps));
      if (!this.puppetProg) {
        this.puppetProg = this.compile(
          '#version 300 es\nin vec2 p; in vec2 u; uniform vec2 hsz; uniform int mode; out vec2 v;\nvoid main(){ v = u; gl_Position = mode == 1 ? vec4(p, 0.0, 1.0) : vec4(p.x / hsz.x, -p.y / hsz.y, 0.0, 1.0); }',
          '#version 300 es\nprecision highp float; precision highp int; in vec2 v; uniform sampler2D t; uniform int mode; uniform vec2 uvs; out vec4 o;\nvoid main(){ if (mode == 1) { vec4 c = texture(t, v); o = c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); } else { vec4 c = texture(t, v * uvs); o = vec4(c.rgb * c.a, c.a); } }');
        gl.bindAttribLocation(this.puppetProg, 0, 'p');
        gl.bindAttribLocation(this.puppetProg, 1, 'u');
        gl.linkProgram(this.puppetProg);
        const U = (n) => gl.getUniformLocation(this.puppetProg, n);
        this.puppetU = { t: U('t'), mode: U('mode'), hsz: U('hsz'), uvs: U('uvs') };
        this.quadVbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1]), gl.STATIC_DRAW);
      }
      const { mesh } = model;
      const pre = this.fbo(pw, ph);
      const out = this.fbo(pw, ph);
      const vao = gl.createVertexArray();
      const pb = gl.createBuffer(); const ub = gl.createBuffer(); const ib = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, pb);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.pos, animated ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, ub);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.uv, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.idx, gl.STATIC_DRAW);
      const qvao = gl.createVertexArray();
      gl.bindVertexArray(qvao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVbo);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
      gl.bindVertexArray(this.vao);
      const posed = animated ? new Float32Array(mesh.nv * 2) : null;
      let lastT = -1;
      const draw = () => {
        const vp = gl.getParameter(gl.VIEWPORT);
        const U = this.puppetU;
        gl.useProgram(this.puppetProg);
        // 1) parts in index order, premultiplied "over" blending
        gl.bindVertexArray(vao);
        gl.bindFramebuffer(gl.FRAMEBUFFER, pre.fb);
        gl.viewport(0, 0, pw, ph);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex.tex);
        gl.uniform1i(U.t, 0); gl.uniform1i(U.mode, 0);
        gl.uniform2f(U.hsz, w / 2, h / 2); gl.uniform2f(U.uvs, tex.uvW || 1, tex.uvH || 1);
        gl.drawElements(gl.TRIANGLES, mesh.idx.length, gl.UNSIGNED_SHORT, 0);
        // 2) back to straight alpha like every other layer texture
        gl.bindVertexArray(qvao);
        gl.bindFramebuffer(gl.FRAMEBUFFER, out.fb);
        gl.disable(gl.BLEND);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.bindTexture(gl.TEXTURE_2D, pre.tex);
        gl.uniform1i(U.mode, 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(vp[0], vp[1], vp[2], vp[3]);
        gl.bindVertexArray(this.vao);
      };
      draw();
      const result = {
        animated,
        tex: { ...tex, tex: out.tex, tw: pw, th: ph, iw: w, ih: h, w, h, uvW: 1, uvH: 1, format: 0, frames: null },
        update: (time) => {
          if (!animated || Math.abs(time - lastT) < 1 / 120) return;
          lastT = time;
          window.WeSceneExtras.Puppet.pose(model, layers, time, posed);
          gl.bindBuffer(gl.ARRAY_BUFFER, pb);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, posed);
          draw();
        },
      };
      if (!animated) {
        // Static bake: the mesh buffers are no longer needed.
        gl.deleteBuffer(pb); gl.deleteBuffer(ub); gl.deleteBuffer(ib); gl.deleteVertexArray(vao); gl.deleteVertexArray(qvao);
        this.freeFbo(pre);
      }
      return result;
    }

    // ---------------------------------------------------------------- 3D scenes
    async setup3D(scene) {
      const V = this.V;
      const g = scene.general || {};
      const cam = scene.camera || {};
      this.is3D = true;
      this.models = [];
      this.lights3 = [];
      this.ambient3 = V.vec(g.ambientcolor, 3, [0, 0, 0]);
      this.skylight3 = V.vec(g.skylightcolor, 3, [0, 0, 0]);
      const base = { eye: V.vec(cam.eye, 3, [0, 0, 1]), center: V.vec(cam.center, 3, [0, 0, 0]), up: V.vec(cam.up, 3, [0, 1, 0]), zoom: 1 };
      const paths = [];
      for (const p of Array.isArray(cam.paths) ? cam.paths : []) {
        const js = await this.fetchJson(String(p));
        for (const path of (js && js.paths) || []) {
          const tr = (path.transforms || []).map((t) => ({
            t: Number(t.timestamp) || 0, eye: V.vec(t.eye, 3, base.eye), center: V.vec(t.center, 3, base.center), up: V.vec(t.up, 3, base.up), zoom: V.num(t.zoom, 1),
          })).sort((a, b) => a.t - b.t);
          if (tr.length) paths.push({ duration: Math.max(0.001, Number(path.duration) || tr[tr.length - 1].t || 1), tr });
        }
      }
      this.cam3 = { fov: V.num(g.fov, 50), near: Math.max(0.0001, V.num(g.nearz, 0.01)), far: V.num(g.farz, 10000), base, paths };
    }

    addLight(obj) {
      const V = this.V;
      const node = this.baseLayer(obj, 'light');
      node.lightColor = V.vec(obj.color, 3, [1, 1, 1]);
      node.intensity = V.num(obj.intensity, 1);
      node.radius = V.num(obj.radius, 10);
      this.registerNode(node, obj);
      this.lights3.push(node);
    }

    /** Camera pose at time t: cycles through the scene's camera paths (eased between keyframes). */
    updateCamera3D(time) {
      const c = this.cam3;
      let pose = c.base;
      if (c.paths.length) {
        const total = c.paths.reduce((a, p) => a + p.duration, 0);
        let t = time % total;
        let path = c.paths[0];
        for (const p of c.paths) { if (t <= p.duration) { path = p; break; } t -= p.duration; }
        const tr = path.tr;
        if (tr.length === 1 || t <= tr[0].t) pose = tr[0];
        else if (t >= tr[tr.length - 1].t) pose = tr[tr.length - 1];
        else {
          let i = 0; while (i < tr.length - 2 && t > tr[i + 1].t) i++;
          const a = tr[i]; const b = tr[i + 1];
          let k = (t - a.t) / ((b.t - a.t) || 1); k = k * k * (3 - 2 * k);
          const mix = (x, y) => x.map((v, j) => v + (y[j] - v) * k);
          pose = { eye: mix(a.eye, b.eye), center: mix(a.center, b.center), up: mix(a.up, b.up), zoom: a.zoom + (b.zoom - a.zoom) * k };
        }
      }
      const M = window.WeSceneExtras.Mat4;
      const aspect = this.canvas.width / Math.max(1, this.canvas.height);
      const fov = (c.fov / Math.max(0.05, pose.zoom || 1)) * Math.PI / 180;
      this.view3 = M.lookAt(pose.eye, pose.center, pose.up);
      this.proj3 = M.perspective(fov, aspect, c.near, c.far);
      this.viewProj3 = M.mul(this.proj3, this.view3);
      this.eye3 = pose.eye;
      const f = M.norm(M.sub(pose.center, pose.eye));
      const r = M.norm(M.cross(f, pose.up));
      this.viewRight3 = r; this.viewUp3 = M.cross(r, f);
    }

    modelMatrix(l) {
      const M = window.WeSceneExtras.Mat4;
      let m = M.trs(l.origin, l.angles, l.scale);
      const p = l.parentId != null && this.nodes ? this.nodes.get(String(l.parentId)) : null;
      if (p && p !== l && !l.noPropagation) m = M.mul(this.modelMatrix(p), m);
      return m;
    }

    async addModel(obj) {
      const gl = this.gl;
      const buf = await this.fetchBuf(String(obj.model));
      const model = buf && window.WeSceneExtras.Model3D.parse(buf);
      if (!model) throw new Error('modelo 3D não reconhecido');
      const layer = this.baseLayer(obj, 'model');
      layer.size = [1, 1];
      layer.meshes = [];
      for (const mesh of model.meshes) {
        const mat = await this.fetchJson(mesh.material);
        const pass = mat && mat.passes && mat.passes[0];
        if (!pass || !pass.shader) continue;
        let bp;
        try { bp = await this.buildPass(pass, {}, { base: true }); } catch (err) { warn('material 3D', pass.shader, String(err.message).slice(0, 200)); continue; }
        if (this.opts.compileOnly) continue;
        const prog = bp.program;
        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const vb = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vb);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
        const L = model.layout; const st = model.stride;
        const attr = (name, size, off) => { const loc = gl.getAttribLocation(prog, name); if (loc >= 0 && off != null) { gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, st, off); } };
        attr('a_Position', 3, L.position);
        attr('a_Normal', 3, L.normal);
        attr('a_Tangent4', 4, L.tangent);
        attr('a_Color', 4, L.color);
        if (L.uv != null) { attr('a_TexCoord', 2, L.uv); attr('a_TexCoordVec4', 2, L.uv); }
        if (L.uv4 != null) { attr('a_TexCoordVec4', 4, L.uv4); attr('a_TexCoord', 2, L.uv4); }
        const ib = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
        gl.bindVertexArray(this.vao);
        const lower = (v, d) => String(v == null ? d : v).toLowerCase();
        const reflective = (bp.textures || []).some((t) => typeof t === 'string' && /^_rt_reflection/i.test(t));
        if (reflective) this.needsReflection3 = true;
        layer.meshes.push({
          reflective,
          pass: bp, vao, count: mesh.indices.length, type: mesh.indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
          depthTest: lower(pass.depthtest, 'enabled') !== 'disabled', depthWrite: lower(pass.depthwrite, 'enabled') !== 'disabled',
          cull: lower(pass.cullmode, 'normal'), blending: lower(pass.blending, 'normal'),
        });
      }
      layer.modelPath = String(obj.model);
      this.registerNode(layer, obj);
      layer.originalOrigin = layer.origin.slice();
      this.layers.push(layer);
      this.attachScripts(layer, obj);
      this.animated = true;
    }

    /** All visible models: opaque ones in scene order, then translucent ones sorted back to front. */
    drawModels3D(time) {
      const ls = this.layers.filter((l) => l.kind === 'model' && !l.destroyed && this.shown(l) && !(window.__luminaSkip && window.__luminaSkip(l)));
      if (this.needsReflection3) this.renderReflection3D(ls, time);
      for (const l of ls) this.drawModel(l, time, 'opaque');
      const eye = this.eye3 || [0, 0, 0];
      const far = ls.map((l) => { const m = this.modelMatrix(l); return { l, d: Math.hypot(m[12] - eye[0], m[13] - eye[1], m[14] - eye[2]) }; }).sort((a, b) => b.d - a.d);
      for (const { l } of far) this.drawModel(l, time, 'translucent');
    }

    /** _rt_Reflection: the opaque scene seen through a camera mirrored about the floor (y = 0). */
    renderReflection3D(ls, time) {
      const gl = this.gl;
      const M = window.WeSceneExtras.Mat4;
      const w = this.canvas.width; const h = this.canvas.height;
      if (!this.reflFbo || this.reflFbo.w !== w || this.reflFbo.h !== h) { this.freeFbo(this.reflFbo); this.reflFbo = this.fbo(w, h, true); }
      const saved = { vp: this.viewProj3, view: this.view3, eye: this.eye3 };
      const mirror = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      this.view3 = M.mul(saved.view, mirror);
      // Oblique near plane = the floor (y = 0), so geometry below it never covers the reflection.
      const vinv = M.invert(this.view3);
      const pw = [0, 1, 0, -0.001];
      const C = [0, 1, 2, 3].map((i) => vinv[i * 4] * pw[0] + vinv[i * 4 + 1] * pw[1] + vinv[i * 4 + 2] * pw[2] + vinv[i * 4 + 3] * pw[3]);
      const P = this.proj3.slice();
      const pinv = M.invert(P);
      const q = M.transform(pinv, [Math.sign(C[0]), Math.sign(C[1]), 1, 1]);
      const dq = C[0] * q[0] + C[1] * q[1] + C[2] * q[2] + C[3] * q[3];
      if (Math.abs(dq) > 1e-9) {
        const c = C.map((x) => (x * 2) / dq);
        P[2] = c[0] - P[3]; P[6] = c[1] - P[7]; P[10] = c[2] - P[11]; P[14] = c[3] - P[15];
      }
      this.viewProj3 = M.mul(P, this.view3);
      this.eye3 = [saved.eye[0], -saved.eye[1], saved.eye[2]];
      this.target(this.reflFbo);
      gl.clearColor(this.clear[0], this.clear[1], this.clear[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      this.reflecting3 = true;
      for (const l of ls) this.drawModel(l, time, 'opaque');
      this.reflecting3 = false;
      this.viewProj3 = saved.vp; this.view3 = saved.view; this.eye3 = saved.eye;
      this.target(this.sceneFbo);
    }

    drawModel(l, time, which) {
      const gl = this.gl;
      if (!this.viewProj3 || !l.meshes) return;
      const meshes = l.meshes.filter((m) => (!which || ((m.blending === 'normal' || m.blending === 'opaque') === (which === 'opaque'))) && !(this.reflecting3 && m.reflective));
      if (!meshes.length) return;
      const M = window.WeSceneExtras.Mat4;
      const model = this.modelMatrix(l);
      const mvp = M.mul(this.viewProj3, model);
      const inv = M.invert(model);
      const lights = this.lights3.filter((n) => this.shown(n)).slice(0, 4);
      const lp = new Float32Array(12); const lc = new Float32Array(16);
      lights.forEach((n, i) => {
        const w = this.modelMatrix(n);
        lp.set([w[12], w[13], w[14]], i * 3);
        lc.set([n.lightColor[0] * n.intensity, n.lightColor[1] * n.intensity, n.lightColor[2] * n.intensity, n.radius], i * 4);
      });
      const d = new Date();
      for (const m of meshes) {
        const pass = m.pass; const prog = pass.program;
        gl.useProgram(prog);
        if (!prog.__u3) {
          prog.__u3 = [];
          const nU = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
          for (let i = 0; i < nU; i++) { const info = gl.getActiveUniform(prog, i); prog.__u3.push({ info, name: info.name.replace(/\[0\]$/, ''), loc: gl.getUniformLocation(prog, info.name) }); }
        }
        for (const { info, name, loc } of prog.__u3) {
          let v;
          const tm = /^g_Texture(\d+)(Resolution|MipMapInfo)?$/.exec(name);
          if (tm && !tm[2]) {
            const slot = Number(tm[1]);
            let t = pass.textures[slot];
            if (typeof t === 'string') t = /^_rt_fullframebuffer/i.test(t) && this.sceneCopy ? this.sceneCopy : /^_rt_reflection/i.test(t) ? this.reflFbo : null;
            gl.activeTexture(gl.TEXTURE0 + slot);
            gl.bindTexture(gl.TEXTURE_2D, t && t.tex ? t.tex : this.white);
            gl.uniform1i(loc, slot);
            continue;
          }
          if (tm && tm[2] === 'Resolution') { const t = pass.textures[Number(tm[1])]; v = t && t.tex ? [t.tw || t.w, t.th || t.h, t.iw || t.w, t.ih || t.h] : [1, 1, 1, 1]; }
          else if (tm) v = [0];
          else if (name === 'g_ModelMatrix') v = info.type === gl.FLOAT_MAT3 ? M.mat3(model) : model;
          else if (name === 'g_ModelMatrixInverse') v = info.type === gl.FLOAT_MAT3 ? M.mat3(inv) : inv;
          else if (name === 'g_ViewProjectionMatrix') v = this.viewProj3;
          else if (name === 'g_ModelViewProjectionMatrix') v = mvp;
          else if (name === 'g_ViewMatrix') v = this.view3;
          else if (name === 'g_ProjectionMatrix') v = this.proj3;
          else if (name === 'g_EyePosition') v = this.eye3;
          else if (name === 'g_ViewRight') v = this.viewRight3;
          else if (name === 'g_ViewUp') v = this.viewUp3;
          else if (name === 'g_LightsPosition') v = lp;
          else if (name === 'g_LightsColorRadius') v = lc;
          else if (name === 'g_LightAmbientColor') v = this.ambient3;
          else if (name === 'g_LightSkylightColor') v = this.skylight3;
          else if (name === 'g_Time') v = [time];
          else if (name === 'g_Daytime') v = [(d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400];
          else if (name === 'g_TexelSize') v = [1 / this.canvas.width, 1 / this.canvas.height];
          else if (name === 'g_TexelSizeHalf') v = [0.5 / this.canvas.width, 0.5 / this.canvas.height];
          else if (name === 'g_Screen') v = [this.canvas.width, this.canvas.height, this.canvas.width / this.canvas.height];
          else if (/^g_AudioSpectrum(16|32|64)(Left|Right)$/.test(name)) { const mm = /(\d+)(Left|Right)/.exec(name); v = this.audio[mm[1]][mm[2] === 'Left' ? 0 : 1]; }
          else if (pass.values[name]) v = pass.values[name];
          else if (name.endsWith('_vs') && pass.values[name.slice(0, -3)]) v = pass.values[name.slice(0, -3)];
          else if (name === 'g_Color4') v = [l.color[0], l.color[1], l.color[2], l.alpha];
          else if (name === 'g_Color') v = l.color;
          else if (name === 'g_Alpha') v = [l.alpha];
          else if (name === 'g_Brightness') v = [l.brightness];
          else if (/Matrix/.test(name)) v = info.type === gl.FLOAT_MAT3 ? [1, 0, 0, 0, 1, 0, 0, 0, 1] : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
          else continue;
          this.setUniform3(loc, info, v);
        }
        if (m.depthTest) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        // Translucent surfaces are depth-tested but never occlude what is drawn after them.
        gl.depthMask(m.depthWrite && (m.blending === 'normal' || m.blending === 'opaque'));
        // Face culling stays off until the winding convention is confirmed (depth testing hides back faces).
        if (m.cull === 'nocull' || !this.frontFace3) gl.disable(gl.CULL_FACE); else { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(this.frontFace3); }
        if (m.blending === 'translucent') { gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); }
        else if (m.blending === 'additive') { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE); }
        else gl.disable(gl.BLEND);
        gl.bindVertexArray(m.vao);
        gl.drawElements(gl.TRIANGLES, m.count, m.type, 0);
      }
      gl.bindVertexArray(this.vao);
      gl.disable(gl.DEPTH_TEST); gl.depthMask(true); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
      gl.activeTexture(gl.TEXTURE0);
    }

    /** setUniform plus vector/matrix arrays (light lists, spectra). */
    setUniform3(loc, info, v) {
      const gl = this.gl;
      if (info.size > 1) {
        const a = v instanceof Float32Array ? v : new Float32Array(v);
        switch (info.type) {
          case gl.FLOAT: gl.uniform1fv(loc, a); return;
          case gl.FLOAT_VEC2: gl.uniform2fv(loc, a); return;
          case gl.FLOAT_VEC3: gl.uniform3fv(loc, a); return;
          case gl.FLOAT_VEC4: gl.uniform4fv(loc, a); return;
          default: break;
        }
      }
      this.setUniform(loc, info, Array.from(v));
    }

    fbo(w, h, depth = false) {
      const gl = this.gl;
      w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
      const tex = this.newTex(true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      let rb = null;
      if (depth) {
        rb = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { fb, tex, rb, w, h, tw: w, th: h, iw: w, ih: h, uvW: 1, uvH: 1 };
    }

    freeFbo(f) {
      if (!f) return;
      this.gl.deleteFramebuffer(f.fb);
      this.gl.deleteTexture(f.tex);
      if (f.rb) this.gl.deleteRenderbuffer(f.rb);
    }

    // ---------------------------------------------------------------- effect programs
    async effectProgram(shaderName, defines, annotationsOut) {
      const key = shaderName + JSON.stringify(defines);
      if (this.programs.has(key)) return this.programs.get(key);
      const p = (async () => {
        const vsRaw = await this.shaderSource(`shaders/${shaderName}.vert`);
        const fsRaw = await this.shaderSource(`shaders/${shaderName}.frag`);
        if (vsRaw == null || fsRaw == null) throw new Error(`shader ${shaderName} não encontrado`);
        const fxKey = await this.builtinFx(shaderName, vsRaw, fsRaw);
        // Translation + compiler-guided repair (shader-compat.js).
        try {
          const r = window.WeShaderCompat.buildProgram(this.gl, vsRaw, fsRaw, defines);
          if (r.repairs) this.stats.repaired = (this.stats.repaired || 0) + 1;
          // Shaders that write a_Position straight to gl_Position expect normalized coordinates.
          r.program.__ndc = /gl_Position\s*=\s*vec4\s*\(\s*a_Position/.test(vsRaw);
          r.program.__resamples = resamplesImage(vsRaw, fsRaw);
          r.program.__moves = movesGeometry(vsRaw);
          r.program.__discards = /\bdiscard\b/.test(fsRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''));
          r.program.__fx = fxKey;
          return r.program;
        } catch (err) {
          // Too many varyings for this GPU (WebGL limit): fall back to the effect's own lower
          // quality options (e.g. fewer frequency bands) instead of dropping the effect.
          if (!/pack varying/i.test(err.message)) throw err;
          const ann = window.WeShaderCompat.parseAnnotations(vsRaw + '\n' + fsRaw);
          for (const [combo, opts] of Object.entries(ann.comboOptions)) {
            const curVal = Number(defines[combo]);
            for (const v of opts.filter((x) => x < curVal).sort((a, b) => b - a)) {
              try {
                const r = window.WeShaderCompat.buildProgram(this.gl, vsRaw, fsRaw, { ...defines, [combo]: v });
                this.stats.degraded = (this.stats.degraded || 0) + 1;
                warn(`efeito ${shaderName}: ${combo} reduzido de ${curVal} para ${v} (limite da GPU)`);
                r.program.__ndc = /gl_Position\s*=\s*vec4\s*\(\s*a_Position/.test(vsRaw);
                r.program.__resamples = resamplesImage(vsRaw, fsRaw);
                r.program.__moves = movesGeometry(vsRaw);
                r.program.__discards = /\bdiscard\b/.test(fsRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''));
                r.program.__fx = fxKey;
                return r.program;
              } catch { /* try a smaller value */ }
            }
          }
          throw err;
        }
      })();
      this.programs.set(key, p);
      return p;
    }

    async shaderSource(rel, depth = 0, seen = new Set()) {
      let src = await this.fetchText(rel);
      if (src == null) return null;
      // Normalise line endings first: with CRLF, `^\s*` would swallow the previous newline and glue
      // the next line onto a comment.
      src = src.replace(/\r\n?/g, '\n');
      if (!src.endsWith('\n')) src += '\n';
      if (depth > 8) return src;
      const includes = [...src.matchAll(/^[ \t]*#[ \t]*include[ \t]+"([^"]+)"/gm)];
      for (const m of includes) {
        // Each header is included once per shader (WE headers have no include guards).
        const key = m[1].toLowerCase();
        let inc = '';
        if (!seen.has(key)) { seen.add(key); inc = (await this.shaderSource(`shaders/${m[1]}`, depth + 1, seen)) || ''; }
        src = src.replace(m[0], inc);
      }
      return src;
    }

    async annotationsFor(shaderName) {
      const key = 'ann:' + shaderName;
      if (!this.programs.has(key)) {
        this.programs.set(key, (async () => {
          const vs = (await this.shaderSource(`shaders/${shaderName}.vert`)) || '';
          const fs = (await this.shaderSource(`shaders/${shaderName}.frag`)) || '';
          const a = parseAnnotations(vs + '\n' + fs);
          return a;
        })());
      }
      return this.programs.get(key);
    }

    // ---------------------------------------------------------------- scene loading
    async load() {
      const t0 = performance.now();
      this.initGl();
      const sceneFile = this.opts.sceneFile || 'scene.json';
      const scene = await this.fetchJson(sceneFile);
      if (!scene) throw new Error(`${sceneFile} não encontrado`);
      this.prefetch(scene);
      this.scripts = new window.WeSceneExtras.ScriptHost(this);
      this.particleSystems = [];
      // 3D scenes (models, lights, perspective camera) can't be drawn faithfully by this 2D renderer;
      // failing here makes the player show the wallpaper's own preview instead of a broken frame.
      // Screen-space models (a quad whose vertex shader ignores the model/camera matrices, like the
      // "bgfade" backgrounds of older default scenes) are plain 2D backgrounds; any other model makes
      // this a 3D scene (perspective camera, lights, depth buffer).
      const screenModels = new Map();
      let has3D = !!(scene.general && scene.general.orthogonalprojection === null);
      for (const o of (scene.objects || []).filter((x) => x.model)) {
        const mp = await this.screenModelPass(String(o.model)).catch(() => null);
        if (mp) screenModels.set(o, mp); else has3D = true;
      }
      if (has3D) await this.setup3D(scene);
      const g = scene.general || {};
      const V = this.V;
      const ortho = g.orthogonalprojection;
      if (ortho && typeof ortho === 'object' && !ortho.auto) {
        this.sceneW = Number(ortho.width) || 1920;
        this.sceneH = Number(ortho.height) || 1080;
      } else {
        this.sceneW = 1920; this.sceneH = 1080;
        if (!ortho) warn('cena com câmera em perspectiva: renderizando como 2D');
      }
      this.clear = V.vec(g.clearcolor, 3, [0, 0, 0]);
      // Scene bloom (WE's LDR pipeline: threshold at 1/4, separable blur at 1/8, added on top).
      // HDR scenes bloom what goes above 1.0; this renderer is 8-bit, so their HDR settings are
      // mapped to a lower LDR threshold (approximation).
      const hdr = V.bool(g.hdr, false);
      this.bloom = V.bool(g.bloom, false) ? {
        strength: hdr ? V.num(g.bloomhdrstrength, 2) * 0.6 : V.num(g.bloomstrength, 2),
        threshold: hdr ? Math.min(0.95, Math.max(0.3, V.num(g.bloomhdrthreshold, 1) * 0.75)) : Math.min(0.999, V.num(g.bloomthreshold, 0.65)),
        tint: V.vec(g.bloomtint, 3, [1, 1, 1]),
      } : null;
      // Perspective distance for depth-placed particles (WE: fov over the scene height).
      this.camDist = (this.sceneH / 2) / Math.tan(((V.num(g.fov, 50) || 50) * Math.PI) / 360);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = Math.max(1, this.canvas.clientWidth * dpr);
      const ch = Math.max(1, this.canvas.clientHeight * dpr);
      this.texScale = Math.min(1, Math.max(cw / this.sceneW, ch / this.sceneH));
      // Mouse parallax (camera follows the cursor, layers shift by their parallax depth).
      this.parallax = g.cameraparallax ? {
        amount: V.num(g.cameraparallaxamount, 0.5),
        delay: V.num(g.cameraparallaxdelay, 0.1),
        mouse: V.num(g.cameraparallaxmouseinfluence, 0.5),
        cur: [0, 0],
      } : null;
      if (this.parallax) this.wantsPointer = true;
      for (const obj of scene.objects || []) {
        if (this.destroyed) throw new Error('cancelado');
        try {
          if (obj.image) await this.addImage(obj);
          else if (obj.sound) this.addSound(obj);
          else if (obj.particle) await this.addParticles(obj);
          else if (obj.text) await this.addText(obj);
          else if (obj.model && screenModels.has(obj)) await this.addScreenModel(obj, screenModels.get(obj));
          else if (obj.model && this.is3D) await this.addModel(obj);
          else if (obj.model) this.stats.skipped.push('modelos 3D');
          else if (obj.light && this.is3D) this.addLight(obj);
          else if (obj.origin !== undefined || obj.scale !== undefined) {
            // Group nodes can carry scripts too (e.g. a dock's "enabled" flag, scripted origins).
            const node = this.baseLayer(obj, 'group');
            this.registerNode(node, obj);
            this.attachScripts(node, obj);
          }
        } catch (err) {
          warn('objeto ignorado', obj.name, err.message);
          this.stats.skipped.push(`${obj.particle ? 'partícula' : obj.text ? 'texto' : 'objeto'}: ${err.message}`.slice(0, 120));
        }
      }
      // Layers referenced by other layers' effects keep their composited output.
      const refs = new Set();
      for (const l of this.layers) for (const e of l.effects) for (const p of e.passes) for (const tx of p.textures || []) { const m = typeof tx === 'string' && /^_rt_imageLayerComposite_(\d+)_/i.exec(tx); if (m) refs.add(m[1]); }
      for (const l of this.layers) if (refs.has(String(l.objId))) l.keepComposite = true;
      this.stats.layers = this.layers.length;
      this.stats.skipped = [...new Set(this.stats.skipped)];
      this.stats.loadMs = Math.round(performance.now() - t0);
      if (!this.layers.length) throw new Error('nenhuma camada renderizável');
      this.resize();
      // Scene time starts at the first frame, as in WE: intros play from the
      // beginning however long loading took.
      this.start = performance.now();
      this.loaded = true;
      window.__luminaScene = this; // inspection hook for the dev harness
      log('carregada', JSON.stringify(this.stats));
      return this.stats;
    }

    addSound(obj) {
      if (this.opts.compileOnly) return;
      const V = this.V;
      if (V.bool(obj.visible, true) === false) return;
      const files = Array.isArray(obj.sound) ? obj.sound : [obj.sound];
      if (!files.length) return;
      const a = new Audio();
      const vol = Math.max(0, Math.min(1, V.num(obj.volume, 1)));
      const random = String(obj.playbackmode || 'loop').toLowerCase() === 'random';
      let idx = random ? Math.floor(Math.random() * files.length) : 0;
      a.src = this.url(files[idx]);
      a.loop = files.length === 1 || !random;
      a.addEventListener('ended', () => {
        idx = random ? Math.floor(Math.random() * files.length) : (idx + 1) % files.length;
        a.src = this.url(files[idx]);
        if (!this.paused) a.play().catch(() => {});
      });
      this.sounds.push({ el: a, vol });
    }

    async addImage(obj) {
      const V = this.V;
      const modelPath = String(obj.image);
      const model = await this.fetchJson(modelPath);
      if (!model) throw new Error('modelo não encontrado');
      const util = /models\/util\/(\w+)/.exec(modelPath);
      const kind = util ? util[1] : 'image';
      if (util && !['solidlayer', 'fullscreenlayer', 'composelayer', 'projectlayer'].includes(kind)) throw new Error(`camada ${kind} não suportada`);

      const material = model.material ? await this.fetchJson(model.material) : null;
      const pass = material && material.passes && material.passes[0] ? material.passes[0] : {};
      let tex = null;
      let puppet = null;
      if (kind === 'image') {
        // Instanced models (e.g. launcher icons) carry their own texture in obj.instance.
        const instTex = obj.instance && Array.isArray(obj.instance.textures) ? obj.instance.textures[0] : null;
        const texName = instTex || (pass.textures || [])[0];
        if ((!texName || /^_rt_/i.test(texName)) && model.fullscreen) tex = this.whiteTex; // screen shader reads the frame
        else {
          if (!texName || /^_rt_/i.test(texName)) throw new Error('camada sem textura própria');
          tex = await this.texture(texName);
          if (!tex) throw new Error('textura indisponível');
        }
        // Puppet warp: the texture is an atlas of parts that the MDL mesh puts back together.
        if (tex !== this.whiteTex && model.puppet && !this.opts.compileOnly) {
          try { puppet = await this.createPuppet(String(model.puppet), tex, obj.animationlayers); if (puppet) tex = puppet.tex; } catch (err) { warn('puppet', String(err.message).slice(0, 160)); }
        }
      } else {
        // Solid layers draw a white quad; compose/fullscreen/project layers read the scene, but still need
        // a texture so drawLayer runs their effects (they used to be skipped entirely).
        tex = this.whiteTex;
      }

      const sizeDef = model.width && model.height ? [Number(model.width), Number(model.height)] : tex && (kind === 'image' || kind === 'solidlayer') ? [tex.iw || tex.w, tex.ih || tex.h] : [this.sceneW, this.sceneH];
      let size = V.vec(obj.size, 2, sizeDef);
      if (!size[0] || !size[1]) size = sizeDef;
      if (kind === 'fullscreenlayer' || kind === 'projectlayer' || model.fullscreen) size = [this.sceneW, this.sceneH];

      const layer = {
        name: obj.name,
        kind,
        tex,
        visible: obj.visible,
        origin: V.vec(obj.origin, 3, obj.parent != null ? [0, 0, 0] : [this.sceneW / 2, this.sceneH / 2, 0]),
        scale: V.vec(obj.scale, 3, [1, 1, 1]),
        angles: V.vec(obj.angles, 3, [0, 0, 0]),
        size,
        alignment: String(V.resolve(obj.alignment) || 'center').toLowerCase(),
        color: V.vec(obj.color, 3, [1, 1, 1]),
        alpha: V.num(obj.alpha, 1),
        brightness: V.num(obj.brightness, 1),
        blending: String(pass.blending || 'translucent').toLowerCase(),
        effects: [],
      };
      if (kind === 'fullscreenlayer' || kind === 'projectlayer' || model.fullscreen) layer.origin = [this.sceneW / 2, this.sceneH / 2, 0];
      if (kind !== 'image' && kind !== 'solidlayer') this.needsSceneCopy = true;

      for (const eff of obj.effects || []) {
        try {
          const e = await this.loadEffect(eff, layer);
          if (e) layer.effects.push(e);
        } catch (err) {
          this.stats.effectsSkipped++;
          this.stats.failures.push({ effect: eff.file, error: String(err.message).slice(0, 600) });
          warn('efeito ignorado', eff.file, String(err.message).slice(0, 300));
        }
      }
      if (kind !== 'image' && kind !== 'solidlayer' && !layer.effects.length) return; // compose layer without effects does nothing
      layer.modelPath = modelPath;
      if (puppet && puppet.animated) { layer.puppet = puppet; this.animated = true; }
      this.registerNode(layer, obj);
      // Layers whose material has its own shader (flag, retro, gradients...) render it as a base pass.
      const shader = String(pass.shader || '');
      if (kind === 'image' && shader && !/^generic(image|particle)/i.test(shader) && shader !== 'flat') {
        try {
          layer.basePass = await this.buildPass(pass, {}, { base: true });
          if (tex && !layer.puppet) layer.basePass.uvScale = [tex.uvW || 1, tex.uvH || 1];
        } catch (err) { warn('material', shader, String(err.message).slice(0, 200)); }
      }
      // genericimage's own material knobs (older scenes): user alpha and brightness.
      if (kind === 'image' && /^genericimage/i.test(shader)) {
        const cv = pass.constantshadervalues || {};
        if (cv.Alpha !== undefined) layer.alpha *= V.num(cv.Alpha, 1);
        if (cv.Bright !== undefined) layer.brightness *= V.num(cv.Bright, 1);
      }
      layer.originalOrigin = layer.origin.slice();
      layer.parallaxDepth = V.vec(obj.parallaxDepth, 2, [0, 0]);
      // Photoshop-style layer blend mode (WE's ApplyBlending from common_blending.h).
      const blendMode = Number(V.resolve(obj.colorBlendMode)) || Number((pass.combos || {}).BLENDMODE) || 0;
      if (blendMode > 0) {
        try {
          layer.blendProgram = await this.blendProgram(blendMode);
          this.needsSceneCopy = true;
        } catch (err) { warn('modo de mistura', blendMode, err.message); }
      }
      this.layers.push(layer);
      this.attachScripts(layer, obj);
    }

    /** Binds SceneScript property scripts (origin, scale, angles, alpha, visible, color, text...). */
    attachScripts(layer, obj) {
      if (this.opts.compileOnly) return;
      for (const [prop, spec] of Object.entries(obj)) {
        if (spec && typeof spec === 'object' && typeof spec.script === 'string') this.scripts.add(layer, prop, spec);
      }
    }

    async blendProgram(mode) {
      const key = 'blend:' + mode;
      if (!this.programs.has(key)) {
        this.programs.set(key, (async () => {
          const vs = `attribute vec3 a_Position;\nattribute vec2 a_TexCoord;\nvarying vec2 v_TexCoord;\nvarying vec2 v_Screen;\nvoid main() {\n  v_TexCoord = a_TexCoord;\n  v_Screen = vec2(a_Position.x * 0.5 + 0.5, 0.5 - a_Position.y * 0.5);\n  gl_Position = vec4(a_Position, 1.0);\n}\n`;
          const fs = await this.resolveIncludes(`#include "common.h"\n#include "common_blending.h"\nuniform sampler2D g_Texture0;\nuniform sampler2D g_Texture1;\nuniform vec4 g_Color4;\nvarying vec2 v_TexCoord;\nvarying vec2 v_Screen;\nvoid main() {\n  vec4 c = texSample2D(g_Texture0, v_TexCoord);\n  float a = c.a * g_Color4.a;\n  vec3 bg = texSample2D(g_Texture1, v_Screen).rgb;\n  gl_FragColor = vec4(ApplyBlending(BLENDMODE, bg, c.rgb * g_Color4.rgb, a), 1.0);\n}\n`);
          const r = window.WeShaderCompat.buildProgram(this.gl, vs, fs, { BLENDMODE: mode });
          const gl = this.gl;
          return { program: r.program, t0: gl.getUniformLocation(r.program, 'g_Texture0'), t1: gl.getUniformLocation(r.program, 'g_Texture1'), color: gl.getUniformLocation(r.program, 'g_Color4') };
        })());
      }
      return this.programs.get(key);
    }

    async resolveIncludes(text, seen = new Set()) {
      for (const m of [...text.matchAll(/^[ \t]*#[ \t]*include[ \t]+"([^"]+)"/gm)]) {
        const k = m[1].toLowerCase();
        let inc = '';
        if (!seen.has(k)) { seen.add(k); inc = (await this.shaderSource(`shaders/${m[1]}`, 1, seen)) || ''; }
        text = text.replace(m[0], inc);
      }
      return text;
    }

    /** Scene graph node: id, parent, propagation and keyframe-animated properties. */
    registerNode(node, obj) {
      if (!this.nodes) this.nodes = new Map();
      node.objId = obj.id;
      node.parentId = obj.parent != null ? obj.parent : null;
      node.noPropagation = !!obj.disablepropagation;
      node.animProps = {};
      for (const k of ['origin', 'scale', 'angles', 'alpha', 'color', 'brightness', 'visible']) {
        const v = obj[k];
        if (v && typeof v === 'object' && v.animation && v.animation.c0) { node.animProps[k] = v.animation; this.animated = true; }
      }
      // Base values: "relative" animations add their keyframes on top of these.
      node.animBase = {};
      for (const k of Object.keys(node.animProps)) node.animBase[k] = Array.isArray(node[k]) ? node[k].slice() : node[k];
      if (obj.id != null) this.nodes.set(String(obj.id), node);
    }

    /** Evaluates a WE keyframe animation (channels c0..c3, frames at options.fps). */
    evalAnim(anim, time) {
      const o = anim.options || {};
      const fps = Number(o.fps) || 30;
      const len = Number(o.length) || 1;
      let fr = time * fps;
      const mode = String(o.mode || 'loop');
      if (mode === 'single') fr = Math.min(fr, len);
      else if (mode === 'mirror') { const m = fr % (2 * len); fr = m > len ? 2 * len - m : m; }
      else fr %= len;
      const out = [];
      for (let c = 0; c < 4; c++) {
        const keys = anim['c' + c];
        if (!Array.isArray(keys) || !keys.length) break;
        let a = keys[0];
        let b = keys[keys.length - 1];
        if (fr <= a.frame) { out.push(Number(a.value)); continue; }
        if (fr >= b.frame) { out.push(Number(b.value)); continue; }
        for (let i = 0; i < keys.length - 1; i++) if (fr >= keys[i].frame && fr <= keys[i + 1].frame) { a = keys[i]; b = keys[i + 1]; break; }
        const tt = (fr - a.frame) / ((b.frame - a.frame) || 1);
        const e = tt * tt * (3 - 2 * tt); // eased like WE's default bezier handles
        out.push(Number(a.value) + (Number(b.value) - Number(a.value)) * e);
      }
      return out;
    }

    applyAnimations(time) {
      for (const n of this.nodes ? this.nodes.values() : []) {
        for (const [k, anim] of Object.entries(n.animProps || {})) {
          const v = this.evalAnim(anim, time);
          if (!v.length) continue;
          const base = n.animBase ? n.animBase[k] : undefined;
          const rel = !!anim.relative;
          if (k === 'alpha' || k === 'brightness') n[k] = rel ? (Number(base) || 0) + v[0] : v[0];
          else if (k === 'visible') n.visible = v[0] >= 0.5;
          else {
            const cur = (Array.isArray(base) ? base : n[k]).slice();
            for (let i = 0; i < v.length && i < cur.length; i++) cur[i] = rel ? cur[i] + v[i] : v[i];
            n[k] = cur;
          }
        }
      }
    }

    /** World transform through the parent chain (cached per frame). */
    world(n) {
      if (n.__wf === this.frameNo && n.__w) return n.__w;
      const own = { o: [n.origin[0], n.origin[1]], s: [n.scale[0], n.scale[1]], a: n.angles[2] || 0 };
      const p = n.parentId != null && this.nodes ? this.nodes.get(String(n.parentId)) : null;
      let w = own;
      if (p && p !== n && !n.__walking) {
        n.__walking = true;
        const pw = this.world(p);
        n.__walking = false;
        const lx = own.o[0] * pw.s[0]; const ly = own.o[1] * pw.s[1];
        const c = Math.cos(-pw.a); const sn = Math.sin(-pw.a);
        w = { o: [pw.o[0] + lx * c - ly * sn, pw.o[1] + lx * sn + ly * c], s: [pw.s[0] * own.s[0], pw.s[1] * own.s[1]], a: pw.a + own.a };
      }
      n.__wf = this.frameNo;
      n.__w = w;
      return w;
    }

    /** Visible when it and (unless propagation is disabled) its ancestors are visible. */
    shown(n, depth = 0) {
      if (this.V.bool(n.visible, true) === false) return false;
      if (depth > 32 || n.noPropagation) return true;
      const p = n.parentId != null && this.nodes ? this.nodes.get(String(n.parentId)) : null;
      return p && p !== n ? this.shown(p, depth + 1) : true;
    }

    baseLayer(obj, kind) {
      const V = this.V;
      return {
        name: obj.name,
        kind,
        visible: obj.visible,
        origin: V.vec(obj.origin, 3, obj.parent != null ? [0, 0, 0] : [this.sceneW / 2, this.sceneH / 2, 0]),
        scale: V.vec(obj.scale, 3, [1, 1, 1]),
        angles: V.vec(obj.angles, 3, [0, 0, 0]),
        alignment: String(V.resolve(obj.alignment) || 'center').toLowerCase(),
        color: V.vec(obj.color, 3, [1, 1, 1]),
        alpha: V.num(obj.alpha, 1),
        brightness: V.num(obj.brightness, 1),
        parallaxDepth: V.vec(obj.parallaxDepth, 2, [0, 0]),
        effects: [],
      };
    }

    async addText(obj) {
      const V = this.V;
      const layer = this.baseLayer(obj, 'text');
      const t = obj.text;
      layer.textValue = t && typeof t === 'object' ? (V.resolve(t) ?? '') : (t ?? '');
      layer.pointsize = V.num(obj.pointsize, 32);
      layer.padding = V.num(obj.padding, 0);
      layer.halign = String(V.resolve(obj.horizontalalign) || 'center').toLowerCase();
      layer.valign = String(V.resolve(obj.verticalalign) || 'center').toLowerCase();
      layer.box = obj.size != null ? V.vec(obj.size, 2, [0, 0]) : null;
      // "anchor" pins a corner/edge of the text block to the origin (e.g. topright for HUD scores).
      const anchor = String(V.resolve(obj.anchor) || 'none').toLowerCase();
      if (obj.alignment == null && anchor !== 'none' && anchor !== 'center') layer.alignment = anchor;
      layer.blending = 'translucent';
      layer.family = this.opts.compileOnly ? 'sans-serif' : await window.WeSceneExtras.loadFont(this, V.resolve(obj.font));
      this.registerNode(layer, obj);
      layer.size = [1, 1];
      layer.originalOrigin = layer.origin.slice();
      for (const eff of obj.effects || []) {
        try { const e = await this.loadEffect(eff, layer); if (e) layer.effects.push(e); } catch (err) {
          this.stats.effectsSkipped++;
          this.stats.failures.push({ effect: eff.file, error: String(err.message).slice(0, 600) });
        }
      }
      this.layers.push(layer);
      this.attachScripts(layer, obj);
      this.animated = true;
    }

    async addParticles(obj) {
      const V = this.V;
      const def = await this.fetchJson(String(obj.particle));
      if (!def) throw new Error('definição de partículas não encontrada');
      const material = def.material ? await this.fetchJson(def.material) : null;
      const pass = (material && material.passes && material.passes[0]) || {};
      const texName = (pass.textures || [])[0];
      const tex = texName ? await this.texture(texName) : this.whiteTex;
      const layer = this.baseLayer(obj, 'particle');
      layer.tex = tex || this.whiteTex;
      layer.blending = String(pass.blending || 'translucent').toLowerCase();
      layer.size = [1, 1];
      layer.overbright = V.num((pass.constantshadervalues || {}).ui_editor_properties_overbright, 1);
      if (Number((pass.combos || {}).REFRACT) && (pass.textures || [])[1]) {
        layer.refract = await this.texture(pass.textures[1]);
        // WE: screen offset = normal x refract amount (UV units), whatever the particle size.
        layer.refractAmount = V.num((pass.constantshadervalues || {}).ui_editor_properties_refract_amount, 0.05);
        if (layer.refract) this.needsSceneCopy = true;
      }
      // Wallpaper-specific particle shaders (colour blends, soft focus...) run through the compat layer.
      const psh = String(pass.shader || '');
      if (psh && !/^generic(rope)?particle$/i.test(psh)) {
        try {
          layer.customPass = await this.buildPass({ ...pass, combos: { THICKFORMAT: 0, ...(pass.combos || {}) } }, {}, { base: true });
        } catch (err) { warn('partícula', psh, String(err.message).slice(0, 200)); }
      }
      layer.originalOrigin = layer.origin.slice();
      if (!this.opts.compileOnly) layer.ps = new window.WeSceneExtras.ParticleSystem(this, def, obj, layer.tex, layer.blending);
      this.registerNode(layer, obj);
      this.layers.push(layer);
      this.attachScripts(layer, obj);
      this.animated = true;
    }

    /** Builds one shader pass (effect pass or a layer's own material) from material + instance data. */
    async buildPass(mp, ip, opts = {}) {
      const V = this.V;
      const ann = await this.annotationsFor(mp.shader);
      // Combos: shader defaults < material < instance; texture-driven combos (e.g. MASK).
      // Combo names are case-insensitive in WE (materials often write "paintwork" for PAINTWORK).
      const upper = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toUpperCase(), v]));
      const defines = { ...upper(ann.combos), ...upper(mp.combos), ...upper(ip.combos) };
      const texNames = [];
      for (let slot = 0; slot < 8; slot++) {
        const uname = `g_Texture${slot}`;
        const meta = ann.uniforms[uname];
        const explicit = (ip.textures && ip.textures[slot]) || (mp.textures && mp.textures[slot]) || null;
        texNames[slot] = explicit || (meta && meta.default) || null;
        if (meta && meta.combo) {
          const cn = String(meta.combo).toUpperCase();
          if (!(cn in upper(ip.combos)) && !(cn in upper(mp.combos))) defines[cn] = explicit ? 1 : 0;
        }
      }
      for (const k of Object.keys(defines)) defines[k] = Number(V.resolve(defines[k])) || 0;
      const program = await this.effectProgram(mp.shader, defines);
      this.stats.compiled.push(mp.shader + " " + JSON.stringify(defines));
      // Constant values: shader defaults < material < instance, keyed by the "material" name.
      const consts = { ...(mp.constantshadervalues || {}), ...(ip.constantshadervalues || {}) };
      // usershadervalues: shader constant <- user property (e.g. flag colours from the scheme colour).
      // Keys are user property names, values are the shader constants ("material" names) they drive.
      for (const [prop, constName] of Object.entries({ ...(mp.usershadervalues || {}), ...(ip.usershadervalues || {}) })) consts[constName] = { user: prop, value: consts[constName] };
      const values = {};
      const anims = [];
      const matNames = {}; // material constant name (lower case) -> uniform, for scripts (getMaterial)
      for (const [uname, meta] of Object.entries(ann.uniforms)) {
        if (!meta.material && meta.default === undefined) continue;
        if (meta.material) matNames[String(meta.material).toLowerCase()] = uname;
        let raw = meta.material && consts[meta.material] !== undefined ? consts[meta.material] : meta.default;
        if (meta.material && consts[meta.material] === undefined) {
          const k = Object.keys(consts).find((x) => x.toLowerCase() === String(meta.material).toLowerCase());
          if (k) raw = consts[k];
        }
        if (raw === undefined) continue;
        // Keyframe-animated material constants (intro fades, pulses): evaluated every frame in runPass.
        if (raw && typeof raw === 'object' && raw.animation && raw.animation.c0) anims.push({ uname, anim: raw.animation });
        values[uname] = V.vec(raw, 16).slice(0, 16);
      }
      const textures = [];
      for (let slot = 0; slot < 8; slot++) {
        const n = texNames[slot];
        if (slot === 0 && !opts.base && !(ip.textures && ip.textures[0])) { textures[slot] = 'previous'; continue; }
        if (!n) continue;
        textures[slot] = /^_rt_/i.test(n) ? n : await this.texture(n);
      }
      for (const bd of opts.bind || []) textures[bd.index] = bd.name;
      if (textures.some((t) => typeof t === 'string' && /^_rt_fullframebuffer/i.test(t))) this.needsSceneCopy = true;
      if ((defines.AUDIOPROCESSING | 0) > 0) this.wantsAudio = true;
      return { program, values, matNames, anims: anims.length ? anims : null, textures, target: null, blending: String(mp.blending || 'normal').toLowerCase(), defines };
    }

    async loadEffect(inst, owner) {
      const V = this.V;
      const effect = await this.fetchJson(inst.file);
      if (!effect) throw new Error('effect.json não encontrado');
      const fbos = {};
      // Fixed-size buffers (e.g. glitter's 256x256 tile, sampled with repeat) keep their own size: rendering
      // them at layer size turns a soft, stretched pattern into sharp noise contours.
      for (const f of effect.fbos || []) fbos[f.name] = { scale: Number(f.scale) || 1, width: Number(f.width) || 0, height: Number(f.height) || 0, repeat: /repeat/i.test(f.uvs || '') };
      const passes = [];
      const instPasses = inst.passes || [];
      for (let i = 0; i < (effect.passes || []).length; i++) {
        const ep = effect.passes[i];
        if (ep.command === 'copy') { passes.push({ copy: true, source: ep.source, target: ep.target }); continue; }
        if (!ep.material) continue;
        const mat = await this.fetchJson(ep.material);
        const mp = mat && mat.passes && mat.passes[0];
        if (!mp || !mp.shader) throw new Error('material sem shader');
        const ip = instPasses[i] || {};
        const pass = await this.buildPass(mp, ip, { bind: ep.bind });
        pass.target = ep.target || null;
        passes.push(pass);

      }
      if (!passes.length) return null;
      this.stats.effects++;
      const out = { name: effect.name || inst.file, visible: inst.visible, passes, fbos, objId: inst.id };
      // Effect properties can carry SceneScripts too (thisObject = the effect, e.g. getMaterial(n) tweaks).
      if (owner && !this.opts.compileOnly) {
        for (const [prop, spec] of Object.entries(inst)) {
          if (spec && typeof spec === 'object' && typeof spec.script === 'string') this.scripts.add(owner, prop, spec, out);
        }
      }
      return out;
    }

    // ---------------------------------------------------------------- frame
    resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      // Internal render scale: the user's quality preset only. Like WE, the picture is never rendered
      // below the screen's resolution: heavy scenes lower their frame rate instead (see adapt()).
      const rs = Math.max(0.35, Math.min(1, this.opts.renderScale ?? 1));
      const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr * rs));
      const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr * rs));
      if (this.canvas.width === w && this.canvas.height === h && this.sceneFbo) return;
      this.canvas.width = w;
      this.canvas.height = h;
      this.freeFbo(this.sceneFbo);
      this.freeFbo(this.sceneCopy);
      this.sceneFbo = this.fbo(w, h, !!this.is3D);
      this.sceneCopy = this.needsSceneCopy ? this.fbo(w, h) : null;
      // Screen-sized buffers report their real size to shaders (only scaled effect buffers do not).
      this.sceneFbo.fixed = true;
      if (this.sceneCopy) this.sceneCopy.fixed = true;
      // Cover-fit the scene into the screen (like WE's default).
      const s = Math.max(w / this.sceneW, h / this.sceneH);
      this.view = { s, w, h, cx: this.sceneW / 2, cy: this.sceneH / 2 };
      this.clearPool();
      this.dirty = true;
    }

    toNdc(x, y) {
      const v = this.view;
      return [((x - v.cx) * v.s) / (v.w / 2), ((y - v.cy) * v.s) / (v.h / 2)];
    }

    corners(l) {
      const W = this.world(l);
      const w = l.size[0] * W.s[0];
      const h = l.size[1] * W.s[1];
      const a = l.alignment;
      let x0 = -w / 2; let y0 = -h / 2;
      if (a.includes('left')) x0 = 0; else if (a.includes('right')) x0 = -w;
      if (a.includes('top')) y0 = -h; else if (a.includes('bottom')) y0 = 0;
      const rz = -W.a;
      const cs = Math.cos(rz); const sn = Math.sin(rz);
      const pts = [[x0, y0], [x0 + w, y0], [x0, y0 + h], [x0 + w, y0 + h]]; // bl, br, tl, tr (y up)
      const [ox, oy] = this.parallaxOffset(l);
      return pts.map(([px, py]) => [W.o[0] + ox + px * cs - py * sn, W.o[1] + oy + px * sn + py * cs]);
    }

    // Camera parallax: layers move against the cursor proportionally to their parallax depth.
    parallaxOffset(l) {
      if (!this.parallax || !l.parallaxDepth) return [0, 0];
      const k = this.parallax.amount * Math.min(this.sceneW, this.sceneH) * 0.1;
      return [-this.parallax.cur[0] * l.parallaxDepth[0] * k, this.parallax.cur[1] * l.parallaxDepth[1] * k];
    }

    quad(pos, uv) {
      const gl = this.gl;
      const d = new Float32Array(20);
      for (let i = 0; i < 4; i++) { d[i * 5] = pos[i][0]; d[i * 5 + 1] = pos[i][1]; d[i * 5 + 2] = 0; d[i * 5 + 3] = uv[i][0]; d[i * 5 + 4] = uv[i][1]; }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, d);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Full-target quad where v=0 lands on row 0 (keeps the "row 0 = top" convention in FBOs).
    fullQuad(u0 = 0, v0 = 0, u1 = 1, v1 = 1) {
      this.quad([[-1, -1], [1, -1], [-1, 1], [1, 1]], [[u0, v0], [u1, v0], [u0, v1], [u1, v1]]);
    }

    target(f) {
      const gl = this.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, f ? f.fb : null);
      gl.viewport(0, 0, f ? f.w : this.canvas.width, f ? f.h : this.canvas.height);
    }

    // Pins sampling of `tex` to one mip level (null: back to normal). Leaves texture unit 0 active.
    lodClamp(tex, level) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MIN_LOD, level == null ? -1000 : level);
      gl.texParameterf(gl.TEXTURE_2D, gl.TEXTURE_MAX_LOD, level == null ? 1000 : level);
    }

    drawBasic(texture, color, format = 0) {
      const gl = this.gl;
      gl.useProgram(this.basic);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1i(this.basicLoc.t, 0);
      gl.uniform4fv(this.basicLoc.c, color || [1, 1, 1, 1]);
      gl.uniform1i(this.basicLoc.f, format | 0);
    }

    frameRect(tex, time, anim) {
      if (!tex || !tex.frames) return [0, 0, (tex && tex.uvW) || 1, (tex && tex.uvH) || 1];
      let f = tex.frames[0];
      if (anim && anim.frame != null && !anim.playing) {
        f = tex.frames[Math.min(tex.frames.length - 1, anim.frame)] || f;
      } else {
        // Scripted play() restarts from frame 0 (anim.start); otherwise it runs on scene time.
        const rate = anim ? anim.rate : 1;
        const local = time - (anim && anim.start != null ? anim.start : 0);
        let t = tex.duration > 0 ? ((local * rate) % tex.duration + tex.duration) % tex.duration : 0;
        let idx = 0;
        for (let i = 0; i < tex.frames.length; i++) { const fr = tex.frames[i]; if (t < fr.time) { f = fr; idx = i; break; } t -= fr.time; }
        if (anim) anim.current = idx;
      }
      if (tex.images) tex.tex = tex.images[f.imageId] || tex.images[0];
      return [f.x / tex.tw, f.y / tex.th, (f.x + f.w) / tex.tw, (f.y + f.h) / tex.th];
    }

    // ---------------------------------------------------------------- particles
    initParticleGl() {
      const gl = this.gl;
      // Sprite particles, with WE's refraction path (normal-mapped distortion of what is behind).
      this.pProg = this.compile('#version 300 es\nin vec3 a_Position; in vec2 a_TexCoord; in vec4 a_Color; in vec2 a_Tan;\nout vec2 v; out vec4 col; out vec2 scr; out vec2 tn;\nvoid main(){ v = a_TexCoord; col = a_Color; tn = a_Tan; scr = vec2(a_Position.x * 0.5 + 0.5, 0.5 - a_Position.y * 0.5); gl_Position = vec4(a_Position, 1.0); }', '#version 300 es\nprecision highp float;\nin vec2 v; in vec4 col; in vec2 scr; in vec2 tn;\nuniform sampler2D t; uniform sampler2D nrm; uniform sampler2D bg; uniform int f; uniform int nf; uniform int refr; uniform float over; uniform float ramt;\nout vec4 o;\nvoid main(){\n  vec4 s = texture(t, v);\n  if (f == 8) s = vec4(s.rrr, s.g); else if (f == 9) s = vec4(1.0, 1.0, 1.0, s.r);\n  vec4 c = vec4(s.rgb * col.rgb, s.a * col.a);\n  if (refr == 1) {\n    vec4 m = texture(nrm, v); float nx; float ny; float mask;\n    if (nf == 4 || nf == 6 || nf == 7) { nx = m.a * 2.0 - 0.965; ny = m.g * 2.0 - 1.0; mask = m.r; }\n    else if (nf == 8) { nx = m.g * 2.0 - 1.0; ny = m.r * 2.0 - 1.0; mask = 1.0; }\n    else { nx = m.a * 2.0 - 1.0; ny = m.g * 2.0 - 1.0; mask = m.r; }\n    vec2 off = vec2(nx, -ny) * ramt * mask * col.a;\n    c.rgb *= texture(bg, scr + off).rgb;\n  }\n  c.rgb *= over;\n  o = c;\n}');
      gl.bindAttribLocation(this.pProg, 2, 'a_Color');
      gl.bindAttribLocation(this.pProg, 3, 'a_Tan');
      gl.linkProgram(this.pProg);
      const u = (n) => gl.getUniformLocation(this.pProg, n);
      this.pU = { t: u('t'), nrm: u('nrm'), bg: u('bg'), f: u('f'), nf: u('nf'), refr: u('refr'), over: u('over'), ramt: u('ramt') };
      this.pVao = gl.createVertexArray();
      this.pVbo = gl.createBuffer();
      gl.bindVertexArray(this.pVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.pVbo);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 44, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 44, 12);
      gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 44, 20);
      gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 44, 36);
      gl.bindVertexArray(this.vao);
    }

    drawParticles(l) {
      const ps = l.ps;
      if (!ps || !ps.particles.length) return;
      if (l.customPass) { this.drawParticlesCustom(l); return; }
      if (this.is3D && this.viewProj3) { this.drawParticles3D(l); return; }
      const gl = this.gl;
      if (!this.pProg) this.initParticleGl();
      const n = ps.particles.length;
      if (!this.pData || this.pData.length < n * 6 * 11) this.pData = new Float32Array(Math.max(n, 256) * 6 * 11 * 2);
      if (l.refract && this.sceneCopy) this.copyScene();
      const d = this.pData;
      const W = this.world(l);
      const rz = -W.a;
      const lcs = Math.cos(rz); const lsn = Math.sin(rz);
      const [ox, oy] = this.parallaxOffset(l);
      const trail = /trail|rope/.test(ps.renderer.name || '');
      const trailLen = this.V.num(ps.renderer.length, 0.05);
      const trailMax = this.V.num(ps.renderer.maxlength, 1000);
      const tex = l.tex;
      const fr0 = tex.frames && tex.frames.length ? tex.frames[0] : null;
      const texRatio = fr0 && fr0.w ? fr0.h / fr0.w : ((tex.ih || tex.h || 1) / (tex.iw || tex.w || 1)) || 1;
      let o = 0;
      const toScene = (p) => {
        const lx = p.pos[0] * W.s[0]; const ly = p.pos[1] * W.s[1];
        return [W.o[0] + ox + lx * lcs - ly * lsn, W.o[1] + oy + lx * lsn + ly * lcs];
      };
      const colOf = (p) => [p.color[0] * l.color[0], p.color[1] * l.color[1], p.color[2] * l.color[2], Math.max(0, Math.min(1, (p.alphaNow ?? p.alpha) * l.alpha))];
      const put = (x0, y0, u, v, col, half) => {
        const [x, y] = this.toNdc(x0, y0);
        d[o++] = x; d[o++] = y; d[o++] = 0; d[o++] = u; d[o++] = v;
        d[o++] = col[0]; d[o++] = col[1]; d[o++] = col[2]; d[o++] = col[3];
        d[o++] = (half * this.view.s) / this.view.w; d[o++] = (half * this.view.s) / this.view.h;
      };
      if (/rope/.test(ps.renderer.name || '') && n > 1) {
        // WE rope: one continuous strip through the particles in spawn order (u across, v along).
        const sc = Math.max(W.s[0], W.s[1]);
        const uvs = this.V.num(ps.renderer.uvscale, 1) || 1;
        for (let i = 0; i < n - 1; i++) {
          const p0 = ps.particles[i]; const p1 = ps.particles[i + 1];
          const [x0, y0] = toScene(p0); const [x1, y1] = toScene(p1);
          const dx = x1 - x0; const dy = y1 - y0; const len = Math.hypot(dx, dy);
          if (len < 1e-4) continue;
          // WE rope geometry: centre ± size. System flag 1 (wireframe) draws only edges: thin lines.
          const wire = (Number(ps.def.flags) & 1) !== 0;
          const h0 = wire ? 0.75 / this.view.s : (p0.size * sc) / 2; const h1 = wire ? 0.75 / this.view.s : (p1.size * sc) / 2;
          const nx = -dy / len; const ny = dx / len;
          const c0 = colOf(p0); const c1 = colOf(p1);
          const v0 = (i * uvs) % 1; const v1 = v0 + uvs;
          const q = [[x0 - nx * h0, y0 - ny * h0, 0, v0, c0, h0], [x0 + nx * h0, y0 + ny * h0, 1, v0, c0, h0],
            [x1 - nx * h1, y1 - ny * h1, 0, v1, c1, h1], [x1 + nx * h1, y1 + ny * h1, 1, v1, c1, h1]];
          for (const idx of [0, 1, 2, 2, 1, 3]) put(...q[idx]);
        }
      } else for (const p of ps.particles) {
        // particle space -> scene space (object scale/rotation/origin)
        const lx = p.pos[0] * W.s[0]; const ly = p.pos[1] * W.s[1];
        const cx = W.o[0] + ox + lx * lcs - ly * lsn;
        const cy = W.o[1] + oy + lx * lsn + ly * lcs;
        // 2D scenes: the orthographic camera clips particles at z >= ~2000 (measured in WE).
        if (((l.origin && l.origin[2]) || 0) + (p.pos[2] || 0) >= 2000) continue;
        // Non-uniform object scale squashes the sprites (a 0 axis hides them, as in WE).
        // WE: sprite width = size, height = size x texture (or frame) aspect ratio.
        const hx = (p.size * Math.abs(W.s[0])) / 4; const hy = (p.size * texRatio * Math.abs(W.s[1])) / 4; // WE sprites are size/2 wide
        const half = Math.max(hx, hy);
        if (!hx || !hy) continue;
        let ax; let ay; let bx; let by; // half-axes
        if (trail) {
          const sp = Math.hypot(p.vel[0], p.vel[1]) || 1;
          const len = Math.min(trailMax, sp * trailLen * 10 + half) ;
          const ux = p.vel[0] / sp; const uy = p.vel[1] / sp;
          ax = ux * len; ay = uy * len; bx = -uy * half; by = ux * half;
        } else {
          const c = Math.cos(-p.rot); const sn = Math.sin(-p.rot);
          ax = c * hx; ay = sn * hx; bx = -sn * hy; by = c * hy;
        }
        const pts = [[cx - ax - bx, cy - ay - by], [cx + ax - bx, cy + ay - by], [cx - ax + bx, cy - ay + by], [cx + ax + bx, cy + ay + by]];
        let uv = [0, 0, tex.uvW || 1, tex.uvH || 1];
        if (tex.frames && tex.frames.length > 1) {
          // "randomframe": each particle keeps one random frame of the sheet (rain drops, debris...).
          if (ps.def.animationmode === 'randomframe' && p.rf == null) p.rf = Math.floor(Math.random() * tex.frames.length);
          const fi = p.rf != null ? p.rf : Math.min(tex.frames.length - 1, Math.floor((p.age / p.life) * tex.frames.length * (this.V.num(ps.def.sequencemultiplier, 1) || 1)) % tex.frames.length);
          const fr = tex.frames[fi];
          uv = [fr.x / tex.tw, fr.y / tex.th, (fr.x + fr.w) / tex.tw, (fr.y + fr.h) / tex.th];
        }
        const uvs = [[uv[0], uv[3]], [uv[2], uv[3]], [uv[0], uv[1]], [uv[2], uv[1]]];
        const col = [p.color[0] * l.color[0], p.color[1] * l.color[1], p.color[2] * l.color[2], Math.max(0, Math.min(1, (p.alphaNow ?? p.alpha) * l.alpha))];
        for (const idx of [0, 1, 2, 2, 1, 3]) {
          const [x, y] = this.toNdc(pts[idx][0], pts[idx][1]);
          d[o++] = x; d[o++] = y; d[o++] = 0; d[o++] = uvs[idx][0]; d[o++] = uvs[idx][1];
          d[o++] = col[0]; d[o++] = col[1]; d[o++] = col[2]; d[o++] = col[3];
          d[o++] = (half * this.view.s) / this.view.w; d[o++] = (half * this.view.s) / this.view.h;
        }
      }
      gl.bindVertexArray(this.pVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.pVbo);
      gl.bufferData(gl.ARRAY_BUFFER, d.subarray(0, o), gl.DYNAMIC_DRAW);
      gl.useProgram(this.pProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex.tex);
      gl.uniform1i(this.pU.t, 0);
      gl.uniform1i(this.pU.f, tex.format | 0);
      const refr = !!(l.refract && this.sceneCopy);
      gl.uniform1i(this.pU.refr, refr ? 1 : 0);
      gl.uniform1f(this.pU.over, l.overbright || 1);
      gl.uniform1f(this.pU.ramt, l.refractAmount ?? 0.05);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, refr ? l.refract.tex : this.white); gl.uniform1i(this.pU.nrm, 1);
      gl.uniform1i(this.pU.nf, refr ? (l.refract.format | 0) : 0);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, refr ? this.sceneCopy.tex : this.white); gl.uniform1i(this.pU.bg, 2);
      gl.activeTexture(gl.TEXTURE0);
      gl.enable(gl.BLEND);
      if (l.blending === 'additive') gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, o / 11);
      gl.bindVertexArray(this.vao);
    }

    /** Sprite particles in a 3D scene: world-space billboards projected by the scene camera. */
    drawParticles3D(l) {
      const ps = l.ps;
      const gl = this.gl;
      if (!this.pProg) this.initParticleGl();
      const M = window.WeSceneExtras.Mat4;
      const n = ps.particles.length;
      if (!this.pData || this.pData.length < n * 6 * 11) this.pData = new Float32Array(Math.max(n, 256) * 6 * 11 * 2);
      const d = this.pData;
      const model = this.modelMatrix(l);
      const vp = this.viewProj3; const P = this.proj3;
      const sc = Math.hypot(model[0], model[1], model[2]);
      const tex = l.tex;
      const fr0 = tex.frames && tex.frames.length ? tex.frames[0] : null;
      const ratio = fr0 && fr0.w ? fr0.h / fr0.w : ((tex.ih || tex.h || 1) / (tex.iw || tex.w || 1)) || 1;
      let o = 0;
      for (const p of ps.particles) {
        const w = M.transform(model, [p.pos[0], p.pos[1], p.pos[2] || 0, 1]);
        const c = M.transform(vp, w);
        if (c[3] <= 0.0001) continue;
        const nx = c[0] / c[3]; const ny = c[1] / c[3]; const nz = c[2] / c[3];
        if (nz < -1 || nz > 1) continue;
        const hx = ((p.size * sc) / 4) * P[0] / c[3]; const hy = ((p.size * sc * ratio) / 4) * P[5] / c[3];
        const cs = Math.cos(-p.rot); const sn = Math.sin(-p.rot);
        const ax = cs * hx; const ay = sn * hy; const bx = -sn * hx; const by = cs * hy;
        const pts = [[nx - ax - bx, ny - ay - by], [nx + ax - bx, ny + ay - by], [nx - ax + bx, ny - ay + by], [nx + ax + bx, ny + ay + by]];
        let uv = [0, 0, tex.uvW || 1, tex.uvH || 1];
        if (tex.frames && tex.frames.length > 1) {
          // "randomframe": each particle keeps one random frame of the sheet (rain drops, debris...).
          if (ps.def.animationmode === 'randomframe' && p.rf == null) p.rf = Math.floor(Math.random() * tex.frames.length);
          const fi = p.rf != null ? p.rf : Math.min(tex.frames.length - 1, Math.floor((p.age / p.life) * tex.frames.length * (this.V.num(ps.def.sequencemultiplier, 1) || 1)) % tex.frames.length);
          const fr = tex.frames[fi];
          uv = [fr.x / tex.tw, fr.y / tex.th, (fr.x + fr.w) / tex.tw, (fr.y + fr.h) / tex.th];
        }
        const uvs = [[uv[0], uv[3]], [uv[2], uv[3]], [uv[0], uv[1]], [uv[2], uv[1]]];
        const col = [p.color[0] * l.color[0], p.color[1] * l.color[1], p.color[2] * l.color[2], Math.max(0, Math.min(1, (p.alphaNow ?? p.alpha) * l.alpha))];
        for (const idx of [0, 1, 2, 2, 1, 3]) {
          d[o++] = pts[idx][0]; d[o++] = pts[idx][1]; d[o++] = nz; d[o++] = uvs[idx][0]; d[o++] = uvs[idx][1];
          d[o++] = col[0]; d[o++] = col[1]; d[o++] = col[2]; d[o++] = col[3];
          d[o++] = hx; d[o++] = hy;
        }
      }
      if (!o) return;
      gl.bindVertexArray(this.pVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.pVbo);
      gl.bufferData(gl.ARRAY_BUFFER, d.subarray(0, o), gl.DYNAMIC_DRAW);
      gl.useProgram(this.pProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex.tex);
      gl.uniform1i(this.pU.t, 0);
      gl.uniform1i(this.pU.f, tex.format | 0);
      gl.uniform1i(this.pU.refr, 0);
      gl.uniform1f(this.pU.over, l.overbright || 1);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.white); gl.uniform1i(this.pU.nrm, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.white); gl.uniform1i(this.pU.bg, 2);
      gl.activeTexture(gl.TEXTURE0);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(false);
      gl.enable(gl.BLEND);
      if (l.blending === 'additive') gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, o / 11);
      gl.disable(gl.DEPTH_TEST); gl.depthMask(true);
      gl.bindVertexArray(this.vao);
    }

    /** Particles drawn with the wallpaper's own particle shader (WE vertex layout, CPU-expanded quads). */
    drawParticlesCustom(l) {
      const ps = l.ps;
      const gl = this.gl;
      const pass = l.customPass;
      const prog = pass.program;
      const n = ps.particles.length;
      const F = 17;
      if (!prog.__pAttr) {
        const a = (nm) => gl.getAttribLocation(prog, nm);
        prog.__pAttr = [['a_Position', 3, 0], ['a_TexCoordVec4', 4, 3], ['a_TexCoordC2', 2, 7], ['a_Color', 4, 9], ['a_TexCoordVec4C1', 4, 13]]
          .map(([nm, size, off]) => ({ loc: a(nm), size, off })).filter((x) => x.loc >= 0);
        prog.__pu = [];
        const nU = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < nU; i++) {
          const info = gl.getActiveUniform(prog, i);
          prog.__pu.push({ info, name: info.name.replace(/\[0\]$/, ''), loc: gl.getUniformLocation(prog, info.name) });
        }
      }
      if (!this.cpData || this.cpData.length < n * 6 * F) this.cpData = new Float32Array(Math.max(n, 256) * 6 * F * 2);
      if (!this.cpVbo) { this.cpVbo = gl.createBuffer(); this.cpVao = gl.createVertexArray(); }
      const d = this.cpData;
      const W = this.world(l);
      const rz = -W.a;
      const lcs = Math.cos(rz); const lsn = Math.sin(rz);
      const [ox, oy] = this.parallaxOffset(l);
      const sc = Math.max(W.s[0], W.s[1]);
      const oz = Number(l.origin && l.origin[2]) || 0;
      const UV = [[0, 0], [1, 0], [0, 1], [1, 1]];
      // System flag 4 = "perspective rendering"; without it z only matters to the shader (e.g. focus blur).
      const persp = (Number(ps.def.flags) & 4) !== 0;
      const v = this.view;
      let o = 0;
      for (const p of ps.particles) {
        const lx = p.pos[0] * W.s[0]; const ly = p.pos[1] * W.s[1];
        const cx = W.o[0] + ox + lx * lcs - ly * lsn;
        const cy = W.o[1] + oy + lx * lsn + ly * lcs;
        const cz = oz + (p.pos[2] || 0);
        if (cz >= 2000) continue; // orthographic near plane of 2D scenes (measured in WE)
        // Depth: points behind the camera vanish, far ones shrink toward the centre.
        const depth = this.camDist - cz;
        if (persp && depth < 1) continue;
        const k = persp && cz ? Math.min(4, this.camDist / depth) : 1; // capped: near-camera sprites would fill the screen
        const px = cz ? v.cx + (cx - v.cx) * k : cx;
        const py = cz ? v.cy + (cy - v.cy) * k : cy;
        if (!W.s[0] || !W.s[1]) continue; // zero-scale axis: invisible, as in WE
        const size = (p.size * sc * k) / 2; // the WE vertex carries half the particle size
        const a = Math.max(0, Math.min(1, (p.alphaNow ?? p.alpha) * l.alpha));
        const life = p.life > 0 ? p.age / p.life : 0;
        const rot = typeof p.rot === 'number' ? p.rot : 0;
        for (const idx of [0, 1, 2, 2, 1, 3]) {
          d[o++] = px; d[o++] = py; d[o++] = p.pos[2] || 0; // the shader sees the local (system-space) depth
          d[o++] = UV[idx][0]; d[o++] = UV[idx][1]; d[o++] = rot; d[o++] = size;
          d[o++] = 0; d[o++] = 0;
          d[o++] = p.color[0]; d[o++] = p.color[1]; d[o++] = p.color[2]; d[o++] = a;
          d[o++] = p.vel[0]; d[o++] = p.vel[1]; d[o++] = p.vel[2] || 0; d[o++] = life;
        }
      }
      gl.useProgram(prog);
      gl.bindVertexArray(this.cpVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.cpVbo);
      gl.bufferData(gl.ARRAY_BUFFER, d.subarray(0, o), gl.DYNAMIC_DRAW);
      for (let i = 0; i < 8; i++) gl.disableVertexAttribArray(i);
      for (const at of prog.__pAttr) { gl.enableVertexAttribArray(at.loc); gl.vertexAttribPointer(at.loc, at.size, gl.FLOAT, false, F * 4, at.off * 4); }
      // Scene units -> NDC (column-vector convention of the compat layer: mul(v, M) = M * v).
      const ax = (2 * v.s) / v.w; const ay = (2 * v.s) / v.h;
      const mvp = [ax, 0, 0, 0, 0, ay, 0, 0, 0, 0, 0, 0, -v.cx * ax, -v.cy * ay, 0, 1];
      const tex = l.tex;
      const texFor = (slot) => {
        const t = slot === 0 ? tex : pass.textures[slot];
        if (typeof t === 'string') return /^_rt_fullframebuffer/i.test(t) && this.sceneCopy ? this.sceneCopy : null;
        return t || null;
      };
      if (pass.textures.some((t) => typeof t === 'string' && /^_rt_fullframebuffer/i.test(t)) && this.sceneCopy) this.copyScene();
      const time = this.lastTime || 0;
      const eye4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      for (const { info, name, loc } of prog.__pu) {
        let val;
        const m = /^g_Texture(\d)(Resolution)?$/.exec(name);
        if (m && !m[2]) {
          const slot = Number(m[1]);
          const t = texFor(slot);
          gl.activeTexture(gl.TEXTURE0 + slot);
          gl.bindTexture(gl.TEXTURE_2D, t ? t.tex : this.white);
          gl.uniform1i(loc, slot);
          continue;
        }
        if (m) { const t = texFor(Number(m[1])) || tex; val = [t.tw || t.w || 1, t.th || t.h || 1, t.iw || t.w || 1, t.ih || t.h || 1]; }
        else if (/ModelViewProjectionMatrix$/.test(name)) val = mvp;
        else if (/Matrix/.test(name)) val = info.type === gl.FLOAT_MAT3 ? [1, 0, 0, 0, 1, 0, 0, 0, 1] : eye4;
        else if (name === 'g_OrientationRight' || name === 'g_ViewRight') val = [1, 0, 0];
        else if (name === 'g_OrientationUp' || name === 'g_ViewUp') val = [0, 1, 0];
        else if (name === 'g_OrientationForward') val = [0, 0, 1];
        else if (name === 'g_EyePosition') val = [v.cx, v.cy, 1000];
        else if (name === 'g_RenderVar0') val = [this.V.num(ps.renderer.length, 0.05), this.V.num(ps.renderer.maxlength, 1000), this.V.num(ps.renderer.minlength, 0), 0];
        else if (name === 'g_RenderVar1') val = [1, 1, 1, (tex.th || tex.h || 1) / (tex.tw || tex.w || 1)];
        else if (name === 'g_Time') val = [time];
        else if (/^g_AudioSpectrum(16|32|64)(Left|Right)$/.test(name)) { const mm = /(\d+)(Left|Right)/.exec(name); val = this.audio[mm[1]][mm[2] === 'Left' ? 0 : 1]; }
        else if (pass.values[name]) val = pass.values[name];
        else if (name.endsWith('_vs') && pass.values[name.slice(0, -3)]) val = pass.values[name.slice(0, -3)];
        else if (name === 'g_Color4') val = [1, 1, 1, 1];
        else if (name === 'g_Color') val = [1, 1, 1];
        else if (name === 'g_Alpha' || name === 'g_Brightness' || name === 'g_Overbright') val = [1];
        else continue;
        this.setUniform(loc, info, val);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.enable(gl.BLEND);
      if (l.blending === 'additive') gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      else gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, o / F);
      gl.bindVertexArray(this.vao);
    }

    render(now) {
      const gl = this.gl;
      if (!gl || gl.isContextLost() || !this.loaded) return;
      this.resize();
      const time = (now - this.start) / 1000;
      const dt = Math.min(0.1, Math.max(0, time - (this.lastTime ?? time)));
      this.lastTime = time;
      // Scripts (SceneScript) and particles advance before drawing.
      if (this.scripts && this.scripts.scripts.length) this.scripts.update(time, dt, this.audioBands);
      for (const l of this.layers) if (l.ps && !this.paused) l.ps.step(dt);
      for (const l of this.layers) if (l.puppet && !l.destroyed && this.shown(l)) l.puppet.update(time);
      if (this.parallax) {
        const p = this.pointer || [0.5, 0.5];
        const k = Math.min(1, dt / Math.max(0.016, this.parallax.delay));
        this.parallax.cur[0] += ((p[0] - 0.5) * this.parallax.mouse - this.parallax.cur[0]) * k;
        this.parallax.cur[1] += ((p[1] - 0.5) * this.parallax.mouse - this.parallax.cur[1]) * k;
      }
      for (const v of this.videos) {
        gl.bindTexture(gl.TEXTURE_2D, v.tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v.video);
      }
      gl.bindVertexArray(this.vao);
      this.target(this.sceneFbo);
      gl.disable(gl.BLEND);
      gl.clearColor(this.clear[0], this.clear[1], this.clear[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT | (this.is3D ? gl.DEPTH_BUFFER_BIT : 0));
      if (this.is3D) this.updateCamera3D(time);

      // Layers used as a source by other layers' effects (_rt_imageLayerComposite_<id>) get their
      // effect chain computed first, so the reference is this frame's final image.
      this.frameNo = (this.frameNo || 0) + 1;
      this.applyAnimations(time);
      for (const l of this.layers) {
        if (l.keepComposite && l.effects.length && !l.destroyed) {
          try { this.drawLayer(l, time, true); } catch (err) { warn('composição', l.name, err.message); }
        }
      }
      this.target(this.sceneFbo);

      let modelsDone = false;
      for (const l of this.layers) {
        if (l.destroyed || l.kind === 'dummy' || !this.shown(l)) continue;
        if (window.__luminaSkip && window.__luminaSkip(l)) continue; // test hook
        try {
          if (l.kind === 'particle') this.drawParticles(l);
          else if (l.kind === 'model') { if (!modelsDone) { modelsDone = true; this.drawModels3D(time); } }
          else this.drawLayer(l, time);
        } catch (err) { warn('camada', l.name, err.message); l.visible = false; this.passClip = null; this.gl.disable(this.gl.SCISSOR_TEST); }
      }

      // Present: scene FBO (row 0 = bottom, GL style) to the canvas.
      gl.disable(gl.BLEND);
      this.target(null);
      this.drawBasic(this.sceneFbo.tex);
      this.quad([[-1, -1], [1, -1], [-1, 1], [1, 1]], [[0, 0], [1, 0], [0, 1], [1, 1]]);
      if (this.bloom && this.bloom.strength > 0) this.applyBloom();
      this.dirty = false;
    }

    applyBloom() {
      const gl = this.gl;
      const W = this.canvas.width; const H = this.canvas.height;
      let B = this.bloomFbos;
      if (!B || B.w !== W || B.h !== H) {
        if (B) { this.freeFbo(B.q); this.freeFbo(B.e1); this.freeFbo(B.e2); }
        const qw = Math.max(1, Math.round(W / 4)); const qh = Math.max(1, Math.round(H / 4));
        const ew = Math.max(1, Math.round(W / 8)); const eh = Math.max(1, Math.round(H / 8));
        B = this.bloomFbos = { w: W, h: H, q: this.fbo(qw, qh), e1: this.fbo(ew, eh), e2: this.fbo(ew, eh) };
      }
      if (!this.bloomProg) {
        const W13 = '0.006299, 0.017298, 0.039533, 0.075189, 0.119007, 0.156756, 0.171834, 0.156756, 0.119007, 0.075189, 0.039533, 0.017298, 0.006299';
        this.bloomProg = this.compile(
          '#version 300 es\nin vec3 a_Position; in vec2 a_TexCoord; out vec2 v; void main(){ v = a_TexCoord; gl_Position = vec4(a_Position, 1.0); }',
          '#version 300 es\nprecision highp float; precision highp int; in vec2 v; uniform sampler2D t; uniform int mode; uniform vec2 texel; uniform vec2 dir; uniform float strength; uniform float threshold; uniform vec3 tint; out vec4 o;\n'
          + 'const float w[13] = float[13](' + W13 + ');\n'
          + 'void main(){\n'
          + '  if (mode == 0) {\n'
          + '    vec3 a = (texture(t, v - texel).rgb + texture(t, v + texel).rgb + texture(t, v + vec2(-texel.x, texel.y)).rgb + texture(t, v + vec2(texel.x, -texel.y)).rgb) * 0.25;\n'
          + '    float sc = max(max(a.x, a.y), a.z); a *= clamp(sc - threshold, 0.0, 1.0);\n'
          + '    float g = dot(vec3(0.2989, 0.5870, 0.1140), a); a = -g + a * 2.0;\n'
          + '    o = vec4(max(vec3(0.0), a * strength * tint), 1.0);\n'
          + '  } else if (mode == 1) {\n'
          + '    vec3 a = vec3(0.0); for (int i = 0; i < 13; i++) a += texture(t, v + dir * float(i - 6)).rgb * w[i];\n'
          + '    o = vec4(a, 1.0);\n'
          + '  } else { o = vec4(texture(t, v).rgb, 1.0); }\n'
          + '}');
        const U = (n) => gl.getUniformLocation(this.bloomProg, n);
        this.bloomU = { t: U('t'), mode: U('mode'), texel: U('texel'), dir: U('dir'), strength: U('strength'), threshold: U('threshold'), tint: U('tint') };
      }
      const U = this.bloomU;
      const full = [[-1, -1], [1, -1], [-1, 1], [1, 1]]; const uv = [[0, 0], [1, 0], [0, 1], [1, 1]];
      gl.disable(gl.BLEND);
      gl.useProgram(this.bloomProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(U.t, 0);
      // 1) bright pass at 1/4
      this.target(B.q);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneFbo.tex);
      gl.uniform1i(U.mode, 0);
      gl.uniform2f(U.texel, 1 / W, 1 / H);
      gl.uniform1f(U.strength, this.bloom.strength); gl.uniform1f(U.threshold, this.bloom.threshold);
      gl.uniform3fv(U.tint, this.bloom.tint);
      this.quad(full, uv);
      // 2-3) separable 13-tap blur at 1/8 (8 full-resolution pixels per tap, as in WE)
      gl.uniform1i(U.mode, 1);
      this.target(B.e1); gl.bindTexture(gl.TEXTURE_2D, B.q.tex); gl.uniform2f(U.dir, 8 / W, 0); this.quad(full, uv);
      this.target(B.e2); gl.bindTexture(gl.TEXTURE_2D, B.e1.tex); gl.uniform2f(U.dir, 0, 8 / H); this.quad(full, uv);
      // 4) add on top of the presented frame
      this.target(null);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      gl.bindTexture(gl.TEXTURE_2D, B.e2.tex);
      gl.uniform1i(U.mode, 2);
      this.quad(full, uv);
      gl.disable(gl.BLEND);
    }

    copyScene() {
      // Flip the scene FBO into sceneCopy so it follows the texture convention (row 0 = top).
      const gl = this.gl;
      gl.disable(gl.BLEND);
      this.target(this.sceneCopy);
      this.drawBasic(this.sceneFbo.tex);
      this.fullQuad(0, 1, 1, 0);
      this.target(this.sceneFbo);
    }

    drawLayer(l, time, prepareOnly = false) {
      const gl = this.gl;
      this.currentLayer = l;
      if (l.kind === 'text') {
        window.WeSceneExtras.renderText(this, l);
        gl.bindVertexArray(this.vao);
        this.target(this.sceneFbo);
      }
      if (!l.tex) return;
      const corners = this.corners(l).map(([x, y]) => this.toNdc(x, y));
      const color = [l.color[0] * l.brightness, l.color[1] * l.brightness, l.color[2] * l.brightness, l.alpha];
      let srcTex = l.tex;
      let uv = this.frameRect(l.tex, time, l.anim);

      if (l.kind === 'fullscreenlayer' || l.kind === 'projectlayer' || l.kind === 'composelayer') {
        this.copyScene();
        srcTex = this.sceneCopy;
        // Region of the screen covered by this layer, in sceneCopy UVs (v=0 top).
        const xs = corners.map((c) => (c[0] + 1) / 2);
        const ys = corners.map((c) => (1 - c[1]) / 2);
        uv = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      }

      const effects = l.effects.filter((e) => this.V.bool(e.visible, true) !== false);
      let outTex = srcTex.tex;
      let outFormat = srcTex.format | 0;
      let tinted = false;
      const reuse = !prepareOnly && l.keepComposite && l.composite && l.compositeFrame === this.frameNo;
      if (reuse) tinted = true;
      if (reuse) {
        outTex = l.composite.tex;
        outFormat = 0;
        uv = [0, 0, 1, 1];
      } else if (effects.length || l.basePass) {
        // Effect resolution = the layer's texture resolution, like WE (kernel sizes, blur radii and
        // pixel-based effects depend on it); compose layers use their on-screen size. Max 4096.
        const Wl = this.world(l);
        const sw = Math.abs(l.size[0] * Wl.s[0]) * this.view.s;
        const sh = Math.abs(l.size[1] * Wl.s[1]) * this.view.s;
        // Solid layers (1x1 white texture) and other generated layers use their own size.
        const generated = srcTex === this.whiteTex || srcTex === this.blackTex || (l.tex.iw || l.tex.w) <= 2;
        const texW = srcTex === this.sceneCopy ? sw : generated ? Math.abs(l.size[0] * l.scale[0]) : (l.tex.iw || l.tex.w);
        const texH = srcTex === this.sceneCopy ? sh : generated ? Math.abs(l.size[1] * l.scale[1]) : (l.tex.ih || l.tex.h);
        // Like WE, effects that move or blur the image run at the texture's resolution and the result is
        // shown without mipmaps (several displacement passes in a row stay crisp; at screen size each pass
        // would blur a little). Per-pixel chains (tint, blend, overlays) use the power-of-two fraction that
        // still covers the on-screen size: their source is a whole mip level, so they look the same for a
        // fraction of the work. A scene too heavy for the GPU even at 15 fps steps down (fxTier, set by
        // adapt()): power-of-two fraction for every layer, then the exact on-screen size.
        const onScreen = srcTex === this.sceneCopy ? 1 : Math.min(1, Math.max(sw / Math.max(1, texW), sh / Math.max(1, texH), 0.125));
        const resamples = !!(l.basePass && l.basePass.program && l.basePass.program.__resamples)
          || effects.some((e) => e.passes.some((p) => p.program && p.program.__resamples));
        const tier = Math.max(this.fxTier || 0, resamples ? 0 : 1);
        const fit = tier === 0 ? 1 : tier === 1 ? pow2Fit(onScreen) : onScreen;
        const k = Math.max(0.1, fit * Math.min(1, this.dynScale ?? 1));
        const w = Math.min(4096, Math.max(8, Math.round(texW * k)));
        const h = Math.min(4096, Math.max(8, Math.round(texH * k)));
        // Logical (texture) size the effect shaders are written for.
        this.fxScale = w / Math.max(1, Math.min(4096, Math.round(texW)));
        // Layers are drawn one at a time, so they share pooled work buffers.
        this.borrowed = [];
        // Only what can reach the screen is computed (regionPlan): each pass is clipped to the visible part
        // of the layer, grown by how far the passes after it read from. Chains that start with mask-limited
        // effects keep two buffers of their own holding the untouched image outside the masks, so each frame
        // only redoes the masked part. The picture is the same as computing every pixel.
        const plan = this.regionPlan(l, effects, srcTex, corners, w, h, prepareOnly);
        const clip = (r) => this.clipPx(r, w, h);
        // The base pass reads one mip level: the smallest that is still at least the buffer's size (level 0
        // down to half size). That is a plain bilinear downscale, as crisp as WE's full-size buffer shown
        // smaller; trilinear filtering would blend in the next, blurrier level.
        const pin = srcTex !== this.sceneCopy && srcTex.tex ? srcTex.tex : null;
        const level = pin ? Math.max(0, Math.floor(Math.log2(Math.max(1, texW) / w) + 1e-3)) : 0;
        // Like WE, colour and opacity belong to the base pass: effects see the tinted layer
        // (a black solid layer with a generator effect must not end up black).
        const drawBase = (dst, rect) => {
          gl.disable(gl.BLEND);
          this.target(dst);
          if (rect) { gl.enable(gl.SCISSOR_TEST); gl.scissor(rect[0], rect[1], rect[2], rect[3]); }
          if (this.noRegion || this.forceClear) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); } // the quad covers it all
          if (pin) this.lodClamp(pin, level);
          this.drawBasic(srcTex.tex, color, srcTex.format);
          this.fullQuad(uv[0], uv[1], uv[2], uv[3]);
          if (pin) this.lodClamp(pin, null);
          if (rect) gl.disable(gl.SCISSOR_TEST);
        };
        const kept = plan && plan.prefix ? this.keptBuffers(l, w, h) : null;
        if (!kept && l.kept) this.dropKept(l);
        let cur;
        let other;
        if (kept) {
          // Outside the masks both buffers hold the base image; redraw it all when it changed, the old and
          // new mask area when the masks moved, and otherwise the masked area only.
          const sig = this.texId(srcTex) + '|' + uv.join(',') + '|' + color.join(',') + '|' + (srcTex.format | 0) + '|' + level;
          if (kept.sig !== sig) { drawBase(kept.A, null); drawBase(kept.B, null); }
          else {
            if (!rectSame(kept.M, plan.M)) { const u = clip(rectUnion(kept.M, plan.M)); drawBase(kept.A, u); drawBase(kept.B, u); }
            drawBase(kept.A, clip(rectIsect(plan.M, plan.need[0])));
          }
          kept.sig = sig; kept.M = plan.M;
          cur = kept.A; other = kept.B;
          tinted = true;
        } else if (l.basePass) {
          const fa = this.acquire(w, h);
          const fb = this.acquire(w, h);
          gl.disable(gl.BLEND);
          this.target(fa);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
          if (pin) this.lodClamp(pin, level);
          cur = fa; other = fb;
          this.passClip = plan ? clip(plan.need[0]) : null;
          const res = this.runPass({ fbos: {}, name: 'material' }, l.basePass, fa, fb, time, w, h);
          this.passClip = null;
          if (res === fb) { cur = fb; other = fa; }
          if (l.basePass.flipV) {
            // Screen-space shaders place their own geometry (NDC from uv): flip into the layer's row-0-top convention.
            gl.disable(gl.BLEND);
            this.target(other);
            this.drawBasic(cur.tex);
            this.fullQuad(0, 1, 1, 0);
            const tmp = cur; cur = other; other = tmp;
          }
          if (pin) this.lodClamp(pin, null);
        } else {
          cur = this.acquire(w, h);
          other = this.acquire(w, h);
          drawBase(cur, plan ? clip(plan.need[0]) : null);
          tinted = true;
        }
        // The mask-limited passes work in the layer's own buffers; the rest in pooled ones.
        const P = kept ? plan.prefix : 0;
        let i = 0;
        for (const e of effects) {
          for (const p of e.passes) {
            if (P && i === P) other = this.acquire(w, h);
            this.passClip = plan ? clip(i < P ? rectIsect(plan.M, plan.need[i + 1]) : plan.need[i + 1]) : null;
            const res = this.runPass(e, p, cur, other, time, w, h);
            if (res === other) {
              const prev = cur;
              cur = res;
              other = P && i >= P && (prev === kept.A || prev === kept.B) ? this.acquire(w, h) : prev;
            }
            i++;
          }
        }
        this.passClip = null;
        outTex = cur.tex;
        outFormat = 0;
        uv = [0, 0, 1, 1];
        if (l.keepComposite) {
          // Persist the result: other layers sample it this frame, and this layer reuses it.
          if (!l.composite || l.composite.w !== w || l.composite.h !== h) { this.freeFbo(l.composite); l.composite = this.fbo(w, h); }
          gl.disable(gl.BLEND);
          this.target(l.composite);
          this.drawBasic(cur.tex);
          this.fullQuad();
          l.compositeFrame = this.frameNo;
          outTex = l.composite.tex;
        }
        this.target(this.sceneFbo);
      }
      if (prepareOnly) {
        if (this.borrowed) { for (const b of this.borrowed) this.release(b); this.borrowed = null; }
        for (const e of l.effects) for (const spec of Object.values(e.fbos)) spec.f = null;
        return;
      }

      // Draw into the scene. Corners: bl, br, tl, tr; v=0 is the top of the image.
      const quadUv = [[uv[0], uv[3]], [uv[2], uv[3]], [uv[0], uv[1]], [uv[2], uv[1]]];
      if (l.blendProgram && this.sceneCopy) {
        // Layer blend mode: composite against a copy of what is already on screen.
        this.copyScene();
        const bp = l.blendProgram;
        gl.disable(gl.BLEND);
        gl.useProgram(bp.program);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, outTex);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.sceneCopy.tex);
        gl.uniform1i(bp.t0, 0); gl.uniform1i(bp.t1, 1);
        gl.uniform4fv(bp.color, tinted ? [1, 1, 1, 1] : color);
        this.quad(corners, quadUv);
        gl.activeTexture(gl.TEXTURE0);
      } else {
        if (l.blending === 'additive') { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE); }
        else { gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); }
        this.drawBasic(outTex, tinted ? [1, 1, 1, 1] : color, outFormat);
        this.quad(corners, quadUv);
      }
      if (this.borrowed) { for (const b of this.borrowed) this.release(b); this.borrowed = null; }
      for (const e of l.effects) for (const spec of Object.values(e.fbos)) spec.f = null;
    }

    /**
     * Which part of each pass of a layer's effect chain can reach the screen. Returns null (compute
     * everything) or { need, prefix, M }:
     *   need[0] = region of the base image, need[i + 1] = region of pass i (UV rects, null = whole buffer):
     *     the visible part of the layer, grown backwards by how far each later pass reads from its own pixel;
     *   prefix = number of leading mask-limited passes, M = the area they can change (union of their masks).
     */
    regionPlan(l, effects, srcTex, corners, w, h, prepareOnly) {
      if (this.noRegion || prepareOnly || l.keepComposite || this.is3D || !corners || corners.length !== 4) return null;
      if (l.basePass && l.basePass.flipV) return null;
      // Buffer UV (u right, v down) -> NDC: tl + u (tr - tl) + v (bl - tl) (corners: bl, br, tl, tr).
      const [bl, br, tl, tr] = corners;
      const ex = tr[0] - tl[0]; const ey = tr[1] - tl[1]; const fx = bl[0] - tl[0]; const fy = bl[1] - tl[1];
      const det = ex * fy - ey * fx;
      const size = Math.abs(ex) + Math.abs(ey) + Math.abs(fx) + Math.abs(fy);
      if (!(Math.abs(det) > 1e-12) || Math.abs(tl[0] + br[0] - tr[0] - bl[0]) + Math.abs(tl[1] + br[1] - tr[1] - bl[1]) > 1e-4 * size) return null;
      const toUv = (x, y) => { const dx = x - tl[0]; const dy = y - tl[1]; return [(dx * fy - dy * fx) / det, (ex * dy - ey * dx) / det]; };
      // The screen in layer UV, clipped to the layer (Sutherland-Hodgman against the unit square).
      let poly = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => toUv(x, y));
      for (const [axis, lim, keepAbove] of [[0, 0, true], [0, 1, false], [1, 0, true], [1, 1, false]]) {
        const out = [];
        const inside = (q) => (keepAbove ? q[axis] >= lim : q[axis] <= lim);
        for (let k = 0; k < poly.length; k++) {
          const a = poly[k]; const b = poly[(k + 1) % poly.length];
          const ia = inside(a); const ib = inside(b);
          if (ia) out.push(a);
          if (ia !== ib) { const t = (lim - a[axis]) / (b[axis] - a[axis]); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
        }
        poly = out;
        if (!poly.length) break;
      }
      let vis = [0, 0, 0, 0];
      if (poly.length) {
        vis = [Math.min(...poly.map((q) => q[0])), Math.min(...poly.map((q) => q[1])), Math.max(...poly.map((q) => q[0])), Math.max(...poly.map((q) => q[1]))];
        vis = rectGrow(vis, 2 / w, 2 / h); // bilinear filtering when the result is drawn
      }
      const flat = [];
      for (const e of effects) {
        const multi = e.passes.length > 1 || Object.keys(e.fbos || {}).length > 0;
        for (const p of e.passes) flat.push({ p, multi });
      }
      const need = new Array(flat.length + 1);
      let r = rectFull(vis) ? null : vis;
      for (let i = flat.length - 1; i >= 0; i--) {
        need[i + 1] = r;
        const reach = this.passReach(flat[i].p, flat[i].multi, w, h);
        if (r && rectEmpty(r)) continue; // nothing of this layer is on screen
        r = !r || !Number.isFinite(reach) ? null : rectGrow(r, reach + 2 / w, reach + 2 / h);
        if (rectFull(r)) r = null;
      }
      need[0] = r;
      // Leading mask-limited passes (static image layers only: the kept buffers hold the base image).
      let prefix = 0;
      let M = [0, 0, 0, 0];
      const staticBase = !l.basePass && !l.puppet && l.kind === 'image' && srcTex !== this.sceneCopy && srcTex.tex && !(l.tex.frames && l.tex.frames.length > 1)
        && !this.videos.some((v) => v === srcTex || v.tex === srcTex.tex);
      if (staticBase && !rectEmpty(vis)) {
        for (const { p, multi } of flat) {
          const fx = !multi && !p.copy && p.program && p.program.__fx ? REGION_FX[p.program.__fx] : null;
          const specs = fx && fx.mask(p, p.defines || {});
          if (!specs || !specs.length) break;
          // The pass changes nothing outside the intersection of its bounding textures (each grown).
          let b = null;
          for (const k of specs) {
            const mt = Number.isFinite(k.grow) ? p.textures[k.slot] : null;
            const mb = mt && typeof mt === 'object' && mt.tex ? this.maskBounds(mt, k.mode) : null;
            if (!mb) { b = undefined; break; }
            const g = rectEmpty(mb) ? mb : rectGrow(mb, k.grow + 2 / w, k.grow + 2 / h);
            b = b ? rectIsect(b, g) : g;
          }
          if (!b) break;
          if (!rectEmpty(b)) M = rectUnion(M, b);
          prefix++;
        }
        if (prefix && !rectEmpty(M) && (M[2] - M[0]) * (M[3] - M[1]) > 0.7) prefix = 0;
      }
      return { need, prefix, M };
    }

    // How far (layer UV, per axis) a pass reads the previous image from its own pixel; Infinity = unknown.
    passReach(p, multi, w, h) {
      if (multi || p.copy || !p.program) return Infinity;
      if (p.textures.some((t, slot) => slot > 0 && isPrev(t))) return Infinity;
      const fx = p.program.__fx && REGION_FX[p.program.__fx];
      if (fx) return fx.reach(p, p.defines || {}, w, h);
      return p.program.__resamples || p.program.__moves ? Infinity : 0;
    }

    // UV rect -> scissor box [x, y, w, h] in a w x h buffer (null = the whole buffer).
    clipPx(r, w, h) {
      if (rectFull(r)) return null;
      if (rectEmpty(r)) return [0, 0, 0, 0];
      const x0 = Math.max(0, Math.floor(r[0] * w)); const y0 = Math.max(0, Math.floor(r[1] * h));
      const x1 = Math.min(w, Math.ceil(r[2] * w)); const y1 = Math.min(h, Math.ceil(r[3] * h));
      return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
    }

    keptBuffers(l, w, h) {
      if (!l.kept || l.kept.w !== w || l.kept.h !== h) {
        this.dropKept(l);
        l.kept = { A: this.fbo(w, h), B: this.fbo(w, h), w, h, sig: null, M: null };
      }
      return l.kept;
    }

    dropKept(l) {
      if (!l.kept) return;
      this.freeFbo(l.kept.A);
      this.freeFbo(l.kept.B);
      l.kept = null;
    }

    texId(t) {
      if (!t.__rid) t.__rid = (this.ridSeq = (this.ridSeq || 0) + 1);
      return t.__rid;
    }

    /**
     * Where a mask texture is not zero (mode 'inv': not one; 'flow': a flow map is not neutral grey), as a
     * UV rect over its image, grown by one cell of a 64x64 grid for filtering; [0, 0, 0, 0] when nowhere.
     * Read back once per texture and mode; null if unreadable.
     */
    maskBounds(t, mode) {
      const key = '__bounds_' + mode;
      if (t[key] !== undefined) return t[key];
      const gl = this.gl;
      const N = 64;
      let res = null;
      let f = null;
      try {
        if (!this.boundsProg) {
          this.boundsProg = this.compile(
            '#version 300 es\nin vec3 a_Position; void main(){ gl_Position = vec4(a_Position, 1.0); }',
            '#version 300 es\nprecision highp float; precision highp int; uniform highp sampler2D s; uniform ivec2 block; uniform ivec2 size; uniform int inv; out vec4 o;\n'
            + 'void main(){ ivec2 c = ivec2(gl_FragCoord.xy) * block; float m = 0.0;\n'
            + '  for (int y = 0; y < block.y; y++) { for (int x = 0; x < block.x; x++) { ivec2 q = c + ivec2(x, y);\n'
            + '    if (q.x < size.x && q.y < size.y) { vec4 v = texelFetch(s, q, 0);\n'
            + '      m = max(m, inv == 2 ? (max(abs(v.r - 0.498), abs(v.g - 0.498)) > 0.001 ? 1.0 : 0.0) : inv == 1 ? 1.0 - v.r : v.r); } } }\n'
            + '  o = vec4(m > 0.0 ? 1.0 : 0.0, 0.0, 0.0, 1.0); }');
          const U = (n) => gl.getUniformLocation(this.boundsProg, n);
          this.boundsU = { s: U('s'), block: U('block'), size: U('size'), inv: U('inv') };
        }
        const rw = Math.max(1, Math.round((t.uvW || 1) * t.w));
        const rh = Math.max(1, Math.round((t.uvH || 1) * t.h));
        const bw = Math.ceil(rw / N); const bh = Math.ceil(rh / N);
        f = this.fbo(N, N);
        gl.disable(gl.BLEND);
        this.target(f);
        gl.useProgram(this.boundsProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, t.tex);
        gl.uniform1i(this.boundsU.s, 0);
        gl.uniform2i(this.boundsU.block, bw, bh);
        gl.uniform2i(this.boundsU.size, rw, rh);
        gl.uniform1i(this.boundsU.inv, mode === 'flow' ? 2 : mode === 'inv' ? 1 : 0);
        this.quad([[-1, -1], [1, -1], [-1, 1], [1, 1]], [[0, 0], [1, 0], [0, 1], [1, 1]]);
        const px = new Uint8Array(N * N * 4);
        gl.readPixels(0, 0, N, N, gl.RGBA, gl.UNSIGNED_BYTE, px);
        // Cell (x, y) covers texels [x*bw, (x+1)*bw) x [y*bh, (y+1)*bh) of the image (y = row from the top).
        let x0 = N; let y0 = N; let x1 = -1; let y1 = -1;
        for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
          if (px[(y * N + x) * 4] > 127) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        if (x1 < 0) res = [0, 0, 0, 0];
        else {
          let u0 = (x0 - 1) * bw / rw; let u1 = (x1 + 2) * bw / rw;
          let v0 = (y0 - 1) * bh / rh; let v1 = (y1 + 2) * bh / rh;
          // A repeating mask filters across its edges: a border touched on one side reaches the other.
          if (!t.clamp) {
            if (x0 === 0 || (x1 + 1) * bw >= rw) { u0 = 0; u1 = 1; }
            if (y0 === 0 || (y1 + 1) * bh >= rh) { v0 = 0; v1 = 1; }
          }
          res = [Math.max(0, u0), Math.max(0, v0), Math.min(1, u1), Math.min(1, v1)];
        }
      } catch (err) {
        warn('máscara', err.message);
        res = null;
      }
      if (f) this.freeFbo(f);
      this.target(this.sceneFbo);
      t[key] = res;
      return res;
    }

    // Name of a built-in effect with a known reach (REGION_FX) when the shader is that effect or a copy
    // of it with the same source (workshop effects often bundle one), else null.
    async builtinFx(shaderName, vs, fs) {
      const base = String(shaderName).split('/').pop().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(REGION_FX, base)) return null;
      if (shaderName === 'effects/' + base) return base;
      try {
        const bv = await this.shaderSource(`shaders/effects/${base}.vert`);
        const bf = await this.shaderSource(`shaders/effects/${base}.frag`);
        const norm = (t) => String(t || '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\s+/g, '');
        return bv != null && bf != null && norm(bv) === norm(vs) && norm(bf) === norm(fs) ? base : null;
      } catch { return null; }
    }

    acquire(w, h) {
      const key = w + 'x' + h;
      const list = this.pool.get(key);
      const f = list && list.length ? list.pop() : this.fbo(w, h);
      if (this.borrowed) this.borrowed.push(f);
      return f;
    }

    release(f) {
      const key = f.w + 'x' + f.h;
      if (!this.pool.has(key)) this.pool.set(key, []);
      this.pool.get(key).push(f);
    }

    clearPool() {
      for (const list of this.pool.values()) for (const f of list) this.freeFbo(f);
      this.pool.clear();
    }

    namedFbo(e, name, w, h) {
      const spec = e.fbos[name];
      if (!spec) return null;
      if (spec.width > 0 && spec.height > 0) {
        if (!spec.own) {
          spec.own = this.fbo(spec.width, spec.height);
          spec.own.fixed = true;
          if (spec.repeat) {
            const gl = this.gl;
            gl.bindTexture(gl.TEXTURE_2D, spec.own.tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
          }
        }
        return spec.own;
      }
      const fw = Math.max(1, Math.round(w / spec.scale));
      const fh = Math.max(1, Math.round(h / spec.scale));
      if (!spec.f || spec.f.w !== fw || spec.f.h !== fh) spec.f = this.acquire(fw, fh);
      return spec.f;
    }

    runPass(e, p, cur, other, time, w, h) {
      const gl = this.gl;
      if (p.copy) {
        const src = isPrev(p.source) ? cur : this.namedFbo(e, p.source, w, h);
        const dst = this.namedFbo(e, p.target, w, h);
        if (src && dst) { gl.disable(gl.BLEND); this.target(dst); this.drawBasic(src.tex); this.fullQuad(); }
        return cur;
      }
      const prog = p.program;
      const out = p.target ? this.namedFbo(e, p.target, w, h) || other : other;
      if (p.anims) for (const a of p.anims) { const v = this.evalAnim(a.anim, time); if (v.length) { const cur = p.values[a.uname]; for (let i = 0; i < v.length && i < cur.length; i++) cur[i] = v[i]; } }
      if (this.sceneCopy && p.textures.some((t) => typeof t === 'string' && /^_rt_fullframebuffer/i.test(t))) this.copyScene();
      gl.disable(gl.BLEND);
      this.target(out);
      // Planned region (drawLayer): only buffers in the layer's own pixel grid are clipped.
      const clipRect = this.passClip && out.w === w && out.h === h ? this.passClip : null;
      if (clipRect) { gl.enable(gl.SCISSOR_TEST); gl.scissor(clipRect[0], clipRect[1], clipRect[2], clipRect[3]); }
      // The quad covers the whole target with blending off, so a pass overwrites every pixel and needs no
      // clear (a cleared target that is sampled next can cost the GPU an extra pass over it). Only passes
      // that move the quad or discard pixels leave some untouched.
      if (this.noRegion || this.forceClear || prog.__moves || prog.__discards !== false) {
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.useProgram(prog);

      // Bind textures.
      const resolved = [];
      for (let slot = 0; slot < 8; slot++) {
        const t = p.textures[slot];
        let tx = null;
        if (isPrev(t) || (slot === 0 && !t)) tx = cur;
        else if (typeof t === 'string') {
          const comp = /^_rt_imageLayerComposite_(\d+)_/i.exec(t);
          if (comp) {
            // Another layer's image used as a source (blend, masks...); our own id means previous.
            const ref = this.layers.find((x) => String(x.objId) === comp[1]);
            tx = !ref || ref === this.currentLayer ? cur : (ref.composite || ref.tex || this.blackTex);
          } else if (/^_rt_fullframebuffer/i.test(t) && this.sceneCopy) tx = this.sceneCopy;
          else tx = this.namedFbo(e, t, w, h) || this.blackTex;
        } else if (t) tx = t;
        if (!tx) continue;
        resolved[slot] = tx;
        gl.activeTexture(gl.TEXTURE0 + slot);
        gl.bindTexture(gl.TEXTURE_2D, tx.tex);
      }

      // Uniforms. The active-uniform table is read once per program and cached (querying it every
      // frame was a large share of the CPU cost of animated scenes).
      if (!prog.__uniforms) {
        const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
        prog.__uniforms = [];
        for (let i = 0; i < n; i++) {
          const info = gl.getActiveUniform(prog, i);
          prog.__uniforms.push({ info, name: info.name.replace(/\[0\]$/, ''), loc: gl.getUniformLocation(prog, info.name) });
        }
      }
      const eye = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      const d = new Date();
      const ptr = this.pointer || [0.5, 0.5];
      for (const { info, name, loc } of prog.__uniforms) {
        let v;
        const m = /^g_Texture(\d)(Resolution|MipMapInfo|Rotation|Translation)?$/.exec(name);
        if (m && !m[2]) { gl.uniform1i(loc, Number(m[1])); continue; }
        if (m && m[2] === 'Resolution') { const t = resolved[Number(m[1])] || cur; const ls = t.fb && !t.fixed ? 1 / (this.fxScale || 1) : 1; v = [(t.tw || t.w) * (t.tw ? 1 : ls), (t.th || t.h) * (t.th ? 1 : ls), (t.iw || t.w) * (t.iw ? 1 : ls), (t.ih || t.h) * (t.ih ? 1 : ls)]; }
        else if (m && m[2] === 'Rotation') v = [1, 0, 0, 1];
        else if (m && m[2] === 'Translation') v = [0, 0];
        else if (m && m[2] === 'MipMapInfo') v = [0];
        else if (name === 'g_Time') v = [time];
        else if (name === 'g_Daytime') v = [(d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400];
        else if (name === 'g_TexelSize') { const ls = out.fixed ? 1 : this.fxScale || 1; v = [ls / out.w, ls / out.h]; }
        else if (name === 'g_TexelSizeHalf') { const ls = out.fixed ? 1 : this.fxScale || 1; v = [0.5 * ls / out.w, 0.5 * ls / out.h]; }
        else if (name === 'g_Screen') v = [this.canvas.width, this.canvas.height, this.canvas.width / this.canvas.height];
        else if (/^g_PointerPosition/.test(name)) { v = ptr; this.usesPointer = true; }
        else if (/^g_ParallaxPosition/.test(name)) { v = this.parallax ? [0.5 + this.parallax.cur[0], 0.5 + this.parallax.cur[1]] : ptr; this.usesPointer = true; }
        else if (/ModelViewProjectionMatrix$/.test(name) && info.type === gl.FLOAT_MAT4 && !prog.__ndc) v = [2 / out.w, 0, 0, 0, 0, 2 / out.h, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        else if (/Matrix/.test(name)) v = info.type === gl.FLOAT_MAT3 ? [1, 0, 0, 0, 1, 0, 0, 0, 1] : eye;
        else if (name === 'g_TextureReductionScale') v = [1];
        else if (/^g_AudioSpectrum(16|32|64)(Left|Right)$/.test(name)) { const mm = /(\d+)(Left|Right)/.exec(name); v = this.audio[mm[1]][mm[2] === 'Left' ? 0 : 1]; }
        else if (name === 'g_Color4') v = [1, 1, 1, 1];
        else if (name === 'g_Alpha') v = [1];
        else if (name === 'g_Color') v = [1, 1, 1];
        else if (name === 'g_Brightness') v = [1];
        else if (p.values[name]) v = p.values[name];
        else if (name.endsWith('_vs') && p.values[name.slice(0, -3)]) v = p.values[name.slice(0, -3)];
        else continue;
        this.setUniform(loc, info, v);
      }
      // WE effect geometry: a quad in pixel units (centred), projected by g_ModelViewProjectionMatrix.
      // Vertex effects (skew, perspective, shake...) displace these pixel positions.
      const hw = prog.__ndc ? 1 : out.w / 2; const hh = prog.__ndc ? 1 : out.h / 2;
      // Material passes on padded (non-power-of-two) textures only cover the image part of the texture.
      const su = (p.uvScale && p.uvScale[0]) || 1; const sv = (p.uvScale && p.uvScale[1]) || 1;
      this.quad([[-hw, -hh], [hw, -hh], [-hw, hh], [hw, hh]], [[0, 0], [su, 0], [0, sv], [su, sv]]);
      if (window.__luminaPassDebug) {
        const px = new Uint8Array(4);
        gl.readPixels(Math.floor(out.w / 2), Math.floor(out.h / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        console.log('[pass]', e.name, p.target || '(ping-pong)', `${out.w}x${out.h}`, 'center rgba', [...px].join(','), 'tex', p.textures.map((x) => (typeof x === 'string' ? x : x ? 'tex' : '-')).join('|'));
      }
      if (clipRect) gl.disable(gl.SCISSOR_TEST);
      return out;
    }

    setUniform(loc, info, v) {
      const gl = this.gl;
      const t = info.type;
      if (info.size > 1 && t === gl.FLOAT) { gl.uniform1fv(loc, v.length >= info.size ? v.slice(0, info.size) : new Float32Array(info.size)); return; }
      switch (t) {
        case gl.FLOAT: gl.uniform1f(loc, v[0] ?? 0); break;
        case gl.FLOAT_VEC2: gl.uniform2f(loc, v[0] ?? 0, v[1] ?? 0); break;
        case gl.FLOAT_VEC3: gl.uniform3f(loc, v[0] ?? 0, v[1] ?? 0, v[2] ?? 0); break;
        case gl.FLOAT_VEC4: gl.uniform4f(loc, v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 0); break;
        case gl.INT: case gl.BOOL: case gl.SAMPLER_2D: gl.uniform1i(loc, v[0] | 0); break;
        case gl.UNSIGNED_INT: gl.uniform1ui(loc, Math.max(0, v[0] | 0)); break;
        case gl.FLOAT_MAT3: gl.uniformMatrix3fv(loc, false, v.length >= 9 ? v.slice(0, 9) : [1, 0, 0, 0, 1, 0, 0, 0, 1]); break;
        case gl.FLOAT_MAT4: gl.uniformMatrix4fv(loc, false, v.length >= 16 ? v.slice(0, 16) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); break;
        default: break;
      }
    }

    // ---------------------------------------------------------------- playback
    get isAnimated() {
      return this.animated || this.layers.some((l) => l.effects.length > 0);
    }

    run() {
      const loop = (now) => {
        this.raf = 0;
        if (this.paused || this.destroyed) return;
        const cap = this.fpsCap || 0;
        const fps = this.fps > 0 ? (cap ? Math.min(this.fps, cap) : this.fps) : cap;
        const interval = fps > 0 ? 1000 / fps : 0;
        const budget = pace(this, now, interval);
        if (budget) {
          const t0 = performance.now();
          const q = this.beginGpuTimer();
          try { this.render(now); } catch (err) { warn('render', err.stack); }
          this.endGpuTimer(q);
          this.adapt(performance.now() - t0, budget);
        }
        if (this.isAnimated) this.raf = requestAnimationFrame(loop);
      };
      if (!this.raf) this.raf = requestAnimationFrame(loop);
    }

    play() {
      try { this.render(performance.now()); } catch (err) { warn('render', err.stack); }
      this.run();
      this.applySound();
    }

    setPaused(p) {
      this.paused = p;
      if (p) { cancelAnimationFrame(this.raf); this.raf = 0; for (const v of this.videos) v.video.pause(); }
      else { for (const v of this.videos) v.video.play().catch(() => {}); this.run(); }
      this.applySound();
    }

    setFps(f) { this.fps = f; } // keeps the adaptive cap (adapt() steps it back up when there is room)

    setAudio(volume, muted) { this.volume = volume; this.muted = muted; this.applySound(); }

    applySound() {
      for (const s of this.sounds) {
        s.el.volume = Math.max(0, Math.min(1, s.vol * this.volume));
        s.el.muted = this.muted;
        if (this.paused || this.destroyed) s.el.pause();
        else s.el.play().catch(() => {});
      }
    }

    setPointer(p) { this.pointer = p; }

    beginGpuTimer() {
      const gl = this.gl; const tq = this.tq;
      if (!tq || this.tqPending.length > 4) return null;
      const q = gl.createQuery();
      gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
      return q;
    }

    endGpuTimer(q) {
      const gl = this.gl; const tq = this.tq;
      if (q) { gl.endQuery(tq.TIME_ELAPSED_EXT); this.tqPending.push(q); }
      // Results arrive a frame or two later.
      while (this.tqPending.length) {
        const p = this.tqPending[0];
        if (!gl.getQueryParameter(p, gl.QUERY_RESULT_AVAILABLE)) break;
        const ns = gl.getQueryParameter(p, gl.QUERY_RESULT);
        this.tqPending.shift();
        gl.deleteQuery(p);
        if (gl.getParameter(tq.GPU_DISJOINT_EXT)) continue;
        const ms = ns / 1e6;
        this.gpuAvg = this.gpuAvg == null ? ms : this.gpuAvg * 0.9 + ms * 0.1;
      }
    }

    // Adaptive quality: watches the heavier of the CPU and GPU time per frame. A wallpaper must leave
    // the GPU to the rest of the PC (apps, the compositor, recording), so the target is about half of
    // the frame budget: a scene holding the GPU at 100% stalls the whole desktop. Like WE, heavy scenes
    // keep their full resolution and lower their frame rate (down to 15 fps); only a scene that still
    // takes over 60% of the GPU at 15 fps gets smaller effect buffers (fxTier, then dynScale).
    // Lowering comes quickly (every 20 frames); raising waits for 90 calm frames.
    adapt(ms, budget) {
      if (this.opts.adaptive === false) return;
      this.costAvg = this.costAvg == null ? ms : this.costAvg * 0.9 + ms * 0.1;
      this.adaptFrames = (this.adaptFrames || 0) + 1;
      if (this.adaptFrames < 20) return;
      const load = Math.max(this.costAvg, this.gpuAvg || 0);
      const STEPS = [60, 48, 40, 30, 24, 20, 15];
      const top = this.fps > 0 ? this.fps : 60;
      const cap = this.fpsCap || top;
      const dyn = this.dynScale ?? 1;
      const tier = this.fxTier || 0;
      if (load > budget * 0.55) {
        // Straight to the highest rate at which this load keeps the GPU about half free.
        const lower = STEPS.find((v) => v < cap && v * load <= 550) || (cap > 15 ? 15 : 0);
        if (lower) this.fpsCap = lower;
        else if (load <= budget * 0.6) return;
        else if (tier < 2) this.fxTier = tier + 1;
        else if (dyn > 0.6) this.dynScale = Math.max(0.6, dyn * 0.85);
        else return;
      } else {
        if (this.adaptFrames < 90) return;
        if (dyn < 1 && load < budget * 0.4) this.dynScale = Math.min(1, dyn / 0.9);
        // A tier up can cost up to 4x the effect work: only with plenty of room.
        else if (tier > 0 && load < budget * 0.1) this.fxTier = tier - 1;
        else {
          // Back up one step when the same work fits comfortably in the shorter frame.
          const higher = STEPS.slice().reverse().find((v) => v > cap && v <= top) || (cap < top ? top : 0);
          if (!higher || load > (1000 / higher) * 0.4) return;
          this.fpsCap = higher >= top ? 0 : higher;
        }
      }
      this.adaptFrames = 0;
      this.saveAdapt();
    }

    // Where adaptation settled for this wallpaper: the next load starts there.
    saveAdapt() {
      try { localStorage.setItem('lumina.adapt:' + this.base, JSON.stringify({ c: this.fpsCap || 0, t: this.fxTier || 0, d: this.dynScale ?? 1 })); } catch { /* no storage */ }
    }

    loadAdapt() {
      if (this.opts.adaptive === false) return;
      try {
        const m = JSON.parse(localStorage.getItem('lumina.adapt:' + this.base) || 'null');
        if (m) { this.fpsCap = m.c || 0; this.fxTier = m.t || 0; this.dynScale = m.d ?? 1; }
      } catch { /* no storage */ }
    }

    setQuality(renderScale, adaptive) {
      this.opts.renderScale = renderScale;
      this.opts.adaptive = adaptive;
      this.render(performance.now());
    }

    get needsPointer() { return !!(this.wantsPointer || this.usesPointer); }

    feedAudio(bands) {
      this.audioBands = bands;
      for (const n of [16, 32, 64]) {
        const src = bands(n);
        this.audio[n][0].set(src[0]);
        this.audio[n][1].set(src[1]);
      }
    }

    onResize() { if (!this.isAnimated || this.paused) this.render(performance.now()); }

    destroy() {
      this.destroyed = true;
      cancelAnimationFrame(this.raf);
      if (this.scripts) this.scripts.destroy();
      // Media elements hold their decoders until collected unless their source is removed.
      for (const s of this.sounds) { s.el.pause(); s.el.removeAttribute('src'); s.el.load(); }
      for (const v of this.videos) { v.video.pause(); URL.revokeObjectURL(v.video.src); v.video.removeAttribute('src'); v.video.load(); }
      const lose = this.gl && this.gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    }
  }

  window.WeScene = WeScene;
})();
