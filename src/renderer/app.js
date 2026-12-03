/* global icon, hydrateIcons, LuminaI18n */
'use strict';
const api = window.lumina;
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TYPES = ['video', 'image', 'web', 'scene'];
const TYPE_ICON = { video: 'film', image: 'image', web: 'globe', scene: 'layers' };
const ACCENTS = ['#7c5cff', '#3d8bfd', '#8b5cf6', '#e2487c', '#f07b2a', '#2fb36d', '#14a5a5', '#d6a419', '#e5484d', '#9aa4b2'];
// [background, sidebar, card, line] — the theme previews only.
const THEMES = {
  graphite: ['#1b1f2b', '#11141d', '#232836', '#343a4b'],
  midnight: ['#0d1638', '#0a1230', '#17234d', '#2a3a6e'],
  slate: ['#1b2027', '#14181d', '#232a32', '#38414c'],
  amoled: ['#000000', '#000000', '#0e0e0e', '#262626'],
  light: ['#dfe3ee', '#f6f7fb', '#ffffff', '#c9cedd'],
  contrast: ['#000000', '#000000', '#0a0a0a', '#c4c4c4'],
};
const GRID_MIN = { 1: '160px', 2: '210px', 3: '290px' };
const FPS_OPTIONS = [15, 24, 30, 45, 60, 0];
const CREATOR = 'Ygor Azevedo';

let S = null;
const ui = {
  page: 'library',
  selected: null,
  display: null,
  query: '',
  type: 'all',
  source: 'all',
  tag: null,
  inUseOnly: false,
  previewKey: null,
  visible: true,
  interacting: false,
  pendingInspector: false,
  opened: null, // assignments when the window opened (Cancel restores them)
  onb: { step: 1, accepted: false },
  upload: { file: null, thumb: null, title: '', description: '', tags: '', rating: 'everyone', author: '' },
  migration: null,
};

const t = (k, v) => LuminaI18n.t(S ? S.language : 'pt-BR', k, v);
const item = (id) => S.items.find((i) => i.id === id);
const displayById = (id) => S.displays.find((d) => d.id === id);
const displayLabel = (d) => (d ? t('display.label', { n: d.index }) : '');
const propsOf = (id) => ({ volume: 50, rate: 1, fit: 'cover', muted: false, ...(S.props[id] || {}) });
const displaysUsing = (id) => S.displays.filter((d) => S.assignments[d.id] === id);
const set = (patch) => run(() => api.setSettings(patch));

function fmtSize(bytes) {
  if (!bytes) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < u.length - 1) { bytes /= 1024; i++; }
  return `${bytes.toFixed(bytes < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => { el.classList.add('leave'); setTimeout(() => el.remove(), 300); }, kind === 'error' ? 6000 : 3000);
}

async function run(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; } catch (err) { toast(err.message, 'error'); return null; }
}

function fillRange(input) {
  const min = Number(input.min || 0);
  const max = Number(input.max || 100);
  input.style.setProperty('--fill', `${((input.value - min) / (max - min || 1)) * 100}%`);
}

// ================================================================ appearance

function applyAppearance() {
  const s = S.settings;
  const root = document.documentElement;
  root.dataset.theme = THEMES[s.theme] ? s.theme : 'graphite';
  root.dataset.radius = s.radius || 'soft';
  root.dataset.density = s.density || 'comfortable';
  root.dataset.motion = s.reduceMotion ? 'reduced' : 'full';
  // Opaque themes (true black, high contrast) never show the backdrop.
  root.dataset.glass = S.glass && s.transparency !== false ? 'on' : 'off';
  root.lang = S.language;
  root.style.setProperty('--accent', s.accent || '#7c5cff');
  root.style.setProperty('--card-min', GRID_MIN[s.gridSize] || GRID_MIN[2]);
  document.body.style.zoom = String(s.uiScale || 1);
  document.body.classList.toggle('no-titles', s.showCardTitles === false);
}

// ================================================================ thumbnails
// Animated GIF previews (common in Wallpaper Engine items) cost CPU while visible. Depending on the
// user's choice they are shown as a still frame and only animate on hover.
const stills = new Map();
const isGif = (url) => /\.gif(\?|$)/i.test(String(url || ''));
let stillObserver = null;

function stillFor(url) {
  if (stills.has(url)) return stills.get(url);
  const p = new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      const w = Math.min(480, img.naturalWidth || 480);
      c.width = w;
      c.height = Math.round(w * ((img.naturalHeight || 270) / (img.naturalWidth || 480)));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => resolve(b ? URL.createObjectURL(b) : url), 'image/jpeg', 0.86);
    };
    img.onerror = () => resolve(url);
    img.src = url;
  });
  stills.set(url, p);
  return p;
}

function observeStills(root) {
  if (!stillObserver) {
    stillObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        stillObserver.unobserve(e.target);
        const url = e.target.dataset.gif;
        stillFor(url).then((src) => { e.target.src = src; });
      }
    }, { rootMargin: '200px' });
  }
  for (const img of root.querySelectorAll('img[data-gif]')) stillObserver.observe(img);
}

function thumbHtml(i) {
  if (!i.previewUrl) return `<span class="ph">${icon(TYPE_ICON[i.type])}</span>`;
  const mode = S.settings.animatedThumbs || 'hover';
  if (isGif(i.previewUrl) && mode !== 'always') return `<img data-gif="${esc(i.previewUrl)}" alt="" draggable="false">`;
  return `<img src="${esc(i.previewUrl)}" alt="" loading="lazy" draggable="false">`;
}

// ================================================================ shell

const NAV = [['sec', 'main'], ['library', 'category'], ['workshop', 'box'], ['upload', 'export'], ['sec', 'other'], ['themes', 'colorfilter'], ['customize', 'setting4'], ['settings', 'setting2']];
const PAGE_HEAD = {
  library: ['nav.library', 'lib.subtitle'], workshop: ['ws.title', 'ws.subtitle'], upload: ['up.title', 'up.subtitle'],
  themes: ['th.title', 'th.subtitle'], customize: ['cu.title', 'cu.subtitle'], settings: ['st.title', 'st.subtitle'],
};

// Sidebar width: the user's choice (kept per machine), otherwise compact on narrow windows.
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};
function sideMode() { return store.get('lumina.side') || (innerWidth < 1120 ? 'mini' : 'full'); }
function applySide() {
  const mini = sideMode() === 'mini';
  $('#app').dataset.side = mini ? 'mini' : 'full';
  $('#sideToggle').title = t(mini ? 'nav.expand' : 'nav.collapse');
}

function renderRail() {
  const we = S.we || {};
  const oldInd = $('#rail .nav-ind');
  const from = oldInd ? oldInd.style.transform : '';
  const changed = ui.railPage !== undefined && ui.railPage !== ui.page;
  ui.railPage = ui.page;
  $('#rail').innerHTML = '<span class="nav-ind" aria-hidden="true"></span>' + NAV.map(([id, ico], idx) => {
    if (id === 'sec') return idx ? '<div class="nav-sec" role="separator"></div>' : '';
    const n = id === 'library' ? S.items.length : id === 'workshop' && we.found ? we.count : 0;
    const count = n ? `<span class="count">${n}</span>` : '';
    return `<button class="nav-item ${ui.page === id ? 'on' : ''}${ui.page === id && changed ? ' just' : ''}" data-nav="${id}" title="${esc(t('nav.' + id))}">${icon(ico)}<span class="txt">${esc(t('nav.' + id))}</span>${count}</button>`;
  }).join('');
  placeNavInd(from);
}

// Moves the active pill to the selected item; from = its previous position, to glide from there.
function placeNavInd(from) {
  const ind = $('#rail .nav-ind');
  const on = $('#rail .nav-item.on');
  if (!ind) return;
  if (!on) { ind.style.opacity = '0'; return; }
  const to = `translate(${on.offsetLeft}px, ${on.offsetTop}px)`;
  ind.style.width = on.offsetWidth + 'px';
  ind.style.height = on.offsetHeight + 'px';
  if (from && from !== to) {
    ind.style.transition = 'none';
    ind.style.transform = from;
    void ind.offsetWidth;
    ind.style.transition = '';
    ind.classList.add('moving');
    setTimeout(() => ind.classList.remove('moving'), 460);
  }
  ind.style.transform = to;
  ind.style.opacity = '1';
}

// The rail changes size when the sidebar collapses or the window resizes: keep the pill on its item.
if (window.ResizeObserver) new ResizeObserver(() => placeNavInd()).observe(document.getElementById('rail'));

function renderHeader() {
  const [tk, sk] = PAGE_HEAD[ui.page] || PAGE_HEAD.library;
  $('#headTitle').innerHTML = `<h1>${esc(t(tk))}</h1><p>${esc(t(sk))}</p>`;
  const d = displayById(ui.display);
  $('#headActions').innerHTML = `
    <button class="dd" id="displayPicker" title="${esc(t('display.title'))}">${icon('monitor')}<span class="v">${esc(displayLabel(d))}</span><span class="sub">${esc(d ? d.resolution : '')}</span>${icon('chevron')}</button>
    <button class="btn" data-action="cancel" title="${esc(t('bar.cancelHint'))}">${esc(t('common.cancel'))}</button>
    <button class="btn primary" data-action="ok" title="${esc(t('bar.okHint'))}">${icon('check')}${esc(t('common.ok'))}</button>`;
  const titles = { minimize: '—', maximize: '', close: t('common.close') };
  for (const b of document.querySelectorAll('[data-win]')) b.title = titles[b.dataset.win] || '';
}

// Sidebar footer: a suggestion card (Workshop or upload) and the "now playing" card with the transport.
function renderStatus() {
  const d = displayById(ui.display);
  const cur = d && item(S.assignments[d.id]);
  const st = S.settings;
  const we = S.we || {};
  const viaWe = we.found && we.count > 0;
  const promo = store.get('lumina.promo') === 'hidden' ? '' : `
    <div class="promo">
      <button class="icon-btn promo-x" data-action="hidePromo" title="${esc(t('promo.hide'))}">${icon('x')}</button>
      <span class="promo-ico">${icon(viaWe ? 'steam' : 'sparkle')}</span>
      <strong>${esc(t(viaWe ? 'promo.we.title' : 'promo.up.title'))}</strong>
      <p>${esc(t(viaWe ? 'promo.we.body' : 'promo.up.body', { n: we.count }))}</p>
      <button class="btn primary wide" data-nav="${viaWe ? 'workshop' : 'upload'}">${esc(t(viaWe ? 'promo.we.cta' : 'promo.up.cta'))}</button>
    </div>`;
  const th = cur && cur.previewUrl ? `style="background-image:url('${esc(cur.previewUrl)}')"` : '';
  $('#sideFoot').innerHTML = `${promo}
    <div class="np">
      <div class="np-top">
        <span class="th" ${th} title="${esc(cur ? cur.title : t('bar.nothing'))}"></span>
        <span class="txt">
          <span class="l1">${esc(displayLabel(d))}${st.paused ? ` · <span class="paused">${esc(t('bar.paused'))}</span>` : ` · ${esc(t('np.title'))}`}</span>
          <span class="l2">${cur ? esc(cur.title) : `<span class="none">${esc(t('bar.nothing'))}</span>`}</span>
        </span>
      </div>
      <div class="transport">
        <button class="icon-btn ${st.paused ? 'on' : ''}" data-action="togglePause" title="${esc(st.paused ? t('bar.resume') : t('bar.pause'))}">${icon(st.paused ? 'play' : 'pause')}</button>
        <button class="icon-btn mute ${st.muted ? 'on' : ''}" data-action="toggleMute" title="${esc(st.muted ? t('bar.unmute') : t('bar.mute'))}">${icon(st.muted || st.masterVolume === 0 ? 'volumeX' : 'volume')}</button>
        <input type="range" id="masterVolume" min="0" max="100" step="1" value="${st.masterVolume}" title="${esc(t('bar.volume'))}">
      </div>
    </div>`;
  fillRange($('#masterVolume'));
}

function renderAll() {
  applyAppearance();
  if (!ui.display || !displayById(ui.display)) ui.display = (S.displays.find((d) => d.primary) || S.displays[0])?.id;
  if (ui.selected && !item(ui.selected)) ui.selected = null;
  if (!ui.selected) ui.selected = S.assignments[ui.display] || null;
  $('#dropTitle').textContent = t('drop.title');
  $('#dropBody').textContent = t('drop.body');
  $('#search').placeholder = t('side.search');
  if ($('#search').value !== ui.query) $('#search').value = ui.query;
  applySide();
  renderRail();
  renderPage();
  renderStatus();
  renderOnboarding();
}

function renderPage() {
  const page = $('#page');
  // The page eases in only when it changes, not on every state push.
  const entering = page.dataset.p !== ui.page;
  page.dataset.p = ui.page;
  page.className = `page ${ui.page === 'library' ? '' : 'scroll'}${entering ? ' enter' : ''}`;
  if (entering) setTimeout(() => page.classList.remove('enter'), 450);
  renderHeader();
  ({ library: renderLibrary, workshop: renderWorkshop, upload: renderUpload, themes: renderThemes, customize: renderCustomize, settings: renderSettings }[ui.page] || renderLibrary)();
}

// ================================================================ library

function visibleItems() {
  const q = ui.query.trim().toLowerCase();
  const used = new Set(Object.values(S.assignments));
  let list = S.items;
  if (ui.type !== 'all') list = list.filter((i) => i.type === ui.type);
  if (ui.source !== 'all') list = list.filter((i) => i.source === ui.source);
  if (ui.inUseOnly) list = list.filter((i) => used.has(i.id));
  if (ui.tag) list = list.filter((i) => i.tags.includes(ui.tag));
  if (q) list = list.filter((i) => i.title.toLowerCase().includes(q) || i.tags.some((tg) => tg.includes(q)) || (i.description || '').toLowerCase().includes(q));
  const cmp = {
    recent: (a, b) => (b.createdAt || 0) - (a.createdAt || 0),
    title: (a, b) => a.title.localeCompare(b.title),
    type: (a, b) => a.type.localeCompare(b.type) || a.title.localeCompare(b.title),
    size: (a, b) => (b.size || 0) - (a.size || 0),
  }[S.settings.sort] || (() => 0);
  return [...list].sort(cmp);
}

function cardHtml(i) {
  const on = displaysUsing(i.id);
  const marks = [
    ...on.map((d) => `<span class="badge accent" title="${esc(displayLabel(d))}">${d.index}</span>`),
    i.source === 'we' ? '<span class="badge">WE</span>' : '',
    i.rating === 'mature' ? `<span class="badge danger">${esc(t('rating.mature'))}</span>` : '',
  ].join('');
  return `<button class="card ${ui.selected === i.id ? 'selected' : ''}" data-id="${i.id}" title="${esc(i.title)}">
    <span class="thumb">${thumbHtml(i)}<span class="marks">${marks}</span></span>
    <span class="meta"><span class="t">${esc(i.title)}</span><span class="k">${esc(t('type.' + i.type))}</span></span>
  </button>`;
}

function renderLibrary() {
  const page = $('#page');
  if (!$('.lib', page)) {
    page.innerHTML = `<div class="lib">
      <section class="lib-main glass">
        <div class="toolbar" id="libToolbar"></div>
        <div class="subbar"><div class="tagbar" id="tagbar" hidden></div><div class="dds" id="libDd"></div></div>
        <div class="grid-scroll" id="gridScroll"><div class="grid" id="grid"></div><div class="empty" id="empty" hidden></div></div>
      </section>
      <aside class="inspector glass" id="inspector"></aside>
    </div>`;
    ui.previewKey = null;
  }
  renderToolbar();
  renderGrid();
  renderInspector();
}

function renderToolbar() {
  const counts = { all: S.items.length, video: 0, image: 0, web: 0, scene: 0 };
  for (const i of S.items) counts[i.type]++;
  const hasWe = S.items.some((i) => i.source === 'we');
  const st = S.settings;
  $('#libToolbar').innerHTML = `
    <div class="pills">${['all', ...TYPES].filter((k) => k === 'all' || counts[k]).map((k) => `<button class="pill ${ui.type === k ? 'on' : ''}" data-type="${k}">${esc(k === 'all' ? t('common.all') : t('type.' + k))}<span class="n">${counts[k]}</span></button>`).join('')}
      <button class="pill ${ui.inUseOnly ? 'on' : ''}" data-action="toggleInUse">${icon('monitor')}${esc(t('lib.inUse'))}</button></div>
    <span class="spacer"></span>
    <button class="icon-btn solid" data-action="import" title="${esc(t('lib.import'))}">${icon('plus')}</button>`;
  $('#libDd').innerHTML = `
    <span class="count" id="libCount"></span>
    ${hasWe ? `<label class="dd sm" title="${esc(t('dd.source'))}">${icon('filter')}<select id="sourceSel">${['all', 'lumina', 'we'].map((k) => `<option value="${k}" ${ui.source === k ? 'selected' : ''}>${esc(t('source.' + k))}</option>`).join('')}</select></label>` : ''}
    <label class="dd sm" title="${esc(t('dd.sort'))}">${icon('sort')}<select id="sort">${['recent', 'title', 'type', 'size'].map((k) => `<option value="${k}" ${st.sort === k ? 'selected' : ''}>${esc(t('sort.' + k))}</option>`).join('')}</select></label>`;

  const tags = new Map();
  for (const i of S.items) for (const tg of i.tags) tags.set(tg, (tags.get(tg) || 0) + 1);
  const bar = $('#tagbar');
  const top = [...tags].sort((a, b) => b[1] - a[1]).slice(0, 24);
  bar.hidden = top.length < 2;
  bar.innerHTML = top.map(([tg, n]) => `<button class="chip ${ui.tag === tg ? 'on' : ''}" data-tag="${esc(tg)}">${esc(tg)} <span class="n">${n}</span></button>`).join('');
}

function renderGrid() {
  const grid = $('#grid');
  const empty = $('#empty');
  if (!grid) return;
  const list = visibleItems();
  $('#libCount').textContent = t('lib.count', { n: list.length });
  if (!list.length) {
    grid.innerHTML = '';
    grid.__html = '';
    empty.hidden = false;
    const filtered = ui.query || ui.type !== 'all' || ui.source !== 'all' || ui.tag || ui.inUseOnly;
    empty.innerHTML = filtered
      ? `<div class="empty-inner">${icon('search')}<h2>${esc(t('lib.none.title'))}</h2><p>${esc(t('lib.none.body'))}</p><div class="row"><button class="btn" data-action="clearFilters">${esc(t('lib.clear'))}</button></div></div>`
      : `<div class="empty-inner">${icon('layers')}<h2>${esc(t('lib.empty.title'))}</h2><p>${esc(t('lib.empty.body'))}</p><div class="row"><button class="btn primary" data-action="import">${icon('plus')}${esc(t('lib.import'))}</button><button class="btn" data-nav="upload">${esc(t('nav.upload'))}</button></div></div>`;
    return;
  }
  empty.hidden = true;
  // Every state push re-renders the page. An unchanged grid keeps its nodes (decoded thumbnails, the
  // animated preview under the pointer) instead of rebuilding every card.
  const html = list.map(cardHtml).join('');
  if (grid.__html === html) return;
  grid.__html = html;
  grid.innerHTML = html;
  observeStills(grid);
}

function markSelection() {
  for (const c of document.querySelectorAll('.card')) c.classList.toggle('selected', c.dataset.id === ui.selected);
}

function previewMarkup(i) {
  if (i.type === 'video') return `<video src="${esc(i.fileUrl)}" autoplay loop muted playsinline></video>`;
  if (i.type === 'image') return `<img src="${esc(i.fileUrl)}" alt="">`;
  // Scenes and web pages are not run a second time inside the window (they can be heavy, and the
  // live wallpaper already shows through the glass): their preview image stands in.
  if (i.type === 'scene' || i.previewUrl) return i.previewUrl ? `<img src="${esc(i.previewUrl)}" alt="">` : '';
  const sandbox = i.source === 'we' ? ' sandbox="allow-scripts allow-same-origin"' : '';
  return `<iframe src="${esc(i.fileUrl)}" tabindex="-1"${sandbox}></iframe>`;
}

// Wallpaper Engine user properties
const toHex = (v) => {
  const a = String(v ?? '0 0 0').trim().split(/\s+/).map(Number);
  const c = (x) => Math.round(Math.max(0, Math.min(1, x || 0)) * 255).toString(16).padStart(2, '0');
  return '#' + c(a[0]) + c(a[1]) + c(a[2]);
};
const fromHex = (h) => [1, 3, 5].map((k) => (parseInt(h.slice(k, k + 2), 16) / 255).toFixed(4)).join(' ');

function weCurrent(i) {
  const saved = (S.props[i.id] && S.props[i.id].we) || {};
  const out = {};
  for (const def of i.weProps || []) out[def.name] = def.name in saved ? saved[def.name] : def.value;
  return out;
}

function weEditor(i) {
  const defs = (i.weProps || []).filter((d) => d.type !== 'text' || d.label);
  if (i.source !== 'we' || !defs.length) return '';
  const cur = weCurrent(i);
  const rows = defs.map((d) => {
    const v = cur[d.name];
    const label = `<label title="${esc(d.label)}">${esc(d.label)}</label>`;
    if (d.type === 'text') return `<p class="hint">${esc(d.label)}</p>`;
    if (d.type === 'slider') return `<div class="prop">${label}<input type="range" data-weprop="${esc(d.name)}" min="${d.min}" max="${d.max}" step="${d.step}" value="${Number(v)}"><span class="val">${Number(v)}</span></div>`;
    if (d.type === 'bool') return `<div class="prop">${label}<button class="switch ${v ? 'on' : ''}" data-weprop-toggle="${esc(d.name)}" role="switch" aria-checked="${!!v}"></button></div>`;
    if (d.type === 'color') return `<div class="prop">${label}<input type="color" data-weprop="${esc(d.name)}" data-kind="color" value="${toHex(v)}"></div>`;
    if (d.type === 'combo') return `<div class="prop">${label}<select data-weprop="${esc(d.name)}">${(d.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(v) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></div>`;
    if (d.type === 'textinput') return `<div class="prop">${label}<input type="text" class="field" data-weprop="${esc(d.name)}" value="${esc(v ?? '')}"></div>`;
    return '';
  }).join('');
  return `<div class="section"><span class="label">${esc(t('insp.weProps'))}</span>${rows}<button class="btn ghost" data-action="weReset" style="align-self:flex-start">${icon('refresh')}${esc(t('common.reset'))}</button></div>`;
}

function renderInspector() {
  const box = $('#inspector');
  if (!box) return;
  if (ui.interacting) { ui.pendingInspector = true; return; }
  const i = ui.selected && item(ui.selected);
  if (!i) { ui.previewKey = null; box.innerHTML = `<div class="insp-empty">${icon('info')}<p>${esc(t('insp.empty'))}</p></div>`; return; }

  const key = `${i.id}|${i.fileUrl}|${ui.visible}`;
  let preview = $('.preview', box);
  if (ui.previewKey !== key || !preview) {
    preview = document.createElement('div');
    preview.className = 'preview';
    preview.innerHTML = ui.visible ? previewMarkup(i) : (i.previewUrl ? `<img src="${esc(i.previewUrl)}" alt="">` : '');
    ui.previewKey = key;
  }
  const p = propsOf(i.id);
  const media = preview.querySelector('video, img');
  if (media && i.type !== 'scene') media.style.objectFit = p.fit === 'center' ? 'none' : p.fit;

  const d = displayById(ui.display);
  const appliedHere = d && S.assignments[d.id] === i.id;
  const usedOn = displaysUsing(i.id);
  const isWe = i.source === 'we';
  const hasAudio = i.type !== 'image';
  const hint = i.type === 'scene' ? t('insp.hint.scene') : i.type === 'web' ? (isWe ? t('insp.hint.weWeb') : t('insp.hint.web')) : '';
  const meta = [
    `<span class="badge">${icon(TYPE_ICON[i.type])}${esc(t('type.' + i.type))}</span>`,
    isWe ? '<span class="badge">Wallpaper Engine</span>' : '',
    i.rating && i.rating !== 'everyone' ? `<span class="badge ${i.rating === 'mature' ? 'danger' : 'warn'}">${esc(t('rating.' + i.rating))}</span>` : '',
    i.size ? `<span>${esc(fmtSize(i.size))}</span>` : '',
    i.author ? `<span>${esc(t('insp.by', { author: i.author }))}</span>` : '',
    i.builtin ? `<span>${esc(t('insp.builtin'))}</span>` : '',
    usedOn.length ? `<span>${esc(t('insp.inUse', { list: usedOn.map(displayLabel).join(', ') }))}</span>` : '',
  ].join('');

  const focused = document.activeElement && box.contains(document.activeElement) ? document.activeElement.id : null;
  box.innerHTML = `
    <div class="insp-body">
      <div>
        ${isWe ? `<h2 class="insp-title">${esc(i.title)}</h2>` : `<input class="title-input" id="titleInput" value="${esc(i.title)}" maxlength="120" spellcheck="false" title="${esc(t('insp.rename'))}">`}
        <div class="insp-meta">${meta}</div>
      </div>
      <div class="insp-actions">
        ${appliedHere
          ? `<button class="btn big applied wide" data-action="clearHere">${icon('check')}${esc(t('insp.activeOn', { monitor: displayLabel(d) }))}</button>`
          : `<button class="btn big primary wide" data-action="applyHere">${icon('monitor')}${esc(t('insp.applyTo', { monitor: displayLabel(d) }))}</button>`}
        ${S.displays.length > 1 ? `<button class="btn wide" data-action="applyAll">${icon('layers')}${esc(t('insp.applyAll'))}</button>` : ''}
      </div>
      <div class="section">
        <span class="label">${esc(t('insp.playback'))}</span>
        ${hasAudio ? `
          <div class="prop"><label>${esc(t('insp.volume'))}</label><input type="range" id="pVolume" min="0" max="100" step="1" value="${p.volume}"><span class="val" id="pVolumeVal">${p.volume}%</span></div>
          <div class="prop"><label>${esc(t('insp.mute'))}</label><button class="switch ${p.muted ? 'on' : ''}" data-prop-toggle="muted" role="switch" aria-checked="${p.muted}"></button></div>` : ''}
        ${i.type === 'video' ? `<div class="prop"><label>${esc(t('insp.speed'))}</label><input type="range" id="pRate" min="0.25" max="2" step="0.05" value="${p.rate}"><span class="val" id="pRateVal">${Number(p.rate).toFixed(2)}×</span></div>` : ''}
        ${i.type === 'video' || i.type === 'image' ? `<div class="prop"><label>${esc(t('insp.fit'))}</label><div class="seg">${['cover', 'contain', 'fill', 'center'].map((v) => `<button class="${p.fit === v ? 'on' : ''}" data-fit="${v}">${esc(t('fit.' + v))}</button>`).join('')}</div></div>` : ''}
        ${hint ? `<p class="hint">${esc(hint)}</p>` : ''}
      </div>
      ${weEditor(i)}
      ${i.description ? `<div class="section"><span class="label">${esc(t('insp.description'))}</span><div class="desc">${esc(i.description)}</div></div>` : ''}
      <div class="section">
        <span class="label">${esc(t('insp.tags'))}</span>
        <div class="tags">
          ${isWe
            ? (i.tags.length ? i.tags.map((tg) => `<span class="chip">${esc(tg)}</span>`).join('') : `<span class="hint">${esc(t('insp.noTags'))}</span>`)
            : `${i.tags.map((tg) => `<span class="chip">${esc(tg)}<button data-remove-tag="${esc(tg)}">${icon('x')}</button></span>`).join('')}<input id="tagInput" placeholder="+ ${esc(t('insp.addTag'))}" maxlength="24">`}
        </div>
      </div>
    </div>
    <div class="insp-foot">
      <button class="btn" data-action="reveal">${icon('folder')}${esc(t('common.folder'))}</button>
      ${isWe
        ? (i.workshopId ? `<button class="btn" data-action="workshop">${icon('steam')}${esc(t('insp.workshop'))}</button>` : '')
        : `<button class="btn" data-action="regen">${icon('refresh')}${esc(t('insp.thumb'))}</button><button class="btn danger" data-action="delete">${icon('trash')}</button>`}
    </div>`;
  box.prepend(preview);
  for (const r of box.querySelectorAll('input[type="range"]')) fillRange(r);
  if (focused && $(`#${focused}`, box)) $(`#${focused}`, box).focus();
}

// ================================================================ workshop

function renderWorkshop() {
  const we = S.we || {};
  const mig = ui.migration;
  const found = mig && mig.found !== false && mig.data;
  $('#page').innerHTML = `<div class="content">
    <div class="group">
      <div class="ws-status">
        <span class="num">${we.count || 0}</span>
        <p class="hint" style="font-size:13px">${esc(we.found ? t('ws.found', { n: we.count }) : t('ws.notFound'))}</p>
      </div>
      <div class="ws-actions">
        <button class="btn primary" data-action="openWorkshop">${icon('steam')}${esc(t('ws.open'))}</button>
        <button class="btn" data-action="weRescan">${icon('refresh')}${esc(t('ws.rescan'))}</button>
        <button class="btn" data-action="weAddFolder">${icon('folderPlus')}${esc(t('ws.addFolder'))}</button>
      </div>
      <div style="padding:0 16px 16px"><div class="callout">${icon('info')}<span>${esc(t('ws.note'))}</span></div></div>
    </div>
    <div class="group">
      <div class="group-head">${icon('migrate')}<h2>${esc(t('ws.migrate.title'))}</h2></div>
      <p class="hint" style="padding:12px 16px 4px">${esc(t('ws.migrate.body'))}</p>
      ${found ? `
        <button class="check ${ui.migSettings !== false ? 'on' : ''}" data-mig="settings"><span class="box">${icon('check')}</span>${esc(t('ws.migrate.settings'))}</button>
        <div class="mig-list mono">${Object.entries(mig.data.patch).map(([k, v]) => `${esc(k)} = ${esc(JSON.stringify(v))}`).join('<br>')}</div>
        <button class="check ${ui.migWallpapers !== false ? 'on' : ''}" data-mig="wallpapers" ${mig.data.wallpapers.some((w) => w.id) ? '' : 'disabled'}><span class="box">${icon('check')}</span>${esc(t('ws.migrate.wallpapers', { n: mig.data.wallpapers.filter((w) => w.id).length }))}</button>
        <div class="mig-list">${mig.data.wallpapers.map((w) => { const it = w.id && item(w.id); return `${esc(displayLabel({ index: w.monitor + 1 }))}: ${esc(it ? it.title : w.file)}`; }).join('<br>')}</div>
        <div style="padding:12px 16px 16px"><button class="btn primary" data-action="weMigrate">${icon('migrate')}${esc(t('ws.migrate.btn'))}</button></div>`
        : `<p class="hint" style="padding:8px 16px 16px">${esc(mig ? t('ws.migrate.none') : '…')}</p>`}
    </div>
    ${(we.dirs || []).length ? `<div class="group"><div class="group-head">${icon('folder')}<h2>${esc(t('ws.dirs'))}</h2></div>${we.dirs.map((d) => `<div class="row"><span class="path">${esc(d)}</span></div>`).join('')}</div>` : ''}
  </div>`;
  if (!ui.migration) {
    ui.migration = { loading: true };
    api.weMigrationPreview().then((data) => { ui.migration = { data, found: !!data }; if (ui.page === 'workshop') renderWorkshop(); }).catch(() => { ui.migration = { found: false }; });
  }
}

// ================================================================ upload

function renderUpload() {
  const u = ui.upload;
  const f = u.file;
  let previewInner = `${icon('upload')}<strong>${esc(t('up.drop'))}</strong><span class="types">${esc(t('up.types'))}</span>
    <div class="row" style="display:flex;gap:8px;margin-top:6px"><button class="btn" data-action="upPick">${esc(t('up.pickFile'))}</button><button class="btn ghost" data-action="upPickFolder">${esc(t('up.pickFolder'))}</button></div>`;
  if (f && !f.dir) {
    const ext = f.name.toLowerCase().split('.').pop();
    if (['mp4', 'webm', 'mkv', 'mov', 'm4v', 'ogv'].includes(ext)) previewInner = `<video src="${esc(f.url)}" autoplay loop muted playsinline></video>`;
    else if (['html', 'htm'].includes(ext)) previewInner = `<iframe src="${esc(f.url)}" sandbox="allow-scripts"></iframe>`;
    else previewInner = `<img src="${esc(f.url)}" alt="">`;
  }
  $('#page').innerHTML = `<div class="content" style="max-width:1000px">
    <div class="up">
      <div>
        <div class="dropzone" id="upDrop">${previewInner}</div>
        ${f ? `<div class="up-file">${icon(f.dir ? 'folder' : 'film')}<span class="name">${esc(f.name)}</span><span class="hint">${esc(fmtSize(f.size))}</span><button class="btn ghost" data-action="upPick">${esc(t('up.change'))}</button></div>` : ''}
        <p class="hint" style="margin-top:12px">${esc(t('up.note'))}</p>
      </div>
      <div class="form">
        <label class="f"><span>${esc(t('up.field.title'))}</span><input class="field" id="upTitle" maxlength="120" value="${esc(u.title)}"></label>
        <label class="f"><span>${esc(t('up.field.description'))}</span><textarea class="field" id="upDesc" maxlength="4000">${esc(u.description)}</textarea></label>
        <label class="f"><span>${esc(t('up.field.tags'))} · <span class="hint">${esc(t('up.tagsHint'))}</span></span><input class="field" id="upTags" value="${esc(u.tags)}"></label>
        <div class="two">
          <label class="f"><span>${esc(t('up.field.rating'))}</span><select id="upRating">${['everyone', 'questionable', 'mature'].map((r) => `<option value="${r}" ${u.rating === r ? 'selected' : ''}>${esc(t('rating.' + r))}</option>`).join('')}</select></label>
          <label class="f"><span>${esc(t('up.field.author'))}</span><input class="field" id="upAuthor" maxlength="80" value="${esc(u.author)}"></label>
        </div>
        <div class="f" style="display:flex;flex-direction:column;gap:6px"><span class="hint">${esc(t('up.field.thumb'))}</span>
          <div class="thumb-pick"><span class="th" ${u.thumb ? `style="background-image:url('${esc(u.thumb.url)}')"` : ''}></span>
            <div class="seg"><button class="${u.thumb ? '' : 'on'}" data-action="upThumbAuto">${esc(t('up.thumbAuto'))}</button><button class="${u.thumb ? 'on' : ''}" data-action="upThumbPick">${esc(t('up.thumbPick'))}</button></div></div>
        </div>
        <button class="btn primary big" data-action="upSubmit" ${f ? '' : 'disabled'}>${icon('upload')}${esc(t('up.submit'))}</button>
      </div>
    </div>
  </div>`;
}

// ================================================================ themes / customize / settings

function renderThemes() {
  const s = S.settings;
  $('#page').innerHTML = `<div class="content">
    <div class="group"><div class="themes">${Object.entries(THEMES).map(([k, [bg, rail, panel, line]]) => `
      <button class="theme-card ${s.theme === k ? 'on' : ''}" data-theme-pick="${k}" style="--m-bg:${bg};--m-rail:${rail};--m-panel:${panel};--m-line:${line}">
        <span class="mock"><span class="r"><i></i><i></i><i></i><i></i></span><span class="m"><i></i><i></i><i></i><i></i><i></i><i></i></span></span>
        <span class="name">${s.theme === k ? icon('check') : ''}${esc(t('theme.' + k))}</span>
      </button>`).join('')}</div></div>
    <div class="group">
      <div class="group-head">${icon('palette')}<h2>${esc(t('th.accent'))}</h2></div>
      <div class="row"><div class="swatches">${ACCENTS.map((c) => `<button class="swatch ${s.accent === c ? 'on' : ''}" data-accent="${c}" style="background:${c}" title="${c}"></button>`).join('')}</div>
        <label style="display:flex;align-items:center;gap:8px;color:var(--text-2)">${esc(t('th.custom'))}<input type="color" id="accentCustom" value="${esc(s.accent)}"></label></div>
    </div>
  </div>`;
}

function rowSelect(id, label, sub, options, value) {
  return `<div class="row"><div class="what"><strong>${esc(label)}</strong>${sub ? `<span>${esc(sub)}</span>` : ''}</div>
    <select data-set="${id}">${options.map(([v, l]) => `<option value="${esc(v)}" ${String(value) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>`;
}
function rowSwitch(id, label, sub, on) {
  return `<div class="row"><div class="what"><strong>${esc(label)}</strong>${sub ? `<span>${esc(sub)}</span>` : ''}</div>
    <button class="switch ${on ? 'on' : ''}" data-toggle="${id}" role="switch" aria-checked="${!!on}"></button></div>`;
}
function rowSeg(id, label, sub, options, value) {
  return `<div class="row"><div class="what"><strong>${esc(label)}</strong>${sub ? `<span>${esc(sub)}</span>` : ''}</div>
    <div class="seg">${options.map(([v, l]) => `<button class="${String(value) === String(v) ? 'on' : ''}" data-seg="${id}" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div></div>`;
}

function renderCustomize() {
  const s = S.settings;
  $('#page').innerHTML = `<div class="content">
    <div class="group">
      ${rowSelect('language', t('cu.language'), '', [['auto', t('cu.languageAuto')], ...LuminaI18n.LANGUAGES], s.language)}
      ${rowSeg('uiScale', t('cu.scale'), '', [['0.9', '90%'], ['1', '100%'], ['1.1', '110%'], ['1.25', '125%']], s.uiScale)}
      ${rowSeg('density', t('cu.density'), '', [['compact', t('density.compact')], ['comfortable', t('density.comfortable')]], s.density)}
      ${rowSeg('radius', t('cu.radius'), '', [['sharp', t('radius.sharp')], ['soft', t('radius.soft')], ['round', t('radius.round')]], s.radius)}
      ${rowSeg('gridSize', t('cu.grid'), '', [['1', 'S'], ['2', 'M'], ['3', 'L']], s.gridSize)}
      ${rowSwitch('showCardTitles', t('cu.titles'), '', s.showCardTitles !== false)}
      ${rowSeg('animatedThumbs', t('cu.thumbs'), '', [['always', t('thumbs.always')], ['hover', t('thumbs.hover')], ['never', t('thumbs.never')]], s.animatedThumbs)}
      ${S.glass ? rowSwitch('transparency', t('cu.glass'), t('cu.glassHint'), s.transparency !== false) : ''}
      ${rowSwitch('reduceMotion', t('cu.motion'), '', s.reduceMotion)}
      ${rowSwitch('applyOnClick', t('cu.applyOnClick'), t('cu.applyOnClickHint'), s.applyOnClick !== false)}
    </div>
  </div>`;
}

function renderSettings() {
  const s = S.settings;
  const beh = [['keep', t('beh.keep')], ['mute', t('beh.mute')], ['pause', t('beh.pause')]];
  $('#page').innerHTML = `<div class="content">
    <div class="group"><div class="group-head">${icon('play')}<h2>${esc(t('st.playback'))}</h2></div>
      ${rowSelect('onFocused', t('st.focused'), '', beh, s.onFocused)}
      ${rowSelect('onMaximized', t('st.maximized'), '', beh, s.onMaximized)}
      ${rowSelect('onFullscreen', t('st.fullscreen'), '', beh, s.onFullscreen)}
      ${rowSelect('onBattery', t('st.battery'), '', beh, s.onBattery)}
    </div>
    <div class="group"><div class="group-head">${icon('sliders')}<h2>${esc(t('st.performance'))}</h2></div>
      ${rowSelect('fps', t('st.fps'), '', FPS_OPTIONS.map((v) => [v, v ? `${v} FPS` : t('fps.monitor')]), s.fps)}
      ${rowSelect('quality', t('st.quality'), '', ['low', 'medium', 'high', 'ultra'].map((v) => [v, t('q.' + v)]), s.quality)}
      ${rowSwitch('adaptive', t('st.adaptive'), t('st.adaptiveHint'), s.adaptive !== false)}
      ${rowSelect('priority', t('st.priority'), '', [['below', t('pri.below')], ['normal', t('pri.normal')]], s.priority)}
    </div>
    <div class="group"><div class="group-head">${icon('volume')}<h2>${esc(t('st.audio'))}</h2></div>
      <div class="row"><div class="what"><strong>${esc(t('st.master'))}</strong></div><input type="range" id="masterVolume2" min="0" max="100" value="${s.masterVolume}" style="width:200px"></div>
    </div>
    <div class="group"><div class="group-head">${icon('monitor')}<h2>${esc(t('st.windows'))}</h2></div>
      ${rowSwitch('startWithWindows', t('st.startup'), t('st.startupHint'), s.startWithWindows)}
      ${rowSwitch('replaceWindowsWallpaper', t('st.replace'), t('st.replaceHint'), s.replaceWindowsWallpaper)}
    </div>
    <div class="group"><div class="group-head">${icon('folder')}<h2>${esc(t('st.library'))}</h2></div>
      <div class="row"><div class="what"><strong>${esc(t('st.libraryPath'))}</strong><span class="path">${esc(S.libraryPath)}</span></div><button class="btn" data-action="openLibrary">${icon('folder')}${esc(t('common.folder'))}</button></div>
      ${rowSwitch('weEnabled', t('st.weShow'), '', S.we.enabled)}
    </div>
    <div class="group"><div class="group-head">${icon('info')}<h2>${esc(t('st.about'))}</h2></div>
      <div class="row"><div class="what"><strong>Lumina Wallpaper</strong><span>${esc(t('st.version', { v: S.version }))} · ${esc(t('st.creator', { name: CREATOR }))}</span></div><button class="btn" data-action="showTerms">${icon('shield')}${esc(t('st.terms'))}</button></div>
      <div class="row"><div class="what"><strong>${esc(t('st.quit'))}</strong></div><button class="btn danger" data-action="quit">${icon('power')}${esc(t('st.quit'))}</button></div>
    </div>
  </div>`;
  for (const r of document.querySelectorAll('#page input[type="range"]')) fillRange(r);
}

// ================================================================ onboarding (first run)

function renderOnboarding() {
  const box = $('#onboard');
  const need = (S.settings.termsAccepted || 0) < S.termsVersion;
  if (!need && !ui.onb.migrateOffer) { box.hidden = true; return; }
  box.hidden = false;
  const step = ui.onb.migrateOffer ? 3 : ui.onb.step;
  const side = `<div class="onb-side">
    <div class="brand"><span class="brand-mark"><svg viewBox="0 0 20 20"><rect x="2" y="5" width="12" height="12" rx="2"/><rect x="6" y="2" width="12" height="12" rx="2"/></svg></span><span class="brand-name">Lumina</span></div>
    <h1>${esc(t('onb.welcome'))}</h1>
    <p>${esc(t('onb.lead'))}</p>
    <p>${esc(t('onb.about'))}</p>
    <div class="creator"><span class="label">${esc(t('onb.creator'))}</span><strong>${esc(CREATOR)}</strong></div>
  </div>`;
  const steps = `<div class="onb-steps">${[1, 2, 3].map((n) => `<i class="${n <= step ? 'on' : ''}"></i>`).join('')}</div>`;
  let main;
  if (step === 1) {
    main = `<div class="onb-main">
      <h2>${esc(t('onb.language'))}</h2>
      <div class="group" style="margin:0">${[['auto', t('cu.languageAuto')], ...LuminaI18n.LANGUAGES].map(([v, l]) => `<button class="check ${S.settings.language === v ? 'on' : ''}" data-onb-lang="${v}"><span class="box">${icon('check')}</span>${esc(l)}</button>`).join('')}</div>
      <div style="flex:1"></div>
      <div class="onb-foot">${steps}<span class="spacer"></span><button class="btn primary big" data-action="onbNext">${esc(t('common.continue'))}</button></div>
    </div>`;
  } else if (step === 2) {
    main = `<div class="onb-main">
      <h2>${esc(t('onb.termsTitle'))}</h2>
      <div class="onb-terms">${esc(t('onb.terms'))}</div>
      <button class="check ${ui.onb.accepted ? 'on' : ''}" data-action="onbToggle" style="padding-left:0"><span class="box">${icon('check')}</span>${esc(t('onb.accept'))}</button>
      <div class="onb-foot">${steps}<span class="spacer"></span><button class="btn" data-action="onbBack">${esc(t('common.back'))}</button><button class="btn primary big" data-action="onbAccept" ${ui.onb.accepted ? '' : 'disabled'}>${esc(t('onb.acceptBtn'))}</button></div>
    </div>`;
  } else {
    main = `<div class="onb-main">
      <h2>${esc(t('onb.migrateTitle'))}</h2>
      <p class="hint" style="font-size:13px">${esc(t('onb.migrateBody'))}</p>
      <div style="flex:1"></div>
      <div class="onb-foot">${steps}<span class="spacer"></span><button class="btn" data-action="onbFinish">${esc(t('onb.skip'))}</button><button class="btn primary big" data-action="onbMigrate">${icon('migrate')}${esc(t('ws.migrate.btn'))}</button></div>
    </div>`;
  }
  box.innerHTML = side + main;
}

// ================================================================ popovers & modals

function openDisplayPopover() {
  const pop = $('#displayPopover');
  const btn = $('#displayPicker').getBoundingClientRect();
  const ds = S.displays;
  const minX = Math.min(...ds.map((d) => d.bounds.x)); const minY = Math.min(...ds.map((d) => d.bounds.y));
  const maxX = Math.max(...ds.map((d) => d.bounds.x + d.bounds.width)); const maxY = Math.max(...ds.map((d) => d.bounds.y + d.bounds.height));
  const W = 292; const H = 130;
  const sc = Math.min(W / (maxX - minX), H / (maxY - minY)) * 0.92;
  const ox = (W - (maxX - minX) * sc) / 2; const oy = (H - (maxY - minY) * sc) / 2;
  pop.innerHTML = `<h3>${esc(t('display.title'))}</h3><p>${esc(t('display.body'))}</p>
    <div class="display-map">${ds.map((d) => {
      const cur = item(S.assignments[d.id]);
      const bg = cur && cur.previewUrl ? `background-image:url('${esc(cur.previewUrl)}');` : '';
      return `<button class="display-tile ${d.id === ui.display ? 'on' : ''}" data-display="${d.id}" style="left:${ox + (d.bounds.x - minX) * sc}px;top:${oy + (d.bounds.y - minY) * sc}px;width:${d.bounds.width * sc - 4}px;height:${d.bounds.height * sc - 4}px;${bg}">${d.index}</button>`;
    }).join('')}</div>
    ${ds.map((d) => { const cur = item(S.assignments[d.id]); return `<button class="display-row ${d.id === ui.display ? 'on' : ''}" data-display="${d.id}"><span class="num">${d.index}</span><span>${esc(displayLabel(d))}${d.primary ? ` (${esc(t('display.primary'))})` : ''} · ${d.resolution}<span class="sub">${cur ? esc(cur.title) : esc(t('display.none'))}</span></span></button>`; }).join('')}`;
  pop.style.top = `${btn.bottom + 6}px`;
  pop.style.left = `${Math.max(10, btn.right - 320)}px`;
  pop.hidden = false;
}

function openContextMenu(id, x, y) {
  const i = item(id);
  if (!i) return;
  const d = displayById(ui.display);
  const m = $('#ctxmenu');
  m.innerHTML = `<button data-ctx="applyHere">${icon('monitor')}${esc(t('ctx.apply', { monitor: displayLabel(d) }))}</button>
    ${S.displays.length > 1 ? `<button data-ctx="applyAll">${icon('layers')}${esc(t('ctx.applyAll'))}</button>` : ''}
    <hr><button data-ctx="reveal">${icon('folder')}${esc(t('ctx.folder'))}</button>
    ${i.source === 'we' ? (i.workshopId ? `<button data-ctx="workshop">${icon('steam')}${esc(t('ctx.workshop'))}</button>` : '') : `<button data-ctx="regen">${icon('refresh')}${esc(t('ctx.thumb'))}</button><hr><button data-ctx="delete" class="danger">${icon('trash')}${esc(t('ctx.delete'))}</button>`}`;
  m.dataset.id = id;
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  m.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
}

function closePopovers() { $('#displayPopover').hidden = true; $('#ctxmenu').hidden = true; }

function openModal(html, cls = '') {
  const m = $('#modal');
  m.innerHTML = `<div class="modal ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  m.hidden = false;
  (m.querySelector('[data-autofocus]') || m.querySelector('button'))?.focus();
}
function closeModal() { const m = $('#modal'); m.hidden = true; m.innerHTML = ''; }

// ================================================================ actions

function reportImport(r) {
  if (!r) return;
  if (r.imported.length) { ui.selected = r.imported[r.imported.length - 1]; ui.page = 'library'; toast(t('toast.imported', { n: r.imported.length })); }
  for (const e of r.errors) toast(e, 'error');
}

async function pickUploadFile(kind) {
  const f = await run(() => api.pickFile(kind));
  if (!f) return;
  ui.upload.file = f;
  if (!ui.upload.title) ui.upload.title = f.name.replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ').trim();
  renderUpload();
}

function readUploadForm() {
  const u = ui.upload;
  for (const [k, id] of [['title', 'upTitle'], ['description', 'upDesc'], ['tags', 'upTags'], ['rating', 'upRating'], ['author', 'upAuthor']]) { const el = $('#' + id); if (el) u[k] = el.value; }
}

const actions = {
  import: async () => reportImport(await run(() => api.importFiles())),
  importFolder: async () => reportImport(await run(() => api.importFolder())),
  openLibrary: () => run(() => api.openLibrary()),
  clearFilters: () => { Object.assign(ui, { query: '', type: 'all', source: 'all', tag: null, inUseOnly: false }); $('#search').value = ''; renderLibrary(); },
  toggleSide: () => { store.set('lumina.side', sideMode() === 'mini' ? 'full' : 'mini'); applySide(); },
  hidePromo: () => { store.set('lumina.promo', 'hidden'); renderStatus(); },
  toggleInUse: () => { ui.inUseOnly = !ui.inUseOnly; renderToolbar(); renderGrid(); },
  applyHere: (id = ui.selected) => run(() => api.apply(id, ui.display)),
  applyAll: (id = ui.selected) => run(() => api.apply(id, 'all'), t('toast.appliedAll')),
  clearHere: () => run(() => api.clear(ui.display)),
  reveal: (id = ui.selected) => run(() => api.reveal(id)),
  regen: (id = ui.selected) => run(() => api.regenPreview(id), t('toast.thumb')),
  workshop: (id = ui.selected) => { const i = item(id); return run(() => api.weWorkshop(i && i.workshopId)); },
  delete: (id = ui.selected) => {
    const i = item(id);
    if (!i) return;
    const using = displaysUsing(id);
    openModal(`<div class="modal-head"><h2>${esc(t('confirm.delete.title'))}</h2></div>
      <div class="modal-body">${esc(t('confirm.delete.body', { title: i.title }))}${using.length ? ' ' + esc(t('confirm.delete.inUse', { list: using.map(displayLabel).join(', ') })) : ''}</div>
      <div class="modal-foot"><button class="btn" data-modal="cancel" data-autofocus>${esc(t('common.cancel'))}</button><button class="btn danger" data-modal="confirmDelete" data-id="${id}">${icon('trash')}${esc(t('common.delete'))}</button></div>`, 'small');
  },
  togglePause: () => set({ paused: !S.settings.paused }),
  toggleMute: () => set({ muted: !S.settings.muted }),
  ok: async () => {
    // Without "switch on click", OK applies the selection first (like WE's OK).
    const d = ui.display;
    if (ui.selected && S.settings.applyOnClick === false && S.assignments[d] !== ui.selected) await run(() => api.apply(ui.selected, d));
    ui.opened = null;
    api.ok();
  },
  cancel: async () => {
    const before = ui.opened || {};
    for (const d of S.displays) {
      const prev = before[d.id];
      if (S.assignments[d.id] === prev) continue;
      if (prev && item(prev)) await run(() => api.apply(prev, d.id)); else await run(() => api.clear(d.id));
    }
    api.ok();
  },
  openWorkshop: () => run(() => api.weWorkshop(null)),
  weRescan: async () => { const n = await run(() => api.weRescan()); if (n != null) toast(t('toast.rescan', { n })); ui.migration = null; },
  weAddFolder: async () => { const r = await run(() => api.weAddFolder()); if (r) toast(t('toast.folder')); },
  weMigrate: async () => {
    const r = await run(() => api.weMigrate({ settings: ui.migSettings !== false, wallpapers: ui.migWallpapers !== false }));
    if (r) toast(t('ws.migrate.done', { s: r.settings, w: r.wallpapers }));
  },
  weReset: () => {
    const i = item(ui.selected);
    if (!i) return;
    S.props[i.id] = { ...propsOf(i.id), we: {} };
    run(() => api.setProps(i.id, { we: {} }));
    postWeProps(i, weCurrent(i));
    renderInspector();
  },
  upPick: () => pickUploadFile('file'),
  upPickFolder: () => pickUploadFile('folder'),
  upThumbAuto: () => { readUploadForm(); ui.upload.thumb = null; renderUpload(); },
  upThumbPick: async () => { readUploadForm(); const f = await run(() => api.pickFile('image')); if (f) { ui.upload.thumb = f; renderUpload(); } },
  upSubmit: async () => {
    readUploadForm();
    const u = ui.upload;
    if (!u.file) { toast(t('up.needFile'), 'error'); return; }
    const id = await run(() => api.create({
      src: u.file.path, title: u.title, description: u.description, rating: u.rating, author: u.author,
      tags: u.tags.split(',').map((x) => x.trim()).filter(Boolean), preview: u.thumb ? u.thumb.path : null,
    }));
    if (!id) return;
    toast(t('up.done'));
    ui.upload = { file: null, thumb: null, title: '', description: '', tags: '', rating: 'everyone', author: u.author };
    ui.selected = id;
    ui.page = 'library';
    renderAll();
  },
  showTerms: () => openModal(`<div class="modal-head"><h2>${esc(t('onb.termsTitle'))}</h2><button class="icon-btn" data-modal="cancel">${icon('x')}</button></div><div class="modal-body">${esc(t('onb.terms'))}</div><div class="modal-foot"><button class="btn primary" data-modal="cancel">${esc(t('common.close'))}</button></div>`),
  quit: () => api.win.quit(),
  onbNext: () => { ui.onb.step = 2; renderOnboarding(); },
  onbBack: () => { ui.onb.step = 1; renderOnboarding(); },
  onbToggle: () => { ui.onb.accepted = !ui.onb.accepted; renderOnboarding(); },
  onbAccept: async () => {
    if (!ui.onb.accepted) return;
    ui.onb.migrateOffer = !!(S.we && S.we.found);
    await run(() => api.acceptTerms());
  },
  onbFinish: () => { ui.onb.migrateOffer = false; renderOnboarding(); },
  onbMigrate: async () => {
    const r = await run(() => api.weMigrate({ settings: true, wallpapers: true }));
    if (r) toast(t('ws.migrate.done', { s: r.settings, w: r.wallpapers }));
    ui.onb.migrateOffer = false;
    renderOnboarding();
  },
};

function selectCard(id) {
  ui.selected = id;
  markSelection();
  renderInspector();
  // WE-style: clicking switches the wallpaper right away (OK closes, Cancel reverts).
  if (S.settings.applyOnClick !== false && S.assignments[ui.display] !== id) run(() => api.apply(id, ui.display));
}

let propTimer = null;
function setProp(id, patch, debounce) {
  S.props[id] = { ...propsOf(id), ...patch };
  const v = $('.preview video');
  if (v && patch.rate) v.playbackRate = patch.rate;
  const media = $('.preview video, .preview img');
  if (media && patch.fit) media.style.objectFit = patch.fit === 'center' ? 'none' : patch.fit;
  clearTimeout(propTimer);
  const send = () => run(() => api.setProps(id, S.props[id]));
  if (debounce) propTimer = setTimeout(send, 120); else send();
}

function postWeProps(i, values) {
  const frame = $('.preview iframe');
  if (!frame || i.type !== 'web') return;
  const payload = {};
  // Same order as WE (sorted by name).
  const defs = (i.weProps || []).slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const d of defs) if (d.type !== 'text') payload[d.name] = { value: values[d.name], type: d.type };
  try { frame.contentWindow.postMessage({ lumina: 'we-props', props: payload }, '*'); } catch { /* not ready */ }
}

let weTimer = null;
function setWeProp(i, name, value, immediate) {
  const next = { ...weCurrent(i), [name]: value };
  S.props[i.id] = { ...propsOf(i.id), we: next };
  postWeProps(i, next);
  clearTimeout(weTimer);
  const send = () => run(() => api.setProps(i.id, { we: next }));
  if (immediate) send(); else weTimer = setTimeout(send, i.type === 'scene' ? 400 : 120);
}

function weValueFrom(el, def) {
  if (el.dataset.kind === 'color') return fromHex(el.value);
  if (def && def.type === 'slider') return Number(el.value);
  if (def && def.type === 'combo') { const o = (def.options || []).find((x) => String(x.value) === el.value); return o ? o.value : el.value; }
  return el.value;
}

// ================================================================ events

function bind() {
  hydrateIcons();
  document.addEventListener('click', (e) => {
    const tg = e.target;
    if (!tg.closest('#displayPopover') && !tg.closest('#displayPicker')) $('#displayPopover').hidden = true;
    if (!tg.closest('#ctxmenu')) $('#ctxmenu').hidden = true;

    // The compact sidebar has no room for the search field: clicking its icon opens the sidebar.
    if (tg.closest('#sideSearch') && $('#app').dataset.side === 'mini') { store.set('lumina.side', 'full'); applySide(); $('#search').focus(); return; }
    const nav = tg.closest('[data-nav]');
    if (nav) { ui.page = nav.dataset.nav; renderRail(); renderPage(); return; }
    const act = tg.closest('[data-action]');
    if (act && actions[act.dataset.action]) { actions[act.dataset.action](); return; }
    const win = tg.closest('[data-win]');
    if (win) { api.win[win.dataset.win](); return; }
    const card = tg.closest('.card');
    if (card) { selectCard(card.dataset.id); return; }
    const type = tg.closest('[data-type]');
    if (type) { ui.type = type.dataset.type; renderToolbar(); renderGrid(); return; }
    const tag = tg.closest('[data-tag]');
    if (tag) { ui.tag = ui.tag === tag.dataset.tag ? null : tag.dataset.tag; renderToolbar(); renderGrid(); return; }
    const disp = tg.closest('[data-display]');
    if (disp) { ui.display = disp.dataset.display; ui.selected = S.assignments[ui.display] || ui.selected; $('#displayPopover').hidden = true; renderAll(); return; }
    if (tg.closest('#displayPicker')) { if ($('#displayPopover').hidden) openDisplayPopover(); else $('#displayPopover').hidden = true; return; }
    const fit = tg.closest('[data-fit]');
    if (fit) { setProp(ui.selected, { fit: fit.dataset.fit }); for (const b of fit.parentElement.children) b.classList.toggle('on', b === fit); return; }
    const pt = tg.closest('[data-prop-toggle]');
    if (pt) { const k = pt.dataset.propToggle; const v = !propsOf(ui.selected)[k]; pt.classList.toggle('on', v); setProp(ui.selected, { [k]: v }); return; }
    const wt = tg.closest('[data-weprop-toggle]');
    if (wt) { const i = item(ui.selected); const n = wt.dataset.wepropToggle; const v = !weCurrent(i)[n]; wt.classList.toggle('on', v); setWeProp(i, n, v, true); return; }
    const rm = tg.closest('[data-remove-tag]');
    if (rm) { const i = item(ui.selected); run(() => api.update(i.id, { tags: i.tags.filter((x) => x !== rm.dataset.removeTag) })); return; }
    const ctx = tg.closest('[data-ctx]');
    if (ctx) { const id = $('#ctxmenu').dataset.id; $('#ctxmenu').hidden = true; actions[ctx.dataset.ctx](id); return; }
    if (tg.id === 'modal') { closeModal(); return; }
    const m = tg.closest('[data-modal]');
    if (m) {
      if (m.dataset.modal === 'confirmDelete') { const id = m.dataset.id; closeModal(); if (ui.selected === id) ui.selected = null; run(() => api.remove(id), t('toast.deleted')); } else closeModal();
      return;
    }
    const toggle = tg.closest('[data-toggle]');
    if (toggle) { const k = toggle.dataset.toggle; const cur = k === 'weEnabled' ? S.we.enabled : S.settings[k]; const v = ['showCardTitles', 'applyOnClick', 'adaptive', 'transparency'].includes(k) ? cur === false : !cur; toggle.classList.toggle('on', v); set({ [k]: v }); return; }
    const seg = tg.closest('[data-seg]');
    if (seg) { const k = seg.dataset.seg; const raw = seg.dataset.v; const v = ['uiScale', 'gridSize'].includes(k) ? Number(raw) : raw; for (const b of seg.parentElement.children) b.classList.toggle('on', b === seg); set({ [k]: v }); return; }
    const th = tg.closest('[data-theme-pick]');
    if (th) { set({ theme: th.dataset.themePick }); return; }
    const acc = tg.closest('[data-accent]');
    if (acc) { set({ accent: acc.dataset.accent }); return; }
    const mig = tg.closest('[data-mig]');
    if (mig && !mig.disabled) { const k = mig.dataset.mig === 'settings' ? 'migSettings' : 'migWallpapers'; ui[k] = ui[k] === false; renderWorkshop(); return; }
    const ol = tg.closest('[data-onb-lang]');
    if (ol) { set({ language: ol.dataset.onbLang }); return; }
  });

  document.addEventListener('dblclick', (e) => {
    const card = e.target.closest('.card');
    if (card) { actions.applyHere(card.dataset.id); }
  });

  document.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    e.preventDefault();
    ui.selected = card.dataset.id;
    markSelection();
    renderInspector();
    openContextMenu(card.dataset.id, e.clientX, e.clientY);
  });

  // Animated thumbnails on hover.
  document.addEventListener('mouseover', (e) => {
    const card = e.target.closest('.card');
    if (!card || S.settings.animatedThumbs !== 'hover') return;
    const img = card.querySelector('img[data-gif]');
    if (img && !img.dataset.live) { img.dataset.live = '1'; img.dataset.still = img.src; img.src = img.dataset.gif; }
  });
  document.addEventListener('mouseout', (e) => {
    const card = e.target.closest('.card');
    if (!card || (e.relatedTarget && card.contains(e.relatedTarget))) return;
    const img = card.querySelector('img[data-gif][data-live]');
    if (img) { delete img.dataset.live; if (img.dataset.still) img.src = img.dataset.still; }
  });

  document.addEventListener('change', (e) => {
    const tg = e.target;
    if (tg.dataset.set) {
      const k = tg.dataset.set;
      set({ [k]: k === 'fps' ? Number(tg.value) : tg.value });
    }
    if (tg.id === 'sort') set({ sort: tg.value });
    if (tg.id === 'sourceSel') { ui.source = tg.value; renderGrid(); }
    if (tg.id === 'masterVolume' || tg.id === 'masterVolume2') set({ masterVolume: Number(tg.value) });
    if (tg.id === 'accentCustom') set({ accent: tg.value });
    if (tg.id === 'titleInput') { const v = tg.value.trim(); if (v && v !== item(ui.selected)?.title) run(() => api.update(ui.selected, { title: v })); }
    if (tg.dataset.weprop && tg.type !== 'range') { const i = item(ui.selected); const def = (i.weProps || []).find((d) => d.name === tg.dataset.weprop); setWeProp(i, tg.dataset.weprop, weValueFrom(tg, def), true); }
  });

  document.addEventListener('input', (e) => {
    const tg = e.target;
    if (tg.type === 'range') fillRange(tg);
    if (tg.id === 'search') {
      ui.query = tg.value;
      if (ui.page === 'library') renderGrid(); else { ui.page = 'library'; renderRail(); renderPage(); }
    }
    if (tg.id === 'pVolume') { $('#pVolumeVal').textContent = `${tg.value}%`; setProp(ui.selected, { volume: Number(tg.value) }, true); }
    if (tg.id === 'pRate') { $('#pRateVal').textContent = `${Number(tg.value).toFixed(2)}×`; setProp(ui.selected, { rate: Number(tg.value) }, true); }
    if (tg.dataset.weprop && (tg.type === 'range' || tg.type === 'color')) {
      const i = item(ui.selected);
      const def = (i.weProps || []).find((d) => d.name === tg.dataset.weprop);
      if (tg.type === 'range' && tg.nextElementSibling) tg.nextElementSibling.textContent = tg.value;
      setWeProp(i, tg.dataset.weprop, weValueFrom(tg, def), false);
    }
    if (tg.id === 'accentCustom') document.documentElement.style.setProperty('--accent', tg.value);
  });

  document.addEventListener('keydown', (e) => {
    const tg = e.target;
    if (tg.id === 'titleInput' && e.key === 'Enter') { tg.blur(); return; }
    if (tg.id === 'titleInput' && e.key === 'Escape') { tg.value = item(ui.selected)?.title || ''; tg.blur(); return; }
    if (tg.id === 'tagInput' && e.key === 'Enter') {
      const v = tg.value.trim().toLowerCase();
      const i = item(ui.selected);
      if (v && i && !i.tags.includes(v)) run(() => api.update(i.id, { tags: [...i.tags, v] }));
      tg.value = '';
      return;
    }
    if (e.key === 'Escape') { closePopovers(); closeModal(); return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      if ($('#app').dataset.side === 'mini') { store.set('lumina.side', 'full'); applySide(); }
      if (ui.page !== 'library') { ui.page = 'library'; renderRail(); renderPage(); }
      $('#search').focus();
      $('#search').select();
      return;
    }
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tg.tagName) || !$('#modal').hidden || !$('#onboard').hidden) return;
    if (ui.page !== 'library') return;
    if (e.key === 'Delete' && ui.selected && item(ui.selected)?.source !== 'we') actions.delete();
    if (e.key === 'Enter' && ui.selected) actions.applyHere();
  });

  // Don't rebuild the inspector under the user's pointer (it would cancel a slider drag).
  document.addEventListener('pointerdown', (e) => { if (e.target.closest('#inspector input, #inspector select')) ui.interacting = true; });
  window.addEventListener('pointerup', () => {
    if (!ui.interacting) return;
    ui.interacting = false;
    if (ui.pendingInspector) { ui.pendingInspector = false; setTimeout(renderInspector, 150); }
  });

  // Drag & drop: import into the library, or fill the upload form.
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; if (ui.page === 'upload') $('#upDrop')?.classList.add('over'); else $('#dropOverlay').hidden = false; });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) { $('#dropOverlay').hidden = true; $('#upDrop')?.classList.remove('over'); } });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    $('#dropOverlay').hidden = true;
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    if (ui.page === 'upload') {
      const p = paths[0];
      const name = p.split(/[\\/]/).pop();
      ui.upload.file = { path: p, name, url: 'file:///' + p.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:'), size: e.dataTransfer.files[0].size, dir: !/\.[a-z0-9]+$/i.test(name) };
      if (!ui.upload.title) ui.upload.title = name.replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ').trim();
      renderUpload();
      return;
    }
    reportImport(await run(() => api.importFiles(paths)));
  });

  api.onState((s) => {
    const first = !S;
    S = s;
    if (first || !ui.opened) ui.opened = { ...s.assignments };
    renderAll();
  });
  window.addEventListener('resize', () => { if (S) applySide(); });
  api.onMaximized((m) => { const b = $('[data-win="maximize"]'); if (b) b.innerHTML = icon(m ? 'restore' : 'square'); });
  api.onVisible((v) => { ui.visible = v; ui.previewKey = null; renderInspector(); });
}

(async function init() {
  bind();
  S = await api.getState();
  ui.opened = { ...S.assignments };
  renderAll();
})();
