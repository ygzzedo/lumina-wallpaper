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
  let last = 0;
  const ctl = { fps: 30, paused: false, held: [], heldMedia: [] };

  function pump(ts) {
    pending = 0;
    if (ctl.paused) return;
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
  window.requestAnimationFrame = function (cb) { const id = nextId++; queue.set(id, cb); schedule(); return id; };
  window.cancelAnimationFrame = function (id) { queue.delete(id); };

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
