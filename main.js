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
const PLUGIN_VERSION = "1.5.4";
const REMOTE_FEED_URL = "https://raw.githubusercontent.com/doobif/DaFelixSync/refs/heads/main/feed.json";

const BASE_SCAN_INTERVAL_MS = 4000;
const SLOW_SCAN_INTERVAL_MS = 8000;
const QUICK_RECHECK_MS = 1000; // while a returned file is being relinked
const BATCH_CONTINUE_DELAY_MS = 900;
const FEED_POLL_INTERVAL_MS = 5 * 60 * 1000;   // Notices and plugin updates, one small file
const FEED_BACKOFF_MS = 30 * 60 * 1000;        // If GitHub says we ask too often
const UPDATE_IDLE_WAIT_MS = 10 * 60 * 1000;    // How long an update waits for a running sync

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
const MAX_UI_LOG_LINES = 200;
const SLOW_SYNC_LOG_MS = 1500;
const MAX_RELINK_ATTEMPTS = 3;

// Comparing two files that share a name and a size
const COMPARE_FULL_BYTES = 32 * 1024 * 1024;
const COMPARE_SAMPLES = 32;
const COMPARE_SAMPLE_BYTES = 256 * 1024;
const TEMP_COPY_PREFIX = '.dafelix_tmp_';

const MIRROR_PREFIX = "Mirrored - ";
const SETTLE_MS = 30 * 1000;      // Recordings and raw video streams: wait until nobody writes to them
const MOVE_OUT_DELAY_MS = 8000;   // How long the editor's own things may sit in the mirrored bin

// Deep metadata reading limits
const META_MAX_SINGLE_BOX = 16 * 1024 * 1024;
const META_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const FALLBACK_HEAD_BYTES = 2 * 1024 * 1024;
const FALLBACK_TAIL_BYTES = 8 * 1024 * 1024;

const PROJECT_CONFIGS_KEY = "dafelix_project_configs_v2";
const DEFAULT_MODE_KEY = "dafelix_default_mode_v2";
const COMPACT_MODE_KEY = "dafelix_compact_v1";
const KNOWN_SIZES_KEY = "dafelix_known_sizes_v1";
// Premiere reports clips as offline while it is still loading them after a project was opened
const LOADING_GRACE_MS = 30 * 1000;
const FILE_STAMPS_KEY = "dafelix_file_stamps_v1";
const NOTICE_STATE_KEY = "dafelix_notice_state_v1";
const STYLE_IMPORTS_KEY = "dafelix_style_imports_v1";
const PAUSED_SESSION_KEY = "dafelix_paused_v1"; // sessionStorage: survives a panel reload, not a restart
const JUST_UPDATED_KEY = "dafelix_just_updated_v1";

const IGNORED_FOLDERS_LOWER = new Set([
    'proxies',
    'proxy',
    'motion graphics template media',
    '$recycle.bin',
    'system volume information',
    '.git',
    'node_modules',
    'venv',
    '.venv',
    '__pycache__',
    'site-packages'
]);

// Also the Beta version: "Adobe Premiere Pro (Beta) Auto-Save"
const IGNORED_FOLDER_RE = /^adobe premiere pro( \(beta\))? (auto-save|video previews|audio previews)$/i;
const CAPTURED_FOLDER_RE = /[\\/]adobe premiere pro( \(beta\))? captured [^\\/]*[\\/]/i;

function isIgnoredFolder(name) {
    return IGNORED_FOLDERS_LOWER.has(name.toLowerCase()) || IGNORED_FOLDER_RE.test(name);
}

// Imported together in groups of 12. Everything else goes in one by one, so a format
// that Premiere refuses on this computer does not stop its neighbours.
const COMMON_EXTENSIONS = new Set([
    '.mp4', '.mov', '.mxf', '.avi', '.mkv', '.mts', '.ts',
    '.wav', '.mp3', '.aac', '.m4a', '.aif', '.aiff',
    '.png', '.jpg', '.jpeg', '.psd', '.ai', '.tif', '.tiff', '.webp', '.svg',
    '.prtextstyle'
]);

// Adobe's list of supported formats, without project files, EDL/XML and batch lists
const ALLOWED_EXTENSIONS = new Set([
    ...COMMON_EXTENSIONS,
    '.3gp', '.3g2', '.asf', '.crm', '.dv', '.m1v', '.m2t', '.m2ts', '.m2v', '.m4v',
    '.mpeg', '.mpe', '.mpg', '.r3d', '.vob', '.wmv',
    '.asnd', '.bwf',
    '.heic', '.heif', '.gif', '.bmp', '.dib', '.rle', '.dpx', '.exr', '.mxr', '.sxr',
    '.eps', '.ico', '.jpe', '.jfif', '.tga', '.icb', '.vda', '.vst', '.ptl', '.prtl',
    '.srt', '.stl', '.scc', '.mcc', '.dfxp'
]);

// Files that are one clip together: numbered film frames, and RED clips split into parts.
// Numbered photos (JPG, PNG...) stay separate files.
const FRAME_FILE_RE = /^(.*?)(\d{2,})\.(exr|dpx|mxr|sxr)$/i;
const RED_PART_RE = /^(.*_)(\d{3})\.(r3d)$/i;

function getGroupKey(fullPath) {
    const name = path.basename(fullPath);
    const m = FRAME_FILE_RE.exec(name) || RED_PART_RE.exec(name);
    if (!m) return "";
    return normalizeForCompare(path.join(path.dirname(fullPath), `${m[1]}#${m[2].length}.${m[3]}`));
}

// Video/audio only — exported still frames (PNG/JPG/etc.) stay imported as requested
const XMP_CHECK_EXTENSIONS = new Set([
    '.mp4', '.mov', '.mxf', '.avi', '.mkv', '.mts', '.ts',
    '.wav', '.mp3', '.aac', '.m4a', '.aif', '.aiff',
    '.3gp', '.3g2', '.asf', '.crm', '.dv', '.m1v', '.m2t', '.m2ts', '.m2v', '.m4v',
    '.mpeg', '.mpe', '.mpg', '.r3d', '.vob', '.wmv', '.asnd', '.bwf'
]);

const TEMP_UUID_AUDIO_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let isPaused = false;
let isSyncing = false;
let isUpdating = false;
let syncTimer = null;
let noticeTransitionTimer = null;
let currentProjectPath = "";
let currentRoot = "";
let currentRootRealPath = "";
let sessionProjectPath = "";
let attemptedPaths = new Set();
let failedExternalPaths = new Set();
let relinkAttempts = new Map();
let pendingSizes = new Map();
let attemptedStamps = new Map();  // What the file looked like when we last tried it
let settleSince = new Map();
let refreshPending = new Map();
let spareClips = new Map(); // extra clips after a file was dragged back in: id -> path
let workedThisSession = new Set(); // clips seen online, or with their file missing, since the project opened
let offlineSince = new Map(); // offline clips whose file is there: path -> first seen
let copiedBack = new Set(); // files we copied back ourselves, so they are known to be complete
let returnedSeen = new Map(); // offline clips whose file is back: path -> last seen stamp
let foreignSince = new Map();     // Editor's things seen inside the mirrored bin
let moveOutFailed = new Set();
let mirrorBinsSeen = new Set();   // Bins that had a folder on disk in this session
let masterRenameFailed = false;
let fileStamps = loadFileStamps();
let knownFileSizes = loadKnownSizes();
let latestRemoteFeed = null;
let currentNoticeId = "";
let silentUpdateFailedVer = "";
let updateInProgress = false;
let isDialogOpen = false;
let isCheckingFeed = false;
let feedBackoffUntil = 0;
let lastFeedProblem = "";
let lastUpdateProblem = "";
let loggedJsxError = false;
let warnedScanLimitForRoot = "";
let warnedUnsafeRoot = "";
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
const noticeImgWrapEl = document.getElementById('noticeImgWrap');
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

let debugLogFlushCount = 0;
async function flushDebugLog() {
    if (debugLogFlushing || debugLogQueue.length === 0) return;
    debugLogFlushing = true;
    debugLogFlushCount++;
    if (debugLogFlushCount % 200 === 0) await trimDebugLogIfNeeded();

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
    if (!logEl) return;
    // textContent, not innerHTML: file names must never be read as HTML
    const line = document.createElement('div');
    line.textContent = `[${time}] ${msg}`;
    logEl.insertBefore(line, logEl.firstChild);
    while (logEl.childNodes.length > MAX_UI_LOG_LINES) {
        logEl.removeChild(logEl.lastChild);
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

// Thrown when the editor switched to another project while a sync was running
class ProjectChangedError extends Error {}

// Calls a host.jsx function that only acts if projPath is still the active project
async function callHost(projPath, fnName, ...args) {
    const encoded = [projPath, ...args].map((a) =>
        typeof a === 'number' ? String(a) : `"${encodeURIComponent(a)}"`
    );
    const res = await evalJSX(`${fnName}(${encoded.join(', ')})`);
    if (res === "WRONG_PROJECT") throw new ProjectChangedError("Active project changed");
    return res;
}

// Loads host.jsx and checks that Premiere really runs this version of it.
// Returns "OK", "CRASHED" (the file itself fails) or "UNKNOWN" (no clear answer).
async function ensureHostJsxLoaded() {
    try {
        const encJsx = encodeURIComponent(path.join(__dirname, 'jsx', 'host.jsx').replace(/\\/g, '/'));
        // Top level on purpose: inside a function the definitions would stay local to it
        const loadRes = await evalJSX(`$.evalFile(new File(decodeURIComponent("${encJsx}")))`);
        const running = await evalJSX(
            `(typeof DAFELIX_HOST_VERSION === "undefined") ? "none" : String(DAFELIX_HOST_VERSION)`
        );
        if (running === PLUGIN_VERSION) {
            writeDebugLog('INFO', `host.jsx load check: OK (v${running})`);
            return "OK";
        }
        const premiereAnswers = (await evalJSX('String(1 + 1)')) === "2";
        writeDebugLog('ERROR', `host.jsx load check: running "${running}" instead of v${PLUGIN_VERSION}, load result "${loadRes}"`);
        if (premiereAnswers && loadRes === "EvalScript error.") return "CRASHED";
        if (premiereAnswers) log("Close and reopen Premiere once to finish the update.", 'WARN');
        return "UNKNOWN";
    } catch (e) {
        writeDebugLog('ERROR', `host.jsx load exception: ${e.message}`);
        return "UNKNOWN";
    }
}

// ==========================================
// Notice Card State & Timed Queue Scheduling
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

function hideNoticeImage() {
    if (noticeImgEl) noticeImgEl.removeAttribute('src');
    if (noticeImgWrapEl) noticeImgWrapEl.classList.remove('visible');
    if (noticeCardEl) noticeCardEl.classList.remove('has-image');
}

function showNoticeImage(url) {
    if (!noticeImgEl || !noticeImgWrapEl) return;
    if (noticeImgEl.getAttribute('src') !== url) {
        noticeImgEl.src = url;
    }
    noticeImgWrapEl.classList.add('visible');
    if (noticeCardEl) noticeCardEl.classList.add('has-image');
    noticeImgEl.onerror = () => { hideNoticeImage(); };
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
    const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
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
                showNoticeImage(resolvedImg);
            } else {
                hideNoticeImage();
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
        hideNoticeImage();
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

// GitHub can serve a mix of old and new files for a few minutes after a release.
// Every file that states its version must state the one we are installing.
function findStaleFile(downloaded, version) {
    for (const item of downloaded) {
        const lower = item.relFile.toLowerCase();
        const text = item.buf.toString('utf8');
        let m;
        if (lower === 'main.js') {
            m = text.match(/const PLUGIN_VERSION = "([^"]+)"/);
        } else if (lower === 'csxs/manifest.xml') {
            m = text.match(/ExtensionBundleVersion="([^"]+)"/);
        } else {
            m = text.match(/DAFELIX_FILE_VERSION:\s*([0-9.]+)/);
        }
        if (m && m[1] !== version) return `${item.relFile} is still v${m[1]}`;
    }
    return null;
}

function validateDownloadedFiles(downloaded) {
    for (const item of downloaded) {
        const lower = item.relFile.toLowerCase();
        if (path.isAbsolute(item.relFile) || item.relFile.split(/[\\\/]/).includes('..')) {
            return `Unsafe file path in feed: ${item.relFile}`;
        }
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
            if (!text.includes('dafelix-boot')) {
                return "Downloaded index.html has no rollback loader.";
            }
        } else if (lower.endsWith('host.jsx')) {
            if (!text.includes('daFelix_getProjectPath')) {
                return "Downloaded host.jsx looks incomplete.";
            }
            try {
                new vm.Script(text, { filename: 'host.jsx' });
            } catch (err) {
                return `Syntax error in downloaded host.jsx: ${err.message}`;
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

const UPDATE_DIR = path.join(__dirname, '_update');
const UPDATE_STATE_FILE = path.join(UPDATE_DIR, 'state.json');
const UPDATE_BACKUP_DIR = path.join(UPDATE_DIR, 'backup');

function readUpdateState() {
    try {
        return JSON.parse(fs.readFileSync(UPDATE_STATE_FILE, 'utf8')) || {};
    } catch (e) {
        return {};
    }
}

function writeUpdateState(state) {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    fs.writeFileSync(UPDATE_STATE_FILE + '.tmp', JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(UPDATE_STATE_FILE + '.tmp', UPDATE_STATE_FILE);
}

// Keeps a copy of the running version, then swaps in the new files.
// The loader in index.html puts the copy back if the new version does not start.
// Returns false when the plugin folder is not writable.
async function installWithBackup(downloaded, version) {
    const prevState = readUpdateState();
    const backedUp = [];
    try {
        for (const item of downloaded) {
            const parts = item.relFile.split('/');
            const livePath = path.join(__dirname, ...parts);
            const backupPath = path.join(UPDATE_BACKUP_DIR, ...parts);
            await fsp.mkdir(path.dirname(backupPath), { recursive: true });
            await fsp.mkdir(path.dirname(livePath), { recursive: true });
            await fsp.writeFile(livePath + '.new', item.buf);
            if (await pathExistsAsync(livePath)) {
                await fsp.copyFile(livePath, backupPath);
                backedUp.push(item.relFile);
            }
        }
        writeUpdateState({
            status: 'pending',
            from: PLUGIN_VERSION,
            to: version,
            attempts: 0,
            files: backedUp,
            badVersions: prevState.badVersions || []
        });
    } catch (e) {
        writeDebugLog('WARN', `Update could not be prepared: ${e.message}`);
        for (const item of downloaded) {
            await fsp.unlink(path.join(__dirname, ...item.relFile.split('/')) + '.new').catch(() => {});
        }
        return false;
    }

    try {
        for (const item of downloaded) {
            const livePath = path.join(__dirname, ...item.relFile.split('/'));
            await fsp.rename(livePath + '.new', livePath);
        }
    } catch (e) {
        writeDebugLog('ERROR', `Update stopped half way, restoring v${PLUGIN_VERSION}: ${e.message}`);
        for (const relFile of backedUp) {
            const parts = relFile.split('/');
            await fsp.copyFile(path.join(UPDATE_BACKUP_DIR, ...parts), path.join(__dirname, ...parts));
        }
        for (const item of downloaded) {
            await fsp.unlink(path.join(__dirname, ...item.relFile.split('/')) + '.new').catch(() => {});
        }
        writeUpdateState({ status: 'ok', badVersions: prevState.badVersions || [] });
        return false;
    }
    return true;
}

async function performUpdate({ silent = false } = {}) {
    if (!latestRemoteFeed || updateInProgress) return false;
    updateInProgress = true;
    let installed = false;
    const version = String(latestRemoteFeed.latestVersion || "");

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
            const cleanRel = String(relFile).replace(/^\/+/, '');
            const { buf } = await fetchBufferUrl(baseRawUrl + cleanRel);
            if (!buf || buf.length === 0) {
                throw new Error(`Failed downloading ${cleanRel}`);
            }
            downloaded.push({ relFile: cleanRel, buf });
        }

        const problem = findStaleFile(downloaded, version) || validateDownloadedFiles(downloaded);
        if (problem) {
            throw new Error(problem);
        }

        // Block new syncs, and let the running one finish: never reload in the middle of a copy
        isUpdating = true;
        let waitedMs = 0;
        while (isSyncing || isDialogOpen) {
            if (waitedMs >= UPDATE_IDLE_WAIT_MS) {
                throw new Error("Sync is still busy, trying again later.");
            }
            await sleep(250);
            waitedMs += 250;
        }

        if (!silent && updateNowBtn) {
            updateNowBtn.textContent = "Installing...";
        }

        if (!(await installWithBackup(downloaded, version))) {
            if (silent) {
                silentUpdateFailedVer = version;
                writeDebugLog('WARN', `Silent update blocked by folder permissions; falling back to manual update bar.`);
                return false;
            }
            if (process.platform !== 'win32' && process.platform !== 'darwin') {
                throw new Error("Permission denied writing plugin files.");
            }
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
        }

        const modeTag = silent ? "auto" : "manual";
        localStorage.setItem(JUST_UPDATED_KEY, JSON.stringify({ version, mode: modeTag }));
        writeDebugLog('INFO', `Installed update v${version} (${modeTag}). Reloading panel...`);
        await sleep(100);
        installed = true;
        window.location.reload();
        return true;
    } catch (err) {
        // The same problem comes back every few minutes, so log it once
        const text = `v${version}: ${err.message}`;
        if (!silent || text !== lastUpdateProblem) {
            writeDebugLog('WARN', `Update (${silent ? 'silent' : 'manual'}) aborted: ${text}`);
        }
        lastUpdateProblem = text;
        if (!silent) {
            log(`Update failed: ${err.message}`, 'ERROR');
            if (updateNowBtn) {
                updateNowBtn.disabled = false;
                updateNowBtn.textContent = "Retry";
            }
        }
        return false;
    } finally {
        // After an install the panel is about to reload: start nothing new until then
        if (!installed) {
            isUpdating = false;
            updateInProgress = false;
        }
    }
}

if (updateNowBtn) {
    updateNowBtn.addEventListener('click', () => performUpdate({ silent: false }));
}

function reportFeedProblem(text, level) {
    if (text === lastFeedProblem) return;
    lastFeedProblem = text;
    log(text, level);
}

async function checkRemoteFeed(force = false) {
    if (!REMOTE_FEED_URL || REMOTE_FEED_URL.includes("YOUR_USERNAME")) return;
    if (isCheckingFeed || updateInProgress) return;
    if (!force && Date.now() < feedBackoffUntil) return;

    isCheckingFeed = true;
    try {
        const { buf, status } = await fetchBufferUrl(REMOTE_FEED_URL);
        if (!buf) {
            if (status === 429 || status === 403) feedBackoffUntil = Date.now() + FEED_BACKOFF_MS;
            if (status > 0) reportFeedProblem(`Feed HTTP ${status} (check feed.json URL)`, 'WARN');
            return;
        }

        let data;
        try {
            data = JSON.parse(buf.toString('utf8'));
        } catch (e) {
            reportFeedProblem("Feed error: feed.json has invalid JSON syntax.", 'ERROR');
            return;
        }
        if (!data || typeof data !== 'object') return;
        lastFeedProblem = "";
        latestRemoteFeed = data;
        renderActiveNoticeFromFeed();

        const remoteVersion = String(data.latestVersion || "");
        if (!isNewerVersion(remoteVersion, PLUGIN_VERSION)) {
            if (updateBarEl) updateBarEl.classList.remove('visible');
            return;
        }

        // A version that failed to start here is skipped until a newer one is released
        const knownBad = (readUpdateState().badVersions || []).includes(remoteVersion);
        if (knownBad && !force) return;

        if (silentUpdateFailedVer !== remoteVersion) {
            if (await performUpdate({ silent: true })) return;
        }
        if (silentUpdateFailedVer === remoteVersion && updateBarEl && updateLabelEl) {
            updateLabelEl.textContent = `Update available: v${remoteVersion}`;
            updateBarEl.classList.add('visible');
        }
    } finally {
        isCheckingFeed = false;
    }
}

// ==========================================
// Compact Mode
// ==========================================
function applyCompactState(isCompact) {
    document.body.classList.toggle('compact', isCompact);
    try {
        if (window.__adobe_cep__ && window.__adobe_cep__.resizeContent) {
            window.__adobe_cep__.resizeContent(280, isCompact ? 96 : 360);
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
// Folder Modes, Safety Guards & File Size Persistence
// ==========================================
function loadKnownSizes() {
    try {
        return JSON.parse(localStorage.getItem(KNOWN_SIZES_KEY) || "{}");
    } catch (e) {
        return {};
    }
}

// Size + modification time of every imported file, to notice when it is overwritten
function loadFileStamps() {
    try {
        return JSON.parse(localStorage.getItem(FILE_STAMPS_KEY) || "{}");
    } catch (e) {
        return {};
    }
}

let saveStampsTimer = null;
function recordFileStamp(normPath, stamp) {
    if (fileStamps[normPath] === stamp) return;
    fileStamps[normPath] = stamp;
    if (saveStampsTimer) return;
    saveStampsTimer = setTimeout(() => {
        saveStampsTimer = null;
        try {
            const keys = Object.keys(fileStamps);
            if (keys.length > 6000) {
                for (const k of keys.slice(0, keys.length - 5000)) delete fileStamps[k];
            }
            localStorage.setItem(FILE_STAMPS_KEY, JSON.stringify(fileStamps));
        } catch (e) {}
    }, 3000);
}

// True until the file has looked the same for SETTLE_MS
function isStillSettling(norm, stamp) {
    const seen = settleSince.get(norm);
    if (!seen || seen.stamp !== stamp) {
        settleSince.set(norm, { stamp, since: Date.now() });
        return true;
    }
    return Date.now() - seen.since < SETTLE_MS;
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

function normalizeForCompare(p) {
    return path.resolve(p).replace(/[\\\/]+$/, '').normalize('NFC').toLowerCase();
}

function isDangerousWatchRoot(dirPath) {
    if (!dirPath) return true;
    const resolved = path.resolve(dirPath);
    const rootPart = path.parse(resolved).root;
    if (normalizeForCompare(resolved) === normalizeForCompare(rootPart)) return true;

    const home = os.homedir();
    const blocked = new Set([
        normalizeForCompare(home),
        normalizeForCompare(path.join(home, 'Desktop')),
        normalizeForCompare(path.join(home, 'Documents')),
        normalizeForCompare(path.join(home, 'Downloads')),
        normalizeForCompare(path.join(home, 'Pictures')),
        normalizeForCompare(path.join(home, 'Music')),
        normalizeForCompare(path.join(home, 'Movies')),
        normalizeForCompare(path.join(home, 'Videos')),
        normalizeForCompare('/Users'),
        normalizeForCompare('C:\\Users')
    ]);
    return blocked.has(normalizeForCompare(resolved));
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
// Deep ISOBMFF + XMP Own-Export Detection & Temp UUID Guard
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

function safeDecodePercent(str) {
    return str.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
        try { return decodeURIComponent(seq); } catch (e) { return seq; }
    });
}

function normalizeMetaStr(str) {
    return safeDecodePercent(decodeXmlEntities(String(str || "")))
        .replace(/\\\\\?\\/g, '')
        .replace(/\\/g, '/')
        .replace(/file:\/\/(?:localhost)?\/?/gi, '')
        .normalize('NFC')
        .toLowerCase();
}

function readUInt64BE(buf, offset) {
    const hi = buf.readUInt32BE(offset);
    const lo = buf.readUInt32BE(offset + 4);
    return hi * 4294967296 + lo;
}

function decodeMetadataBuffer(buf) {
    if (!buf || buf.length === 0) return "";
    const utf8Text = buf.toString('utf8');
    const hasUtf16Marker =
        buf.indexOf(Buffer.from('creatorAtom', 'utf16le')) !== -1 ||
        buf.indexOf(Buffer.from('<x:xmpmeta', 'utf16le')) !== -1 ||
        buf.indexOf(Buffer.from('.prproj', 'utf16le')) !== -1;
    if (hasUtf16Marker) {
        return utf8Text + "\n" + buf.toString('utf16le');
    }
    return utf8Text;
}

function stripTagBlocks(xml, tagName) {
    const openToken = `<${tagName}`;
    const closeToken = `</${tagName}>`;
    let out = "";
    let pos = 0;

    while (pos < xml.length) {
        const start = xml.indexOf(openToken, pos);
        if (start === -1) {
            out += xml.slice(pos);
            break;
        }
        const nextCh = xml[start + openToken.length];
        if (nextCh && !/[\s>\/]/.test(nextCh)) {
            out += xml.slice(pos, start + openToken.length);
            pos = start + openToken.length;
            continue;
        }
        out += xml.slice(pos, start);
        const openEnd = xml.indexOf('>', start);
        if (openEnd === -1) break;
        if (xml[openEnd - 1] === '/') {
            pos = openEnd + 1;
            continue;
        }
        const close = xml.indexOf(closeToken, openEnd + 1);
        if (close === -1) break;
        pos = close + closeToken.length;
    }
    return out;
}

async function readBoxRangeAsync(fh, startOffset, length, stateObj) {
    if (length <= 0 || stateObj.bytesRead >= META_MAX_TOTAL_BYTES) return;
    const allowed = Math.min(length, META_MAX_SINGLE_BOX, META_MAX_TOTAL_BYTES - stateObj.bytesRead);
    if (allowed <= 0) return;

    const buf = Buffer.alloc(allowed);
    const { bytesRead } = await fh.read(buf, 0, allowed, startOffset);
    if (bytesRead > 0) {
        stateObj.bytesRead += bytesRead;
        const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
        stateObj.chunks.push(decodeMetadataBuffer(slice));
    }
}

async function walkIsoChildrenAsync(fh, start, end, depth, parentType, stateObj) {
    if (depth > 4 || stateObj.bytesRead >= META_MAX_TOTAL_BYTES) return;

    let offset = start;
    const hdr = Buffer.alloc(16);
    const knownMetaChildren = new Set(['hdlr', 'keys', 'ilst', 'uuid', 'XMP_', 'xmp ', 'dinf', 'pitm', 'iinf', 'iloc', 'idat', 'iref']);

    while (offset + 8 <= end) {
        const toRead = Math.min(16, end - offset);
        const { bytesRead } = await fh.read(hdr, 0, toRead, offset);
        if (bytesRead < 8) break;

        const size32 = hdr.readUInt32BE(0);
        const type = hdr.toString('latin1', 4, 8);
        if (!/^[\x20-\x7e\xa9]{4}$/.test(type)) break;

        let headerSize = 8;
        let boxSize = size32;
        if (size32 === 1) {
            if (bytesRead < 16) break;
            headerSize = 16;
            boxSize = readUInt64BE(hdr, 8);
        } else if (size32 === 0) {
            boxSize = end - offset;
        }
        if (boxSize < headerSize || offset + boxSize > end) break;

        const payloadStart = offset + headerSize;
        const payloadEnd = offset + boxSize;
        const payloadLen = payloadEnd - payloadStart;

        if (parentType === 'moov') {
            if (type === 'udta' || type === 'meta' || type === 'trak') {
                let childStart = payloadStart;
                if (type === 'meta' && payloadLen >= 8) {
                    const peek = Buffer.alloc(8);
                    await fh.read(peek, 0, 8, payloadStart);
                    if (peek.readUInt32BE(0) === 0 && knownMetaChildren.has(peek.toString('latin1', 4, 8))) {
                        childStart += 4;
                    }
                }
                stateObj.boxes.push(`moov/${type}`);
                await walkIsoChildrenAsync(fh, childStart, payloadEnd, depth + 1, type, stateObj);
            } else if (type === 'uuid' || type === 'XMP_' || type === 'xmp ') {
                stateObj.boxes.push(`moov/${type}`);
                await readBoxRangeAsync(fh, payloadStart, payloadLen, stateObj);
            }
        } else if (parentType === 'trak') {
            if (type === 'udta' || type === 'meta') {
                let childStart = payloadStart;
                if (type === 'meta' && payloadLen >= 8) {
                    const peek = Buffer.alloc(8);
                    await fh.read(peek, 0, 8, payloadStart);
                    if (peek.readUInt32BE(0) === 0 && knownMetaChildren.has(peek.toString('latin1', 4, 8))) {
                        childStart += 4;
                    }
                }
                await walkIsoChildrenAsync(fh, childStart, payloadEnd, depth + 1, type, stateObj);
            } else if (type === 'uuid' || type === 'XMP_' || type === 'xmp ') {
                stateObj.boxes.push(`trak/${type}`);
                await readBoxRangeAsync(fh, payloadStart, payloadLen, stateObj);
            }
        } else if (parentType === 'udta' || parentType === 'meta') {
            if (type === 'meta' && payloadLen >= 8) {
                let childStart = payloadStart;
                const peek = Buffer.alloc(8);
                await fh.read(peek, 0, 8, payloadStart);
                if (peek.readUInt32BE(0) === 0 && knownMetaChildren.has(peek.toString('latin1', 4, 8))) {
                    childStart += 4;
                }
                await walkIsoChildrenAsync(fh, childStart, payloadEnd, depth + 1, 'meta', stateObj);
            } else {
                // Read every leaf metadata box inside udta/meta (XMP_, uuid, ©too, ©swr, ilst, keys, etc.)
                if (payloadLen > 0 && payloadLen <= META_MAX_SINGLE_BOX) {
                    await readBoxRangeAsync(fh, payloadStart, payloadLen, stateObj);
                }
            }
        }

        offset += boxSize;
    }
}

async function readDeepFileMetadataAsync(fullPath) {
    const stateObj = { chunks: [], bytesRead: 0, boxes: [], isIso: false };
    let fh;
    try {
        fh = await fsp.open(fullPath, 'r');
        const st = await fh.stat();
        const fileSize = st.size;
        if (fileSize <= 0) return stateObj;

        // 1. Check ISOBMFF (MP4 / MOV / M4A / M4V) top-level box structure to skip huge mdat payloads
        const topHdr = Buffer.alloc(16);
        const topRead = await fh.read(topHdr, 0, Math.min(16, fileSize), 0);
        const topTypes = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'uuid', 'meta']);
        if (topRead.bytesRead >= 8 && topTypes.has(topHdr.toString('latin1', 4, 8))) {
            stateObj.isIso = true;
            let offset = 0;
            let boxCount = 0;

            while (offset + 8 <= fileSize && boxCount < 256) {
                boxCount++;
                const toRead = Math.min(16, fileSize - offset);
                const { bytesRead } = await fh.read(topHdr, 0, toRead, offset);
                if (bytesRead < 8) break;

                const size32 = topHdr.readUInt32BE(0);
                const type = topHdr.toString('latin1', 4, 8);
                if (!/^[\x20-\x7e\xa9]{4}$/.test(type)) break;

                let headerSize = 8;
                let boxSize = size32;
                if (size32 === 1) {
                    if (bytesRead < 16) break;
                    headerSize = 16;
                    boxSize = readUInt64BE(topHdr, 8);
                } else if (size32 === 0) {
                    boxSize = fileSize - offset;
                }
                if (boxSize < headerSize || offset + boxSize > fileSize) break;

                const payloadStart = offset + headerSize;
                const payloadEnd = offset + boxSize;
                const payloadLen = payloadEnd - payloadStart;

                if (type === 'uuid' || type === 'meta' || type === 'XMP_' || type === 'xmp ') {
                    stateObj.boxes.push(type);
                    await readBoxRangeAsync(fh, payloadStart, payloadLen, stateObj);
                } else if (type === 'moov') {
                    stateObj.boxes.push('moov');
                    await walkIsoChildrenAsync(fh, payloadStart, payloadEnd, 1, 'moov', stateObj);
                }

                offset += boxSize;
            }
        }

        // Check if ISOBMFF box pass actually surfaced XMP/Adobe hints
        const foundAnyHint = stateObj.chunks.some(c =>
            c.includes('<x:xmpmeta') ||
            c.includes('creatorAtom') ||
            c.includes('CreatorTool') ||
            c.includes('.prproj') ||
            c.includes('Adobe Premiere') ||
            c.includes('Adobe Media Encoder')
        );

        // 2. Fallback wide head+tail scan (for MXF/AVI/MKV/WAV/MP3/TS or unusual MP4 layout)
        if (!foundAnyHint) {
            stateObj.boxes.push('fallback-scan');
            if (fileSize <= FALLBACK_HEAD_BYTES + FALLBACK_TAIL_BYTES) {
                const buf = Buffer.alloc(fileSize);
                await fh.read(buf, 0, fileSize, 0);
                stateObj.bytesRead += fileSize;
                stateObj.chunks.push(decodeMetadataBuffer(buf));
            } else {
                const headBuf = Buffer.alloc(FALLBACK_HEAD_BYTES);
                const tailBuf = Buffer.alloc(FALLBACK_TAIL_BYTES);
                await fh.read(headBuf, 0, FALLBACK_HEAD_BYTES, 0);
                await fh.read(tailBuf, 0, FALLBACK_TAIL_BYTES, fileSize - FALLBACK_TAIL_BYTES);
                stateObj.bytesRead += FALLBACK_HEAD_BYTES + FALLBACK_TAIL_BYTES;
                stateObj.chunks.push(decodeMetadataBuffer(headBuf));
                stateObj.chunks.push(decodeMetadataBuffer(tailBuf));
            }
        }

        return stateObj;
    } catch (e) {
        stateObj.error = e.message;
        return stateObj;
    } finally {
        if (fh) {
            try { await fh.close(); } catch (e) {}
        }
    }
}

function extractCreatorTool(text) {
    const attrMatch = text.match(/xmp:CreatorTool\s*=\s*["']([^"']{1,120})["']/i);
    if (attrMatch) return attrMatch[1];
    const elemMatch = text.match(/<xmp:CreatorTool[^>]*>([^<]{1,120})<\/xmp:CreatorTool>/i);
    if (elemMatch) return elemMatch[1];
    const rawAdobeMatch = text.match(/Adobe (?:Premiere Pro|Premiere|Media Encoder)[^\x00<"'\\\r\n]{0,50}/i);
    if (rawAdobeMatch) return rawAdobeMatch[0];
    return "";
}

function extractPrprojSnippet(text) {
    const m = text.match(/[^\s"'<>]{0,80}\.prproj/i);
    return m ? m[0] : "";
}

// Metadata names this exact project file ("my a.prproj" is not "a.prproj")
function mentionsProjectFile(normText, normProjFile) {
    let idx = normText.indexOf(normProjFile);
    while (idx !== -1) {
        if (idx === 0 || /[\/"'<>=:\s\x00]/.test(normText[idx - 1])) {
            const lineStart = Math.max(
                normText.lastIndexOf('/', idx - 1), normText.lastIndexOf('"', idx - 1),
                normText.lastIndexOf('>', idx - 1), normText.lastIndexOf('=', idx - 1),
                normText.lastIndexOf("'", idx - 1), normText.lastIndexOf('\x00', idx - 1)
            );
            if (normText.slice(lineStart + 1, idx).trim() === "") return true;
        }
        idx = normText.indexOf(normProjFile, idx + 1);
    }
    return false;
}

// Metadata links to a .prproj stored under dir. An After Effects project (.aep) in the
// same folder does not count: its renders are source material, not our own export.
function mentionsProjectUnder(normText, normDir) {
    const needle = normDir.replace(/\/+$/, '') + '/';
    let idx = normText.indexOf(needle);
    while (idx !== -1) {
        const rest = normText.slice(idx, idx + 1024);
        const stop = rest.search(/["<>\r\n\x00]/);
        const linked = stop === -1 ? rest : rest.slice(0, stop);
        if (/\.prproj\b/.test(linked)) return true;
        idx = normText.indexOf(needle, idx + 1);
    }
    return false;
}

async function evalExportMetadataAsync(filePath, projPath, watchRoot) {
    if (!projPath) return { skip: false, reason: 'no-project', detail: '' };
    const ext = path.extname(filePath).toLowerCase();
    if (!XMP_CHECK_EXTENSIONS.has(ext)) return { skip: false, reason: 'non-av', detail: '' };

    const meta = await readDeepFileMetadataAsync(filePath);
    if (meta.error) {
        return { skip: false, reason: 'read-err', detail: meta.error };
    }

    const relevantZones = [];
    let hasXmp = false;
    let creatorTool = "";

    for (const chunk of meta.chunks) {
        if (!chunk) continue;
        if (!creatorTool) creatorTool = extractCreatorTool(chunk);

        if (chunk.includes('<x:xmpmeta')) {
            hasXmp = true;
            let pos = 0;
            while (pos < chunk.length) {
                const start = chunk.indexOf('<x:xmpmeta', pos);
                if (start === -1) break;
                const end = chunk.indexOf('</x:xmpmeta>', start);
                if (end === -1) {
                    relevantZones.push(chunk.slice(start));
                    break;
                }
                relevantZones.push(chunk.slice(start, end + 12));
                pos = end + 12;
            }
        } else if (
            chunk.includes('creatorAtom') ||
            chunk.includes('uncProjectPath') ||
            chunk.includes('posixProjectPath') ||
            chunk.includes('.prproj') ||
            chunk.includes('CreatorTool')
        ) {
            relevantZones.push(chunk);
        }
    }

    const combinedRaw = relevantZones.join("\n");
    const cleanXmp = stripTagBlocks(combinedRaw, 'xmpMM:Pantry');

    const hasCreatorAtom = /creatorAtom|uncProjectPath|posixProjectPath|aeProjectLinkFullPath/i.test(cleanXmp);
    const hasPrprojLink = /\.prproj/i.test(cleanXmp);

    const metaSummary =
        `bytes=${meta.bytesRead},boxes=[${meta.boxes.slice(0, 8).join(',')}],` +
        `hasXmp=${hasXmp},creatorTool="${creatorTool}"`;

    if (hasCreatorAtom || hasPrprojLink) {
        const normClean = normalizeMetaStr(cleanXmp);
        const normProjFile = normalizeMetaStr(path.basename(projPath));
        const normProjDir = normalizeMetaStr(path.dirname(projPath));
        const normRoot = watchRoot ? normalizeMetaStr(watchRoot) : "";
        const isSafeRootMatch = normRoot.length >= 12 && normRoot.split('/').filter(Boolean).length >= 3;

        if (mentionsProjectFile(normClean, normProjFile)) {
            return { skip: true, reason: 'xmp-project-file', detail: metaSummary };
        }
        if (normProjDir.length >= 10 && mentionsProjectUnder(normClean, normProjDir)) {
            return { skip: true, reason: 'xmp-project-dir', detail: metaSummary };
        }
        if (isSafeRootMatch && mentionsProjectUnder(normClean, normRoot)) {
            return { skip: true, reason: 'xmp-watch-root', detail: metaSummary };
        }

        const otherProj = extractPrprojSnippet(decodeXmlEntities(safeDecodePercent(cleanXmp)));
        return {
            skip: false,
            reason: 'other-project',
            detail: `ref="${otherProj}" | ${metaSummary}`
        };
    }

    // Made by Premiere/Media Encoder without a project link. A matching name proves nothing, so it is imported.
    if (/adobe premiere|adobe media encoder/i.test(creatorTool)) {
        return { skip: false, reason: 'adobe-no-link', detail: metaSummary };
    }

    return {
        skip: false,
        reason: hasXmp ? 'no-adobe-meta' : 'no-xmp',
        detail: metaSummary
    };
}

// ==========================================
// Is a video file completely written?
// ==========================================
const LABEL_WAIT_MS = 2 * 60 * 1000;      // counted from the moment the file is complete, not from the start of the export
const EXPORT_TEMP_QUIET_MS = 15 * 1000;
const UNFINISHED_WARN_MS = 5 * 60 * 1000;
let exportWaits = new Map();   // file we are waiting for: path -> { key, since, warned }
let exportTempSeen = new Map(); // temporary export file: path -> { stamp, since }

// 'incomplete': parts of the MP4/MOV are still missing.
// 'unlabelled': complete, but the space Premiere reserves for its project label is still empty.
async function readExportStateAsync(fullPath) {
    let fh;
    try {
        fh = await fsp.open(fullPath, 'r');
        const fileSize = (await fh.stat()).size;
        if (fileSize < 8) return 'ready'; // too small to tell
        const hdr = Buffer.alloc(16);
        const known = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'uuid', 'meta']);
        let offset = 0, moov = false, media = false, fragments = false, cut = false, reserved = false, labelled = false, mainconcept = false;

        for (let count = 0; offset + 8 <= fileSize && count < 256; count++) {
            const { bytesRead } = await fh.read(hdr, 0, Math.min(16, fileSize - offset), offset);
            if (bytesRead < 8) break;
            const type = hdr.toString('latin1', 4, 8);
            if (count === 0 && !known.has(type)) return 'ready'; // not an MP4/MOV
            let size = hdr.readUInt32BE(0);
            if (size === 1 && bytesRead >= 16) size = readUInt64BE(hdr, 8);
            else if (size === 0) size = fileSize - offset;
            if (size < 8) break;
            if (offset + size > fileSize) {
                cut = type === 'mdat' || type === 'moov';
                break;
            }
            if (type === 'moov') {
                moov = true;
                const head = Buffer.alloc(Math.min(size, 256 * 1024));
                await fh.read(head, 0, head.length, offset);
                mainconcept = head.includes('Mainconcept');
            } else if (type === 'mdat') media = true;
            else if (type === 'moof') fragments = true;
            else if (type === 'skip' && size >= 4096) reserved = true;
            else if (type === 'uuid') labelled = true;
            offset += size;
        }

        if (fragments) return 'ready';
        // A .mov may point to media in other files
        if (cut || !moov || (!media && path.extname(fullPath).toLowerCase() !== '.mov')) return 'incomplete';
        return reserved && !labelled && mainconcept ? 'unlabelled' : 'ready';
    } finally {
        if (fh) await fh.close().catch(() => {});
    }
}

// Premiere is still writing "<name><id>.m4v", "<name><id>.aac" or "<name>.mp4._00_" next to the file
async function isExportTempActiveAsync(fullPath, dirCache) {
    const dir = path.dirname(fullPath);
    if (!dirCache.has(dir)) dirCache.set(dir, await fsp.readdir(dir));
    const file = path.basename(fullPath).toLowerCase();
    const base = path.parse(file).name;
    let active = false;
    for (const name of dirCache.get(dir)) {
        const low = name.toLowerCase();
        if (low === file || !low.startsWith(base)) continue;
        const isPart = low.startsWith(file) && low.endsWith('._00_');
        const stem = path.parse(low).name;
        const isStream = stem.length === base.length + 36 && TEMP_UUID_AUDIO_RE.test(stem);
        if (!isPart && !isStream) continue;
        const full = path.join(dir, name);
        const st = await fsp.stat(full).catch(() => null);
        if (!st) continue;
        const stamp = `${st.size}@${Math.round(st.mtimeMs)}`;
        const seen = exportTempSeen.get(full);
        if (!seen || seen.stamp !== stamp) exportTempSeen.set(full, { stamp, since: Date.now() });
        if (Date.now() - exportTempSeen.get(full).since < EXPORT_TEMP_QUIET_MS) active = true;
    }
    return active;
}

// True while the file should be left alone and looked at again on the next pass
async function shouldWaitForFileAsync(f, norm, dirCache) {
    let state;
    try {
        state = await readExportStateAsync(f.fullPath);
        if (state === 'ready' && await isExportTempActiveAsync(f.fullPath, dirCache)) state = 'being exported';
    } catch (e) {
        state = 'unreadable';
    }
    if (state === 'ready') {
        exportWaits.delete(norm);
        return false;
    }

    const name = path.basename(f.fullPath);
    const now = Date.now();
    const key = `${state}|${f.stamp}`;
    let w = exportWaits.get(norm);
    if (!w || w.key !== key) {
        if (!w || !w.key.startsWith(state + '|')) writeDebugLog('XMP', `Waiting for "${name}": ${state}`);
        w = { key, since: now, warned: false };
        exportWaits.set(norm, w);
    }

    if (state === 'unlabelled') {
        const old = now - parseInt(f.stamp.slice(f.stamp.lastIndexOf('@') + 1), 10) > 10 * 60 * 1000;
        if (!old && now - w.since < LABEL_WAIT_MS) return true;
        if (!w.warned) writeDebugLog('XMP', `"${name}" has no project label from Premiere. Treated as a normal file.`);
        w.warned = true;
        return false;
    }
    if (!w.warned && now - w.since >= UNFINISHED_WARN_MS) {
        w.warned = true;
        log(state === 'unreadable' ? `Cannot read ${name} yet, so it was not imported. Trying again.` : `${name} is not a complete video file, so it was not imported.`, 'WARN');
    }
    return true;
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
    if (ext === '.m4v' || ext === '.m2v' || ext === '.m1v') {
        // While exporting, Premiere writes the picture here and joins it with the sound at the end
        const parsed = path.parse(fullPath);
        const st = await fsp.stat(fullPath).catch(() => null);
        if (!st) return true;
        if (Date.now() - st.mtimeMs > 10 * 60 * 1000) return false;
        if (TEMP_UUID_AUDIO_RE.test(parsed.name)) return true;
        for (const sExt of ['.aac', '.m4a', '.mpa', '.tmp', '.mp4', '.mov', '.mpg']) {
            if (await pathExistsAsync(path.join(parsed.dir, parsed.name + sExt))) return true;
        }
        return false;
    }
    if (ext !== '.aac' && ext !== '.m4a') return false;

    const dir = path.dirname(fullPath);
    const base = path.parse(fullPath).name;
    const siblingExts = ['.m4v', '.tmp', '.mp4', '.mov'];
    const now = Date.now();

    // Catch Premiere/AME temp muxing audio files ending in a UUID (e.g. "export71447620-7b11-40bb-84a4-589e2c43f8b7.aac")
    if (TEMP_UUID_AUDIO_RE.test(base)) {
        try {
            const st = await fsp.stat(fullPath);
            if (now - st.mtimeMs < 10 * 60 * 1000) return true;
        } catch (e) {
            return true;
        }
        const strippedBase = base.replace(TEMP_UUID_AUDIO_RE, '').replace(/[-_\s]+$/, '');
        if (strippedBase) {
            for (const sExt of siblingExts) {
                if (await pathExistsAsync(path.join(dir, strippedBase + sExt))) {
                    return true;
                }
            }
        }
    }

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

async function readFullyAsync(fh, buf, length, position) {
    let done = 0;
    while (done < length) {
        const { bytesRead } = await fh.read(buf, done, length - done, position + done);
        if (bytesRead === 0) break;
        done += bytesRead;
    }
    return done;
}

// Same size is not enough: two WAV files of equal length have equal size.
// Small files are compared completely, large ones at 32 points along the file.
async function haveSameContentAsync(pathA, pathB, size) {
    let a, b;
    try {
        a = await fsp.open(pathA, 'r');
        b = await fsp.open(pathB, 'r');
        const chunk = COMPARE_SAMPLE_BYTES;
        const bufA = Buffer.alloc(chunk);
        const bufB = Buffer.alloc(chunk);
        const offsets = [];
        if (size <= COMPARE_FULL_BYTES) {
            for (let o = 0; o < size; o += chunk) offsets.push(o);
        } else {
            for (let i = 0; i < COMPARE_SAMPLES; i++) {
                offsets.push(Math.floor((size - chunk) * i / (COMPARE_SAMPLES - 1)));
            }
        }
        for (const o of offsets) {
            const len = Math.min(chunk, size - o);
            const gotA = await readFullyAsync(a, bufA, len, o);
            const gotB = await readFullyAsync(b, bufB, len, o);
            if (gotA !== len || gotB !== len) return false;
            if (!bufA.subarray(0, len).equals(bufB.subarray(0, len))) return false;
        }
        return true;
    } finally {
        if (a) await a.close().catch(() => {});
        if (b) await b.close().catch(() => {});
    }
}

async function getUniqueDestPathAsync(targetDir, srcPath, srcSize) {
    const parsed = path.parse(path.basename(srcPath));
    let candidate = path.join(targetDir, parsed.base);
    let counter = 1;

    while (await pathExistsAsync(candidate)) {
        const stat = await fsp.stat(candidate);
        if (stat.isFile() && stat.size === srcSize && await haveSameContentAsync(srcPath, candidate, srcSize)) {
            return { destPath: candidate, alreadyCopied: true };
        }
        candidate = path.join(targetDir, `${parsed.name}_${counter}${parsed.ext}`);
        counter++;
    }
    return { destPath: candidate, alreadyCopied: false };
}

// Copies under a hidden temporary name and renames at the end, so a copy that was
// cut off never looks like a finished file.
async function copyFileSafelyAsync(srcPath, destPath, srcStat) {
    const dir = path.dirname(destPath);
    for (const name of await fsp.readdir(dir)) {
        if (!name.startsWith(TEMP_COPY_PREFIX)) continue;
        const stale = path.join(dir, name);
        const st = await fsp.stat(stale).catch(() => null);
        if (st && Date.now() - st.ctimeMs > 24 * 60 * 60 * 1000) await fsp.unlink(stale).catch(() => {});
    }

    const tmpPath = path.join(dir, `${TEMP_COPY_PREFIX}${Date.now()}_${process.pid}`);
    try {
        await fsp.copyFile(srcPath, tmpPath, fs.constants.COPYFILE_EXCL);
        const copied = await fsp.stat(tmpPath);
        const srcNow = await fsp.stat(srcPath);
        if (copied.size !== srcStat.size || srcNow.size !== srcStat.size) {
            const err = new Error("The source file is still being written");
            err.retryLater = true;
            throw err;
        }
        await fsp.utimes(tmpPath, srcStat.atime, srcStat.mtime).catch(() => {});
        await fsp.rename(tmpPath, destPath);
    } catch (e) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw e;
    }
}

// files: what can be imported ({ fullPath, relDir, size, sig, stamp, frames })
// dirs:  every folder that has a mirrored bin, as "A/B"
// complete: false if anything could not be read (a network drive that dropped, for example)
async function scanDiskFilesAsync(rootDir) {
    const results = [];
    const dirs = new Set();
    const groupReps = new Map();
    const stack = [rootDir];
    let hitLimit = false;
    let complete = true;
    let opsSinceYield = 0;

    async function add(fullPath, dir, frames) {
        try {
            const stat = await fsp.stat(fullPath);
            if (stat.size === 0) return;
            const sig = `${stat.size}x${frames}`;
            results.push({
                fullPath, relDir: path.relative(rootDir, dir), size: stat.size,
                sig, stamp: `${sig}@${Math.round(stat.mtimeMs)}`, frames
            });
        } catch (e) {
            complete = false;
        }
        if (results.length >= MAX_SCAN_FILES) hitLimit = true;
    }

    while (stack.length > 0 && !hitLimit) {
        if (isPaused) {
            complete = false;
            break;
        }
        const dir = stack.pop();
        let entries;
        try {
            entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch (e) {
            complete = false;
            continue;
        }
        const relDirKey = path.relative(rootDir, dir).split(/[\\/]+/).filter(Boolean).join('/').normalize('NFC');
        if (relDirKey) dirs.add(relDirKey);

        const groups = new Map();
        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;

            opsSinceYield++;
            if (opsSinceYield >= 40) {
                opsSinceYield = 0;
                await sleep(0);
            }

            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!isIgnoredFolder(entry.name)) stack.push(fullPath);
                continue;
            }
            if (!ALLOWED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;

            const groupKey = getGroupKey(fullPath);
            if (groupKey) {
                const g = groups.get(groupKey);
                if (!g) groups.set(groupKey, { first: fullPath, count: 1 });
                else {
                    g.count++;
                    if (fullPath < g.first) g.first = fullPath;
                }
                continue;
            }
            await add(fullPath, dir, 1);
            if (hitLimit) break;
        }
        for (const [key, g] of groups) {
            if (hitLimit) break;
            await add(g.first, dir, g.count);
            groupReps.set(key, normalizeForCompare(g.first));
        }
    }

    return { files: results, dirs, groupReps, hitLimit, complete };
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

function resetSyncSession() {
    attemptedPaths.clear();
    failedExternalPaths.clear();
    relinkAttempts.clear();
    pendingSizes.clear();
    attemptedStamps.clear();
    settleSince.clear();
    refreshPending.clear();
    exportWaits.clear();
    exportTempSeen.clear();
    returnedSeen.clear();
    copiedBack.clear();
    workedThisSession.clear();
    offlineSince.clear();
    spareClips.clear();
    foreignSince.clear();
    moveOutFailed.clear();
    mirrorBinsSeen.clear();
    masterRenameFailed = false;
    warnedScanLimitForRoot = "";
    hasLoggedFirstSyncForRoot = false;
}

// Forces the next sync to start from scratch
function forgetCurrentRoot() {
    currentRoot = "";
    sessionProjectPath = "";
}

function parseSnapshot(raw) {
    if (typeof raw !== 'string' || !raw.startsWith('OK@@@')) return null;
    const [, itemsRaw = "", namesRaw = "", seqsRaw = "", treeRaw = ""] = raw.split('@@@');
    const list = (s) => s.split('|||').filter(Boolean);
    return {
        items: list(itemsRaw).map((entry) => {
            const parts = entry.split(':::');
            return {
                mediaPath: decodeURIComponent(parts[0]),
                canRelink: parts[1] === '1',
                binPath: decodeURIComponent(parts[2] || ""),
                special: parts[3] === '1',
                offline: parts[4] === '1',
                id: decodeURIComponent(parts[5] || "")
            };
        }),
        tree: list(treeRaw).map((entry) => {
            const [kind, ...rest] = entry.split(':::');
            const [id, parentId, binPath, name, mediaPath, special, offline] = rest.map(decodeURIComponent);
            return { kind, id, parentId, binPath, name, mediaPath, special: special === '1', offline: offline === '1' };
        }),
        names: list(namesRaw).map(decodeURIComponent),
        sequences: list(seqsRaw).map(decodeURIComponent)
    };
}

// Relinks clips and confirms it from Premiere's own answer. Returns true only if it worked.
async function relinkVerified(projPath, { oldPath, newPath, masterBin, relDir, preferredBin = "", moveAll, stay = false }) {
    const res = await callHost(
        projPath, 'daFelix_relinkAndMove',
        oldPath, newPath, masterBin, relDir, preferredBin, stay ? 2 : (moveAll ? 1 : 0), SYNC_BIN_COLOR_INDEX
    );
    if (res === "MOVED") return true;
    if (res !== "PENDING") return false;

    // Premiere accepted the change but did not show the new path yet
    await sleep(500);
    const snap = parseSnapshot(await callHost(projPath, 'daFelix_getSnapshot'));
    if (!snap) return false;
    const normNew = normalizeForCompare(newPath);
    const normOld = normalizeForCompare(oldPath);
    const arrived = snap.items.find((it) => normalizeForCompare(it.mediaPath) === normNew);
    if (!arrived || snap.items.some((it) => normalizeForCompare(it.mediaPath) === normOld)) return false;
    if (stay) return true;
    const payload = `${encodeURIComponent(arrived.mediaPath)}:::${encodeURIComponent(relDir)}`;
    await evalMoveBatch(projPath, payload, masterBin);
    return true;
}

// Brings the offline clips of one file back online. Returns true only if Premiere confirms it.
async function bringOnlineVerified(projPath, mediaPath) {
    const stillOffline = async (step) => {
        const res = await callHost(projPath, 'daFelix_bringOnline', mediaPath, step);
        return /^\d+$/.test(res) ? parseInt(res, 10) : -1;
    };
    for (let step = 1; step <= 3; step++) {
        if (await stillOffline(step) === -1) return false;
        // A reload shows its result quickly, if it helps at all
        for (let i = 0; i < (step === 1 ? 2 : 4); i++) {
            await sleep(400);
            if (await stillOffline(0) === 0) {
                writeDebugLog('INFO', `Back online with step ${step}: ${mediaPath}`);
                return true;
            }
        }
    }
    return false;
}

// The disk folder of the mirrored bin that the editor dropped an outside file into, or null.
// A folder dropped from outside arrives as new bins; they get the same new folders on disk.
async function findDropFolder(projectItems, srcPath, masterBin, watchRoot) {
    const norm = normalizeForCompare(srcPath);
    const srcDirs = path.dirname(srcPath).split(/[\\/]+/);
    const same = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
    for (const it of projectItems) {
        if (it.special || normalizeForCompare(it.mediaPath) !== norm || !it.binPath.startsWith(masterBin + "/")) continue;
        const parts = it.binPath.slice(masterBin.length + 1).split("/");
        if (parts.some((p) => !p || p.startsWith(".") || /[\\:*?"<>|]/.test(p) || isIgnoredFolder(p))) continue;
        // On the EXTERNAL bin itself the usual sorting by source folder applies
        if (parts.length === 1 && same(parts[0], EXTERNAL_FOLDER_NAME)) continue;
        let known = parts.length;
        while (known > 0 && !(await pathExistsAsync(path.join(watchRoot, ...parts.slice(0, known))))) known--;
        const added = parts.slice(known);
        const tail = srcDirs.slice(srcDirs.length - added.length);
        if (known > 0 && added.every((p, i) => tail[i] !== undefined && same(p, tail[i]))) return path.join(watchRoot, ...parts);
    }
    return null;
}

// The clip of a deleted file, when the editor brings the same file (name and size) from elsewhere
async function findDeletedTwin(projectItems, srcPath, size, watchRoot, watchRootReal) {
    const name = path.basename(srcPath).toLowerCase();
    for (const it of projectItems) {
        if (it.special || path.basename(it.mediaPath).toLowerCase() !== name) continue;
        if (knownFileSizes[normalizeForCompare(it.mediaPath)] !== size) continue;
        if (await pathExistsAsync(it.mediaPath)) continue;
        if (await isPathInsideDirAsync(it.mediaPath, watchRoot, watchRootReal)) return it;
    }
    return null;
}

// The payload is already encoded, so it is passed as is
async function evalMoveBatch(projPath, payload, masterBin, keepPaths = []) {
    const res = await evalJSX(
        `daFelix_moveItemsBatch("${encodeURIComponent(projPath)}", "${payload}", "${encodeURIComponent(masterBin)}", ${SYNC_BIN_COLOR_INDEX}, "${keepPaths.map(encodeURIComponent).join("|||")}")`
    );
    if (res === "WRONG_PROJECT") throw new ProjectChangedError("Active project changed");
    return parseInt(res, 10) || 0;
}

// Compares the mirrored bin with the disk and lists what does not belong there.
//   out:  the editor's own bins, sequences, subclips, extra copies, titles...
//   dead: empty mirrored bins whose folder no longer exists
//   ownBinPaths: the editor's bins, which must survive when disk clips leave them
function findForeignInMirror(tree, { masterBin, watchRoot, dirs, diskByNorm, toDiskNorm, isMissing }) {
    const out = [];
    const dead = [];
    const ownBinPaths = [];
    const nfc = (s) => s.normalize('NFC');
    const diskStyleNames = new Set();
    for (const f of diskByNorm.values()) {
        if (path.extname(f.fullPath).toLowerCase() !== '.prtextstyle') continue;
        const p = path.parse(f.fullPath);
        diskStyleNames.add(nfc(p.name.trim()).toLowerCase()).add(nfc(p.base.trim()).toLowerCase());
    }

    // Bins that still hold offline clips of a deleted or moved folder stay
    const heldByOffline = new Set();
    const hasContent = new Set();
    const parentOf = new Map(tree.filter((t) => t.kind === 'B').map((t) => [t.id, t.parentId]));
    for (const t of tree) {
        if (t.kind === 'B') continue;
        for (let id = t.parentId; parentOf.has(id); id = parentOf.get(id)) hasContent.add(id);
        if (t.kind !== 'I' || !t.mediaPath || !isMissing(t.mediaPath)) continue;
        const relDir = path.relative(watchRoot, path.dirname(t.mediaPath));
        if (relDir.startsWith('..') || path.isAbsolute(relDir)) continue;
        if (nfc(buildExpectedBinPath(masterBin, relDir)) !== nfc(t.binPath)) continue;
        for (let id = t.parentId; parentOf.has(id); id = parentOf.get(id)) heldByOffline.add(id);
    }

    const leaving = new Set();
    const claimed = new Set();
    for (const t of tree) {
        if (t.kind !== 'B') continue;
        const binPath = `${t.binPath}/${t.name}`;
        if (leaving.has(t.parentId)) {
            leaving.add(t.id);
            ownBinPaths.push(binPath);
            continue;
        }
        const rel = nfc(binPath.slice(masterBin.length + 1));
        if (dirs.has(rel) && !claimed.has(rel)) {
            claimed.add(rel);
            mirrorBinsSeen.add(rel);
        } else if (heldByOffline.has(t.id)) {
            continue;
        } else if (!hasContent.has(t.id) && mirrorBinsSeen.has(rel) && !claimed.has(rel)) {
            dead.push(t.id);
        } else {
            leaving.add(t.id);
            ownBinPaths.push(binPath);
            out.push(t.id);
        }
    }

    const inPlace = new Map();
    const elsewhere = [];
    for (const t of tree) {
        if (t.kind === 'B' || t.kind === 'U' || leaving.has(t.parentId)) continue;
        if (t.kind === 'S') {
            out.push(t.id);
            continue;
        }
        if (!t.mediaPath) {
            // Titles, color mattes, adjustment layers. Caption styles are recognized by name.
            const name = nfc(t.name.trim()).toLowerCase();
            if (name && !diskStyleNames.has(name)) out.push(t.id);
            continue;
        }
        if (isMissing(t.mediaPath)) continue;
        const norm = toDiskNorm(t.mediaPath);
        const f = diskByNorm.get(norm);
        if (!f) {
            // Inside the project folder, but not something we mirror (an After Effects comp, a preview)
            const rel = path.relative(watchRoot, t.mediaPath);
            const inside = !rel.startsWith('..') && !path.isAbsolute(rel);
            const mirrored = ALLOWED_EXTENSIONS.has(path.extname(rel).toLowerCase()) &&
                !rel.split(/[\\/]+/).some(isIgnoredFolder);
            if (inside && !mirrored) out.push(t.id);
            continue;
        }
        if (t.special) {
            out.push(t.id);
        } else if (t.binPath === buildExpectedBinPath(masterBin, f.relDir)) {
            if (!inPlace.has(norm)) inPlace.set(norm, []);
            inPlace.get(norm).push(t);
        } else {
            elsewhere.push({ t, norm });
        }
    }
    for (const list of inPlace.values()) {
        if (list.length < 2) continue;
        list.sort((a, b) => spareClips.has(a.id) - spareClips.has(b.id)); // extra clips last
        const original = list.find((t) => !t.offline && t.name === path.basename(t.mediaPath)) ||
            list.find((t) => !t.offline) || list[0];
        for (const t of list) if (t !== original) out.push(t.id);
    }
    // With no clip in place yet, the one elsewhere is about to be moved there instead
    for (const { t, norm } of elsewhere) if (inPlace.has(norm)) out.push(t.id);
    return { out, dead, ownBinPaths };
}

// Premiere does not expose caption styles like other clips, so we remember what we imported.
function loadStyleImports() {
    try {
        return JSON.parse(localStorage.getItem(STYLE_IMPORTS_KEY) || "{}");
    } catch (e) {
        return {};
    }
}

function saveStyleImports(map) {
    const keys = Object.keys(map);
    for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete map[k];
    try { localStorage.setItem(STYLE_IMPORTS_KEY, JSON.stringify(map)); } catch (e) {}
}

function rememberStyleImports(projPath, files) {
    const map = loadStyleImports();
    const key = normalizeForCompare(projPath);
    const entry = map[key] || {};
    for (const f of files) entry[normalizeForCompare(f.fullPath)] = f.size;
    delete map[key]; // re-add at the end, so the oldest projects are dropped first
    map[key] = entry;
    saveStyleImports(map);
}

// Groups of up to IMPORT_BATCH_SIZE common files; anything unusual goes alone
function splitForImport(files) {
    const chunks = [];
    let common = [];
    for (const f of files) {
        if (f.frames > 1 || !COMMON_EXTENSIONS.has(path.extname(f.fullPath).toLowerCase())) {
            chunks.push([f]);
            continue;
        }
        common.push(f);
        if (common.length === IMPORT_BATCH_SIZE) {
            chunks.push(common);
            common = [];
        }
    }
    if (common.length > 0) chunks.push(common);
    return chunks;
}

function forgetStyleImports(projPath) {
    const map = loadStyleImports();
    delete map[normalizeForCompare(projPath)];
    saveStyleImports(map);
}

async function runSync() {
    if (isPaused || isSyncing || isUpdating) {
        scheduleNextSync(BASE_SCAN_INTERVAL_MS);
        return;
    }

    isSyncing = true;
    let nextDelay = BASE_SCAN_INTERVAL_MS;
    try {
        nextDelay = await syncOnce();
    } catch (err) {
        if (err instanceof ProjectChangedError) {
            writeDebugLog('INFO', `Stopped: another project became active during the sync of ${sessionProjectPath}`);
            forgetCurrentRoot();
            nextDelay = BATCH_CONTINUE_DELAY_MS;
        } else {
            log(`Error: ${err.message}`, 'ERROR');
        }
    } finally {
        isSyncing = false;
    }
    scheduleNextSync(nextDelay);
}

// One sync pass. Returns how long to wait before the next one.
async function syncOnce() {
    const tStart = Date.now();
    let waitMs = 0;
    let nextDelay = BASE_SCAN_INTERVAL_MS;
    let jsxItemsMs = 0;
    let extMs = 0;
    let diskScanMs = 0;
    let missMs = 0;
    let xmpMs = 0;
    let statsMovedExisting = 0;
    let statsRelinked = 0;
    let statsImported = 0;
    let statsExternal = 0;
    let statsSkippedExport = 0;
    let statsSkippedStyleDup = 0;
    let diskFileCount = 0;

    // Premiere answers only when it is free, so this measures how busy it was
    const projPath = await evalJSX('daFelix_getProjectPath()');
    waitMs = Date.now() - tStart;

    if (projPath === "EvalScript error." && !loggedJsxError) {
        loggedJsxError = true;
        log("JSX error: reloading host.jsx...", 'WARN');
        await ensureHostJsxLoaded();
    }

    if (!projPath || projPath === 'undefined' || projPath === "EvalScript error." || !(await pathExistsAsync(projPath))) {
        currentProjectPath = "";
        forgetCurrentRoot();
        const defMode = getDefaultMode();
        if (rootPathEl) {
            rootPathEl.classList.remove('warning');
            rootPathEl.textContent = "No saved Premiere project open.";
        }
        updateModeButtonsUI(defMode, defMode === 'custom');
        return BASE_SCAN_INTERVAL_MS;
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
        return BASE_SCAN_INTERVAL_MS;
    }

    // Refuse to auto-scan system/home/Desktop/drive root folders
    if (isDangerousWatchRoot(targetRoot)) {
        currentRoot = "";
        if (rootPathEl) {
            rootPathEl.classList.add('warning');
            rootPathEl.textContent = `Safety stop: "${path.basename(targetRoot) || targetRoot}" is too broad. Use Custom or move project into its own folder.`;
        }
        if (warnedUnsafeRoot !== targetRoot) {
            warnedUnsafeRoot = targetRoot;
            log(`Safety stop: refusing to watch "${targetRoot}". Change Watch Mode.`, 'WARN');
        }
        return SLOW_SCAN_INTERVAL_MS;
    }
    warnedUnsafeRoot = "";

    if (rootPathEl) rootPathEl.classList.remove('warning');

    if (targetRoot !== currentRoot || projPath !== sessionProjectPath) {
        currentRoot = targetRoot;
        sessionProjectPath = projPath;
        currentRootRealPath = await fsp.realpath(currentRoot).catch(() => currentRoot);
        resetSyncSession();
        if (rootPathEl) rootPathEl.textContent = currentRoot;
        log(`Watching (${effectiveMode}): ${path.basename(currentRoot)}`);
        writeDebugLog('INFO', `Watch root set: ${currentRoot} (mode=${effectiveMode})`);
    }

    // The mode buttons can reset currentRoot while we work, so this pass keeps its own copy
    const watchRoot = currentRoot;
    const watchRootReal = currentRootRealPath;
    const projectName = path.parse(projPath).name;
    const masterBinName = MIRROR_PREFIX + projectName;
    let hasMorePendingWork = false;
    let checkAgainSoon = false;
    let statsRefreshed = 0;
    let statsMovedOut = 0;

    if (!isPaused && !masterRenameFailed) {
        const res = await callHost(projPath, 'daFelix_prepareMaster', masterBinName, projectName, MIRROR_PREFIX);
        if (res === "RENAMED") log(`Main bin is now "${masterBinName}"`);
        if (res === "FAIL") {
            masterRenameFailed = true;
            writeDebugLog('WARN', 'Premiere did not rename the main bin; a new one will be used');
        }
    }

    // 1. Everything we need to know about the project, in one pass
    const tJsx0 = Date.now();
    const snapshot = parseSnapshot(await callHost(projPath, 'daFelix_getSnapshot', masterBinName));
    jsxItemsMs = Date.now() - tJsx0;

    if (jsxItemsMs > 400) {
        nextDelay = SLOW_SCAN_INTERVAL_MS;
    }

    if (!snapshot) {
        if (!loggedJsxError) {
            loggedJsxError = true;
            log("JSX error: could not read the project. Reloading host.jsx...", 'ERROR');
            await ensureHostJsxLoaded();
        }
        return BASE_SCAN_INTERVAL_MS;
    }

    const projectItems = snapshot.items;
    // While a clip is offline we keep the size its file had, to recognize the same file when it returns
    const offlineNorms = new Set(projectItems.filter((it) => it.offline).map((it) => normalizeForCompare(it.mediaPath)));
    const recordSizeUnlessOffline = (norm, size) => {
        if (!offlineNorms.has(norm) || knownFileSizes[norm] === undefined) recordFileSize(norm, size);
    };
    const existingItemNames = new Set(snapshot.names.map((n) => n.trim().normalize('NFC').toLowerCase()));

    // 2. Auto-collect external media into EXTERNAL/<GroupName> (with timing diagnostics)
    const tExt0 = Date.now();
    if (AUTO_COLLECT_EXTERNAL && projectItems.length > 0 && !isPaused) {
        const externalBaseDir = path.join(watchRoot, EXTERNAL_FOLDER_NAME);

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

            if (!(await isPathInsideDirAsync(item.mediaPath, watchRoot, watchRootReal))) {
                const tItem0 = Date.now();
                try {
                    let srcStat;
                    try {
                        srcStat = await fsp.stat(item.mediaPath);
                    } catch (e) {
                        continue;
                    }
                    if (!srcStat.isFile() || srcStat.size === 0) continue;
                    if (!(await isFileUnlockedAsync(item.mediaPath))) continue;

                    // One clip made of many files: copying only the first would break it
                    const groupKey = getGroupKey(item.mediaPath);
                    if (groupKey) {
                        const dir = path.dirname(item.mediaPath);
                        const parts = (await fsp.readdir(dir)).filter((n) => getGroupKey(path.join(dir, n)) === groupKey);
                        if (parts.length > 1) {
                            failedExternalPaths.add(normOld);
                            log(`Not collected: ${path.basename(item.mediaPath)} is made of ${parts.length} files. Copy its folder into the project.`, 'WARN');
                            continue;
                        }
                    }

                    // A deleted file that was dragged back in returns to the folder it was deleted from
                    const twin = await findDeletedTwin(projectItems, item.mediaPath, srcStat.size, watchRoot, watchRootReal);
                    const groupName = getExternalGroupName(item.mediaPath);
                    // A bin the editor chose comes first, then the folder of the deleted file, then EXTERNAL
                    const dropDir = await findDropFolder(projectItems, item.mediaPath, masterBinName, watchRoot);
                    const targetDiskDir = dropDir || (twin ? path.dirname(twin.mediaPath) : path.join(externalBaseDir, groupName));
                    await fsp.mkdir(targetDiskDir, { recursive: true });

                    const { destPath, alreadyCopied } = await getUniqueDestPathAsync(
                        targetDiskDir,
                        item.mediaPath,
                        srcStat.size
                    );

                    if (!alreadyCopied) {
                        await copyFileSafelyAsync(item.mediaPath, destPath, srcStat);
                    }

                    const relBinPath = path.relative(watchRoot, targetDiskDir);
                    const attemptNo = (relinkAttempts.get(normOld) || 0) + 1;
                    relinkAttempts.set(normOld, attemptNo);
                    const relinked = attemptNo <= MAX_RELINK_ATTEMPTS && await relinkVerified(projPath, {
                        oldPath: item.mediaPath,
                        newPath: destPath,
                        masterBin: masterBinName,
                        relDir: relBinPath,
                        preferredBin: dropDir ? buildExpectedBinPath(masterBinName, relBinPath) : "",
                        moveAll: false,
                        stay: Boolean(twin)
                    });

                    const itemElapsed = Date.now() - tItem0;
                    if (itemElapsed > 2000) {
                        writeDebugLog('WARN', `Slow external collect (${itemElapsed}ms): ${item.mediaPath}`);
                    }

                    if (relinked) {
                        const newBin = buildExpectedBinPath(masterBinName, relBinPath);
                        if (twin) {
                            copiedBack.add(normalizeForCompare(destPath));
                            const dragged = projectItems.filter((it) => normalizeForCompare(it.mediaPath) === normOld);
                            if (dragged.length === 1 && dragged[0].id && !dragged[0].id.startsWith("p:")) spareClips.set(dragged[0].id, destPath);
                            // Dropped into another bin than before: the original clip follows its file there
                            const twinPath = twin.mediaPath;
                            if (normalizeForCompare(twinPath) !== normalizeForCompare(destPath) && await relinkVerified(projPath, {
                                oldPath: twinPath, newPath: destPath, masterBin: masterBinName, relDir: relBinPath, moveAll: false
                            })) {
                                for (const it of projectItems) if (it.mediaPath === twinPath) it.mediaPath = destPath;
                            }
                        }
                        let inBin = false;
                        for (const other of projectItems) {
                            if (other.mediaPath && normalizeForCompare(other.mediaPath) === normOld) {
                                other.mediaPath = destPath;
                                if (!twin && !inBin && !other.special) {
                                    other.binPath = newBin;
                                    inBin = true;
                                }
                            }
                        }
                        recordSizeUnlessOffline(normalizeForCompare(destPath), srcStat.size);
                        statsExternal++;
                        log(dropDir ? `Copied into ${relBinPath}: ${path.basename(destPath)}` :
                            twin ? `Returned to its folder: ${path.basename(destPath)}` : `External/${groupName} -> ${path.basename(destPath)}`);
                        await sleep(80);
                    } else {
                        // The clip still uses the original. Do not import our copy as a second clip.
                        failedExternalPaths.add(normOld);
                        attemptedPaths.add(normalizeForCompare(destPath));
                        log(`Could not relink ${path.basename(item.mediaPath)} - it still points outside the project.`, 'WARN');
                    }
                } catch (e) {
                    if (e instanceof ProjectChangedError) throw e;
                    if (e.retryLater) continue;
                    failedExternalPaths.add(normOld);
                    writeDebugLog('WARN', `External collect failed for ${item.mediaPath}: ${e.message}`);
                }
            }
        }
    }
    extMs = Date.now() - tExt0;

    // 3. Async disk scan
    const tScan0 = Date.now();
    const { files: diskFiles, dirs: diskDirs, groupReps, hitLimit, complete: scanComplete } = await scanDiskFilesAsync(watchRoot);
    diskScanMs = Date.now() - tScan0;
    diskFileCount = diskFiles.length;

    // True safety brake: abort importing/moving when folder exceeds MAX_SCAN_FILES
    if (hitLimit) {
        if (rootPathEl) {
            rootPathEl.classList.add('warning');
            rootPathEl.textContent = `Paused: >${MAX_SCAN_FILES} files in folder — check Watch Mode!`;
        }
        if (warnedScanLimitForRoot !== watchRoot) {
            warnedScanLimitForRoot = watchRoot;
            log(`Safety stop: >${MAX_SCAN_FILES} files in folder. Import halted — check Watch Mode!`, 'WARN');
        }
        return SLOW_SCAN_INTERVAL_MS;
    }

    if (!isPaused) {
        const tMiss0 = Date.now();
        const toDiskNorm = (p) => groupReps.get(getGroupKey(p)) || normalizeForCompare(p);
        const missingNorms = new Set();
        const existingByPath = new Map();
        const missingByName = new Map();

        for (const item of projectItems) {
            if (!item.mediaPath) continue;
            const norm = normalizeForCompare(item.mediaPath);
            if (!item.special) {
                const diskNorm = toDiskNorm(item.mediaPath);
                if (!existingByPath.has(diskNorm)) existingByPath.set(diskNorm, []);
                existingByPath.get(diskNorm).push(item);
            }

            if (!(await pathExistsAsync(item.mediaPath))) {
                missingNorms.add(norm);
                const baseName = path.basename(item.mediaPath).toLowerCase();
                if (!missingByName.has(baseName)) {
                    missingByName.set(baseName, []);
                }
                // Several clips of one missing file are relinked together
                if (missingByName.get(baseName).some((m) => normalizeForCompare(m.oldPath) === norm)) continue;
                missingByName.get(baseName).push({
                    oldPath: item.mediaPath,
                    size: knownFileSizes[norm]
                });
            }
        }
        missMs = Date.now() - tMiss0;

        const foreign = findForeignInMirror(snapshot.tree, {
            masterBin: masterBinName,
            watchRoot,
            dirs: diskDirs,
            diskByNorm: new Map(diskFiles.map((f) => [normalizeForCompare(f.fullPath), f])),
            toDiskNorm,
            isMissing: (p) => missingNorms.has(normalizeForCompare(p))
        });

        // Clips whose file was deleted and is back: relink them, if it is the same file
        const diskFileByNorm = new Map(diskFiles.map((f) => [normalizeForCompare(f.fullPath), f]));
        const offlineOnDisk = new Map();
        for (const item of projectItems) {
            const diskNorm = toDiskNorm(item.mediaPath);
            if (!item.offline || missingNorms.has(normalizeForCompare(item.mediaPath))) workedThisSession.add(diskNorm);
            if (!item.offline) continue;
            if (diskFileByNorm.has(diskNorm) && !missingNorms.has(normalizeForCompare(item.mediaPath))) offlineOnDisk.set(diskNorm, item);
        }
        for (const norm of returnedSeen.keys()) if (!offlineOnDisk.has(norm)) returnedSeen.delete(norm);
        for (const norm of offlineSince.keys()) if (!offlineOnDisk.has(norm)) offlineSince.delete(norm);
        for (const [norm, item] of offlineOnDisk) {
            if (isPaused) break;
            if (!offlineSince.has(norm)) offlineSince.set(norm, Date.now());
            // Offline ever since the project opened: probably still loading, so leave it alone for a while
            const complete = copiedBack.has(norm);
            if (!complete && !workedThisSession.has(norm) && Date.now() - offlineSince.get(norm) < LOADING_GRACE_MS) continue;
            const f = diskFileByNorm.get(norm);
            const seen = returnedSeen.get(norm);
            if (seen !== f.stamp && !complete) {
                // New or still being copied: look again on the next pass. "done" = handled as it is now.
                if (seen !== "done:" + f.stamp) {
                    returnedSeen.set(norm, f.stamp);
                    checkAgainSoon = true;
                }
                continue;
            }
            if (!(await isFileUnlockedAsync(f.fullPath))) continue;
            returnedSeen.set(norm, "done:" + f.stamp);
            copiedBack.delete(norm);
            const oldSize = knownFileSizes[norm];
            if (oldSize !== undefined && oldSize !== f.size) {
                log(`${path.basename(f.fullPath)} is back with a different size, so its offline clip was not relinked. Use Link Media if it is the right file.`, 'WARN');
            } else if (await bringOnlineVerified(projPath, item.mediaPath)) {
                statsRelinked++;
                log(`Back online: ${path.basename(f.fullPath)}`);
                if (spareClips.size > 0) checkAgainSoon = true; // remove the extra clip
            } else {
                log(`Premiere kept ${path.basename(f.fullPath)} offline. Use Link Media.`, 'WARN');
            }
        }

        const refreshQueue = [];
        const existingMovesQueue = [];
        const importedStyles = loadStyleImports()[normalizeForCompare(projPath)] || {};
        const newImportsByDir = new Map();
        const notImportedYet = new Map();
        const exportDirCache = new Map();

        for (const f of diskFiles) {
            if (isPaused) break;
            const norm = normalizeForCompare(f.fullPath);
            const extLower = path.extname(f.fullPath).toLowerCase();
            recordSizeUnlessOffline(norm, f.size);

            // Match .prtextstyle by item name (since Premiere reports empty getMediaPath() for them)
            if (extLower === '.prtextstyle') {
                const parsedStyle = path.parse(f.fullPath);
                const nameWithExt = parsedStyle.base.trim().normalize('NFC').toLowerCase();
                const nameNoExt = parsedStyle.name.trim().normalize('NFC').toLowerCase();
                if (existingItemNames.has(nameWithExt) || existingItemNames.has(nameNoExt) || importedStyles[norm] === f.size) {
                    statsSkippedStyleDup++;
                    continue;
                }
            }

            const expectedBinPath = buildExpectedBinPath(masterBinName, f.relDir);
            const existingItems = existingByPath.get(norm);

            if (existingItems) {
                // It is in the project, so if the editor deletes it, it may be imported again
                attemptedPaths.delete(norm);

                // Overwritten on disk since we last saw it?
                const known = fileStamps[norm];
                if (offlineOnDisk.has(norm)) {
                    // Handled above
                } else if (known === undefined || extLower === '.prtextstyle') {
                    recordFileStamp(norm, f.stamp);
                } else if (known === f.stamp) {
                    refreshPending.delete(norm);
                } else if (refreshPending.get(norm) !== f.stamp) {
                    refreshPending.set(norm, f.stamp);
                } else if (await isFileUnlockedAsync(f.fullPath)) {
                    refreshQueue.push({ f, norm, mediaPath: existingItems[0].mediaPath });
                }

                // One clip in the mirrored bin is enough; copies elsewhere belong to the editor
                if (existingItems.some((it) => it.binPath === expectedBinPath)) {
                    attemptedPaths.delete("move:" + norm);
                } else if (!attemptedPaths.has("move:" + norm)) {
                    existingMovesQueue.push({ mediaPath: existingItems[0].mediaPath, relDir: f.relDir, norm });
                }
                continue;
            }

            if (attemptedPaths.has(norm)) {
                // Tried before (own export, refused by Premiere...). Look again only if it changed.
                if (!attemptedStamps.has(norm) || attemptedStamps.get(norm) === f.stamp) continue;
                attemptedPaths.delete(norm);
            }
            if ((CAPTURED_FOLDER_RE.test(f.fullPath) || ['.m4v', '.m2v', '.m1v'].includes(extLower)) &&
                isStillSettling(norm, f.stamp)) continue;
            if (await isTempExportArtifactAsync(f.fullPath)) continue;

            if (!(await isFileUnlockedAsync(f.fullPath))) {
                pendingSizes.set(norm, f.sig);
                continue;
            }

            const prevSize = pendingSizes.get(norm);
            if (prevSize === undefined || prevSize !== f.sig) {
                pendingSizes.set(norm, f.sig);
                continue;
            }

            // Not finished yet (an export being written, a copy in progress): look again on the next pass
            if (XMP_CHECK_EXTENSIONS.has(extLower) && await shouldWaitForFileAsync(f, norm, exportDirCache)) continue;

            pendingSizes.delete(norm);
            attemptedPaths.add(norm);
            attemptedStamps.set(norm, f.stamp);

            // Deep metadata check for video/audio exports (still frames stay imported)
            if (XMP_CHECK_EXTENSIONS.has(extLower)) {
                const tXmp0 = Date.now();
                const xmpRes = await evalExportMetadataAsync(f.fullPath, projPath, watchRoot);
                xmpMs += Date.now() - tXmp0;

                if (xmpRes.reason === 'read-err') {
                    // Could be our own export: never import it unread
                    attemptedPaths.delete(norm);
                    attemptedStamps.delete(norm);
                    pendingSizes.set(norm, f.sig);
                    continue;
                }

                if (xmpRes.skip) {
                    statsSkippedExport++;
                    log(`Skipped own export: ${path.basename(f.fullPath)}`);
                    writeDebugLog('XMP', `Skipped "${path.basename(f.fullPath)}" reason=${xmpRes.reason} | ${xmpRes.detail}`);
                    continue;
                } else {
                    writeDebugLog('XMP', `Allow import "${path.basename(f.fullPath)}" reason=${xmpRes.reason} | ${xmpRes.detail}`);
                }
            }

            const baseName = path.basename(f.fullPath).toLowerCase();
            const candidates = missingByName.get(baseName) || [];
            let matchedIdx = candidates.findIndex(c => typeof c.size === 'number' && c.size === f.size);
            if (matchedIdx === -1 && candidates.length === 1 && candidates[0].size === undefined) {
                matchedIdx = 0;
            }

            if (matchedIdx !== -1) {
                const matched = candidates.splice(matchedIdx, 1)[0];
                const oldRel = path.relative(normalizeForCompare(watchRoot), normalizeForCompare(matched.oldPath));
                const wasInside = oldRel && !oldRel.startsWith('..') && !path.isAbsolute(oldRel);
                const oldRelDir = wasInside ? path.relative(watchRoot, path.dirname(matched.oldPath)) : "";
                const relinked = await relinkVerified(projPath, {
                    oldPath: matched.oldPath,
                    newPath: f.fullPath,
                    masterBin: masterBinName,
                    relDir: f.relDir,
                    preferredBin: wasInside ? buildExpectedBinPath(masterBinName, oldRelDir) : "",
                    moveAll: false
                });
                if (relinked) {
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
            notImportedYet.set(norm, f.sig);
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
                    .map(entry => `${encodeURIComponent(entry.mediaPath)}:::${encodeURIComponent(entry.relDir)}`)
                    .join("|||");

                statsMovedExisting += await evalMoveBatch(projPath, payload, masterBinName, foreign.ownBinPaths);
                await sleep(120);
            }

            if (statsMovedExisting > 0) {
                log(`Organized ${statsMovedExisting} existing clip(s) into project bins.`);
            }
        }

        for (const [relDir, filesInDir] of newImportsByDir.entries()) {
            if (isPaused) break;
            for (const chunk of splitForImport(filesInDir)) {
                if (isPaused) break;
                const asFrames = chunk[0].frames > 1 && FRAME_FILE_RE.test(path.basename(chunk[0].fullPath)) ? 1 : 0;
                const encodedPaths = chunk.map(f => encodeURIComponent(f.fullPath)).join("|||");

                const res = await evalJSX(
                    `daFelix_importFilesBatch("${encodeURIComponent(projPath)}", "${encodedPaths}", "${encodeURIComponent(masterBinName)}", "${encodeURIComponent(relDir)}", ${SYNC_BIN_COLOR_INDEX}, ${asFrames})`
                );
                if (res === "WRONG_PROJECT") throw new ProjectChangedError("Active project changed");
                for (const f of chunk) {
                    notImportedYet.delete(normalizeForCompare(f.fullPath));
                    recordFileStamp(normalizeForCompare(f.fullPath), f.stamp);
                }
                if (!(parseInt(res, 10) > 0)) {
                    log(`Premiere refused to import ${chunk.length} file(s) into ${relDir || masterBinName}`, 'WARN');
                    continue;
                }
                statsImported += chunk.length;
                const styles = chunk.filter((f) => path.extname(f.fullPath).toLowerCase() === '.prtextstyle');
                if (styles.length > 0) rememberStyleImports(projPath, styles);

                if (chunk.length === 1) {
                    log(`+ ${path.basename(chunk[0].fullPath)}`);
                } else {
                    log(`+ Imported ${chunk.length} files into ${relDir || masterBinName}`);
                }
                await sleep(120);
            }
        }

        // Pause was pressed in the middle: import the rest after Resume
        for (const [norm, size] of notImportedYet) {
            attemptedPaths.delete(norm);
            pendingSizes.set(norm, size);
        }

        // Files overwritten under the same name: reload the clip, keep the edits
        for (const { f, norm, mediaPath } of refreshQueue) {
            if (isPaused) break;
            const isAv = XMP_CHECK_EXTENSIONS.has(path.extname(f.fullPath).toLowerCase());
            if (isAv && await shouldWaitForFileAsync(f, norm, exportDirCache)) continue;
            const own = await evalExportMetadataAsync(f.fullPath, projPath, watchRoot);
            if (own.reason === 'read-err') continue;
            if (!own.skip) {
                const count = parseInt(await callHost(projPath, 'daFelix_refreshMedia', mediaPath), 10) || 0;
                if (count > 0) {
                    statsRefreshed++;
                    log(`Updated: ${path.basename(f.fullPath)}`);
                } else {
                    log(`Premiere could not reload ${path.basename(f.fullPath)}`, 'WARN');
                }
            }
            refreshPending.delete(norm);
            recordFileStamp(norm, f.stamp);
        }

        // Keep the mirrored bin identical to the disk. Only after a full, successful scan.
        if (scanComplete && !hasMorePendingWork && !isPaused) {
            const now = Date.now();
            const current = new Set([...foreign.out, ...foreign.dead]);
            for (const id of foreignSince.keys()) if (!current.has(id)) foreignSince.delete(id);
            for (const id of current) if (!foreignSince.has(id)) foreignSince.set(id, now);
            const isDue = (id) => !moveOutFailed.has(id) && now - foreignSince.get(id) >= MOVE_OUT_DELAY_MS;
            const out = foreign.out.filter(isDue).slice(0, MAX_MOVES_PER_TICK);
            const dead = foreign.dead.filter(isDue).slice(0, MAX_MOVES_PER_TICK);
            if (out.length > 0 || dead.length > 0) {
                const enc = (list) => list.map(encodeURIComponent).join("|||");
                const res = await evalJSX(
                    `daFelix_moveOut("${encodeURIComponent(projPath)}", "${encodeURIComponent(masterBinName)}", "${enc(out)}", "${enc(dead)}")`
                );
                if (res === "WRONG_PROJECT") throw new ProjectChangedError("Active project changed");
                const answered = typeof res === 'string' && res.startsWith('OK@@@');
                const left = answered ? res.slice(5).split('|||').filter(Boolean).map(decodeURIComponent) : [...out, ...dead];
                for (const id of [...left, ...dead]) moveOutFailed.add(id);
                statsMovedOut = out.filter((id) => !left.includes(id)).length;
                if (statsMovedOut > 0) log(`Moved ${statsMovedOut} of your item(s) out of the Mirrored bin.`);
                if (left.length > 0) writeDebugLog('WARN', `Could not move ${left.length} item(s) out of the mirrored bin: ${res}`);
            }
        }
    }

    // After a file was dragged back in and its original clip is online, the dragged clip is not needed
    for (const [id, mediaPath] of spareClips) {
        if (isPaused) break;
        const norm = normalizeForCompare(mediaPath);
        const now = projectItems.filter((it) => normalizeForCompare(it.mediaPath) === norm);
        // Decide only on a snapshot in which both clips are already online
        if (!now.some((it) => it.id === id && !it.offline) || !now.some((it) => it.id !== id && !it.special && !it.offline)) continue;
        spareClips.delete(id);
        const res = await callHost(projPath, 'daFelix_removeSpare', id, mediaPath);
        if (res === "REMOVED") log(`Removed the extra clip of ${path.basename(mediaPath)}`);
        else writeDebugLog('INFO', `Extra clip kept (${res}): ${mediaPath}`);
    }

    const totalMs = Date.now() - tStart;
    const hadActivity = (statsMovedExisting + statsRelinked + statsImported + statsExternal + statsSkippedExport + statsRefreshed + statsMovedOut) > 0;
    if (!hasLoggedFirstSyncForRoot || hadActivity || totalMs > SLOW_SYNC_LOG_MS) {
        hasLoggedFirstSyncForRoot = true;
        writeDebugLog(
            'PERF',
            `Sync ${totalMs}ms (wait=${waitMs}ms, jsx=${jsxItemsMs}ms, extMs=${extMs}ms, scan=${diskScanMs}ms, miss=${missMs}ms, xmp=${xmpMs}ms, ` +
            `diskFiles=${diskFileCount}, projItems=${projectItems.length}, orgMoved=${statsMovedExisting}, relinked=${statsRelinked}, ` +
            `imported=${statsImported}, external=${statsExternal}, skippedExport=${statsSkippedExport}, refreshed=${statsRefreshed}, movedOut=${statsMovedOut}, styleMatch=${statsSkippedStyleDup})`
        );
    }

    if (hasMorePendingWork && !isPaused) {
        nextDelay = BATCH_CONTINUE_DELAY_MS;
    } else if (checkAgainSoon) {
        nextDelay = QUICK_RECHECK_MS;
    }

    return nextDelay;
}

// ==========================================
// Button Events
// ==========================================
if (modeSameBtn) {
    modeSameBtn.addEventListener('click', () => {
        setDefaultMode('same');
        if (currentProjectPath) {
            saveProjectConfig(currentProjectPath, { mode: 'same' });
            forgetCurrentRoot();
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
            forgetCurrentRoot();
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
        const dialogProject = currentProjectPath;
        let res;
        isDialogOpen = true;
        try {
            res = await evalJSX(`daFelix_selectFolder("${encStart}")`);
        } finally {
            isDialogOpen = false;
        }

        if (res && res.startsWith("ERR:")) {
            log(`Folder dialog error: ${decodeURIComponent(res.slice(4))}`, 'ERROR');
            runSync();
            return;
        }

        if (res && res !== "" && res !== "EvalScript error.") {
            const selected = path.normalize(decodeURIComponent(res));
            if (await pathExistsAsync(selected)) {
                saveProjectConfig(dialogProject, { mode: 'custom', customPath: selected });
                forgetCurrentRoot();
                log(`Custom folder: ${path.basename(selected)}`);
                runSync();
                return;
            }
        }

        if (!hasPrevValid) {
            forgetCurrentRoot();
            if (rootPathEl) {
                rootPathEl.classList.add('warning');
                rootPathEl.textContent = "Custom mode: click Custom to select a watch folder";
            }
            log("Custom mode active — waiting for folder selection.");
        }
    });
}

function applyPausedState() {
    if (toggleBtn) toggleBtn.textContent = isPaused ? "Resume" : "Pause";
    if (dotEl) dotEl.classList.toggle('paused', isPaused);
    try { sessionStorage.setItem(PAUSED_SESSION_KEY, isPaused ? "1" : "0"); } catch (e) {}
}

if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
        isPaused = !isPaused;
        applyPausedState();
        log(isPaused ? "Sync paused." : "Sync resumed.");
        if (!isPaused) scheduleNextSync(200);
    });
}

if (syncBtn) {
    syncBtn.addEventListener('click', (e) => {
        if (e.shiftKey) {
            resetSyncSession();
            if (currentProjectPath) forgetStyleImports(currentProjectPath);
            warnedUnsafeRoot = "";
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

    const updateState = readUpdateState();
    if (updateState.status === 'rolledback' && !updateState.reported) {
        log(`v${updateState.to} did not start (${updateState.reason}). Went back to v${PLUGIN_VERSION}.`, 'ERROR');
        try { writeUpdateState({ ...updateState, reported: true }); } catch (e) {}
    }

    // An update reloads the panel; a paused panel must stay paused
    try { isPaused = sessionStorage.getItem(PAUSED_SESSION_KEY) === "1"; } catch (e) {}
    applyPausedState();

    applyCompactState(localStorage.getItem(COMPACT_MODE_KEY) === "1");
    const defMode = getDefaultMode();
    updateModeButtonsUI(defMode, defMode === 'custom');

    // Update checks start first: whatever else fails, a fixed version can still arrive
    setTimeout(() => checkRemoteFeed(false), 2000);
    setInterval(() => checkRemoteFeed(false), FEED_POLL_INTERVAL_MS);
    const boot = window.DaFelixBoot;
    if (boot) boot.mainReady = true;

    const hostRes = await ensureHostJsxLoaded();
    if (boot) {
        if (hostRes === "CRASHED") {
            if (boot.fail('host.jsx does not load')) return;
        } else if (hostRes === "OK") {
            boot.confirm();
        }
    }
    scheduleNextSync(1000);
})();