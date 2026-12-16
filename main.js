const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

// ==========================================
https://raw.githubusercontent.com/doobif/DaFelixSync/refs/heads/main/feed.json
// ==========================================
const PLUGIN_VERSION = "1.4.0";
const REMOTE_FEED_URL = "https://raw.githubusercontent.com/YOUR_USERNAME/DaFelixSync/main/feed.json";

const SCAN_INTERVAL_MS = 4000;
const SYNC_BIN_COLOR_INDEX = 9;
const EXTERNAL_FOLDER_NAME = "EXTERNAL";
const AUTO_COLLECT_EXTERNAL = true;

const PROJECT_CONFIGS_KEY = "dafelix_project_configs_v2";
const DEFAULT_MODE_KEY = "dafelix_default_mode_v2";
const COMPACT_MODE_KEY = "dafelix_compact_v1";
const KNOWN_SIZES_KEY = "dafelix_known_sizes_v1";
const DISMISSED_NOTICE_KEY = "dafelix_dismissed_notice_v2";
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

let isPaused = false;
let isSyncing = false;
let currentProjectPath = "";
let currentRoot = "";
let attemptedPaths = new Set();
let failedExternalPaths = new Set();
let pendingSizes = new Map();
let knownFileSizes = loadKnownSizes();
let latestRemoteFeed = null;

const dotEl = document.getElementById('dot');
const rootPathEl = document.getElementById('rootPath');
const versionTagEl = document.getElementById('versionTag');
const compactBtn = document.getElementById('compactBtn');
const updateBarEl = document.getElementById('updateBar');
const updateLabelEl = document.getElementById('updateLabel');
const updateNowBtn = document.getElementById('updateNowBtn');
const noticeCardEl = document.getElementById('noticeCard');
const noticeTitleEl = document.getElementById('noticeTitle');
const noticeTextEl = document.getElementById('noticeText');
const noticeImgEl = document.getElementById('noticeImg');
const noticeLinkEl = document.getElementById('noticeLink');
const noticeCloseBtn = document.getElementById('noticeCloseBtn');
const modeSameBtn = document.getElementById('modeSameBtn');
const modeParentBtn = document.getElementById('modeParentBtn');
const modeCustomBtn = document.getElementById('modeCustomBtn');
const toggleBtn = document.getElementById('toggleBtn');
const syncBtn = document.getElementById('syncBtn');
const logEl = document.getElementById('log');

versionTagEl.textContent = `v${PLUGIN_VERSION}`;

function log(msg) {
    const time = new Date().toLocaleTimeString('he-IL', { hour12: false });
    logEl.innerHTML = `[${time}] ${msg}<br>` + logEl.innerHTML;
}

function evalJSX(script) {
    return new Promise((resolve) => {
        window.__adobe_cep__.evalScript(script, (result) => resolve(result));
    });
}

// ==========================================
// הורדות ועדכון אוטומטי מהאינטרנט (GitHub)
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
        if (!url || url.includes("YOUR_USERNAME")) return resolve(null);
        const sep = url.includes('?') ? '&' : '?';
        const bustedUrl = `${url}${sep}t=${Date.now()}`;
        const client = bustedUrl.startsWith('https') ? https : http;

        const req = client.get(bustedUrl, { timeout: 8000 }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                return resolve(fetchBufferUrl(res.headers.location, redirectsLeft - 1));
            }
            if (res.statusCode !== 200) return resolve(null);

            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => { req.destroy(); resolve(null); });
    });
}

async function checkRemoteFeed() {
    if (!REMOTE_FEED_URL || REMOTE_FEED_URL.includes("YOUR_USERNAME")) return;

    const buf = await fetchBufferUrl(REMOTE_FEED_URL);
    if (!buf) return;

    let data;
    try {
        data = JSON.parse(buf.toString('utf8'));
    } catch (e) {
        return;
    }
    if (!data || typeof data !== 'object') return;
    latestRemoteFeed = data;

    // 1. בדיקת גרסה חדשה לעדכון בלחיצה
    if (isNewerVersion(data.latestVersion, PLUGIN_VERSION)) {
        updateLabelEl.textContent = `Update available: v${data.latestVersion}`;
        updateBarEl.classList.add('visible');
    } else {
        updateBarEl.classList.remove('visible');
    }

    // 2. הצגת הודעות, תמונות וקישורים מהענן
    const notice = data.notice;
    if (notice && notice.enabled) {
        const noticeId = String(notice.id || notice.title || notice.text || "");
        const dismissedId = localStorage.getItem(DISMISSED_NOTICE_KEY);

        if (noticeId && dismissedId !== noticeId) {
            noticeTitleEl.textContent = notice.title || "";
            noticeTitleEl.style.display = notice.title ? "block" : "none";

            noticeTextEl.textContent = notice.text || "";
            noticeTextEl.style.display = notice.text ? "block" : "none";

            if (notice.imageUrl) {
                noticeImgEl.src = notice.imageUrl;
                noticeImgEl.style.display = "block";
                noticeImgEl.onerror = () => { noticeImgEl.style.display = "none"; };
            } else {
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

            noticeCloseBtn.onclick = () => {
                localStorage.setItem(DISMISSED_NOTICE_KEY, noticeId);
                noticeCardEl.classList.remove('visible');
            };

            noticeCardEl.classList.add('visible');
        }
    } else {
        noticeCardEl.classList.remove('visible');
    }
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

updateNowBtn.addEventListener('click', async () => {
    if (!latestRemoteFeed) return;
    updateNowBtn.disabled = true;
    updateNowBtn.textContent = "Downloading...";

    try {
        const baseRawUrl = REMOTE_FEED_URL.substring(0, REMOTE_FEED_URL.lastIndexOf('/') + 1);
        const fileList = Array.isArray(latestRemoteFeed.files) && latestRemoteFeed.files.length > 0
            ? latestRemoteFeed.files
            : ['index.html', 'main.js', 'jsx/host.jsx', 'CSXS/manifest.xml'];

        const downloaded = [];
        for (const relFile of fileList) {
            const cleanRel = relFile.replace(/^\/+/, '');
            const fileBuf = await fetchBufferUrl(baseRawUrl + cleanRel);
            if (!fileBuf || fileBuf.length === 0) {
                throw new Error(`Failed downloading ${cleanRel}`);
            }
            downloaded.push({ relFile: cleanRel, buf: fileBuf });
        }

        updateNowBtn.textContent = "Installing...";
        let directSuccess = true;

        try {
            for (const item of downloaded) {
                const targetPath = path.join(__dirname, ...item.relFile.split('/'));
                fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                fs.writeFileSync(targetPath, item.buf);
            }
        } catch (e) {
            directSuccess = false;
        }

        // גיבוי אוטומטי אם התיקייה ב-Program Files דורשת הרשאת מנהל בווינדוס
        if (!directSuccess && process.platform === 'win32') {
            const tempFilesDir = path.join(os.tmpdir(), `dafelix_pkg_${Date.now()}`);
            for (const item of downloaded) {
                const tmpTarget = path.join(tempFilesDir, ...item.relFile.split('/'));
                fs.mkdirSync(path.dirname(tmpTarget), { recursive: true });
                fs.writeFileSync(tmpTarget, item.buf);
            }
            const ok = await runElevatedCopyWindows(tempFilesDir, __dirname);
            try { fs.rmSync(tempFilesDir, { recursive: true, force: true }); } catch (e) {}
            if (!ok) throw new Error("Admin permission cancelled.");
        } else if (!directSuccess) {
            throw new Error("Permission denied writing plugin files.");
        }

        localStorage.setItem(JUST_UPDATED_KEY, String(latestRemoteFeed.latestVersion || ""));
        window.location.reload();
    } catch (err) {
        log(`Update failed: ${err.message}`);
        updateNowBtn.disabled = false;
        updateNowBtn.textContent = "Retry";
    }
});

// ==========================================
// ניהול מצב קומפקטי
// ==========================================
function applyCompactState(isCompact) {
    document.body.classList.toggle('compact', isCompact);
    compactBtn.textContent = isCompact ? "▾" : "▴";
    try {
        if (window.__adobe_cep__ && window.__adobe_cep__.resizeContent) {
            window.__adobe_cep__.resizeContent(280, isCompact ? 82 : 300);
        }
    } catch (e) {}
}

compactBtn.addEventListener('click', () => {
    const nextState = !document.body.classList.contains('compact');
    localStorage.setItem(COMPACT_MODE_KEY, nextState ? "1" : "0");
    applyCompactState(nextState);
});

// ==========================================
// ניהול שמירת מצבי תיקייה וגדלי קבצים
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
    return (saved === 'same' || saved === 'parent') ? saved : 'parent';
}

function setDefaultMode(mode) {
    if (mode === 'same' || mode === 'parent') {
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

function updateModeButtonsUI(activeMode) {
    modeSameBtn.classList.toggle('active', activeMode === 'same');
    modeParentBtn.classList.toggle('active', activeMode === 'parent');
    modeCustomBtn.classList.toggle('active', activeMode === 'custom');
}

function resolveWatchFolder(projPath, config) {
    const projDir = path.dirname(projPath);
    if (config.mode === 'custom' && config.customPath && fs.existsSync(config.customPath)) {
        return { folder: config.customPath, effectiveMode: 'custom' };
    }
    if (config.mode === 'same') {
        return { folder: projDir, effectiveMode: 'same' };
    }
    return { folder: path.dirname(projDir), effectiveMode: 'parent' };
}

// ==========================================
// עזרי קבצים ונתיבים
// ==========================================
function normalizeForCompare(p) {
    return path.resolve(p).replace(/[\\\/]+$/, '').toLowerCase();
}

function isPathInsideDir(filePath, parentDir) {
    const normFile = normalizeForCompare(filePath);
    const normParent = normalizeForCompare(parentDir);
    if (normFile === normParent) return false;

    const rel = path.relative(normParent, normFile);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return true;
    }

    try {
        const realFile = normalizeForCompare(fs.realpathSync(filePath));
        const realParent = normalizeForCompare(fs.realpathSync(parentDir));
        const realRel = path.relative(realParent, realFile);
        return realRel !== "" && !realRel.startsWith("..") && !path.isAbsolute(realRel);
    } catch (e) {
        return false;
    }
}

function isFileUnlocked(fullPath) {
    try {
        const fd = fs.openSync(fullPath, 'r+');
        fs.closeSync(fd);
        return true;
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

function getUniqueDestPath(targetDir, fileName, srcSize) {
    const parsed = path.parse(fileName);
    let candidate = path.join(targetDir, fileName);
    let counter = 1;

    while (fs.existsSync(candidate)) {
        try {
            const stat = fs.statSync(candidate);
            if (stat.size === srcSize) {
                return { destPath: candidate, alreadyCopied: true };
            }
        } catch (e) {}
        candidate = path.join(targetDir, `${parsed.name}_${counter}${parsed.ext}`);
        counter++;
    }
    return { destPath: candidate, alreadyCopied: false };
}

function scanDiskFiles(dir, baseDir, results = []) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
        return results;
    }

    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;

        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (IGNORED_FOLDERS_LOWER.has(entry.name.toLowerCase())) continue;
            scanDiskFiles(fullPath, baseDir, results);
        } else {
            const ext = path.extname(entry.name).toLowerCase();
            if (!ALLOWED_EXTENSIONS.has(ext)) continue;

            try {
                const stat = fs.statSync(fullPath);
                if (stat.size === 0) continue;
                const relDir = path.relative(baseDir, dir);
                results.push({ fullPath, relDir, size: stat.size });
            } catch (e) {}
        }
    }
    return results;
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
// סנכרון ראשי
// ==========================================
async function runSync() {
    if (isPaused || isSyncing) return;
    isSyncing = true;

    try {
        const projPath = await evalJSX('daFelix_getProjectPath()');
        if (!projPath || projPath === 'undefined' || !fs.existsSync(projPath)) {
            currentProjectPath = "";
            rootPathEl.textContent = "No saved Premiere project open.";
            updateModeButtonsUI(getDefaultMode());
            isSyncing = false;
            return;
        }

        currentProjectPath = projPath;
        const config = getProjectConfig(projPath);
        const { folder: targetRoot, effectiveMode } = resolveWatchFolder(projPath, config);

        updateModeButtonsUI(effectiveMode);

        if (targetRoot !== currentRoot) {
            currentRoot = targetRoot;
            attemptedPaths.clear();
            failedExternalPaths.clear();
            pendingSizes.clear();
            rootPathEl.textContent = currentRoot;
            log(`Watching (${effectiveMode}): ${path.basename(currentRoot)}`);
        }

        const masterBinName = path.parse(projPath).name;
        const encMasterBin = encodeURIComponent(masterBinName);
        let didModifyProject = false;

        const itemsRaw = await evalJSX('daFelix_getProjectItems()');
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

        // איסוף אוטומטי של מדיה חיצונית לתוך EXTERNAL/<GroupName>
        if (AUTO_COLLECT_EXTERNAL && projectItems.length > 0) {
            const externalBaseDir = path.join(currentRoot, EXTERNAL_FOLDER_NAME);

            for (const item of projectItems) {
                if (!item.canRelink || !item.mediaPath) continue;
                const normOld = normalizeForCompare(item.mediaPath);
                if (failedExternalPaths.has(normOld)) continue;
                if (path.extname(item.mediaPath).toLowerCase() === '.prproj') continue;

                if (!isPathInsideDir(item.mediaPath, currentRoot)) {
                    try {
                        if (!fs.existsSync(item.mediaPath) || !fs.statSync(item.mediaPath).isFile()) {
                            continue;
                        }
                        if (!isFileUnlocked(item.mediaPath)) {
                            continue;
                        }

                        const srcStat = fs.statSync(item.mediaPath);
                        if (srcStat.size === 0) continue;

                        const groupName = getExternalGroupName(item.mediaPath);
                        const targetDiskDir = path.join(externalBaseDir, groupName);
                        if (!fs.existsSync(targetDiskDir)) {
                            fs.mkdirSync(targetDiskDir, { recursive: true });
                        }

                        const { destPath, alreadyCopied } = getUniqueDestPath(
                            targetDiskDir,
                            path.basename(item.mediaPath),
                            srcStat.size
                        );

                        if (!alreadyCopied) {
                            fs.copyFileSync(item.mediaPath, destPath);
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
                            log(`📦 External/${groupName} -> ${path.basename(destPath)}`);
                        } else {
                            failedExternalPaths.add(normOld);
                        }
                    } catch (e) {
                        failedExternalPaths.add(normOld);
                    }
                }
            }
        }

        // סריקת תיקיית הסנכרון בווינדוס וסידור/ייבוא תחת בין הפרויקט
        const diskFiles = scanDiskFiles(currentRoot, currentRoot);
        if (diskFiles.length > 0) {
            const existingByPath = new Map();
            const missingByName = new Map();

            for (const item of projectItems) {
                if (!item.mediaPath) continue;
                const norm = normalizeForCompare(item.mediaPath);
                existingByPath.set(norm, item);

                if (!fs.existsSync(item.mediaPath)) {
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

            for (const f of diskFiles) {
                const norm = normalizeForCompare(f.fullPath);
                recordFileSize(norm, f.size);

                const expectedBinPath = buildExpectedBinPath(masterBinName, f.relDir);
                const existingItem = existingByPath.get(norm);

                if (existingItem) {
                    if (existingItem.binPath !== expectedBinPath && !attemptedPaths.has("move:" + norm)) {
                        attemptedPaths.add("move:" + norm);
                        const encFile = encodeURIComponent(f.fullPath);
                        const encRel = encodeURIComponent(f.relDir);
                        await evalJSX(
                            `daFelix_moveExistingItem("${encFile}", "${encMasterBin}", "${encRel}", ${SYNC_BIN_COLOR_INDEX})`
                        );
                        didModifyProject = true;
                    }
                    continue;
                }

                if (attemptedPaths.has(norm)) continue;

                if (!isFileUnlocked(f.fullPath)) {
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

                const baseName = path.basename(f.fullPath).toLowerCase();
                const encFile = encodeURIComponent(f.fullPath);
                const encRel = encodeURIComponent(f.relDir);

                const candidates = missingByName.get(baseName) || [];
                let matchedIdx = candidates.findIndex(c => typeof c.size === 'number' && c.size === f.size);
                if (matchedIdx === -1 && candidates.length === 1 && candidates[0].size === undefined) {
                    matchedIdx = 0;
                }

                if (matchedIdx !== -1) {
                    const matched = candidates.splice(matchedIdx, 1)[0];
                    const encOld = encodeURIComponent(matched.oldPath);
                    const res = await evalJSX(
                        `daFelix_relinkAndMove("${encOld}", "${encFile}", "${encMasterBin}", "${encRel}", ${SYNC_BIN_COLOR_INDEX})`
                    );
                    if (res === "MOVED") {
                        didModifyProject = true;
                        log(`↪ Moved: ${path.basename(f.fullPath)}`);
                        continue;
                    }
                }

                await evalJSX(
                    `daFelix_importFile("${encFile}", "${encMasterBin}", "${encRel}", ${SYNC_BIN_COLOR_INDEX})`
                );
                didModifyProject = true;
                log(`+ ${path.basename(f.fullPath)}`);
            }
        }

        if (didModifyProject) {
            await evalJSX(`daFelix_cleanEmptyBins("${encMasterBin}")`);
        }
    } catch (err) {
        log(`Error: ${err.message}`);
    }

    isSyncing = false;
}

// ==========================================
// אירועי כפתורים
// ==========================================
modeSameBtn.addEventListener('click', () => {
    setDefaultMode('same');
    if (currentProjectPath) {
        saveProjectConfig(currentProjectPath, { mode: 'same' });
        currentRoot = "";
        runSync();
    } else {
        updateModeButtonsUI('same');
    }
});

modeParentBtn.addEventListener('click', () => {
    setDefaultMode('parent');
    if (currentProjectPath) {
        saveProjectConfig(currentProjectPath, { mode: 'parent' });
        currentRoot = "";
        runSync();
    } else {
        updateModeButtonsUI('parent');
    }
});

modeCustomBtn.addEventListener('click', () => {
    if (!currentProjectPath) {
        log("Open a saved Premiere project first.");
        return;
    }
    const result = window.cep.fs.showOpenDialog(
        false,
        true,
        "Select Watch Folder for DaFelix Sync",
        currentRoot || ""
    );
    if (result && result.err === 0 && result.data && result.data.length > 0) {
        const selected = path.normalize(result.data[0]);
        if (fs.existsSync(selected)) {
            saveProjectConfig(currentProjectPath, { mode: 'custom', customPath: selected });
            currentRoot = "";
            log("Custom folder saved.");
            runSync();
        }
    }
});

toggleBtn.addEventListener('click', () => {
    isPaused = !isPaused;
    toggleBtn.textContent = isPaused ? "Resume" : "Pause";
    dotEl.classList.toggle('paused', isPaused);
    log(isPaused ? "Sync paused." : "Sync resumed.");
});

syncBtn.addEventListener('click', (e) => {
    if (e.shiftKey) {
        attemptedPaths.clear();
        failedExternalPaths.clear();
        pendingSizes.clear();
        log("Force rescanning...");
    }
    runSync();
});

// הפעלה ראשונית
const updatedVer = localStorage.getItem(JUST_UPDATED_KEY);
if (updatedVer) {
    localStorage.removeItem(JUST_UPDATED_KEY);
    log(`Updated successfully to v${updatedVer}!`);
}

applyCompactState(localStorage.getItem(COMPACT_MODE_KEY) === "1");
updateModeButtonsUI(getDefaultMode());
setInterval(runSync, SCAN_INTERVAL_MS);
setTimeout(runSync, 1000);
setTimeout(checkRemoteFeed, 2000);
setInterval(checkRemoteFeed, 30 * 60 * 1000);
