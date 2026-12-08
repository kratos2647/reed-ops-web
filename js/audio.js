/**
 * js/audio.js
 * Crisp POS / Honeywell-Style Warehouse Scanner Audio Feedback (Web Audio API).
 * Zero external sound files needed; works 100% offline.
 */
(function (global) {
  const App = (global.DispatchApp = global.DispatchApp || {});

  let audioCtx = null;
  let muted = false;

  function ensureContext() {
    if (muted) return null;
    try {
      if (!audioCtx) {
        const Ctx = global.AudioContext || global.webkitAudioContext;
        if (!Ctx) return null;
        audioCtx = new Ctx();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }
      return audioCtx;
    } catch (_) {
      return null;
    }
  }

  function playFilteredTone(freq, durationSec, type, startDelaySec, gainValue, cutoffHz) {
    const ctx = ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + (startDelaySec || 0);
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    osc.type = type || 'sine';
    osc.frequency.setValueAtTime(freq, now);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(cutoffHz || 6000, now);

    gain.gain.setValueAtTime(0.0008, now);
    gain.gain.linearRampToValueAtTime(gainValue || 0.22, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + durationSec);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.015);
  }

  // Crisp POS / Zebra laser-scanner single crystal ping (clean, sharp, zero harshness)
  function playSuccess() {
    playFilteredTone(2450, 0.072, 'sine', 0, 0.24, 7000);
    playFilteredTone(3675, 0.055, 'sine', 0.004, 0.07, 8000);
    if (navigator.vibrate) {
      try { navigator.vibrate(45); } catch (_) {}
    }
  }

  // Smooth, unmistakable low double-bonk for duplicates / wrong mode (no harsh sawtooth)
  function playDuplicateBuzz() {
    playFilteredTone(310, 0.11, 'triangle', 0, 0.28, 950);
    playFilteredTone(215, 0.16, 'triangle', 0.13, 0.30, 850);
    if (navigator.vibrate) {
      try { navigator.vibrate([90, 50, 130]); } catch (_) {}
    }
  }

  // Soft two-step sonar chime for unknown / attention alerts
  function playUnknownChime() {
    playFilteredTone(780, 0.09, 'sine', 0, 0.20, 3200);
    playFilteredTone(520, 0.14, 'sine', 0.11, 0.22, 2600);
    if (navigator.vibrate) {
      try { navigator.vibrate([60, 40, 60]); } catch (_) {}
    }
  }

  // Tactile short confirmation click for dispatch logging
  function playDispatchTick() {
    playFilteredTone(2150, 0.055, 'sine', 0, 0.18, 6500);
  }

  function setMuted(isMuted) {
    muted = Boolean(isMuted);
  }

  function isMuted() {
    return muted;
  }

  App.Audio = {
    playSuccess,
    playDuplicateBuzz,
    playUnknownChime,
    playDispatchTick,
    setMuted,
    isMuted
  };
})(window);
