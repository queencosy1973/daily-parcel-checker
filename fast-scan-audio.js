/**
 * QueenCosy Fast Scan - Audio, Thai Voice (Web Speech API) & Haptic Vibration Engine
 * Designed for noisy warehouse & truck-loading environments.
 * Zero external audio dependencies (100% Web Audio API + Web Speech API + Navigator Vibrate).
 */
const FastScanAudio = (function () {
  'use strict';

  let audioCtx = null;
  let sirenInterval = null;
  let voiceEnabled = true;
  let soundEnabled = true;
  let thaiVoice = null;

  function loadSettings() {
    try {
      const raw = localStorage.getItem('qc_fastscan_audio_cfg_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (typeof parsed.voiceEnabled === 'boolean') voiceEnabled = parsed.voiceEnabled;
        if (typeof parsed.soundEnabled === 'boolean') soundEnabled = parsed.soundEnabled;
      }
    } catch (e) {}
  }

  function saveSettings() {
    try {
      localStorage.setItem('qc_fastscan_audio_cfg_v1', JSON.stringify({ voiceEnabled, soundEnabled }));
    } catch (e) {}
  }

  function pickThaiVoice() {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
    try {
      const voices = window.speechSynthesis.getVoices() || [];
      if (voices.length === 0) return null;
      thaiVoice =
        voices.find((v) => /th[-_]TH/i.test(v.lang) && /google|kanya|narisa|niwat|premwadee|achara/i.test(v.name)) ||
        voices.find((v) => /th/i.test(v.lang)) ||
        null;
      return thaiVoice;
    } catch (e) {
      return null;
    }
  }

  function init() {
    loadSettings();
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume();
      }
    } catch (e) {}

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      pickThaiVoice();
      if (typeof window.speechSynthesis.onvoiceschanged !== 'undefined') {
        window.speechSynthesis.onvoiceschanged = pickThaiVoice;
      }
    }
    return audioCtx;
  }

  function speakThai(text, opts = {}) {
    if (!voiceEnabled || !text) return;
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(String(text));
      utter.lang = 'th-TH';
      utter.rate = opts.rate || 1.12;
      utter.pitch = opts.pitch || 1.0;
      utter.volume = opts.volume !== undefined ? opts.volume : 1.0;
      const v = thaiVoice || pickThaiVoice();
      if (v) utter.voice = v;
      window.speechSynthesis.speak(utter);
    } catch (e) {
      console.warn('SpeechSynthesis error:', e);
    }
  }

  function vibrate(pattern) {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(pattern);
      }
    } catch (e) {}
  }

  function stopSiren() {
    if (sirenInterval) {
      clearInterval(sirenInterval);
      sirenInterval = null;
    }
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(0);
      }
    } catch (e) {}
  }

  // 🟢 GREEN: Crisp 2-tone ascending bell ("ติ๊ง! ผ่าน")
  function playPass(spokenText = 'ผ่าน') {
    stopSiren();
    if (soundEnabled) {
      try {
        const ctx = init();
        if (ctx) {
          const now = ctx.currentTime;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(659.25, now);      // E5
          osc.frequency.setValueAtTime(1046.50, now + 0.09); // C6
          gain.gain.setValueAtTime(0.38, now);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.35);
        }
      } catch (e) {}
    }
    vibrate(85);
    speakThai(spokenText, { rate: 1.18 });
  }

  // 🔴 RED: Urgent Emergency Siren + Loud Thai Warning ("หยุด! ออเดอร์ยกเลิกแล้ว ห้ามขึ้นรถ!")
  function fireSirenPulse() {
    if (!soundEnabled) return;
    try {
      const ctx = init();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.linearRampToValueAtTime(440, now + 0.22);
      osc.frequency.linearRampToValueAtTime(920, now + 0.44);
      osc.frequency.linearRampToValueAtTime(420, now + 0.66);

      gain.gain.setValueAtTime(0.55, now);
      gain.gain.setValueAtTime(0.55, now + 0.62);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.72);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.74);
    } catch (e) {}
  }

  function playCancelledAlarm(customVoiceText) {
    stopSiren();
    fireSirenPulse();
    vibrate([400, 100, 400, 100, 600]);
    speakThai(customVoiceText || 'หยุด! ออเดอร์ยกเลิกแล้ว ห้ามขึ้นรถ!', { rate: 1.05, pitch: 1.05, volume: 1.0 });

    // Repeat siren pulse up to 4 times until dismissed
    let count = 0;
    sirenInterval = setInterval(() => {
      count++;
      if (count >= 4) {
        stopSiren();
        return;
      }
      fireSirenPulse();
      vibrate([300, 100, 300]);
    }, 1100);
  }

  // 🟡 YELLOW: Duplicate Warning (Double sharp tone)
  function playDuplicate(isCrossDay = false) {
    stopSiren();
    if (soundEnabled) {
      try {
        const ctx = init();
        if (ctx) {
          const now = ctx.currentTime;
          [0, 0.16, 0.32].forEach((offset) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(740, now + offset);
            gain.gain.setValueAtTime(0.38, now + offset);
            gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.12);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + offset);
            osc.stop(now + offset + 0.13);
          });
        }
      } catch (e) {}
    }
    vibrate([160, 70, 160]);
    speakThai(isCrossDay ? 'ยิงซ้ำข้ามวัน!' : 'ยิงซ้ำ!', { rate: 1.12 });
  }

  // 🟠 ORANGE: Not Found in Today's Order List
  function playNotFound() {
    stopSiren();
    if (soundEnabled) {
      try {
        const ctx = init();
        if (ctx) {
          const now = ctx.currentTime;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'square';
          osc.frequency.setValueAtTime(340, now);
          osc.frequency.linearRampToValueAtTime(220, now + 0.28);
          gain.gain.setValueAtTime(0.26, now);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.34);
        }
      } catch (e) {}
    }
    vibrate([120, 60, 120]);
    speakThai('ไม่พบในรายการส่ง', { rate: 1.12 });
  }

  // Soft confirmation chime (e.g. off-system saved)
  function playSoftConfirm() {
    stopSiren();
    if (soundEnabled) {
      try {
        const ctx = init();
        if (ctx) {
          const now = ctx.currentTime;
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(523.25, now);
          osc.frequency.setValueAtTime(659.25, now + 0.08);
          gain.gain.setValueAtTime(0.28, now);
          gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.3);
        }
      } catch (e) {}
    }
    vibrate(60);
  }

  loadSettings();

  return {
    init,
    playPass,
    playCancelledAlarm,
    playDuplicate,
    playNotFound,
    playSoftConfirm,
    stopSiren,
    speakThai,
    isVoiceEnabled: () => voiceEnabled,
    isSoundEnabled: () => soundEnabled,
    setVoiceEnabled: (val) => { voiceEnabled = Boolean(val); saveSettings(); },
    setSoundEnabled: (val) => { soundEnabled = Boolean(val); saveSettings(); }
  };
})();
if (typeof window !== 'undefined') window.FastScanAudio = FastScanAudio;
