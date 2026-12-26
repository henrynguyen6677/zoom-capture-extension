const STATE_KEY = "game4_state_v1";
const NATIVE_HOST_NAME = "com.henry.zoomcurl";
let captureAttempt = null;
let downloadInProgress = false;

const OFFSCREEN_PAGE = "offscreen.html";
const REFERER_RULE = 1;
const COOKIE_RULE = 2;
const STALL_LIMIT_MS = 5 * 60 * 1000;
// Helpers released before 1.3.0 report only whole percents, which can be far apart for a big file.
const PERCENT_STALL_LIMIT_MS = 30 * 60 * 1000;

const state = {
  linksByTab: {}, // { [tabId]: CaptureItem[] }
  selectedUrl: "",
  selectedFromTab: null,
  selectedMeta: null,
  history: [],
  download: {
    id: null,
    status: "idle",
    filename: "",
    openPath: "",
    progressPct: 0,
    totalBytes: 0,
    receivedBytes: 0,
    error: "",
    startedAt: 0,
    endedAt: 0
  }
};

function now() {
  return Date.now();
}

function normalizeUrl(url) {
  if (!url || typeof url !== "string") return "";
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    u.hash = "";
    return u.toString();
  } catch {
    return trimmed;
  }
}

function isMediaUrl(url) {
  const u = normalizeUrl(url).toLowerCase();
  if (!u) return false;
  return (
    u.includes(".mp4") ||
    u.includes(".m3u8") ||
    u.includes(".m4s") ||
    u.includes(".ts") ||
    u.includes("videoplayback") ||
    u.includes("/cmr/replay/") ||
    u.includes("response-content-type=video")
  );
}

function scoreMediaUrl(url) {
  const u = url.toLowerCase();
  let score = 0;

  if (u.includes("/cmr/replay/")) score += 250;
  if (u.includes(".mp4")) score += 180;
  if (u.includes("response-content-type=video")) score += 120;
  if (u.includes("policy=") && u.includes("signature=")) score += 120;
  if (u.includes("key-pair-id=")) score += 60;
  if (u.includes("fid=") || u.includes("cid=")) score += 30;

  if (u.includes(".m3u8")) score -= 120;
  if (u.includes(".m4s") || u.includes(".ts")) score -= 180;
  if (u.includes("thumb") || u.includes("thumbnail") || u.includes("sprite") || u.includes("preview")) {
    score -= 120;
  }

  score += Math.min(50, Math.floor(url.length / 30));
  return score;
}

function safeHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isItemRelatedToHost(item, host) {
  if (!host) return true;
  const urlHost = safeHostname(item.url);
  const docHost = safeHostname(item.documentUrl || "");
  const initiatorHost = safeHostname(item.initiator || "");
  return [urlHost, docHost, initiatorHost].some((h) => h === host);
}

function makeCaptureItem(input) {
  const url = normalizeUrl(input.url || "");
  if (!url) return null;
  return {
    url,
    initiator: input.initiator || "",
    documentUrl: input.documentUrl || "",
    type: input.type || "",
    source: input.source || "network",
    requestHeaders: input.requestHeaders || [],
    seenAt: now()
  };
}

async function persistState() {
  await chrome.storage.local.set({ [STATE_KEY]: state });
}

async function hydrateState() {
  const raw = await chrome.storage.local.get(STATE_KEY);
  if (!raw || !raw[STATE_KEY]) return;

  const saved = raw[STATE_KEY];

  if (saved.linksByTab && typeof saved.linksByTab === "object") {
    for (const [tabId, arr] of Object.entries(saved.linksByTab)) {
      if (!Array.isArray(arr)) continue;

      state.linksByTab[tabId] = arr
        .map((item) => {
          if (typeof item === "string") {
            return makeCaptureItem({ url: item, source: "legacy" });
          }
          if (item && typeof item === "object") {
            return makeCaptureItem(item);
          }
          return null;
        })
        .filter(Boolean)
        .slice(0, 60);
    }
  }

  if (typeof saved.selectedUrl === "string") state.selectedUrl = saved.selectedUrl;
  if (typeof saved.selectedFromTab === "number" || saved.selectedFromTab === null) {
    state.selectedFromTab = saved.selectedFromTab;
  }
  if (saved.selectedMeta && typeof saved.selectedMeta === "object") {
    state.selectedMeta = saved.selectedMeta;
  }
  if (Array.isArray(saved.history)) {
    state.history = saved.history.filter((x) => x && x.kind === "download").slice(0, 40);
  }
  if (saved.download) state.download = { ...state.download, ...saved.download };

  // A helper download dies with the service worker. A browser download lives in the offscreen document.
  const d = state.download;
  if (isActiveDownload(d) && !(d.method === "browser" && await hasOffscreenDocument())) {
    if (d.method === "browser") await cleanUpBrowserDownload();
    d.status = "error";
    d.error = "Download was interrupted. Try again.";
    d.endedAt = now();
  }
}

function isActiveDownload(download) {
  return ["starting", "downloading", "saving"].includes(download.status);
}

function pushHistory(item) {
  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    at: now(),
    kind: item.kind || "event",
    status: item.status || "",
    url: item.url || "",
    file: item.file || "",
    filePath: item.filePath || "",
    downloadId: typeof item.downloadId === "number" ? item.downloadId : null
  };
  state.history.unshift(entry);
  state.history = state.history.slice(0, 40);
}

function resolveHistoryPath(item) {
  const p1 = String(item?.filePath || "").trim();
  if (p1) return p1;
  const p2 = String(item?.file || "").trim();
  if (p2.startsWith("/")) return p2;
  return "";
}

function ensureTabBucket(tabId) {
  if (!state.linksByTab[tabId]) {
    state.linksByTab[tabId] = [];
  }
  return state.linksByTab[tabId];
}

function addCapturedLink(tabId, input) {
  const item = makeCaptureItem(input);
  if (!item || !isMediaUrl(item.url)) return false;

  const bucket = ensureTabBucket(tabId);
  const idx = bucket.findIndex((x) => x.url === item.url);
  if (idx >= 0) {
    // Preserve existing requestHeaders if new item has none
    const existingHeaders = bucket[idx].requestHeaders;
    bucket[idx] = { ...bucket[idx], ...item, seenAt: now() };
    if (existingHeaders && existingHeaders.length > 0 && (!bucket[idx].requestHeaders || bucket[idx].requestHeaders.length === 0)) {
      bucket[idx].requestHeaders = existingHeaders;
    }
  } else {
    bucket.unshift(item);
  }

  bucket.sort((a, b) => b.seenAt - a.seenAt);
  state.linksByTab[tabId] = bucket.slice(0, 60);
  return true;
}

function getBestCaptureForTab(tabId, preferredHost = "") {
  const bucket = state.linksByTab[tabId] || [];
  if (!bucket.length) return null;

  const freshCutoff = now() - 3 * 60 * 1000;
  const sameHost = bucket.filter((item) => isItemRelatedToHost(item, preferredHost));
  const freshSameHost = sameHost.filter((item) => (item.seenAt || 0) >= freshCutoff);
  const freshAnyHost = bucket.filter((item) => (item.seenAt || 0) >= freshCutoff);

  const base = freshSameHost.length
    ? freshSameHost
    : (sameHost.length ? sameHost : (freshAnyHost.length ? freshAnyHost : bucket));

  const ranked = [...base].sort((a, b) => {
    const sa = scoreMediaUrl(a.url);
    const sb = scoreMediaUrl(b.url);
    if (sb !== sa) return sb - sa;
    return (b.seenAt || 0) - (a.seenAt || 0);
  });

  return ranked[0] || null;
}

function sanitizeFilenameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname || "";
    const last = pathname.split("/").filter(Boolean).pop() || "video.mp4";
    // The decoded segment can contain encoded separators (..%2F), so keep only a plain file name.
    const name = decodeURIComponent(last)
      .split(/[\\/]/).pop()
      .replace(/[\x00-\x1f<>:"|?*]/g, "_")
      .slice(-180)
      .replace(/^[.\s]+|[.\s]+$/g, "") || "video.mp4";
    return name.includes(".") ? name : `${name}.mp4`;
  } catch {
    return `video_${Date.now()}.mp4`;
  }
}

function sq(value) {
  return `'${String(value || "").replace(/'/g, `'\"'\"'`)}'`;
}

async function getCookiesForUrl(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    return (cookies || []).map((c) => `${c.name}=${c.value}`);
  } catch {
    return [];
  }
}

function uniq(values) {
  return [...new Set(values.filter(Boolean))];
}

function clearSelection() {
  state.selectedUrl = "";
  state.selectedFromTab = null;
  state.selectedMeta = null;
}

function getSelection() {
  const url = state.selectedUrl;
  const tabId = state.selectedFromTab;
  const meta = state.selectedMeta;
  return {
    id: url ? (meta?.captureId || JSON.stringify([tabId, url])) : "",
    url,
    tabId,
    referer: meta?.referer || "",
    pageUrl: meta?.pageUrl || ""
  };
}

function getNativeOutput(url) {
  // Relative to the home directory; helpers released before 1.3.0 resolve it the same way.
  return `Downloads/${sanitizeFilenameFromUrl(url).replace(/\.mp4$/i, ".full.mp4")}`;
}

async function buildCurlPayload(selection) {
  const { url, referer, pageUrl } = selection;
  if (!url) {
    throw new Error("No link available to export cURL.");
  }

  const cookiePairs = uniq([
    ...(await getCookiesForUrl(url)),
    ...(referer ? await getCookiesForUrl(referer) : []),
    ...(pageUrl ? await getCookiesForUrl(pageUrl) : [])
  ]);

  const cookieHeader = cookiePairs.join("; ");
  const output = getNativeOutput(url);
  const effectiveReferer = referer || pageUrl || "https://us06web.zoom.us/";
  const headers = [
    "Accept: */*",
    "Accept-Language: en,vi;q=0.9",
    "Cache-Control: no-cache",
    "Pragma: no-cache",
    `Referer: ${effectiveReferer}`,
    "Sec-Fetch-Dest: video",
    "Sec-Fetch-Mode: no-cors",
    "Sec-Fetch-Site: same-site",
    "User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
    'sec-ch-ua: "Chromium";v="146", "Not-A.Brand";v="24", "Google Chrome";v="146"',
    "sec-ch-ua-mobile: ?0",
    'sec-ch-ua-platform: "macOS"'
  ];

  return {
    url,
    output,
    cookieHeader,
    headers,
    referer: effectiveReferer
  };
}

async function buildCurlCommand(selection) {
  const payload = await buildCurlPayload(selection);

  const parts = [
    `curl ${sq(payload.url)} \\`
  ];

  for (const h of payload.headers) {
    parts.push(`  -H ${sq(h)} \\`);
  }

  if (payload.cookieHeader) {
    parts.push(`  -b ${sq(payload.cookieHeader)} \\`);
  }
  parts.push(`  -o ${sq(payload.output)}`);

  return parts.join("\n");
}

async function collectPageVideoUrls(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const out = [];

        const toAbs = (value) => {
          try {
            return new URL(value, window.location.href).toString();
          } catch {
            return "";
          }
        };

        const pushUrl = (u) => {
          const normalized = toAbs(u);
          if (!normalized) return;
          if (!out.includes(normalized)) out.push(normalized);
        };

        for (const v of document.querySelectorAll("video")) {
          if (v.currentSrc) pushUrl(v.currentSrc);
          if (v.src) pushUrl(v.src);
        }

        for (const s of document.querySelectorAll("video source")) {
          if (s.src) pushUrl(s.src);
        }

        return out;
      }
    });

    const all = [];
    for (const r of results || []) {
      if (Array.isArray(r.result)) all.push(...r.result);
    }
    return [...new Set(all)].filter(Boolean);
  } catch {
    return [];
  }
}

async function openUrlFromTabContext({ tabId, url, pageUrl }) {
  if (typeof tabId !== "number") return false;
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      args: [url, pageUrl],
      func: (u, sourcePage) => {
        const currentPage = new URL(window.location.href);
        currentPage.hash = "";
        if (sourcePage && currentPage.href !== sourcePage) return false;
        const a = document.createElement("a");
        a.href = u;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        document.body.appendChild(a);
        a.click();
        a.remove();
        return true;
      }
    });
    return result?.result === true;
  } catch {
    return false;
  }
}

function isNativeHostMissing(message) {
  const reason = message.trim().replace(/\.$/, "");
  return reason === "Specified native messaging host not found" ||
    reason === "Specified native messaging host host name is not registered";
}

function describeNativeError(err, fallback) {
  return String(err?.message || err || fallback);
}

function streamNativeDownload(payload, onProgress) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    let settled = false;
    let timeout = null;
    let lastProgress = null;
    const watchForStall = (limit) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish(new Error("The connection stopped sending data. Try again.")), limit);
    };
    watchForStall(STALL_LIMIT_MS);

    function finish(err, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { port.disconnect(); } catch {}
      if (err) reject(err);
      else resolve(data);
    }

    port.onMessage.addListener(async (msg) => {
      if (settled || !msg || typeof msg !== "object") return;
      if (msg.type === "progress") {
        // The helper keeps reporting while a connection is stalled, so only new data counts.
        const current = msg.receivedBytes ?? msg.percent;
        if (current !== lastProgress) {
          lastProgress = current;
          watchForStall(msg.receivedBytes === undefined ? PERCENT_STALL_LIMIT_MS : STALL_LIMIT_MS);
        }
        try {
          await onProgress(msg);
        } catch (err) {
          console.warn("Could not save download progress", err);
        }
      } else if (msg.type === "result") {
        finish(null, msg);
      }
    });

    port.onDisconnect.addListener(() => {
      const message = chrome.runtime.lastError?.message || "Native host disconnected";
      finish(new Error(message));
    });

    try {
      port.postMessage({ action: "download_with_curl_stream", payload });
    } catch (err) {
      finish(err);
    }
  });
}

function applyProgress(download, progress) {
  download.status = "downloading";
  download.progressPct = Math.max(0, Math.min(100, Math.floor(Number(progress.percent) || 0)));
  download.receivedBytes = Number(progress.receivedBytes) || 0;
  download.totalBytes = Number(progress.totalBytes) || 0;
  // Helpers released before 1.3.0 send only the percentage.
  download.bytesPerSecond = Number.isFinite(progress.bytesPerSecond) ? progress.bytesPerSecond : null;
}

// --- Browser download: used when the desktop helper is not available ---

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

async function cleanUpBrowserDownload() {
  if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument().catch(() => {});
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [REFERER_RULE, COOKIE_RULE] });
  try {
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) await root.removeEntry(name);
  } catch (err) {
    console.warn("Could not remove the temporary file", err);
  }
}

// Zoom checks where a request comes from, so this extension's own request carries the recording page's headers.
async function setRequestRules(payload) {
  const header = (name, value) => ({ header: name, operation: "set", value });
  const ownRequests = { initiatorDomains: [chrome.runtime.id], resourceTypes: ["xmlhttprequest"] };
  const addRules = [{
    id: REFERER_RULE,
    action: {
      type: "modifyHeaders",
      requestHeaders: [
        header("referer", payload.referer),
        header("sec-fetch-dest", "video"),
        header("sec-fetch-mode", "no-cors"),
        header("sec-fetch-site", "same-site"),
        { header: "origin", operation: "remove" }
      ]
    },
    condition: ownRequests
  }];
  if (payload.cookieHeader) {
    addRules.push({
      id: COOKIE_RULE,
      action: { type: "modifyHeaders", requestHeaders: [header("cookie", payload.cookieHeader)] },
      condition: { ...ownRequests, requestDomains: [safeHostname(payload.url)] }
    });
  }
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [REFERER_RULE, COOKIE_RULE], addRules });
}

async function startBrowserDownload(download, selection) {
  await cleanUpBrowserDownload();
  await setRequestRules(await buildCurlPayload(selection));
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PAGE,
    reasons: ["BLOBS"],
    justification: "Download the recording and hand the finished file to Chrome downloads."
  });
  if (state.download !== download) {
    await cleanUpBrowserDownload();
    throw new Error("Download was cancelled.");
  }
  Object.assign(download, {
    method: "browser",
    token: crypto.randomUUID(),
    source: { tabId: selection.tabId, url: selection.url, pageUrl: selection.pageUrl }
  });
  await persistState();
  await broadcastState();
  chrome.runtime.sendMessage({ type: "OFFSCREEN_START", token: download.token, url: selection.url }).catch(() => {});
}

async function endBrowserDownload(download, changes) {
  Object.assign(download, changes, { endedAt: now() });
  await cleanUpBrowserDownload();
  await persistState();
  await broadcastState();
}

async function handleOffscreenMessage(msg) {
  await stateReady;
  const download = state.download;
  if (download.method !== "browser" || download.token !== msg.token) return;

  if (msg.type === "OFFSCREEN_PROGRESS") {
    if (download.status !== "starting" && download.status !== "downloading") return;
    applyProgress(download, msg.progress);
    await persistState();
    await broadcastState();
    return;
  }

  if (msg.type === "OFFSCREEN_FAILED") {
    const opened = msg.tryTab && await openUrlFromTabContext(download.source);
    await endBrowserDownload(download, opened ? { status: "open_in_tab" } : { status: "error", error: msg.error });
    return;
  }

  if (msg.type === "OFFSCREEN_DONE") {
    download.status = "saving";
    download.progressPct = 100;
    await persistState();
    await broadcastState();
    try {
      download.id = await chrome.downloads.download({
        url: msg.blobUrl,
        filename: download.filename.split("/").pop(),
        conflictAction: "uniquify",
        saveAs: false
      });
      await persistState();
      await checkSavedFile(download);
    } catch (err) {
      await endBrowserDownload(download, { status: "error", error: String(err?.message || err) });
    }
  }
}

async function checkSavedFile(download) {
  const [item] = await chrome.downloads.search({ id: download.id });
  // Chrome may report the end twice: once here and once through downloads.onChanged.
  if (download.status !== "saving" || !item || item.state === "in_progress") return;
  if (item.state === "interrupted") {
    const error = item.error === "USER_CANCELED" ? "Download was cancelled." : `Chrome could not save the file (${item.error}).`;
    await endBrowserDownload(download, { status: "error", error });
    return;
  }
  download.status = "complete";
  pushHistory({
    kind: "download",
    status: "complete",
    url: download.source.url,
    file: item.filename,
    filePath: item.filename,
    downloadId: download.id
  });
  await endBrowserDownload(download, { filename: item.filename, openPath: item.filename });
}

async function broadcastState() {
  const snapshot = await getPopupState();
  try {
    await chrome.runtime.sendMessage({ type: "STATE_UPDATE", payload: snapshot });
  } catch {
    // Popup may be closed.
  }
}

async function getPopupState() {
  return {
    selectedUrl: state.selectedUrl,
    selectedFromTab: state.selectedFromTab,
    selectedMeta: state.selectedMeta,
    selectionId: getSelection().id,
    selectedName: state.selectedUrl ? sanitizeFilenameFromUrl(state.selectedUrl) : "",
    history: state.history,
    download: state.download,
    linksByTab: state.linksByTab
  };
}

async function configureSidePanel() {
  try {
    if (chrome.sidePanel?.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
  } catch {
    // ignore
  }
}

const stateReady = hydrateState();

chrome.runtime.onInstalled.addListener(async () => {
  await stateReady;
  await configureSidePanel();
  await persistState();
});

chrome.runtime.onStartup.addListener(async () => {
  await stateReady;
  await configureSidePanel();
});

configureSidePanel();

async function invalidateTabCapture(tabId) {
  await stateReady;
  const hadLinks = !!state.linksByTab[tabId];
  const cancelledCapture = captureAttempt?.tabId === tabId;
  const hadSelection = state.selectedFromTab === tabId || (cancelledCapture && !!state.selectedUrl);
  delete state.linksByTab[tabId];
  if (cancelledCapture) captureAttempt = null;
  if (hadSelection) clearSelection();
  if (hadLinks || hadSelection) await persistState();
  if (hadSelection) await broadcastState();
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" || typeof changeInfo.url === "string") {
    return invalidateTabCapture(tabId);
  }
});
chrome.tabs.onRemoved.addListener(invalidateTabCapture);

chrome.webRequest.onBeforeRequest.addListener(
  async (details) => {
    const tabId = details.tabId;
    if (tabId < 0) return;
    await stateReady;
    const added = addCapturedLink(tabId, {
      url: details.url,
      initiator: details.initiator || "",
      documentUrl: details.documentUrl || "",
      type: details.type || "",
      source: "network"
    });
    if (!added) return;
    await persistState();
    await broadcastState();
  },
  { urls: ["<all_urls>"] }
);

// Capture request headers from media requests for replay
chrome.webRequest.onSendHeaders.addListener(
  async (details) => {
    const tabId = details.tabId;
    if (tabId < 0) return;
    if (!isMediaUrl(details.url)) return;
    await stateReady;

    // Store headers for this URL so we can replay exact request
    const bucket = ensureTabBucket(tabId);
    const idx = bucket.findIndex((x) => x.url === normalizeUrl(details.url));
    if (idx >= 0) {
      bucket[idx].requestHeaders = details.requestHeaders || [];
      console.log("[HEADERS] Captured", details.requestHeaders?.length, "headers for:", details.url?.slice(0, 80));
    }
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders"]
);

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  await stateReady;
  if (state.download.id === delta.id) await checkSavedFile(state.download);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type?.startsWith("OFFSCREEN_")) {
    handleOffscreenMessage(msg);
    return false;
  }

  let ownsDownload = false;
  (async () => {
    if (!msg || !msg.type) {
      sendResponse({ ok: false, error: "Invalid message" });
      return;
    }
    await stateReady;

    const startsDownload = msg.type === "SMART_DOWNLOAD" || msg.type === "DOWNLOAD_WITH_NATIVE_CURL";
    const selection = getSelection();
    if ((startsDownload || msg.type === "CHECK_FILE_EXISTS") &&
        msg.selectionId !== undefined && msg.selectionId !== selection.id) {
      sendResponse({ ok: false, error: "The captured link changed. Try again with the current link." });
      return;
    }
    if (startsDownload) {
      if (!/^https?:\/\//i.test(selection.url)) {
        sendResponse({ ok: false, error: selection.url ? "Invalid download URL." : "No link available to download." });
        return;
      }
      if (downloadInProgress || (state.download.method === "browser" && isActiveDownload(state.download))) {
        sendResponse({ ok: false, error: "A download is already in progress." });
        return;
      }
      ownsDownload = true;
      downloadInProgress = true;
    }

    if (msg.type === "GET_STATE") {
      const snapshot = await getPopupState();
      sendResponse({ ok: true, state: snapshot });
      return;
    }

    if (msg.type === "CHECK_NATIVE_HOST") {
      try {
        const probe = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: "ping" });
        const installed = probe?.ok === true;
        sendResponse({
          ok: true,
          installed,
          missing: false,
          probe: probe || null,
          error: installed ? "" : (probe?.error || "Desktop helper returned an invalid response.")
        });
      } catch (err) {
        const error = describeNativeError(err, "Desktop helper unavailable.");
        sendResponse({ ok: true, installed: false, missing: isNativeHostMissing(error), error });
      }
      return;
    }

    if (msg.type === "CAPTURE_FROM_ACTIVE_TAB") {
      const attempt = { tabId: null };
      captureAttempt = attempt;
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      let best = null;
      if (captureAttempt === attempt && typeof tab?.id === "number") {
        attempt.tabId = tab.id;
        const domUrls = await collectPageVideoUrls(tab.id);
        if (captureAttempt === attempt) {
          for (const url of domUrls) {
            addCapturedLink(tab.id, {
              url,
              initiator: tab.url || "",
              documentUrl: tab.url || "",
              type: "media",
              source: "dom"
            });
          }
          best = getBestCaptureForTab(tab.id, safeHostname(tab.url || ""));
        }
      }

      if (captureAttempt !== attempt) {
        sendResponse({ ok: false, error: "The page or capture changed. Capture the link again." });
        return;
      }
      captureAttempt = null;
      if (!best) {
        clearSelection();
        await persistState();
        await broadcastState();
        sendResponse({
          ok: false,
          error: typeof tab?.id === "number"
            ? "No valid video URL detected yet. Play the video for 2-3 seconds and capture again."
            : "No active tab"
        });
        return;
      }

      state.selectedUrl = best.url;
      state.selectedFromTab = tab.id;
      const meta = {
        captureId: crypto.randomUUID(),
        pageUrl: normalizeUrl(tab.url || ""),
        referer: best.documentUrl || best.initiator || tab.url || "",
        source: best.source || "network",
        type: best.type || "",
        score: scoreMediaUrl(best.url)
      };
      state.selectedMeta = meta;

      await persistState();
      await broadcastState();

      sendResponse({
        ok: true,
        url: best.url,
        pickedFrom: meta.source,
        score: meta.score
      });
      return;
    }

    if (msg.type === "SMART_DOWNLOAD" || msg.type === "DOWNLOAD_WITH_NATIVE_CURL") {
      const smartDownload = msg.type === "SMART_DOWNLOAD";
      const download = {
        id: null,
        selectionId: selection.id,
        status: "starting",
        filename: getNativeOutput(selection.url),
        openPath: "",
        progressPct: 0,
        totalBytes: 0,
        receivedBytes: 0,
        error: "",
        startedAt: now(),
        endedAt: 0
      };
      state.download = download;
      await persistState();
      await broadcastState();

      let sawProgress = false;
      try {
        const payload = await buildCurlPayload(selection);
        const nativeRes = await streamNativeDownload(payload, async (progress) => {
          sawProgress = true;
          if (state.download !== download) return;
          applyProgress(download, progress);
          await persistState();
          await broadcastState();
        });

        if (!nativeRes?.ok) {
          throw new Error(nativeRes?.error || "Desktop helper failed.");
        }

        download.status = "complete";
        download.filename = nativeRes.output || payload.output;
        download.openPath = nativeRes.absOutput || "";
        download.progressPct = 100;
        download.endedAt = now();
        pushHistory({
          kind: "download",
          status: "complete",
          url: selection.url,
          file: download.openPath || download.filename,
          filePath: download.openPath || ""
        });
        await persistState();
        await broadcastState();
        sendResponse(smartDownload
          ? { ok: true, method: "native_host", output: download.filename }
          : { ok: true, output: download.filename, stdout: nativeRes.stdout || "", stderr: nativeRes.stderr || "" });
      } catch (err) {
        const error = describeNativeError(err, "Desktop helper failed.");
        const missing = isNativeHostMissing(error);
        if (smartDownload && !sawProgress && state.download === download) {
          try {
            await startBrowserDownload(download, selection);
            sendResponse({ ok: true, method: "browser" });
            return;
          } catch (browserErr) {
            console.warn("Could not start the browser download", browserErr);
          }
        } else if (smartDownload && !missing && state.download === download &&
            await openUrlFromTabContext(selection)) {
          download.status = "open_in_tab";
          download.endedAt = now();
          await persistState();
          await broadcastState();
          sendResponse({ ok: true, method: "open_tab", note: `Opened the download link in the browser. The helper reported ${error}` });
          return;
        }

        download.status = "error";
        download.error = missing ? "Download could not start. Try again." : error;
        download.endedAt = now();
        if (!smartDownload && sawProgress) {
          pushHistory({ kind: "download", status: "error", url: selection.url, file: download.filename });
        }
        await persistState();
        await broadcastState();
        sendResponse({ ok: false, error: download.error });
      }
      return;
    }

    if (msg.type === "CHECK_FILE_EXISTS") {
      if (!selection.url) {
        sendResponse({ ok: true, exists: false });
        return;
      }
      const filename = getNativeOutput(selection.url);
      try {
        const nativeRes = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
          action: "file_exists",
          path: filename
        });
        sendResponse({ ok: true, exists: !!nativeRes?.exists, filename, absPath: nativeRes?.absPath || "" });
      } catch {
        // Native host not available — can't check, proceed with download
        sendResponse({ ok: true, exists: false, filename });
      }
      return;
    }

    if (msg.type === "EXPORT_CURL") {
      try {
        const command = await buildCurlCommand(selection);
        sendResponse({ ok: true, command });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err || "Export failed") });
      }
      return;
    }

    if (msg.type === "SHOW_DOWNLOADED_FILE") {
      try {
        if (state.download.id) {
          await chrome.downloads.show(state.download.id);
          sendResponse({ ok: true });
          return;
        }

        if (state.download.openPath) {
          const nativeRes = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
            action: "reveal_file",
            path: state.download.openPath
          });
          if (nativeRes?.ok) {
            sendResponse({ ok: true });
          } else {
            sendResponse({ ok: false, error: nativeRes?.error || "Failed to open file via native host." });
          }
          return;
        }

        sendResponse({ ok: false, error: "No downloaded file available yet." });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err || "Cannot open file") });
      }
      return;
    }

    if (msg.type === "OPEN_HISTORY_ITEM") {
      const id = String(msg.id || "");
      const item = state.history.find((x) => x.id === id);
      if (!item) {
        sendResponse({ ok: false, error: "History item not found." });
        return;
      }

      try {
        if (typeof item.downloadId === "number") {
          await chrome.downloads.show(item.downloadId);
          sendResponse({ ok: true });
          return;
        }

        const historyPath = resolveHistoryPath(item);
        if (historyPath) {
          const nativeRes = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
            action: "reveal_file",
            path: historyPath
          });
          if (nativeRes?.ok) sendResponse({ ok: true });
          else sendResponse({ ok: false, error: nativeRes?.error || "Failed to open file." });
          return;
        }
        sendResponse({ ok: false, error: "This history item has no file path to open." });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err || "Cannot open item") });
      }
      return;
    }

    if (msg.type === "CHECK_HISTORY_EXISTS") {
      const ids = Array.isArray(msg.ids) ? msg.ids.map(String) : [];
      const out = {};

      for (const id of ids) {
        const item = state.history.find((x) => x.id === id);
        if (!item) {
          out[id] = false;
          continue;
        }

        try {
          if (typeof item.downloadId === "number") {
            const rows = await chrome.downloads.search({ id: item.downloadId });
            const one = Array.isArray(rows) ? rows[0] : null;
            out[id] = !!(one && one.exists !== false);
            continue;
          }

          const historyPath = resolveHistoryPath(item);
          if (historyPath) {
            const nativeRes = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
              action: "file_exists",
              path: historyPath
            });
            out[id] = !!nativeRes?.exists;
            continue;
          }

          out[id] = false;
        } catch {
          out[id] = false;
        }
      }

      sendResponse({ ok: true, existsById: out });
      return;
    }

    if (msg.type === "RESET_STATE") {
      if (state.download.method === "browser") await cleanUpBrowserDownload();
      state.linksByTab = {};
      captureAttempt = null;
      clearSelection();
      state.download = {
        id: null,
        status: "idle",
        filename: "",
        openPath: "",
        progressPct: 0,
        totalBytes: 0,
        receivedBytes: 0,
        error: "",
        startedAt: 0,
        endedAt: 0
      };
      await persistState();
      await broadcastState();
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown action" });
  })().catch((err) => {
    sendResponse({ ok: false, error: String(err?.message || err || "Request failed.") });
  }).finally(() => {
    if (ownsDownload) downloadInProgress = false;
  });

  return true;
});
