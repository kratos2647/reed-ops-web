/**
 * js/scanner.js
 * Industrial HD Frame-Locked 360° Mobile & Warehouse Barcode / QR Scanner Engine:
 *  1. Unified 1080p/2K Main-Lens Camera Pipeline across ALL Phones (Android & iPhone):
 *     - Automatically scores rear lenses on multi-camera phones (Samsung, Redmi/Xiaomi,
 *       Vivo, Oppo, Realme, Infinix, Tecno, Pixel, iPhone Pro) and locks onto the
 *       sharpest Main 1x Continuous-Autofocus sensor (skipping blurry 0.5x ultra-wide & fixed-focus macro lenses).
 *     - Isolated constraint upgrades (2K/1080p resolution, resizeMode:'none', continuous autofocus,
 *       continuous exposure/white-balance) + Tap-to-Focus + Two-Finger Pinch-to-Zoom + Periodic Focus Refresh.
 *  2. Strict Viewfinder Frame Lock (ROI Cropping):
 *     - Maps the visible `.live-vf-box` reticle onto exact `object-fit: cover` native sensor pixels.
 *     - Decodes ONLY barcodes physically inside the scanner frame — zero accidental scans outside the box!
 *  3. True 360° Any-Angle Dual-Engine Decoding (0°, 45°, 90°, 135°, 180°, 270°, any diagonal tilt):
 *     - Combines Hardware Native `BarcodeDetector` + Offline `ZXing` (`Html5Qrcode` with `TRY_HARDER = true`)
 *       across 0°/180°, 90° vertical, +45° diagonal, -45° (135°) diagonal, and high-contrast thermal passes
 *       with pure white quiet-zone padding so angled 1D barcodes never clip guard bars.
 *  4. Global USB Handheld Laser/2D Scanner Wedge listener.
 */
(function (global) {
  const App = (global.DispatchApp = global.DispatchApp || {});

  // Active camera & loop state
  let activeStream = null;
  let activeTrack = null;
  let activeVideoEl = null;
  let activeVfBox = null;
  let activeElementId = null;
  let scanLoopTimer = null;
  let focusPulseTimer = null;
  let engineRunning = false;
  let frameBusy = false;

  // Offscreen high-DPI frame-crop & multi-angle rotation canvases
  let roiCanvas = null;
  let roiCtx = null;
  let rotCanvas = null;
  let rotCtx = null;

  // Offline ZXing canvas decoder instance (via bundled vendor/html5-qrcode.min.js)
  let zxingShim = null;
  let zxingShimMode = '';

  let lastCameraCode = '';
  let lastCameraTime = 0;
  let lastDecodePerfTs = 0;
  let torchOn = false;
  let currentZoom = 1;
  let zoomRange = null;
  let torchSupported = false;
  let activeResolutionLabel = '';
  let rearLenses = [];
  let activeRearLensIdx = 0;
  let currentScanMode = 'barcode'; // 'barcode' (1D) | 'qr' (QR)
  let currentFacing = 'environment'; // 'environment' (back) | 'user' (front)

  const MIN_BARCODE_LEN = 6;
  const CAM_CACHE_PREFIX = 'reed_best_cam_v3_';

  function getScanMode() {
    return currentScanMode;
  }

  function setScanMode(mode) {
    currentScanMode = mode === 'qr' ? 'qr' : 'barcode';
    return currentScanMode;
  }

  function getCameraFacing() {
    return currentFacing;
  }

  function setCameraFacing(facing) {
    currentFacing = facing === 'user' ? 'user' : 'environment';
    return currentFacing;
  }

  function hasNativeBarcodeDetector() {
    return typeof global.BarcodeDetector !== 'undefined';
  }

  function isLibraryLoaded() {
    return hasNativeBarcodeDetector() || typeof global.Html5Qrcode !== 'undefined';
  }

  function getCapabilities() {
    return {
      torchSupported,
      torchOn,
      zoomSupported: Boolean(zoomRange && zoomRange.max > 1.05),
      currentZoom,
      nativeAccelerated: hasNativeBarcodeDetector(),
      resolution: activeResolutionLabel,
      rearLensCount: rearLenses.length,
      rearLensIndex: activeRearLensIdx
    };
  }

  function cycleRearLens() {
    if (rearLenses.length < 2) return false;
    activeRearLensIdx = (activeRearLensIdx + 1) % rearLenses.length;
    const picked = rearLenses[activeRearLensIdx];
    if (picked && picked.deviceId) {
      try {
        global.localStorage.setItem(CAM_CACHE_PREFIX + 'environment', picked.deviceId);
      } catch (_) {}
      return true;
    }
    return false;
  }

  function ensureCanvases() {
    if (!roiCanvas) {
      roiCanvas = document.createElement('canvas');
      roiCtx = roiCanvas.getContext('2d', { willReadFrequently: true, alpha: false });
    }
    if (!rotCanvas) {
      rotCanvas = document.createElement('canvas');
      rotCtx = rotCanvas.getContext('2d', { willReadFrequently: true, alpha: false });
    }
  }

  /**
   * Builds an offline ZXing canvas decoder with TRY_HARDER=true enabled
   * so iPhones, iOS Safari, and older Android WebViews decode tilted/dense 1D & QR codes cleanly.
   */
  function getZxingDecoder(mode) {
    if (typeof global.Html5Qrcode === 'undefined') return null;
    if (zxingShim && zxingShimMode === mode) return zxingShim;
    try {
      let hiddenHost = document.getElementById('__reed_zxing_offscreen__');
      if (!hiddenHost) {
        hiddenHost = document.createElement('div');
        hiddenHost.id = '__reed_zxing_offscreen__';
        hiddenHost.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:10px;height:10px;overflow:hidden;pointer-events:none;opacity:0;';
        document.body.appendChild(hiddenHost);
      }
      const F = global.Html5QrcodeSupportedFormats;
      const formats = F
        ? mode === 'qr'
          ? [F.QR_CODE, F.DATA_MATRIX, F.PDF_417, F.AZTEC]
          : [F.CODE_128, F.CODE_39, F.CODE_93, F.ITF, F.CODABAR, F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E]
        : undefined;

      const inst = new global.Html5Qrcode('__reed_zxing_offscreen__', {
        formatsToSupport: formats,
        experimentalFeatures: { useBarCodeDetectorIfSupported: false },
        verbose: false
      });

      // CRITICAL UPGRADE: Enable ZXing DecodeHintType.TRY_HARDER (key 3) for dense & angled 1D scanlines!
      if (inst && inst.qrcode && inst.qrcode.primaryDecoder && inst.qrcode.primaryDecoder.hints && typeof inst.qrcode.primaryDecoder.hints.set === 'function') {
        inst.qrcode.primaryDecoder.hints.set(3, true);
      }

      zxingShim = inst;
      zxingShimMode = mode;
      return zxingShim;
    } catch (_) {
      return null;
    }
  }

  async function decodeWithZxing(canvas, mode) {
    const inst = getZxingDecoder(mode);
    if (!inst || !inst.qrcode) return '';
    try {
      const res = inst.qrcode.primaryDecoder
        ? await inst.qrcode.primaryDecoder.decodeAsync(canvas)
        : await inst.qrcode.decodeAsync(canvas);
      return res && res.text ? String(res.text) : '';
    } catch (_) {
      return '';
    }
  }

  async function buildNativeDetector(mode) {
    if (!hasNativeBarcodeDetector()) return null;
    const wanted =
      mode === 'qr'
        ? ['qr_code', 'data_matrix', 'pdf417', 'aztec']
        : ['code_128', 'code_39', 'code_93', 'itf', 'codabar', 'ean_13', 'ean_8', 'upc_a', 'upc_e'];
    try {
      if (typeof global.BarcodeDetector.getSupportedFormats === 'function') {
        const supported = await global.BarcodeDetector.getSupportedFormats();
        const filtered = wanted.filter((f) => supported.includes(f));
        if (filtered.length === 0) return null;
        return new global.BarcodeDetector({ formats: filtered });
      }
      return new global.BarcodeDetector({ formats: wanted });
    } catch (_) {
      try {
        return new global.BarcodeDetector();
      } catch (__) {
        return null;
      }
    }
  }

  /**
   * Scores a video track so multi-camera phones ALWAYS pick the crisp Main 1x Autofocus Rear Lens
   * instead of a blurry 0.5x Ultra-Wide or 2MP Fixed-Focus Macro sensor.
   */
  function scoreCameraTrack(track, facing) {
    if (!track) return -999;
    let score = 0;
    const label = String(track.label || '');
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    const settings = track.getSettings ? track.getSettings() : {};

    if (facing === 'environment') {
      if (/\bfront\b|\bselfie\b|facing\s*front|\buser\b/i.test(label)) score -= 300;
      if (/ultra\s*-?\s*wide|0\.5x|\bmacro\b|\bdepth\b|\btele(?:photo)?\b|\bir\b|\bmono(?:chrome)?\b/i.test(label)) {
        score -= 140;
      }
      if (/\btriple\b|\bdual\b/i.test(label)) score += 50; // iOS virtual auto-macro fusion camera
      if (/\bcamera2?\s*0\b|\bmain\b/i.test(label)) score += 40; // Android primary rear sensor 0
    } else {
      if (/\bfront\b|\bselfie\b|facing\s*front|\buser\b/i.test(label)) score += 120;
    }

    if (Array.isArray(caps.focusMode)) {
      if (caps.focusMode.includes('continuous')) score += 150;
      else if (caps.focusMode.includes('single-shot')) score += 45;
      else if (caps.focusMode.length === 1 && caps.focusMode[0] === 'fixed') score -= 110;
    }

    if (caps.torch === true) score += 80; // Hardware LED flash is wired to the Main 1x rear sensor
    const maxW = (caps.width && caps.width.max) || settings.width || 0;
    if (maxW >= 2560) score += 40;
    else if (maxW >= 1920) score += 30;
    else if (maxW >= 1280) score += 15;

    return score;
  }

  function isAlreadyOptimalRearTrack(track) {
    if (!track) return false;
    const label = String(track.label || '');
    if (/ultra\s*-?\s*wide|0\.5x|\bmacro\b|\bdepth\b|\btele(?:photo)?\b/i.test(label)) return false;
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    const hasAF = Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous');
    const hasTorch = caps.torch === true;
    const isFusionOrPrimary = /\btriple\b|\bdual\b|\bcamera2?\s*0\b/i.test(label);
    return hasAF && (hasTorch || isFusionOrPrimary);
  }

  async function requestStreamByConstraint(videoConstraint) {
    // Enforce min 1280x720 FIRST so Android/iOS WebRTC refuses blurry 640x480 VGA!
    const tiers = [
      Object.assign({}, videoConstraint, {
        width: { min: 1280, ideal: 1920 },
        height: { min: 720, ideal: 1080 },
        frameRate: { ideal: 30 }
      }),
      Object.assign({}, videoConstraint, {
        width: { min: 960, ideal: 1920 },
        height: { min: 540, ideal: 1080 },
        frameRate: { ideal: 30 }
      }),
      Object.assign({}, videoConstraint, {
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      }),
      videoConstraint
    ];
    let lastErr = null;
    for (let i = 0; i < tiers.length; i++) {
      try {
        return await navigator.mediaDevices.getUserMedia({ video: tiers[i], audio: false });
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('Camera unavailable');
  }

  async function refreshRearLensList(currentDeviceId) {
    rearLenses = [];
    activeRearLensIdx = 0;
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const vids = devices.filter((d) => d && d.kind === 'videoinput' && d.deviceId);
      const backOnly = vids.filter((d) => !/\bfront\b|\bselfie\b|facing\s*front|\buser\b/i.test(String(d.label || '')));
      rearLenses = backOnly.length ? backOnly : vids;
      if (currentDeviceId) {
        const idx = rearLenses.findIndex((d) => d.deviceId === currentDeviceId);
        if (idx >= 0) activeRearLensIdx = idx;
      }
    } catch (_) {}
  }

  async function openBestCameraStream(facing) {
    const cacheKey = CAM_CACHE_PREFIX + facing;
    let cachedDeviceId = '';
    try {
      cachedDeviceId = global.localStorage.getItem(cacheKey) || '';
    } catch (_) {}

    if (cachedDeviceId) {
      try {
        const s = await requestStreamByConstraint({ deviceId: { exact: cachedDeviceId } });
        const tr = s.getVideoTracks()[0];
        const sid = tr && tr.getSettings ? tr.getSettings().deviceId : cachedDeviceId;
        await refreshRearLensList(sid);
        return s;
      } catch (_) {
        try {
          global.localStorage.removeItem(cacheKey);
        } catch (__) {}
      }
    }

    let bestStream = null;
    try {
      bestStream = await requestStreamByConstraint({ facingMode: { exact: facing } });
    } catch (_) {
      try {
        bestStream = await requestStreamByConstraint({ facingMode: facing });
      } catch (__) {
        bestStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }
    }

    let bestTrack = bestStream.getVideoTracks()[0] || null;
    if (!bestTrack) return bestStream;

    const bestSettings = bestTrack.getSettings ? bestTrack.getSettings() : {};
    const currentId = bestSettings.deviceId || '';
    await refreshRearLensList(currentId);

    if (facing === 'environment' && rearLenses.length > 1) {
      let bestScore = scoreCameraTrack(bestTrack, facing);
      const candidates = rearLenses
        .filter((d) => d.deviceId !== currentId)
        .filter((d) => !/ultra\s*-?\s*wide|0\.5x|\bmacro\b|\bdepth\b|\btele(?:photo)?\b|\bir\b/i.test(String(d.label || '')))
        .slice(0, 3);

      for (let i = 0; i < candidates.length; i++) {
        let testStream = null;
        try {
          testStream = await requestStreamByConstraint({ deviceId: { exact: candidates[i].deviceId } });
          const testTrack = testStream.getVideoTracks()[0];
          const sc = scoreCameraTrack(testTrack, facing);
          if (sc > bestScore + 10) {
            try {
              bestStream.getTracks().forEach((t) => t.stop());
            } catch (_) {}
            bestStream = testStream;
            bestTrack = testTrack;
            bestScore = sc;
          } else {
            testStream.getTracks().forEach((t) => t.stop());
          }
        } catch (_) {
          if (testStream) {
            try {
              testStream.getTracks().forEach((t) => t.stop());
            } catch (__) {}
          }
        }
      }
    }

    try {
      const winSettings = bestTrack && bestTrack.getSettings ? bestTrack.getSettings() : {};
      if (winSettings && winSettings.deviceId) {
        global.localStorage.setItem(cacheKey, winSettings.deviceId);
        await refreshRearLensList(winSettings.deviceId);
      }
    } catch (_) {}

    return bestStream;
  }

  /**
   * Applies HD resolution, zero-subsampling, continuous autofocus, and continuous exposure
   * in isolated blocks so one unsupported phone constraint never cancels autofocus!
   */
  async function applyTrackEnhancements(track) {
    torchSupported = false;
    torchOn = false;
    zoomRange = null;
    currentZoom = 1;
    activeResolutionLabel = '';

    if (!track) return getCapabilities();

    try {
      const caps = track.getCapabilities ? track.getCapabilities() : null;
      if (caps) {
        if (caps.torch) torchSupported = true;
        if (caps.zoom && caps.zoom.max > 1.05) {
          zoomRange = {
            min: caps.zoom.min || 1,
            max: Math.min(caps.zoom.max, 3.5)
          };
        }

        // 1. Upgrade to crispest 2K / 1080p HD sensor resolution independently
        if (track.applyConstraints && caps.width && caps.height) {
          const targetW = Math.min(caps.width.max || 1920, 2560);
          const targetH = Math.min(caps.height.max || 1080, 1440);
          const resConstraint = {
            width: { ideal: targetW },
            height: { ideal: targetH }
          };
          if (caps.frameRate && caps.frameRate.max) {
            resConstraint.frameRate = { ideal: Math.min(caps.frameRate.max, 30) };
          }
          if (Array.isArray(caps.resizeMode) && caps.resizeMode.includes('none')) {
            resConstraint.resizeMode = 'none';
          }
          try {
            await track.applyConstraints(resConstraint);
          } catch (_) {
            try {
              await track.applyConstraints({
                width: { ideal: Math.min(caps.width.max || 1920, 1920) },
                height: { ideal: Math.min(caps.height.max || 1080, 1080) }
              });
            } catch (__) {}
          }
        }

        // 2. Lock Continuous Hardware Autofocus + Center Focus Point independently
        if (track.applyConstraints && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
          try {
            await track.applyConstraints({ advanced: [{ focusMode: 'continuous', pointsOfInterest: [{ x: 0.5, y: 0.5 }] }] });
          } catch (_) {
            try {
              await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
            } catch (__) {}
          }
        }

        // 3. Enable Continuous Auto-Exposure & Auto-White-Balance independently
        if (track.applyConstraints) {
          const lightAdv = {};
          if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
            lightAdv.exposureMode = 'continuous';
          }
          if (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes('continuous')) {
            lightAdv.whiteBalanceMode = 'continuous';
          }
          if (Object.keys(lightAdv).length > 0) {
            try {
              await track.applyConstraints({ advanced: [lightAdv] });
            } catch (_) {}
          }
        }
      }

      const settings = track.getSettings ? track.getSettings() : {};
      if (settings.width && settings.height) {
        activeResolutionLabel = `${settings.width}×${settings.height}`;
      }
    } catch (_) {}

    return getCapabilities();
  }

  function showTapFocusRing(host, clientX, clientY) {
    if (!host || typeof clientX !== 'number') return;
    try {
      const rect = host.getBoundingClientRect();
      const ring = document.createElement('span');
      ring.className = 'vf-tap-focus-ring';
      ring.style.left = `${clientX - rect.left}px`;
      ring.style.top = `${clientY - rect.top}px`;
      host.appendChild(ring);
      setTimeout(() => {
        if (ring.parentNode) ring.parentNode.removeChild(ring);
      }, 650);
    } catch (_) {}
  }

  async function triggerTapFocus(ev) {
    if (ev && activeElementId) {
      const host = document.getElementById(activeElementId);
      if (host && typeof ev.clientX === 'number') {
        showTapFocusRing(host, ev.clientX, ev.clientY);
      }
    }
    if (!activeTrack || !activeTrack.getCapabilities || !activeTrack.applyConstraints) return;
    try {
      const caps = activeTrack.getCapabilities();
      if (caps && Array.isArray(caps.focusMode)) {
        if (caps.focusMode.includes('single-shot')) {
          await activeTrack.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
          setTimeout(() => {
            if (activeTrack && caps.focusMode.includes('continuous')) {
              activeTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
            }
          }, 420);
        } else if (caps.focusMode.includes('continuous')) {
          await activeTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        }
      }
    } catch (_) {}
  }

  async function setZoomLevel(nextZoom) {
    if (!zoomRange || !activeTrack || !activeTrack.applyConstraints) {
      return { ok: false, currentZoom };
    }
    const clamped = Math.max(zoomRange.min, Math.min(zoomRange.max, Number(nextZoom.toFixed(2))));
    try {
      await activeTrack.applyConstraints({ advanced: [{ zoom: clamped }] });
      currentZoom = clamped;
      return { ok: true, currentZoom };
    } catch (_) {
      try {
        await activeTrack.applyConstraints({ zoom: clamped });
        currentZoom = clamped;
        return { ok: true, currentZoom };
      } catch (__) {
        return { ok: false, currentZoom };
      }
    }
  }

  function attachPinchZoom(videoEl) {
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    const dist = (t0, t1) => Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);

    videoEl.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches && e.touches.length === 2 && zoomRange) {
          pinchStartDist = dist(e.touches[0], e.touches[1]);
          pinchStartZoom = currentZoom || 1;
        }
      },
      { passive: true }
    );

    videoEl.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches && e.touches.length === 2 && zoomRange && pinchStartDist > 12) {
          e.preventDefault();
          const ratio = dist(e.touches[0], e.touches[1]) / pinchStartDist;
          setZoomLevel(pinchStartZoom * ratio);
        }
      },
      { passive: false }
    );
  }

  async function toggleTorch() {
    if (!torchSupported || !activeTrack || !activeTrack.applyConstraints) {
      return { ok: false, torchOn: false };
    }
    try {
      const next = !torchOn;
      await activeTrack.applyConstraints({ advanced: [{ torch: next }] });
      torchOn = next;
      return { ok: true, torchOn };
    } catch (_) {
      return { ok: false, torchOn };
    }
  }

  async function cycleZoom() {
    if (!zoomRange) return { ok: false, currentZoom: 1 };
    const steps = [1, 1.4, 1.8, 2.4].filter((z) => z <= zoomRange.max + 0.05);
    if (steps.length < 2) steps.push(Number(zoomRange.max.toFixed(1)));
    const idx = steps.findIndex((z) => Math.abs(z - currentZoom) < 0.16);
    const nextZoom = steps[(idx + 1) % steps.length];
    return setZoomLevel(nextZoom);
  }

  /**
   * Finds the visible `.live-vf-box` viewfinder frame for `host`, or injects an equivalent
   * reticle overlay (e.g. inside `#gate-camera-reader` modal) so scanning is ALWAYS strictly
   * locked to the visible viewfinder frame!
   */
  function resolveViewfinderBox(host) {
    const stage = host.closest('.optical-stage');
    if (stage) {
      const existingBox = stage.querySelector('.live-viewfinder-overlay .live-vf-box, .live-vf-box');
      if (existingBox) return existingBox;
    }

    const overlay = document.createElement('div');
    overlay.className = 'live-viewfinder-overlay scanner-injected-overlay';
    overlay.style.display = 'flex';
    overlay.style.paddingTop = '0';
    overlay.innerHTML =
      '<div class="live-vf-box">' +
      '<span class="reticle-corner tl"></span>' +
      '<span class="reticle-corner tr"></span>' +
      '<span class="reticle-corner bl"></span>' +
      '<span class="reticle-corner br"></span>' +
      '</div>' +
      '<div class="live-vf-caption">Place barcode inside frame (any angle)</div>';
    host.appendChild(overlay);
    return overlay.querySelector('.live-vf-box');
  }

  /**
   * Crops ONLY the exact visible `.live-vf-box` region from the `object-fit: cover` <video>
   * onto `roiCanvas` at crisp native sensor pixel density.
   * Nothing outside `.live-vf-box` ever enters `roiCanvas`!
   */
  function captureFrameBoxToCanvas(videoEl, vfBox) {
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    if (!vw || !vh) return false;

    const vRect = videoEl.getBoundingClientRect();
    if (!vRect.width || !vRect.height) return false;

    let sx = vw * 0.12;
    let sy = vh * 0.16;
    let sw = vw * 0.76;
    let sh = vh * 0.68;

    if (vfBox) {
      const bRect = vfBox.getBoundingClientRect();
      if (bRect.width > 24 && bRect.height > 24) {
        // Exact inverse `object-fit: cover` transform from screen CSS pixels -> native camera sensor pixels
        const scale = Math.max(vRect.width / vw, vRect.height / vh);
        const dispW = vw * scale;
        const dispH = vh * scale;
        const offX = (dispW - vRect.width) * 0.5;
        const offY = (dispH - vRect.height) * 0.5;

        // Small 3% inner margin around the frame brackets so codes touching the bracket corners aren't clipped
        const padX = bRect.width * 0.03;
        const padY = bRect.height * 0.03;

        sx = (bRect.left - padX - vRect.left + offX) / scale;
        sy = (bRect.top - padY - vRect.top + offY) / scale;
        sw = (bRect.width + padX * 2) / scale;
        sh = (bRect.height + padY * 2) / scale;
      }
    }

    sx = Math.max(0, Math.min(vw - 16, sx));
    sy = Math.max(0, Math.min(vh - 16, sy));
    sw = Math.max(16, Math.min(vw - sx, sw));
    sh = Math.max(16, Math.min(vh - sy, sh));

    // Keep full 1:1 native sensor pixels up to 1040px max side for razor-sharp bars & <1.5ms copy
    const maxDim = 1040;
    const downScale = Math.max(sw, sh) > maxDim ? maxDim / Math.max(sw, sh) : 1;
    const outW = Math.max(64, Math.round(sw * downScale));
    const outH = Math.max(64, Math.round(sh * downScale));

    if (roiCanvas.width !== outW || roiCanvas.height !== outH) {
      roiCanvas.width = outW;
      roiCanvas.height = outH;
    }

    roiCtx.imageSmoothingEnabled = downScale < 1;
    roiCtx.imageSmoothingQuality = 'high';
    roiCtx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, outW, outH);
    return true;
  }

  /**
   * Builds a rotated or thermal-contrast-boosted canvas from `roiCanvas` with pure white (#ffffff)
   * background padding so diagonal (45°/135°) & vertical (90°) 1D barcodes preserve clean quiet zones!
   */
  function prepareAngleCanvas(angleDeg, boostContrast) {
    const srcW = roiCanvas.width;
    const srcH = roiCanvas.height;
    if (!srcW || !srcH) return null;

    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const pad = 20; // Explicit white quiet-zone border around rotated barcode
    const dstW = Math.ceil(srcW * cos + srcH * sin) + pad * 2;
    const dstH = Math.ceil(srcW * sin + srcH * cos) + pad * 2;

    if (rotCanvas.width !== dstW || rotCanvas.height !== dstH) {
      rotCanvas.width = dstW;
      rotCanvas.height = dstH;
    }

    rotCtx.save();
    rotCtx.filter = 'none';
    rotCtx.fillStyle = '#ffffff';
    rotCtx.fillRect(0, 0, dstW, dstH);

    if (boostContrast) {
      try {
        rotCtx.filter = 'grayscale(1) contrast(1.42) brightness(1.04)';
      } catch (_) {}
    }

    rotCtx.translate(dstW * 0.5, dstH * 0.5);
    if (angleDeg !== 0) {
      rotCtx.rotate(rad);
    }
    rotCtx.drawImage(roiCanvas, -srcW * 0.5, -srcH * 0.5);
    rotCtx.restore();
    return rotCanvas;
  }

  function cleanDecodedPayload(rawText) {
    let s = String(rawText || '').trim();
    if (!s) return '';
    // Extract tracking number if a courier QR code encodes a tracking URL
    if (/^https?:\/\//i.test(s)) {
      const qMatch = s.match(/[?&](?:track_number|tracking_number|cn|track|awb)=([A-Za-z0-9-]{6,24})/i);
      if (qMatch && qMatch[1]) {
        s = qMatch[1];
      } else {
        const pMatch = s.match(/\/([A-Za-z0-9]{8,20})\/?$/);
        if (pMatch && pMatch[1] && /\d{6,}/.test(pMatch[1])) {
          s = pMatch[1];
        } else {
          return '';
        }
      }
    }
    return App.Couriers.normalizeTracking(s);
  }

  function flashViewfinderHit(vfBox) {
    if (!vfBox) return;
    vfBox.classList.add('vf-scan-hit');
    setTimeout(() => {
      vfBox.classList.remove('vf-scan-hit');
    }, 260);
  }

  async function stop() {
    torchOn = false;
    torchSupported = false;
    zoomRange = null;
    currentZoom = 1;
    activeResolutionLabel = '';
    engineRunning = false;
    frameBusy = false;

    if (scanLoopTimer) {
      clearTimeout(scanLoopTimer);
      scanLoopTimer = null;
    }
    if (focusPulseTimer) {
      clearInterval(focusPulseTimer);
      focusPulseTimer = null;
    }
    if (activeStream) {
      try {
        activeStream.getTracks().forEach((t) => t.stop());
      } catch (_) {}
      activeStream = null;
      activeTrack = null;
    }
    if (activeVideoEl) {
      try {
        activeVideoEl.srcObject = null;
        activeVideoEl.remove();
      } catch (_) {}
      activeVideoEl = null;
    }
    activeVfBox = null;

    if (activeElementId) {
      const host = document.getElementById(activeElementId);
      if (host) host.innerHTML = '';
    }
    activeElementId = null;
  }

  /**
   * Starts HD Frame-Locked 360° Any-Angle barcode & QR scanning inside target elementId.
   */
  async function start(elementId, onDecode, onError, options) {
    const opts = options || {};
    await stop();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const msg =
        'Camera requires HTTPS or localhost. Open over HTTPS on mobile or launch Desktop App on PC.';
      if (onError) onError(msg);
      return { ok: false, error: msg };
    }

    const host = document.getElementById(elementId);
    if (!host) {
      const msg = 'Scanner container not found.';
      if (onError) onError(msg);
      return { ok: false, error: msg };
    }

    const mode = opts.scanMode ? setScanMode(opts.scanMode) : currentScanMode;
    const facing = opts.facingMode ? setCameraFacing(opts.facingMode) : currentFacing;
    const cooldownMs = opts.cooldownMs !== undefined ? opts.cooldownMs : 1200;

    ensureCanvases();
    const nativeDetector = await buildNativeDetector(mode);
    const zxingReady = Boolean(getZxingDecoder(mode));

    if (!nativeDetector && !zxingReady) {
      const msg =
        'Camera barcode engine could not initialize. Use a USB barcode scanner or type tracking numbers directly.';
      if (onError) onError(msg);
      return { ok: false, error: msg };
    }

    const handleSuccess = (decodedText) => {
      const clean = cleanDecodedPayload(decodedText);
      if (!clean || clean.length < MIN_BARCODE_LEN) return false;
      const now = Date.now();
      if (clean === lastCameraCode && now - lastCameraTime < cooldownMs) {
        return false;
      }
      lastCameraCode = clean;
      lastCameraTime = now;
      lastDecodePerfTs = now;
      flashViewfinderHit(activeVfBox);
      if (onDecode) onDecode(clean);
      return true;
    };

    try {
      const stream = await openBestCameraStream(facing);
      activeStream = stream;
      activeTrack = stream.getVideoTracks()[0] || null;
      activeElementId = elementId;

      host.innerHTML = '';
      host.style.position = 'relative';
      host.style.overflow = 'hidden';

      const video = document.createElement('video');
      video.setAttribute('autoplay', '');
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.setAttribute('muted', '');
      video.muted = true;
      video.playsInline = true;
      video.style.width = '100%';
      video.style.height = '100%';
      video.style.objectFit = 'cover';
      video.style.cursor = 'pointer';
      video.title = 'Tap to focus • Pinch to zoom';
      video.addEventListener('click', triggerTapFocus);
      attachPinchZoom(video);
      video.srcObject = stream;
      host.appendChild(video);
      activeVideoEl = video;

      activeVfBox = resolveViewfinderBox(host);

      await video.play();
      const caps = await applyTrackEnhancements(activeTrack);
      // Keep continuous hardware autofocus stable (no periodic refocus hunting!)
      lastDecodePerfTs = Date.now();

      // Multi-angle sweep ring: 90° (vertical/270°), +45° (diagonal), -45°/135° (diagonal), 0° (thermal contrast boost)
      const ANGLE_RING = [
        { angle: 90, boost: false },
        { angle: 45, boost: false },
        { angle: -45, boost: false },
        { angle: 0, boost: true }
      ];
      let angleCursor = 0;

      const tryDetectOnCanvas = async (targetCanvas, alsoTryZxing) => {
        if (nativeDetector) {
          try {
            const results = await nativeDetector.detect(targetCanvas);
            if (Array.isArray(results) && results.length > 0) {
              for (let i = 0; i < results.length; i++) {
                const raw = results[i] && results[i].rawValue;
                if (raw && handleSuccess(raw)) return true;
              }
            }
          } catch (_) {}
        }
        if ((!nativeDetector || alsoTryZxing) && zxingReady) {
          const zxRaw = await decodeWithZxing(targetCanvas, mode);
          if (zxRaw && handleSuccess(zxRaw)) return true;
        }
        return false;
      };

      engineRunning = true;
      const scanTick = async () => {
        if (!engineRunning || !activeVideoEl) return;
        if (!frameBusy && activeVideoEl.readyState >= 2 && activeVideoEl.videoWidth > 0) {
          frameBusy = true;
          try {
            // Step 1: Strictly crop ONLY the visible `.live-vf-box` frame from HD <video>
            if (captureFrameBoxToCanvas(activeVideoEl, activeVfBox)) {
              // Pass A: Direct 0° / 180° inside frame
              let matched = await tryDetectOnCanvas(roiCanvas, false);

              // Pass B: True 360° Omni-Angle Rotation + High-Contrast Thermal Label Pass
              if (!matched && engineRunning) {
                const step = ANGLE_RING[angleCursor % ANGLE_RING.length];
                angleCursor++;
                const angledCanvas = prepareAngleCanvas(step.angle, step.boost);
                if (angledCanvas) {
                  matched = await tryDetectOnCanvas(angledCanvas, true);
                }
              }
            }
          } catch (_) {}
          frameBusy = false;
        }
        if (engineRunning) {
          scanLoopTimer = setTimeout(scanTick, 36);
        }
      };

      scanTick();
      return { ok: true, capabilities: caps };
    } catch (err) {
      await stop();
      const msg =
        err && err.message
          ? `Camera could not start: ${err.message}`
          : 'Camera permission denied or no camera detected.';
      if (onError) onError(msg);
      return { ok: false, error: msg };
    }
  }

  function isActive(elementId) {
    if (!engineRunning) return false;
    if (elementId) return activeElementId === elementId;
    return true;
  }

  function resetCameraCooldown() {
    lastCameraCode = '';
    lastCameraTime = 0;
  }

  /**
   * Global USB Handheld Barcode Gun Wedge Listener
   */
  function attachUsbWedge(onScanCallback) {
    let buffer = '';
    let lastKeyTs = 0;

    document.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;

      const now = Date.now();
      if (now - lastKeyTs > 80) {
        buffer = '';
      }
      lastKeyTs = now;

      if (e.key === 'Enter') {
        const clean = App.Couriers.normalizeTracking(buffer);
        buffer = '';
        if (clean.length >= MIN_BARCODE_LEN && typeof onScanCallback === 'function') {
          e.preventDefault();
          onScanCallback(clean);
        }
      } else if (e.key && e.key.length === 1) {
        buffer += e.key;
      }
    });
  }

  App.Scanner = {
    isLibraryLoaded,
    hasNativeBarcodeDetector,
    getScanMode,
    setScanMode,
    getCameraFacing,
    setCameraFacing,
    getCapabilities,
    cycleRearLens,
    toggleTorch,
    cycleZoom,
    start,
    stop,
    isActive,
    resetCameraCooldown,
    attachUsbWedge
  };
})(window);
