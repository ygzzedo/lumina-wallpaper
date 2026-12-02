/* Wallpaper Engine shader compatibility: WE's GLSL dialect (HLSL-flavoured) -> GLSL ES 3.00 (WebGL2).
 *
 * 1. translate(): mechanical conversion (version/precision header, HLSL intrinsics as macros,
 *    attribute/varying -> in/out, combos as #defines, unknown #if identifiers -> 0, reserved words).
 * 2. buildProgram(): compiles; when the compiler rejects a line, tries targeted repairs on *that
 *    line only* (int literals/variables -> float, implicit vector truncation, argument casts,
 *    float conditions, %, non-constant const/global initializers, late uniform declarations,
 *    varying type mismatches) and keeps a repair only if it makes measurable progress.
 *    Shaders that already compile are never touched.
 */
(function () {
  'use strict';

  const RESERVED = ['sample', 'input', 'output', 'filter', 'active', 'half', 'fixed', 'common', 'smooth', 'flat', 'partition', 'resource', 'superp', 'centroid', 'patch', 'subroutine', 'packed', 'cast', 'namespace', 'using'];
  const BODY = '//@@LUMINA_BODY@@';

  const PREAMBLE = `
#define GLSL 1
#define mul(x, y) ((y) * (x))
#define frac fract
#define lerp mix
#define saturate(x) clamp((x), 0.0, 1.0)
#define CAST2(x) (vec2(x))
#define CAST3(x) (vec3(x))
#define CAST4(x) (vec4(x))
#define CAST3X3(x) (mat3(x))
#define CASTU(x) (uint(x))
#define CASTI(x) (int(x))
#define texSample2D(s, c) texture((s), _luv(c))
#define texSample2DLod(s, c, l) textureLod((s), _luv(c), float(l))
#define atan2 atan
#define ddx dFdx
#define ddy(x) dFdy(-(x))
#define log10(x) (log2(x) * 0.30102999566)
#define fmod(x, y) ((x) - (y) * trunc((x) / (y)))
#define rsqrt inversesqrt
#define mad(a, b, c) ((a) * (b) + (c))
`;
  // Texture coordinates passed as vec3/vec4 (legal in HLSL) are truncated like HLSL does.
  const HELPERS = `
vec2 _luv(vec2 v) { return v; }
vec2 _luv(vec3 v) { return v.xy; }
vec2 _luv(vec4 v) { return v.xy; }
`;

  // ---------------------------------------------------------------- JSON with comments
  function stripJsonComments(text) {
    let out = '';
    let inStr = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        out += c;
        if (c === '\\') { out += text[++i] || ''; continue; }
        if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; out += c; continue; }
      if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
      if (c === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
      out += c;
    }
    return out;
  }

  function lenientJson(text) {
    text = String(text).replace(/^﻿/, '');
    try { return JSON.parse(text); } catch { /* WE accepts comments and trailing commas */ }
    return JSON.parse(stripJsonComments(text).replace(/,\s*([}\]])/g, '$1'));
  }

  // ---------------------------------------------------------------- annotations
  function parseAnnotations(src) {
    const combos = {};
    const uniforms = {};
    const comboOptions = {};
    for (const m of src.matchAll(/\/\/\s*\[COMBO\]\s*(\{.*\})/g)) {
      try {
        const j = lenientJson(m[1]);
        if (!j.combo) continue;
        combos[j.combo] = j.default ?? 0;
        if (j.options && typeof j.options === 'object') comboOptions[j.combo] = Object.values(j.options).map(Number).filter(Number.isFinite);
      } catch { /* ignore */ }
    }
    for (const m of src.matchAll(/uniform\s+(?:(?:highp|mediump|lowp)\s+)?(\w+)\s+(\w+)(\s*\[[^\]]*\])?\s*;[ \t]*(\/\/\s*(\{.*\}))?/g)) {
      let meta = {};
      if (m[5]) { try { meta = lenientJson(m[5]); } catch { meta = {}; } }
      uniforms[m[2]] = { type: m[1], ...meta };
    }
    return { combos, uniforms, comboOptions };
  }

  // ---------------------------------------------------------------- translation
  // WE's preprocessor tolerates a stray #endif (and an unterminated #if); GLSL does not.
  function balanceConditionals(src) {
    let depth = 0;
    const lines = src.split('\n').map((l) => {
      if (/^[ \t]*#[ \t]*if/.test(l)) depth++;
      else if (/^[ \t]*#[ \t]*endif\b/.test(l)) {
        if (depth === 0) return '// (stray #endif removed)';
        depth--;
      }
      return l;
    });
    while (depth-- > 0) lines.push('#endif');
    return lines.join('\n');
  }

  // HLSL accepts integer literals where GLSL ES needs floats. For functions that only take floats
  // (pow, step, smoothstep, mix/lerp) bare integer arguments are rewritten across the whole source,
  // so calls spanning several lines are covered too (the line-based repair cannot reach those).
  function floatifyFloatOnlyCalls(src) {
    const starts = [...src.matchAll(/\b(pow|step|smoothstep|mix|lerp)\s*\(/g)].map((m) => m.index + m[0].length);
    for (let k = starts.length - 1; k >= 0; k--) {
      const open = starts[k];
      let depth = 1; let i = open; const cuts = [open];
      for (; i < src.length && depth > 0; i++) {
        const c = src[i];
        if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') { depth--; if (!depth) break; }
        else if (c === ',' && depth === 1) cuts.push(i + 1);
      }
      if (depth) continue;
      cuts.push(i + 1);
      let out = '';
      for (let a = 0; a < cuts.length - 1; a++) {
        const seg = src.slice(cuts[a], cuts[a + 1] - 1);
        out += (/^\s*[-+]?\d+\s*$/.test(seg) ? seg.replace(/(\d+)(\s*)$/, '$1.0$2') : seg) + (a < cuts.length - 2 ? ',' : '');
      }
      src = src.slice(0, open) + out + src.slice(i);
    }
    return src;
  }

  function translate(src, stage, defines) {
    src = src.replace(/\r\n?/g, '\n').replace(/^[ \t]*#version.*$/gm, '').replace(/^[ \t]*#require\b.*$/gm, '');
    src = floatifyFloatOnlyCalls(src);
    src = balanceConditionals(src);
    const defined = new Set(Object.keys(defines));
    for (const m of src.matchAll(/^\s*#define\s+(\w+)/gm)) defined.add(m[1]);
    // Unknown identifiers in #if/#elif evaluate to 0 (like C/HLSL). Replace them textually instead of
    // #define-ing them, so a combo name can never clobber a variable of the same name.
    src = src.replace(/^(\s*#\s*(?:el)?if\b)(.*)$/gm, (all, head, expr) => {
      const fixed = expr.replace(/(\bdefined\s*\(?\s*\w+\s*\)?)|\b([A-Za-z_]\w*)\b/g, (m, def, id) => {
        if (def) return def;
        return defined.has(id) ? id : '0';
      });
      return head + fixed;
    });
    for (const w of RESERVED) src = src.replace(new RegExp(`\\b${w}\\b`, 'g'), `_${w}_`);
    if (stage === 'vert') src = src.replace(/\battribute\b/g, 'in').replace(/\bvarying\b/g, 'out');
    else src = src.replace(/\bvarying\b/g, 'in').replace(/\bgl_FragColor\b/g, '_fragColor');
    src = src.replace(/\btexture2D\s*\(/g, 'texture(').replace(/\btexture2DLod\s*\(/g, 'textureLod(');
    src = src.replace(/uniform\s+sampler2DComparison/g, 'uniform sampler2D');
    const defs = Object.entries(defines).map(([k, v]) => `#define ${k} ${Number(v) | 0}`).join('\n');
    const head = `#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\n${PREAMBLE}\n${defs}\n${HELPERS}\n`;
    return head + (stage === 'frag' ? 'out vec4 _fragColor;\n' : '') + BODY + '\n' + src;
  }

  // ---------------------------------------------------------------- compiler access
  function compileLog(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    const ok = gl.getShaderParameter(s, gl.COMPILE_STATUS);
    const logText = ok ? null : (gl.getShaderInfoLog(s) || 'unknown error');
    gl.deleteShader(s);
    return logText;
  }

  function parseLog(logText) {
    const errs = [...String(logText).matchAll(/ERROR:\s*\d+:(\d+):\s*(.*)/g)].map((m) => ({ line: Number(m[1]), msg: m[2] }));
    if (!errs.length) return { count: 1, line: 0, msg: String(logText).trim() };
    return { count: errs.length, line: errs[0].line, msg: errs[0].msg };
  }

  // ---------------------------------------------------------------- line-level repairs
  const isScalarLiteral = (s) => /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(s);

  function floatifyLiterals(line) {
    if (/^\s*#/.test(line)) return line;
    let depth = 0;
    let out = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '/' && line[i + 1] === '/') { out += line.slice(i); break; }
      if (c === '[') depth++;
      if (c === ']') depth--;
      const exponent = /[\d.][eE][+-]?$/.test(line.slice(Math.max(0, i - 3), i));
      if (depth === 0 && !exponent && /[0-9]/.test(c) && !/[\w.]/.test(line[i - 1] || '')) {
        let j = i;
        while (j < line.length && /[0-9]/.test(line[j])) j++;
        if (!/[.\wxXeEu]/.test(line[j] || '')) { out += line.slice(i, j) + '.0'; i = j - 1; continue; }
      }
      out += c;
    }
    return out;
  }

  function floatifyIdents(line, intNames) {
    if (!intNames.size || /^\s*#/.test(line)) return line;
    let depth = 0;
    let out = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '[') depth++;
      if (c === ']') depth--;
      if (depth === 0 && /[A-Za-z_]/.test(c) && !/[\w.]/.test(line[i - 1] || '')) {
        let j = i;
        while (j < line.length && /\w/.test(line[j])) j++;
        const id = line.slice(i, j);
        // not a declaration, not a call, not followed by '[' (array access), not an lvalue being declared
        const before = line.slice(0, i);
        if (intNames.has(id) && !/(\bint|\buint)\s*$/.test(before) && !/^\s*[([]/.test(line.slice(j))) {
          out += `float(${id})`;
          i = j - 1;
          continue;
        }
        out += id;
        i = j - 1;
        continue;
      }
      out += c;
    }
    return out;
  }

  // Finds function-call argument spans on a line: [{ name, open, close, args: [[s, e], ...] }]
  function findCalls(line) {
    const calls = [];
    const re = /\b([A-Za-z_]\w*)\s*\(/g;
    let m;
    while ((m = re.exec(line))) {
      if (/^(if|for|while|return|switch)$/.test(m[1])) continue;
      const open = m.index + m[0].length - 1;
      let depth = 0;
      let start = open + 1;
      const args = [];
      let close = -1;
      for (let i = open; i < line.length; i++) {
        const c = line[i];
        if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') {
          depth--;
          if (depth === 0) { args.push([start, i]); close = i; break; }
        } else if (c === ',' && depth === 1) { args.push([start, i]); start = i + 1; }
      }
      if (close > 0) calls.push({ name: m[1], open, close, args: args.filter(([s, e]) => line.slice(s, e).trim()) });
    }
    return calls;
  }

  function wrapArgs(line, call, idxs, ctor) {
    let out = line;
    for (const i of [...idxs].sort((a, b) => b - a)) {
      const [s, e] = call.args[i];
      const arg = out.slice(s, e);
      const lead = arg.match(/^\s*/)[0];
      out = out.slice(0, s) + `${lead}${ctor}(${arg.trim()})` + out.slice(e);
    }
    return out;
  }

  // Truncate the bigger operand of a vector size mismatch (HLSL does this implicitly).
  function swizzleCandidates(line, err, varTypes, add) {
    const sizes = [...String(err.msg).matchAll(/(\d)-component/g)].map((m) => Number(m[1]));
    if (/'float'|scalar/.test(err.msg) && sizes.length === 1) return;
    if (sizes.length < 2) return;
    const target = Math.min(...sizes);
    const sw = ['', '.x', '.xy', '.xyz'][target];
    if (!sw) return;
    const ids = [...new Set([...line.matchAll(/\b([A-Za-z_]\w*)\b(?!\s*[.([])/g)].map((m) => m[1]))]
      .filter((id) => (varTypes.get(id) || 0) > target);
    const swz = (l, id) => l.replace(new RegExp(`\\b${id}\\b(?!\\s*[.(\\[])`, 'g'), `${id}${sw}`);
    for (const id of ids) add(swz(line, id));
    if (ids.length > 1) add(ids.reduce(swz, line));
  }

  function varTypesOf(src) {
    const map = new Map();
    for (const m of src.matchAll(/\b(?:vec|ivec|uvec)([234])\s+([A-Za-z_]\w*)\s*(?=[;=,)[])/g)) map.set(m[2], Number(m[1]));
    return map;
  }

  function lineCandidates(line, intNames, err, varTypes) {
    const out = [];
    const seen = new Set([line]);
    const add = (l) => { if (l && !seen.has(l)) { seen.add(l); out.push(l); } };
    if (err && varTypes) swizzleCandidates(line, err, varTypes, add);
    // bool used in arithmetic: (a < b) * x  ->  float(a < b) * x
    add(line.replace(/\(([^()]*?(?:<=|>=|==|!=|<|>)[^()]*?)\)(?=\s*[-+*/])/g, 'float($1)'));
    add(line.replace(/([-+*/]\s*)\(([^()]*?(?:<=|>=|==|!=|<|>)[^()]*?)\)/g, '$1float($2)'));
    const fl = floatifyLiterals(line);
    add(fl);
    add(floatifyIdents(line, intNames));
    add(floatifyIdents(fl, intNames));

    // Implicit truncation / promotion of an assigned or returned value.
    const assign = /^(\s*(?:(?:const\s+)?(?:(?:highp|mediump|lowp)\s+)?[A-Za-z_]\w*\s+)?[\w.[\]]+\s*(?:[-+*/]?=)\s*)(.+?)(;\s*(?:\/\/.*)?)$/.exec(line)
      || /^(\s*return\s+)(.+?)(;\s*(?:\/\/.*)?)$/.exec(line);
    if (assign) {
      for (const w of ['(@).x', '(@).xy', '(@).xyz', 'vec2(@)', 'vec3(@)', 'vec4(@)', 'float(@)', 'int(@)', 'uint(@)']) add(assign[1] + w.replace('@', assign[2]) + assign[3]);
      add(assign[1] + floatifyIdents(floatifyLiterals(assign[2]), intNames).replace(/^/, 'int(') + ')' + assign[3]);
    }

    // Argument casts (HLSL truncates/extends vectors in calls).
    const calls = findCalls(line);
    for (const call of calls) {
      const n = call.args.length;
      const nonLiteral = call.args.map(([s, e], i) => (isScalarLiteral(line.slice(s, e)) ? -1 : i)).filter((i) => i >= 0);
      for (const ctor of ['vec2', 'vec3', 'vec4', 'float']) {
        add(wrapArgs(line, call, nonLiteral, ctor));
        if (n > 2) add(wrapArgs(line, call, nonLiteral.filter((i) => i < n - 1), ctor));
      }
      for (let i = 0; i < n; i++) for (const ctor of ['vec2', 'vec3', 'vec4', 'float', 'int']) add(wrapArgs(line, call, [i], ctor));
    }

    // Float used as a boolean (ternary / if).
    add(line.replace(/([\w.[\]]+)\s*\?/, '(float($1) != 0.0) ?'));
    add(line.replace(/\bif\s*\(\s*([\w.[\]]+)\s*\)/, 'if (float($1) != 0.0)'));
    // % on floats.
    if (line.includes('%')) {
      add(line.replace(/([\w.[\]]+)\s*%=\s*([^;]+);/, '$1 = mod(float($1), float($2));'));
      add(line.replace(/([\w.[\])]+)\s*%\s*([\w.([\]]+)/, 'mod(float($1), float($2))'));
    }
    // Non-constant const.
    add(line.replace(/\bconst\s+/, ''));
    // Float array index.
    add(line.replace(/\[([^[\]]+)\]/g, '[int($1)]'));
    return out;
  }

  // ---------------------------------------------------------------- structural repairs
  function braceDepthAt(lines, idx) {
    let d = 0;
    for (let i = 0; i < idx; i++) {
      const l = lines[i].replace(/\/\/.*$/, '');
      if (/^\s*#/.test(l)) continue;
      for (const c of l) { if (c === '{') d++; else if (c === '}') d--; }
    }
    return d;
  }

  function structuralCandidates(src, err) {
    const out = [];
    const lines = src.split('\n');
    const bodyIdx = lines.indexOf(BODY);
    // Uniform (or other global) used before its declaration: hoist the declaration.
    const und = /'(\w+)' : undeclared identifier/.exec(err.msg);
    if (und && bodyIdx >= 0) {
      const name = und[1];
      const declIdx = lines.findIndex((l, i) => i > bodyIdx && new RegExp(`^\\s*uniform\\b.*\\b${name}\\b`).test(l));
      if (declIdx > 0) {
        const copy = lines.slice();
        const [decl] = copy.splice(declIdx, 1);
        copy.splice(bodyIdx + 1, 0, decl);
        out.push(copy.join('\n'));
      }
    }
    // Non-constant global initializer -> macro.
    const L = err.line - 1;
    if (L >= 0 && L < lines.length && braceDepthAt(lines, L) === 0) {
      const m = /^\s*(?:const\s+)?(?:(?:highp|mediump|lowp)\s+)?(float|int|uint|bool|vec[234]|ivec[234]|mat[234])\s+(\w+)\s*=\s*(.+?);\s*(\/\/.*)?$/.exec(lines[L]);
      if (m) {
        const copy = lines.slice();
        copy[L] = `#define ${m[2]} (${m[1]}(${m[3]}))`;
        out.push(copy.join('\n'));
      }
    }
    return out;
  }

  function intNamesOf(src) {
    const names = new Set();
    for (const m of src.matchAll(/\b(?:const\s+)?(?:(?:highp|mediump|lowp)\s+)?(?:int|uint)\s+([A-Za-z_]\w*)(?!\s*\()/g)) names.add(m[1]);
    for (const m of src.matchAll(/\b(?:int|uint)\s+[A-Za-z_]\w*\s*=[^,;]*,\s*([A-Za-z_]\w*)/g)) names.add(m[1]);
    // Combos and other macros with integer values behave like int constants.
    for (const m of src.matchAll(/^[ \t]*#define[ \t]+([A-Za-z_]\w*)[ \t]+\(?-?\d+\)?[ \t]*$/gm)) names.add(m[1]);
    return names;
  }

  function repairStage(gl, type, src, budgetMs = 6000) {
    const t0 = performance.now();
    let logText = compileLog(gl, type, src);
    if (!logText) return { src, repairs: 0 };
    let cur = parseLog(logText);
    const visited = new Set([src]);
    let repairs = 0;
    while (performance.now() - t0 < budgetMs) {
      const lines = src.split('\n');
      const L = cur.line - 1;
      const intNames = intNamesOf(src);
      const varTypes = varTypesOf(src);
      const cands = [];
      if (L >= 0 && L < lines.length) {
        for (const nl of lineCandidates(lines[L], intNames, cur, varTypes)) {
          const copy = lines.slice();
          copy[L] = nl;
          cands.push(copy.join('\n'));
        }
      }
      cands.push(...structuralCandidates(src, cur));
      let best = null;
      for (const cand of cands) {
        if (visited.has(cand)) continue;
        visited.add(cand);
        const l2 = compileLog(gl, type, cand);
        if (!l2) { best = { src: cand, err: null }; break; }
        const e2 = parseLog(l2);
        const better = e2.count < cur.count || (e2.count === cur.count && e2.line > cur.line);
        const sideways = e2.count === cur.count && e2.line === cur.line && e2.msg !== cur.msg;
        if (better && (!best || !best.better || e2.count < best.err.count || (e2.count === best.err.count && e2.line > best.err.line))) best = { src: cand, err: e2, better: true };
        else if (sideways && !best) best = { src: cand, err: e2, better: false };
      }
      if (!best) {
        const ctx = lines.slice(Math.max(0, L - 3), L + 1).map((x) => x.trim()).join(' ⏎ ');
        throw new Error(`${cur.msg} >> ${ctx.slice(-300)}`);
      }
      src = best.src;
      repairs++;
      if (!best.err) return { src, repairs };
      cur = best.err;
    }
    throw new Error(`tempo esgotado: ${cur.msg}`);
  }

  // ---------------------------------------------------------------- program building
  const memo = new Map();

  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36) + str.length.toString(36);
  }

  function link(gl, vs, fs) {
    const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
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
    if (gl.getProgramParameter(p, gl.LINK_STATUS)) return { program: p };
    const err = gl.getProgramInfoLog(p) || 'link error';
    gl.deleteProgram(p);
    return { error: err };
  }

  function fixLink(err, vs, fs) {
    // Same uniform declared with different types per stage (HLSL allows it): give the vertex
    // stage its own copy; the renderer feeds NAME_vs from the same material value.
    const uni = /Types of uniform '(\w+)' differ/i.exec(err);
    if (uni) {
      const name = uni[1];
      const i = vs.indexOf(BODY);
      return { vs: vs.slice(0, i) + vs.slice(i).replace(new RegExp(`\\b${name}\\b`, 'g'), `${name}_vs`), fs, refix: 'vert' };
    }
    const diff = /Types of varying '(\w+)' differ/i.exec(err);
    if (diff) {
      const name = diff[1];
      const vt = new RegExp(`\\bout\\s+(?:(?:highp|mediump|lowp)\\s+)?(\\w+)\\s+${name}\\s*;`).exec(vs);
      if (vt) return { vs, fs: fs.replace(new RegExp(`\\bin\\s+(?:(?:highp|mediump|lowp)\\s+)?\\w+\\s+${name}\\s*;`), `in ${vt[1]} ${name};`), refix: 'frag' };
    }
    const missing = /(?:varying|Varying)\s+'?(\w+)'?[^.]*not (?:declared|written)/i.exec(err) || /'(\w+)'\s*:\s*not declared in (?:the )?vertex/i.exec(err);
    if (missing) {
      const name = missing[1];
      const ft = new RegExp(`\\bin\\s+(?:(?:highp|mediump|lowp)\\s+)?(\\w+)\\s+${name}\\s*;`).exec(fs);
      if (ft) return { vs: vs.replace(BODY, `${BODY}\nout ${ft[1]} ${name};`), fs, refix: null };
    }
    return null;
  }

  function loadCache() {
    try { return JSON.parse(localStorage.getItem('lumina-shader-repairs') || '{}'); } catch { return {}; }
  }
  function saveCache(key, entry) {
    try {
      const c = loadCache();
      c[key] = entry;
      const keys = Object.keys(c);
      while (keys.length > 300) delete c[keys.shift()];
      localStorage.setItem('lumina-shader-repairs', JSON.stringify(c));
    } catch { /* storage full or unavailable */ }
  }

  /** Returns { program, repairs } or throws with a readable error. */
  function buildProgram(gl, vsRaw, fsRaw, defines) {
    const key = hash(vsRaw + '\u0000' + fsRaw + '\u0000' + JSON.stringify(defines));
    let vs = translate(vsRaw, 'vert', defines);
    let fs = translate(fsRaw, 'frag', defines);
    const cached = memo.get(key) || loadCache()[key];
    if (cached) {
      const r = link(gl, cached.vs, cached.fs);
      if (r.program) { memo.set(key, cached); return { program: r.program, repairs: cached.repairs, cached: true }; }
    }
    const rv = repairStage(gl, gl.VERTEX_SHADER, vs);
    const rf = repairStage(gl, gl.FRAGMENT_SHADER, fs);
    vs = rv.src; fs = rf.src;
    let repairs = rv.repairs + rf.repairs;
    for (let i = 0; i < 12; i++) {
      const r = link(gl, vs, fs);
      if (r.program) {
        if (repairs > 0) { const entry = { vs, fs, repairs }; memo.set(key, entry); saveCache(key, entry); }
        return { program: r.program, repairs };
      }
      const fx = fixLink(r.error, vs, fs);
      if (!fx) throw new Error(`link: ${String(r.error).split('\n')[0]}`);
      vs = fx.vs; fs = fx.fs;
      if (fx.refix === 'frag') { const rr = repairStage(gl, gl.FRAGMENT_SHADER, fs); fs = rr.src; repairs += rr.repairs; }
      if (fx.refix === 'vert') { const rr = repairStage(gl, gl.VERTEX_SHADER, vs); vs = rr.src; repairs += rr.repairs; }
      repairs++;
    }
    throw new Error('link: não convergiu');
  }

  window.WeShaderCompat = { translate, buildProgram, parseAnnotations, lenientJson, stripJsonComments };
})();
