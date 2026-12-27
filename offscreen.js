// Downloads a recording without the desktop helper. It runs in an offscreen document, so the download
// continues when the side panel is closed. The video goes to a temporary private file first; the
// service worker then hands that file to Chrome's own downloads.
const TEMP_FILE = "recording.part";
const PROGRESS_INTERVAL_MS = 500;
const SPEED_WINDOW = 6; // intervals, so the shown speed averages the last 3 seconds
const STALL_LIMIT_MS = 5 * 60 * 1000;

function describeError(err, stalled) {
  if (stalled) return "The connection stopped sending data. Try again.";
  if (err?.name === "QuotaExceededError") return "Not enough free disk space for this recording.";
  if (err instanceof TypeError) return "The connection was lost. Try again.";
  return String(err?.message || err);
}

async function run({ token, url }) {
  const report = (type, extra) => chrome.runtime.sendMessage({ type, token, ...extra }).catch(() => {});
  const abort = new AbortController();
  let stalled = false;
  let stallTimer = null;
  let progressTimer = null;
  let writable = null;
  let received = 0;
  let needsReload = false; // true when only a fresh link from the recording page can help

  const watchForStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stalled = true;
      abort.abort();
    }, STALL_LIMIT_MS);
  };

  try {
    watchForStall();
    const response = await fetch(url, { credentials: "include", cache: "no-store", signal: abort.signal });
    if ([401, 403, 404, 410].includes(response.status)) {
      needsReload = true;
      throw new Error("Zoom no longer accepts this link. Reload the recording page to get a new one.");
    }
    if (!response.ok) throw new Error(`Zoom refused the download (HTTP ${response.status}).`);
    if ((response.headers.get("content-type") || "").includes("text/html")) {
      needsReload = true;
      throw new Error("Zoom sent a web page, not the video. Reload the recording page and check you are signed in.");
    }

    const total = Number(response.headers.get("content-length")) || 0;
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(TEMP_FILE, { create: true });
    writable = await handle.createWritable();

    const samples = [{ at: performance.now(), bytes: 0 }];
    progressTimer = setInterval(() => {
      const sample = { at: performance.now(), bytes: received };
      samples.push(sample);
      if (samples.length > SPEED_WINDOW + 1) samples.shift();
      const seconds = (sample.at - samples[0].at) / 1000;
      report("OFFSCREEN_PROGRESS", {
        progress: {
          receivedBytes: received,
          totalBytes: total,
          percent: total ? (received * 100) / total : 0,
          bytesPerSecond: Math.round((sample.bytes - samples[0].bytes) / seconds)
        }
      });
    }, PROGRESS_INTERVAL_MS);

    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value);
      received += value.byteLength;
      watchForStall();
    }
    await writable.close();
    writable = null;
    clearInterval(progressTimer);
    const file = await handle.getFile();
    await report("OFFSCREEN_DONE", { blobUrl: URL.createObjectURL(file.slice(0, file.size, "video/mp4")) });
  } catch (err) {
    clearInterval(progressTimer);
    await writable?.abort().catch(() => {});
    await report("OFFSCREEN_FAILED", { error: describeError(err, stalled), needsReload });
  } finally {
    clearTimeout(stallTimer);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "OFFSCREEN_START") run(msg);
});
