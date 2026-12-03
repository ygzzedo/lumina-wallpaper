// Wallpaper Engine web API compatibility layer. Injected at the top of <head> of WE web wallpapers,
// before the page's own scripts. Provides:
//   - window.wallpaperPropertyListener calls: applyUserProperties / applyGeneralProperties / setPaused
//   - window.wallpaperRegisterAudioListener (fed with the PC's audio by the Lumina player)
//   - the media integration APIs (now-playing track and playback state from Windows)
//   - frame-rate cap and a real pause (requestAnimationFrame, CSS animations, media)
(function () {
  'use strict';
  if (window.__luminaShim) return;
  window.__luminaShim = true;
  const boot = window.__LUMINA_WE__ || { props: {} };
  const post = (msg) => { try { window.parent.postMessage(msg, '*'); } catch { /* standalone */ } };

  // ------------------------------------------------------------ frame control
  const nativeRaf = window.requestAnimationFrame.bind(window);
  let queue = new Map();
  let nextId = 1;
  let pending = 0;
  const ctl = { fps: 30, paused: false, held: [], heldMedia: [] };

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
  const clock = { last: 0 };
  function pump(ts) {
    pending = 0;
    if (ctl.paused) return;
    if (!pace(clock, ts, ctl.fps > 0 ? 1000 / ctl.fps : 0)) { pending = nativeRaf(pump); return; }
    const cbs = queue;
    queue = new Map();
    for (const cb of cbs.values()) {
      try { cb(ts); } catch (err) { console.error(err); }
    }
  }
  const schedule = () => { if (!pending && !ctl.paused && queue.size) pending = nativeRaf(pump); };
  window.requestAnimationFrame = function (cb) { const id = nextId++; queue.set(id, cb); schedule(); return id; };
  window.cancelAnimationFrame = function (id) { queue.delete(id); };

  // ------------------------------------------------------------ identical rewrites
  // Pages often rewrite an element's markup on every tick (audio visualizers 30 times a second, clocks)
  // with what it already shows. The browser rebuilds those nodes and repaints them, and under a
  // full-screen CSS or SVG filter each repaint runs the filter over the whole screen again. An innerHTML
  // write of the string last written to the element, while its markup is unchanged since, would rebuild
  // the same nodes: it is skipped. Always written: markup with state it does not describe (media, canvas,
  // frames, images, form fields, editable, custom or animated elements, children that scripts listen to
  // or observe), and every write on pages that watch the DOM with a MutationObserver.
  (function () {
    const html = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (!html || !html.get || !html.set) return;
    let watched = false;
    const held = new WeakSet();
    const addEv = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function () {
      if (this && this.nodeType === 1) held.add(this);
      return addEv.apply(this, arguments);
    };
    for (const O of [window.ResizeObserver, window.IntersectionObserver]) {
      if (!O) continue;
      const observe = O.prototype.observe;
      O.prototype.observe = function (target) {
        if (target && target.nodeType === 1) held.add(target);
        return observe.apply(this, arguments);
      };
    }
    if (window.MutationObserver) {
      const observe = MutationObserver.prototype.observe;
      MutationObserver.prototype.observe = function () { watched = true; return observe.apply(this, arguments); };
    }
    const stateful = /<(?:canvas|video|audio|iframe|frame|object|embed|input|textarea|select|img|picture|slot|marquee|animate|set|animateTransform|animateMotion|[a-z][a-z0-9]*-[\w.-]*)[\s/>]|contenteditable/i;
    const quiet = (el) => {
      if (el.getAnimations && el.getAnimations({ subtree: true }).some((a) => !a.effect || a.effect.target !== el)) return false;
      const all = el.getElementsByTagName('*');
      if (all.length > 512) return false;
      for (const n of all) if (held.has(n)) return false;
      return true;
    };
    // element -> [string last written, markup it produced (kept from its second write on, so strings
    // that change on every write cost nothing)]
    const last = new WeakMap();
    Object.defineProperty(Element.prototype, 'innerHTML', {
      configurable: true,
      enumerable: html.enumerable,
      get: html.get,
      set(v) {
        if (watched || typeof v !== 'string' || v.length > 16384 || stateful.test(v)) {
          last.delete(this);
          html.set.call(this, v);
          return;
        }
        const prev = last.get(this);
        const again = !!prev && prev[0] === v;
        if (again && prev[1] !== null && html.get.call(this) === prev[1] && quiet(this)) return;
        html.set.call(this, v);
        last.set(this, [v, again ? html.get.call(this) : null]);
      },
    });
  })();

  // ------------------------------------------------------------ WE API
  const audioListeners = [];
  window.wallpaperRegisterAudioListener = function (cb) {
    if (typeof cb !== 'function') return;
    audioListeners.push(cb);
    post({ lumina: 'we-audio-request' });
  };
  const noop = function () {};
  if (!window.wallpaperRequestRandomFileForProperty) window.wallpaperRequestRandomFileForProperty = noop;
  // Media widgets: the player forwards the Windows "now playing" session (title, artist, state).
  const media = { status: [], properties: [], playback: [], thumbnail: [], timeline: [] };
  let mediaNow = null;
  let mediaAsked = false;
  const fire = (list, arg) => { for (const cb of list) { try { cb(arg); } catch (err) { console.error(err); } } };
  const mediaProps = (m) => ({ title: m.title || '', artist: m.artist || '', subTitle: m.subTitle || '', albumTitle: m.albumTitle || '', albumArtist: m.albumArtist || '', genres: '', contentType: 'music' });
  for (const [name, key] of [['wallpaperRegisterMediaStatusListener', 'status'], ['wallpaperRegisterMediaPropertiesListener', 'properties'],
    ['wallpaperRegisterMediaThumbnailListener', 'thumbnail'], ['wallpaperRegisterMediaPlaybackListener', 'playback'], ['wallpaperRegisterMediaTimelineListener', 'timeline']]) {
    window[name] = function (cb) {
      if (typeof cb !== 'function') return;
      media[key].push(cb);
      if (!mediaAsked) { mediaAsked = true; post({ lumina: 'we-media-request' }); }
      if (mediaNow) {
        if (key === 'status') cb({ enabled: true });
        else if (key === 'properties') cb(mediaProps(mediaNow));
        else if (key === 'playback') cb({ state: mediaNow.state | 0 });
      }
    };
  }
  function onMedia(m) {
    const prev = mediaNow;
    mediaNow = m;
    if (!prev) fire(media.status, { enabled: true });
    if (!prev || ['title', 'artist', 'subTitle', 'albumTitle', 'albumArtist'].some((k) => (prev[k] || '') !== (m[k] || ''))) fire(media.properties, mediaProps(m));
    if (!prev || (prev.state | 0) !== (m.state | 0)) fire(media.playback, { state: m.state | 0 });
  }
  if (!window.wallpaperMediaIntegration) window.wallpaperMediaIntegration = { PLAYBACK_STOPPED: 0, PLAYBACK_PLAYING: 1, PLAYBACK_PAUSED: 2 };

  const listener = () => window.wallpaperPropertyListener || null;
  function call(fn, arg) {
    const l = listener();
    if (l && typeof l[fn] === 'function') {
      try { l[fn](arg); } catch (err) { console.error('[Lumina WE] ' + fn, err); }
      return true;
    }
    return false;
  }

  let props = boot.props || {};
  let delivered = false;
  function deliverProps() {
    if (call('applyUserProperties', props)) delivered = true;
  }

  function applyState(d) {
    ctl.fps = typeof d.fps === 'number' ? d.fps : ctl.fps;
    const media = [...document.querySelectorAll('video, audio')];
    for (const m of media) { m.muted = !!d.muted; if (typeof d.volume === 'number') m.volume = d.volume; }
    if (d.paused && !ctl.paused) {
      ctl.paused = true;
      ctl.held = document.getAnimations ? document.getAnimations().filter((a) => a.playState === 'running') : [];
      for (const a of ctl.held) a.pause();
      ctl.heldMedia = media.filter((m) => !m.paused);
      for (const m of ctl.heldMedia) m.pause();
      call('setPaused', true);
    } else if (!d.paused && ctl.paused) {
      ctl.paused = false;
      for (const a of ctl.held) { try { a.play(); } catch { /* gone */ } }
      for (const m of ctl.heldMedia) m.play().catch(() => {});
      ctl.held = [];
      ctl.heldMedia = [];
      call('setPaused', false);
      schedule();
    }
    call('applyGeneralProperties', { fps: ctl.fps || 60 });
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d !== 'object' || e.source !== window.parent) return;
    if (d.lumina === 'state') applyState(d);
    else if (d.lumina === 'we-props') { props = d.props || {}; deliverProps(); }
    else if (d.lumina === 'we-media' && d.data) onMedia(d.data);
    else if (d.lumina === 'we-audio') {
      if (ctl.paused) return;
      const arr = d.data;
      for (const cb of audioListeners) { try { cb(arr); } catch (err) { console.error(err); } }
    }
  });

  // WE delivers properties once the page has set up its listener; do the same, and retry
  // briefly for pages that assign wallpaperPropertyListener late.
  function initialDelivery(tries) {
    deliverProps();
    call('applyGeneralProperties', { fps: ctl.fps || 60 });
    if (!delivered && tries > 0) setTimeout(() => initialDelivery(tries - 1), 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => initialDelivery(12));
  else setTimeout(() => initialDelivery(12), 0);
  post({ lumina: 'we-ready' });
})();
