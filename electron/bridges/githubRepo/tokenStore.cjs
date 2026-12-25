"use strict";

/**
 * Encrypted storage for GitHub OAuth token and viewer identity in userData.
 *
 * - clowder_github_account_v1.json: public metadata only (id, login, name, avatarUrl, email, scopes, connectedAt).
 * - clowder_github_token_v1: Electron safeStorage-encrypted JSON containing the OAuth access token.
 *
 * When Electron safeStorage is unavailable (e.g. Linux without Secret Service / keyring),
 * nothing is ever written in plaintext and operations return structured `secure_storage_unavailable`.
 */

const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const META_FILE = "clowder_github_account_v1.json";
const TOKEN_FILE = "clowder_github_token_v1";

class GitHubTokenStoreError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "GitHubTokenStoreError";
    this.code = code;
  }
}

function createTokenStore({ dir, safeStorage }) {
  if (typeof dir !== "string" || !dir) {
    throw new GitHubTokenStoreError("bad_input", "userData directory is required");
  }
  const metaPath = path.join(dir, META_FILE);
  const tokenPath = path.join(dir, TOKEN_FILE);

  const isSafeStorageAvailable = () => Boolean(safeStorage?.isEncryptionAvailable?.());

  function getStorageBackend() {
    if (!isSafeStorageAvailable()) return "unavailable";
    if (typeof safeStorage?.getSelectedStorageBackend === "function") {
      try {
        const backend = safeStorage.getSelectedStorageBackend();
        if (typeof backend === "string" && backend) return backend;
      } catch {
        // fall through
      }
    }
    return "safeStorage";
  }

  function requireSafeStorage() {
    if (!isSafeStorageAvailable()) {
      throw new GitHubTokenStoreError(
        "secure_storage_unavailable",
        "secure storage is not available on this system (Linux requires an unlocked Secret Service / keyring)",
      );
    }
  }

  function writeAtomic(filePath, data) {
    const tmp = `${filePath}.${process.pid}.${nodeCrypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw new GitHubTokenStoreError("store_write", "failed to save GitHub credentials on this device");
    }
  }

  function readMeta() {
    let raw;
    try {
      raw = fs.readFileSync(metaPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw new GitHubTokenStoreError("store_unreadable", "GitHub account metadata cannot be read");
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.v === 1 && typeof parsed.login === "string" && parsed.login) {
        return parsed;
      }
    } catch {
      // fall through
    }
    throw new GitHubTokenStoreError("store_unreadable", "GitHub account metadata is corrupted");
  }

  function openTokenFile() {
    let encoded;
    try {
      encoded = fs.readFileSync(tokenPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { state: "missing", secret: null };
      return { state: "unreadable", secret: null };
    }
    if (!isSafeStorageAvailable()) {
      return { state: "secure_storage_unavailable", secret: null };
    }
    try {
      const decrypted = safeStorage.decryptString(Buffer.from(encoded.trim(), "base64"));
      const parsed = JSON.parse(decrypted);
      if (parsed && parsed.v === 1 && typeof parsed.accessToken === "string" && parsed.accessToken) {
        return { state: "ok", secret: parsed };
      }
    } catch {
      // fall through
    }
    return { state: "unreadable", secret: null };
  }

  function publicAccount(meta) {
    if (!meta) return null;
    const id = typeof meta.id === "number" ? meta.id : Number(meta.userId ?? meta.id ?? 0);
    const out = {
      id: Number.isSafeInteger(id) ? id : 0,
      login: meta.login,
    };
    if (typeof meta.name === "string" && meta.name) out.name = meta.name;
    if (typeof meta.avatarUrl === "string" && meta.avatarUrl) out.avatarUrl = meta.avatarUrl;
    if (typeof meta.email === "string" && meta.email) out.email = meta.email;
    return out;
  }

  return {
    isSafeStorageAvailable,
    getStorageBackend,

    ready() {
      requireSafeStorage();
      readMeta();
      return true;
    },

    save({ accessToken, tokenType = "bearer", scope = "", authMethod = "oauth", viewer, account }) {
      requireSafeStorage();
      const profile = account || viewer;
      if (typeof accessToken !== "string" || !accessToken.trim()) {
        throw new GitHubTokenStoreError("bad_input", "accessToken is required");
      }
      if (!profile || typeof profile.login !== "string" || !profile.login.trim()) {
        throw new GitHubTokenStoreError("bad_input", "account login is required");
      }
      const rawId = profile.id ?? profile.userId;
      const numericId = typeof rawId === "number" ? rawId : Number.parseInt(String(rawId), 10);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) {
        throw new GitHubTokenStoreError("bad_input", "account id is required");
      }

      const normalizedLogin = profile.login.trim();
      const scopes = typeof scope === "string"
        ? scope.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
        : Array.isArray(scope)
          ? scope.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim())
          : [];

      let encryptedBlob;
      try {
        encryptedBlob = safeStorage.encryptString(
          JSON.stringify({
            v: 1,
            accessToken: accessToken.trim(),
            tokenType: typeof tokenType === "string" && tokenType ? tokenType : "bearer",
            scope: scopes.join(" "),
            login: normalizedLogin,
            id: numericId,
            userId: numericId,
          }),
        );
      } catch {
        throw new GitHubTokenStoreError("store_write", "failed to encrypt GitHub token with safeStorage");
      }

      const normalizedAuthMethod = authMethod === "pat" ? "pat" : "oauth";
      const meta = {
        v: 1,
        id: numericId,
        userId: numericId,
        login: normalizedLogin,
        ...(typeof profile.name === "string" && profile.name ? { name: profile.name } : {}),
        ...(typeof profile.avatarUrl === "string" && profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
        ...(typeof profile.email === "string" && profile.email ? { email: profile.email } : {}),
        scopes,
        authMethod: normalizedAuthMethod,
        connectedAt: Date.now(),
        needsReauth: false,
      };

      writeAtomic(tokenPath, encryptedBlob.toString("base64"));
      writeAtomic(metaPath, JSON.stringify(meta, null, 2));

      const acc = publicAccount(meta);
      return {
        account: acc,
        scopes: meta.scopes,
        authMethod: meta.authMethod,
        connectedAt: meta.connectedAt,
      };
    },

    loadToken() {
      const opened = openTokenFile();
      if (opened.state === "missing") return null;
      if (opened.state === "secure_storage_unavailable") {
        throw new GitHubTokenStoreError(
          "secure_storage_unavailable",
          "secure storage is not available on this system",
        );
      }
      if (opened.state !== "ok" || !opened.secret) {
        throw new GitHubTokenStoreError(
          "token_unreadable",
          "stored GitHub token cannot be decrypted on this device",
        );
      }
      const id = opened.secret.id ?? opened.secret.userId ?? 0;
      return {
        accessToken: opened.secret.accessToken,
        tokenType: opened.secret.tokenType || "bearer",
        scope: opened.secret.scope || "",
        login: opened.secret.login,
        id,
        userId: id,
      };
    },

    getStatus() {
      const safeStorageAvailable = isSafeStorageAvailable();
      const storageBackend = getStorageBackend();
      const meta = readMeta();
      const opened = openTokenFile();

      if (!meta && opened.state === "missing") {
        return {
          authenticated: false,
          account: null,
          scopes: [],
          storageBackend,
          safeStorageAvailable,
          needsReauth: false,
          tokenState: "missing",
        };
      }

      const tokenOk = opened.state === "ok" && Boolean(opened.secret);
      const account = publicAccount(meta) || (tokenOk
        ? { id: opened.secret.id ?? opened.secret.userId ?? 0, login: opened.secret.login }
        : null);
      const needsReauth = Boolean(meta?.needsReauth) || !tokenOk;

      return {
        authenticated: tokenOk && !meta?.needsReauth,
        account,
        scopes: Array.isArray(meta?.scopes) ? meta.scopes : [],
        authMethod: meta?.authMethod === "pat" ? "pat" : "oauth",
        storageBackend,
        safeStorageAvailable,
        needsReauth,
        tokenState: opened.state,
      };
    },

    markNeedsReauth() {
      fs.rmSync(tokenPath, { force: true });
      const meta = readMeta();
      if (!meta) return false;
      meta.needsReauth = true;
      writeAtomic(metaPath, JSON.stringify(meta, null, 2));
      return true;
    },

    clear() {
      fs.rmSync(tokenPath, { force: true });
      fs.rmSync(metaPath, { force: true });
      return true;
    },
  };
}

module.exports = {
  META_FILE,
  TOKEN_FILE,
  GitHubTokenStoreError,
  createTokenStore,
};
