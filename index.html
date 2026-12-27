<!DOCTYPE html>
<!-- DAFELIX_FILE_VERSION: 1.4.6 -->
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>DaFelix Sync</title>
    <style>
        html, body {
            height: 100%;
            margin: 0;
        }
        * {
            box-sizing: border-box;
        }
        body {
            background-color: #1e1e1e;
            color: #e0e0e0;
            font-family: "Segoe UI", Arial, sans-serif;
            padding: 10px 12px;
            font-size: 12px;
            user-select: none;
            display: flex;
            flex-direction: column;
            overflow-y: auto;
            overflow-x: hidden;
        }
        .header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 8px;
            flex-shrink: 0;
        }
        .title {
            font-size: 14px;
            font-weight: bold;
            color: #a970ff;
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .version-tag {
            font-size: 9px;
            color: #888;
            font-weight: normal;
        }
        .status-dot {
            width: 9px;
            height: 9px;
            border-radius: 50%;
            background-color: #2ecc71;
            display: inline-block;
        }
        .status-dot.paused { background-color: #e67e22; }
        .compact-toggle {
            background: #2b2b2b;
            border: 1px solid #444;
            color: #e0e0e0;
            border-radius: 4px;
            width: 28px;
            height: 24px;
            padding: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background 0.15s ease, border-color 0.15s ease;
        }
        .compact-toggle:hover {
            background: #3d3d3d;
            border-color: #a970ff;
            color: #fff;
        }
        .compact-toggle svg {
            width: 14px;
            height: 14px;
            transition: transform 0.18s ease;
        }
        body.compact .compact-toggle svg {
            transform: rotate(180deg);
        }

        /* פס עדכון ידני (גיבוי למקרה של תיקייה נעולה בהרשאות) */
        .update-bar {
            display: none;
            align-items: center;
            justify-content: space-between;
            gap: 6px;
            background: #1f3b2c;
            border: 1px solid #2ecc71;
            color: #d5f5e3;
            border-radius: 5px;
            padding: 5px 8px;
            margin-bottom: 8px;
            font-size: 11px;
            direction: ltr;
            text-align: left;
            flex-shrink: 0;
        }
        .update-bar.visible { display: flex; }
        .update-now-btn {
            background: #27ae60;
            color: #fff;
            border: none;
            border-radius: 3px;
            padding: 3px 8px;
            font-size: 10px;
            font-weight: bold;
            cursor: pointer;
            white-space: nowrap;
        }
        .update-now-btn:hover { background: #2ecc71; }
        .update-now-btn:disabled { background: #555; cursor: default; }

        .compact-row {
            flex-shrink: 0;
        }
        .box {
            background: #2b2b2b;
            border-radius: 6px;
            padding: 8px;
            margin-bottom: 8px;
            word-break: break-all;
        }
        .label { color: #999; font-size: 10px; margin-bottom: 6px; }
        .mode-selector {
            display: flex;
            gap: 6px;
            margin-bottom: 8px;
        }
        .mode-btn {
            flex: 1;
            background: #1f1f1f;
            border: 1px solid #3c3c3c;
            border-radius: 5px;
            padding: 6px 4px;
            cursor: pointer;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 4px;
            color: #aaa;
            font-size: 9px;
            transition: all 0.15s ease;
        }
        .mode-btn:hover { background: #333; color: #fff; }
        .mode-btn.active {
            background: #3a2354;
            border-color: #a970ff;
            color: #fff;
        }
        @keyframes customFolderBlink {
            0%, 100% {
                background: #3a2354;
                border-color: #a970ff;
                box-shadow: 0 0 0 0 rgba(169, 112, 255, 0.45);
            }
            50% {
                background: #4e3418;
                border-color: #f39c12;
                box-shadow: 0 0 7px 1px rgba(243, 156, 18, 0.65);
            }
        }
        .mode-btn.active.needs-folder {
            animation: customFolderBlink 1.3s ease-in-out infinite;
        }
        .mode-btn svg { width: 28px; height: 24px; }
        #rootPath {
            font-size: 11px;
            color: #ddd;
            background: #1c1c1c;
            padding: 5px 6px;
            border-radius: 4px;
            direction: ltr;
            text-align: left;
            unicode-bidi: isolate;
        }
        #rootPath.warning {
            color: #f5c36c;
        }
        .controls { display: flex; gap: 8px; margin-bottom: 8px; }
        button.action-btn {
            flex: 1;
            background: #7B3AB4;
            color: white;
            border: none;
            padding: 7px;
            border-radius: 4px;
            cursor: pointer;
            font-weight: bold;
            font-size: 11px;
        }
        button.action-btn:hover { background: #5D2A8A; }
        button.action-btn.secondary { background: #444; }
        button.action-btn.secondary:hover { background: #555; }
        #log {
            height: 64px;
            flex-shrink: 0;
            overflow-y: auto;
            background: #141414;
            padding: 6px;
            border-radius: 4px;
            font-family: Consolas, monospace;
            font-size: 10px;
            color: #bbb;
            direction: ltr;
            text-align: left;
        }

        /* כרטיס הודעות בתחתית — מתכווץ ונפרס בהתאם לגודל החלון */
        .notice-card {
            display: none;
            flex: 0 0 auto;
            flex-direction: column;
            background: #2a2136;
            border: 1px solid #7B3AB4;
            border-radius: 6px;
            padding: 7px 8px;
            margin-top: 8px;
            margin-bottom: 0;
            direction: ltr;
            text-align: left;
            position: relative;
        }
        .notice-card.rtl {
            direction: rtl;
            text-align: right;
        }
        .notice-card.visible {
            display: flex;
        }
        .notice-card.visible.has-image {
            flex: 1 1 auto;
            min-height: 0;
        }
        .notice-card.collapsed {
            flex: 0 0 auto !important;
            padding: 4px 8px;
        }
        .notice-top {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 6px;
            cursor: pointer;
            flex-shrink: 0;
        }
        .notice-title {
            font-weight: bold;
            font-size: 11px;
            color: #e2c6ff;
            flex: 1;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        .notice-title.fallback-title {
            display: none;
        }
        .notice-card.collapsed .notice-title.fallback-title {
            display: block;
        }
        .notice-toggle {
            background: #38284b;
            border: 1px solid #5e3d85;
            color: #e2c6ff;
            border-radius: 4px;
            width: 24px;
            height: 20px;
            padding: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            flex-shrink: 0;
            transition: background 0.15s ease, border-color 0.15s ease;
        }
        .notice-toggle:hover {
            background: #4d356b;
            border-color: #a970ff;
            color: #fff;
        }
        .notice-toggle svg {
            width: 11px;
            height: 11px;
            transition: transform 0.18s ease;
        }
        .notice-card.collapsed .notice-toggle svg {
            transform: rotate(180deg);
        }
        .notice-body {
            flex: 1 1 auto;
            min-height: 0;
            display: flex;
            flex-direction: column;
            margin-top: 4px;
        }
        .notice-card.collapsed .notice-body {
            display: none;
        }
        .notice-text {
            font-size: 11px;
            color: #ddd;
            line-height: 1.35;
            flex-shrink: 0;
            white-space: pre-wrap;
        }
        /* מיכל תמונה גמיש: מציג את התמונה בשלמותה, מוגדלת לפי החלון וללא שוליים כהים מיותרים */
        .notice-img-wrap {
            display: none;
            position: relative;
            flex: 1 1 auto;
            width: 100%;
            min-height: 160px;
            margin-top: 6px;
            overflow: hidden;
        }
        .notice-img-wrap.visible {
            display: block;
        }
        .notice-img {
            position: absolute;
            top: 0;
            right: 0;
            bottom: 0;
            left: 0;
            margin: auto;
            max-width: 100%;
            max-height: 100%;
            width: auto;
            height: auto;
            border-radius: 4px;
            display: block;
        }
        .notice-link {
            display: none;
            align-self: flex-start;
            flex-shrink: 0;
            margin-top: 6px;
            background: #7B3AB4;
            color: #fff;
            text-decoration: none;
            padding: 3px 8px;
            border-radius: 3px;
            font-size: 10px;
            font-weight: bold;
        }
        .notice-link:hover { background: #934fd1; }

        /* מצב קומפקטי */
        body.compact { padding: 6px 8px; }
        body.compact .header { margin-bottom: 5px; }
        body.compact .title { font-size: 12px; }
        body.compact .update-bar { padding: 3px 6px; margin-bottom: 5px; font-size: 10px; }
        body.compact .notice-card {
            flex: 0 0 auto !important;
            padding: 4px 6px;
            margin-top: 5px;
            margin-bottom: 0;
        }
        body.compact .notice-body,
        body.compact .label,
        body.compact #rootPath,
        body.compact #log { display: none !important; }
        body.compact .notice-title.fallback-title { display: block; }
        body.compact .compact-row { display: flex; align-items: center; gap: 5px; }
        body.compact .box { background: transparent; padding: 0; margin: 0; flex: 1; }
        body.compact .mode-selector { margin-bottom: 0; gap: 4px; }
        body.compact .mode-btn { padding: 3px 4px; flex-direction: row; justify-content: center; }
        body.compact .mode-btn span { display: none; }
        body.compact .mode-btn svg { width: 20px; height: 17px; }
        body.compact .controls { margin-bottom: 0; gap: 4px; }
        body.compact button.action-btn { padding: 4px 8px; font-size: 10px; white-space: nowrap; }
    </style>
</head>
<body>
    <div class="header">
        <div class="title">
            <span id="dot" class="status-dot"></span>DaFelix Sync
            <span id="versionTag" class="version-tag">v1.4.6</span>
        </div>
        <button id="compactBtn" class="compact-toggle" title="Toggle Compact Mode" aria-label="Toggle Compact Mode">
            <svg viewBox="0 0 16 16" fill="currentColor">
                <path d="M8 3.8L14 11.4H2L8 3.8Z"/>
            </svg>
        </button>
    </div>

    <div id="updateBar" class="update-bar">
        <span id="updateLabel">New version available!</span>
        <button id="updateNowBtn" class="update-now-btn">Update Now</button>
    </div>

    <div class="compact-row">
        <div class="box">
            <div class="label">Watch Folder Mode:</div>
            <div class="mode-selector">
                <button id="modeSameBtn" class="mode-btn" title="Watch the folder containing the .prproj file">
                    <svg viewBox="0 0 36 28" fill="none">
                        <path d="M2 6C2 4.9 2.9 4 4 4H12L14.5 7H32C33.1 7 34 7.9 34 9V24C34 25.1 33.1 26 32 26H4C2.9 26 2 25.1 2 24V6Z" stroke="currentColor" stroke-width="1.8"/>
                        <rect x="12" y="11" width="12" height="11" rx="2" fill="#9999FF" fill-opacity="0.25" stroke="#9999FF" stroke-width="1.4"/>
                        <text x="18" y="19.2" text-anchor="middle" fill="#D5B8FF" font-size="7.5" font-weight="bold" font-family="Arial">Pr</text>
                    </svg>
                    <span>Project Dir</span>
                </button>

                <button id="modeParentBtn" class="mode-btn" title="Watch the parent folder (one level above the .prproj folder)">
                    <svg viewBox="0 0 36 28" fill="none">
                        <path d="M2 5C2 3.9 2.9 3 4 3H11.5L13.8 5.8H32C33.1 5.8 34 6.7 34 7.8V24C34 25.1 33.1 26 32 26H4C2.9 26 2 25.1 2 24V5Z" stroke="currentColor" stroke-width="1.6"/>
                        <path d="M7 11.5C7 10.7 7.7 10 8.5 10H14L15.6 12H27.5C28.3 12 29 12.7 29 13.5V22C29 22.8 28.3 23.5 27.5 23.5H8.5C7.7 23.5 7 22.8 7 22V11.5Z" fill="#2b2b2b" stroke="currentColor" stroke-width="1.3"/>
                        <rect x="14.5" y="14" width="9" height="7.5" rx="1.5" fill="#9999FF" fill-opacity="0.3" stroke="#9999FF" stroke-width="1.1"/>
                        <text x="19" y="19.8" text-anchor="middle" fill="#D5B8FF" font-size="5.8" font-weight="bold" font-family="Arial">Pr</text>
                    </svg>
                    <span>Parent Dir</span>
                </button>

                <button id="modeCustomBtn" class="mode-btn" title="Watch a custom folder (click to choose folder)">
                    <svg viewBox="0 0 36 28" fill="none">
                        <path d="M2 6C2 4.9 2.9 4 4 4H12L14.5 7H32C33.1 7 34 7.9 34 9V24C34 25.1 33.1 26 32 26H4C2.9 26 2 25.1 2 24V6Z" stroke="currentColor" stroke-width="1.8" stroke-dasharray="3 2"/>
                    </svg>
                    <span>Custom</span>
                </button>
            </div>
            <div id="rootPath">Waiting for Premiere project...</div>
        </div>

        <div class="controls">
            <button id="toggleBtn" class="action-btn">Pause</button>
            <button id="syncBtn" class="action-btn secondary" title="Click to Sync (Shift+Click to force full rescan & update check)">Sync Now</button>
        </div>
    </div>

    <div id="log">Ready.</div>

    <div id="noticeCard" class="notice-card">
        <div id="noticeTop" class="notice-top" title="Click to expand/collapse notice">
            <div id="noticeTitle" class="notice-title"></div>
            <button id="noticeToggleBtn" class="notice-toggle" title="Expand / Collapse Notice" aria-label="Expand or Collapse Notice">
                <svg viewBox="0 0 16 16" fill="currentColor">
                    <path d="M8 3.8L14 11.4H2L8 3.8Z"/>
                </svg>
            </button>
        </div>
        <div id="noticeBody" class="notice-body">
            <div id="noticeText" class="notice-text"></div>
            <div id="noticeImgWrap" class="notice-img-wrap">
                <img id="noticeImg" class="notice-img" alt="">
            </div>
            <a id="noticeLink" class="notice-link" href="#">Open</a>
        </div>
    </div>

    <!-- Starts main.js. If a freshly installed update does not come up, puts the previous version back. -->
    <script id="dafelix-boot">
    (function () {
        var fs, path, dir, updDir, stateFile;
        var boot = window.DaFelixBoot = { mainReady: false, confirm: function () {}, fail: function () {} };

        function readState() {
            try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch (e) { return {}; }
        }
        function writeState(s) {
            fs.writeFileSync(stateFile + '.tmp', JSON.stringify(s, null, 2), 'utf8');
            fs.renameSync(stateFile + '.tmp', stateFile);
        }
        function isPending() { return readState().status === 'pending'; }

        // Returns true if the previous version was restored (the panel then reloads)
        function rollback(reason) {
            var s = readState();
            if (s.status !== 'pending') return false;
            var files = Array.isArray(s.files) ? s.files : [];
            var backupDir = path.join(updDir, 'backup');
            var complete = files.length > 0 && files.every(function (f) {
                return fs.existsSync(path.join(backupDir, f));
            });
            if (complete) {
                files.forEach(function (f) {
                    fs.copyFileSync(path.join(backupDir, f), path.join(dir, f));
                });
            }
            s.status = complete ? 'rolledback' : 'rollback-failed';
            s.reason = String(reason);
            s.badVersions = (s.badVersions || []).concat(String(s.to));
            writeState(s);
            if (complete) window.location.reload();
            return complete;
        }

        function startMain() {
            var el = document.createElement('script');
            el.src = 'main.js';
            el.onerror = function () { boot.fail('main.js did not load'); };
            document.body.appendChild(el);
        }

        try {
            fs = require('fs');
            path = require('path');
            dir = (typeof __dirname === 'string' && __dirname) ? __dirname : path.dirname(decodeURIComponent(window.location.pathname).replace(/^\/([A-Za-z]:)/, '$1'));
            updDir = path.join(dir, '_update');
            stateFile = path.join(updDir, 'state.json');

            boot.fail = function (reason) {
                try { return rollback(reason); } catch (e) { return false; }
            };
            boot.confirm = function () {
                try {
                    var s = readState();
                    if (s.status !== 'pending') return;
                    s.status = 'ok';
                    writeState(s);
                } catch (e) {}
            };

            if (isPending()) {
                var st = readState();
                st.attempts = (st.attempts || 0) + 1;
                writeState(st);
                if (st.attempts > 2 && rollback('did not finish starting twice')) return;
                setTimeout(function () {
                    if (!boot.mainReady) boot.fail('not ready after 30 seconds');
                }, 30000);
            }
        } catch (e) {}

        startMain();
    })();
    </script>
</body>
</html>