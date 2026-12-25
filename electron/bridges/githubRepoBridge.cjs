"use strict";

/**
 * IPC bridge for Clowder GitHub Private Repo E2E Sync (`clowder:githubRepo:*`).
 *
 * Strictly aligned with `types/global/netcatty-bridge-github-repo.d.ts`:
 * - OAuth tokens stay strictly in the main process (safeStorage via tokenStore).
 * - App Lock blocks all handlers while locked (`app_locked`).
 * - Delegates E2E crypto and pin verification cleanly to optional ./githubRepo/crypto.cjs
 *   and ./githubRepo/pins.cjs (owned by @gh-crypto-engine).
 * - Every IPC response follows `GitHubRepoResult<T>`:
 *     `{ ok: true, ... }` or `{ ok: false, error: { code, message?, status?, retryAfter?, rateLimitResetAt? } }`.
 */

const deviceAuth = require("./githubRepo/deviceAuth.cjs");
const { createTokenStore } = require("./githubRepo/tokenStore.cjs");
const { createGitHubApiClient } = require("./githubRepo/apiClient.cjs");
const { createCryptoSession } = require("./githubRepo/cryptoSession.cjs");

const CHANNEL = "clowder:githubRepo:";
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

class BridgeInputError extends Error {
  constructor(code = "bad_input", message) {
    super(message || code);
    this.name = "BridgeInputError";
    this.code = code;
  }
}

function tryLoadOptional(modulePath) {
  try {
    return require(modulePath);
  } catch (err) {
    if (err?.code === "MODULE_NOT_FOUND") return null;
    throw err;
  }
}

function fail(err) {
  const code = typeof err?.code === "string" && CODE_RE.test(err.code) ? err.code : "unknown";
  const error = { code };
  if (typeof err?.message === "string" && err.message && err.message !== code) {
    error.message = err.message.slice(0, 300);
  }
  if (Number.isInteger(err?.status) && err.status > 0) error.status = err.status;
  if (Number.isFinite(err?.retryAfter)) error.retryAfter = err.retryAfter;
  const resetAt = Number.isFinite(err?.rateLimitResetAt) ? err.rateLimitResetAt : err?.rateLimit?.resetAt;
  if (Number.isFinite(resetAt)) error.rateLimitResetAt = resetAt;
  return { ok: false, error };
}

function requireString(input, key, { max = 1024 } = {}) {
  const val = input?.[key];
  if (typeof val !== "string" || !val.trim() || val.length > max) {
    throw new BridgeInputError("bad_input", `invalid ${key}`);
  }
  return val.trim();
}

function registerHandlers(
  ipcMain,
  {
    app,
    safeStorage,
    electronModule,
    getAppLockController,
    fetchImpl,
    oauthBaseUrl,
    apiBaseUrl,
    clientId,
    sleepImpl,
    cryptoModule,
    pinsModule,
  } = {},
) {
  const effectiveApp = app || electronModule?.app;
  const effectiveSafeStorage = safeStorage || electronModule?.safeStorage;
  const effectiveFetch =
    fetchImpl ||
    (electronModule?.net?.fetch ? electronModule.net.fetch.bind(electronModule.net) : globalThis.fetch);
  const userDataDir = effectiveApp.getPath("userData");
  const tokenStore = createTokenStore({ dir: userDataDir, safeStorage: effectiveSafeStorage });
  const cryptoMod = cryptoModule !== undefined ? cryptoModule : tryLoadOptional("./githubRepo/crypto.cjs");
  const pinsMod = pinsModule !== undefined ? pinsModule : tryLoadOptional("./githubRepo/pins.cjs");
  const pinsStore =
    pinsMod && typeof pinsMod.createGitHubPinStore === "function"
      ? pinsMod.createGitHubPinStore({ dir: userDataDir })
      : pinsMod && typeof pinsMod.createPinStore === "function"
        ? pinsMod.createPinStore({ dir: userDataDir })
        : pinsMod && typeof pinsMod.createPinsStore === "function"
          ? pinsMod.createPinsStore({ dir: userDataDir })
          : pinsMod;

  const activePolls = new Map();
  const pollIntervals = new Map();
  const locked = () => getAppLockController?.()?.getRuntimeState?.()?.locked === true;

  const apiClient = createGitHubApiClient({
    getToken: () => {
      const loaded = tokenStore.loadToken();
      return loaded?.accessToken || null;
    },
    apiBaseUrl,
    fetchImpl: effectiveFetch,
    onUnauthorized: () => {
      try {
        tokenStore.markNeedsReauth();
      } catch {
        // ignore store write issues during 401 handling
      }
    },
  });

  // Real crypto.cjs exposes stateless primitives (`initProjectCrypto`, `generateIdentityKeyPair`, ...);
  // wrap them with safeStorage-backed `cryptoSession` while preserving custom mock injection in tests.
  const useCryptoSession = Boolean(
    cryptoMod &&
    typeof cryptoMod.initProjectCrypto === "function" &&
    typeof cryptoMod.generateIdentityKeyPair === "function",
  );
  const cryptoSession = useCryptoSession
    ? createCryptoSession({
        dir: userDataDir,
        safeStorage: effectiveSafeStorage,
        cryptoMod,
        pinsStore,
        apiClient,
        getAccount: () => tokenStore.getStatus().account,
      })
    : null;

  const handle = (name, fn) => {
    ipcMain.handle(CHANNEL + name, async (_event, input) => {
      try {
        if (locked()) return fail({ code: "app_locked" });
        return await fn(input ?? {});
      } catch (err) {
        return fail(err);
      }
    });
  };

  function cancelAllPolls() {
    for (const controller of activePolls.values()) {
      controller.abort();
    }
    activePolls.clear();
    pollIntervals.clear();
  }

  function cryptoContext() {
    return {
      apiClient,
      pinsStore,
      userDataDir,
      safeStorage: effectiveSafeStorage,
      getAccount: () => tokenStore.getStatus().account,
    };
  }

  function requireCryptoFn(fnName) {
    if (!cryptoMod || typeof cryptoMod[fnName] !== "function") {
      throw new BridgeInputError("bridge_unavailable", `GitHub repo crypto handler ${fnName} is not available`);
    }
    return cryptoMod[fnName];
  }

  function requirePinsFn(fnNames) {
    if (!pinsStore) {
      throw new BridgeInputError("bridge_unavailable", "GitHub repo pin store is not available");
    }
    for (const name of fnNames) {
      if (typeof pinsStore[name] === "function") return pinsStore[name].bind(pinsStore);
    }
    throw new BridgeInputError("bridge_unavailable", `GitHub repo pin handler ${fnNames[0]} is not available`);
  }

  // --- Device Flow OAuth ---

  handle("startDeviceAuth", async (input) => {
    // Fail fast on Linux without Secret Service before sending the user through GitHub OAuth.
    tokenStore.ready();
    const flow = await deviceAuth.startDeviceAuth({
      clientId: input?.clientId || clientId,
      scope: input?.scope,
      oauthBaseUrl: input?.oauthBaseUrl || oauthBaseUrl,
      fetchImpl: effectiveFetch,
    });
    if (pollIntervals.size >= 64) {
      const oldestKey = pollIntervals.keys().next().value;
      if (oldestKey !== undefined) pollIntervals.delete(oldestKey);
    }
    pollIntervals.set(flow.pollId, flow.interval);
    pollIntervals.set(flow.deviceCode, flow.interval);
    return {
      ok: true,
      deviceCode: flow.deviceCode,
      userCode: flow.userCode,
      verificationUri: flow.verificationUri,
      ...(flow.verificationUriComplete ? { verificationUriComplete: flow.verificationUriComplete } : {}),
      expiresAt: flow.expiresAt,
      interval: flow.interval,
      pollId: flow.pollId,
    };
  });

  handle("pollDeviceAuth", async (input) => {
    const deviceCode = requireString(input, "deviceCode", { max: 512 });
    const pollKey = typeof input?.pollId === "string" && input.pollId ? input.pollId : deviceCode;
    const knownInterval =
      input?.interval ??
      pollIntervals.get(pollKey) ??
      pollIntervals.get(deviceCode) ??
      5;
    const controller = new AbortController();
    activePolls.set(pollKey, controller);

    try {
      const pollFn = input?.wait === true ? deviceAuth.pollDeviceAuthUntilComplete : deviceAuth.pollDeviceAuthOnce;
      let result;
      try {
        result = await pollFn({
          deviceCode,
          clientId: input?.clientId || clientId,
          interval: knownInterval,
          expiresAt: input?.expiresAt,
          maxAttempts: input?.maxAttempts,
          oauthBaseUrl: input?.oauthBaseUrl || oauthBaseUrl,
          fetchImpl: effectiveFetch,
          signal: controller.signal,
          sleepImpl,
        });
      } catch (err) {
        pollIntervals.delete(pollKey);
        pollIntervals.delete(deviceCode);
        if (err?.code === "expired_token") return { ok: true, status: "expired" };
        if (err?.code === "access_denied") return { ok: true, status: "denied" };
        if (err?.code === "cancelled") return { ok: true, status: "cancelled" };
        throw err;
      }

      if (result.status !== "authorized") {
        pollIntervals.set(pollKey, result.interval);
        pollIntervals.set(deviceCode, result.interval);
        return { ok: true, status: result.status, interval: result.interval };
      }

      pollIntervals.delete(pollKey);
      pollIntervals.delete(deviceCode);

      // Fetch viewer profile with the new token and store token encrypted in main process only.
      const tempClient = createGitHubApiClient({
        token: result.accessToken,
        apiBaseUrl: input?.apiBaseUrl || apiBaseUrl,
        fetchImpl: effectiveFetch,
      });
      const account = await tempClient.getViewer();
      const saved = tokenStore.save({
        accessToken: result.accessToken,
        tokenType: result.tokenType,
        scope: result.scope,
        account,
      });

      return {
        ok: true,
        status: "authorized",
        account: saved.account,
      };
    } finally {
      if (activePolls.get(pollKey) === controller) activePolls.delete(pollKey);
    }
  });

  handle("cancelDeviceAuth", async (input) => {
    const pollKey = input?.pollId || input?.deviceCode;
    if (typeof pollKey === "string" && activePolls.has(pollKey)) {
      const controller = activePolls.get(pollKey);
      activePolls.delete(pollKey);
      controller.abort();
      return { ok: true, cancelled: true };
    }
    if (!pollKey) {
      cancelAllPolls();
      return { ok: true, cancelled: true };
    }
    return { ok: true, cancelled: false };
  });

  handle("signInWithToken", async (input) => {
    tokenStore.ready();
    const token = requireString(input, "token", { max: 512 });
    if (/\s/.test(token)) {
      throw new BridgeInputError("bad_input", "GitHub personal access token must not contain whitespace");
    }
    const tempClient = createGitHubApiClient({
      token,
      apiBaseUrl: input?.apiBaseUrl || apiBaseUrl,
      fetchImpl: effectiveFetch,
    });
    const account = await tempClient.getViewer();
    const saved = tokenStore.save({
      accessToken: token,
      tokenType: "bearer",
      scope: "pat",
      authMethod: "pat",
      account,
    });
    return {
      ok: true,
      account: saved.account,
      authMethod: "pat",
    };
  });

  handle("getAuthStatus", async () => {
    const status = tokenStore.getStatus();
    return {
      ok: true,
      authenticated: status.authenticated,
      account: status.account,
      scopes: status.scopes,
      ...(status.authenticated && status.authMethod ? { authMethod: status.authMethod } : {}),
      storageBackend: status.storageBackend,
    };
  });

  handle("signOut", async () => {
    cancelAllPolls();
    tokenStore.clear();
    return { ok: true, signedOut: true };
  });

  // --- Repository management ---

  handle("createPrivateRepo", async (input) => {
    const name = requireString(input, "name", { max: 100 });
    const repo = await apiClient.createPrivateRepo({
      name,
      description: typeof input?.description === "string" ? input.description : "",
      org: typeof input?.org === "string" && input.org.trim() ? input.org.trim() : undefined,
      autoInit: input?.autoInit !== false,
      autoRenameOnCollision: input?.autoRenameOnCollision === true,
    });
    return { ok: true, repo };
  });

  handle("ensurePersonalRepo", async (input) => {
    const rawName = typeof input?.repoName === "string" && input.repoName.trim()
      ? input.repoName.trim()
      : typeof input?.name === "string" && input.name.trim()
        ? input.name.trim()
        : undefined;
    const { repo, created } = await apiClient.ensurePersonalRepo({
      ...(rawName ? { repoName: rawName } : {}),
      ...(typeof input?.description === "string" ? { description: input.description } : {}),
    });
    return { ok: true, repo, created };
  });

  handle("listRepos", async (input) => {
    const { repos, hasMore } = await apiClient.listRepos({
      page: input?.page,
      perPage: input?.perPage,
      affiliation: input?.affiliation,
      onlyClowder: input?.onlyClowder === true,
    });
    return { ok: true, repos, hasMore };
  });

  handle("getRepoInfo", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repoName = requireString(input, "repo", { max: 100 });
    const repo = await apiClient.getRepoInfo(owner, repoName);
    return { ok: true, repo };
  });

  // --- Git Tree / Contents CAS / Commits ---

  handle("getTree", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const branch = typeof input?.branch === "string" && input.branch.trim() ? input.branch.trim() : "main";
    const tree = await apiClient.getTree(owner, repo, branch, {
      recursive: input?.recursive !== false,
    });
    return {
      ok: true,
      commitSha: tree.commitSha,
      treeSha: tree.treeSha,
      branch: tree.branch,
      truncated: tree.truncated,
      entries: tree.entries,
    };
  });

  handle("getFile", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const filePath = requireString(input, "path", { max: 1024 });
    const ref = typeof input?.ref === "string" && input.ref.trim() ? input.ref.trim() : undefined;
    const file = await apiClient.getFile(owner, repo, filePath, ref, { allowMissing: true });
    if (!file.exists) {
      return { ok: true, exists: false, path: file.path };
    }
    return {
      ok: true,
      exists: true,
      path: file.path,
      sha: file.sha,
      content: file.content,
      encoding: file.encoding,
      size: file.size,
    };
  });

  handle("putFile", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const filePath = requireString(input, "path", { max: 1024 });
    const message = requireString(input, "message", { max: 512 });

    let content;
    let encoding;
    if (typeof input?.content === "string") {
      content = input.content;
      encoding = input?.encoding === "base64" ? "base64" : "utf8";
    } else if (typeof input?.contentBase64 === "string") {
      content = input.contentBase64;
      encoding = "base64";
    } else {
      throw new BridgeInputError("bad_input", "content must be a string");
    }

    const sha = typeof input?.sha === "string" && input.sha.trim() ? input.sha.trim() : undefined;
    const branch = typeof input?.branch === "string" && input.branch.trim() ? input.branch.trim() : undefined;
    const result = await apiClient.putFile(owner, repo, filePath, content, message, sha, { branch, encoding });
    return { ok: true, path: result.path, sha: result.sha, commitSha: result.commitSha };
  });

  handle("deleteFile", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const filePath = requireString(input, "path", { max: 1024 });
    const message = requireString(input, "message", { max: 512 });
    const sha = requireString(input, "sha", { max: 64 });
    const branch = typeof input?.branch === "string" && input.branch.trim() ? input.branch.trim() : undefined;
    const result = await apiClient.deleteFile(owner, repo, filePath, message, sha, { branch });
    return { ok: true, path: result.path, commitSha: result.commitSha };
  });

  handle("listCommits", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const { commits, hasMore } = await apiClient.listCommits(owner, repo, {
      path: typeof input?.path === "string" && input.path.trim() ? input.path.trim() : undefined,
      limit: input?.limit,
      perPage: input?.perPage,
      page: input?.page,
      branch: typeof input?.branch === "string" && input.branch.trim() ? input.branch.trim() : undefined,
    });
    return { ok: true, commits, hasMore };
  });

  handle("getCommitSnapshot", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const sha = requireString(input, "sha", { max: 64 });
    const pathPrefix = typeof input?.pathPrefix === "string" && input.pathPrefix ? input.pathPrefix : undefined;
    const snapshot = await apiClient.getCommitSnapshot(owner, repo, sha, { pathPrefix });
    return {
      ok: true,
      sha: snapshot.sha,
      ...(snapshot.committedAt ? { committedAt: snapshot.committedAt } : {}),
      files: snapshot.files,
    };
  });

  // --- Collaborators ---

  handle("listCollaborators", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const { collaborators, pendingInvitations } = await apiClient.listCollaborators(owner, repo);
    return { ok: true, collaborators, pendingInvitations };
  });

  handle("setCollaboratorRole", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const username = requireString(input, "username", { max: 100 });
    const role = requireString(input, "role", { max: 16 });
    const result = await apiClient.setCollaboratorRole(owner, repo, username, role);
    return {
      ok: true,
      invited: result.invited,
      role: result.role,
      ...(result.invitationId !== undefined ? { invitationId: result.invitationId } : {}),
    };
  });

  handle("removeCollaborator", async (input) => {
    const owner = requireString(input, "owner", { max: 100 });
    const repo = requireString(input, "repo", { max: 100 });
    const username = requireString(input, "username", { max: 100 });
    const result = await apiClient.removeCollaborator(owner, repo, username);
    return { ok: true, removed: result.removed };
  });

  // --- Crypto & Pins (delegated via cryptoSession -> crypto.cjs & pins.cjs) ---

  handle("encryptItem", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.encryptItem(input)) };
    }
    const fn = requireCryptoFn("encryptItem");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { envelope: result }) };
  });

  handle("decryptItem", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.decryptItem(input)) };
    }
    const fn = requireCryptoFn("decryptItem");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { plaintext: result }) };
  });

  handle("createInvite", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.createInvite(input)) };
    }
    const fn = requireCryptoFn("createInvite");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { inviteCode: result }) };
  });

  handle("acceptInvite", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.acceptInvite(input)) };
    }
    const fn = requireCryptoFn("acceptInvite");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { result }) };
  });

  handle("rotateProjectKey", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.rotateProjectKey(input)) };
    }
    const fn = requireCryptoFn("rotateProjectKey");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { rotation: result }) };
  });

  handle("getPins", async (input) => {
    const projectId = requireString(input, "projectId", { max: 128 });
    if (cryptoSession) {
      return { ok: true, pin: cryptoSession.getPin(projectId) };
    }
    const fn = requirePinsFn(["getPin", "getPins", "getProjectPin"]);
    const raw = await fn(projectId);
    const pin = raw && typeof raw === "object" && "pin" in raw ? raw.pin : raw ?? null;
    return { ok: true, pin };
  });

  handle("verifyPin", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...cryptoSession.verifyPin(input) };
    }
    const fn = requirePinsFn(["verifyPin", "verifyProjectPin"]);
    const result = await fn(input);
    if (result && typeof result === "object" && "verificationStatus" in result) {
      return {
        ok: true,
        status: result.verificationStatus,
        ...(result.pinnedKeyVersion !== undefined ? { pinnedKeyVersion: result.pinnedKeyVersion } : {}),
        ...(result.pinnedKeyPin !== undefined ? { pinnedKeyPin: result.pinnedKeyPin } : {}),
        ...(result.reason ? { reason: result.reason } : {}),
      };
    }
    return { ok: true, ...(result && typeof result === "object" ? result : { status: result ? "verified" : "unpinned" }) };
  });

  // --- Optional main-process helpers declared in NetcattyGitHubRepoBridge ---

  handle("initProjectKey", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.initProjectKey(input)) };
    }
    const fn = requireCryptoFn("initProjectKey");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { result }) };
  });

  handle("encryptMeta", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.encryptMeta(input)) };
    }
    const fn = requireCryptoFn("encryptMeta");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { envelope: result }) };
  });

  handle("decryptMeta", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...(await cryptoSession.decryptMeta(input)) };
    }
    const fn = requireCryptoFn("decryptMeta");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { meta: result }) };
  });

  handle("getDevicePublicKeys", async (input) => {
    if (cryptoSession) {
      return { ok: true, ...cryptoSession.getDevicePublicKeys() };
    }
    const fn = requireCryptoFn("getDevicePublicKeys");
    const result = await fn(input, cryptoContext());
    return { ok: true, ...(result && typeof result === "object" ? result : { result }) };
  });
}

module.exports = {
  CHANNEL,
  registerHandlers,
};
