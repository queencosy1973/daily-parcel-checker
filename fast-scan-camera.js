/**
 * QueenCosy Fast Scan - Dual-Engine Mobile Camera Scanner
 * 1. Primary: Native Android Chrome BarcodeDetector API (Hardware-accelerated, ultra-fast 1D/2D barcode reading)
 * 2. Fallback: Html5Qrcode / ZXing (Supports iOS Safari and desktop browsers without BarcodeDetector)
 * Features:
 * - Torch / Flashlight toggle (essential inside delivery trucks)
 * - 1.8s Cooldown guard to prevent double-firing on the same sticker
 * - Instant compressed JPEG frame capture from live video stream for shipping label photo evidence
 */
const FastScanCamera = (function () {
  'use strict';

  const COOLDOWN_MS = 1800;

  let engineMode = 'none'; // 'native' | 'html5' | 'none'
  let isRunning = false;
  let isPaused = false;
  let nativeStream = null;
  let nativeVideoEl = null;
  let nativeDetector = null;
  let nativeRafId = null;
  let nativeLastDetectMs = 0;

  let html5Instance = null;
  let containerEl = null;
  let onCodeCallback = null;
  let onEngineReadyCallback = null;

  let lastCode = '';
  let lastCodeTs = 0;
  let torchOn = false;
  let torchSupported = false;

  const SUPPORTED_FORMATS = [
    'code_128',
    'code_39',
    'code_93',
    'codabar',
    'ean_13',
    'ean_8',
    'itf',
    'upc_a',
    'upc_e',
    'qr_code'
  ];

  async function canUseNativeDetector() {
    if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return false;
    try {
      if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        return Array.isArray(supported) && (supported.includes('code_128') || supported.includes('qr_code'));
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function getActiveVideoTrack() {
    if (nativeStream) {
      const tracks = nativeStream.getVideoTracks();
      if (tracks && tracks.length > 0) return tracks[0];
    }
    if (containerEl) {
      const vid = containerEl.querySelector('video');
      if (vid && vid.srcObject && typeof vid.srcObject.getVideoTracks === 'function') {
        const tracks = vid.srcObject.getVideoTracks();
        if (tracks && tracks.length > 0) return tracks[0];
      }
    }
    return null;
  }

  function getActiveVideoElement() {
    if (nativeVideoEl && nativeVideoEl.videoWidth > 0) return nativeVideoEl;
    if (containerEl) {
      const vid = containerEl.querySelector('video');
      if (vid && vid.videoWidth > 0) return vid;
    }
    return null;
  }

  function detectTorchSupport() {
    const track = getActiveVideoTrack();
    torchSupported = false;
    if (!track || typeof track.getCapabilities !== 'function') return false;
    try {
      const caps = track.getCapabilities();
      torchSupported = Boolean(caps && caps.torch);
    } catch (e) {
      torchSupported = false;
    }
    return torchSupported;
  }

  async function toggleTorch(forceState) {
    const track = getActiveVideoTrack();
    if (!track || !torchSupported) return false;
    const nextState = typeof forceState === 'boolean' ? forceState : !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: nextState }] });
      torchOn = nextState;
      return torchOn;
    } catch (e) {
      console.warn('Torch toggle failed:', e);
      return torchOn;
    }
  }

  function emitDetection(rawCode) {
    if (isPaused) return;
    const code = String(rawCode || '').trim();
    if (!code) return;

    const now = Date.now();
    if (code === lastCode && now - lastCodeTs < COOLDOWN_MS) {
      return;
    }
    // Global brief debounce (350ms) to avoid jittery double-reads across barcodes on same label
    if (now - lastCodeTs < 350) return;

    if (typeof onCodeCallback === 'function') {
      const accepted = onCodeCallback(code);
      // Only engage cooldown if the Smart Tracking Filter accepted this barcode!
      // (So scanning a postal code 10110 will NOT lock out reading the real tracking barcode right next to it!)
      if (accepted !== false) {
        lastCode = code;
        lastCodeTs = now;
      }
    }
  }

  async function startNativeEngine() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Camera getUserMedia unavailable');
    }

    const supported = typeof window.BarcodeDetector.getSupportedFormats === 'function'
      ? await window.BarcodeDetector.getSupportedFormats()
      : SUPPORTED_FORMATS;
    const wanted = SUPPORTED_FORMATS.filter((f) => supported.includes(f));
    nativeDetector = new window.BarcodeDetector({ formats: wanted.length > 0 ? wanted : ['code_128', 'qr_code'] });

    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      }
    };

    nativeStream = await navigator.mediaDevices.getUserMedia(constraints);
    const track = nativeStream.getVideoTracks()[0];
    if (track && typeof track.getCapabilities === 'function') {
      try {
        const caps = track.getCapabilities();
        if (caps && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
          await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        }
      } catch (e) {}
    }

    containerEl.innerHTML = '';
    nativeVideoEl = document.createElement('video');
    nativeVideoEl.setAttribute('playsinline', 'true');
    nativeVideoEl.setAttribute('autoplay', 'true');
    nativeVideoEl.muted = true;
    nativeVideoEl.className = 'w-full h-full object-cover';
    nativeVideoEl.srcObject = nativeStream;
    containerEl.appendChild(nativeVideoEl);

    await nativeVideoEl.play();
    engineMode = 'native';
    isRunning = true;
    torchOn = false;
    detectTorchSupport();

    const detectLoop = async (ts) => {
      if (!isRunning || engineMode !== 'native') return;
      nativeRafId = requestAnimationFrame(detectLoop);

      // Throttle to ~10 FPS for cool battery & low CPU
      if (ts - nativeLastDetectMs < 95) return;
      nativeLastDetectMs = ts;

      if (isPaused || !nativeVideoEl || nativeVideoEl.readyState < 2) return;
      try {
        const barcodes = await nativeDetector.detect(nativeVideoEl);
        if (Array.isArray(barcodes) && barcodes.length > 0) {
          // Prefer longer barcode (real tracking) over short postal codes if multiple detected in 1 frame
          const sorted = barcodes
            .map((b) => String(b.rawValue || '').trim())
            .filter(Boolean)
            .sort((a, b) => b.length - a.length);
          for (const val of sorted) {
            emitDetection(val);
            if (Date.now() - lastCodeTs < 100) break;
          }
        }
      } catch (e) {
        // Ignore transient frame errors
      }
    };

    nativeRafId = requestAnimationFrame(detectLoop);
    return true;
  }

  async function startHtml5Engine(containerId) {
    if (typeof window.Html5Qrcode === 'undefined') {
      throw new Error('Html5Qrcode library not loaded');
    }
    containerEl.innerHTML = '';
    html5Instance = new window.Html5Qrcode(containerId);

    const config = {
      fps: 10,
      qrbox: (w, h) => {
        const boxW = Math.max(Math.floor(w * 0.86), 220);
        const boxH = Math.max(Math.floor(Math.min(h * 0.52, 180)), 110);
        return { width: boxW, height: boxH };
      },
      aspectRatio: 1.333333
    };

    const onSuccess = (decodedText) => emitDetection(decodedText);
    const onFailure = () => {};

    try {
      await html5Instance.start({ facingMode: 'environment' }, config, onSuccess, onFailure);
    } catch (e) {
      const devices = await window.Html5Qrcode.getCameras();
      if (!devices || devices.length === 0) throw e;
      const rear = devices.find((d) => /back|rear|environment/i.test(d.label)) || devices[devices.length - 1];
      await html5Instance.start(rear.id, config, onSuccess, onFailure);
    }

    engineMode = 'html5';
    isRunning = true;
    torchOn = false;
    setTimeout(() => {
      detectTorchSupport();
      if (typeof onEngineReadyCallback === 'function') {
        onEngineReadyCallback({ engine: engineMode, torchSupported });
      }
    }, 350);
    return true;
  }

  async function start(containerId, callbacks = {}) {
    if (isRunning) await stop();

    containerEl = document.getElementById(containerId);
    if (!containerEl) return { ok: false, error: 'ไม่พบกรอบแสดงผลกล้อง' };

    onCodeCallback = callbacks.onCode || null;
    onEngineReadyCallback = callbacks.onReady || null;
    isPaused = false;
    lastCode = '';
    lastCodeTs = 0;

    // 1. Try Native BarcodeDetector first (Android Chrome)
    try {
      const nativeOk = await canUseNativeDetector();
      if (nativeOk) {
        await startNativeEngine();
        if (typeof onEngineReadyCallback === 'function') {
          onEngineReadyCallback({ engine: 'native', torchSupported });
        }
        return { ok: true, engine: 'native', torchSupported };
      }
    } catch (nativeErr) {
      console.warn('Native BarcodeDetector failed, falling back to Html5Qrcode:', nativeErr);
      await stop();
    }

    // 2. Fallback to Html5Qrcode (iOS Safari / Desktop)
    try {
      await startHtml5Engine(containerId);
      return { ok: true, engine: 'html5', torchSupported };
    } catch (fallbackErr) {
      console.error('Camera start failed:', fallbackErr);
      await stop();
      return { ok: false, error: fallbackErr.message || String(fallbackErr) };
    }
  }

  async function stop() {
    isRunning = false;
    isPaused = false;
    if (torchOn) {
      try {
        await toggleTorch(false);
      } catch (e) {}
    }
    torchOn = false;
    torchSupported = false;

    if (nativeRafId) {
      cancelAnimationFrame(nativeRafId);
      nativeRafId = null;
    }
    if (nativeStream) {
      try {
        nativeStream.getTracks().forEach((t) => t.stop());
      } catch (e) {}
      nativeStream = null;
    }
    nativeVideoEl = null;
    nativeDetector = null;

    if (html5Instance) {
      try {
        await html5Instance.stop();
      } catch (e) {}
      try {
        html5Instance.clear();
      } catch (e) {}
      html5Instance = null;
    }

    if (containerEl) {
      containerEl.innerHTML = '';
    }
    engineMode = 'none';
  }

  /**
   * Capture current camera video frame as a compressed JPEG data URL (~45-80KB)
   * Used for optional auto-capture shipping label photo evidence.
   */
  function captureCompressedFrame(maxWidth = 960, quality = 0.65) {
    const vid = getActiveVideoElement();
    if (!vid || !vid.videoWidth || !vid.videoHeight) return '';
    try {
      const ratio = Math.min(1, maxWidth / vid.videoWidth);
      const w = Math.max(1, Math.round(vid.videoWidth * ratio));
      const h = Math.max(1, Math.round(vid.videoHeight * ratio));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(vid, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', quality);
    } catch (e) {
      console.warn('captureCompressedFrame error:', e);
      return '';
    }
  }

  return {
    start,
    stop,
    toggleTorch,
    captureCompressedFrame,
    setPaused: (val) => { isPaused = Boolean(val); },
    resetCooldown: () => { lastCode = ''; lastCodeTs = 0; },
    isRunning: () => isRunning,
    getEngine: () => engineMode,
    isTorchSupported: () => torchSupported,
    isTorchOn: () => torchOn
  };
})();
if (typeof window !== 'undefined') window.FastScanCamera = FastScanCamera;
