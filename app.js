(() => {
  "use strict";

  const DB_NAME = "TZVideoExtractorDB";
  const DB_VERSION = 1;
  const STORE_NAME = "videos";
  const CACHE_KEY = "active_video";
  const PAGE_SIZE = 16;

  const state = {
    videoFile: null,
    videoUrl: null,
    meta: {
      name: "",
      size: 0,
      duration: 0,
      width: 0,
      height: 0,
      detectedFps: null,
    },
    targetFps: 30,
    isCustomFps: false,
    format: "image/png",
    ext: "png",
    quality: 1.0,
    prefix: "TZ_",
    padding: 4,
    notificationsEnabled: true,
    isExtracting: false,
    cancelRequested: false,
    frames: [],
    zipInstance: null,
    currentPage: 1,
    worker: null,
    wakeLock: null,
    lightboxIndex: -1,
    rafPending: false,
    pendingPct: 0,
    pendingIndex: 0,
    pendingTotal: 0,
  };

  let el = {};

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "00:00";
    const hrs = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const secs = (sec % 60).toFixed(2).padStart(5, "0");
    return hrs > 0
      ? `${hrs}:${String(mins).padStart(2, "0")}:${secs}`
      : `${String(mins).padStart(2, "0")}:${secs}`;
  }


  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "--";
    if (seconds < 1) return "< 1s";
    const s = Math.ceil(seconds);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m ${rem}s`;
  }

  function showToast(message) {
    if (!el.toastContainer) return;
    while (el.toastContainer.children.length >= 2) {
      el.toastContainer.firstElementChild.remove();
    }
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.2s ease";
      setTimeout(() => toast.remove(), 220);
    }, 3000);
  }

  let currentMobileSection = "panelSource";

  function pushNavState(navState) {
    try {
      history.pushState(navState, "", "");
    } catch {
      // ignore in restricted environments
    }
  }

  function switchMobileSection(sectionId, pushHistory = true) {
    currentMobileSection = sectionId;
    el.sectionPanels.forEach((p) => {
      p.classList.toggle("mobile-active", p.id === sectionId);
    });
    el.mobileNavBtns.forEach((b) => {
      b.classList.toggle("active", b.dataset.section === sectionId);
    });
    if (pushHistory && sectionId !== "panelSource") {
      if (history.state?.section !== sectionId) {
        pushNavState({ section: sectionId });
      }
    }
  }

  // IndexedDB Cache Layer
  function openDB() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveVideoToCache(file) {
    try {
      const db = await openDB();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(
          {
            blob: file,
            name: file.name,
            size: file.size,
            type: file.type,
            cachedAt: Date.now(),
          },
          CACHE_KEY
        );
        tx.oncomplete = () => {
          updateCacheBadge(true, file.size);
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      updateCacheBadge(false, 0);
    }
  }

  async function loadVideoFromCache() {
    try {
      const db = await openDB();
      return new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(CACHE_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function clearVideoCache() {
    if (state.isExtracting) {
      showToast("Stop extraction before clearing cache.");
      return;
    }
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(CACHE_KEY);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    } catch {
      // ignore
    }
    resetVideoState();
    updateCacheBadge(false, 0);
    showToast("Browser cache cleared.");
  }

  function updateCacheBadge(cached, sizeBytes) {
    if (cached) {
      el.cacheDot.classList.add("active");
      el.cacheStatusText.textContent = `Cached (${formatBytes(sizeBytes)})`;
    } else {
      el.cacheDot.classList.remove("active");
      el.cacheStatusText.textContent = "Cache Empty";
    }
  }

  // Background-safe Web Worker Ticker
  function createTickerWorker() {
    try {
      return new Worker("worker.js");
    } catch {
      const code = `
        let running = false, timerId = null;
        self.onmessage = (e) => {
          const { type, delayMs = 0 } = e.data || {};
          if (type === "START") { running = true; self.postMessage({ type: "TICK" }); }
          else if (type === "NEXT") {
            if (!running) return;
            if (timerId !== null) clearTimeout(timerId);
            timerId = setTimeout(() => { timerId = null; if (running) self.postMessage({ type: "TICK" }); }, delayMs);
          } else if (type === "STOP") {
            running = false;
            if (timerId !== null) { clearTimeout(timerId); timerId = null; }
          }
        };
      `;
      const blob = new Blob([code], { type: "application/javascript" });
      return new Worker(URL.createObjectURL(blob));
    }
  }

  // Notifications
  function initNotifications() {
    if (!("Notification" in window)) {
      el.btnNotifyPerm.classList.add("hidden");
      return;
    }
    if (Notification.permission === "default") {
      el.notifyBanner.classList.remove("hidden");
    }
  }

  async function requestNotificationPermission() {
    if (!("Notification" in window)) {
      showToast("Notifications are not supported in this browser.");
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      el.notifyBanner.classList.add("hidden");
      if (perm === "granted") {
        state.notificationsEnabled = true;
        el.toggleNotify.checked = true;
        showToast("Notifications enabled.");
      } else {
        showToast("Notification permission was not granted.");
      }
    } catch {
      showToast("Could not request notification permission.");
    }
  }

  function sendCompletionNotification(count) {
    if (
      state.notificationsEnabled &&
      "Notification" in window &&
      Notification.permission === "granted"
    ) {
      try {
        new Notification("TZ Video to Image Extractor", {
          body: `Extraction complete: ${count} frames ready for ZIP download.`,
        });
      } catch {
        // ignore
      }
    }
  }

  // Video Loading & Metadata Analysis
  function resetVideoState() {
    if (state.videoUrl) {
      URL.revokeObjectURL(state.videoUrl);
      state.videoUrl = null;
    }
    state.videoFile = null;
    state.meta = { name: "", size: 0, duration: 0, width: 0, height: 0, detectedFps: null };
    el.sourceVideo.removeAttribute("src");
    el.sourceVideo.load();
    el.videoStage.classList.add("hidden");
    el.dropzone.classList.remove("hidden");
    if (el.mobileSourceActions) el.mobileSourceActions.classList.remove("hidden");
    el.btnReplaceVideo.classList.add("hidden");
    el.btnStartExtract.disabled = true;
    clearExtractedFrames();
    updateEstimate();
  }

  async function handleVideoUpload(file, fromCache = false) {
    if (!file) return;
    if (state.isExtracting) {
      showToast("Stop current extraction before loading a new video.");
      return;
    }

    if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
    clearExtractedFrames();

    state.videoFile = file;
    state.videoUrl = URL.createObjectURL(file);
    state.meta = {
      name: file.name || "cached_video.mp4",
      size: file.size || 0,
      duration: 0,
      width: 0,
      height: 0,
      detectedFps: null,
    };

    el.dropzone.classList.add("hidden");
    if (el.mobileSourceActions) el.mobileSourceActions.classList.add("hidden");
    el.videoStage.classList.remove("hidden");
    el.btnReplaceVideo.classList.remove("hidden");
    el.sourceVideo.src = state.videoUrl;

    el.metaName.textContent = state.meta.name;
    el.metaSize.textContent = formatBytes(state.meta.size);
    el.metaResolution.textContent = "Analyzing...";
    el.metaDuration.textContent = "Analyzing...";
    el.metaSourceFps.textContent = "Probing...";
    el.metaBitrate.textContent = "Calculating...";

    if (!fromCache) {
      await saveVideoToCache(file);
      showToast("Video saved to browser cache.");
    } else {
      updateCacheBadge(true, file.size);
    }

    el.sourceVideo.onloadedmetadata = async () => {
      const vid = el.sourceVideo;
      state.meta.duration = vid.duration || 0;
      state.meta.width = vid.videoWidth || 0;
      state.meta.height = vid.videoHeight || 0;

      el.metaResolution.textContent = `${state.meta.width} x ${state.meta.height}`;
      el.metaDuration.textContent = formatDuration(state.meta.duration);

      const bitrateBps = state.meta.duration > 0 ? (state.meta.size * 8) / state.meta.duration : 0;
      el.metaBitrate.textContent =
        bitrateBps > 1e6
          ? `${(bitrateBps / 1e6).toFixed(2)} Mbps`
          : `${Math.round(bitrateBps / 1000)} Kbps`;

      el.btnStartExtract.disabled = !(state.meta.duration > 0 && state.meta.width > 0);
      updateEstimate();

      const detected = await probeVideoFps(vid);
      state.meta.detectedFps = detected;
      el.metaSourceFps.textContent = detected ? `${detected} FPS` : "Standard / Variable";
    };

    el.sourceVideo.onerror = () => {
      showToast("Unable to decode this video format in the browser.");
      el.btnStartExtract.disabled = true;
    };
  }

  function probeVideoFps(video) {
    return new Promise((resolve) => {
      if (!("requestVideoFrameCallback" in video)) {
        resolve(null);
        return;
      }
      const prevMuted = video.muted;
      video.muted = true;
      let frames = 0;
      let firstMediaTime = null;
      let lastMediaTime = null;
      let settled = false;

      const finish = (fps) => {
        if (settled) return;
        settled = true;
        try {
          video.pause();
          video.currentTime = 0;
        } catch {
          // ignore
        }
        video.muted = prevMuted;
        resolve(fps);
      };

      const timeout = setTimeout(() => finish(null), 900);

      const onFrame = (_now, metadata) => {
        if (settled) return;
        frames += 1;
        if (firstMediaTime === null) firstMediaTime = metadata.mediaTime;
        lastMediaTime = metadata.mediaTime;
        const elapsed = lastMediaTime - firstMediaTime;
        if (frames >= 10 && elapsed > 0.12) {
          clearTimeout(timeout);
          const rawFps = (frames - 1) / elapsed;
          const common = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120];
          const closest = common.reduce((a, b) =>
            Math.abs(b - rawFps) < Math.abs(a - rawFps) ? b : a
          );
          const finalFps = Math.abs(closest - rawFps) < 1.2 ? closest : Math.round(rawFps * 10) / 10;
          finish(finalFps);
        } else {
          video.requestVideoFrameCallback(onFrame);
        }
      };

      const playPromise = video.play();
      if (playPromise && typeof playPromise.then === "function") {
        playPromise
          .then(() => {
            if (!settled) video.requestVideoFrameCallback(onFrame);
          })
          .catch(() => {
            clearTimeout(timeout);
            finish(null);
          });
      } else {
        clearTimeout(timeout);
        finish(null);
      }
    });
  }

  // Frame Naming & Estimates
  function formatFrameName(index) {
    const prefix = (state.prefix || "TZ_").replace(/[\\/:*?"<>|]/g, "_");
    const num = String(index + 1).padStart(state.padding, "0");
    return `${prefix}${num}.${state.ext}`;
  }

  function updateEstimate() {
    const fps = state.targetFps;
    el.fpsLabel.textContent = `${fps} FPS`;
    if (!state.meta.duration || fps <= 0) {
      el.estimatedFrames.textContent = `0 frames (${formatFrameName(0)}...)`;
      return;
    }
    const total = Math.max(1, Math.floor(state.meta.duration * fps));
    el.estimatedFrames.textContent = `${total.toLocaleString()} frames (${formatFrameName(0)} - ${formatFrameName(total - 1)})`;
  }

  function scheduleProgressUI(pct, index, total, etaText) {
    state.pendingPct = pct;
    state.pendingIndex = index;
    state.pendingTotal = total;
    state.pendingEta = etaText;
    if (state.rafPending) return;
    state.rafPending = true;
    requestAnimationFrame(() => {
      state.rafPending = false;
      el.progressPct.textContent = `${state.pendingPct}%`;
      el.progressCount.textContent = `${state.pendingIndex.toLocaleString()} / ${state.pendingTotal.toLocaleString()} frames`;
      if (el.progressEta && state.pendingEta !== undefined) {
        el.progressEta.textContent = state.pendingEta;
      }
      el.progressFill.style.transform = `scaleX(${state.pendingPct / 100})`;
      el.progressTrack.setAttribute("aria-valuenow", String(state.pendingPct));
    });
  }

  // Frame Gallery & Pagination
  function clearExtractedFrames() {
    for (const f of state.frames) {
      if (f.url) URL.revokeObjectURL(f.url);
    }
    state.frames = [];
    state.zipInstance = null;
    state.currentPage = 1;
    el.btnDownloadZip.disabled = true;
    el.progressPct.textContent = "0%";
    el.progressCount.textContent = "0 / 0 frames";
    if (el.progressEta) el.progressEta.textContent = "Est. time: --";
    el.progressFill.style.transform = "scaleX(0)";
    el.progressTrack.setAttribute("aria-valuenow", "0");
    el.extractStateBadge.textContent = "Idle";
    el.zipInfoText.textContent = "Extract frames to build a ZIP archive (TZ_0001, TZ_0002...)";
    renderGallery();
  }

  let lastRenderedSignature = "";

  function renderGallery(force = false) {
    const total = state.frames.length;
    el.galleryCountBadge.textContent = `${total.toLocaleString()} items`;

    if (total === 0) {
      lastRenderedSignature = "";
      el.galleryEmpty.classList.remove("hidden");
      el.galleryGrid.classList.add("hidden");
      el.paginationBar.classList.add("hidden");
      el.galleryGrid.innerHTML = "";
      return;
    }

    el.galleryEmpty.classList.add("hidden");
    el.galleryGrid.classList.remove("hidden");

    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.currentPage > totalPages) state.currentPage = totalPages;

    const start = (state.currentPage - 1) * PAGE_SIZE;
    const end = Math.min(start + PAGE_SIZE, total);

    if (totalPages > 1) {
      el.paginationBar.classList.remove("hidden");
      el.pageInfo.textContent = `Page ${state.currentPage} of ${totalPages}`;
      el.btnPrevPage.disabled = state.currentPage <= 1;
      el.btnNextPage.disabled = state.currentPage >= totalPages;
    } else {
      el.paginationBar.classList.add("hidden");
    }

    const sig = `${state.currentPage}:${start}:${end}`;
    if (!force && sig === lastRenderedSignature) {
      return;
    }
    lastRenderedSignature = sig;

    const slice = state.frames.slice(start, end);

    const frag = document.createDocumentFragment();
    for (let i = 0; i < slice.length; i++) {
      const globalIdx = start + i;
      const frame = slice[i];
      const card = document.createElement("div");
      card.className = "frame-card";
      card.innerHTML = `
        <div class="frame-thumb-wrap" data-idx="${globalIdx}">
          <img class="frame-thumb" src="${frame.url}" alt="${frame.name}" loading="lazy" decoding="async" />
        </div>
        <div class="frame-meta">
          <span class="frame-name" title="${frame.name}">${frame.name}</span>
          <button type="button" class="btn btn-icon btn-sm" data-dl="${globalIdx}" title="Download ${frame.name}" aria-label="Download ${frame.name}">
            <img src="assets/icons/download.svg" alt="" class="icon icon-sm" />
          </button>
        </div>
      `;
      frag.appendChild(card);
    }

    el.galleryGrid.innerHTML = "";
    el.galleryGrid.appendChild(frag);
  }

  // Core Frame-by-Frame Extractor (MediaCodec-Safe Pool + Zero-Black-Frame Surface Guard)
  async function startExtraction() {
    if (!state.videoFile || state.isExtracting) return;
    if (!Number.isFinite(state.targetFps) || state.targetFps <= 0) {
      showToast("Please enter a valid positive FPS value.");
      return;
    }

    // Pause preview player to free hardware MediaCodec decoder slot on mobile
    try {
      if (el.sourceVideo && !el.sourceVideo.paused) el.sourceVideo.pause();
    } catch {
      // ignore
    }

    clearExtractedFrames();
    state.isExtracting = true;
    state.cancelRequested = false;
    state.zipInstance = typeof JSZip !== "undefined" ? new JSZip() : null;

    const width = state.meta.width;
    const height = state.meta.height;
    const duration = state.meta.duration;
    const fps = state.targetFps;
    const totalFrames = Math.max(1, Math.floor(duration * fps));

    el.btnStartExtract.disabled = true;
    el.btnCancelExtract.classList.remove("hidden");
    el.extractStateBadge.textContent = "Extracting...";
    el.zipInfoText.textContent = "High-speed extraction running...";
    if (el.progressEta) el.progressEta.textContent = "Est. time: calculating...";

    if (window.innerWidth < 900) {
      switchMobileSection("panelGallery");
    }

    if ("wakeLock" in navigator) {
      try {
        state.wakeLock = await navigator.wakeLock.request("screen");
      } catch {
        // ignore
      }
    }

    // Keep decoder pool within mobile hardware MediaCodec limits (2 on mobile, up to 3 on desktop)
    const isMobile = window.innerWidth < 900;
    const poolSize = totalFrames < 6 ? 1 : (isMobile ? 2 : 3);

    const results = new Array(totalFrames);
    let completed = 0;
    const startTimeMs = performance.now();
    let lastTickMs = startTimeMs;
    let emaFrameMs = 0;

    const thumbW = Math.min(360, width);
    const thumbH = Math.max(1, Math.round((height / width) * thumbW));

    const waitUntilVisible = () => {
      if (!document.hidden) return Promise.resolve();
      return new Promise((resolve) => {
        const onVis = () => {
          if (!document.hidden) {
            document.removeEventListener("visibilitychange", onVis);
            // Allow 180ms for mobile GPU SurfaceTexture to re-attach after returning from another app
            setTimeout(() => {
              lastTickMs = performance.now();
              resolve();
            }, 180);
          }
        };
        document.addEventListener("visibilitychange", onVis);
      });
    };

    const isSurfaceBlack = (tCtx) => {
      try {
        const data = tCtx.getImageData(0, 0, thumbW, thumbH).data;
        const step = Math.max(4, Math.floor(data.length / (4 * 32)) * 4);
        for (let p = 0; p < data.length; p += step) {
          if (data[p] > 2 || data[p + 1] > 2 || data[p + 2] > 2) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    };

    const makeCanvasEncoder = () => {
      const useOffscreen = typeof OffscreenCanvas !== "undefined";
      const canvas = useOffscreen ? new OffscreenCanvas(width, height) : document.createElement("canvas");
      if (!useOffscreen) {
        canvas.width = width;
        canvas.height = height;
      }
      const ctx = canvas.getContext("2d", { alpha: state.format === "image/png" });
      const quality = state.format === "image/png" ? undefined : state.quality;

      const tCanvas = useOffscreen ? new OffscreenCanvas(thumbW, thumbH) : document.createElement("canvas");
      if (!useOffscreen) {
        tCanvas.width = thumbW;
        tCanvas.height = thumbH;
      }
      const tCtx = tCanvas.getContext("2d", { willReadFrequently: true, alpha: false });

      const toBlobSafe = (c, type, q) => {
        if (useOffscreen && typeof c.convertToBlob === "function") {
          return c.convertToBlob({ type, quality: q });
        }
        return new Promise((resolve) => c.toBlob((b) => resolve(b), type, q));
      };

      return async (videoEl, allowBlack) => {
        if (document.hidden || videoEl.readyState < 2) {
          throw new Error("Surface suspended");
        }
        if (typeof createImageBitmap === "function") {
          const bitmap = await createImageBitmap(videoEl);
          ctx.drawImage(bitmap, 0, 0, width, height);
          tCtx.drawImage(bitmap, 0, 0, thumbW, thumbH);
          bitmap.close();
        } else {
          ctx.drawImage(videoEl, 0, 0, width, height);
          tCtx.drawImage(videoEl, 0, 0, thumbW, thumbH);
        }

        if (!allowBlack && isSurfaceBlack(tCtx)) {
          throw new Error("Blank GPU surface detected");
        }

        const [blob, thumbBlob] = await Promise.all([
          toBlobSafe(canvas, state.format, quality),
          toBlobSafe(tCanvas, "image/jpeg", 0.78),
        ]);
        return { blob, thumbBlob };
      };
    };

    const createDecoderVideo = () => {
      return new Promise((resolve, reject) => {
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        v.preload = "auto";
        v.src = state.videoUrl;
        const onReady = () => {
          v.removeEventListener("loadeddata", onReady);
          v.removeEventListener("error", onErr);
          resolve(v);
        };
        const onErr = () => {
          v.removeEventListener("loadeddata", onReady);
          v.removeEventListener("error", onErr);
          reject(new Error("Decoder init failed"));
        };
        v.addEventListener("loadeddata", onReady, { once: true });
        v.addEventListener("error", onErr, { once: true });
      });
    };

    const seekVideo = (v, timeSec, forceSeek = false) => {
      return new Promise((resolve) => {
        const clamped = Math.min(Math.max(0, timeSec), Math.max(0, duration - 0.0001));
        if (!forceSeek && Math.abs(v.currentTime - clamped) < 0.0005 && v.readyState >= 2) {
          resolve();
          return;
        }
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            v.removeEventListener("seeked", onSeeked);
            resolve();
          }
        }, 3000);
        const onSeeked = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve();
          }
        };
        v.addEventListener("seeked", onSeeked, { once: true });
        v.currentTime = clamped;
      });
    };

    const runChunk = async (startIdx, endIdx) => {
      let v;
      try {
        v = await createDecoderVideo();
      } catch {
        return;
      }
      const encodeFrame = makeCanvasEncoder();
      try {
        for (let i = startIdx; i < endIdx; i++) {
          if (state.cancelRequested) break;

          let captured = null;
          for (let attempt = 0; attempt < 4; attempt++) {
            if (state.cancelRequested) break;
            if (document.hidden) {
              if (el.progressEta) el.progressEta.textContent = "Paused in background — returns on focus";
              await waitUntilVisible();
            }
            if (state.cancelRequested) break;

            const forceReSeek = attempt > 0;
            await seekVideo(v, i / fps, forceReSeek);
            if (document.hidden) continue;

            try {
              // Allow pure black only on final attempt if video frame itself is genuinely black
              captured = await encodeFrame(v, attempt === 3);
              if (captured && captured.blob) break;
            } catch {
              await new Promise((r) => setTimeout(r, 90));
            }
          }

          if (state.cancelRequested) break;

          if (captured && captured.blob) {
            results[i] = {
              name: formatFrameName(i),
              blob: captured.blob,
              thumbBlob: captured.thumbBlob || captured.blob,
            };
          }

          completed += 1;
          const now = performance.now();
          const dt = now - lastTickMs;
          lastTickMs = now;
          if (dt > 0 && dt < 2500) {
            emaFrameMs = emaFrameMs === 0 ? dt : emaFrameMs * 0.85 + dt * 0.15;
          }

          const pct = Math.min(100, Math.round((completed / totalFrames) * 100));
          let etaStr = "Est. time: calculating...";
          if (completed >= 4 && emaFrameMs > 0) {
            const remSec = ((totalFrames - completed) * emaFrameMs) / 1000;
            etaStr = `Est. remaining: ${formatEta(remSec)}`;
          }
          scheduleProgressUI(pct, completed, totalFrames, etaStr);
        }
      } finally {
        v.removeAttribute("src");
        v.load();
      }
    };

    const chunkSize = Math.ceil(totalFrames / poolSize);
    const tasks = [];
    for (let w = 0; w < poolSize; w++) {
      const s = w * chunkSize;
      const e = Math.min(totalFrames, s + chunkSize);
      if (s < e) tasks.push(runChunk(s, e));
    }

    await Promise.all(tasks);

    if (state.wakeLock) {
      state.wakeLock.release().catch(() => {});
      state.wakeLock = null;
    }

    for (let i = 0; i < totalFrames; i++) {
      const item = results[i];
      if (item && item.blob) {
        const thumbUrl = URL.createObjectURL(item.thumbBlob);
        state.frames.push({ name: item.name, blob: item.blob, url: thumbUrl });
        if (state.zipInstance) {
          state.zipInstance.file(item.name, item.blob);
        }
      }
    }

    const totalElapsed = ((performance.now() - startTimeMs) / 1000).toFixed(1);
    state.isExtracting = false;
    el.btnStartExtract.disabled = false;
    el.btnCancelExtract.classList.add("hidden");

    renderGallery(true);

    if (state.cancelRequested) {
      el.extractStateBadge.textContent = "Stopped";
      if (el.progressEta) el.progressEta.textContent = `Stopped (${totalElapsed}s)`;
      el.zipInfoText.textContent = `Stopped at ${state.frames.length.toLocaleString()} frames.`;
      if (state.frames.length > 0 && state.zipInstance) {
        el.btnDownloadZip.disabled = false;
      }
      showToast("Extraction stopped.");
    } else {
      el.extractStateBadge.textContent = "Complete";
      if (el.progressEta) el.progressEta.textContent = `Completed in ${totalElapsed}s`;
      el.zipInfoText.textContent = `${state.frames.length.toLocaleString()} frames ready in ZIP archive.`;
      el.btnDownloadZip.disabled = state.frames.length === 0 || !state.zipInstance;
      showToast(`Extracted ${state.frames.length.toLocaleString()} frames in ${totalElapsed}s.`);
      sendCompletionNotification(state.frames.length);
    }
  }

  // ZIP Download
  async function downloadZipArchive() {
    if (!state.zipInstance || state.frames.length === 0) {
      showToast("ZIP packager unavailable or no frames extracted.");
      return;
    }
    el.btnDownloadZip.disabled = true;
    const labelSpan = el.btnDownloadZip.querySelector("span");
    const origText = labelSpan.textContent;
    labelSpan.textContent = "Building ZIP...";

    try {
      const zipBlob = await state.zipInstance.generateAsync(
        { type: "blob", compression: "STORE" },
        (meta) => {
          el.zipInfoText.textContent = `Packaging ZIP: ${Math.round(meta.percent)}%`;
        }
      );
      const baseName = (state.meta.name || "video").replace(/\.[^.]+$/, "");
      const url = URL.createObjectURL(zipBlob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `TZ_Frames_${baseName}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      el.zipInfoText.textContent = `ZIP downloaded (${formatBytes(zipBlob.size)}).`;
      showToast("ZIP archive downloaded.");
    } catch {
      showToast("Failed to generate ZIP archive.");
    } finally {
      el.btnDownloadZip.disabled = false;
      labelSpan.textContent = origText;
    }
  }

  function bindEvents() {
    // Mobile Section Tabs
    el.mobileNavBtns.forEach((btn) => {
      btn.addEventListener("click", () => switchMobileSection(btn.dataset.section));
    });

    // Upload
    el.dropzone.addEventListener("click", () => el.videoFileInput.click());
    el.dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        el.videoFileInput.click();
      }
    });
    el.btnReplaceVideo.addEventListener("click", () => el.videoFileInput.click());

    el.btnOpenGallery.addEventListener("click", () => el.videoGalleryInput.click());
    el.btnOpenFileManager.addEventListener("click", () => el.videoFileManagerInput.click());

    el.videoGalleryInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (file) handleVideoUpload(file, false);
      el.videoGalleryInput.value = "";
    });

    el.videoFileManagerInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (file) {
        if (file.type.startsWith("video/") || /\.(mp4|webm|mov|mkv|avi|m4v|3gp)$/i.test(file.name)) {
          handleVideoUpload(file, false);
        } else {
          showToast("Please select a valid video file.");
        }
      }
      el.videoFileManagerInput.value = "";
    });

    el.videoFileInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (file) handleVideoUpload(file, false);
      el.videoFileInput.value = "";
    });

    el.dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      el.dropzone.classList.add("drag-over");
    });
    el.dropzone.addEventListener("dragleave", () => {
      el.dropzone.classList.remove("drag-over");
    });
    el.dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      el.dropzone.classList.remove("drag-over");
      const file = e.dataTransfer?.files?.[0];
      if (file && file.type.startsWith("video/")) {
        handleVideoUpload(file, false);
      } else {
        showToast("Please drop a valid video file.");
      }
    });

    // FPS Presets & Custom
    el.fpsPresets.forEach((btn) => {
      btn.addEventListener("click", () => {
        el.fpsPresets.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const val = btn.dataset.fps;
        if (val === "custom") {
          state.isCustomFps = true;
          el.customFpsWrap.classList.remove("hidden");
          const parsed = parseFloat(el.customFpsInput.value);
          state.targetFps = Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
          el.customFpsInput.focus();
        } else {
          state.isCustomFps = false;
          el.customFpsWrap.classList.add("hidden");
          state.targetFps = parseFloat(val);
        }
        updateEstimate();
      });
    });

    el.customFpsInput.addEventListener("input", () => {
      const parsed = parseFloat(el.customFpsInput.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        state.targetFps = parsed;
        updateEstimate();
      }
    });

    // Format Buttons
    el.fmtBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        el.fmtBtns.forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.format = btn.dataset.format;
        state.ext = btn.dataset.ext;
        updateEstimate();
      });
    });

    // Extraction & ZIP
    el.btnStartExtract.addEventListener("click", startExtraction);
    el.btnCancelExtract.addEventListener("click", () => {
      state.cancelRequested = true;
    });
    el.btnDownloadZip.addEventListener("click", downloadZipArchive);

    // Pagination & Gallery Delegation
    el.btnPrevPage.addEventListener("click", () => {
      if (state.currentPage > 1) {
        state.currentPage -= 1;
        renderGallery();
      }
    });
    el.btnNextPage.addEventListener("click", () => {
      const maxPage = Math.ceil(state.frames.length / PAGE_SIZE);
      if (state.currentPage < maxPage) {
        state.currentPage += 1;
        renderGallery();
      }
    });

    el.galleryGrid.addEventListener("click", (e) => {
      const thumb = e.target.closest("[data-idx]");
      if (thumb) {
        openLightbox(parseInt(thumb.dataset.idx, 10));
        return;
      }
      const dlBtn = e.target.closest("[data-dl]");
      if (dlBtn) {
        downloadSingleFrame(parseInt(dlBtn.dataset.dl, 10));
      }
    });

    // Notifications
    el.btnNotifyPerm.addEventListener("click", requestNotificationPermission);
    el.btnAllowNotify.addEventListener("click", requestNotificationPermission);
    el.btnDismissNotify.addEventListener("click", () => {
      el.notifyBanner.classList.add("hidden");
    });

    // Settings Modal (with Back button support)
    const openSettings = () => {
      el.settingsModal.classList.remove("hidden");
      if (history.state?.modal !== "settings") {
        pushNavState({ section: currentMobileSection, modal: "settings" });
      }
    };
    const closeSettings = (fromPopState = false) => {
      el.settingsModal.classList.add("hidden");
      if (!fromPopState && history.state?.modal === "settings") {
        try { history.back(); } catch {}
      }
    };
    el.btnOpenSettings.addEventListener("click", openSettings);
    el.btnMoreSettings.addEventListener("click", openSettings);
    el.btnCloseSettings.addEventListener("click", () => closeSettings(false));
    el.settingsModal.addEventListener("click", (e) => {
      if (e.target === el.settingsModal) closeSettings(false);
    });

    el.qualitySlider.addEventListener("input", () => {
      state.quality = parseFloat(el.qualitySlider.value);
      el.qualityValueLabel.textContent = `${Math.round(state.quality * 100)}%`;
    });

    el.prefixInput.addEventListener("input", () => {
      state.prefix = el.prefixInput.value || "TZ_";
      updateEstimate();
    });

    el.paddingInput.addEventListener("input", () => {
      const p = parseInt(el.paddingInput.value, 10);
      state.padding = Number.isFinite(p) && p >= 1 && p <= 8 ? p : 4;
      updateEstimate();
    });

    el.toggleNotify.addEventListener("change", () => {
      state.notificationsEnabled = el.toggleNotify.checked;
      if (state.notificationsEnabled && "Notification" in window && Notification.permission === "default") {
        requestNotificationPermission();
      }
    });

    el.btnClearCache.addEventListener("click", clearVideoCache);

    // Lightbox Modal (with Back button support)
    const closeLightbox = (fromPopState = false) => {
      el.lightboxModal.classList.add("hidden");
      if (!fromPopState && history.state?.modal === "lightbox") {
        try { history.back(); } catch {}
      }
    };
    el.btnCloseLightbox.addEventListener("click", () => closeLightbox(false));
    el.lightboxModal.addEventListener("click", (e) => {
      if (e.target === el.lightboxModal) closeLightbox(false);
    });
    el.btnLightboxDownload.addEventListener("click", () => {
      if (state.lightboxIndex >= 0) downloadSingleFrame(state.lightboxIndex);
    });

    // Hardware / Browser Back Button Navigation
    window.addEventListener("popstate", (e) => {
      if (!el.lightboxModal.classList.contains("hidden")) {
        closeLightbox(true);
        return;
      }
      if (!el.settingsModal.classList.contains("hidden")) {
        closeSettings(true);
        return;
      }
      const targetSection = e.state?.section || "panelSource";
      switchMobileSection(targetSection, false);
    });

    // Global Escape key handler for modals
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!el.lightboxModal.classList.contains("hidden")) closeLightbox(false);
        if (!el.settingsModal.classList.contains("hidden")) closeSettings(false);
      }
    });
  }

  let activeLightboxUrl = null;

  function openLightbox(idx) {
    const frame = state.frames[idx];
    if (!frame) return;
    if (activeLightboxUrl) {
      URL.revokeObjectURL(activeLightboxUrl);
      activeLightboxUrl = null;
    }
    state.lightboxIndex = idx;
    el.lightboxTitle.textContent = frame.name;
    activeLightboxUrl = URL.createObjectURL(frame.blob);
    el.lightboxImg.src = activeLightboxUrl;
    el.lightboxModal.classList.remove("hidden");
    if (history.state?.modal !== "lightbox") {
      pushNavState({ section: currentMobileSection, modal: "lightbox" });
    }
  }

  function downloadSingleFrame(idx) {
    const frame = state.frames[idx];
    if (!frame) return;
    const fullUrl = URL.createObjectURL(frame.blob);
    const a = document.createElement("a");
    a.href = fullUrl;
    a.download = frame.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(fullUrl), 4000);
  }

  async function init() {
    el = {
      cacheDot: document.getElementById("cacheDot"),
      cacheStatusText: document.getElementById("cacheStatusText"),
      btnNotifyPerm: document.getElementById("btnNotifyPerm"),
      btnOpenSettings: document.getElementById("btnOpenSettings"),
      notifyBanner: document.getElementById("notifyBanner"),
      btnAllowNotify: document.getElementById("btnAllowNotify"),
      btnDismissNotify: document.getElementById("btnDismissNotify"),
      sectionPanels: document.querySelectorAll(".section-panel"),
      mobileNavBtns: document.querySelectorAll(".mobile-nav-btn"),
      btnReplaceVideo: document.getElementById("btnReplaceVideo"),
      videoFileInput: document.getElementById("videoFileInput"),
      videoGalleryInput: document.getElementById("videoGalleryInput"),
      videoFileManagerInput: document.getElementById("videoFileManagerInput"),
      mobileSourceActions: document.getElementById("mobileSourceActions"),
      btnOpenGallery: document.getElementById("btnOpenGallery"),
      btnOpenFileManager: document.getElementById("btnOpenFileManager"),
      dropzone: document.getElementById("dropzone"),
      videoStage: document.getElementById("videoStage"),
      sourceVideo: document.getElementById("sourceVideo"),
      metaName: document.getElementById("metaName"),
      metaResolution: document.getElementById("metaResolution"),
      metaDuration: document.getElementById("metaDuration"),
      metaSourceFps: document.getElementById("metaSourceFps"),
      metaBitrate: document.getElementById("metaBitrate"),
      metaSize: document.getElementById("metaSize"),
      btnMoreSettings: document.getElementById("btnMoreSettings"),
      fpsLabel: document.getElementById("fpsLabel"),
      fpsPresets: document.querySelectorAll(".fps-preset"),
      customFpsWrap: document.getElementById("customFpsWrap"),
      customFpsInput: document.getElementById("customFpsInput"),
      fmtBtns: document.querySelectorAll(".fmt-btn"),
      estimatedFrames: document.getElementById("estimatedFrames"),
      btnStartExtract: document.getElementById("btnStartExtract"),
      btnCancelExtract: document.getElementById("btnCancelExtract"),
      extractStateBadge: document.getElementById("extractStateBadge"),
      progressPct: document.getElementById("progressPct"),
      progressCount: document.getElementById("progressCount"),
      progressEta: document.getElementById("progressEta"),
      progressFill: document.getElementById("progressFill"),
      progressTrack: document.querySelector(".progress-track"),
      zipInfoText: document.getElementById("zipInfoText"),
      btnDownloadZip: document.getElementById("btnDownloadZip"),
      galleryCountBadge: document.getElementById("galleryCountBadge"),
      galleryEmpty: document.getElementById("galleryEmpty"),
      galleryGrid: document.getElementById("galleryGrid"),
      paginationBar: document.getElementById("paginationBar"),
      btnPrevPage: document.getElementById("btnPrevPage"),
      btnNextPage: document.getElementById("btnNextPage"),
      pageInfo: document.getElementById("pageInfo"),
      settingsModal: document.getElementById("settingsModal"),
      btnCloseSettings: document.getElementById("btnCloseSettings"),
      qualitySlider: document.getElementById("qualitySlider"),
      qualityValueLabel: document.getElementById("qualityValueLabel"),
      prefixInput: document.getElementById("prefixInput"),
      paddingInput: document.getElementById("paddingInput"),
      toggleNotify: document.getElementById("toggleNotify"),
      btnClearCache: document.getElementById("btnClearCache"),
      lightboxModal: document.getElementById("lightboxModal"),
      lightboxTitle: document.getElementById("lightboxTitle"),
      lightboxImg: document.getElementById("lightboxImg"),
      btnLightboxDownload: document.getElementById("btnLightboxDownload"),
      btnCloseLightbox: document.getElementById("btnCloseLightbox"),
      toastContainer: document.getElementById("toastContainer"),
    };

    bindEvents();
    initNotifications();
    updateEstimate();

    const cached = await loadVideoFromCache();
    if (cached && cached.blob) {
      const restoredFile = new File([cached.blob], cached.name || "cached_video.mp4", {
        type: cached.type || "video/mp4",
      });
      handleVideoUpload(restoredFile, true);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
