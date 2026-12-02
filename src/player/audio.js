// System audio (loopback) analyser for audio-reactive wallpapers.
// Started only when a wallpaper asks for it; stopped when nobody listens.
(function () {
  'use strict';
  let ctx = null;
  let stream = null;
  let analysers = null;
  let starting = null;
  let retries = 0;
  const buf = [];

  async function start() {
    if (analysers) return true;
    if (starting) return starting;
    starting = (async () => {
      try {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { mandatory: { chromeMediaSource: 'desktop' } },
            video: { mandatory: { chromeMediaSource: 'desktop', maxWidth: 2, maxHeight: 2, maxFrameRate: 1 } },
          });
        } catch {
          stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: { width: 2, height: 2, frameRate: 1 } });
        }
        for (const t of stream.getVideoTracks()) t.stop();
        if (!stream.getAudioTracks().length) throw new Error('sem trilha de áudio');
        ctx = new AudioContext({ latencyHint: 'playback' });
        // Audio device changes (headphones plugged, default device switched) can break the
        // context; rebuild it a few times instead of going silent.
        ctx.addEventListener('error', () => {
          stop();
          if (retries++ < 5) setTimeout(start, 1500);
        });
        const src = ctx.createMediaStreamSource(stream);
        const split = ctx.createChannelSplitter(2);
        src.connect(split);
        analysers = [0, 1].map((ch) => {
          const a = ctx.createAnalyser();
          a.fftSize = 2048;
          a.smoothingTimeConstant = 0.55;
          a.minDecibels = -95;
          a.maxDecibels = -25;
          split.connect(a, ch);
          return a;
        });
        buf[0] = new Uint8Array(analysers[0].frequencyBinCount);
        buf[1] = new Uint8Array(analysers[1].frequencyBinCount);
        return true;
      } catch (err) {
        console.warn('[audio] captura indisponível:', err.message);
        stop();
        return false;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  function stop() {
    if (stream) for (const t of stream.getTracks()) t.stop();
    if (ctx) ctx.close().catch(() => {});
    ctx = null; stream = null; analysers = null;
  }

  // Log-spaced bands from 30 Hz to 16 kHz, 0..~1 each, per channel.
  function bands(n) {
    const out = [new Float32Array(n), new Float32Array(n)];
    if (!analysers) return out;
    const rate = ctx.sampleRate;
    const bins = buf[0].length;
    analysers[0].getByteFrequencyData(buf[0]);
    analysers[1].getByteFrequencyData(buf[1]);
    const lo = Math.log(30);
    const hi = Math.log(16000);
    for (let ch = 0; ch < 2; ch++) {
      const b = buf[ch];
      for (let i = 0; i < n; i++) {
        const f0 = Math.exp(lo + ((hi - lo) * i) / n);
        const f1 = Math.exp(lo + ((hi - lo) * (i + 1)) / n);
        const i0 = Math.max(0, Math.floor((f0 / rate) * 2 * bins));
        const i1 = Math.min(bins - 1, Math.max(i0, Math.ceil((f1 / rate) * 2 * bins)));
        let m = 0;
        for (let k = i0; k <= i1; k++) if (b[k] > m) m = b[k];
        out[ch][i] = Math.pow(m / 255, 1.6) * 1.1;
      }
    }
    return out;
  }

  window.LuminaAudio = { start, stop, bands, get active() { return !!analysers; } };
})();
