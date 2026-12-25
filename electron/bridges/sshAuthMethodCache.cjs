"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const MAX_SSH_AUTH_METHOD_CACHE_ENTRIES = 512;
const CACHE_FILE_NAME = "ssh-auth-method-cache.json";
const CACHE_FILE_VERSION = 1;

function sanitizeCacheEntry(value) {
  if (typeof value === "string") {
    const method = value.trim();
    return method ? { method } : null;
  }
  if (!value || typeof value !== "object") return null;
  const method = typeof value.method === "string" ? value.method.trim() : "";
  if (!method) return null;
  const keyFingerprint = typeof value.keyFingerprint === "string" ? value.keyFingerprint.trim() : "";
  return keyFingerprint ? { method, keyFingerprint } : { method };
}

function createSshAuthMethodCache(options = {}) {
  const maxEntries = Number.isFinite(options.maxEntries)
    ? Math.max(1, Math.floor(options.maxEntries))
    : MAX_SSH_AUTH_METHOD_CACHE_ENTRIES;
  const resolveFilePath = typeof options.resolveFilePath === "function"
    ? options.resolveFilePath
    : () => (typeof options.filePath === "string" && options.filePath ? options.filePath : null);
  const entries = new Map();
  let loadedPath = null;

  function ensureLoaded() {
    const filePath = resolveFilePath();
    if (!filePath || loadedPath === filePath) return filePath;
    loadedPath = filePath;
    try {
      if (!fs.existsSync(filePath)) return filePath;
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      const stored = parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object"
        ? parsed.entries
        : {};
      entries.clear();
      for (const [key, value] of Object.entries(stored)) {
        const sanitized = sanitizeCacheEntry(value);
        if (sanitized) {
          entries.set(key, sanitized);
        }
      }
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
    } catch {
      // Ignore corrupt or unreadable cache files; auth still proceeds normally.
    }
    return filePath;
  }

  function persist() {
    const filePath = ensureLoaded();
    if (!filePath) return;
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = {
        version: CACHE_FILE_VERSION,
        entries: Object.fromEntries(entries.entries()),
      };
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Persistence errors must never break SSH connections.
    }
  }

  return {
    get size() {
      ensureLoaded();
      return entries.size;
    },
    get(key) {
      ensureLoaded();
      const value = entries.get(key);
      if (value === undefined) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      ensureLoaded();
      const sanitized = sanitizeCacheEntry(value);
      if (!sanitized) return this;
      entries.delete(key);
      entries.set(key, sanitized);
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      persist();
      return this;
    },
    delete(key) {
      ensureLoaded();
      const deleted = entries.delete(key);
      if (deleted) persist();
      return deleted;
    },
    clear() {
      const filePath = ensureLoaded();
      entries.clear();
      if (filePath) persist();
    },
  };
}

function getAuthCacheKey(username, hostname, port) {
  return `${username || ""}@${hostname}:${port || 22}`;
}

function computePublicKeyFingerprint(keyInput) {
  if (typeof keyInput !== "string" || !keyInput.trim()) return undefined;
  const trimmed = keyInput.trim();
  if (!trimmed.includes("BEGIN ")) {
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && parts[1]) {
      try {
        const blob = Buffer.from(parts[1], "base64");
        if (blob.length > 0) {
          const digest = crypto.createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
          return `SHA256:${digest}`;
        }
      } catch {
        // Fall through
      }
    }
  }
  try {
    const { utils } = require("ssh2");
    const parsed = utils.parseKey(trimmed);
    const keyObj = Array.isArray(parsed) ? parsed[0] : parsed;
    if (keyObj && !(keyObj instanceof Error) && typeof keyObj.getPublicSSH === "function") {
      const pubBlob = keyObj.getPublicSSH();
      if (Buffer.isBuffer(pubBlob) && pubBlob.length > 0) {
        const digest = crypto.createHash("sha256").update(pubBlob).digest("base64").replace(/=+$/, "");
        return `SHA256:${digest}`;
      }
    }
  } catch {
    // Encrypted or unparseable key
  }
  return undefined;
}

function shouldPromoteCachedAuthMethod(authMethod, cachedEntry) {
  const cachedMethod = typeof cachedEntry === "string" ? cachedEntry : cachedEntry?.method;
  if (!cachedMethod) return false;
  if (authMethod === "password" || authMethod === "key" || authMethod === "certificate") {
    return false;
  }
  return true;
}

let sharedResolveFilePath = () => null;
const sharedAuthMethodCache = createSshAuthMethodCache({
  resolveFilePath: () => sharedResolveFilePath(),
});

function configureSharedSshAuthMethodCache(options = {}) {
  if (typeof options.resolveFilePath === "function") {
    sharedResolveFilePath = options.resolveFilePath;
  } else if (typeof options.filePath === "string" && options.filePath) {
    const fixedPath = options.filePath;
    sharedResolveFilePath = () => fixedPath;
  }
  return sharedAuthMethodCache;
}

function configureSharedSshAuthMethodCacheFromElectron(electronModule) {
  if (electronModule?.app && typeof electronModule.app.getPath === "function") {
    configureSharedSshAuthMethodCache({
      resolveFilePath: () => {
        try {
          const userData = electronModule.app.getPath("userData");
          return userData ? path.join(userData, CACHE_FILE_NAME) : null;
        } catch {
          return null;
        }
      },
    });
  }
  return sharedAuthMethodCache;
}

function getSharedSshAuthMethodCache() {
  return sharedAuthMethodCache;
}

function getCachedAuthMethod(username, hostname, port) {
  const key = getAuthCacheKey(username, hostname, port);
  return sharedAuthMethodCache.get(key) || null;
}

function setCachedAuthMethod(username, hostname, port, entry) {
  const key = getAuthCacheKey(username, hostname, port);
  sharedAuthMethodCache.set(key, entry);
}

function clearCachedAuthMethod(username, hostname, port) {
  const key = getAuthCacheKey(username, hostname, port);
  sharedAuthMethodCache.delete(key);
}

module.exports = {
  MAX_SSH_AUTH_METHOD_CACHE_ENTRIES,
  CACHE_FILE_NAME,
  createSshAuthMethodCache,
  sanitizeCacheEntry,
  getAuthCacheKey,
  computePublicKeyFingerprint,
  shouldPromoteCachedAuthMethod,
  configureSharedSshAuthMethodCache,
  configureSharedSshAuthMethodCacheFromElectron,
  getSharedSshAuthMethodCache,
  getCachedAuthMethod,
  setCachedAuthMethod,
  clearCachedAuthMethod,
};
