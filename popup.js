// Donation page. Donate links stay hidden while this is empty.
const DONATE_URL = "https://paypal.me/henrynguyen6677";
const DONATE_HIDDEN_KEY = "donate_hint_hidden";
const HELPER_HIDDEN_KEY = "helper_hint_hidden";
const HELPER_POLL_MS = 2500;

const REPO = "henrynguyen6677/zoom-capture-extension";
const RELEASE_BASE = `https://github.com/${REPO}/releases/download/v${chrome.runtime.getManifest().version}`;
const INSTALL_SH_URL = `${RELEASE_BASE}/install.sh`;
const HISTORY_LIMIT = 12;
const OVERWRITE_CONFIRM_MS = 5000;

const $ = (id) => document.getElementById(id);
const helperStatusEl = $("helperStatus");
const helperDetailEl = $("helperDetail");
const helperCardEl = $("helperCard");
const helperSheetEl = $("helperSheet");
const capturedLinkEl = $("capturedLink");
const stageEl = $("stage");
const stageIconEl = $("stageIcon");
const progressRingEl = $("progressRing");
const progressTextEl = $("progressText");
const speedRowEl = $("speedRow");
const speedTextEl = $("speedText");
const sizeTextEl = $("sizeText");
const downloadStateEl = $("downloadState");
const donateHintEl = $("donateHint");
const toastEl = $("toast");
const toastMsgEl = $("toastMsg");
const historyListEl = $("historyList");
const settingsPanelEl = $("settingsPanel");

const btnMain = $("btnMain");
const btnRecapture = $("btnRecapture");
const btnCopyLink = $("btnCopyLink");
const btnOpenInline = $("btnOpenInline");
const btnSettings = $("btnSettings");

let latestState = null;
let stateRevision = 0;
let busy = ""; // "", "capture" or "download"
let pendingOverwrite = "";
let overwriteTimer = null;
let toastTimer = null;
let historyCheckToken = 0;
let historyRenderKey = "";
let donateHintHidden = true;
let helperHintHidden = true;
let helperMissing = false;
let helperPollTimer = null;

function send(type, extra = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...extra }, (res) => {
      const err = chrome.runtime.lastError;
      if (err) {
        resolve({ ok: false, error: err.message || "Unknown runtime error" });
        return;
      }
      resolve(res || { ok: false, error: "No response" });
    });
  });
}

// --- Toast ---

function hideToast() {
  clearTimeout(toastTimer);
  toastEl.classList.add("hidden");
  toastMsgEl.textContent = "";
}

function showToast(message, isError = false) {
  clearTimeout(toastTimer);
  toastMsgEl.textContent = message;
  toastEl.classList.toggle("error", isError);
  toastEl.classList.remove("hidden");
  toastTimer = setTimeout(hideToast, 6000);
}

async function copyWithFeedback(button, text) {
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    ok = false;
    showToast("Could not copy.", true);
  }
  const use = button.querySelector("use");
  use.setAttribute("href", ok ? "#i-check" : "#i-close");
  setTimeout(() => use.setAttribute("href", "#i-copy"), 900);
}

// --- Rendering ---

const STAGE_ICONS = { empty: "play", captured: "down", active: "down", done: "check", error: "alert" };

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function fileBaseName(value) {
  return String(value || "").split(/[\\/]/).filter(Boolean).pop() || "";
}

function isActive(download) {
  return ["starting", "downloading", "saving"].includes(download?.status);
}

function percentOf(download) {
  if (download?.status === "complete") return 100;
  return Math.max(0, Math.min(100, Math.floor(Number(download?.progressPct) || 0)));
}

// Long Zoom names wrap after a separator instead of in the middle of a word.
function setFileName(name) {
  const parts = String(name).split(/(?<=_)/);
  capturedLinkEl.replaceChildren(...parts.flatMap((part, i) => (i ? [document.createElement("wbr"), part] : [part])));
}

function formatBytes(value) {
  const units = ["KB", "MB", "GB"];
  let size = value / 1000;
  let i = 0;
  while (size >= 1000 && i < units.length - 1) {
    size /= 1000;
    i += 1;
  }
  return `${size.toFixed(i === 0 || size >= 100 ? 0 : 1)} ${units[i]}`;
}

function renderSpeed(download) {
  const known = download.status === "downloading" && Number.isFinite(download.bytesPerSecond);
  speedRowEl.classList.toggle("hidden", !known);
  downloadStateEl.classList.toggle("hidden", known);
  if (!known) return;
  speedTextEl.textContent = `${formatBytes(download.bytesPerSecond)}/s`;
  const received = formatBytes(download.receivedBytes);
  sizeTextEl.textContent = download.totalBytes ? `${received} of ${formatBytes(download.totalBytes)}` : received;
}

function statusText(download) {
  switch (download.status) {
    case "starting": return "Preparing download...";
    case "downloading": return "Saving to your Downloads folder";
    case "saving": return "Moving the video to your Downloads folder";
    case "complete": return "Saved to your computer";
    case "error": return download.error || "Download failed.";
    default: return "";
  }
}

// The single main button: what it does next depends on the current state.
function mainAction() {
  const selectionId = latestState?.selectionId || "";
  const d = latestState?.download;
  if (d?.status === "error" && d.needsReload && (!selectionId || d.selectionId === selectionId)) return "reload";
  if (!selectionId) return "capture";
  if (d?.status === "complete" && d.selectionId === selectionId) return "capture";
  return "download";
}

function renderMainButton() {
  const d = latestState?.download;
  const active = isActive(d);
  const action = mainAction();

  let label = { download: "Download", reload: "Reload recording page", capture: "Capture link" }[action];
  if (action === "capture" && latestState?.selectionId) label = "Capture another link";
  if (pendingOverwrite) label = "File exists. Overwrite?";
  if (busy === "capture") label = "Capturing...";
  if (active) label = { starting: "Preparing...", downloading: "Downloading...", saving: "Saving..." }[d.status];

  btnMain.textContent = label;
  btnMain.disabled = active || !!busy || !latestState;
  btnMain.classList.toggle("danger", !!pendingOverwrite && !active);
  btnRecapture.classList.toggle("hidden", active || action !== "download");
  btnRecapture.disabled = !!busy;
}

function applyState(state) {
  latestState = state || {};
  const { selectedUrl = "", selectedName = "", selectionId = "", history } = latestState;
  const d = latestState.download || {};
  if (pendingOverwrite && pendingOverwrite !== selectionId) clearOverwriteState();

  // Do not show the result of an earlier download next to a newly captured link.
  const active = isActive(d);
  const relevant = active || !selectionId || d.selectionId === selectionId;
  const showDownload = relevant && !!d.status && d.status !== "idle";
  const complete = showDownload && d.status === "complete";

  let view = selectedUrl ? "captured" : "empty";
  if (showDownload) view = active ? "active" : (complete ? "done" : "error");
  stageEl.dataset.view = view;
  stageIconEl.setAttribute("href", `#i-${STAGE_ICONS[view]}`);
  progressRingEl.style.strokeDashoffset = String(100 - percentOf(d));
  progressTextEl.textContent = `${percentOf(d)}%`;
  renderSpeed(d);

  if (showDownload) {
    setFileName(fileBaseName(d.openPath || d.filename) || selectedName);
    downloadStateEl.textContent = statusText(d);
  } else if (selectedUrl) {
    setFileName(selectedName || selectedUrl);
    downloadStateEl.textContent = "Link captured, ready to download";
  } else {
    setFileName("Play your recording");
    downloadStateEl.textContent = "Let it run for a few seconds, then capture the link.";
  }
  capturedLinkEl.title = selectedUrl;
  btnCopyLink.classList.toggle("hidden", !selectedUrl || active);
  btnOpenInline.classList.toggle("hidden", !(complete && (d.id || d.openPath)));
  donateHintEl.classList.toggle("hidden", !(complete && DONATE_URL && !donateHintHidden));
  renderHelperCard();

  renderMainButton();
  renderHistory(history);
}

function renderHistory(list) {
  // Saving over the same file again is still one file, so list it once with its latest time.
  const seen = new Set();
  const items = (Array.isArray(list) ? list : [])
    .filter((it) => {
      const file = it?.filePath || it?.id;
      if (it?.kind !== "download" || seen.has(file)) return false;
      seen.add(file);
      return true;
    })
    .slice(0, HISTORY_LIMIT);
  const key = JSON.stringify(items.map((it) => [it.id, it.status]));
  if (key === historyRenderKey) return;
  historyRenderKey = key;

  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "Recordings you save will be listed here.";
    historyListEl.replaceChildren(empty);
    return;
  }

  historyListEl.replaceChildren(...items.map((it) => {
    const row = document.createElement("div");
    const failed = it.status === "error";
    row.className = `history-item${failed ? " failed" : ""}`;
    row.dataset.historyId = it.id;

    const tile = document.createElement("div");
    tile.className = "history-tile";
    tile.append(icon(failed ? "alert" : "play"));

    const info = document.createElement("div");
    info.className = "history-info";
    const file = document.createElement("div");
    file.className = "history-file";
    file.textContent = fileBaseName(it.filePath || it.file) || "Recording";
    file.title = it.filePath || it.file || "";
    const meta = document.createElement("div");
    meta.className = "history-meta";
    const time = it.at ? new Date(it.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
    meta.textContent = [time, failed ? "Failed" : ""].filter(Boolean).join(" · ");
    info.append(file, meta);

    const open = document.createElement("button");
    open.className = "icon-btn";
    open.title = "Show file";
    open.setAttribute("aria-label", "Show file");
    open.append(icon("folder"));
    open.disabled = failed;
    row.append(tile, info, open);
    return row;
  }));
  markMissingFiles(items.map((it) => String(it.id)));
}

async function markMissingFiles(ids) {
  const token = ++historyCheckToken;
  const res = await send("CHECK_HISTORY_EXISTS", { ids });
  if (token !== historyCheckToken || !res.ok || !res.existsById) return;
  for (const row of historyListEl.querySelectorAll(".history-item")) {
    if (res.existsById[row.dataset.historyId] !== false) continue;
    const button = row.querySelector("button");
    button.disabled = true;
    button.title = "File not found";
  }
}

// --- Desktop helper ---

function getOS() {
  const ua = navigator.userAgent;
  if (ua.includes("Windows")) return "windows";
  if (ua.includes("Mac")) return "mac";
  return "linux";
}

// One suggestion at a time: the donate card comes first right after a download.
function renderHelperCard() {
  const donateShown = !donateHintEl.classList.contains("hidden");
  helperCardEl.classList.toggle("hidden", !helperMissing || helperHintHidden || donateShown);
}

function getUninstallCmd() {
  const os = getOS();
  if (os === "windows") {
    return 'Remove-Item -Recurse -Force "$env:LOCALAPPDATA\\zoom-native-host"\nreg delete "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.henry.zoomcurl" /f';
  }
  const manifestDir = os === "mac"
    ? "~/Library/Application\\ Support/Google/Chrome/NativeMessagingHosts"
    : "~/.config/google-chrome/NativeMessagingHosts";
  return `rm -rf ~/.config/zoom-native-host\nrm -f ${manifestDir}/com.henry.zoomcurl.json`;
}

function applyNativeStatus({ installed = false, missing = false, error = "", probe = null }) {
  const broken = !installed && !missing;
  helperMissing = missing;
  helperStatusEl.className = `status ${broken ? "warn" : "ok"}`;
  helperStatusEl.textContent = broken ? "Helper error" : "Ready";
  helperStatusEl.title = broken ? error : "";
  helperDetailEl.textContent = installed
    ? `Desktop helper ${probe?.version || ""} is installed.`
    : (missing ? "Chrome saves your downloads. The helper is not installed." : `Desktop helper error: ${error}`);
  $("btnInstallHelper").classList.toggle("hidden", installed);
  $("uninstallDetails").classList.toggle("hidden", missing);
  renderHelperCard();
}

async function checkHelper() {
  const res = await send("CHECK_NATIVE_HOST");
  applyNativeStatus(res);
  return res;
}

function initSetup() {
  if (getOS() === "windows") {
    $("setupModeDownload").classList.remove("hidden");
    $("setupDownloadBtn").href = `${RELEASE_BASE}/install.bat`;
  } else {
    const command = `curl -fsSL ${INSTALL_SH_URL} | bash -s -- ${chrome.runtime.id}`;
    $("setupModeCommand").classList.remove("hidden");
    $("setupCommand").textContent = command;
    if (getOS() === "linux") $("terminalName").textContent = "a terminal";
    $("btnCopySetup").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(command);
        $("btnCopySetup").textContent = "Copied ✓";
      } catch {
        showToast("Could not copy. Open \"See the command\" and copy it there.", true);
      }
    });
  }
  $("uninstallCmd").textContent = getUninstallCmd();
}

// --- Actions ---

async function refreshState() {
  const revision = ++stateRevision;
  const res = await send("GET_STATE");
  if (revision !== stateRevision) return;
  if (res.ok) applyState(res.state);
  else showToast(res.error || "Could not read state.", true);
}

async function capture() {
  if (busy) return;
  clearOverwriteState();
  busy = "capture";
  renderMainButton();
  // The minimum wait keeps a double click from also starting the download.
  const [res] = await Promise.all([
    send("CAPTURE_FROM_ACTIVE_TAB"),
    new Promise((resolve) => setTimeout(resolve, 500))
  ]);
  busy = "";
  if (res.ok) hideToast();
  else showToast(res.error || "Capture failed.", true);
  await refreshState();
}

function clearOverwriteState() {
  pendingOverwrite = "";
  clearTimeout(overwriteTimer);
}

async function download() {
  const selectionId = latestState?.selectionId;
  if (!selectionId || busy) return;
  busy = "download";
  const confirmed = pendingOverwrite === selectionId;
  clearOverwriteState();
  renderMainButton();

  try {
    if (!confirmed) {
      const check = await send("CHECK_FILE_EXISTS", { selectionId });
      if (latestState?.selectionId !== selectionId) return;
      if (!check.ok) {
        showToast(check.error || "Could not check the Downloads folder.", true);
        return;
      }
      if (check.exists) {
        pendingOverwrite = selectionId;
        showToast(`${fileBaseName(check.filename)} is already in Downloads.`, true);
        overwriteTimer = setTimeout(() => {
          clearOverwriteState();
          renderMainButton();
        }, OVERWRITE_CONFIRM_MS);
        return;
      }
    }

    hideToast();
    const res = await send("SMART_DOWNLOAD", { selectionId });
    if (!res.ok) {
      showToast(res.error || "Download failed.", true);
    }
    await refreshState();
  } finally {
    busy = "";
    renderMainButton();
  }
}

async function reloadRecording() {
  if (busy) return;
  busy = "reload";
  renderMainButton();
  const [res] = await Promise.all([
    send("RELOAD_RECORDING"),
    new Promise((resolve) => setTimeout(resolve, 500))
  ]);
  busy = "";
  if (!res.ok) showToast(res.error || "Could not reload the page.", true);
  await refreshState();
}

btnMain.addEventListener("click", () => ({ download, reload: reloadRecording, capture })[mainAction()]());
btnRecapture.addEventListener("click", capture);
btnCopyLink.addEventListener("click", () => copyWithFeedback(btnCopyLink, latestState?.selectedUrl || ""));
$("btnCloseToast").addEventListener("click", hideToast);

btnOpenInline.addEventListener("click", async () => {
  const res = await send("SHOW_DOWNLOADED_FILE");
  if (!res.ok) showToast(res.error || "Could not show the file.", true);
});

historyListEl.addEventListener("click", async (ev) => {
  const button = ev.target.closest("button");
  if (!button) return;
  const id = button.closest(".history-item").dataset.historyId;
  const res = await send("OPEN_HISTORY_ITEM", { id });
  if (!res.ok) showToast(res.error || "Could not show the file.", true);
});

// --- Sheets: settings and helper setup ---

function toggleSettings(open) {
  settingsPanelEl.classList.toggle("hidden", !open);
  btnSettings.setAttribute("aria-expanded", String(open));
}

function closeHelperSheet() {
  clearTimeout(helperPollTimer);
  helperPollTimer = null;
  helperSheetEl.classList.add("hidden");
}

function openHelperSheet() {
  toggleSettings(false);
  helperSheetEl.classList.remove("hidden");
  if (getOS() !== "windows") $("btnCopySetup").textContent = "Copy install command";
  clearTimeout(helperPollTimer);
  const poll = async () => {
    const res = await checkHelper();
    if (helperSheetEl.classList.contains("hidden")) return;
    if (res.installed) {
      closeHelperSheet();
      showToast("Helper installed. Your next download will use it.");
      return;
    }
    helperPollTimer = setTimeout(poll, HELPER_POLL_MS);
  };
  helperPollTimer = setTimeout(poll, HELPER_POLL_MS);
}

$("btnGetHelper").addEventListener("click", openHelperSheet);
$("btnInstallHelper").addEventListener("click", openHelperSheet);
$("btnCloseHelper").addEventListener("click", closeHelperSheet);
$("btnHideHelper").addEventListener("click", () => {
  helperHintHidden = true;
  renderHelperCard();
  chrome.storage.local.set({ [HELPER_HIDDEN_KEY]: true });
});

btnSettings.addEventListener("click", () => {
  closeHelperSheet();
  toggleSettings(settingsPanelEl.classList.contains("hidden"));
});
document.addEventListener("click", (ev) => {
  if (!settingsPanelEl.contains(ev.target) && !btnSettings.contains(ev.target)) toggleSettings(false);
  const opener = $("btnGetHelper").contains(ev.target) || $("btnInstallHelper").contains(ev.target);
  if (!opener && !helperSheetEl.contains(ev.target)) closeHelperSheet();
});
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  closeHelperSheet();
  if (settingsPanelEl.classList.contains("hidden")) return;
  toggleSettings(false);
  btnSettings.focus();
});

$("btnReset").addEventListener("click", async () => {
  toggleSettings(false);
  clearOverwriteState();
  const res = await send("RESET_STATE");
  if (res.ok) showToast("Reset done.");
  else showToast(res.error || "Reset failed.", true);
  await refreshState();
});

$("btnHideDonate").addEventListener("click", () => {
  donateHintHidden = true;
  donateHintEl.classList.add("hidden");
  renderHelperCard();
  chrome.storage.local.set({ [DONATE_HIDDEN_KEY]: true });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "STATE_UPDATE" && msg.payload) {
    stateRevision += 1;
    applyState(msg.payload);
  }
});

function refreshAll() {
  refreshState();
  checkHelper();
}

async function init() {
  initSetup();
  const saved = await chrome.storage.local.get([DONATE_HIDDEN_KEY, HELPER_HIDDEN_KEY]);
  donateHintHidden = !!saved[DONATE_HIDDEN_KEY];
  helperHintHidden = !!saved[HELPER_HIDDEN_KEY];
  if (DONATE_URL) {
    for (const link of document.querySelectorAll("[data-donate]")) link.href = DONATE_URL;
    $("donateLink").classList.remove("hidden");
  }
  refreshAll();
}

init();

// Re-check when the user comes back, e.g. after installing the helper.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshAll();
});
window.addEventListener("focus", refreshAll);
