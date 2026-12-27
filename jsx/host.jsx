// DAFELIX_FILE_VERSION: 1.4.7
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

// Calls onItem(item, node) for every non-bin item. node = { bin, parent, path }
function daFelix_walk(node, onItem) {
    var children = node.bin.children;
    if (!children) return;
    for (var i = 0; i < children.numItems; i++) {
        var item = children[i];
        if (!item) continue;
        if (item.type === ProjectItemType.BIN) {
            daFelix_walk({
                bin: item,
                parent: node,
                path: node.path ? (node.path + "/" + item.name) : item.name
            }, onItem);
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
                map[key].push({ item: item, node: node });
            }
        } catch (e) {}
    });
    return map;
}

// One pass over the project. Returns:
//   OK@@@path:::canRelink:::binPath|||...@@@itemName|||...@@@sequenceName|||...
function daFelix_getSnapshot(encProjPath) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    var items = [];
    var names = [];
    var seqs = [];

    daFelix_walk(daFelix_rootNode(), function (item, node) {
        // Names are collected before any type check: caption style items do not
        // answer the usual clip questions reliably.
        try {
            if (item.name && item.name !== "") names.push(encodeURIComponent(item.name));
        } catch (e1) {}
        if (daFelix_isSequence(item)) return;
        try {
            var mPath = item.getMediaPath();
            if (mPath && mPath !== "") {
                var canRelink = "0";
                try {
                    if (item.canChangeMediaPath()) canRelink = "1";
                } catch (e2) {}
                items.push(encodeURIComponent(mPath) + ":::" + canRelink + ":::" + encodeURIComponent(node.path));
            }
        } catch (e3) {}
    });

    if (app.project.sequences) {
        for (var i = 0; i < app.project.sequences.numSequences; i++) {
            try {
                var seq = app.project.sequences[i];
                if (seq && seq.name && seq.name !== "") seqs.push(encodeURIComponent(seq.name));
            } catch (e4) {}
        }
    }
    return "OK@@@" + items.join("|||") + "@@@" + names.join("|||") + "@@@" + seqs.join("|||");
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
// Returns null when one is already there: the others are the editor's own copies.
function daFelix_pickPrimary(entries, targetPath, masterBinName, preferredPath) {
    var i;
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
// Bins the editor created and has not filled yet are never touched.
function daFelix_removeEmptied(nodes, masterBinName) {
    for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        while (node && node.parent && node.path !== masterBinName) {
            try {
                if (node.bin.name.toLowerCase() === "sequences") break;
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
function daFelix_moveItemsBatch(encProjPath, encodedPayload, encMasterBinName, colorIndex) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    if (!encodedPayload || encodedPayload === "") return "0";
    var masterBinName = decodeURIComponent(encMasterBinName);
    var map = daFelix_buildItemMap();
    var pairs = encodedPayload.split("|||");
    var emptied = [];
    var movedCount = 0;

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
    daFelix_removeEmptied(emptied, masterBinName);
    return String(movedCount);
}

// Relinks every clip of oldPath to newPath and checks that Premiere really did it.
// moveAll "1": all relinked clips go to the target bin (material collected from outside).
// moveAll "0": only one does, the editor's extra copies stay where they are.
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
        toMove = one ? [one] : [];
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

function daFelix_importFilesBatch(encProjPath, encodedPathsJoined, encMasterBinName, encRelDir, colorIndex) {
    if (!daFelix_isProject(encProjPath)) return "WRONG_PROJECT";
    if (!encodedPathsJoined || encodedPathsJoined === "") return "0";
    var rawList = encodedPathsJoined.split("|||");
    var filePaths = [];
    for (var i = 0; i < rawList.length; i++) {
        if (rawList[i]) filePaths.push(decodeURIComponent(rawList[i]));
    }
    if (filePaths.length === 0) return "0";

    var targetBin = daFelix_getTargetBin(decodeURIComponent(encMasterBinName), decodeURIComponent(encRelDir), colorIndex);
    var ok = app.project.importFiles(filePaths, true, targetBin, false);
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
$.global.daFelix_relinkAndMove = daFelix_relinkAndMove;
$.global.daFelix_importFilesBatch = daFelix_importFilesBatch;
// Last line: says that the whole file was loaded
$.global.DAFELIX_HOST_VERSION = "1.4.7";
