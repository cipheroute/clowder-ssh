"use strict";

/**
 * Clowder (fork): the app was renamed from Netcatty, so its data folder moved
 * from <appData>/netcatty (Electron used package.json "name") to
 * <appData>/Clowder (productName). On the first start of a Clowder build the
 * old folder is copied into the new one, before anything reads userData:
 * hosts, keys, groups, cloud/team sync settings and the master-key files all
 * live there. The old folder is left untouched as a backup.
 *
 * Skipped when the new folder already has app data, in portable mode (data
 * next to the exe) and in dev builds.
 */
const fs = require("node:fs");
const path = require("node:path");

const LEGACY_DIR_NAMES = ["netcatty", "Netcatty"];
// Present in any folder the app has run in; an empty/new folder lacks it.
const APP_DATA_MARKERS = ["Local Storage", "Local State"];
// Chromium caches: rebuilt on demand, not worth copying.
const SKIP_TOP_LEVEL = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "GrShaderCache",
  "ShaderCache",
  "blob_storage",
  "crash-logs",
]);

function hasAppData(dir, fsImpl = fs) {
  return APP_DATA_MARKERS.some((name) => fsImpl.existsSync(path.join(dir, name)));
}

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/**
 * Copy the legacy Netcatty data folder into `userDataDir` if needed.
 * Returns { migrated, from } — `from` is the folder copied, if any.
 */
function migrateLegacyUserData({ appDataDir, userDataDir, fsImpl = fs, log = () => {} }) {
  if (!appDataDir || !userDataDir) return { migrated: false };
  if (hasAppData(userDataDir, fsImpl)) return { migrated: false };
  for (const name of LEGACY_DIR_NAMES) {
    const legacy = path.join(appDataDir, name);
    if (samePath(legacy, userDataDir)) continue;
    if (!fsImpl.existsSync(legacy) || !hasAppData(legacy, fsImpl)) continue;
    fsImpl.mkdirSync(userDataDir, { recursive: true });
    for (const entry of fsImpl.readdirSync(legacy)) {
      if (SKIP_TOP_LEVEL.has(entry)) continue;
      fsImpl.cpSync(path.join(legacy, entry), path.join(userDataDir, entry), {
        recursive: true,
        force: false,
        errorOnExist: false,
        preserveTimestamps: true,
      });
    }
    log(`[clowder] copied app data from ${legacy} to ${userDataDir}`);
    return { migrated: true, from: legacy };
  }
  return { migrated: false };
}

module.exports = { migrateLegacyUserData, LEGACY_DIR_NAMES };
