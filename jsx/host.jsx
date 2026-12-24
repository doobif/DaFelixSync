function daFelix_getProjectPath() {
    if (app.project && app.project.path) {
        return app.project.path;
    }
    return "";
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

function daFelix_collectItems(bin, binPath, list) {
    for (var i = 0; i < bin.children.numItems; i++) {
        var item = bin.children[i];
        if (item.type === ProjectItemType.BIN) {
            var nextBinPath = binPath ? (binPath + "/" + item.name) : item.name;
            daFelix_collectItems(item, nextBinPath, list);
        } else {
            try {
                if (item.isSequence && item.isSequence()) {
                    continue;
                }
                var mPath = item.getMediaPath();
                if (mPath && mPath !== "") {
                    var canRelink = "0";
                    try {
                        if (item.canChangeMediaPath()) {
                            canRelink = "1";
                        }
                    } catch (e) {}
                    list.push(mPath + ":::" + canRelink + ":::" + binPath);
                }
            } catch (e) {}
        }
    }
}

function daFelix_getProjectItems() {
    if (!app.project) return "";
    var list = [];
    daFelix_collectItems(app.project.rootItem, "", list);
    return list.join("|||");
}

function daFelix_collectAllItemNames(bin, names) {
    for (var i = 0; i < bin.children.numItems; i++) {
        var item = bin.children[i];
        if (item.type === ProjectItemType.BIN) {
            daFelix_collectAllItemNames(item, names);
        } else {
            var isSeq = false;
            try {
                isSeq = Boolean(item.isSequence && item.isSequence());
            } catch (e) {}
            if (isSeq) continue;

            try {
                if (item.name && item.name !== "") {
                    names.push(encodeURIComponent(item.name));
                }
            } catch (e) {}
        }
    }
}

function daFelix_getAllItemNames() {
    if (!app.project) return "";
    var names = [];
    daFelix_collectAllItemNames(app.project.rootItem, names);
    return names.join("|||");
}

function daFelix_getSequenceNames() {
    if (!app.project || !app.project.sequences) return "";
    var names = [];
    for (var i = 0; i < app.project.sequences.numSequences; i++) {
        try {
            var seq = app.project.sequences[i];
            if (seq && seq.name && seq.name !== "") {
                names.push(encodeURIComponent(seq.name));
            }
        } catch (e) {}
    }
    return names.join("|||");
}

function daFelix_findOrCreateBin(parentBin, binName, colorIndex) {
    for (var i = 0; i < parentBin.children.numItems; i++) {
        var child = parentBin.children[i];
        if (child.type === ProjectItemType.BIN && child.name === binName) {
            try { child.setColorLabel(colorIndex); } catch (e) {}
            return child;
        }
    }
    var newBin = parentBin.createBin(binName);
    try { newBin.setColorLabel(colorIndex); } catch (e) {}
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

function daFelix_normPath(p) {
    return p.replace(/[\\\/]+/g, "/").toLowerCase();
}

function daFelix_buildItemMap(bin, map) {
    for (var i = 0; i < bin.children.numItems; i++) {
        var item = bin.children[i];
        if (item.type === ProjectItemType.BIN) {
            daFelix_buildItemMap(item, map);
        } else {
            try {
                if (item.isSequence && item.isSequence()) continue;
                var mPath = item.getMediaPath();
                if (mPath && mPath !== "") {
                    var key = daFelix_normPath(mPath);
                    if (!map[key]) map[key] = [];
                    map[key].push(item);
                }
            } catch (e) {}
        }
    }
}

function daFelix_findItemByPath(bin, normTarget) {
    for (var i = 0; i < bin.children.numItems; i++) {
        var item = bin.children[i];
        if (item.type === ProjectItemType.BIN) {
            var found = daFelix_findItemByPath(item, normTarget);
            if (found) return found;
        } else {
            try {
                var mPath = item.getMediaPath();
                if (mPath && daFelix_normPath(mPath) === normTarget) {
                    return item;
                }
            } catch (e) {}
        }
    }
    return null;
}

function daFelix_moveItemsBatch(encodedPayload, encMasterBinName, colorIndex) {
    if (!app.project) return "0";
    if (!encodedPayload || encodedPayload === "") return "0";
    var masterBinName = decodeURIComponent(encMasterBinName);

    var map = {};
    daFelix_buildItemMap(app.project.rootItem, map);

    var pairs = encodedPayload.split("|||");
    var movedCount = 0;

    for (var i = 0; i < pairs.length; i++) {
        if (!pairs[i]) continue;
        var parts = pairs[i].split(":::");
        if (parts.length < 2) continue;

        var mediaPath = decodeURIComponent(parts[0]);
        var relDir = decodeURIComponent(parts[1]);
        var items = map[daFelix_normPath(mediaPath)];
        if (!items || items.length === 0) continue;

        var targetBin = daFelix_getTargetBin(masterBinName, relDir, colorIndex);
        for (var j = 0; j < items.length; j++) {
            try {
                items[j].moveBin(targetBin);
                movedCount++;
            } catch (e) {}
        }
    }
    return String(movedCount);
}

function daFelix_moveExistingItem(encMediaPath, encMasterBinName, encRelDir, colorIndex) {
    if (!app.project) return "NO_PROJECT";
    var mediaPath = decodeURIComponent(encMediaPath);
    var masterBinName = decodeURIComponent(encMasterBinName);
    var relDir = decodeURIComponent(encRelDir);

    var item = daFelix_findItemByPath(app.project.rootItem, daFelix_normPath(mediaPath));
    if (!item) return "NOT_FOUND";

    var targetBin = daFelix_getTargetBin(masterBinName, relDir, colorIndex);
    try {
        item.moveBin(targetBin);
    } catch (e) {}

    return "MOVED";
}

function daFelix_relinkAndMove(encOldPath, encNewPath, encMasterBinName, encRelDir, colorIndex) {
    if (!app.project) return "NO_PROJECT";
    var oldPath = decodeURIComponent(encOldPath);
    var newPath = decodeURIComponent(encNewPath);
    var masterBinName = decodeURIComponent(encMasterBinName);
    var relDir = decodeURIComponent(encRelDir);

    var item = daFelix_findItemByPath(app.project.rootItem, daFelix_normPath(oldPath));
    if (!item) return "NOT_FOUND";

    try {
        if (item.canChangeMediaPath()) {
            item.changeMediaPath(newPath, true);
        }
    } catch (e) {}

    var targetBin = daFelix_getTargetBin(masterBinName, relDir, colorIndex);
    try {
        item.moveBin(targetBin);
    } catch (e) {}

    return "MOVED";
}

function daFelix_importFilesBatch(encodedPathsJoined, encMasterBinName, encRelDir, colorIndex) {
    if (!app.project) return "0";
    if (!encodedPathsJoined || encodedPathsJoined === "") return "0";
    var masterBinName = decodeURIComponent(encMasterBinName);
    var relDir = decodeURIComponent(encRelDir);

    var rawList = encodedPathsJoined.split("|||");
    var filePaths = [];
    for (var i = 0; i < rawList.length; i++) {
        if (rawList[i]) {
            filePaths.push(decodeURIComponent(rawList[i]));
        }
    }
    if (filePaths.length === 0) return "0";

    var targetBin = daFelix_getTargetBin(masterBinName, relDir, colorIndex);
    app.project.importFiles(filePaths, true, targetBin, false);
    return String(filePaths.length);
}

function daFelix_importFile(encFilePath, encMasterBinName, encRelDir, colorIndex) {
    if (!app.project) return "NO_PROJECT";
    var filePath = decodeURIComponent(encFilePath);
    var masterBinName = decodeURIComponent(encMasterBinName);
    var relDir = decodeURIComponent(encRelDir);

    var targetBin = daFelix_getTargetBin(masterBinName, relDir, colorIndex);
    app.project.importFiles([filePath], true, targetBin, false);
    return "OK";
}

function daFelix_cleanEmptyRecursive(bin, masterBinName) {
    for (var i = bin.children.numItems - 1; i >= 0; i--) {
        var child = bin.children[i];
        if (child.type === ProjectItemType.BIN) {
            daFelix_cleanEmptyRecursive(child, masterBinName);
            if (child.children.numItems === 0 &&
                child.name.toLowerCase() !== "sequences" &&
                child.name !== masterBinName) {
                try {
                    child.deleteBin();
                } catch (e) {}
            }
        }
    }
}

function daFelix_cleanEmptyBins(encMasterBinName) {
    if (!app.project) return "NO_PROJECT";
    var masterBinName = decodeURIComponent(encMasterBinName);
    daFelix_cleanEmptyRecursive(app.project.rootItem, masterBinName);
    return "OK";
}