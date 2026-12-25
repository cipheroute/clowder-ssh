"use strict";

/**
 * Clowder (fork), macOS only: read secrets written by Netcatty after the rename.
 *
 * On macOS Electron's safeStorage key lives in the login keychain under
 * "<app name> Safe Storage". Netcatty wrote host passwords, private keys,
 * tokens and the sync master-key files with the "Netcatty Safe Storage" key;
 * Clowder's own key is "Clowder Safe Storage", so those blobs no longer
 * decrypt. This wraps safeStorage.decryptString: when Clowder's key fails on a
 * Chromium "v10" blob, it decrypts with the old key, fetched once through
 * /usr/bin/security (macOS asks the user to allow it). New secrets are still
 * written with Clowder's key.
 *
 * Chromium on macOS: key = PBKDF2-HMAC-SHA1(keychain password, "saltysalt",
 * 1003 iterations, 16 bytes); AES-128-CBC, IV of 16 spaces, PKCS#7, "v10" prefix.
 *
 * Windows and Linux are not touched: on Windows the key is in "Local State",
 * which the data-folder migration copies along with everything else.
 */
const crypto = require("node:crypto");
const childProcess = require("node:child_process");

const LEGACY_SERVICES = ["Netcatty Safe Storage", "netcatty Safe Storage"];
const V10 = Buffer.from("v10", "utf8");

function deriveKey(password) {
  return crypto.pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

function decryptV10(buffer, key) {
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  return Buffer.concat([decipher.update(buffer.subarray(V10.length)), decipher.final()]).toString("utf8");
}

function isV10(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > V10.length && buffer.subarray(0, V10.length).equals(V10);
}

function readLegacyPassword(execFileSync = childProcess.execFileSync) {
  for (const service of LEGACY_SERVICES) {
    try {
      const password = execFileSync("/usr/bin/security", ["find-generic-password", "-w", "-s", service], {
        encoding: "utf8",
        timeout: 120_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (password) return password;
    } catch {
      // not found or not allowed: try the next name
    }
  }
  return null;
}

function installLegacyMacDecryptFallback({
  safeStorage,
  platform = process.platform,
  readPassword = readLegacyPassword,
  log = () => {},
} = {}) {
  if (platform !== "darwin" || !safeStorage || typeof safeStorage.decryptString !== "function") return false;
  if (safeStorage.__clowderLegacyFallback) return true;
  const original = safeStorage.decryptString.bind(safeStorage);
  let key;
  let looked = false;
  const legacyKey = () => {
    if (!looked) {
      looked = true;
      const password = readPassword();
      key = password ? deriveKey(password) : null;
      log(key ? "[clowder] using the Netcatty keychain key for old secrets" : "[clowder] Netcatty keychain key unavailable");
    }
    return key;
  };
  safeStorage.decryptString = (buffer) => {
    try {
      return original(buffer);
    } catch (error) {
      if (!isV10(buffer)) throw error;
      const oldKey = legacyKey();
      if (!oldKey) throw error;
      try {
        return decryptV10(buffer, oldKey);
      } catch {
        throw error;
      }
    }
  };
  safeStorage.__clowderLegacyFallback = true;
  return true;
}

module.exports = { installLegacyMacDecryptFallback, deriveKey, decryptV10 };
