const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const vm = require('vm');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

// ==========================================
// Constants & GitHub Feed URL
// ==========================================
const PLUGIN_VERSION = "1.4.4";
const REMOTE_FEED_URL = "https://raw.githubusercontent.com/doobif/DaFelixSync/refs/heads/main/feed.json";

const BASE_SCAN_INTERVAL_MS = 4000;
const SLOW_SCAN_INTERVAL_MS = 8000;
const BATCH_CONTINUE_DELAY_MS = 900;
const FEED_POLL_INTERVAL_MS = 30 * 60 * 1000;        // Poll notices every 30 min
const AUTO_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000; // Check plugin updates once per day

const SYNC_BIN_COLOR_INDEX = 9;
const EXTERNAL_FOLDER_NAME = "EXTERNAL";
const AUTO_COLLECT_EXTERNAL = true;

// Anti-freeze batching & safety limits
const MAX_SCAN_FILES = 2500;
const MOVE_BATCH_SIZE = 10;
const MAX_MOVES_PER_TICK = 40;
const IMPORT_BATCH_SIZE = 12;
const MAX_EXTERNAL_PER_TICK = 5;
const MAX_DEBUG_LOG_BYTES = 512 * 1024;

const PROJECT_CONFIGS_KEY = "dafelix_project_configs_v2";
const DEFAULT_MODE_KEY = "dafelix_default_mode_v2";
const COMPACT_MODE_KEY = "dafelix_compact_v1";
const KNOWN_SIZES_KEY = "dafelix_known_sizes_v1";
const NOTICE_STATE_KEY = "dafelix_notice_state_v1";
const LAST_AUTO_UPDATE_KEY = "dafelix_last_auto_update_check_v1";
const JUST_UPDATED_KEY = "dafelix_just_updated_v1";

const IGNORED_FOLDERS_LOWER = new Set([
    'proxies',
    'proxy',
    'adobe premiere pro auto-save',
    'adobe premiere pro video previews',
    'adobe premiere pro audio previews',
    'adobe premiere pro captured audio',
    'adobe premiere pro captured video',
    'motion graphics template media',
    '$recycle.bin',
    'system volume information'
]);

const ALLOWED_EXTENSIONS = new Set([
    '.mp4', '.mov', '.mxf', '.avi', '.mkv', '.mts', '.ts',
    '.wav', '.mp3', '.aac', '.m4a', '.aif', '.aiff',
    '.png', '.jpg', '.jpeg', '.psd', '.ai', '.tif', '.tiff', '.webp', '.svg',
    '.prtextstyle'
]);

const XMP_CHECK_EXTENSIONS = new Set([
    '.mp4', '.mov', '.mxf', '.avi', '.mkv', '.mts', '.ts',
    '.wav', '.mp3', '.aac', '.m4a', '.aif', '.aiff'
]);

let isPaused = false;
let isSyncing = false;
let isUpdating = false;
let syncTimer = null;
let noticeTransitionTimer = null;
let currentProjectPath = "";
let currentRoot = "";
let currentRootRealPath = "";
let attemptedPaths = new Set();
let failedExternalPaths = new Set();
let pendingSizes = new Map();
let knownFileSizes = loadKnownSizes();
let latestRemoteFeed = null;
let currentNoticeId = "";
let silentUpdateFailedVer = "";
let loggedJsxError = false;
let warnedScanLimitForRoot = "";
let hasLoggedFirstSyncForRoot = false;

const dotEl = document.getElementById('dot');
const rootPathEl = document.getElementById('rootPath');
const versionTagEl = document.getElementById('versionTag');
const compactBtn = document.getElementById('compactBtn');
const updateBarEl = document.getElementById('updateBar');
const updateLabelEl = document.getElementById('updateLabel');
const updateNowBtn = document.getElementById('updateNowBtn');
const noticeCardEl = document.getElementById('noticeCard');
const noticeTopEl = document.getElementById('noticeTop');
const noticeTitleEl = document.getElementById('noticeTitle');
const noticeTextEl = document.getElementById('noticeText');
const noticeImgEl = document.getElementById('noticeImg');
const noticeLinkEl = document.getElementById('noticeLink');
const modeSameBtn = document.getElementById('modeSameBtn');
const modeParentBtn = document.getElementById('modeParentBtn');
const modeCustomBtn = document.getElementById('modeCustomBtn');
const toggleBtn = document.getElementById('toggleBtn');
const syncBtn = document.getElementById('syncBtn');
const logEl = document.getElementById('log');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// ==========================================
// Persistent Debug Log File (plugin folder with temp fallback)
// ==========================================
let debugLogPath = path.join(__dirname, 'dafelix_debug.log');
let debugLogFallbackAnnounced = false;
let debugLogQueue = [];
let debugLogFlushing = false;

function formatLogTimestamp() {
    const d = new Date();
    const pad = (n, len = 2) => String(n).padStart(len, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
           `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

async function trimDebugLogIfNeeded() {
    try {
        const st = await fsp.stat(debugLogPath);
        if (st.size > MAX_DEBUG_LOG_BYTES) {
            const content = await fsp.readFile(debugLogPath, 'utf8');
            const trimmed = content.slice(-Math.floor(MAX_DEBUG_LOG_BYTES / 2));
            await fsp.writeFile(debugLogPath, trimmed, 'utf8');
        }
    } catch (e) {}
}

async function flushDebugLog() {
    if (debugLogFlushing || debugLogQueue.length === 0) return;
    debugLogFlushing = true;

    while (debugLogQueue.length > 0) {
        const batch = debugLogQueue.splice(0, debugLogQueue.length).join('');
        try {
            await fsp.appendFile(debugLogPath, batch, 'utf8');
        } catch (err) {
            const fallbackPath = path.join(os.tmpdir(), 'dafelix_debug.log');
            if (debugLogPath !== fallbackPath) {
                debugLogPath = fallbackPath;
                try {
                    await fsp.appendFile(debugLogPath, batch, 'utf8');
                    if (!debugLogFallbackAnnounced) {
                        debugLogFallbackAnnounced = true;
                        logUiOnly(`Log fallback: ${debugLogPath}`);
                    }
                } catch (e2) {}
            }
        }
    }

    debugLogFlushing = false;
}

function writeDebugLog(level, msg) {
    debugLogQueue.push(`[${formatLogTimestamp()}] [${level}] ${msg}\n`);
    flushDebugLog();
}

function logUiOnly(msg) {
    const time = new Date().toLocaleTimeString('he-IL', { hour12: false });
    if (logEl) {
        logEl.innerHTML = `[${time}] ${msg}<br>` + logEl.innerHTML;
    }
}

function log(msg, level = 'INFO') {
    logUiOnly(msg);
    writeDebugLog(level, msg);
}

window.onerror = function (msg, src, line) {
    log(`JS Error (line ${line}): ${msg}`, 'ERROR');
};

if (versionTagEl) {
    versionTagEl.textContent = `v${PLUGIN_VERSION}`;
}

function evalJSX(script) {
    return new Promise((resolve) => {
        if (!window.__adobe_cep__ || !window.__adobe_cep__.evalScript) {
            resolve("NO_CEP");
            return;
        }
        window.__adobe_cep__.evalScript(script, (result) => resolve(result));
    });
}

async function ensureHostJsxLoaded() {
    try {
        const jsxPath = path.join(__dirname, 'jsx', 'host.jsx').replace(/\\/g, '/');
        const encJsx = encodeURIComponent(jsxPath);
        const res = await evalJSX(
            `(function(){ try { $.evalFile(new File(decodeURIComponent("${encJsx}"))); return "OK"; } catch(e) { return "ERR:" + e; } })()`
        );
        writeDebugLog('INFO', `host.jsx load check: ${res}`);
    } catch (e) {
        writeDebugLog('ERROR', `host.jsx load exception: ${e.message}`);
    }
}

// ==========================================
// Notice Card State & Timed Queue Scheduling (Option A)
// ==========================================
function loadNoticeState() {
    try {
        return JSON.parse(localStorage.getItem(NOTICE_STATE_KEY) || "{}");
    } catch (e) {
        return {};
    }
}

function saveNoticeState(id, collapsed) {
    try {
        localStorage.setItem(NOTICE_STATE_KEY, JSON.stringify({ id: String(id), collapsed: Boolean(collapsed) }));
    } catch (e) {}
}

function setNoticeCollapsed(collapsed) {
    if (!noticeCardEl) return;
    noticeCardEl.classList.toggle('collapsed', collapsed);
    if (currentNoticeId) {
        saveNoticeState(currentNoticeId, collapsed);
    }
}

if (noticeTopEl) {
    noticeTopEl.addEventListener('click', () => {
        if (!noticeCardEl) return;
        const nextCollapsed = !noticeCardEl.classList.contains('collapsed');
        setNoticeCollapsed(nextCollapsed);
    });
}

function resolveNoticeImageUrl(rawValue) {
    if (!rawValue || typeof rawValue !== 'string') return "";
    const trimmed = rawValue.trim();
    if (!trimmed) return "";

    const ghBlobMatch = trimmed.match(/^https?:\/\/github\.com\/([^\/]+)\/([^\/]+)\/blob\/(.+?)(?:\?.*)?$/i);
    if (ghBlobMatch) {
        return `https://raw.githubusercontent.com/${ghBlobMatch[1]}/${ghBlobMatch[2]}/${ghBlobMatch[3]}`;
    }

    if (/^https?:\/\//i.test(trimmed)) {
        return trimmed;
    }

    const baseRawUrl = REMOTE_FEED_URL.substring(0, REMOTE_FEED_URL.lastIndexOf('/') + 1);
    const cleanRel = trimmed.replace(/^\/+/, '');
    const encodedRel = cleanRel
        .split('/')
        .map(seg => {
            try { return encodeURIComponent(decodeURIComponent(seg)); }
            catch (e) { return encodeURIComponent(seg); }
        })
        .join('/');
    return baseRawUrl + encodedRel;
}

function parseIsoTimeMs(val, fallback) {
    if (!val || typeof val !== 'string' || !val.trim()) return fallback;
    const ms = Date.parse(val.trim());
    return Number.isFinite(ms) ? ms : NaN;
}

function selectActiveNoticeAndNextTransition(data, now) {
    if (!data || typeof data !== 'object') {
        return { active: null, nextTransitionMs: null };
    }

    const noticesArr = Array.isArray(data.notices) ? data.notices : [];
    const seenIds = new Set();
    const activeCandidates = [];
    let nextTransitionMs = null;

    const trackNext = (ts) => {
        if (ts > now && ts < Infinity) {
            if (nextTransitionMs === null || ts < nextTransitionMs) {
                nextTransitionMs = ts;
            }
        }
    };

    for (let i = 0; i < noticesArr.length; i++) {
        const n = noticesArr[i];
        if (!n || typeof n !== 'object') continue;
        const nId = String(n.id || n.title || n.text || n.imageUrl || "");
        if (nId) seenIds.add(nId);
        if (!n.enabled) continue;

        const hasContent = Boolean(
            (n.title && String(n.title).trim()) ||
            (n.text && String(n.text).trim()) ||
            (n.imageUrl && String(n.imageUrl).trim()) ||
            (n.linkUrl && String(n.linkUrl).trim())
        );
        if (!hasContent) continue;

        const publishMs = parseIsoTimeMs(n.publishAt, 0);
        const expiresMs = parseIsoTimeMs(n.expiresAt, Infinity);
        if (Number.isNaN(publishMs) || Number.isNaN(expiresMs)) {
            writeDebugLog('WARN', `Skipping notice "${nId}" with invalid schedule timestamp.`);
            continue;
        }

        if (publishMs > now) {
            trackNext(publishMs);
            continue;
        }
        if (expiresMs <= now) {
            continue;
        }

        trackNext(expiresMs);
        activeCandidates.push({ notice: n, publishMs, index: i });
    }

    if (activeCandidates.length > 0) {
        activeCandidates.sort((a, b) => {
            if (b.publishMs !== a.publishMs) return b.publishMs - a.publishMs;
            return b.index - a.index;
        });
        return { active: activeCandidates[0].notice, nextTransitionMs };
    }

    // Legacy single notice fallback ONLY when its ID isn't already managed in data.notices
    const legacy = data.notice;
    if (legacy && typeof legacy === 'object' && legacy.enabled) {
        const legacyId = String(legacy.id || legacy.title || legacy.text || legacy.imageUrl || "");
        if (legacyId && !seenIds.has(legacyId)) {
            return { active: legacy, nextTransitionMs };
        }
    }

    return { active: null, nextTransitionMs };
}

function scheduleNextNoticeTransition(nextTransitionMs) {
    if (noticeTransitionTimer) {
        clearTimeout(noticeTransitionTimer);
        noticeTransitionTimer = null;
    }
    if (!nextTransitionMs || !Number.isFinite(nextTransitionMs)) return;

    const delay = Math.max(1000, nextTransitionMs - Date.now() + 250);
    const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000; // stay safely below 32-bit setTimeout limit (~24.8 days)
    const boundedDelay = Math.min(delay, MAX_TIMEOUT_MS);

    noticeTransitionTimer = setTimeout(() => {
        noticeTransitionTimer = null;
        renderActiveNoticeFromFeed();
    }, boundedDelay);
}

function renderActiveNoticeFromFeed() {
    if (!noticeCardEl) return;
    const { active: notice, nextTransitionMs } = selectActiveNoticeAndNextTransition(latestRemoteFeed, Date.now());

    if (notice) {
        const noticeId = String(notice.id || notice.title || notice.text || notice.imageUrl || "");
        if (noticeId) {
            const combinedText = `${notice.title || ""} ${notice.text || ""}`;
            const isHebrew = /[\u0590-\u05FF]/.test(combinedText);
            noticeCardEl.classList.toggle('rtl', isHebrew);

            const hasExplicitTitle = Boolean(notice.title && String(notice.title).trim() !== "");
            noticeTitleEl.textContent = hasExplicitTitle ? notice.title : (isHebrew ? "הודעה" : "Notice");
            noticeTitleEl.classList.toggle('fallback-title', !hasExplicitTitle);

            noticeTextEl.textContent = notice.text || "";
            noticeTextEl.style.display = notice.text ? "block" : "none";

            const resolvedImg = resolveNoticeImageUrl(notice.imageUrl);
            if (resolvedImg) {
                if (noticeImgEl.getAttribute('src') !== resolvedImg) {
                    noticeImgEl.src = resolvedImg;
                }
                noticeImgEl.style.display = "block";
                noticeImgEl.onerror = () => { noticeImgEl.style.display = "none"; };
            } else {
                noticeImgEl.removeAttribute('src');
                noticeImgEl.style.display = "none";
            }

            if (notice.linkUrl) {
                noticeLinkEl.textContent = notice.linkText || "Open Link";
                noticeLinkEl.style.display = "inline-block";
                noticeLinkEl.onclick = (e) => {
                    e.preventDefault();
                    try { window.cep.util.openURLInDefaultBrowser(notice.linkUrl); } catch (err) {}
                };
            } else {
                noticeLinkEl.style.display = "none";
            }

            const savedState = loadNoticeState();
            const isSameNotice = savedState.id === noticeId;
            const shouldCollapse = isSameNotice ? Boolean(savedState.collapsed) : false;

            currentNoticeId = noticeId;
            noticeCardEl.classList.toggle('collapsed', shouldCollapse);
            if (!isSameNotice) {
                saveNoticeState(noticeId, false);
            }

            noticeCardEl.classList.add('visible');
        }
    } else {
        currentNoticeId = "";
        noticeCardEl.classList.remove('visible');
    }

    scheduleNextNoticeTransition(nextTransitionMs);
}

// ==========================================
// Remote Feed & Daily Silent Auto-Update
// ==========================================
function isNewerVersion(remoteVer, localVer) {
    if (!remoteVer) return false;
    const rParts = String(remoteVer).split('.').map(n => parseInt(n, 10) || 0);
    const lParts = String(localVer).split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(rParts.length, lParts.length);
    for (let i = 0; i < len; i++) {
        const r = rParts[i] || 0;
        const l = lParts[i] || 0;
        if (r > l) return true;
        if (r < l) return false;
    }
    return false;
}

function fetchBufferUrl(url, redirectsLeft = 4) {
    return new Promise((resolve) => {
        if (!url || url.includes("YOUR_USERNAME")) return resolve({ buf: null, status: 0 });
        const sep = url.includes('?') ? '&' : '?';
        const bustedUrl = `${url}${sep}t=${Date.now()}`;
        const client = bustedUrl.startsWith('https') ? https : http;

        const req = client.get(bustedUrl, { timeout: 8000 }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                return resolve(fetchBufferUrl(res.headers.location, redirectsLeft - 1));
            }
            if (res.statusCode !== 200) return resolve({ buf: null, status: res.statusCode });

            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({ buf: Buffer.concat(chunks), status: 200 }));
        });
        req.on('error', () => resolve({ buf: null, status: -1 }));
        req.on('timeout', () => { req.destroy(); resolve({ buf: null, status: -2 }); });
    });
}

function validateDownloadedFiles(downloaded) {
    for (const item of downloaded) {
        const lower = item.relFile.toLowerCase();
        const text = item.buf.toString('utf8');

        if (lower === 'main.js') {
            try {
                new vm.Script(text, { filename: 'main.js' });
            } catch (err) {
                return `Syntax error in downloaded main.js: ${err.message}`;
            }
            if (!text.includes('PLUGIN_VERSION')) {
                return "Downloaded main.js looks incomplete.";
            }
        } else if (lower === 'index.html') {
            if (!text.toLowerCase().includes('</html>')) {
                return "Downloaded index.html looks incomplete.";
            }
        } else if (lower.endsWith('host.jsx')) {
            if (!text.includes('daFelix_getProjectPath')) {
                return "Downloaded host.jsx looks incomplete.";
            }
        }
    }
    return null;
}

function runElevatedCopyWindows(sourceFilesDir, destPluginDir) {
    return new Promise((resolve) => {
        const batPath = path.join(os.tmpdir(), `dafelix_upd_${Date.now()}.bat`);
        const batContent = `@echo off\r\nxcopy "${sourceFilesDir}\\*" "${destPluginDir}\\" /E /I /Y >nul\r\n`;
        try {
            fs.writeFileSync(batPath, batContent, 'utf8');
        } catch (e) {
            return resolve(false);
        }

        const psCmd = `Start-Process -FilePath '${batPath.replace(/'/g, "''")}' -Verb RunAs -Wait`;
        execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], (err) => {
            try { fs.unlinkSync(batPath); } catch (e) {}
            resolve(!err);
        });
    });
}

function runElevatedCopyMac(sourceFilesDir, destPluginDir) {
    return new Promise((resolve) => {
        const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const shellCmd = `cp -R "${esc(sourceFilesDir)}/." "${esc(destPluginDir)}/"`;
        const appleScript = `do shell script "${esc(shellCmd)}" with administrator privileges`;
        execFile('osascript', ['-e', appleScript], (err) => {
            resolve(!err);
        });
    });
}

async function performUpdate({ silent = false } = {}) {
    if (!latestRemoteFeed || isUpdating) return false;
    isUpdating = true;
    const wasPaused = isPaused;

    if (!silent && updateNowBtn) {
        updateNowBtn.disabled = true;
        updateNowBtn.textContent = "Downloading...";
    }

    try {
        const baseRawUrl = REMOTE_FEED_URL.substring(0, REMOTE_FEED_URL.lastIndexOf('/') + 1);
        const fileList = Array.isArray(latestRemoteFeed.files) && latestRemoteFeed.files.length > 0
            ? latestRemoteFeed.files
            : ['index.html', 'main.js', 'jsx/host.jsx', 'CSXS/manifest.xml'];

        const downloaded = [];
        for (const relFile of fileList) {
            const cleanRel = relFile.replace(/^\/+/, '');
            const { buf } = await fetchBufferUrl(baseRawUrl + cleanRel);
            if (!buf || buf.length === 0) {
                throw new Error(`Failed downloading ${cleanRel}`);
            }
            downloaded.push({ relFile: cleanRel, buf });
        }

        const validationErr = validateDownloadedFiles(downloaded);
        if (validationErr) {
            throw new Error(validationErr);
        }

        let waitedMs = 0;
        while (isSyncing && waitedMs < 15000) {
            await sleep(250);
            waitedMs += 250;
        }

        isPaused = true;
        if (!silent && updateNowBtn) {
            updateNowBtn.textContent = "Installing...";
        }

        let directSuccess = true;
        try {
            for (const item of downloaded) {
                const targetPath = path.join(__dirname, ...item.relFile.split('/'));
                await fsp.mkdir(path.dirname(targetPath), { recursive: true });
                await fsp.writeFile(targetPath, item.buf);
            }
        } catch (e) {
            directSuccess = false;
        }

        if (!directSuccess) {
            if (silent) {
                silentUpdateFailedVer = String(latestRemoteFeed.latestVersion || "");
                writeDebugLog('WARN', `Silent update blocked by folder permissions; falling back to manual update bar.`);
                isPaused = wasPaused;
                isUpdating = false;
                return false;
            }

            if (process.platform === 'win32' || process.platform === 'darwin') {
                const tempFilesDir = path.join(os.tmpdir(), `dafelix_pkg_${Date.now()}`);
                for (const item of downloaded) {
                    const tmpTarget = path.join(tempFilesDir, ...item.relFile.split('/'));
                    await fsp.mkdir(path.dirname(tmpTarget), { recursive: true });
                    await fsp.writeFile(tmpTarget, item.buf);
                }
                const ok = process.platform === 'win32'
                    ? await runElevatedCopyWindows(tempFilesDir, __dirname)
                    : await runElevatedCopyMac(tempFilesDir, __dirname);
                try { await fsp.rm(tempFilesDir, { recursive: true, force: true }); } catch (e) {}
                if (!ok) throw new Error("Admin permission cancelled.");
            } else {
                throw new Error("Permission denied writing plugin files.");
            }
        }

        const modeTag = silent ? "auto" : "manual";
        localStorage.setItem(JUST_UPDATED_KEY, JSON.stringify({
            version: String(latestRemoteFeed.latestVersion || ""),
            mode: modeTag
        }));
        writeDebugLog('INFO', `Installed update v${latestRemoteFeed.latestVersion} (${modeTag}). Reloading panel...`);
        window.location.reload();
        return true;
    } catch (err) {
        writeDebugLog('ERROR', `Update (${silent ? 'silent' : 'manual'}) aborted: ${err.message}`);
        if (!silent) {
            log(`Update failed: ${err.message}`, 'ERROR');
            if (updateNowBtn) {
                updateNowBtn.disabled = false;
                updateNowBtn.textContent = "Retry";
            }
        }
        isPaused = wasPaused;
        isUpdating = false;
        return false;
    }
}

if (updateNowBtn) {
    updateNowBtn.addEventListener('click', () => performUpdate({ silent: false }));
}

async function checkRemoteFeed(forceUpdateCheck = false) {
    if (!REMOTE_FEED_URL || REMOTE_FEED_URL.includes("YOUR_USERNAME")) return;

    const { buf, status } = await fetchBufferUrl(REMOTE_FEED_URL);
    if (!buf) {
        if (status > 0) log(`Feed HTTP ${status} (check feed.json URL)`, 'WARN');
        return;
    }

    let data;
    try {
        data = JSON.parse(buf.toString('utf8'));
    } catch (e) {
        log("Feed error: feed.json has invalid JSON syntax.", 'ERROR');
        return;
    }
    if (!data || typeof data !== 'object') return;
    latestRemoteFeed = data;

    // 1. Render active notice from scheduled queue (or legacy fallback) & arm exact flip timer
    renderActiveNoticeFromFeed();

    // 2. Daily silent auto-update check (or immediate on Shift+Sync)
    const now = Date.now();
    const lastCheck = parseInt(localStorage.getItem(LAST_AUTO_UPDATE_KEY) || "0", 10) || 0;
    const isDueForDailyCheck = forceUpdateCheck || (now - lastCheck >= AUTO_UPDATE_INTERVAL_MS);

    if (isNewerVersion(data.latestVersion, PLUGIN_VERSION)) {
        if (isDueForDailyCheck && silentUpdateFailedVer !== String(data.latestVersion)) {
            localStorage.setItem(LAST_AUTO_UPDATE_KEY, String(now));
            const autoOk = await performUpdate({ silent: true });
            if (autoOk) return;
        }

        if (silentUpdateFailedVer === String(data.latestVersion) && updateBarEl && updateLabelEl) {
            updateLabelEl.textContent = `Update available: v${data.latestVersion}`;
            updateBarEl.classList.add('visible');
        }
    } else {
        if (isDueForDailyCheck) {
            localStorage.setItem(LAST_AUTO_UPDATE_KEY, String(now));
        }
        if (updateBarEl) updateBarEl.classList.remove('visible');
    }
}

// ==========================================
// Compact Mode
// ==========================================
function applyCompactState(isCompact) {
    document.body.classList.toggle('compact', isCompact);
    try {
        if (window.__adobe_cep__ && window.__adobe_cep__.resizeContent) {
            window.__adobe_cep__.resizeContent(280, isCompact ? 82 : 320);
        }
    } catch (e) {}
}

if (compactBtn) {
    compactBtn.addEventListener('click', () => {
        const nextState = !document.body.classList.contains('compact');
        localStorage.setItem(COMPACT_MODE_KEY, nextState ? "1" : "0");
        applyCompactState(nextState);
    });
}

// ==========================================
// Folder Modes & File Size Persistence
// ==========================================
function loadKnownSizes() {
    try {
        return JSON.parse(localStorage.getItem(KNOWN_SIZES_KEY) || "{}");
    } catch (e) {
        return {};
    }
}

let saveSizesTimer = null;
function recordFileSize(normPath, size) {
    if (!normPath || typeof size !== 'number' || size <= 0) return;
    if (knownFileSizes[normPath] === size) return;
    knownFileSizes[normPath] = size;

    if (!saveSizesTimer) {
        saveSizesTimer = setTimeout(() => {
            saveSizesTimer = null;
            try {
                const keys = Object.keys(knownFileSizes);
                if (keys.length > 2500) {
                    const trimmed = {};
                    for (const k of keys.slice(-2000)) {
                        trimmed[k] = knownFileSizes[k];
                    }
                    knownFileSizes = trimmed;
                }
                localStorage.setItem(KNOWN_SIZES_KEY, JSON.stringify(knownFileSizes));
            } catch (e) {}
        }, 3000);
    }
}

function getDefaultMode() {
    const saved = localStorage.getItem(DEFAULT_MODE_KEY);
    return (saved === 'same' || saved === 'parent' || saved === 'custom') ? saved : 'parent';
}

function setDefaultMode(mode) {
    if (mode === 'same' || mode === 'parent' || mode === 'custom') {
        localStorage.setItem(DEFAULT_MODE_KEY, mode);
    }
}

function loadProjectConfigs() {
    try {
        return JSON.parse(localStorage.getItem(PROJECT_CONFIGS_KEY) || "{}");
    } catch (e) {
        return {};
    }
}

function getProjectConfig(projPath) {
    const map = loadProjectConfigs();
    const key = path.normalize(projPath).toLowerCase();
    return map[key] || { mode: getDefaultMode() };
}

function saveProjectConfig(projPath, config) {
    const map = loadProjectConfigs();
    const key = path.normalize(projPath).toLowerCase();
    map[key] = config;
    localStorage.setItem(PROJECT_CONFIGS_KEY, JSON.stringify(map));
}

function updateModeButtonsUI(activeMode, customNeedsFolder = false) {
    if (modeSameBtn) modeSameBtn.classList.toggle('active', activeMode === 'same');
    if (modeParentBtn) modeParentBtn.classList.toggle('active', activeMode === 'parent');
    if (modeCustomBtn) {
        modeCustomBtn.classList.toggle('active', activeMode === 'custom');
        modeCustomBtn.classList.toggle('needs-folder', activeMode === 'custom' && customNeedsFolder);
    }
}

async function pathExistsAsync(p) {
    try {
        await fsp.access(p);
        return true;
    } catch (e) {
        return false;
    }
}

async function resolveWatchFolderAsync(projPath, config) {
    const projDir = path.dirname(projPath);
    if (config.mode === 'custom') {
        if (config.customPath && await pathExistsAsync(config.customPath)) {
            return { folder: config.customPath, effectiveMode: 'custom', needsFolder: false };
        }
        return { folder: "", effectiveMode: 'custom', needsFolder: true };
    }
    if (config.mode === 'same') {
        return { folder: projDir, effectiveMode: 'same', needsFolder: false };
    }
    return { folder: path.dirname(projDir), effectiveMode: 'parent', needsFolder: false };
}

// ==========================================
// Async XMP Own-Export Detection & Temp Export Guard
// ==========================================
function decodeXmlEntities(str) {
    return str
        .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => {
            try { return String.fromCodePoint(parseInt(hex, 16)); } catch (e) { return m; }
        })
        .replace(/&#(\d+);/g, (m, dec) => {
            try { return String.fromCodePoint(parseInt(dec, 10)); } catch (e) { return m; }
        })
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

async function readHeadAndTailTextAsync(fullPath) {
    const HEAD_BYTES = 512 * 1024;
    const TAIL_BYTES = 1024 * 1024;
    let fh;
    try {
        fh = await fsp.open(fullPath, 'r');
        const st = await fh.stat();
        const size = st.size;
        if (size <= 0) return "";

        if (size <= HEAD_BYTES + TAIL_BYTES) {
            const buf = Buffer.alloc(size);
            await fh.read(buf, 0, size, 0);
            return buf.toString('utf8');
        }

        const headBuf = Buffer.alloc(HEAD_BYTES);
        const tailBuf = Buffer.alloc(TAIL_BYTES);
        await fh.read(headBuf, 0, HEAD_BYTES, 0);
        await fh.read(tailBuf, 0, TAIL_BYTES, size - TAIL_BYTES);
        return headBuf.toString('utf8') + "\n" + tailBuf.toString('utf8');
    } catch (e) {
        return "";
    } finally {
        if (fh) {
            try { await fh.close(); } catch (e) {}
        }
    }
}

async function isExportFromCurrentProjectAsync(filePath, projPath) {
    if (!projPath) return false;
    const ext = path.extname(filePath).toLowerCase();
    if (!XMP_CHECK_EXTENSIONS.has(ext)) return false;

    const text = await readHeadAndTailTextAsync(filePath);
    if (!text) return false;

    if (!text.includes('creatorAtom') && !text.includes('ProjectPath') && !text.includes('.prproj')) {
        return false;
    }

    let searchZone = text;
    const xmpStart = text.indexOf('<x:xmpmeta');
    const xmpEnd = text.lastIndexOf('</x:xmpmeta>');
    if (xmpStart !== -1 && xmpEnd > xmpStart) {
        searchZone = text.substring(xmpStart, xmpEnd + 12);
    }

    const isAdobeProjectLink =
        searchZone.includes('creatorAtom') ||
        searchZone.includes('Adobe Premiere') ||
        searchZone.includes('Adobe Media Encoder');

    if (!isAdobeProjectLink) return false;

    const projBase = path.basename(projPath);
    const projFileLower = projBase.toLowerCase();
    const projFileEncoded = encodeURIComponent(projBase).toLowerCase();
    const projFileSpacesEncoded = projFileLower.replace(/ /g, '%20');

    const decoded = decodeXmlEntities(searchZone).toLowerCase();
    return (
        decoded.includes(projFileLower) ||
        decoded.includes(projFileEncoded) ||
        decoded.includes(projFileSpacesEncoded)
    );
}

async function isFileUnlockedAsync(fullPath) {
    let fh;
    try {
        fh = await fsp.open(fullPath, 'r+');
        return true;
    } catch (e) {
        return false;
    } finally {
        if (fh) {
            try { await fh.close(); } catch (e) {}
        }
    }
}

async function isTempExportArtifactAsync(fullPath) {
    const ext = path.extname(fullPath).toLowerCase();
    if (ext !== '.aac' && ext !== '.m4a') return false;

    const dir = path.dirname(fullPath);
    const base = path.parse(fullPath).name;
    const siblingExts = ['.m4v', '.tmp', '.mp4', '.mov'];
    const now = Date.now();

    for (const sExt of siblingExts) {
        const siblingPath = path.join(dir, base + sExt);
        if (await pathExistsAsync(siblingPath)) {
            if (sExt === '.m4v' || sExt === '.tmp') return true;
            if (!(await isFileUnlockedAsync(siblingPath))) return true;
            try {
                const st = await fsp.stat(siblingPath);
                if (now - st.mtimeMs < 20000) return true;
            } catch (e) {
                return true;
            }
        }
    }
    return false;
}

// ==========================================
// Async File & Path Helpers
// ==========================================
function normalizeForCompare(p) {
    return path.resolve(p).replace(/[\\\/]+$/, '').toLowerCase();
}

async function isPathInsideDirAsync(filePath, parentDir, parentRealPath) {
    const normFile = normalizeForCompare(filePath);
    const normParent = normalizeForCompare(parentDir);
    if (normFile === normParent) return false;

    const rel = path.relative(normParent, normFile);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return true;
    }

    try {
        const realFile = normalizeForCompare(await fsp.realpath(filePath));
        const realParent = normalizeForCompare(parentRealPath || parentDir);
        const realRel = path.relative(realParent, realFile);
        return realRel !== "" && !realRel.startsWith("..") && !path.isAbsolute(realRel);
    } catch (e) {
        return false;
    }
}

function getExternalGroupName(mediaPath) {
    const parentDir = path.dirname(mediaPath);
    const parentName = path.basename(parentDir);
    const genericSubfolders = new Set([
        'project', 'footage', 'gelem', 'media', 'assets',
        'graphics', 'graphix', 'audio', 'music', 'sfx', 'imports'
    ]);

    let chosen = parentName;
    if (/^\d{2,4}_/.test(parentName) || genericSubfolders.has(parentName.toLowerCase())) {
        const grandParentDir = path.dirname(parentDir);
        const grandParentName = path.basename(grandParentDir);
        if (grandParentName && grandParentName !== parentName) {
            chosen = grandParentName;
        }
    }

    const sanitized = (chosen || "Misc").replace(/[<>:"\/\\|?*]+/g, '_').trim();
    return sanitized || "Misc";
}

async function getUniqueDestPathAsync(targetDir, fileName, srcSize) {
    const parsed = path.parse(fileName);
    let candidate = path.join(targetDir, fileName);
    let counter = 1;

    while (await pathExistsAsync(candidate)) {
        try {
            const stat = await fsp.stat(candidate);
            if (stat.size === srcSize) {
                return { destPath: candidate, alreadyCopied: true };
            }
        } catch (e) {}
        candidate = path.join(targetDir, `${parsed.name}_${counter}${parsed.ext}`);
        counter++;
    }
    return { destPath: candidate, alreadyCopied: false };
}

async function scanDiskFilesAsync(rootDir) {
    const results = [];
    const stack = [rootDir];
    let hitLimit = false;
    let opsSinceYield = 0;

    while (stack.length > 0) {
        if (isPaused) break;
        const dir = stack.pop();
        let entries;
        try {
            entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch (e) {
            continue;
        }

        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;

            opsSinceYield++;
            if (opsSinceYield >= 40) {
                opsSinceYield = 0;
                await sleep(0);
            }

            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (IGNORED_FOLDERS_LOWER.has(entry.name.toLowerCase())) continue;
                stack.push(fullPath);
            } else {
                const ext = path.extname(entry.name).toLowerCase();
                if (!ALLOWED_EXTENSIONS.has(ext)) continue;

                try {
                    const stat = await fsp.stat(fullPath);
                    if (stat.size === 0) continue;
                    const relDir = path.relative(rootDir, dir);
                    results.push({ fullPath, relDir, size: stat.size });

                    if (results.length >= MAX_SCAN_FILES) {
                        hitLimit = true;
                        stack.length = 0;
                        break;
                    }
                } catch (e) {}
            }
        }
    }

    return { files: results, hitLimit };
}

function buildExpectedBinPath(masterBinName, relDir) {
    const parts = [masterBinName];
    if (relDir && relDir !== "." && relDir !== "") {
        const subParts = relDir.split(/[\\\/]+/).filter(Boolean);
        parts.push(...subParts);
    }
    return parts.join("/");
}

// ==========================================
// Main Sync Loop (Non-Blocking & Batched)
// ==========================================
function scheduleNextSync(delayMs = BASE_SCAN_INTERVAL_MS) {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
        syncTimer = null;
        runSync();
    }, delayMs);
}

async function runSync() {
    if (isPaused || isSyncing || isUpdating) {
        scheduleNextSync(BASE_SCAN_INTERVAL_MS);
        return;
    }

    isSyncing = true;
    const tStart = Date.now();
    let nextDelay = BASE_SCAN_INTERVAL_MS;
    let jsxItemsMs = 0;
    let diskScanMs = 0;
    let statsMovedExisting = 0;
    let statsRelinked = 0;
    let statsImported = 0;
    let statsExternal = 0;
    let statsSkippedExport = 0;
    let diskFileCount = 0;

    try {
        const projPath = await evalJSX('daFelix_getProjectPath()');

        if (projPath === "EvalScript error." && !loggedJsxError) {
            loggedJsxError = true;
            log("JSX error: reloading host.jsx...", 'WARN');
            await ensureHostJsxLoaded();
        }

        if (!projPath || projPath === 'undefined' || projPath === "EvalScript error." || !(await pathExistsAsync(projPath))) {
            currentProjectPath = "";
            currentRoot = "";
            const defMode = getDefaultMode();
            if (rootPathEl) {
                rootPathEl.classList.remove('warning');
                rootPathEl.textContent = "No saved Premiere project open.";
            }
            updateModeButtonsUI(defMode, defMode === 'custom');
            isSyncing = false;
            scheduleNextSync(BASE_SCAN_INTERVAL_MS);
            return;
        }

        currentProjectPath = projPath;
        const config = getProjectConfig(projPath);
        const { folder: targetRoot, effectiveMode, needsFolder } = await resolveWatchFolderAsync(projPath, config);

        updateModeButtonsUI(effectiveMode, needsFolder);

        if (needsFolder) {
            currentRoot = "";
            if (rootPathEl) {
                rootPathEl.classList.add('warning');
                rootPathEl.textContent = "Custom mode: click Custom to select a watch folder";
            }
            isSyncing = false;
            scheduleNextSync(BASE_SCAN_INTERVAL_MS);
            return;
        }

        if (rootPathEl) rootPathEl.classList.remove('warning');

        if (targetRoot !== currentRoot) {
            currentRoot = targetRoot;
            currentRootRealPath = await fsp.realpath(currentRoot).catch(() => currentRoot);
            attemptedPaths.clear();
            failedExternalPaths.clear();
            pendingSizes.clear();
            warnedScanLimitForRoot = "";
            hasLoggedFirstSyncForRoot = false;
            if (rootPathEl) rootPathEl.textContent = currentRoot;
            log(`Watching (${effectiveMode}): ${path.basename(currentRoot)}`);
            writeDebugLog('INFO', `Watch root set: ${currentRoot} (mode=${effectiveMode})`);
        }

        const masterBinName = path.parse(projPath).name;
        const encMasterBin = encodeURIComponent(masterBinName);
        let didModifyProject = false;
        let hasMorePendingWork = false;

        const tJsx0 = Date.now();
        const itemsRaw = await evalJSX('daFelix_getProjectItems()');
        jsxItemsMs = Date.now() - tJsx0;

        if (jsxItemsMs > 400) {
            nextDelay = SLOW_SCAN_INTERVAL_MS;
        }

        if (itemsRaw === "EvalScript error.") {
            if (!loggedJsxError) {
                loggedJsxError = true;
                log("JSX error: jsx/host.jsx is outdated. Restart Premiere.", 'ERROR');
            }
            isSyncing = false;
            scheduleNextSync(BASE_SCAN_INTERVAL_MS);
            return;
        }

        const projectItems = itemsRaw
            ? itemsRaw.split('|||').filter(Boolean).map(entry => {
                const parts = entry.split(':::');
                return {
                    mediaPath: parts[0],
                    canRelink: parts[1] === '1',
                    binPath: parts[2] || ""
                };
            })
            : [];

        if (AUTO_COLLECT_EXTERNAL && projectItems.length > 0 && !isPaused) {
            const externalBaseDir = path.join(currentRoot, EXTERNAL_FOLDER_NAME);

            for (const item of projectItems) {
                if (isPaused) break;
                if (statsExternal >= MAX_EXTERNAL_PER_TICK) {
                    hasMorePendingWork = true;
                    break;
                }
                if (!item.canRelink || !item.mediaPath) continue;

                const normOld = normalizeForCompare(item.mediaPath);
                if (failedExternalPaths.has(normOld)) continue;
                if (path.extname(item.mediaPath).toLowerCase() === '.prproj') continue;

                if (!(await isPathInsideDirAsync(item.mediaPath, currentRoot, currentRootRealPath))) {
                    try {
                        let srcStat;
                        try {
                            srcStat = await fsp.stat(item.mediaPath);
                        } catch (e) {
                            continue;
                        }
                        if (!srcStat.isFile() || srcStat.size === 0) continue;
                        if (!(await isFileUnlockedAsync(item.mediaPath))) continue;

                        const groupName = getExternalGroupName(item.mediaPath);
                        const targetDiskDir = path.join(externalBaseDir, groupName);
                        await fsp.mkdir(targetDiskDir, { recursive: true });

                        const { destPath, alreadyCopied } = await getUniqueDestPathAsync(
                            targetDiskDir,
                            path.basename(item.mediaPath),
                            srcStat.size
                        );

                        if (!alreadyCopied) {
                            await fsp.copyFile(item.mediaPath, destPath);
                        }

                        const relBinPath = path.join(EXTERNAL_FOLDER_NAME, groupName);
                        const encOld = encodeURIComponent(item.mediaPath);
                        const encNew = encodeURIComponent(destPath);
                        const encExtBin = encodeURIComponent(relBinPath);

                        const res = await evalJSX(
                            `daFelix_relinkAndMove("${encOld}", "${encNew}", "${encMasterBin}", "${encExtBin}", ${SYNC_BIN_COLOR_INDEX})`
                        );

                        if (res === "MOVED") {
                            item.mediaPath = destPath;
                            item.binPath = `${masterBinName}/${EXTERNAL_FOLDER_NAME}/${groupName}`;
                            recordFileSize(normalizeForCompare(destPath), srcStat.size);
                            didModifyProject = true;
                            statsExternal++;
                            log(`External/${groupName} -> ${path.basename(destPath)}`);
                            await sleep(80);
                        } else {
                            failedExternalPaths.add(normOld);
                        }
                    } catch (e) {
                        failedExternalPaths.add(normOld);
                        writeDebugLog('WARN', `External collect failed for ${item.mediaPath}: ${e.message}`);
                    }
                }
            }
        }

        const tScan0 = Date.now();
        const { files: diskFiles, hitLimit } = await scanDiskFilesAsync(currentRoot);
        diskScanMs = Date.now() - tScan0;
        diskFileCount = diskFiles.length;

        if (hitLimit && warnedScanLimitForRoot !== currentRoot) {
            warnedScanLimitForRoot = currentRoot;
            log(`Safety limit: >${MAX_SCAN_FILES} files in folder. Check Watch Mode!`, 'WARN');
        }

        if (diskFiles.length > 0 && !isPaused) {
            const existingByPath = new Map();
            const missingByName = new Map();

            for (const item of projectItems) {
                if (!item.mediaPath) continue;
                const norm = normalizeForCompare(item.mediaPath);
                existingByPath.set(norm, item);

                if (!(await pathExistsAsync(item.mediaPath))) {
                    const baseName = path.basename(item.mediaPath).toLowerCase();
                    if (!missingByName.has(baseName)) {
                        missingByName.set(baseName, []);
                    }
                    missingByName.get(baseName).push({
                        oldPath: item.mediaPath,
                        size: knownFileSizes[norm]
                    });
                }
            }

            const existingMovesQueue = [];
            const newImportsByDir = new Map();

            for (const f of diskFiles) {
                if (isPaused) break;
                const norm = normalizeForCompare(f.fullPath);
                recordFileSize(norm, f.size);

                const expectedBinPath = buildExpectedBinPath(masterBinName, f.relDir);
                const existingItem = existingByPath.get(norm);

                if (existingItem) {
                    if (existingItem.binPath !== expectedBinPath && !attemptedPaths.has("move:" + norm)) {
                        existingMovesQueue.push({ fullPath: f.fullPath, relDir: f.relDir, norm });
                    }
                    continue;
                }

                if (attemptedPaths.has(norm)) continue;
                if (await isTempExportArtifactAsync(f.fullPath)) continue;

                if (!(await isFileUnlockedAsync(f.fullPath))) {
                    pendingSizes.set(norm, f.size);
                    continue;
                }

                const prevSize = pendingSizes.get(norm);
                if (prevSize === undefined || prevSize !== f.size) {
                    pendingSizes.set(norm, f.size);
                    continue;
                }

                pendingSizes.delete(norm);
                attemptedPaths.add(norm);

                if (await isExportFromCurrentProjectAsync(f.fullPath, currentProjectPath)) {
                    statsSkippedExport++;
                    log(`Skipped own export: ${path.basename(f.fullPath)}`);
                    continue;
                }

                const baseName = path.basename(f.fullPath).toLowerCase();
                const candidates = missingByName.get(baseName) || [];
                let matchedIdx = candidates.findIndex(c => typeof c.size === 'number' && c.size === f.size);
                if (matchedIdx === -1 && candidates.length === 1 && candidates[0].size === undefined) {
                    matchedIdx = 0;
                }

                if (matchedIdx !== -1) {
                    const matched = candidates.splice(matchedIdx, 1)[0];
                    const encOld = encodeURIComponent(matched.oldPath);
                    const encFile = encodeURIComponent(f.fullPath);
                    const encRel = encodeURIComponent(f.relDir);
                    const res = await evalJSX(
                        `daFelix_relinkAndMove("${encOld}", "${encFile}", "${encMasterBin}", "${encRel}", ${SYNC_BIN_COLOR_INDEX})`
                    );
                    if (res === "MOVED") {
                        didModifyProject = true;
                        statsRelinked++;
                        log(`Moved: ${path.basename(f.fullPath)}`);
                        await sleep(60);
                        continue;
                    }
                }

                const dirKey = f.relDir || "";
                if (!newImportsByDir.has(dirKey)) {
                    newImportsByDir.set(dirKey, []);
                }
                newImportsByDir.get(dirKey).push(f);
            }

            if (existingMovesQueue.length > 0 && !isPaused) {
                const toMoveNow = existingMovesQueue.slice(0, MAX_MOVES_PER_TICK);
                if (existingMovesQueue.length > MAX_MOVES_PER_TICK) {
                    hasMorePendingWork = true;
                }

                for (let i = 0; i < toMoveNow.length; i += MOVE_BATCH_SIZE) {
                    if (isPaused) break;
                    const chunk = toMoveNow.slice(i, i + MOVE_BATCH_SIZE);
                    for (const entry of chunk) {
                        attemptedPaths.add("move:" + entry.norm);
                    }
                    const payload = chunk
                        .map(entry => `${encodeURIComponent(entry.fullPath)}:::${encodeURIComponent(entry.relDir)}`)
                        .join("|||");

                    const res = await evalJSX(
                        `daFelix_moveItemsBatch("${payload}", "${encMasterBin}", ${SYNC_BIN_COLOR_INDEX})`
                    );
                    const count = parseInt(res, 10) || 0;
                    if (count > 0) {
                        statsMovedExisting += count;
                        didModifyProject = true;
                    }
                    await sleep(120);
                }

                if (statsMovedExisting > 0) {
                    log(`Organized ${statsMovedExisting} existing clip(s) into project bins.`);
                }
            }

            for (const [relDir, filesInDir] of newImportsByDir.entries()) {
                if (isPaused) break;
                const encRel = encodeURIComponent(relDir);

                for (let i = 0; i < filesInDir.length; i += IMPORT_BATCH_SIZE) {
                    if (isPaused) break;
                    const chunk = filesInDir.slice(i, i + IMPORT_BATCH_SIZE);
                    const encodedPaths = chunk.map(f => encodeURIComponent(f.fullPath)).join("|||");

                    await evalJSX(
                        `daFelix_importFilesBatch("${encodedPaths}", "${encMasterBin}", "${encRel}", ${SYNC_BIN_COLOR_INDEX})`
                    );
                    didModifyProject = true;
                    statsImported += chunk.length;

                    if (chunk.length === 1) {
                        log(`+ ${path.basename(chunk[0].fullPath)}`);
                    } else {
                        log(`+ Imported ${chunk.length} files into ${relDir || masterBinName}`);
                    }
                    await sleep(120);
                }
            }
        }

        if (didModifyProject && !isPaused) {
            await evalJSX(`daFelix_cleanEmptyBins("${encMasterBin}")`);
        }

        const totalMs = Date.now() - tStart;
        const hadActivity = (statsMovedExisting + statsRelinked + statsImported + statsExternal + statsSkippedExport) > 0;
        if (!hasLoggedFirstSyncForRoot || hadActivity || totalMs > 250) {
            hasLoggedFirstSyncForRoot = true;
            writeDebugLog(
                'PERF',
                `Sync ${totalMs}ms (jsxItems=${jsxItemsMs}ms, diskScan=${diskScanMs}ms, diskFiles=${diskFileCount}, ` +
                `projItems=${projectItems.length}, orgMoved=${statsMovedExisting}, relinked=${statsRelinked}, ` +
                `imported=${statsImported}, external=${statsExternal}, skippedExport=${statsSkippedExport})`
            );
        }

        if (hasMorePendingWork && !isPaused) {
            nextDelay = BATCH_CONTINUE_DELAY_MS;
        }
    } catch (err) {
        log(`Error: ${err.message}`, 'ERROR');
    }

    isSyncing = false;
    scheduleNextSync(nextDelay);
}

// ==========================================
// Button Events
// ==========================================
if (modeSameBtn) {
    modeSameBtn.addEventListener('click', () => {
        setDefaultMode('same');
        if (currentProjectPath) {
            saveProjectConfig(currentProjectPath, { mode: 'same' });
            currentRoot = "";
            runSync();
        } else {
            updateModeButtonsUI('same', false);
        }
    });
}

if (modeParentBtn) {
    modeParentBtn.addEventListener('click', () => {
        setDefaultMode('parent');
        if (currentProjectPath) {
            saveProjectConfig(currentProjectPath, { mode: 'parent' });
            currentRoot = "";
            runSync();
        } else {
            updateModeButtonsUI('parent', false);
        }
    });
}

if (modeCustomBtn) {
    modeCustomBtn.addEventListener('click', async () => {
        setDefaultMode('custom');

        if (!currentProjectPath) {
            updateModeButtonsUI('custom', true);
            log("Custom mode set as default. Open a saved Premiere project to choose its folder.");
            return;
        }

        const existingCfg = getProjectConfig(currentProjectPath);
        const prevCustomPath = (existingCfg && existingCfg.customPath) ? existingCfg.customPath : "";
        const hasPrevValid = Boolean(prevCustomPath && await pathExistsAsync(prevCustomPath));

        saveProjectConfig(currentProjectPath, { mode: 'custom', customPath: hasPrevValid ? prevCustomPath : "" });
        updateModeButtonsUI('custom', !hasPrevValid);

        const startDir = hasPrevValid ? prevCustomPath : (currentRoot || path.dirname(currentProjectPath));
        const encStart = encodeURIComponent(startDir);
        const res = await evalJSX(`daFelix_selectFolder("${encStart}")`);

        if (res && res.startsWith("ERR:")) {
            log(`Folder dialog error: ${decodeURIComponent(res.slice(4))}`, 'ERROR');
            runSync();
            return;
        }

        if (res && res !== "" && res !== "EvalScript error.") {
            const selected = path.normalize(decodeURIComponent(res));
            if (await pathExistsAsync(selected)) {
                saveProjectConfig(currentProjectPath, { mode: 'custom', customPath: selected });
                currentRoot = "";
                log(`Custom folder: ${path.basename(selected)}`);
                runSync();
                return;
            }
        }

        if (!hasPrevValid) {
            currentRoot = "";
            if (rootPathEl) {
                rootPathEl.classList.add('warning');
                rootPathEl.textContent = "Custom mode: click Custom to select a watch folder";
            }
            log("Custom mode active — waiting for folder selection.");
        }
    });
}

if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
        isPaused = !isPaused;
        toggleBtn.textContent = isPaused ? "Resume" : "Pause";
        if (dotEl) dotEl.classList.toggle('paused', isPaused);
        log(isPaused ? "Sync paused." : "Sync resumed.");
        if (!isPaused) scheduleNextSync(200);
    });
}

if (syncBtn) {
    syncBtn.addEventListener('click', (e) => {
        if (e.shiftKey) {
            attemptedPaths.clear();
            failedExternalPaths.clear();
            pendingSizes.clear();
            warnedScanLimitForRoot = "";
            silentUpdateFailedVer = "";
            log("Force rescanning & checking for updates...");
            checkRemoteFeed(true);
        }
        runSync();
    });
}

// ==========================================
// Startup
// ==========================================
(async function init() {
    await trimDebugLogIfNeeded();
    writeDebugLog('INFO', `Startup v${PLUGIN_VERSION} | platform=${process.platform} | dir=${__dirname}`);

    const rawUpdated = localStorage.getItem(JUST_UPDATED_KEY);
    if (rawUpdated) {
        localStorage.removeItem(JUST_UPDATED_KEY);
        try {
            const parsed = JSON.parse(rawUpdated);
            const prefix = parsed.mode === 'auto' ? 'Auto-updated' : 'Updated';
            log(`${prefix} successfully to v${parsed.version}!`);
        } catch (e) {
            log(`Updated successfully to v${rawUpdated}!`);
        }
    }

    applyCompactState(localStorage.getItem(COMPACT_MODE_KEY) === "1");
    const defMode = getDefaultMode();
    updateModeButtonsUI(defMode, defMode === 'custom');

    await ensureHostJsxLoaded();
    scheduleNextSync(1000);
    setTimeout(() => checkRemoteFeed(false), 2000);
    setInterval(() => checkRemoteFeed(false), FEED_POLL_INTERVAL_MS);
})();