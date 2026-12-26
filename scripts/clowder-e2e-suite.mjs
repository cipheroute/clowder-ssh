#!/usr/bin/env node
/* global process, console, Buffer, URL, URLSearchParams, Response, setTimeout, clearTimeout */
/**
 * Clowder v2 Automated Headless Electron E2E Proof Suite (`scripts/clowder-e2e-suite.mjs`).
 *
 * Replaces ALL manual "live checks" using REAL Electron processes (hidden `BrowserWindow`
 * under an isolated headless `weston --backend=headless-backend.so` Wayland compositor),
 * REAL main-process IPC bridges (`electron/main/registerBridges.cjs` -> `githubRepoBridge.cjs`,
 * `sshDeployBridge.cjs`, `clowderServerBridge.cjs`, `credentialBridge.cjs`, ...),
 * REAL preload (`electron/preload.cjs` -> `window.netcatty.githubRepo`, `window.netcatty.vpsDeploy`,
 * `window.netcatty.clowderServer*`), and REAL built renderer (`dist/index.html` over `app://`).
 *
 * STRICT ISOLATION:
 * - Every Electron process uses its own `--user-data-dir`, `HOME`, `XDG_CONFIG_HOME`,
 *   `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `DBUS_SESSION_BUS_ADDRESS=""` inside a temp folder.
 * - NEVER touches `~/.netcatty`, `~/.ssh`, real `Clowder` userData, or host GNOME Keyring.
 * - NEVER pops any visible window on the user's desktop.
 *
 * Dual-mode entrypoint:
 * - Node orchestrator (`!process.versions.electron`): starts headless Weston + real local
 *   `node:http` mock GitHub OAuth & REST API server, bundles `githubRepoManager.ts` in memory
 *   with `esbuild`, spawns isolated real Electron profiles (`alice`, `bob`, `carol`, `dave`, `ui-smoke`),
 *   and runs Scenario A (A1..A9, including Fine-grained PAT + existing private repo connect)
 *   + Scenario B (preload contract, 3-tier SyncSetupWizard, TeamSyncButton, Legacy Bucket G1
 *   regression, zero console/page errors).
 * - Electron worker (`process.versions.electron`): registers real `app://` protocol + real
 *   bridges, opens hidden `BrowserWindow` loading real built `dist/index.html` with real preload,
 *   and executes renderer RPC commands over Node IPC.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const EXPECTED_GITHUB_REPO_METHODS = Object.freeze([
  "startDeviceAuth",
  "pollDeviceAuth",
  "cancelDeviceAuth",
  "signInWithToken",
  "getAuthStatus",
  "signOut",
  "createPrivateRepo",
  "ensurePersonalRepo",
  "listRepos",
  "getRepoInfo",
  "getTree",
  "getFile",
  "putFile",
  "deleteFile",
  "listCommits",
  "getCommitSnapshot",
  "listCollaborators",
  "setCollaboratorRole",
  "removeCollaborator",
  "encryptItem",
  "decryptItem",
  "createInvite",
  "acceptInvite",
  "rotateProjectKey",
  "getPins",
  "verifyPin",
  "initProjectKey",
  "encryptMeta",
  "decryptMeta",
  "getDevicePublicKeys",
]);

const EXPECTED_VPS_DEPLOY_METHODS = Object.freeze([
  "preflight",
  "deploy",
  "cancel",
  "status",
  "doctor",
  "onProgress",
]);

// ===========================================================================
// PART 1: ELECTRON WORKER PROCESS (REAL MAIN + REAL PRELOAD + REAL DIST UI)
// ===========================================================================

async function runElectronWorker() {
  const electronModule = require("electron");
  const { app, BrowserWindow, protocol, shell, clipboard, ipcMain, safeStorage } = electronModule;

  const distDir = path.resolve(process.env.CLOWDER_E2E_DIST_DIR || path.join(REPO_ROOT, "dist"));
  const electronDir = path.join(REPO_ROOT, "electron");
  const preloadPath = path.join(electronDir, "preload.cjs");
  const profileName = process.env.CLOWDER_E2E_PROFILE || "worker";

  app.on("window-all-closed", () => {});

  const { PLUGIN_PROTOCOL_SCHEME } = require(path.join(electronDir, "plugins/constants.cjs"));
  try {
    protocol.registerSchemesAsPrivileged([
      {
        scheme: "app",
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          corsEnabled: true,
          stream: true,
        },
      },
      {
        scheme: PLUGIN_PROTOCOL_SCHEME,
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          corsEnabled: false,
          codeCache: true,
        },
      },
    ]);
  } catch {
    // ignore if already registered
  }

  const APP_PROTOCOL_HEADERS = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
  };
  const MIME_TYPES = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
  };

  function isPathInside(parentPath, childPath) {
    const parent = path.resolve(parentPath);
    const child = path.resolve(childPath);
    return child === parent || child.startsWith(`${parent}${path.sep}`);
  }

  function registerAppProtocol() {
    protocol.handle("app", async (request) => {
      try {
        const url = new URL(request.url);
        let pathname = url.pathname || "/";
        try {
          pathname = decodeURIComponent(pathname);
        } catch {
          // ignore malformed URI sequence
        }
        if (!pathname || pathname === "/") pathname = "/index.html";
        const relative = pathname.replace(/^\/+/, "");
        let fullPath = path.resolve(distDir, relative);
        if (!isPathInside(distDir, fullPath)) {
          return new Response("Forbidden", { status: 403, headers: APP_PROTOCOL_HEADERS });
        }
        if (!path.extname(fullPath)) {
          fullPath = path.resolve(distDir, "index.html");
        }
        const file = await fs.promises.readFile(fullPath);
        const ext = path.extname(fullPath).toLowerCase();
        return new Response(file, {
          status: 200,
          headers: {
            ...APP_PROTOCOL_HEADERS,
            "Cache-Control": "no-store",
            "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
          },
        });
      } catch {
        return new Response("Not Found", { status: 404, headers: APP_PROTOCOL_HEADERS });
      }
    });
  }

  await app.whenReady();

  // Isolated test keychain: DBUS_SESSION_BUS_ADDRESS="" prevents touching host GNOME Keyring;
  // enabling Chromium basic_text safeStorage encrypts tokens/keys with v10 on disk inside tmpdir.
  if (!safeStorage.isEncryptionAvailable() && typeof safeStorage.setUsePlainTextEncryption === "function") {
    safeStorage.setUsePlainTextEncryption(true);
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(`[${profileName}] safeStorage encryption is unavailable in isolated Electron`);
  }

  registerAppProtocol();

  // Wire the REAL production bridge registrar from electron/main/registerBridges.cjs!
  require(path.join(electronDir, "bridges/boringSslDhCompat.cjs")).installBoringSslDhCompat();
  const sshBridge = require(path.join(electronDir, "bridges/sshBridge.cjs"));
  const sftpBridge = require(path.join(electronDir, "bridges/sftpBridge.cjs"));
  const localFsBridge = require(path.join(electronDir, "bridges/localFsBridge.cjs"));
  const transferBridge = require(path.join(electronDir, "bridges/transferBridge.cjs"));
  const portForwardingBridge = require(path.join(electronDir, "bridges/portForwardingBridge.cjs"));
  const terminalBridge = require(path.join(electronDir, "bridges/terminalBridge.cjs"));
  const crashLogBridge = require(path.join(electronDir, "bridges/crashLogBridge.cjs"));
  const ptyProcessTree = require(path.join(electronDir, "bridges/ptyProcessTree.cjs"));
  const { getCliDiscoveryFilePath } = require(path.join(electronDir, "cli/discoveryPath.cjs"));
  const appIconManager = require(path.join(electronDir, "bridges/appIconManager.cjs"));
  appIconManager.initializeAppIconManager(REPO_ROOT, { preferPublic: true, isMac: false });

  const {
    DEFAULT_APP_LOCK_SETTINGS,
    createAppLockSettingsStore,
  } = require(path.join(electronDir, "bridges/appLockSettingsStore.cjs"));
  const {
    createAppLockController,
    createAppLockRuntimeBridge,
  } = require(path.join(electronDir, "bridges/appLockRuntimeBridge.cjs"));
  const {
    createAppLockSystemAuthBridge,
  } = require(path.join(electronDir, "bridges/appLockSystemAuthBridge.cjs"));
  const { createBridgeRegistrar } = require(path.join(electronDir, "main/registerBridges.cjs"));

  const createLazy = (rel) => {
    let mod = null;
    return () => {
      if (!mod) mod = require(path.join(electronDir, rel));
      return mod;
    };
  };

  const getWindowManager = createLazy("bridges/windowManager.cjs");
  const appLockSettingsStore = createAppLockSettingsStore({
    filePath: path.join(app.getPath("userData"), "app-lock-settings.json"),
    readFile: (p, enc) => fs.promises.readFile(p, enc),
    writeFile: (p, c, opts) => fs.promises.writeFile(p, c, opts),
    rename: (a, b) => fs.promises.rename(a, b),
  });
  await appLockSettingsStore.load().catch(() => DEFAULT_APP_LOCK_SETTINGS);
  const appLockRuntimeBridge = createAppLockRuntimeBridge();
  appLockRuntimeBridge.initialize({ locked: false, reason: null, lastActivityAt: Date.now() });
  const appLockController = createAppLockController({
    settingsStore: appLockSettingsStore,
    runtimeBridge: appLockRuntimeBridge,
    systemAuthBridge: createAppLockSystemAuthBridge({
      platform: process.platform,
      systemPreferences: electronModule.systemPreferences,
      execFile: () => {},
      helperPath: null,
      getNativeWindowHandle: () => null,
    }),
    getMainWindows: () => [...windows.values()],
    getAppContentWindows: () => [...windows.values()],
    getSettingsWindow: () => windows.get("settings") || null,
    getTrayPanelWindow: () => null,
    getTerminalPopupWindows: () => [],
  });

  const windows = new Map();
  const errors = [];
  const registerBridges = createBridgeRegistrar({
    electronModule,
    app,
    BrowserWindow,
    shell,
    clipboard,
    path,
    fs,
    os,
    preload: preloadPath,
    effectiveDevServerUrl: undefined,
    isDev: false,
    getAppIconPath: () => appIconManager.getAppIconPath(REPO_ROOT),
    isMac: false,
    electronDir,
    appPath: REPO_ROOT,
    appIconManager,
    sessions: new Map(),
    sftpClients: new Map(),
    CLOUD_SYNC_PASSWORD_FILE: "netcatty_cloud_sync_master_password_v1",
    CLOUD_SYNC_TEAM_PASSWORD_FILE: "netcatty_team_cloud_sync_master_password_v1",
    getCliDiscoveryFilePath,
    sshBridge,
    sftpBridge,
    localFsBridge,
    transferBridge,
    portForwardingBridge,
    terminalBridge,
    crashLogBridge,
    ptyProcessTree,
    ensureMainWindow: async () => windows.get("main") || null,
    getOauthBridge: createLazy("bridges/oauthBridge.cjs"),
    getGithubAuthBridge: createLazy("bridges/githubAuthBridge.cjs"),
    getGoogleAuthBridge: createLazy("bridges/googleAuthBridge.cjs"),
    getOnedriveAuthBridge: createLazy("bridges/onedriveAuthBridge.cjs"),
    getCloudSyncBridge: createLazy("bridges/cloudSyncBridge.cjs"),
    getFileWatcherBridge: createLazy("bridges/fileWatcherBridge.cjs"),
    getTempDirBridge: createLazy("bridges/tempDirBridge.cjs"),
    getSessionLogsBridge: createLazy("bridges/sessionLogsBridge.cjs"),
    getCompressUploadBridge: createLazy("bridges/compressUploadBridge.cjs"),
    getGlobalShortcutBridge: createLazy("bridges/globalShortcutBridge.cjs"),
    getCredentialBridge: createLazy("bridges/credentialBridge.cjs"),
    getAutoUpdateBridge: createLazy("bridges/autoUpdateBridge.cjs"),
    getAiBridge: createLazy("bridges/aiBridge.cjs"),
    getHttpNetworkProxyBridge: createLazy("bridges/httpNetworkProxyBridge.cjs"),
    getWindowManager,
    getVaultBackupBridge: createLazy("bridges/vaultBackupBridge.cjs"),
    getAppLockController: () => appLockController,
    isPathInside,
  });

  function attachWindowErrorTracking(win, label) {
    win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
      // level 3 === console.error in Electron
      if (level >= 3) {
        errors.push({ type: "console-error", window: label, message, line, sourceId });
      }
    });
    win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
      errors.push({ type: "did-fail-load", window: label, errorCode, errorDescription, validatedURL });
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      errors.push({ type: "render-process-gone", window: label, details });
    });
  }

  let bridgesInitialized = false;

  async function openHiddenWindow(name, routeHash = "") {
    const existing = windows.get(name);
    if (existing && !existing.isDestroyed()) {
      existing.destroy();
      windows.delete(name);
    }

    const win = new BrowserWindow({
      width: 1280,
      height: 860,
      show: false,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    windows.set(name, win);
    attachWindowErrorTracking(win, name);

    if (!bridgesInitialized) {
      bridgesInitialized = true;
      getWindowManager().registerWindowHandlers(ipcMain, electronModule, {
        app,
        preload: preloadPath,
        devServerUrl: undefined,
        isDev: false,
        isMac: false,
        electronDir,
        appIcon: appIconManager.getAppIconPath(REPO_ROOT),
      });
      registerBridges(win);
      // Avoid popping a real Settings BrowserWindow when UI smoke clicks TeamSyncButton
      ipcMain.removeHandler("netcatty:settings:open");
      ipcMain.handle("netcatty:settings:open", async () => true);
    }

    const url = `app://netcatty/index.html${routeHash}`;
    await win.loadURL(url);
    await win.webContents.executeJavaScript(`(() => {
      if (!window.__clowderE2EErrors) {
        window.__clowderE2EErrors = [];
        window.addEventListener("error", (ev) => {
          window.__clowderE2EErrors.push({ type: "window-error", message: String(ev.message || ev.error || "error") });
        });
        window.addEventListener("unhandledrejection", (ev) => {
          window.__clowderE2EErrors.push({ type: "unhandledrejection", message: String(ev.reason?.message || ev.reason || "rejection") });
        });
      }
      return true;
    })()`);
    return win;
  }

  await openHiddenWindow("main", "");

  process.on("message", async (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { id, cmd, payload } = msg;
    const reply = (ok, resultOrError) => {
      try {
        process.send?.(ok ? { id, ok: true, result: resultOrError } : { id, ok: false, error: resultOrError });
      } catch {
        // parent IPC channel may already be closed
      }
    };
    try {
      if (cmd === "info") {
        reply(true, {
          profileName,
          electron: process.versions.electron,
          userData: app.getPath("userData"),
          home: os.homedir(),
          safeStorageAvailable: safeStorage.isEncryptionAvailable(),
          storageBackend: safeStorage.getSelectedStorageBackend?.() || "safeStorage",
        });
        return;
      }
      if (cmd === "openWindow") {
        await openHiddenWindow(payload.name, payload.routeHash || "");
        reply(true, { opened: payload.name });
        return;
      }
      if (cmd === "injectBundle") {
        const win = windows.get(payload.window || "main");
        assert.ok(win && !win.isDestroyed(), `window ${payload.window || "main"} not open`);
        const code = fs.readFileSync(payload.bundlePath, "utf8");
        await win.webContents.executeJavaScript(code, true);
        const ready = await win.webContents.executeJavaScript("Boolean(window.__ClowderE2E && window.__ClowderE2E.GitHubRepoManager)");
        assert.equal(ready, true, "failed to load __ClowderE2E bundle in renderer");
        reply(true, { injected: true });
        return;
      }
      if (cmd === "eval") {
        const win = windows.get(payload.window || "main");
        assert.ok(win && !win.isDestroyed(), `window ${payload.window || "main"} not open`);
        const argsJson = JSON.stringify(payload.args ?? null);
        const script = `(async (__ARGS__) => { ${payload.code} })(${argsJson})`;
        const result = await win.webContents.executeJavaScript(script, true);
        reply(true, result);
        return;
      }
      if (cmd === "getErrors") {
        const all = [...errors];
        for (const [label, win] of windows) {
          if (win && !win.isDestroyed()) {
            const pageErrs = await win.webContents.executeJavaScript("window.__clowderE2EErrors || []").catch(() => []);
            for (const e of pageErrs) all.push({ ...e, window: label });
          }
        }
        reply(true, all);
        return;
      }
      if (cmd === "shutdown") {
        for (const win of windows.values()) {
          if (win && !win.isDestroyed()) win.destroy();
        }
        windows.clear();
        reply(true, { ok: true });
        setTimeout(() => app.exit(0), 20);
        return;
      }
      reply(false, `Unknown command: ${cmd}`);
    } catch (err) {
      reply(false, err?.stack || err?.message || String(err));
    }
  });

  process.send?.({ type: "ready", profileName, userData: app.getPath("userData") });
}

// ===========================================================================
// PART 2: REAL LOCAL MOCK GITHUB OAUTH + REST API v3 SERVER (`node:http`)
// ===========================================================================

function sha1Hex(bufOrStr) {
  return crypto.createHash("sha1").update(bufOrStr).digest("hex");
}

function createMockGitHubServer() {
  const users = new Map([
    ["alice", { id: 1001, login: "alice", name: "Alice Lead", email: "alice@example.test", avatar_url: "https://example.test/alice.png" }],
    ["bob", { id: 1002, login: "bob", name: "Bob Editor", email: "bob@example.test", avatar_url: "https://example.test/bob.png" }],
    ["carol", { id: 1003, login: "carol", name: "Carol Viewer", email: "carol@example.test", avatar_url: "https://example.test/carol.png" }],
    ["dave", { id: 1004, login: "dave", name: "Dave PAT", email: "dave@example.test", avatar_url: "https://example.test/dave.png" }],
  ]);

  const deviceCodes = new Map(); // deviceCode -> { userCode, approvedLogin, polls }
  const tokens = new Map(); // token -> login
  const repos = new Map(); // "owner/repo" -> StoredRepo
  const oauthRequests = [];
  const rawWriteBodies = [];
  const writeOpsByActor = new Map(); // login -> number of mutating content requests
  let nextRepoId = 5000;
  let commitSeq = 0;

  const permToRole = (perm) => {
    if (perm === "admin") return "admin";
    if (perm === "push" || perm === "write" || perm === "maintain") return "write";
    return "read";
  };

  const roleToPerms = (role) => {
    if (role === "admin") return { admin: true, maintain: true, push: true, triage: true, pull: true };
    if (role === "write") return { admin: false, maintain: false, push: true, triage: true, pull: true };
    return { admin: false, maintain: false, push: false, triage: false, pull: true };
  };

  const roleToGitHubName = (role) => (role === "admin" ? "admin" : role === "write" ? "write" : "read");

  function readRequestBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    const body = data === null ? "" : JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "X-RateLimit-Limit": "5000",
      "X-RateLimit-Remaining": "4999",
      "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + 3600),
      ...extraHeaders,
    });
    res.end(body);
  }

  function authUser(req) {
    const h = req.headers.authorization || "";
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) return null;
    const login = tokens.get(m[1].trim());
    return login ? users.get(login) || null : null;
  }

  function formatRepo(r, callerRole) {
    return {
      id: r.id,
      name: r.repo,
      full_name: `${r.owner}/${r.repo}`,
      owner: { login: r.owner, id: users.get(r.owner)?.id || 1 },
      description: r.description,
      private: r.private,
      default_branch: r.defaultBranch,
      html_url: `https://github.com/${r.owner}/${r.repo}`,
      updated_at: r.updatedAt,
      permissions: roleToPerms(callerRole),
      role_name: roleToGitHubName(callerRole),
    };
  }

  function recordCommit(repoObj, actorLogin, message, changedPath) {
    commitSeq += 1;
    const sha = sha1Hex(`${repoObj.owner}/${repoObj.repo}#${commitSeq}:${message}`);
    const treeEntries = [...repoObj.files.entries()].sort(([a], [b]) => a.localeCompare(b));
    const treeSha = sha1Hex(JSON.stringify(treeEntries.map(([p, f]) => [p, f.sha])));
    const snapshot = new Map();
    for (const [p, f] of repoObj.files) snapshot.set(p, { ...f });
    const parents = repoObj.commits.length > 0 ? [repoObj.commits[0].sha] : [];
    const committedAt = new Date(1_735_000_000_000 + commitSeq * 1000).toISOString();
    const commit = {
      sha,
      treeSha,
      message,
      authorLogin: actorLogin,
      authorName: users.get(actorLogin)?.name || actorLogin,
      committedAt,
      changedPath,
      parents,
      snapshot,
    };
    repoObj.commits.unshift(commit);
    repoObj.updatedAt = committedAt;
    return commit;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url, "http://127.0.0.1");
      const pathname = parsed.pathname;
      const method = req.method || "GET";
      const rawBody = method === "GET" || method === "HEAD" ? "" : await readRequestBody(req);

      // --- OAuth Device Flow Endpoints ---
      if (method === "POST" && pathname === "/login/device/code") {
        const params = new URLSearchParams(rawBody);
        oauthRequests.push({ path: pathname, rawBody, hasClientSecret: params.has("client_secret") || rawBody.includes("client_secret") });
        const deviceCode = `dc_${crypto.randomBytes(12).toString("hex")}`;
        const userCode = `${crypto.randomBytes(2).toString("hex").toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
        deviceCodes.set(deviceCode, { userCode, approvedLogin: null, polls: 0 });
        sendJson(res, 200, {
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${baseUrl}/login/device`,
          verification_uri_complete: `${baseUrl}/login/device?user_code=${userCode}`,
          expires_in: 900,
          interval: 1,
        });
        return;
      }

      if (method === "POST" && pathname === "/login/oauth/access_token") {
        const params = new URLSearchParams(rawBody);
        oauthRequests.push({ path: pathname, rawBody, hasClientSecret: params.has("client_secret") || rawBody.includes("client_secret") });
        const dc = params.get("device_code") || "";
        const entry = deviceCodes.get(dc);
        if (!entry) {
          sendJson(res, 200, { error: "expired_token", error_description: "unknown device_code" });
          return;
        }
        entry.polls += 1;
        if (!entry.approvedLogin) {
          sendJson(res, 200, { error: "authorization_pending", error_description: "waiting for user approval" });
          return;
        }
        const token = `gho_e2e_${entry.approvedLogin}_${crypto.randomBytes(12).toString("hex")}`;
        tokens.set(token, entry.approvedLogin);
        deviceCodes.delete(dc);
        sendJson(res, 200, { access_token: token, token_type: "bearer", scope: "repo read:user" });
        return;
      }

      // --- Authenticated REST API v3 ---
      const caller = authUser(req);
      if (!caller) {
        sendJson(res, 401, { message: "Bad credentials" });
        return;
      }

      if (method === "GET" && pathname === "/user") {
        sendJson(res, 200, caller);
        return;
      }

      if (method === "GET" && pathname === "/user/repos") {
        const list = [];
        for (const r of repos.values()) {
          const role = r.collaborators.get(caller.login);
          if (role) list.push(formatRepo(r, role));
        }
        sendJson(res, 200, list);
        return;
      }

      if (method === "POST" && pathname === "/user/repos") {
        const body = JSON.parse(rawBody || "{}");
        rawWriteBodies.push({ actor: caller.login, method, pathname, rawBody });
        const key = `${caller.login}/${body.name}`;
        if (repos.has(key)) {
          sendJson(res, 422, { message: "Repository creation failed.", errors: [{ field: "name", code: "custom", message: "name already exists on this account" }] });
          return;
        }
        const repoObj = {
          id: ++nextRepoId,
          owner: caller.login,
          repo: body.name,
          description: body.description || "",
          private: body.private === true,
          defaultBranch: "main",
          updatedAt: new Date().toISOString(),
          collaborators: new Map([[caller.login, "admin"]]),
          invitations: [],
          files: new Map(),
          blobs: new Map(), // sha -> base64
          commits: [],
        };
        if (body.auto_init === true) {
          const readmeB64 = Buffer.from(`# ${body.name}\n`, "utf8").toString("base64");
          const sha = sha1Hex(Buffer.from(readmeB64, "base64"));
          repoObj.files.set("README.md", { sha, contentBase64: readmeB64, size: Buffer.from(readmeB64, "base64").length });
          repoObj.blobs.set(sha, readmeB64);
          recordCommit(repoObj, caller.login, "Initial commit", "README.md");
        }
        repos.set(key, repoObj);
        sendJson(res, 201, formatRepo(repoObj, "admin"));
        return;
      }

      // Repo-scoped routes: /repos/:owner/:repo/...
      const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (!repoMatch) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      const owner = decodeURIComponent(repoMatch[1]);
      const repoName = decodeURIComponent(repoMatch[2]);
      const restPath = repoMatch[3] || "";
      const repoObj = repos.get(`${owner}/${repoName}`);
      if (!repoObj) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }
      const callerRole = repoObj.collaborators.get(caller.login);
      if (!callerRole) {
        sendJson(res, 404, { message: "Not Found" });
        return;
      }

      // GET /repos/:owner/:repo
      if (method === "GET" && restPath === "") {
        sendJson(res, 200, formatRepo(repoObj, callerRole));
        return;
      }

      // GET /repos/:owner/:repo/git/ref/heads/:branch
      if (method === "GET" && restPath.startsWith("git/ref/heads/")) {
        if (repoObj.commits.length === 0) {
          sendJson(res, 409, { message: "Git Repository is empty." });
          return;
        }
        sendJson(res, 200, { ref: `refs/heads/${repoObj.defaultBranch}`, object: { sha: repoObj.commits[0].sha, type: "commit" } });
        return;
      }

      // GET /repos/:owner/:repo/git/trees/:ref
      if (method === "GET" && restPath.startsWith("git/trees/")) {
        if (repoObj.commits.length === 0) {
          sendJson(res, 409, { message: "Git Repository is empty." });
          return;
        }
        const ref = decodeURIComponent(restPath.slice("git/trees/".length));
        const commit = repoObj.commits.find((c) => c.sha === ref || c.treeSha === ref) || repoObj.commits[0];
        const tree = [];
        for (const [p, f] of commit.snapshot) {
          tree.push({ path: p, mode: "100644", type: "blob", sha: f.sha, size: f.size });
        }
        sendJson(res, 200, { sha: commit.treeSha, truncated: false, tree });
        return;
      }

      // GET /repos/:owner/:repo/git/blobs/:sha
      if (method === "GET" && restPath.startsWith("git/blobs/")) {
        const blobSha = decodeURIComponent(restPath.slice("git/blobs/".length));
        const b64 = repoObj.blobs.get(blobSha);
        if (b64 === undefined) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        sendJson(res, 200, { sha: blobSha, encoding: "base64", content: b64, size: Buffer.from(b64, "base64").length });
        return;
      }

      // Contents API: /repos/:owner/:repo/contents/:path
      if (restPath.startsWith("contents/")) {
        const filePath = restPath
          .slice("contents/".length)
          .split("/")
          .map((s) => decodeURIComponent(s))
          .join("/");

        if (method === "GET") {
          const ref = parsed.searchParams.get("ref");
          let fileMap = repoObj.files;
          if (ref && ref !== repoObj.defaultBranch) {
            const c = repoObj.commits.find((cm) => cm.sha === ref);
            if (c) fileMap = c.snapshot;
          }
          const entry = fileMap.get(filePath);
          if (!entry) {
            sendJson(res, 404, { message: "Not Found" });
            return;
          }
          sendJson(res, 200, {
            type: "file",
            path: filePath,
            sha: entry.sha,
            size: entry.size,
            encoding: "base64",
            content: entry.contentBase64,
          });
          return;
        }

        if (method === "PUT" || method === "DELETE") {
          writeOpsByActor.set(caller.login, (writeOpsByActor.get(caller.login) || 0) + 1);
          rawWriteBodies.push({ actor: caller.login, method, pathname, rawBody });

          if (callerRole === "read") {
            sendJson(res, 403, { message: "Resource not accessible by read-only collaborator" });
            return;
          }

          const body = JSON.parse(rawBody || "{}");
          const existing = repoObj.files.get(filePath);

          if (method === "PUT") {
            if (existing && body.sha !== existing.sha) {
              sendJson(res, 409, { message: `${filePath} does not match ${body.sha || "missing sha"}` });
              return;
            }
            if (!existing && body.sha) {
              sendJson(res, 409, { message: `${filePath} sha supplied for missing file` });
              return;
            }
            const cleanB64 = String(body.content || "").replace(/\s+/g, "");
            const rawBytes = Buffer.from(cleanB64, "base64");
            const sha = sha1Hex(rawBytes);
            repoObj.files.set(filePath, { sha, contentBase64: cleanB64, size: rawBytes.length });
            repoObj.blobs.set(sha, cleanB64);
            const commit = recordCommit(repoObj, caller.login, body.message || `put ${filePath}`, filePath);
            sendJson(res, existing ? 200 : 201, {
              content: { path: filePath, sha },
              commit: { sha: commit.sha },
            });
            return;
          }

          // DELETE
          if (!existing) {
            sendJson(res, 404, { message: "Not Found" });
            return;
          }
          if (body.sha !== existing.sha) {
            sendJson(res, 409, { message: `${filePath} sha does not match` });
            return;
          }
          repoObj.files.delete(filePath);
          const commit = recordCommit(repoObj, caller.login, body.message || `delete ${filePath}`, filePath);
          sendJson(res, 200, { commit: { sha: commit.sha } });
          return;
        }
      }

      // Commits API
      if (method === "GET" && restPath === "commits") {
        const filterPath = parsed.searchParams.get("path");
        let list = repoObj.commits;
        if (filterPath) list = list.filter((c) => c.changedPath === filterPath);
        sendJson(
          res,
          200,
          list.map((c) => ({
            sha: c.sha,
            author: { login: c.authorLogin },
            committer: { login: c.authorLogin },
            commit: {
              message: c.message,
              tree: { sha: c.treeSha },
              author: { name: c.authorName, date: c.committedAt },
              committer: { name: c.authorName, date: c.committedAt },
            },
            parents: c.parents.map((p) => ({ sha: p })),
          })),
        );
        return;
      }

      if (method === "GET" && restPath.startsWith("commits/")) {
        const sha = decodeURIComponent(restPath.slice("commits/".length));
        const c = repoObj.commits.find((cm) => cm.sha === sha);
        if (!c) {
          sendJson(res, 404, { message: "Not Found" });
          return;
        }
        sendJson(res, 200, {
          sha: c.sha,
          author: { login: c.authorLogin },
          commit: {
            message: c.message,
            tree: { sha: c.treeSha },
            author: { name: c.authorName, date: c.committedAt },
            committer: { name: c.authorName, date: c.committedAt },
          },
          parents: c.parents.map((p) => ({ sha: p })),
        });
        return;
      }

      // Collaborators & Invitations API
      if (method === "GET" && restPath === "collaborators") {
        const list = [];
        for (const [login, role] of repoObj.collaborators) {
          const u = users.get(login) || { id: 9999, login };
          list.push({
            id: u.id,
            login: u.login,
            avatar_url: u.avatar_url || "",
            permissions: roleToPerms(role),
            role_name: roleToGitHubName(role),
          });
        }
        sendJson(res, 200, list);
        return;
      }

      if (method === "GET" && restPath === "invitations") {
        if (callerRole !== "admin") {
          sendJson(res, 403, { message: "Must have admin rights to Repository." });
          return;
        }
        sendJson(res, 200, repoObj.invitations);
        return;
      }

      const colMatch = /^collaborators\/([^/]+)$/.exec(restPath);
      if (colMatch) {
        const targetLogin = decodeURIComponent(colMatch[1]).toLowerCase();
        if (callerRole !== "admin") {
          sendJson(res, 403, { message: "Must have admin rights to Repository." });
          return;
        }
        if (method === "PUT") {
          const body = JSON.parse(rawBody || "{}");
          const mappedRole = permToRole(body.permission);
          const alreadyMember = repoObj.collaborators.has(targetLogin);
          repoObj.collaborators.set(targetLogin, mappedRole);
          sendJson(res, alreadyMember ? 204 : 201, alreadyMember ? null : { id: Math.floor(Math.random() * 100000) });
          return;
        }
        if (method === "DELETE") {
          repoObj.collaborators.delete(targetLogin);
          sendJson(res, 204, null);
          return;
        }
      }

      if (method === "DELETE" && restPath.startsWith("invitations/")) {
        if (callerRole !== "admin") {
          sendJson(res, 403, { message: "Must have admin rights to Repository." });
          return;
        }
        sendJson(res, 204, null);
        return;
      }

      sendJson(res, 404, { message: `Unhandled route ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { message: err?.message || "internal error" });
    }
  });

  let baseUrl = "";
  return {
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      return baseUrl;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
    approveDeviceCode(deviceCode, login) {
      const entry = deviceCodes.get(deviceCode);
      assert.ok(entry, `deviceCode not found: ${deviceCode}`);
      entry.approvedLogin = login;
    },
    registerPatToken(token, login) {
      assert.ok(users.has(login), `unknown mock user: ${login}`);
      tokens.set(token, login);
    },
    seedExistingPrivateRepo({ owner, repo, description = "", collaborators = [[owner, "admin"]] }) {
      assert.ok(users.has(owner), `unknown mock repo owner: ${owner}`);
      const key = `${owner}/${repo}`;
      const repoObj = {
        id: ++nextRepoId,
        owner,
        repo,
        description,
        private: true,
        defaultBranch: "main",
        updatedAt: new Date().toISOString(),
        collaborators: new Map(collaborators),
        invitations: [],
        files: new Map(),
        blobs: new Map(),
        commits: [],
      };
      const readmeB64 = Buffer.from(`# ${repo}\n`, "utf8").toString("base64");
      const sha = sha1Hex(Buffer.from(readmeB64, "base64"));
      repoObj.files.set("README.md", { sha, contentBase64: readmeB64, size: Buffer.from(readmeB64, "base64").length });
      repoObj.blobs.set(sha, readmeB64);
      recordCommit(repoObj, owner, "Initial commit", "README.md");
      repos.set(key, repoObj);
      return repoObj;
    },
    getOAuthRequests: () => [...oauthRequests],
    getRepo(owner, repoName) {
      return repos.get(`${owner}/${repoName}`) || null;
    },
    getWriteCount(login) {
      return writeOpsByActor.get(login) || 0;
    },
    resetWriteCount(login) {
      writeOpsByActor.set(login, 0);
    },
    /** Concatenate EVERY raw byte stored across all repos, commits, blobs, and write bodies for plaintext leak scanning. */
    dumpAllStoredRawText() {
      const parts = [];
      for (const r of repos.values()) {
        parts.push(r.description || "");
        for (const [p, f] of r.files) {
          parts.push(p, f.contentBase64, Buffer.from(f.contentBase64, "base64").toString("utf8"));
        }
        for (const c of r.commits) {
          parts.push(c.message);
          for (const [p, f] of c.snapshot) {
            parts.push(p, f.contentBase64, Buffer.from(f.contentBase64, "base64").toString("utf8"));
          }
        }
      }
      for (const w of rawWriteBodies) {
        parts.push(w.rawBody);
      }
      return parts.join("\n");
    },
  };
}

// ===========================================================================
// PART 3: ORCHESTRATOR (WESTON HEADLESS + REAL ELECTRON PROFILES + SCENARIOS)
// ===========================================================================

async function startHeadlessWeston(xdgRuntimeDir) {
  const socketName = `clowder-e2e-wl-${process.pid}`;
  const socketPath = path.join(xdgRuntimeDir, socketName);
  const child = spawn(
    "/usr/bin/weston",
    ["--backend=headless-backend.so", `--socket=${socketName}`, "--width=1280", "--height=800", "--no-config"],
    {
      env: { ...process.env, XDG_RUNTIME_DIR: xdgRuntimeDir },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

  for (let i = 0; i < 60; i += 1) {
    if (child.exitCode !== null) {
      throw new Error(`weston exited early (${child.exitCode}): ${stderr}`);
    }
    if (fs.existsSync(socketPath)) {
      return {
        socketName,
        stop() {
          try { child.kill("SIGTERM"); } catch { /* already exited */ }
          setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already exited */ } }, 500).unref();
        },
      };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  try { child.kill("SIGKILL"); } catch { /* already exited */ }
  throw new Error(`Timed out waiting for headless weston socket ${socketPath}: ${stderr}`);
}

async function spawnElectronProfile({
  name,
  tmpRoot,
  xdgRuntimeDir,
  waylandDisplay,
  distDir,
  githubBaseUrl,
}) {
  const profileDir = path.join(tmpRoot, "profiles", name);
  const homeDir = path.join(profileDir, "home");
  const cfgDir = path.join(profileDir, "cfg");
  const dataDir = path.join(profileDir, "data");
  const cacheDir = path.join(profileDir, "cache");
  const userDataDir = path.join(profileDir, "userdata");
  for (const d of [homeDir, cfgDir, dataDir, cacheDir, userDataDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  const electronBin = path.join(REPO_ROOT, "node_modules/electron/dist/electron");
  assert.ok(fs.existsSync(electronBin), `Electron binary missing: ${electronBin}`);

  const child = spawn(
    electronBin,
    [
      __filename,
      "--ozone-platform=wayland",
      "--disable-gpu",
      "--no-sandbox",
      "--password-store=basic",
      `--user-data-dir=${userDataDir}`,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: homeDir,
        XDG_CONFIG_HOME: cfgDir,
        XDG_DATA_HOME: dataDir,
        XDG_CACHE_HOME: cacheDir,
        XDG_RUNTIME_DIR: xdgRuntimeDir,
        WAYLAND_DISPLAY: waylandDisplay,
        DISPLAY: "",
        DBUS_SESSION_BUS_ADDRESS: "",
        CLOWDER_E2E_PROFILE: name,
        CLOWDER_E2E_DIST_DIR: distDir,
        CLOWDER_GITHUB_OAUTH_BASE_URL: githubBaseUrl,
        CLOWDER_GITHUB_API_BASE_URL: githubBaseUrl,
        CLOWDER_GITHUB_OAUTH_CLIENT_ID: "Ov23liE2EPUBLICCLIENTID",
        NETCATTY_COMPAT_GPU: "1",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );

  let stderrBuf = "";
  child.stderr.on("data", (d) => { stderrBuf += d.toString("utf8"); });

  let nextId = 1;
  const pending = new Map();

  child.on("message", (msg) => {
    if (!msg || typeof msg !== "object" || !msg.id) return;
    const slot = pending.get(msg.id);
    if (!slot) return;
    pending.delete(msg.id);
    if (msg.ok) slot.resolve(msg.result);
    else slot.reject(new Error(`[${name}] ${msg.error}`));
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`[${name}] Electron worker startup timed out.\nstderr:\n${stderrBuf.slice(-1500)}`));
    }, 30_000);
    const onMsg = (msg) => {
      if (msg?.type === "ready") {
        clearTimeout(timer);
        child.off("message", onMsg);
        child.off("exit", onExit);
        resolve();
      }
    };
    const onExit = (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`[${name}] Electron worker exited before ready (code=${code}, sig=${sig}).\nstderr:\n${stderrBuf.slice(-1500)}`));
    };
    child.on("message", onMsg);
    child.once("exit", onExit);
  });

  function sendCmd(cmd, payload = {}, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`[${name}] RPC "${cmd}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      child.send({ id, cmd, payload });
    });
  }

  let closed = false;
  return {
    name,
    userDataDir,
    homeDir,
    info: () => sendCmd("info"),
    openWindow: (winName, routeHash = "") => sendCmd("openWindow", { name: winName, routeHash }),
    injectBundle: (bundlePath, winName = "main") => sendCmd("injectBundle", { bundlePath, window: winName }),
    eval: (code, args = null, winName = "main") => sendCmd("eval", { code, args, window: winName }),
    getErrors: () => sendCmd("getErrors"),
    async close() {
      if (closed) return;
      closed = true;
      if (child.connected && child.exitCode === null) {
        try {
          await sendCmd("shutdown", {}, 5_000);
        } catch {
          // worker may have already exited
        }
      }
      if (child.exitCode === null) {
        try { child.kill("SIGTERM"); } catch { /* already exited */ }
        await new Promise((r) => setTimeout(r, 200));
        if (child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
        }
      }
    },
  };
}

async function buildRendererManagerBundle(tmpRoot) {
  const esbuild = require(path.join(REPO_ROOT, "node_modules/esbuild"));
  const entrySource = `
    export { GitHubRepoManager } from "./application/state/projects/githubRepoManager.ts";
    export { DEFAULT_NEW_PROJECT_SYNC_CATEGORIES, PROJECT_SYNC_CATEGORY_KEYS } from "./domain/projectSyncScope.ts";
    export { decodeGitHubInviteCode } from "./domain/githubRepoContract.ts";
  `;
  const result = await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    platform: "browser",
    format: "iife",
    globalName: "__ClowderE2E",
    target: "es2022",
    write: false,
    logLevel: "silent",
  });
  const bundlePath = path.join(tmpRoot, "clowder-e2e-manager.iife.js");
  fs.writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
  return bundlePath;
}

async function runOrchestrator() {
  let passed = 0;
  let failed = 0;

  async function runCheck(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      passed += 1;
      console.log(`  [PASS] ${name} (${Date.now() - t0}ms)`);
    } catch (err) {
      failed += 1;
      console.error(`  [FAIL] ${name}: ${err?.stack || err}`);
      throw err;
    }
  }

  const distDir = path.resolve(process.env.CLOWDER_E2E_DIST_DIR || path.join(REPO_ROOT, "dist"));
  assert.ok(
    fs.existsSync(path.join(distDir, "index.html")),
    `Built dist/index.html not found at ${distDir}. Run vite build or set CLOWDER_E2E_DIST_DIR first.`,
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-e2e-electron-"));
  const xdgRuntimeDir = path.join(tmpRoot, "xdg-run");
  fs.mkdirSync(xdgRuntimeDir, { recursive: true, mode: 0o700 });

  console.log("=== Clowder v2 Headless Real-Electron E2E Suite (Scenario A + Scenario B) ===");
  console.log(`Isolated temp root: ${tmpRoot}`);
  console.log(`Built dist dir:     ${distDir}`);

  const mockGitHub = createMockGitHubServer();
  let weston = null;
  const liveProfiles = [];

  try {
    const githubBaseUrl = await mockGitHub.start();
    const bundlePath = await buildRendererManagerBundle(tmpRoot);
    weston = await startHeadlessWeston(xdgRuntimeDir);

    const launchProfile = async (name) => {
      const p = await spawnElectronProfile({
        name,
        tmpRoot,
        xdgRuntimeDir,
        waylandDisplay: weston.socketName,
        distDir,
        githubBaseUrl,
      });
      liveProfiles.push(p);
      return p;
    };

    const onlyScenario = (process.env.CLOWDER_E2E_ONLY_SCENARIO || "").toLowerCase();
    const runA = onlyScenario === "" || onlyScenario === "a";
    const runB = onlyScenario === "" || onlyScenario === "b";

    // =========================================================================
    // SCENARIO A: GitHub 1-Click Private Repo (3 Real Electron Profiles)
    // =========================================================================
    if (runA) {
    console.log("\n--- Scenario A: GitHub 1-Click Private Repo (3 Real Electron Profiles: alice, bob, carol) ---");

    const alice = await launchProfile("alice");
    const bob = await launchProfile("bob");
    const carol = await launchProfile("carol");

    for (const p of [alice, bob, carol]) {
      const info = await p.info();
      assert.ok(info.userData.startsWith(tmpRoot), `${p.name} userData leaked outside tmpRoot: ${info.userData}`);
      assert.ok(info.home.startsWith(tmpRoot), `${p.name} HOME leaked outside tmpRoot: ${info.home}`);
      assert.equal(info.safeStorageAvailable, true, `${p.name} safeStorage unavailable`);
      await p.injectBundle(bundlePath, "main");
      await p.eval(`window.__e2eMgr = new window.__ClowderE2E.GitHubRepoManager(); return true;`);
    }

    // A1: Device Flow login on all 3 real Electron profiles (no client_secret, encrypted token on disk)
    await runCheck("A1. Device Flow OAuth login (alice, bob, carol) — no client_secret, safeStorage encrypted", async () => {
      for (const [profile, login] of [[alice, "alice"], [bob, "bob"], [carol, "carol"]]) {
        const started = await profile.eval(`return await window.__e2eMgr.startDeviceAuth();`);
        assert.ok(started.deviceCode && started.userCode && started.verificationUri);

        // First poll before approval must return pending
        const pendingPoll = await profile.eval(
          `return await window.__e2eMgr.pollDeviceAuth({ deviceCode: __ARGS__.deviceCode, pollId: __ARGS__.pollId });`,
          { deviceCode: started.deviceCode, pollId: started.pollId },
        );
        assert.equal(pendingPoll.status, "pending");

        // User approves device code in browser -> next poll authorizes & stores token encrypted in main safeStorage
        mockGitHub.approveDeviceCode(started.deviceCode, login);
        const authPoll = await profile.eval(
          `return await window.__e2eMgr.pollDeviceAuth({ deviceCode: __ARGS__.deviceCode, pollId: __ARGS__.pollId });`,
          { deviceCode: started.deviceCode, pollId: started.pollId },
        );
        assert.equal(authPoll.status, "authorized");
        assert.equal(authPoll.account?.login, login);

        const status = await profile.eval(`return await window.__e2eMgr.getAuthStatus();`);
        assert.equal(status.authenticated, true);
        assert.equal(status.account?.login, login);

        // Inspect raw disk files inside isolated profile userData
        const tokenFile = path.join(profile.userDataDir, "clowder_github_token_v1");
        const metaFile = path.join(profile.userDataDir, "clowder_github_account_v1.json");
        assert.ok(fs.existsSync(tokenFile), `${login} missing encrypted token file`);
        assert.ok(fs.existsSync(metaFile), `${login} missing account meta file`);
        const rawTokenDisk = fs.readFileSync(tokenFile, "utf8");
        const rawTokenDecoded = Buffer.from(rawTokenDisk.trim(), "base64").toString("utf8");
        assert.equal(rawTokenDisk.includes("gho_e2e_"), false, `${login} token file contains plaintext token`);
        assert.equal(rawTokenDecoded.includes("gho_e2e_"), false, `${login} decoded token blob contains plaintext token`);
        const rawMetaDisk = fs.readFileSync(metaFile, "utf8");
        assert.equal(rawMetaDisk.includes("gho_e2e_"), false, `${login} account meta leaked token`);
      }

      // Assert zero client_secret sent across all OAuth requests
      const oauthReqs = mockGitHub.getOAuthRequests();
      assert.ok(oauthReqs.length >= 9, `expected >= 9 OAuth requests, got ${oauthReqs.length}`);
      for (const req of oauthReqs) {
        assert.equal(req.hasClientSecret, false, `client_secret leaked in OAuth request: ${req.path}`);
      }
    });

    // A2: 1-click private repo creation + encrypted .clowder/meta.enc + items across all 8 selectable categories
    const SECRETS = {
      hostIp: "10.99.88.77",
      hostPassword: "ALICE_HOST_SSH_PASS_991_SECRET",
      privateKeyPem: "-----BEGIN OPENSSH PRIVATE KEY-----\nALICE_PRIVATE_KEY_SECRET_XYZ_777\n-----END OPENSSH PRIVATE KEY-----",
      proxyPassword: "ALICE_PROXY_SECRET_555",
      snippetCommand: "curl -H 'X-Deploy: SECRET_DEPLOY_CMD_444' https://internal.corp",
      noteContent: "Top-secret incident runbook body: SECRET_RUNBOOK_NOTE_BODY_777",
      aiApiKey: "sk-ant-api03-SUPER-SECRET-AI-KEY-MUST-NEVER-SYNC-999",
    };

    const allCategoriesEnabled = {
      hosts: true,
      credentials: true,
      snippets: true,
      notes: true,
      portForwarding: true,
      knownHosts: true,
      sftpBookmarks: true,
      aiRules: true,
    };

    const aliceInitialPayload = {
      teamGroupPath: "Infra",
      customGroups: ["Infra", "Infra/Prod"],
      hosts: [
        {
          id: "host-prod-1",
          label: "prod-bastion",
          hostname: SECRETS.hostIp,
          port: 22,
          username: "ops",
          password: SECRETS.hostPassword,
          group: "Infra",
          tags: ["prod"],
          os: "linux",
        },
      ],
      keys: [
        {
          id: "key-prod-1",
          label: "prod-ed25519",
          type: "ed25519",
          privateKey: SECRETS.privateKeyPem,
          publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE2ETEST alice@prod",
          category: "SSH",
        },
      ],
      identities: [
        { id: "ident-ops-1", label: "Ops Root", username: "ops", authMethod: "key", keyId: "key-prod-1" },
      ],
      proxyProfiles: [
        { id: "proxy-corp-1", name: "Corp SOCKS", type: "socks5", host: "10.99.0.5", port: 1080, username: "puser", password: SECRETS.proxyPassword },
      ],
      snippets: [
        { id: "snip-deploy-1", label: "Deploy Prod", command: SECRETS.snippetCommand, package: "Infra/Ops" },
      ],
      snippetPackages: ["Infra/Ops"],
      notes: [
        { id: "note-runbook-1", title: "Prod Failover Runbook", content: SECRETS.noteContent, group: "Runbooks", createdAt: 1700000000000, updatedAt: 1700000001000 },
      ],
      noteGroups: ["Runbooks"],
      portForwardingRules: [
        { id: "pf-pg-1", label: "Prod Postgres", type: "local", localPort: 15432, remoteHost: "127.0.0.1", remotePort: 5432, hostId: "host-prod-1" },
      ],
      knownHosts: [
        { id: "kh-prod-1", hostname: SECRETS.hostIp, port: 22, keyType: "ssh-ed25519", publicKey: "AAAAC3NzaC1lZDI1NTE5AAAAIHOSTKEY" },
      ],
      sftpBookmarks: [
        { id: "bm-logs-1", label: "Nginx Logs", path: "/var/log/nginx", hostId: "host-prod-1" },
      ],
      settings: {
        ai: {
          providers: [{ id: "anthropic", name: "Anthropic", apiKey: SECRETS.aiApiKey }],
          apiKey: SECRETS.aiApiKey,
          commandBlocklist: ["rm -rf /", "mkfs."],
          quickMessages: [{ id: "qm-1", label: "Disk Usage", prompt: "Check df -h" }],
          hostPermissions: [{ hostId: "host-prod-1", mode: "confirm" }],
        },
      },
    };

    let aliceProject;
    await runCheck("A2. 1-click private repo creation (private: true) + .clowder/meta.enc + all 8 categories", async () => {
      const created = await alice.eval(
        `
        const res = await window.__e2eMgr.createGitHubProject({
          name: "Infra Core",
          repoName: "clowder-infra-core",
          groupPath: "Infra",
          syncCategories: __ARGS__.categories,
          initialPayload: __ARGS__.payload,
        });
        window.__e2eProject = res.project;
        window.__e2ePayload = res.syncResult?.mergedPayload || __ARGS__.payload;
        return { project: res.project, repo: res.repo, syncStatus: res.syncResult?.status, pushedItems: res.syncResult?.stats?.pushedItems };
        `,
        { categories: allCategoriesEnabled, payload: aliceInitialPayload },
      );

      aliceProject = created.project;
      assert.equal(created.repo.private, true, "repo must be private: true");
      assert.equal(created.repo.owner, "alice");
      assert.equal(created.repo.repo, "clowder-infra-core");
      assert.ok(created.pushedItems >= 10, `expected >= 10 pushed items across 8 categories, got ${created.pushedItems}`);

      const storedRepo = mockGitHub.getRepo("alice", "clowder-infra-core");
      assert.ok(storedRepo && storedRepo.private === true);
      assert.ok(storedRepo.files.has(".clowder/meta.enc"), "missing .clowder/meta.enc");
      assert.ok(storedRepo.files.has(".clowder/members.json"), "missing .clowder/members.json");
      assert.ok(storedRepo.files.has(".clowder/key_wraps/alice.enc"), "missing alice key wrap");
      const itemPaths = [...storedRepo.files.keys()].filter((p) => p.startsWith(".clowder/items/"));
      for (const prefix of [
        ".clowder/items/hosts__",
        ".clowder/items/keys__",
        ".clowder/items/identities__",
        ".clowder/items/proxyProfiles__",
        ".clowder/items/snippets__",
        ".clowder/items/notes__",
        ".clowder/items/portForwardingRules__",
        ".clowder/items/knownHosts__",
        ".clowder/items/sftpBookmarks__",
        ".clowder/items/aiRules__",
      ]) {
        assert.ok(itemPaths.some((p) => p.startsWith(prefix)), `missing encrypted category blob matching ${prefix}`);
      }
    });

    // A3: Verify raw bytes stored on mock GitHub contain ZERO plaintext secrets
    await runCheck("A3. Raw bytes on mock GitHub contain ZERO plaintext passwords, private keys, host IPs, notes, or AI API keys", async () => {
      const rawServerDump = mockGitHub.dumpAllStoredRawText();
      for (const [label, secretVal] of Object.entries(SECRETS)) {
        assert.equal(
          rawServerDump.includes(secretVal),
          false,
          `PLAINTEXT LEAK on GitHub server for ${label}: ${secretVal.slice(0, 24)}`,
        );
      }
      assert.equal(rawServerDump.includes("ALICE_PRIVATE_KEY_SECRET_XYZ_777"), false);
      assert.equal(rawServerDump.includes("BEGIN OPENSSH PRIVATE KEY"), false);
      assert.equal(rawServerDump.includes("gho_e2e_"), false);

      // Verify local keys file in Alice's userData is encrypted (no plaintext JSON/keys)
      const keysDisk = fs.readFileSync(path.join(alice.userDataDir, "clowder_github_keys_v1"), "utf8");
      assert.equal(keysDisk.includes("boxPriv"), false, "device private keys leaked in plaintext on disk");
      assert.equal(keysDisk.includes("signPriv"), false, "device signPriv leaked in plaintext on disk");
    });

    // A4: Lead invites Editor (bob) and Viewer (carol) via clowder:gh:1:... invite codes; both accept & decrypt
    await runCheck("A4. Lead invites Editor (bob) & Viewer (carol) via clowder:gh:1:... codes; both accept & decrypt all categories", async () => {
      const addBob = await alice.eval(
        `return await window.__e2eMgr.manageMembers(window.__e2eProject, { type: "add", username: "bob", role: "write" });`,
      );
      assert.equal(addBob.action, "add");
      assert.ok(addBob.inviteCode.startsWith("clowder:gh:1:"), `bad bob invite code: ${addBob.inviteCode}`);

      const addCarol = await alice.eval(
        `return await window.__e2eMgr.manageMembers(window.__e2eProject, { type: "add", username: "carol", role: "read" });`,
      );
      assert.equal(addCarol.action, "add");
      assert.ok(addCarol.inviteCode.startsWith("clowder:gh:1:"), `bad carol invite code: ${addCarol.inviteCode}`);

      const emptyPayload = { hosts: [], keys: [], identities: [], proxyProfiles: [], snippets: [], notes: [], portForwardingRules: [], knownHosts: [], sftpBookmarks: [] };

      // Bob accepts & decrypts in Bob's separate real Electron process
      const bobJoined = await bob.eval(
        `
        const res = await window.__e2eMgr.joinGitHubProjectByInvite({
          inviteCode: __ARGS__.inviteCode,
          syncCategories: __ARGS__.categories,
          localPayload: __ARGS__.emptyPayload,
          pullImmediately: true,
        });
        window.__e2eProject = res.project;
        window.__e2ePayload = res.syncResult?.mergedPayload || __ARGS__.emptyPayload;
        return {
          role: res.role,
          clowderRole: res.clowderRole,
          payload: window.__e2ePayload,
        };
        `,
        { inviteCode: addBob.inviteCode, categories: allCategoriesEnabled, emptyPayload },
      );
      assert.equal(bobJoined.role, "write");
      assert.equal(bobJoined.clowderRole, "editor");
      assert.equal(bobJoined.payload.hosts?.[0]?.hostname, SECRETS.hostIp);
      assert.equal(bobJoined.payload.hosts?.[0]?.password, SECRETS.hostPassword);
      assert.equal(bobJoined.payload.keys?.[0]?.privateKey, SECRETS.privateKeyPem);
      assert.equal(bobJoined.payload.notes?.[0]?.content, SECRETS.noteContent);
      assert.equal(bobJoined.payload.snippets?.[0]?.command, SECRETS.snippetCommand);
      assert.equal(bobJoined.payload.portForwardingRules?.[0]?.localPort, 15432);
      assert.equal(bobJoined.payload.knownHosts?.[0]?.hostname, SECRETS.hostIp);
      assert.equal(bobJoined.payload.sftpBookmarks?.[0]?.path, "/var/log/nginx");
      assert.deepEqual(bobJoined.payload.settings?.ai?.commandBlocklist, ["mkfs.", "rm -rf /"]);
      assert.equal(JSON.stringify(bobJoined.payload).includes(SECRETS.aiApiKey), false, "AI API key must NEVER sync to teammates");

      // Carol accepts & decrypts in Carol's separate real Electron process
      const carolJoined = await carol.eval(
        `
        const res = await window.__e2eMgr.joinGitHubProjectByInvite({
          inviteCode: __ARGS__.inviteCode,
          syncCategories: __ARGS__.categories,
          localPayload: __ARGS__.emptyPayload,
          pullImmediately: true,
        });
        window.__e2eProject = res.project;
        window.__e2ePayload = res.syncResult?.mergedPayload || __ARGS__.emptyPayload;
        return {
          role: res.role,
          clowderRole: res.clowderRole,
          hostIp: window.__e2ePayload.hosts?.[0]?.hostname,
          noteContent: window.__e2ePayload.notes?.[0]?.content,
        };
        `,
        { inviteCode: addCarol.inviteCode, categories: allCategoriesEnabled, emptyPayload },
      );
      assert.equal(carolJoined.role, "read");
      assert.equal(carolJoined.clowderRole, "viewer");
      assert.equal(carolJoined.hostIp, SECRETS.hostIp);
      assert.equal(carolJoined.noteContent, SECRETS.noteContent);
    });

    // A5: Editor disables a category locally (notes: false) and syncs -> ZERO tombstones/deletions emitted for notes on GitHub
    await runCheck("A5. Editor disables notes locally (notes: false) & syncs -> zero tombstones/deletions for notes on GitHub", async () => {
      const repoBefore = mockGitHub.getRepo("alice", "clowder-infra-core");
      const noteBlobBefore = repoBefore.files.get(".clowder/items/notes__note-runbook-1.enc");
      assert.ok(noteBlobBefore, "expected remote note blob before bob's sync");

      const bobSyncRes = await bob.eval(`
        const nextCategories = { ...window.__e2eProject.syncCategories, notes: false };
        window.__e2eProject = { ...window.__e2eProject, syncCategories: nextCategories };
        // Remove all local notes AND add a new host to prove enabled categories still push!
        const nextPayload = {
          ...window.__e2ePayload,
          notes: [],
          noteGroups: [],
          hosts: [
            ...(window.__e2ePayload.hosts || []),
            {
              id: "host-bob-edge",
              label: "bob-edge",
              hostname: "10.55.55.55",
              port: 22,
              username: "bob",
              group: "Infra",
              tags: ["edge"],
              os: "linux",
            },
          ],
        };
        const res = await window.__e2eMgr.syncGitHubProject(window.__e2eProject, {
          localPayload: nextPayload,
          syncCategories: nextCategories,
        });
        window.__e2ePayload = res.mergedPayload;
        return {
          status: res.status,
          pushedItems: res.stats.pushedItems,
          pushedTombstones: res.stats.pushedTombstones,
        };
      `);

      assert.equal(bobSyncRes.pushedItems >= 1, true, `bob should push bob-edge host: ${JSON.stringify(bobSyncRes)}`);
      assert.equal(bobSyncRes.pushedTombstones, 0, "disabling notes must emit zero tombstones");

      const repoAfter = mockGitHub.getRepo("alice", "clowder-infra-core");
      assert.ok(repoAfter.files.has(".clowder/items/hosts__host-bob-edge.enc"), "bob-edge host was not uploaded");
      const noteBlobAfter = repoAfter.files.get(".clowder/items/notes__note-runbook-1.enc");
      assert.ok(noteBlobAfter, "remote note was deleted when notes category was disabled!");
      assert.equal(noteBlobAfter.sha, noteBlobBefore.sha, "remote note blob was modified while notes disabled");
      const noteTombstones = [...repoAfter.files.keys()].filter(
        (p) => p.startsWith(".clowder/tombstones/notes__") || p.startsWith(".clowder/tombstones/noteGroups__"),
      );
      assert.deepEqual(noteTombstones, [], `unexpected tombstones emitted for disabled notes: ${noteTombstones.join(", ")}`);
    });

    // A6: Viewer attempts write -> cleanly blocked (403 / read-only mode) without corrupting local vault
    await runCheck("A6. Viewer write blocked cleanly (403 read_only_forbidden + read-only sync mode) without corrupting local vault", async () => {
      // 1. Direct IPC write attempt via Carol's real preload -> mock GitHub returns 403 -> bridge maps to read_only_forbidden
      const directPut = await carol.eval(`
        return await window.netcatty.githubRepo.putFile({
          owner: "alice",
          repo: "clowder-infra-core",
          path: ".clowder/items/hosts__carol-forbidden.enc",
          content: "{}",
          message: "viewer illegal write",
          encoding: "utf8",
        });
      `);
      assert.equal(directPut.ok, false);
      assert.equal(directPut.error.code, "read_only_forbidden");
      assert.equal(directPut.error.status, 403);

      // 2. Full sync round with local viewer edits -> clean read-only mode, 0 GitHub writes, pulls Bob's host without corrupting Carol's vault
      mockGitHub.resetWriteCount("carol");
      const carolSync = await carol.eval(`
        const localWithEdit = {
          ...window.__e2ePayload,
          hosts: [
            ...(window.__e2ePayload.hosts || []),
            {
              id: "host-carol-local-only",
              label: "carol-local-draft",
              hostname: "10.66.66.66",
              port: 22,
              username: "carol",
              group: "Infra",
              tags: [],
              os: "linux",
            },
          ],
        };
        const res1 = await window.__e2eMgr.syncGitHubProject(window.__e2eProject, {
          localPayload: localWithEdit,
          syncCategories: window.__e2eProject.syncCategories,
        });
        // Run a second sync with the same unpushed local edit once remote is already up-to-date
        const res2 = await window.__e2eMgr.syncGitHubProject(window.__e2eProject, {
          localPayload: res1.mergedPayload,
          syncCategories: window.__e2eProject.syncCategories,
        });
        window.__e2ePayload = res2.mergedPayload;
        return {
          round1: {
            status: res1.status,
            readOnly: res1.readOnly,
            role: res1.role,
            blockedLocalChangesCount: res1.blockedLocalChangesCount,
            pushedItems: res1.stats.pushedItems,
            hostIds: (res1.mergedPayload.hosts || []).map((h) => h.id).sort(),
          },
          round2: {
            status: res2.status,
            readOnly: res2.readOnly,
            role: res2.role,
            blockedLocalChangesCount: res2.blockedLocalChangesCount,
            pushedItems: res2.stats.pushedItems,
            hostIds: (res2.mergedPayload.hosts || []).map((h) => h.id).sort(),
          },
        };
      `);

      assert.equal(carolSync.round1.readOnly, true);
      assert.equal(carolSync.round1.role, "read");
      assert.equal(carolSync.round1.status, "pulled", `round1 pulls bob-edge while staying read-only: ${JSON.stringify(carolSync.round1)}`);
      assert.ok(carolSync.round1.blockedLocalChangesCount >= 1, `expected blockedLocalChangesCount >= 1, got ${JSON.stringify(carolSync.round1)}`);
      assert.equal(carolSync.round1.pushedItems, 0);
      assert.equal(carolSync.round2.readOnly, true);
      assert.equal(carolSync.round2.role, "read");
      assert.equal(carolSync.round2.status, "read_only", `round2 with unpushed local draft must report read_only: ${JSON.stringify(carolSync.round2)}`);
      assert.ok(carolSync.round2.blockedLocalChangesCount >= 1, `expected blockedLocalChangesCount >= 1 on round2`);
      assert.equal(carolSync.round2.pushedItems, 0);
      assert.equal(mockGitHub.getWriteCount("carol"), 0, "viewer sync round must emit ZERO GitHub writes");
      assert.ok(carolSync.round2.hostIds.includes("host-prod-1"), "carol lost prod-1");
      assert.ok(carolSync.round2.hostIds.includes("host-bob-edge"), "carol failed to pull bob-edge host in read-only mode");
      assert.ok(carolSync.round2.hostIds.includes("host-carol-local-only"), "carol local draft should stay intact locally without corrupting vault");
    });

    // A7: Lead removes Viewer (carol) -> collaborator removed + key rotated to v2 -> Bob auto-unwraps v2 & reads new host
    //     -> Removed Carol CANNOT decrypt v2 -> Anti-rollback rejects v1!
    await runCheck("A7. Remove carol -> collaborator revoked + rotate v1->v2 -> bob auto-unwraps v2 -> carol blocked -> anti-rollback rejects v1", async () => {
      // Save v1 encrypted envelopes BEFORE rotation to prove anti-rollback rejects v1 afterwards
      const repoPreRotate = mockGitHub.getRepo("alice", "clowder-infra-core");
      const savedV1ItemEnv = JSON.parse(
        Buffer.from(repoPreRotate.files.get(".clowder/items/hosts__host-prod-1.enc").contentBase64, "base64").toString("utf8"),
      );
      const savedV1MetaEnv = JSON.parse(
        Buffer.from(repoPreRotate.files.get(".clowder/meta.enc").contentBase64, "base64").toString("utf8"),
      );
      assert.equal(savedV1ItemEnv.keyVersion, 1);
      assert.equal(savedV1MetaEnv.keyVersion, 1);

      // Lead removes carol -> triggers collaborator removal + key rotation v1 -> v2 + re-encryption
      const removed = await alice.eval(`
        const res = await window.__e2eMgr.manageMembers(window.__e2eProject, { type: "remove", username: "carol" });
        window.__e2eProject = { ...window.__e2eProject, keyVersion: res.newKeyVersion };
        return res;
      `);
      assert.equal(removed.action, "remove");
      assert.equal(removed.username, "carol");
      assert.equal(removed.newKeyVersion, 2);
      assert.ok(removed.reencryptedItemsCount >= 10, `expected >= 10 reencrypted items, got ${removed.reencryptedItemsCount}`);
      assert.ok(Array.isArray(removed.secretsToChange) && removed.secretsToChange.length >= 1, "expected compromised secrets checklist");
      assert.equal(JSON.stringify(removed.secretsToChange).includes(SECRETS.hostPassword), false, "secretsToChange leaked plaintext password");
      assert.equal(JSON.stringify(removed.secretsToChange).includes(SECRETS.privateKeyPem), false, "secretsToChange leaked private key");

      // Verify collaborator removed on GitHub and key wrap only exists for alice & bob at v2
      const repoPostRotate = mockGitHub.getRepo("alice", "clowder-infra-core");
      assert.equal(repoPostRotate.collaborators.has("carol"), false, "carol still listed as GitHub collaborator");
      assert.equal(repoPostRotate.files.has(".clowder/key_wraps/carol.enc"), false, "carol key wrap was not deleted");
      const bobWrapV2 = JSON.parse(
        Buffer.from(repoPostRotate.files.get(".clowder/key_wraps/bob.enc").contentBase64, "base64").toString("utf8"),
      );
      assert.equal(bobWrapV2.keyVersion, 2, `bob wrap not rotated to v2: ${JSON.stringify(bobWrapV2)}`);

      // Alice adds a brand-new v2-only secret host and syncs
      const v2Secret = "POST_ROTATION_V2_HOST_SECRET_888";
      const v2Ip = "10.200.200.200";
      await alice.eval(
        `
        const nextPayload = {
          ...window.__e2ePayload,
          hosts: [
            ...(window.__e2ePayload.hosts || []),
            {
              id: "host-v2-secret",
              label: "v2-rotated-db",
              hostname: __ARGS__.v2Ip,
              port: 22,
              username: "dbadmin",
              password: __ARGS__.v2Secret,
              group: "Infra",
              tags: ["v2"],
              os: "linux",
            },
          ],
        };
        const syncRes = await window.__e2eMgr.syncGitHubProject(window.__e2eProject, {
          localPayload: nextPayload,
          syncCategories: window.__e2eProject.syncCategories,
        });
        window.__e2ePayload = syncRes.mergedPayload;
        return { keyVersion: syncRes.keyVersion, pushed: syncRes.stats.pushedItems };
        `,
        { v2Ip, v2Secret },
      );

      // Verify raw v2 item on server is encrypted at keyVersion 2 with ZERO plaintext
      const v2RawBlob = repoPostRotate.files.get(".clowder/items/hosts__host-v2-secret.enc");
      assert.ok(v2RawBlob, "v2 host blob missing on GitHub");
      const v2Envelope = JSON.parse(Buffer.from(v2RawBlob.contentBase64, "base64").toString("utf8"));
      assert.equal(v2Envelope.keyVersion, 2);
      assert.equal(mockGitHub.dumpAllStoredRawText().includes(v2Secret), false, "v2 secret leaked on GitHub");
      assert.equal(mockGitHub.dumpAllStoredRawText().includes(v2Ip), false, "v2 IP leaked on GitHub");

      // Bob syncs in Bob's real Electron process -> auto-unwraps v2 key & decrypts v2 host!
      const bobAfterRotate = await bob.eval(`
        const res = await window.__e2eMgr.syncGitHubProject(window.__e2eProject, {
          localPayload: window.__e2ePayload,
          syncCategories: window.__e2eProject.syncCategories,
        });
        window.__e2eProject = { ...window.__e2eProject, keyVersion: res.keyVersion };
        window.__e2ePayload = res.mergedPayload;
        const pin = await window.netcatty.githubRepo.getPins({ projectId: window.__e2eProject.projectId });
        const v2Host = (res.mergedPayload.hosts || []).find((h) => h.id === "host-v2-secret");
        return {
          keyVersion: res.keyVersion,
          pinnedKeyVersion: pin.ok ? pin.pin?.keyVersion : null,
          v2Host,
        };
      `);
      assert.equal(bobAfterRotate.keyVersion, 2);
      assert.equal(bobAfterRotate.pinnedKeyVersion, 2);
      assert.equal(bobAfterRotate.v2Host?.hostname, v2Ip);
      assert.equal(bobAfterRotate.v2Host?.password, v2Secret);

      // Removed Viewer (carol):
      // 1. GitHub API denies access
      const carolRepoAccess = await carol.eval(`
        return await window.netcatty.githubRepo.getRepoInfo({ owner: "alice", repo: "clowder-infra-core" });
      `);
      assert.equal(carolRepoAccess.ok, false);
      assert.ok(["not_found", "forbidden"].includes(carolRepoAccess.error.code), JSON.stringify(carolRepoAccess));

      // 2. Even if handed the raw v2 encrypted item envelope directly, Carol CANNOT decrypt v2!
      const carolDecryptV2 = await carol.eval(
        `return await window.netcatty.githubRepo.decryptItem({ projectId: __ARGS__.projectId, envelope: __ARGS__.envelope });`,
        { projectId: aliceProject.projectId, envelope: v2Envelope },
      );
      assert.equal(carolDecryptV2.ok, false, "removed viewer MUST NOT decrypt v2 items");
      assert.ok(["key_missing", "decrypt_failed"].includes(carolDecryptV2.error.code), JSON.stringify(carolDecryptV2));

      // Anti-rollback rejects v1 on both Bob and Alice (pinned at v2)!
      for (const [label, profile] of [["bob", bob], ["alice", alice]]) {
        const antiRollback = await profile.eval(
          `
          const pinCheck = await window.netcatty.githubRepo.verifyPin({
            projectId: __ARGS__.projectId,
            keyVersion: 1,
          });
          const itemRollback = await window.netcatty.githubRepo.decryptItem({
            projectId: __ARGS__.projectId,
            envelope: __ARGS__.v1Item,
          });
          const metaRollback = await window.netcatty.githubRepo.decryptMeta({
            projectId: __ARGS__.projectId,
            envelope: __ARGS__.v1Meta,
          });
          return { pinCheck, itemRollback, metaRollback };
          `,
          { projectId: aliceProject.projectId, v1Item: savedV1ItemEnv, v1Meta: savedV1MetaEnv },
        );
        assert.equal(antiRollback.pinCheck.ok, true, `${label} verifyPin failed`);
        assert.equal(antiRollback.pinCheck.status, "project_key_rollback", `${label}: ${JSON.stringify(antiRollback.pinCheck)}`);
        assert.equal(antiRollback.pinCheck.pinnedKeyVersion, 2);
        assert.equal(antiRollback.itemRollback.ok, false, `${label} decryptItem accepted rolled-back v1 item!`);
        assert.equal(antiRollback.itemRollback.error.code, "project_key_rollback", `${label}: ${JSON.stringify(antiRollback.itemRollback)}`);
        assert.equal(antiRollback.metaRollback.ok, false, `${label} decryptMeta accepted rolled-back v1 meta!`);
        assert.equal(antiRollback.metaRollback.error.code, "project_key_rollback", `${label}: ${JSON.stringify(antiRollback.metaRollback)}`);
      }
    });

    // A8: Fine-grained PAT sign-in (via CLOWDER_GITHUB_API_BASE_URL env) + existing private repo lookup
    const dave = await launchProfile("dave");
    await runCheck("A8. Fine-grained PAT signInWithToken (env API base, safeStorage encrypted) + existing-repo getRepoInfo", async () => {
      const daveInfo = await dave.info();
      assert.ok(daveInfo.userData.startsWith(tmpRoot), `dave userData leaked outside tmpRoot: ${daveInfo.userData}`);
      assert.ok(daveInfo.home.startsWith(tmpRoot), `dave HOME leaked outside tmpRoot: ${daveInfo.home}`);
      assert.equal(daveInfo.safeStorageAvailable, true, "dave safeStorage unavailable");

      const patToken = `github_pat_e2e_dave_${crypto.randomBytes(12).toString("hex")}`;
      mockGitHub.registerPatToken(patToken, "dave");
      mockGitHub.seedExistingPrivateRepo({
        owner: "dave",
        repo: "clowder-pat-existing",
        description: "Pre-created private repo for Fine-grained PAT E2E",
      });

      // Invalid PAT must fail cleanly without persisting authentication
      const badSignIn = await dave.eval(
        `return await window.netcatty.githubRepo.signInWithToken({ token: __ARGS__.badToken });`,
        { badToken: "github_pat_e2e_invalid_0000" },
      );
      assert.equal(badSignIn.ok, false, `expected invalid PAT to fail: ${JSON.stringify(badSignIn)}`);
      assert.equal(badSignIn.error?.code, "auth_expired");
      const statusBefore = await dave.eval(`return await window.netcatty.githubRepo.getAuthStatus();`);
      assert.equal(statusBefore.ok, true);
      assert.equal(statusBefore.authenticated, false);

      // Valid Fine-grained PAT authenticates via env-configured CLOWDER_GITHUB_API_BASE_URL (no input.apiBaseUrl)
      const signInRes = await dave.eval(
        `return await window.netcatty.githubRepo.signInWithToken({ token: __ARGS__.patToken });`,
        { patToken },
      );
      assert.equal(signInRes.ok, true, `signInWithToken failed: ${JSON.stringify(signInRes)}`);
      assert.equal(signInRes.authMethod, "pat");
      assert.equal(signInRes.account?.login, "dave");

      const status = await dave.eval(`return await window.netcatty.githubRepo.getAuthStatus();`);
      assert.equal(status.ok, true, `getAuthStatus failed: ${JSON.stringify(status)}`);
      assert.equal(status.authenticated, true);
      assert.equal(status.authMethod, "pat");
      assert.equal(status.account?.login, "dave");

      // Inspect raw disk files inside dave's isolated userData (zero plaintext PAT leakage)
      const tokenFile = path.join(dave.userDataDir, "clowder_github_token_v1");
      const metaFile = path.join(dave.userDataDir, "clowder_github_account_v1.json");
      assert.ok(fs.existsSync(tokenFile), "dave missing encrypted PAT file");
      assert.ok(fs.existsSync(metaFile), "dave missing account meta file");
      const rawTokenDisk = fs.readFileSync(tokenFile, "utf8");
      const rawTokenDecoded = Buffer.from(rawTokenDisk.trim(), "base64").toString("utf8");
      assert.equal(rawTokenDisk.includes("github_pat_e2e_"), false, "dave token file contains plaintext PAT");
      assert.equal(rawTokenDecoded.includes("github_pat_e2e_"), false, "dave decoded token blob contains plaintext PAT");
      const rawMetaDisk = fs.readFileSync(metaFile, "utf8");
      assert.equal(rawMetaDisk.includes("github_pat_e2e_"), false, "dave account meta leaked PAT");

      // Existing-repo lookup succeeds with PAT credentials
      const repoInfo = await dave.eval(
        `return await window.netcatty.githubRepo.getRepoInfo({ owner: "dave", repo: "clowder-pat-existing" });`,
      );
      assert.equal(repoInfo.ok, true, `getRepoInfo failed: ${JSON.stringify(repoInfo)}`);
      assert.equal(repoInfo.repo?.owner, "dave");
      assert.equal(repoInfo.repo?.repo, "clowder-pat-existing");
      assert.equal(repoInfo.repo?.private, true);
      assert.equal(repoInfo.repo?.role, "admin");
      assert.equal(repoInfo.repo?.defaultBranch, "main");

      const metaProbe = await dave.eval(
        `return await window.netcatty.githubRepo.getFile({ owner: "dave", repo: "clowder-pat-existing", path: ".clowder/meta.enc", ref: "main" });`,
      );
      assert.equal(metaProbe.ok, true, `existing-repo meta probe failed: ${JSON.stringify(metaProbe)}`);
      assert.equal(metaProbe.exists, false);
    });

    // Verify zero uncaught console/page errors across alice, bob, carol, dave
    await runCheck("A9. Zero uncaught renderer console/page errors across alice, bob, carol, dave Electron profiles", async () => {
      for (const p of [alice, bob, carol, dave]) {
        const errs = await p.getErrors();
        assert.deepEqual(errs, [], `${p.name} reported uncaught errors: ${JSON.stringify(errs)}`);
      }
    });

    // Close Scenario A profiles cleanly before launching Scenario B UI smoke profile
    for (const p of [alice, bob, carol, dave]) {
      await p.close();
    }
    }

    // =========================================================================
    // SCENARIO B: Preload Contract + 3-Tier SyncSetupWizard + TeamSyncButton + Legacy Bucket G1
    // =========================================================================
    if (runB) {
    console.log("\n--- Scenario B: Legacy Bucket G1 Regression + Cat Button & 3-Tier SyncSetupWizard UI Smoke ---");

    const uiProfile = await launchProfile("ui-smoke");

    // B1: Verify preload exposes exact 30 githubRepo methods, 6 vpsDeploy methods, and clowderServer methods
    await runCheck("B1. Preload exposes window.netcatty.githubRepo (30 methods), vpsDeploy (6 methods), & clowderServer*", async () => {
      const apiSurface = await uiProfile.eval(`
        const gh = window.netcatty?.githubRepo;
        const vps = window.netcatty?.vpsDeploy;
        const ghKeys = gh ? Object.keys(gh).filter((k) => typeof gh[k] === "function") : [];
        const vpsKeys = vps ? Object.keys(vps).filter((k) => typeof vps[k] === "function") : [];
        const srvKeys = window.netcatty
          ? Object.keys(window.netcatty).filter((k) => k.startsWith("clowderServer") && typeof window.netcatty[k] === "function")
          : [];
        return { ghKeys, vpsKeys, srvCount: srvKeys.length };
      `);

      assert.equal(apiSurface.ghKeys.length, 30, `expected 30 githubRepo methods, got ${apiSurface.ghKeys.length}: ${apiSurface.ghKeys.join(", ")}`);
      assert.deepEqual([...apiSurface.ghKeys].sort(), [...EXPECTED_GITHUB_REPO_METHODS].sort());

      assert.equal(apiSurface.vpsKeys.length, 6, `expected 6 vpsDeploy methods, got ${apiSurface.vpsKeys.length}: ${apiSurface.vpsKeys.join(", ")}`);
      assert.deepEqual([...apiSurface.vpsKeys].sort(), [...EXPECTED_VPS_DEPLOY_METHODS].sort());

      assert.ok(apiSurface.srvCount >= 20, `expected >= 20 clowderServer preload methods, got ${apiSurface.srvCount}`);
    });

    // B2: Main window TeamSyncButton (cat button) opens in-window Settings directly to Sync->Projects 3-tier wizard
    await runCheck("B2. Built dist/index.html opens in-window Settings on TeamSyncButton & toggles cleanly", async () => {
      const catCheck = await uiProfile.eval(`
        const waitForSelector = async (sel, maxMs = 15000) => {
          const deadline = Date.now() + maxMs;
          while (Date.now() < deadline) {
            const el = document.querySelector(sel);
            if (el) return el;
            await new Promise((r) => setTimeout(r, 50));
          }
          return null;
        };
        const btn = await waitForSelector('button[data-clowder-team-button="true"]');
        if (!btn) return { found: false };
        const beforeConfigured = btn.getAttribute("data-configured");
        const beforeState = btn.getAttribute("data-state");
        btn.click();
        const embeddedRoot = await waitForSelector('[data-in-window-settings="true"]');
        const wizard = await waitForSelector('[data-sync-setup-wizard="true"]');
        const closeBtn = embeddedRoot?.querySelector('[data-settings-close="true"]') || null;
        const tiers = wizard
          ? Array.from(wizard.querySelectorAll("[data-sync-tier]")).map((el) => el.getAttribute("data-sync-tier"))
          : [];
        const openAfterCat = Boolean(embeddedRoot);
        closeBtn?.click();
        await new Promise((r) => setTimeout(r, 100));
        const closedAfterX = !document.querySelector('[data-in-window-settings="true"]');

        const gearBtn = document.querySelector('button[data-clowder-settings-button="true"]');
        gearBtn?.click();
        const reopenedByGear = Boolean(await waitForSelector('[data-in-window-settings="true"]'));
        const gearActiveState = gearBtn?.getAttribute("data-state");
        document.querySelector('[data-tab-id="vault"]')?.click();
        await new Promise((r) => setTimeout(r, 100));
        const closedAfterTabClick = !document.querySelector('[data-in-window-settings="true"]');

        return {
          found: true,
          beforeConfigured,
          beforeState,
          openAfterCat,
          hasWizard: Boolean(wizard),
          tiers,
          hasCloseBtn: Boolean(closeBtn),
          closedAfterX,
          reopenedByGear,
          gearActiveState,
          closedAfterTabClick,
        };
      `);
      assert.equal(catCheck.found, true, "TeamSyncButton did not render in built dist/index.html");
      assert.equal(catCheck.beforeConfigured, "false");
      assert.equal(catCheck.beforeState, "idle");
      assert.equal(catCheck.openAfterCat, true, "Clicking TeamSyncButton did not open in-window Settings");
      assert.equal(catCheck.hasWizard, true, "In-window Settings did not jump to 3-tier SyncSetupWizard");
      assert.deepEqual(catCheck.tiers, ["github_repo", "server", "bucket"], "In-window 3-tier order mismatch");
      assert.equal(catCheck.hasCloseBtn, true, "In-window Settings Close button missing");
      assert.equal(catCheck.closedAfterX, true, "In-window Settings Close button did not close Settings");
      assert.equal(catCheck.reopenedByGear, true, "TopTabs gear button did not open in-window Settings");
      assert.equal(catCheck.gearActiveState, "active", "TopTabs gear button did not show active state");
      assert.equal(catCheck.closedAfterTabClick, true, "Clicking active Vaults tab did not close in-window Settings");
    });

    // B3: Standalone #/settings route still renders 3-tier SyncSetupWizard (backward compatibility)
    await runCheck("B3. Settings window renders 3-tier SyncSetupWizard (GitHub #1, VPS SSH #2, Other Clouds #3 collapsed)", async () => {
      await uiProfile.eval(`
        localStorage.setItem(
          "clowder_pending_settings_focus_v1",
          JSON.stringify({ target: { tab: "sync", syncSubTab: "team", anchorId: "sync-team" }, at: Date.now() }),
        );
        return true;
      `);
      await uiProfile.openWindow("settings", "#/settings");
      const wizardCheck = await uiProfile.eval(
        `
        const waitForSelector = async (sel, maxMs = 15000) => {
          const deadline = Date.now() + maxMs;
          while (Date.now() < deadline) {
            const el = document.querySelector(sel);
            if (el) return el;
            await new Promise((r) => setTimeout(r, 50));
          }
          return null;
        };
        const wizard = await waitForSelector('[data-sync-setup-wizard="true"]');
        if (!wizard) {
          return { found: false, bodyText: document.body.innerText.slice(0, 400) };
        }
        const tiers = Array.from(wizard.querySelectorAll("[data-sync-tier]")).map((el) => el.getAttribute("data-sync-tier"));
        const bucketToggle = wizard.querySelector('[data-sync-tier-toggle="bucket"]');
        const bucketContent = wizard.querySelector('[data-sync-tier-content="bucket"]');
        const collapsedBefore = {
          ariaExpanded: bucketToggle?.getAttribute("aria-expanded"),
          dataState: bucketContent?.getAttribute("data-state"),
          hidden: bucketContent?.hasAttribute("hidden"),
        };
        bucketToggle?.click();
        await new Promise((r) => setTimeout(r, 100));
        const expandedAfter = {
          ariaExpanded: bucketToggle?.getAttribute("aria-expanded"),
          dataState: bucketContent?.getAttribute("data-state"),
          hidden: bucketContent?.hasAttribute("hidden"),
        };
        return {
          found: true,
          tiers,
          collapsedBefore,
          expandedAfter,
          hasDeployVpsBtn: Boolean(wizard.querySelector('[data-sync-action="deploy-vps"]')),
        };
        `,
        null,
        "settings",
      );

      assert.equal(wizardCheck.found, true, `SyncSetupWizard did not render: ${JSON.stringify(wizardCheck)}`);
      assert.deepEqual(wizardCheck.tiers, ["github_repo", "server", "bucket"], "3-tier priority order mismatch");
      assert.equal(wizardCheck.hasDeployVpsBtn, true, "Tier #2 VPS deploy button missing");
      assert.equal(wizardCheck.collapsedBefore.ariaExpanded, "false", "Tier #3 Other Clouds must start collapsed");
      assert.equal(wizardCheck.collapsedBefore.dataState, "closed");
      assert.equal(wizardCheck.collapsedBefore.hidden, true);
      assert.equal(wizardCheck.expandedAfter.ariaExpanded, "true", "Tier #3 Other Clouds did not expand on click");
      assert.equal(wizardCheck.expandedAfter.dataState, "open");
      assert.equal(wizardCheck.expandedAfter.hidden, false);
    });

    // B4: Legacy Bucket G1 Regression — existing legacy Freedom/bucket config stays visible & functional
    await runCheck("B4. Legacy Bucket G1 regression — bucket config reflects in TeamSyncButton & ProjectsTab card", async () => {
      await uiProfile.eval(`
        localStorage.setItem("netcatty_team_sync_config_v1", JSON.stringify({ groupPath: "LegacyOps", joinDisabled: false }));
        window.dispatchEvent(new CustomEvent("netcatty:local-storage-adapter-changed", { detail: { key: "netcatty_team_sync_config_v1" } }));
        return true;
      `, null, "main");

      const catLegacy = await uiProfile.eval(`
        await new Promise((r) => setTimeout(r, 120));
        const btn = document.querySelector('button[data-clowder-team-button="true"]');
        return {
          configured: btn?.getAttribute("data-configured"),
          providers: btn?.getAttribute("data-provider-kinds"),
        };
      `, null, "main");
      assert.equal(catLegacy.configured, "true", `Legacy bucket not detected by TeamSyncButton: ${JSON.stringify(catLegacy)}`);
      assert.equal(catLegacy.providers, "bucket");

      // The already-open Settings window receives the cross-window storage event live on Sync -> Projects
      const legacyCard = await uiProfile.eval(`
        const waitForSelector = async (sel, maxMs = 10000) => {
          const deadline = Date.now() + maxMs;
          while (Date.now() < deadline) {
            const el = document.querySelector(sel);
            if (el) return el;
            await new Promise((r) => setTimeout(r, 50));
          }
          return null;
        };
        const card = await waitForSelector('[data-project-type="bucket"]');
        const wizard = document.querySelector('[data-sync-setup-wizard="true"]');
        return {
          hasBucketCard: Boolean(card),
          cardText: card?.textContent || "",
          hasWizard: Boolean(wizard),
        };
      `, null, "settings");
      assert.equal(legacyCard.hasBucketCard, true, "Legacy bucket project card missing in ProjectsTab");
      assert.ok(legacyCard.cardText.includes("LegacyOps"), `Legacy group missing on card: ${legacyCard.cardText}`);
      assert.equal(legacyCard.hasWizard, true, "3-tier wizard should still render cleanly alongside legacy project");
    });

    // B5: Zero uncaught console/page errors across Scenario B main + settings windows
    await runCheck("B5. Zero uncaught console/page/load errors across Scenario B main & settings Electron windows", async () => {
      const errs = await uiProfile.getErrors();
      assert.deepEqual(errs, [], `Scenario B uncaught renderer errors: ${JSON.stringify(errs)}`);
    });
    }

    console.log(`\nALL ELECTRON E2E CHECKS PASSED (${passed}/${passed + failed}).`);
  } finally {
    for (const p of liveProfiles) {
      await p.close().catch(() => {});
    }
    weston?.stop();
    await mockGitHub.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// Entrypoint dispatch
if (process.versions.electron) {
  runElectronWorker().catch((err) => {
    console.error("[Electron E2E Worker Fatal]", err);
    process.exit(1);
  });
} else {
  runOrchestrator().catch((err) => {
    console.error("\nELECTRON E2E SUITE FAILED:", err?.message || err);
    process.exit(1);
  });
}
