/**
 * TZ Video to Image Extractor - Background Ticker Worker
 * Keeps frame extraction scheduling active even when the browser tab is in the background.
 */
let running = false;
let timerId = null;

self.onmessage = (event) => {
  const { type, delayMs = 0 } = event.data || {};
  if (type === "START") {
    running = true;
    self.postMessage({ type: "TICK" });
  } else if (type === "NEXT") {
    if (!running) return;
    if (timerId !== null) clearTimeout(timerId);
    timerId = setTimeout(() => {
      timerId = null;
      if (running) self.postMessage({ type: "TICK" });
    }, delayMs);
  } else if (type === "STOP") {
    running = false;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }
};
