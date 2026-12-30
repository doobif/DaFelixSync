// DAFELIX_FILE_VERSION: 1.5.4
// ExtendScript (ES3) side of DaFelix Sync.
// Every function that reads or changes the project gets the path of the project
// it was meant for, and returns "WRONG_PROJECT" if another one is active now.

function daFelix_getProjectPath() {
    if (app.project && app.project.path) {
        return app.project.path;
    }
    return "";
}

function daFelix_isProject(encProjPath) {
    try {
        return Boolean(app.project && app.project.path === decodeURIComponent(encProjPath));
    } catch (e) {
        return false;
    }
}

function daFelix_selectFolder(encStartPath) {
    try {
        var startPath = encStartPath ? decodeURIComponent(encStartPath) : "";
        var selected = null;
        if (startPath && startPath !== "") {
            var initialFolder = new Folder(startPath);
            if (initialFolder.exists && typeof initialFolder.selectDlg === "function") {
                selected = initialFolder.selectDlg("Select Watch Folder for DaFelix Sync");
            }
        }
        if (!selected && (!startPath || startPath === "" || !(new Folder(startPath)).exists)) {
            selected = Folder.selectDialog("Select Watch Folder for DaFelix Sync");
        }
        if (selected) {
            return encodeURIComponent(selected.fsName);
        }
        return "";
    } catch (e) {
        return "ERR:" + encodeURIComponent(String(e));
    }
}

// ------------------------------------------
// Project tree helpers
// ------------------------------------------
function daFelix_normPath(p) {
    return p.replace(/[\\\/]+/g, "/").toLowerCase();
}

function daFelix_isSequence(item) {
    try {
        return Boolean(item.isSequence && item.isSequence());
    } catch (e) {
        return false;
    }
}

function daFelix_idOf(item, node) {
    try {
        if (item.nodeId) return String(item.nodeId);
    } catch (e) {}
    return "p:" + node.path + "/" + item.name;
}

// Subclips, merged clips and multicam clips report the path of a media file,
// but they are the editor's work and never stand in for the file itself.
function daFelix_isSpecial(item) {
    try { if (item.isMergedClip && item.isMergedClip()) return true; } catch (e1) {}
    try { if (item.isMulticamClip && item.isMulticamClip()) return true; } catch (e2) {}
    try { if (/subclip/i.test(item.name) && !/subclip/i.test(String(item.getMediaPath()).replace(/^.*[\\\/]/, ""))) return true; } catch (e3) {}
    return false;
}

// Only a clear "yes" counts. Items that do not answer are treated as online.
function daFelix_isOffline(item) {
    try { return item.isOffline() === true; } catch (e) { return false; }
}

// Calls onItem(item, node) for every non-bin item and onBin(bin, node) for every bin.
// node = { bin, parent, path } of the bin that holds it
function daFelix_walk(node, onItem, onBin) {
    var children = node.bin.children;
    if (!children) return;
    for (var i = 0; i < children.numItems; i++) {
        var item = children[i];
        if (!item) continue;
        if (item.type === ProjectItemType.BIN) {
            if (onBin) onBin(item, node);
            daFelix_walk({
                bin: item,
                parent: node,
                path: node.path ? (node.path + "/" + item.name) : item.name
            }, onItem, onBin);
        } else {
            onItem(item, node);
        }
    }
}

function daFelix_rootNode() {
    return { bin: app.project.rootItem, parent: null, path: "" };
}

function daFelix_buildItemMap() {
    var map = {};
    daFelix_walk(daFelix_rootNode(), function (item, node) {
        if (daFelix_isSequence(item)) return;
        try {
            var mPath = item.getMediaPath();
            if (mPath && mPath !== "") {
                var key = "p:" + daFelix_normPath(mPath);
                if (!map[key]) map[key] = [];
                map[key].push({ item: item, node: node, special: daFelix_isSpecial(item) });
            }
        } catch (e) {}
    });
    return map;
}

// One pass over the project. Returns:
//   OK@@@path:::canRelink:::binPath:::special:::offline:::id|||...@@@itemName|||...@@@sequenceName|||...@@@tree
// tree = everything inside the mirrored bin: kind:::id:::parentId:::binPath:::name:::path:::special:::offline
// (kind B = bin, S = sequence, I = item, U = item that does not answer)
function daFelix_getSnapshot(encProjPath, encMasterBinName) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var masterBinName = encMasterBinName ? decodeURIComponent(encMasterBinName) : "";
    var tree = [];
    function addToTree(kind, item, node, mPath, special, offline) {
        if (masterBinName === "") return;
        if (node.path !== masterBinName && node.path.indexOf(masterBinName + "/") !== 0) return;
        var name = "";
        try { name = item.name || ""; } catch (e) {}
        tree.push([
            kind, encodeURIComponent(daFelix_idOf(item, node)), encodeURIComponent(daFelix_idOf(node.bin, node.parent || node)),
            encodeURIComponent(node.path), encodeURIComponent(name), encodeURIComponent(mPath), special ? "1" : "0", offline ? "1" : "0"
        ].join(":::"));
    }
    var items = [];
    var names = [];
    var seqs = [];

    daFelix_walk(daFelix_rootNode(), function (item, node) {
        // Names are collected before any type check: caption style items do not
        // answer the usual clip questions reliably.
        try {
            if (item.name && item.name !== "") names.push(encodeURIComponent(item.name));
        } catch (e1) {}
        if (daFelix_isSequence(item)) {
            addToTree("S", item, node, "", false);
            return;
        }
        try {
            var mPath = item.getMediaPath();
            var special = daFelix_isSpecial(item);
            var offline = Boolean(mPath) && daFelix_isOffline(item);
            addToTree("I", item, node, mPath || "", special, offline);
            if (mPath && mPath !== "") {
                var canRelink = "0";
                try {
                    if (item.canChangeMediaPath()) canRelink = "1";
                } catch (e2) {}
                items.push(encodeURIComponent(mPath) + ":::" + canRelink + ":::" + encodeURIComponent(node.path) + ":::" + (special ? "1" : "0") + ":::" + (offline ? "1" : "0") + ":::" + encodeURIComponent(daFelix_idOf(item, node)));
            }
        } catch (e3) {
            addToTree("U", item, node, "", false);
        }
    }, function (bin, node) {
        addToTree("B", bin, node, "", false);
    });

    if (app.project.sequences) {
        for (var i = 0; i < app.project.sequences.numSequences; i++) {
            try {
                var seq = app.project.sequences[i];
                if (seq && seq.name && seq.name !== "") seqs.push(encodeURIComponent(seq.name));
            } catch (e4) {}
        }
    }
    return "OK@@@" + items.join("|||") + "@@@" + names.join("|||") + "@@@" + seqs.join("|||") + "@@@" + tree.join("|||");
}

function daFelix_findOrCreateBin(parentBin, binName, colorIndex) {
    for (var i = 0; i < parentBin.children.numItems; i++) {
        var child = parentBin.children[i];
        if (child && child.type === ProjectItemType.BIN && child.name === binName) {
            try { child.setColorLabel(colorIndex); } catch (e) {}
            return child;
        }
    }
    var newBin = parentBin.createBin(binName);
    try { newBin.setColorLabel(colorIndex); } catch (e2) {}
    return newBin;
}

function daFelix_getTargetBin(masterBinName, relDir, colorIndex) {
    var targetBin = app.project.rootItem;
    if (masterBinName && masterBinName !== "") {
        targetBin = daFelix_findOrCreateBin(targetBin, masterBinName, colorIndex);
    }
    if (relDir && relDir !== "." && relDir !== "") {
        var parts = relDir.split(/[\\\/]+/);
        for (var i = 0; i < parts.length; i++) {
            if (parts[i] !== "") {
                targetBin = daFelix_findOrCreateBin(targetBin, parts[i], colorIndex);
            }
        }
    }
    return targetBin;
}

function daFelix_binPathOf(masterBinName, relDir) {
    var out = masterBinName;
    var parts = (relDir && relDir !== ".") ? relDir.split(/[\\\/]+/) : [];
    for (var i = 0; i < parts.length; i++) {
        if (parts[i] !== "") out += "/" + parts[i];
    }
    return out;
}

// Which one of several clips of the same file belongs in the mirrored bin?
// Returns null when one is already there, or when there are only subclips and the like.
function daFelix_pickPrimary(allEntries, targetPath, masterBinName, preferredPath) {
    var i;
    var entries = [];
    for (i = 0; i < allEntries.length; i++) {
        if (!allEntries[i].special) entries.push(allEntries[i]);
    }
    if (entries.length === 0) return null;
    for (i = 0; i < entries.length; i++) {
        if (entries[i].node.path === targetPath) return null;
    }
    if (preferredPath) {
        for (i = 0; i < entries.length; i++) {
            if (entries[i].node.path === preferredPath) return entries[i];
        }
    }
    for (i = 0; i < entries.length; i++) {
        var p = entries[i].node.path;
        if (p === masterBinName || p.indexOf(masterBinName + "/") === 0) return entries[i];
    }
    return entries[0];
}

// Deletes only bins that we just took a clip out of (and their now-empty parents).
// Bins the editor created and has not filled yet are never touched, and neither are
// the bins in keep (the editor's own bins inside the mirrored bin, about to move out).
function daFelix_removeEmptied(nodes, masterBinName, keep) {
    for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        while (node && node.parent && node.path !== masterBinName) {
            try {
                if (node.bin.name.toLowerCase() === "sequences") break;
                if (keep && keep["b:" + node.path]) break;
                if (node.bin.children.numItems !== 0) break;
                node.bin.deleteBin();
            } catch (e) {
                break;
            }
            node = node.parent;
        }
    }
}

// ------------------------------------------
// Operations that change the project
// ------------------------------------------
// payload: mediaPath:::relDir|||mediaPath:::relDir (each part URI-encoded)
function daFelix_moveItemsBatch(encProjPath, encodedPayload, encMasterBinName, colorIndex, encKeepPaths) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    if (!encodedPayload || encodedPayload === "") return "0";
    var masterBinName = decodeURIComponent(encMasterBinName);
    var map = daFelix_buildItemMap();
    var pairs = encodedPayload.split("|||");
    var emptied = [];
    var movedCount = 0;
    var keep = {};
    var keepList = encKeepPaths ? encKeepPaths.split("|||") : [];
    for (var k = 0; k < keepList.length; k++) keep["b:" + decodeURIComponent(keepList[k])] = true;

    for (var i = 0; i < pairs.length; i++) {
        var parts = pairs[i].split(":::");
        if (parts.length < 2) continue;
        var relDir = decodeURIComponent(parts[1]);
        var entries = map["p:" + daFelix_normPath(decodeURIComponent(parts[0]))];
        if (!entries || entries.length === 0) continue;

        var entry = daFelix_pickPrimary(entries, daFelix_binPathOf(masterBinName, relDir), masterBinName, "");
        if (!entry) continue;
        try {
            entry.item.moveBin(daFelix_getTargetBin(masterBinName, relDir, colorIndex));
            emptied.push(entry.node);
            movedCount++;
        } catch (e) {}
    }
    daFelix_removeEmptied(emptied, masterBinName, keep);
    return String(movedCount);
}

// Gives the main bin its current name: from versions before 1.5 (project name only),
// and after "Save As" (prefix + the old project name). Returns RENAMED or OK.
function daFelix_prepareMaster(encProjPath, encMasterBinName, encLegacyName, encPrefix) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var masterBinName = decodeURIComponent(encMasterBinName);
    var legacyName = decodeURIComponent(encLegacyName);
    var prefix = decodeURIComponent(encPrefix);
    var children = app.project.rootItem.children;
    var legacy = null;
    var prefixed = [];
    for (var i = 0; i < children.numItems; i++) {
        var child = children[i];
        if (!child || child.type !== ProjectItemType.BIN) continue;
        if (child.name === masterBinName) return "OK";
        if (child.name === legacyName) legacy = child;
        if (child.name.indexOf(prefix) === 0) prefixed.push(child);
    }
    var bin = prefixed.length === 1 ? prefixed[0] : (prefixed.length === 0 ? legacy : null);
    if (!bin) return "OK";
    try { bin.renameBin(masterBinName); } catch (e) {}
    return bin.name === masterBinName ? "RENAMED" : "FAIL";
}

// Moves the editor's own things out of the mirrored bin. Nothing with content is deleted.
// encIds: ids to move out. encDeadIds: mirrored bins whose folder is gone, deleted only if empty.
// Returns the ids that are still inside the mirrored bin afterwards.
function daFelix_moveOut(encProjPath, encMasterBinName, encIds, encDeadIds) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var masterBinName = decodeURIComponent(encMasterBinName);
    var wanted = {};
    var dead = {};
    var i;
    var list = encIds ? encIds.split("|||") : [];
    for (i = 0; i < list.length; i++) wanted["i:" + decodeURIComponent(list[i])] = true;
    list = encDeadIds ? encDeadIds.split("|||") : [];
    for (i = 0; i < list.length; i++) dead["i:" + decodeURIComponent(list[i])] = true;

    var root = app.project.rootItem;
    var bins = [];
    var items = [];
    var deadBins = [];
    var sequencesBin = null;
    function inMaster(node) {
        return node.path === masterBinName || node.path.indexOf(masterBinName + "/") === 0;
    }
    function look() {
        bins = []; items = []; deadBins = []; sequencesBin = null;
        daFelix_walk(daFelix_rootNode(), function (item, node) {
            if (inMaster(node) && wanted["i:" + daFelix_idOf(item, node)]) items.push({ item: item, node: node });
        }, function (bin, node) {
            if (inMaster(node)) {
                if (wanted["i:" + daFelix_idOf(bin, node)]) bins.push({ item: bin, node: node });
                if (dead["i:" + daFelix_idOf(bin, node)]) deadBins.push(bin);
            } else if (bin.name.toLowerCase() === "sequences" && (!sequencesBin || node.path === "")) {
                sequencesBin = bin;
            }
        });
    }
    look();
    for (i = 0; i < bins.length; i++) {
        try { bins[i].item.moveBin(root); } catch (e1) {}
    }
    look();
    for (i = 0; i < items.length; i++) {
        try {
            items[i].item.moveBin(daFelix_isSequence(items[i].item) && sequencesBin ? sequencesBin : root);
        } catch (e2) {}
    }
    for (i = deadBins.length - 1; i >= 0; i--) {
        try { if (deadBins[i].children.numItems === 0) deadBins[i].deleteBin(); } catch (e3) {}
    }
    look();
    var left = [];
    for (i = 0; i < bins.length; i++) left.push(encodeURIComponent(daFelix_idOf(bins[i].item, bins[i].node)));
    for (i = 0; i < items.length; i++) left.push(encodeURIComponent(daFelix_idOf(items[i].item, items[i].node)));
    return "OK@@@" + left.join("|||");
}

// The file changed on disk under the same name: reload it, keep the clip and its edits.
function daFelix_refreshMedia(encProjPath, encMediaPath) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var entries = daFelix_buildItemMap()["p:" + daFelix_normPath(decodeURIComponent(encMediaPath))];
    var count = 0;
    for (var i = 0; entries && i < entries.length; i++) {
        try {
            entries[i].item.refreshMedia();
            count++;
        } catch (e) {}
    }
    return String(count);
}

// The file of an offline clip is back in its place: bring the clip back online.
// step 0 only looks, 1 reloads, 2 relinks to the same path, 3 makes it offline first and relinks.
// The gentle way comes first, because relinking can reset "Interpret Footage".
// Returns how many clips of this file were still offline when the step started.
function daFelix_bringOnline(encProjPath, encMediaPath, step) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var entries = daFelix_buildItemMap()["p:" + daFelix_normPath(decodeURIComponent(encMediaPath))];
    var count = 0;
    for (var i = 0; entries && i < entries.length; i++) {
        var item = entries[i].item;
        if (!daFelix_isOffline(item)) continue;
        count++;
        try {
            var mPath = item.getMediaPath();
            if (String(step) === "1") item.refreshMedia();
            if (String(step) === "3") item.setOffline();
            if (String(step) === "2" || String(step) === "3") item.changeMediaPath(mPath, true);
        } catch (e) {}
    }
    return String(count);
}

// True if a sequence uses this clip, and also whenever that cannot be ruled out.
function daFelix_isUsed(item) {
    try {
        var id = String(item.nodeId);
        var seqs = app.project.sequences;
        for (var s = 0; s < seqs.numSequences; s++) {
            var groups = [seqs[s].videoTracks, seqs[s].audioTracks];
            for (var g = 0; g < 2; g++) {
                for (var t = 0; t < groups[g].numTracks; t++) {
                    var clips = groups[g][t].clips;
                    for (var c = 0; c < clips.numItems; c++) {
                        var source = clips[c].projectItem;
                        if (source ? String(source.nodeId) === id : clips[c].name === item.name) return true;
                    }
                }
            }
        }
        return false;
    } catch (e) {
        return true;
    }
}

// Deletes the extra clip of a file that was dragged back in. Only if no sequence uses it and
// another clip of the same file is online. The file on disk is not touched.
// Premiere has no "delete clip" command, so the clip goes into a temporary bin that is deleted.
// Returns REMOVED / USED / KEPT
function daFelix_removeSpare(encProjPath, encId, encMediaPath) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var id = decodeURIComponent(encId);
    var entries = daFelix_buildItemMap()["p:" + daFelix_normPath(decodeURIComponent(encMediaPath))];
    var spare = null;
    var original = false;
    for (var i = 0; entries && i < entries.length; i++) {
        if (daFelix_idOf(entries[i].item, entries[i].node) === id) spare = entries[i];
        else if (!entries[i].special && !daFelix_isOffline(entries[i].item)) original = true;
    }
    if (!spare || spare.special || !original) return "KEPT";
    if (daFelix_isUsed(spare.item)) return "USED";

    var temp = null;
    try {
        temp = app.project.rootItem.createBin("DaFelix - removing extra clip");
        spare.item.moveBin(temp);
        if (temp.children.numItems === 1 && String(temp.children[0].nodeId) === id) temp.deleteBin();
    } catch (e) {}

    // Look at the project again: only what is really there counts
    var left = null;
    var tempBin = null;
    daFelix_walk(daFelix_rootNode(), function (item, node) {
        if (daFelix_idOf(item, node) === id) left = item;
    }, function (bin) {
        if (bin.name === "DaFelix - removing extra clip") tempBin = bin;
    });
    try { if (left && tempBin) left.moveBin(spare.node.bin); } catch (e2) {}
    try { if (tempBin && tempBin.children.numItems === 0) tempBin.deleteBin(); } catch (e3) {}
    return left ? "KEPT" : "REMOVED";
}

// Relinks every clip of oldPath to newPath and checks that Premiere really did it.
// moveAll "1": all relinked clips go to the target bin (material collected from outside).
// moveAll "0": only one does, the editor's extra copies stay where they are.
// moveAll "2": nothing is moved.
// Returns MOVED / PENDING (Premiere does not report the new path yet) / FAIL / NOT_FOUND
function daFelix_relinkAndMove(encProjPath, encOldPath, encNewPath, encMasterBinName, encRelDir, encPreferredBin, moveAll, colorIndex) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var newPath = decodeURIComponent(encNewPath);
    var newKey = daFelix_normPath(newPath);
    var masterBinName = decodeURIComponent(encMasterBinName);
    var relDir = decodeURIComponent(encRelDir);

    var entries = daFelix_buildItemMap()["p:" + daFelix_normPath(decodeURIComponent(encOldPath))];
    if (!entries || entries.length === 0) return "NOT_FOUND";

    var attempted = 0;
    var relinked = [];
    for (var i = 0; i < entries.length; i++) {
        try {
            if (!entries[i].item.canChangeMediaPath()) continue;
            attempted++;
            entries[i].item.changeMediaPath(newPath, true);
            if (daFelix_normPath(entries[i].item.getMediaPath()) === newKey) {
                relinked.push(entries[i]);
            }
        } catch (e) {}
    }
    if (relinked.length === 0) return attempted > 0 ? "PENDING" : "FAIL";

    var toMove = relinked;
    if (String(moveAll) !== "1") {
        var one = daFelix_pickPrimary(relinked, daFelix_binPathOf(masterBinName, relDir), masterBinName, decodeURIComponent(encPreferredBin));
        toMove = (one && String(moveAll) !== "2") ? [one] : [];
    }

    var emptied = [];
    if (toMove.length > 0) {
        var targetPath = daFelix_binPathOf(masterBinName, relDir);
        var targetBin = daFelix_getTargetBin(masterBinName, relDir, colorIndex);
        for (var j = 0; j < toMove.length; j++) {
            if (toMove[j].node.path === targetPath) continue;
            try {
                toMove[j].item.moveBin(targetBin);
                emptied.push(toMove[j].node);
            } catch (e2) {}
        }
    }
    daFelix_removeEmptied(emptied, masterBinName);
    return "MOVED";
}

function daFelix_importFilesBatch(encProjPath, encodedPathsJoined, encMasterBinName, encRelDir, colorIndex, asNumberedStills) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    if (!encodedPathsJoined || encodedPathsJoined === "") return "0";
    var rawList = encodedPathsJoined.split("|||");
    var filePaths = [];
    for (var i = 0; i < rawList.length; i++) {
        if (rawList[i]) filePaths.push(decodeURIComponent(rawList[i]));
    }
    if (filePaths.length === 0) return "0";

    var targetBin = daFelix_getTargetBin(decodeURIComponent(encMasterBinName), decodeURIComponent(encRelDir), colorIndex);
    var ok = app.project.importFiles(filePaths, true, targetBin, asNumberedStills === 1);
    return ok === false ? "FAIL" : String(filePaths.length);
}

// ------------------------------------------
// Publish everything globally. When the panel reloads this file after an update, it may run
// inside a local scope; without this, Premiere keeps the previous version until a restart.
// ------------------------------------------
$.global.daFelix_getProjectPath = daFelix_getProjectPath;
$.global.daFelix_isProject = daFelix_isProject;
$.global.daFelix_selectFolder = daFelix_selectFolder;
$.global.daFelix_normPath = daFelix_normPath;
$.global.daFelix_isSequence = daFelix_isSequence;
$.global.daFelix_idOf = daFelix_idOf;
$.global.daFelix_isSpecial = daFelix_isSpecial;
$.global.daFelix_isOffline = daFelix_isOffline;
$.global.daFelix_walk = daFelix_walk;
$.global.daFelix_rootNode = daFelix_rootNode;
$.global.daFelix_buildItemMap = daFelix_buildItemMap;
$.global.daFelix_getSnapshot = daFelix_getSnapshot;
$.global.daFelix_findOrCreateBin = daFelix_findOrCreateBin;
$.global.daFelix_getTargetBin = daFelix_getTargetBin;
$.global.daFelix_binPathOf = daFelix_binPathOf;
$.global.daFelix_pickPrimary = daFelix_pickPrimary;
$.global.daFelix_removeEmptied = daFelix_removeEmptied;
$.global.daFelix_moveItemsBatch = daFelix_moveItemsBatch;
$.global.daFelix_prepareMaster = daFelix_prepareMaster;
$.global.daFelix_moveOut = daFelix_moveOut;
$.global.daFelix_refreshMedia = daFelix_refreshMedia;
$.global.daFelix_bringOnline = daFelix_bringOnline;
$.global.daFelix_isUsed = daFelix_isUsed;
$.global.daFelix_removeSpare = daFelix_removeSpare;
$.global.daFelix_relinkAndMove = daFelix_relinkAndMove;
$.global.daFelix_importFilesBatch = daFelix_importFilesBatch;
// Last line: says that the whole file was loaded
$.global.DAFELIX_HOST_VERSION = "1.5.4";
