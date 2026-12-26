"use strict";

/**
 * Automated SSH deployment engine for clowder-server on a user's VPS.
 *
 * Implements the Wave 0 contract `types/global/netcatty-bridge-vps-deploy.d.ts`
 * (`preflight`, `deploy`, `cancel`, `status`, `doctor`) while reusing Clowder's
 * real SSH authentication, algorithm negotiation, and bounded command execution
 * stack (`ssh2`, `sshAuthHelper`, `sshAlgorithms`, `boundedSshExec`).
 */

const fs = require("node:fs");
const path = require("node:path");
const tls = require("node:tls");
const nodeCrypto = require("node:crypto");

const { checkServerInfo, normalizeServerUrl, request } = require("./http.cjs");
const steps = require("./sshDeploySteps.cjs");

const DEFAULT_RELEASE_REPO = "cipheroute/clowder-ssh";
const DEFAULT_RELEASE_API_PER_PAGE = 100;
const DEFAULT_RELEASE_API_MAX_PAGES = 3;
const DEFAULT_RELEASE_API_URL = `https://api.github.com/repos/${DEFAULT_RELEASE_REPO}/releases?per_page=${DEFAULT_RELEASE_API_PER_PAGE}`;
const DEFAULT_RELEASE_URL = `https://github.com/${DEFAULT_RELEASE_REPO}/releases/latest/download`;
const SERVER_RELEASE_TAG_RE = /^server-v[0-9A-Za-z._-]+$/;
const SERVER_RELEASE_SEMVER_RE = /^server-v(\d+)\.(\d+)\.(\d+)$/;
const DEFAULT_RELEASE_API_TIMEOUT_MS = 15_000;
const DEFAULT_INSTALL_SCRIPT_PATH = path.resolve(__dirname, "../../../server/install.sh");
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_STATUS_TIMEOUT_MS = 30_000;
const DEFAULT_DOCTOR_TIMEOUT_MS = 2 * 60_000;
const DEFAULT_HEALTH_POLL_MS = 1_500;
const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const DEPLOY_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function createAbortError(message = "Deployment was cancelled") {
  return new steps.DeployError("cancelled", message);
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError(
      signal.reason instanceof Error ? signal.reason.message : "Deployment was cancelled",
    );
  }
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function collectSecretsFromTarget(target, extra = []) {
  const secrets = [];
  if (target && typeof target === "object") {
    for (const key of ["password", "passphrase", "sudoPassword", "privateKey"]) {
      if (typeof target[key] === "string" && target[key].length > 0) {
        secrets.push(target[key]);
      }
    }
  }
  for (const s of extra) {
    if (typeof s === "string" && s.length > 0) secrets.push(s);
  }
  return secrets;
}

function loadClowderSshStack() {
  require("../boringSslDhCompat.cjs").installBoringSslDhCompat();
  const { Client: SSHClient } = require("ssh2");
  const { executeBoundedSshCommand } = require("../boundedSshExec.cjs");
  const { runWhenProxyConnectionReady } = require("../proxyUtils.cjs");
  const { buildAlgorithms } = require("../sshAlgorithms.cjs");
  const { NetcattyAgent } = require("../netcattyAgent.cjs");
  const { resolveSshConnectionTimeouts } = require("../sshBridge/startSession.cjs");
  const {
    buildAuthHandler,
    applyAuthToConnOpts,
    preparePrivateKeyForAuth,
    loadIdentityFileForAuth,
    prepareSystemSshAgentForAuth,
    findAllDefaultPrivateKeys,
    getSshAgentSocket,
    createKeyboardInteractiveHandler,
    shouldSkipKiPasswordAutoFill,
    isPassphraseCancelledError,
  } = require("../sshAuthHelper.cjs");

  return {
    SSHClient,
    executeBoundedSshCommand,
    runWhenProxyConnectionReady,
    buildAlgorithms,
    NetcattyAgent,
    resolveSshConnectionTimeouts,
    buildAuthHandler,
    applyAuthToConnOpts,
    preparePrivateKeyForAuth,
    loadIdentityFileForAuth,
    prepareSystemSshAgentForAuth,
    findAllDefaultPrivateKeys,
    getSshAgentSocket,
    createKeyboardInteractiveHandler,
    shouldSkipKiPasswordAutoFill,
    isPassphraseCancelledError,
  };
}

/**
 * Open a single reusable SSH session using Clowder's real SSH auth & bounded exec engine.
 */
async function openClowderSshSession(target, { signal, event, sshStack } = {}) {
  throwIfAborted(signal);
  const ssh = sshStack || loadClowderSshStack();
  const secrets = collectSecretsFromTarget(target);
  const sender = event?.sender || null;
  const sessionId = target.sessionId || nodeCrypto.randomUUID();
  const { tcpConnectTimeoutMs, authReadyTimeoutMs } = ssh.resolveSshConnectionTimeouts(target);
  const enableKeyboardInteractive = Boolean(target.enableKeyboardInteractive && sender);
  const hasCertificate = typeof target.certificate === "string" && target.certificate.trim().length > 0;
  const useSshAgent = target.authMethod === "agent" || target.useSshAgent === true;

  const fallbackAgentSocket = target.useSshAgent === false && target.authMethod !== "agent"
    ? null
    : useSshAgent
      ? undefined
      : (process.platform === "win32" ? null : ssh.getSshAgentSocket());

  const agentTarget = useSshAgent && target.useSshAgent !== true
    ? { ...target, useSshAgent: true }
    : target;

  const systemAuthAgent = hasCertificate
    ? null
    : await ssh.prepareSystemSshAgentForAuth(agentTarget, "[VPS Deploy]");

  const defaultKeys = target.authMethod === "auto" && !(systemAuthAgent && target.identitiesOnly)
    ? await ssh.findAllDefaultPrivateKeys()
    : [];

  let identityFilePrivateKey = null;
  let identityFilePassphrase = null;
  const inlineKey = target.privateKey && !systemAuthAgent
    ? await ssh.preparePrivateKeyForAuth({
      sender,
      privateKey: target.privateKey,
      keyId: target.keyId,
      keyName: target.keyId || target.username,
      hostname: target.host,
      initialPassphrase: target.passphrase,
      logPrefix: "[VPS Deploy]",
    })
    : null;

  if (!target.privateKey && !systemAuthAgent && Array.isArray(target.identityFilePaths) && target.identityFilePaths.length > 0) {
    for (const keyPath of target.identityFilePaths) {
      try {
        const loaded = await ssh.loadIdentityFileForAuth({
          sender,
          keyPath,
          hostname: target.host,
          initialPassphrase: target.passphrase,
          logPrefix: "[VPS Deploy]",
        });
        if (loaded) {
          identityFilePrivateKey = loaded.privateKey;
          identityFilePassphrase = loaded.passphrase || null;
          break;
        }
      } catch (err) {
        if (ssh.isPassphraseCancelledError(err)) throw err;
      }
    }
  }

  throwIfAborted(signal);

  const conn = await new Promise((resolve, reject) => {
    const client = new ssh.SSHClient();
    let settled = false;
    let authReadyTimer = null;

    const cleanup = () => {
      if (authReadyTimer) clearTimeout(authReadyTimer);
      authReadyTimer = null;
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        try { client.end(); } catch { /* ignore */ }
        try { client.destroy?.(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(client);
      }
    };
    const onAbort = () => finish(createAbortError());
    signal?.addEventListener?.("abort", onAbort, { once: true });

    client
      .once("connect", () => {
        ssh.runWhenProxyConnectionReady(client._sock, () => {
          try { client._sock?.setTimeout?.(0); } catch { /* ignore */ }
          authReadyTimer = setTimeout(() => {
            finish(new steps.DeployError("ssh_timeout", `SSH authentication timed out for ${target.host}`, { step: "preflight" }));
          }, authReadyTimeoutMs);
          authReadyTimer.unref?.();
        });
      })
      .once("ready", () => finish(null))
      .once("error", (err) => {
        const rawMsg = String(err?.message || "SSH connection failed");
        const isAuth = err?.level === "client-authentication" || /authentication|permission denied/i.test(rawMsg);
        const msg = steps.redactSecrets(rawMsg, secrets);
        finish(new steps.DeployError(isAuth ? "ssh_auth_failed" : "ssh_connect_failed", msg, { step: "preflight" }));
      })
      .once("timeout", () => {
        finish(new steps.DeployError("ssh_timeout", `SSH connection timed out for ${target.host}`, { step: "preflight" }));
      })
      .once("end", () => {
        if (!settled) {
          finish(new steps.DeployError("ssh_connect_failed", "SSH connection closed before authentication completed", { step: "preflight" }));
        }
      });

    const connectOpts = {
      host: target.host,
      port: target.port,
      username: target.username,
      timeout: tcpConnectTimeoutMs,
      readyTimeout: 0,
      keepaliveInterval: 15_000,
      algorithms: ssh.buildAlgorithms(target.legacyAlgorithms, {
        skipEcdsaHostKey: target.skipEcdsaHostKey,
        algorithmOverrides: target.algorithmOverrides,
      }),
    };

    const effectivePrivateKey = inlineKey?.privateKey || identityFilePrivateKey;
    const effectivePassphrase = inlineKey?.passphrase || identityFilePassphrase;
    if (systemAuthAgent) {
      connectOpts.agent = systemAuthAgent;
    } else if (hasCertificate && sender) {
      connectOpts.agent = new ssh.NetcattyAgent({
        mode: "certificate",
        webContents: sender,
        meta: {
          label: target.keyId || target.username || "",
          certificate: target.certificate,
          privateKey: effectivePrivateKey,
          passphrase: effectivePassphrase,
        },
      });
    } else if (effectivePrivateKey) {
      connectOpts.privateKey = effectivePrivateKey;
      if (effectivePassphrase) connectOpts.passphrase = effectivePassphrase;
    }
    if (target.password) connectOpts.password = target.password;

    let authBanner = "";
    const authConfig = ssh.buildAuthHandler({
      authMethod: target.authMethod,
      requiresMfa: Boolean(target.requiresMfa),
      privateKey: connectOpts.privateKey,
      password: connectOpts.password,
      passphrase: connectOpts.passphrase,
      agent: connectOpts.agent,
      username: connectOpts.username,
      logPrefix: "[VPS Deploy]",
      defaultKeys,
      sshAgentSocketOverride: fallbackAgentSocket,
      allowAgentFallback: useSshAgent || target.useSshAgent !== false,
    });
    ssh.applyAuthToConnOpts(connectOpts, authConfig);

    if (enableKeyboardInteractive) {
      connectOpts.tryKeyboard = true;
      const execAuthPhase = authConfig.authPhase || { hadPartialSuccess: false };
      client.on("banner", (message) => {
        authBanner = String(message || "").trim();
      });
      client.on("keyboard-interactive", ssh.createKeyboardInteractiveHandler({
        sender,
        sessionId,
        hostId: target.hostId,
        hostname: target.host,
        password: target.password,
        logPrefix: "[VPS Deploy]",
        scope: "external",
        getAuthBanner: () => authBanner,
        shouldSkipAutoFill: () => ssh.shouldSkipKiPasswordAutoFill(execAuthPhase),
      }));
    }

    client.connect(connectOpts);
  });

  conn.on("error", () => {});

  return {
    async exec(command, options = {}) {
      throwIfAborted(options.signal);
      const runTimeoutMs = options.timeoutMs || DEFAULT_INSTALL_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes || DEPLOY_MAX_OUTPUT_BYTES;
      try {
        const result = await ssh.executeBoundedSshCommand(conn, command, {
          signal: options.signal,
          openingTimeoutMs: Math.min(runTimeoutMs, 30_000),
          runTimeoutMs,
          maxOutputBytes,
          onStream(stream) {
            if (typeof options.onStdout === "function") {
              stream.on("data", (chunk) => {
                options.onStdout(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
              });
            }
            if (typeof options.onStderr === "function") {
              stream.stderr?.on?.("data", (chunk) => {
                options.onStderr(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
              });
            }
            if (options.stdin !== undefined && options.stdin !== null) {
              stream.write(options.stdin);
              stream.end();
            }
          },
        });
        return {
          stdout: result.stdout || "",
          stderr: result.stderr || "",
          code: result.code ?? 0,
        };
      } catch (err) {
        if (err?.code === "ABORT_ERR" || options.signal?.aborted) {
          throw createAbortError(steps.redactSecrets(err?.message || "Deployment was cancelled", secrets));
        }
        throw new steps.DeployError(
          err?.code === "SSH_EXEC_RUN_TIMEOUT" || err?.code === "SSH_EXEC_OPEN_TIMEOUT"
            ? "ssh_timeout"
            : "ssh_connect_failed",
          steps.redactSecrets(err?.message || "SSH command execution failed", secrets),
        );
      }
    },
    async close() {
      try { conn.end(); } catch { /* ignore */ }
      try { conn.destroy?.(); } catch { /* ignore */ }
    },
  };
}

/**
 * Wrap a single-command sshExecutor function or Clowder's sshBridge.execCommand
 * into the uniform session interface { exec(command, opts), close() }.
 */
function createExecutorSession(target, { sshExecutor, execCommand, event }) {
  if (typeof sshExecutor === "function") {
    return {
      async exec(command, options = {}) {
        throwIfAborted(options.signal);
        return await sshExecutor({
          target,
          command,
          stdin: options.stdin,
          timeoutMs: options.timeoutMs,
          signal: options.signal,
          onStdout: options.onStdout,
          onStderr: options.onStderr,
          suppressLogs: Boolean(options.suppressLogs),
        });
      },
      async close() {},
    };
  }
  if (typeof execCommand === "function") {
    return {
      async exec(command, options = {}) {
        throwIfAborted(options.signal);
        if (options.stdin !== undefined && options.stdin !== null) {
          throw new steps.DeployError(
            "ssh_stdin_unsupported",
            "Injected execCommand transport does not support stdin streaming (required for sudo password or script upload).",
          );
        }
        const res = await execCommand(event || { sender: null }, {
          ...target,
          hostname: target.host,
          command,
          timeout: options.timeoutMs || DEFAULT_INSTALL_TIMEOUT_MS,
        });
        if (typeof options.onStdout === "function" && res?.stdout) options.onStdout(res.stdout);
        if (typeof options.onStderr === "function" && res?.stderr) options.onStderr(res.stderr);
        return {
          stdout: res?.stdout || "",
          stderr: res?.stderr || "",
          code: res?.code ?? 0,
        };
      },
      async close() {},
    };
  }
  return null;
}

/**
 * Retrieve SHA-256 TLS certificate fingerprint from an HTTPS server (best-effort).
 */
function probeTlsFingerprint(serverUrl, { timeoutMs = 8_000, signal } = {}) {
  let u;
  try {
    u = new URL(serverUrl);
  } catch {
    return Promise.resolve(null);
  }
  if (u.protocol !== "https:") return Promise.resolve(null);
  const port = Number(u.port) || 443;
  const host = u.hostname;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (fp) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(fp);
    };
    const onAbort = () => finish(null);
    signal?.addEventListener?.("abort", onAbort, { once: true });

    const socket = tls.connect({
      host,
      port,
      servername: host,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();

    socket.once("secureConnect", () => {
      try {
        const cert = socket.getPeerCertificate();
        if (cert && typeof cert.fingerprint256 === "string" && cert.fingerprint256) {
          finish(`sha256:${cert.fingerprint256.replace(/:/g, "").toLowerCase()}`);
          return;
        }
      } catch { /* ignore */ }
      finish(null);
    });
    socket.once("error", () => finish(null));
  });
}

function parseServerReleaseSemver(tag) {
  const m = typeof tag === "string" ? SERVER_RELEASE_SEMVER_RE.exec(tag) : null;
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareServerReleases(a, b) {
  const sa = parseServerReleaseSemver(a.tag_name);
  const sb = parseServerReleaseSemver(b.tag_name);
  if (sa && sb) {
    for (let i = 0; i < 3; i += 1) {
      if (sa[i] !== sb[i]) return sb[i] - sa[i];
    }
  }
  const ta = Date.parse(a.published_at || a.created_at || "") || 0;
  const tb = Date.parse(b.published_at || b.created_at || "") || 0;
  return tb - ta;
}

function buildReleasePageUrl(apiUrl, page) {
  if (page <= 1) return apiUrl;
  const parsed = new URL(apiUrl);
  parsed.searchParams.set("page", String(page));
  return parsed.toString();
}

function getExpectedPerPage(apiUrl) {
  try {
    const parsed = new URL(apiUrl);
    const val = Number.parseInt(parsed.searchParams.get("per_page") || "", 10);
    if (Number.isInteger(val) && val > 0) return val;
  } catch {
    // ignore malformed URL; fetch will fail below
  }
  return DEFAULT_RELEASE_API_PER_PAGE;
}

function hasNextPageLink(res) {
  const link = typeof res?.headers?.get === "function" ? res.headers.get("link") : "";
  return typeof link === "string" && /rel="next"/i.test(link);
}

/**
 * Resolve the newest published server-v* release download URL via GitHub API,
 * ignoring desktop v* releases, drafts, prereleases, and unsigned releases.
 */
async function resolveLatestServerReleaseUrl({
  fetchImpl = globalThis.fetch,
  apiUrl = DEFAULT_RELEASE_API_URL,
  repo = DEFAULT_RELEASE_REPO,
  signal,
  timeoutMs = DEFAULT_RELEASE_API_TIMEOUT_MS,
  maxPages = DEFAULT_RELEASE_API_MAX_PAGES,
} = {}) {
  throwIfAborted(signal);
  if (typeof fetchImpl !== "function") {
    throw new steps.DeployError(
      "install_failed",
      "HTTP client unavailable to look up latest clowder-server release. Set CLOWDER_SERVER_RELEASE_URL or provide a custom release URL.",
      { step: "install", details: "release_lookup_failed" },
    );
  }
  const pageLimit = Math.max(1, Math.min(Number.isInteger(maxPages) ? maxPages : DEFAULT_RELEASE_API_MAX_PAGES, 10));
  const expectedPerPage = getExpectedPerPage(apiUrl);
  const candidates = [];

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error("GitHub releases lookup timed out")), timeoutMs);
  timer.unref?.();
  try {
    for (let page = 1; page <= pageLimit; page += 1) {
      throwIfAborted(signal);
      const pageUrl = buildReleasePageUrl(apiUrl, page);
      let res;
      try {
        res = await fetchImpl(pageUrl, {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "clowder-ssh-vps-deployer",
          },
          signal: controller.signal,
        });
      } catch (err) {
        if (signal?.aborted) throw createAbortError();
        throw new steps.DeployError(
          "install_failed",
          `Could not query GitHub releases for latest clowder-server: ${err?.message || "network error"}. Set CLOWDER_SERVER_RELEASE_URL or provide a custom release URL.`,
          { step: "install", details: "release_lookup_failed" },
        );
      }
      if (!res?.ok) {
        throw new steps.DeployError(
          "install_failed",
          `GitHub releases lookup failed (HTTP ${res?.status ?? 0}). Set CLOWDER_SERVER_RELEASE_URL or provide a custom release URL.`,
          { step: "install", details: "release_lookup_failed" },
        );
      }
      let releases;
      try {
        releases = await res.json();
      } catch {
        throw new steps.DeployError(
          "install_failed",
          "GitHub releases API returned invalid JSON. Set CLOWDER_SERVER_RELEASE_URL or provide a custom release URL.",
          { step: "install", details: "release_lookup_failed" },
        );
      }
      if (!Array.isArray(releases)) {
        throw new steps.DeployError(
          "install_failed",
          "GitHub releases API returned an unexpected payload. Set CLOWDER_SERVER_RELEASE_URL or provide a custom release URL.",
          { step: "install", details: "release_lookup_failed" },
        );
      }
      for (const rel of releases) {
        if (
          rel
          && typeof rel === "object"
          && !rel.draft
          && !rel.prerelease
          && typeof rel.tag_name === "string"
          && SERVER_RELEASE_TAG_RE.test(rel.tag_name)
          && Array.isArray(rel.assets)
          && rel.assets.some((asset) => asset && asset.name === "SHA256SUMS.sig")
        ) {
          candidates.push(rel);
        }
      }
      if (candidates.length > 0) break;
      if (releases.length === 0) break;
      if (releases.length < expectedPerPage && !hasNextPageLink(res)) break;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onParentAbort);
  }
  if (candidates.length === 0) {
    throw new steps.DeployError(
      "install_failed",
      `No published clowder-server release (server-v* with SHA256SUMS.sig) was found in ${repo}. Publish a server-v* release first, or set CLOWDER_SERVER_RELEASE_URL / pass a custom release URL.`,
      { step: "install", details: "no_server_release" },
    );
  }
  candidates.sort(compareServerReleases);
  return steps.validateReleaseUrl(`https://github.com/${repo}/releases/download/${candidates[0].tag_name}`);
}

function readInstallScriptFile({
  overridePath,
  installScriptPath = DEFAULT_INSTALL_SCRIPT_PATH,
  resourcesPath = process.resourcesPath,
} = {}) {
  const candidates = [];
  if (overridePath) {
    candidates.push(steps.validateSafePath(overridePath, "installScriptPath"));
  } else {
    candidates.push(installScriptPath);
    if (typeof resourcesPath === "string" && resourcesPath.length > 0) {
      candidates.push(path.join(resourcesPath, "server", "install.sh"));
      candidates.push(path.join(resourcesPath, "app.asar.unpacked", "server", "install.sh"));
    }
  }
  let lastErr = null;
  for (const candidate of [...new Set(candidates)]) {
    try {
      return fs.readFileSync(candidate, "utf8");
    } catch (err) {
      lastErr = err;
      if (err?.code !== "ENOENT") break;
    }
  }
  throw new steps.DeployError(
    "install_failed",
    `Bundled server/install.sh could not be read: ${lastErr?.message || "missing file"}`,
    { step: "install" },
  );
}

function createVpsDeployer({
  resolveHost,
  registerAccount,
  sshExecutor,
  createSession,
  execCommand,
  fetchImpl = globalThis.fetch,
  getTlsFingerprint,
  installScriptPath = DEFAULT_INSTALL_SCRIPT_PATH,
  installScriptContent,
  resourcesPath,
  defaultReleaseUrl,
  releaseApiUrl = DEFAULT_RELEASE_API_URL,
  appVersion = () => "1.2.0",
  now = () => Date.now(),
} = {}) {
  const activeDeployments = new Map(); // deployId -> AbortController

  async function resolveTarget(inputTarget, event) {
    if (!inputTarget || typeof inputTarget !== "object") {
      throw new steps.DeployError("bad_input", "SSH target is required.", { step: "preflight" });
    }
    let merged = inputTarget;
    if (inputTarget.hostId && !inputTarget.host && !inputTarget.hostname) {
      if (typeof resolveHost !== "function") {
        throw new steps.DeployError(
          "bridge_unavailable",
          `Cannot resolve vault host "${inputTarget.hostId}": no host resolver is configured.`,
          { step: "preflight" },
        );
      }
      const resolved = await resolveHost(inputTarget.hostId, event);
      if (!resolved || typeof resolved !== "object") {
        throw new steps.DeployError("bad_input", `Vault host "${inputTarget.hostId}" was not found.`, { step: "preflight" });
      }
      merged = { ...resolved, ...inputTarget, host: resolved.host ?? resolved.hostname };
    }
    return steps.validateSshTarget(merged);
  }

  async function openSession(target, { signal, event } = {}) {
    if (typeof createSession === "function") {
      return await createSession(target, { signal, event });
    }
    const injected = createExecutorSession(target, { sshExecutor, execCommand, event });
    if (injected) return injected;
    return await openClowderSshSession(target, { signal, event });
  }

  function loadInstallScript() {
    if (typeof installScriptContent === "string" && installScriptContent.length > 0) {
      return installScriptContent;
    }
    return readInstallScriptFile({
      installScriptPath,
      resourcesPath: resourcesPath !== undefined ? resourcesPath : process.resourcesPath,
    });
  }

  function buildPrivExecOptions(preflightReport, target) {
    if (preflightReport?.isRoot) {
      return { isRoot: true, useSudoStdin: false, sudoPassword: null };
    }
    if (preflightReport?.hasSudo && !preflightReport?.sudoRequiresPassword) {
      return { isRoot: false, useSudoStdin: false, sudoPassword: null };
    }
    const sudoPassword = target.sudoPassword ?? target.password ?? null;
    if (preflightReport?.hasSudo && sudoPassword) {
      return { isRoot: false, useSudoStdin: true, sudoPassword };
    }
    throw new steps.DeployError(
      "no_sudo",
      preflightReport?.hasSudo
        ? "sudo requires a password on this VPS."
        : "Root access or sudo is required on this VPS.",
      { step: "preflight" },
    );
  }

  async function runPrivileged(session, command, privOpts, execOpts = {}) {
    const wrapped = steps.wrapWithPrivilege(command, {
      isRoot: privOpts.isRoot,
      useSudoStdin: privOpts.useSudoStdin,
    });
    const stdin = privOpts.useSudoStdin
      ? `${privOpts.sudoPassword}\n`
      : execOpts.stdin;
    return await session.exec(wrapped, {
      ...execOpts,
      stdin,
    });
  }

  async function verifyHealth({
    healthUrl,
    signal,
    timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_HEALTH_POLL_MS,
  }) {
    let normalizedHealthUrl;
    try {
      normalizedHealthUrl = normalizeServerUrl(healthUrl);
    } catch {
      throw new steps.DeployError(
        "bad_input",
        "Health check URL must be a valid HTTPS or localhost HTTP origin.",
        { step: "https" },
      );
    }
    const deadline = now() + timeoutMs;
    let lastErr = null;
    while (true) {
      throwIfAborted(signal);
      try {
        const raw = await request({
          url: normalizedHealthUrl,
          method: "GET",
          path: "/v1/info",
          timeoutMs: Math.min(10_000, Math.max(1_000, deadline - now())),
          fetchImpl,
        });
        return checkServerInfo(raw, typeof appVersion === "function" ? appVersion() : String(appVersion));
      } catch (err) {
        lastErr = err;
        if (err?.code === "not_clowder_server" || err?.code === "api_version" || err?.code === "client_too_old") {
          throw new steps.DeployError("https_failed", err.message, { step: "https", details: err.code });
        }
        if (now() >= deadline) {
          throw new steps.DeployError(
            "https_failed",
            `Clowder server at ${normalizedHealthUrl} did not pass /v1/info health check: ${lastErr?.message || "unreachable"}`,
            { step: "https" },
          );
        }
        await sleep(Math.min(pollIntervalMs, Math.max(50, deadline - now())), signal);
      }
    }
  }

  async function computeFingerprint({ serverUrl, instanceId, signal }) {
    let tlsFp = null;
    try {
      if (typeof getTlsFingerprint === "function") {
        tlsFp = await getTlsFingerprint(serverUrl, { signal });
      } else if (serverUrl.startsWith("https://")) {
        tlsFp = await probeTlsFingerprint(serverUrl, { signal });
      }
    } catch {
      tlsFp = null;
    }
    if (typeof tlsFp === "string" && tlsFp.length > 0) return tlsFp;
    if (typeof instanceId === "string" && instanceId.length > 0) return `instance:${instanceId}`;
    return "";
  }

  function assertPreflightOutput(res, secrets = []) {
    const out = String(res?.stdout || "");
    if (!out.includes(steps.PREFLIGHT_BEGIN) && (res?.code !== 0 || out.trim().length === 0)) {
      const detail = steps.redactSecrets(res?.stderr || out || "Preflight probe failed on remote host", secrets);
      throw new steps.DeployError("ssh_connect_failed", detail, { step: "preflight", exitCode: res?.code ?? 1 });
    }
  }

  async function preflight(inputTarget, options = {}) {
    const target = await resolveTarget(inputTarget, options.event);
    const secrets = collectSecretsFromTarget(target);
    const hasSudoPassword = Boolean(target.sudoPassword || target.password);
    const session = await openSession(target, { signal: options.signal, event: options.event });
    try {
      const cmd = steps.buildPreflightCommand({ installRoot: options.installRoot || "" });
      const res = await session.exec(cmd, {
        timeoutMs: options.timeoutMs || DEFAULT_PREFLIGHT_TIMEOUT_MS,
        signal: options.signal,
      });
      assertPreflightOutput(res, secrets);
      const report = steps.parsePreflightOutput(res.stdout, { hasSudoPassword });
      if (!report.suggestedSslipDomain && steps.parseIpv4(target.host) && !steps.isPrivateOrReservedIpv4(target.host).blocked) {
        report.publicIp = report.publicIp || target.host;
        report.suggestedSslipDomain = steps.buildSslipDomain(target.host);
      }
      return { ok: true, ...report };
    } finally {
      await session.close();
    }
  }

  async function status(inputTarget, options = {}) {
    const target = await resolveTarget(inputTarget, options.event);
    const secrets = collectSecretsFromTarget(target);
    const session = await openSession(target, { signal: options.signal, event: options.event });
    try {
      const preRes = await session.exec(
        steps.buildPreflightCommand({ installRoot: options.installRoot || "" }),
        { timeoutMs: DEFAULT_PREFLIGHT_TIMEOUT_MS, signal: options.signal },
      );
      assertPreflightOutput(preRes, secrets);
      const pre = steps.parsePreflightOutput(preRes.stdout, {
        hasSudoPassword: Boolean(target.sudoPassword || target.password),
      });
      const meta = pre._meta || {};
      if (!pre.alreadyInstalled && !meta.installIncomplete) {
        return {
          ok: true,
          installed: false,
          installIncomplete: false,
          version: null,
          domain: null,
          url: null,
          listen: null,
          healthy: false,
          localHealthy: false,
          httpsHealthy: false,
          serviceActive: false,
          caddyActive: Boolean(meta.caddyActive),
          setupCodeReady: false,
        };
      }
      const privOpts = buildPrivExecOptions(pre, target);
      const rootPrefix = options.installRoot ? steps.validateSafePath(options.installRoot, "installRoot") : "";
      const scriptPath = options.scriptPath || `${rootPrefix}/opt/clowder/install.sh`;
      const cmd = steps.buildStatusCommand({
        scriptPath,
        installRoot: rootPrefix,
        listen: options.listen || "",
        extraPath: options.extraPath || "",
        json: options.json !== false,
      });
      const res = await runPrivileged(session, cmd, privOpts, {
        timeoutMs: options.timeoutMs || DEFAULT_STATUS_TIMEOUT_MS,
        signal: options.signal,
      });
      const parsed = steps.parseStatusOutput(res.stdout, res.stderr, res.code, secrets);
      if (!parsed.domain && pre.existingDomain) parsed.domain = pre.existingDomain;
      if (!parsed.url && (meta.existingUrl || pre.existingDomain)) {
        parsed.url = meta.existingUrl || `https://${pre.existingDomain}`;
      }
      if (!parsed.version && pre.existingVersion) parsed.version = pre.existingVersion;
      return { ok: true, ...parsed };
    } finally {
      await session.close();
    }
  }

  async function doctor(inputTarget, options = {}) {
    const target = await resolveTarget(inputTarget, options.event);
    const secrets = collectSecretsFromTarget(target);
    const session = await openSession(target, { signal: options.signal, event: options.event });
    try {
      const preRes = await session.exec(
        steps.buildPreflightCommand({ installRoot: options.installRoot || "" }),
        { timeoutMs: DEFAULT_PREFLIGHT_TIMEOUT_MS, signal: options.signal },
      );
      assertPreflightOutput(preRes, secrets);
      const pre = steps.parsePreflightOutput(preRes.stdout, {
        hasSudoPassword: Boolean(target.sudoPassword || target.password),
      });
      const meta = pre._meta || {};
      if (!pre.alreadyInstalled && !meta.installIncomplete) {
        return {
          ok: true,
          installed: false,
          healthy: false,
          version: null,
          domain: null,
          url: null,
          listen: null,
          setupCodeReady: false,
          summary: { ok: 0, warn: 0, fail: 1, skip: 0 },
          checks: [{
            check: "install",
            level: "fail",
            message: "clowder-server is not installed on this VPS.",
          }],
        };
      }
      const privOpts = buildPrivExecOptions(pre, target);
      const rootPrefix = options.installRoot ? steps.validateSafePath(options.installRoot, "installRoot") : "";
      const cmd = steps.buildDoctorCommand({
        scriptPath: options.scriptPath || `${rootPrefix}/opt/clowder/install.sh`,
        wrapperPath: options.wrapperPath || `${rootPrefix}/usr/local/bin/clowder-server`,
        installRoot: rootPrefix,
        listen: options.listen || "",
        extraPath: options.extraPath || "",
        json: options.json !== false,
      });
      const res = await runPrivileged(session, cmd, privOpts, {
        timeoutMs: options.timeoutMs || DEFAULT_DOCTOR_TIMEOUT_MS,
        signal: options.signal,
      });
      const parsed = steps.parseDoctorOutput(res.stdout, res.stderr, res.code, secrets);
      if (!parsed.domain && pre.existingDomain) parsed.domain = pre.existingDomain;
      if (!parsed.url && (meta.existingUrl || pre.existingDomain)) {
        parsed.url = meta.existingUrl || `https://${pre.existingDomain}`;
      }
      return { ok: true, ...parsed };
    } finally {
      await session.close();
    }
  }

  /**
   * Run full VPS deployment (idempotent if clowder-server is already installed).
   */
  async function deploy(config, { onProgress, event } = {}) {
    if (!config || typeof config !== "object") {
      throw new steps.DeployError("bad_input", "Deploy configuration is required.", { step: "preflight" });
    }
    const deployId = typeof config.deployId === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(config.deployId)
      ? config.deployId
      : nodeCrypto.randomUUID();
    if (activeDeployments.has(deployId)) {
      throw new steps.DeployError("bad_input", `Deployment "${deployId}" is already in progress.`, { step: "preflight" });
    }

    const controller = new AbortController();
    activeDeployments.set(deployId, controller);
    if (config.signal) {
      if (config.signal.aborted) controller.abort(config.signal.reason);
      else config.signal.addEventListener("abort", () => controller.abort(config.signal.reason), { once: true });
    }
    const signal = controller.signal;

    const target = await resolveTarget(config.target || config, event);
    const extraSecrets = [];
    if (typeof config.registerAccount?.password === "string" && config.registerAccount.password.length > 0) {
      extraSecrets.push(config.registerAccount.password);
    }
    const secrets = collectSecretsFromTarget(target, extraSecrets);
    const parser = steps.createProgressParser({ deployId, secrets, initialStep: "preflight", now });

    const emit = (evt) => {
      if (!evt || typeof onProgress !== "function") return;
      try {
        onProgress(evt);
      } catch { /* never let UI listener break deployment */ }
    };

    // Pre-validate user-provided fields before opening SSH so shell injections fail immediately.
    const domainMode = config.domainMode || "sslip";
    if (domainMode === "custom") {
      steps.validateDomain(config.customDomain);
    } else if (domainMode === "sslip") {
      if (steps.parseIpv4(target.host)) {
        steps.buildSslipDomain(target.host);
      }
    } else {
      throw new steps.DeployError("bad_input", `Unsupported domainMode "${String(domainMode)}".`, { step: "preflight" });
    }
    const email = steps.validateEmail(config.email);
    const sha256 = steps.validateSha256(config.releaseSha256 ?? config.sha256);
    const binaryPath = config.binaryPath ? steps.validateSafePath(config.binaryPath, "binaryPath") : "";
    const configuredReleaseUrl = config.releaseUrl
      || (defaultReleaseUrl !== undefined ? defaultReleaseUrl : (process.env.CLOWDER_SERVER_RELEASE_URL || ""));
    const explicitReleaseUrl = binaryPath || !configuredReleaseUrl
      ? ""
      : steps.validateReleaseUrl(configuredReleaseUrl, {
        allowLocalHttp: Boolean(config.allowLocalHttp),
      });
    const installRoot = config.installRoot ? steps.validateSafePath(config.installRoot, "installRoot") : "";
    const extraPath = config.extraPath ? steps.validateSafePath(config.extraPath, "extraPath") : "";
    let validatedHealthCheckUrl = "";
    if (config.healthCheckUrl !== undefined && config.healthCheckUrl !== null && config.healthCheckUrl !== "") {
      try {
        validatedHealthCheckUrl = normalizeServerUrl(config.healthCheckUrl);
      } catch {
        throw new steps.DeployError(
          "bad_input",
          "healthCheckUrl must be a valid HTTPS or localhost HTTP origin.",
          { step: "preflight" },
        );
      }
    }

    let session = null;
    const tempFilesToClean = [];
    let privOpts = null;

    async function maybeRegisterAccount({ serverUrl, setupCode, pasteCode }) {
      if (!config.registerAccount || typeof registerAccount !== "function") return undefined;
      try {
        const reg = await registerAccount({
          url: serverUrl,
          setupCode,
          pasteCode,
          username: config.registerAccount.username,
          displayName: config.registerAccount.displayName,
          password: config.registerAccount.password,
          deviceName: config.registerAccount.deviceName || "Clowder",
          initialProjectName: config.initialProjectName,
        });
        if (!reg || typeof reg !== "object") return undefined;
        return {
          serverId: String(reg.serverId || ""),
          accountId: String(reg.accountId || ""),
          username: String(reg.username || config.registerAccount.username),
          recoveryCode: String(reg.recoveryCode || ""),
        };
      } catch (err) {
        const msg = steps.redactSecrets(err?.message || "Failed to register admin account", secrets);
        throw new steps.DeployError("register_failed", msg, { step: "register" });
      }
    }

    try {
      emit(parser.setStep("preflight", "running", "Connecting to VPS and inspecting environment"));
      throwIfAborted(signal);
      session = await openSession(target, { signal, event });

      // Step 1: Preflight
      const preRes = await session.exec(
        steps.buildPreflightCommand({ installRoot }),
        { timeoutMs: config.preflightTimeoutMs || DEFAULT_PREFLIGHT_TIMEOUT_MS, signal },
      );
      throwIfAborted(signal);
      assertPreflightOutput(preRes, secrets);
      const pre = steps.parsePreflightOutput(preRes.stdout, {
        hasSudoPassword: Boolean(target.sudoPassword || target.password),
      });
      const meta = pre._meta || {};

      if (pre.blockers.length > 0) {
        const primary = pre.blockers[0];
        emit(parser.setStep("preflight", "failed", primary.message, {
          error: { code: primary.code, message: primary.message, step: "preflight" },
        }));
        throw new steps.DeployError(primary.code, primary.message, { step: "preflight", preflight: pre });
      }
      privOpts = buildPrivExecOptions(pre, target);

      // Idempotent path: already installed -> NEVER wipe data or re-run install.sh install!
      if (pre.alreadyInstalled && !meta.installIncomplete) {
        if (config.failIfAlreadyInstalled) {
          throw new steps.DeployError(
            "already_installed",
            `clowder-server ${pre.existingVersion || ""} is already installed on this VPS.`,
            { step: "preflight", preflight: pre },
          );
        }
        emit(parser.setStep("preflight", "completed", "Existing clowder-server installation detected"));
        emit(parser.setStep("install", "skipped", "clowder-server is already installed; keeping existing data"));

        const publicServerUrl = meta.existingUrl
          || (pre.existingDomain ? `https://${pre.existingDomain}` : validatedHealthCheckUrl || null);
        if (!publicServerUrl) {
          throw new steps.DeployError(
            "already_installed",
            "Existing clowder-server installation was found, but its server URL could not be determined.",
            { step: "preflight", preflight: pre },
          );
        }

        emit(parser.setStep("https", "running", "Verifying existing server health"));
        const info = await verifyHealth({
          healthUrl: validatedHealthCheckUrl || publicServerUrl,
          signal,
          timeoutMs: config.healthTimeoutMs || DEFAULT_HEALTH_TIMEOUT_MS,
          pollIntervalMs: config.healthPollMs || DEFAULT_HEALTH_POLL_MS,
        });
        const fingerprint = await computeFingerprint({
          serverUrl: publicServerUrl,
          instanceId: info.instanceId,
          signal,
        });
        emit(parser.setStep("https", "completed", `Existing server healthy (${info.version || pre.existingVersion || "ok"})`));

        let setupCode;
        let pasteCode;
        if (config.issueSetupCode !== false) {
          emit(parser.setStep("register", "running", "Generating one-time setup code for existing server"));
          const codeTmpDir = `${installRoot ? `${installRoot}/tmp` : "/tmp"}/clowder-deploy-${nodeCrypto.randomBytes(12).toString("hex")}`;
          const codeFile = `${codeTmpDir}/setup.code`;
          tempFilesToClean.push(codeTmpDir);
          const wrapperPath = `${installRoot}/usr/local/bin/clowder-server`;
          const genCmd = steps.buildExistingSetupCodeCommand({
            wrapperPath,
            serverUrl: publicServerUrl,
            setupCodeFile: codeFile,
            role: config.setupCodeRole || "admin",
            installRoot,
            extraPath,
          });
          const genRes = await runPrivileged(session, genCmd, privOpts, {
            timeoutMs: 30_000,
            signal,
            suppressLogs: true,
          });
          if (genRes.code !== 0) {
            const rawErr = `${genRes.stderr || ""}\n${genRes.stdout || ""}`;
            const isSudoErr = /sorry, try again|incorrect password|is not in the sudoers|a password is required/i.test(rawErr);
            throw new steps.DeployError(
              isSudoErr ? "no_sudo" : "register_failed",
              steps.redactSecrets(genRes.stderr || genRes.stdout || "Failed to issue setup code", secrets),
              { step: "register", exitCode: genRes.code },
            );
          }
          const readCmd = steps.buildReadAndDeleteSetupCodeCommand(codeFile);
          const readRes = await runPrivileged(session, readCmd, privOpts, {
            timeoutMs: 15_000,
            signal,
            suppressLogs: true,
          });
          const extracted = steps.extractSetupCode(readRes.stdout, publicServerUrl);
          parser.addSecret(extracted.setupCode);
          parser.addSecret(extracted.pasteCode);
          setupCode = extracted.setupCode;
          pasteCode = extracted.pasteCode;
        }

        const registeredAccount = setupCode
          ? await maybeRegisterAccount({ serverUrl: publicServerUrl.replace(/\/+$/, ""), setupCode, pasteCode })
          : undefined;

        emit(parser.setStep("register", setupCode ? "completed" : "skipped", setupCode ? "Setup code ready" : "Skipped setup code generation"));
        emit(parser.setStep("ready", "completed", "Connected to existing Clowder server"));
        const domain = pre.existingDomain || new URL(publicServerUrl).hostname;
        return {
          ok: true,
          deployId,
          alreadyInstalled: true,
          serverUrl: publicServerUrl.replace(/\/+$/, ""),
          domain,
          version: info.version || pre.existingVersion || "",
          fingerprint,
          ...(setupCode ? { setupCode } : {}),
          ...(registeredAccount ? { registeredAccount } : {}),
        };
      }

      // Resolve domain after preflight (allows sslip using VPS detectedPublicIp when SSH target was a hostname).
      const resolvedDomain = steps.resolveDeployDomain({
        domainMode,
        customDomain: config.customDomain,
        targetHost: target.host,
        detectedPublicIp: pre.publicIp,
      });
      const expectedServerUrl = `https://${resolvedDomain}`;
      emit(parser.setStep("preflight", "completed", `VPS ready (${pre.osPrettyName}, ${pre.arch}, ${resolvedDomain})`));

      // Step 2: Resolve latest server-v* release (unless binaryPath or explicit releaseUrl is set) & upload install.sh
      throwIfAborted(signal);
      let releaseUrl = explicitReleaseUrl;
      if (!binaryPath && !releaseUrl) {
        emit(parser.setStep("install", "running", "Resolving latest clowder-server release"));
        try {
          releaseUrl = await resolveLatestServerReleaseUrl({
            fetchImpl,
            apiUrl: releaseApiUrl,
            signal,
          });
        } catch (err) {
          if (signal.aborted || err?.code === "cancelled") {
            throw createAbortError();
          }
          const code = err?.code || "install_failed";
          const msg = steps.redactSecrets(err?.message || "Failed to resolve latest clowder-server release", secrets);
          emit(parser.setStep("install", "failed", msg, {
            error: { code, message: msg, step: "install" },
          }));
          throw err;
        }
      }
      throwIfAborted(signal);
      emit(parser.setStep("install", "running", "Uploading and verifying Clowder installer"));
      const scriptContent = loadInstallScript();
      const tmpBase = installRoot ? `${installRoot}/tmp` : "/tmp";
      const randId = nodeCrypto.randomBytes(12).toString("hex");
      const remoteWorkDir = `${tmpBase}/clowder-deploy-${randId}`;
      const remoteScriptPath = `${remoteWorkDir}/install.sh`;
      const remoteCodeDir = `${tmpBase}/clowder-code-${randId}`;
      const remoteCodeFile = `${remoteCodeDir}/setup.code`;
      tempFilesToClean.push(remoteWorkDir, remoteCodeDir);

      const upload = steps.buildUploadScriptCommand(scriptContent, remoteScriptPath);
      const uploadRes = await session.exec(upload.command, {
        stdin: upload.stdin,
        timeoutMs: config.uploadTimeoutMs || DEFAULT_UPLOAD_TIMEOUT_MS,
        signal,
      });
      if (uploadRes.code !== 0) {
        const msg = steps.redactSecrets(uploadRes.stderr || uploadRes.stdout || "Failed to upload install.sh", secrets);
        emit(parser.setStep("install", "failed", msg, {
          error: { code: "install_failed", message: msg, step: "install", exitCode: uploadRes.code },
        }));
        throw new steps.DeployError(
          "install_failed",
          msg,
          {
            step: "install",
            exitCode: uploadRes.code,
            details: uploadRes.code === 42 ? "installer_checksum_mismatch" : "installer_upload_failed",
          },
        );
      }

      // Step 3: Run non-interactive install.sh (create private root-only code dir first)
      throwIfAborted(signal);
      const scriptSupportsNonInteractive = scriptContent.includes("--non-interactive");
      const scriptSupportsAutoSslip = scriptContent.includes("--domain-auto-sslip");
      const useAutoSslipFlag = Boolean(config.useDomainAutoSslipFlag && domainMode === "sslip" && scriptSupportsAutoSslip);

      const baseInstallCmd = steps.buildInstallCommand({
        scriptPath: remoteScriptPath,
        domain: resolvedDomain,
        domainAutoSslip: useAutoSslipFlag,
        nonInteractive: config.nonInteractive !== undefined ? Boolean(config.nonInteractive) : scriptSupportsNonInteractive,
        email,
        binaryPath,
        releaseUrl,
        sha256,
        setupCodeFile: remoteCodeFile,
        installRoot,
        listen: config.listen || "",
        healthWait: config.healthWait,
        httpsWait: config.httpsWait,
        publicIpOverride: config.publicIpOverride || "",
        releaseProto: config.releaseProto || "",
        allowLocalHttp: Boolean(config.allowLocalHttp),
        extraPath,
      });
      const installCmd = `umask 077 && mkdir -p -m 0700 -- ${steps.quoteShellArg(remoteCodeDir)} && ${baseInstallCmd}`;

      const installRes = await runPrivileged(session, installCmd, privOpts, {
        timeoutMs: config.installTimeoutMs || config.timeoutMs || DEFAULT_INSTALL_TIMEOUT_MS,
        signal,
        onStdout(chunk) {
          for (const evt of parser.push(chunk, "stdout")) emit(evt);
        },
        onStderr(chunk) {
          for (const evt of parser.push(chunk, "stderr")) emit(evt);
        },
      });
      for (const evt of parser.flush()) emit(evt);

      throwIfAborted(signal);
      if (installRes.code !== 0) {
        const rawCombined = `${installRes.stderr || ""}\n${installRes.stdout || ""}`;
        const isSudoErr = /sorry, try again|incorrect password|is not in the sudoers|a password is required/i.test(rawCombined);
        const errDetail = steps.redactSecrets(
          (installRes.stderr || installRes.stdout || "install.sh failed").trim().split(/\r?\n/).slice(-5).join("\n"),
          secrets,
        );
        const code = isSudoErr ? "no_sudo" : "install_failed";
        const curStep = parser.getState().step;
        emit(parser.setStep(curStep, "failed", errDetail, {
          error: { code, message: errDetail, step: curStep, exitCode: installRes.code },
        }));
        throw new steps.DeployError(code, errDetail, { step: curStep, exitCode: installRes.code });
      }

      // Step 4: Verify server health (/v1/info)
      throwIfAborted(signal);
      const healthTargetUrl = validatedHealthCheckUrl || expectedServerUrl;
      emit(parser.setStep("https", "running", `Verifying health at ${expectedServerUrl}/v1/info`));
      const info = await verifyHealth({
        healthUrl: healthTargetUrl,
        signal,
        timeoutMs: config.healthTimeoutMs || DEFAULT_HEALTH_TIMEOUT_MS,
        pollIntervalMs: config.healthPollMs || DEFAULT_HEALTH_POLL_MS,
      });
      const fingerprint = await computeFingerprint({
        serverUrl: expectedServerUrl,
        instanceId: info.instanceId,
        signal,
      });
      emit(parser.setStep("https", "completed", `Server healthy (${info.version || "ok"})`));

      // Step 5: Securely read & delete temporary setup-code file (suppressLogs=true)
      throwIfAborted(signal);
      emit(parser.setStep("register", "running", "Retrieving one-time admin setup code"));
      const readCodeCmd = steps.buildReadAndDeleteSetupCodeCommand(remoteCodeFile);
      const readCodeRes = await runPrivileged(session, readCodeCmd, privOpts, {
        timeoutMs: 15_000,
        signal,
        suppressLogs: true,
      });
      if (readCodeRes.code !== 0) {
        throw new steps.DeployError(
          "register_failed",
          "Could not read temporary setup code file from VPS.",
          { step: "register", exitCode: readCodeRes.code },
        );
      }
      const extracted = steps.extractSetupCode(readCodeRes.stdout, expectedServerUrl);
      parser.addSecret(extracted.setupCode);
      parser.addSecret(extracted.pasteCode);

      const finalServerUrl = (extracted.serverUrl || expectedServerUrl).replace(/\/+$/, "");
      const registeredAccount = await maybeRegisterAccount({
        serverUrl: finalServerUrl,
        setupCode: extracted.setupCode,
        pasteCode: extracted.pasteCode,
      });
      emit(parser.setStep("register", "completed", "Admin setup code retrieved and temporary file removed"));

      emit(parser.setStep("ready", "completed", `Clowder server ${info.version || ""} is ready at ${finalServerUrl}`));
      return {
        ok: true,
        deployId,
        alreadyInstalled: false,
        serverUrl: finalServerUrl,
        domain: resolvedDomain,
        version: info.version || "",
        fingerprint,
        setupCode: extracted.setupCode,
        ...(registeredAccount ? { registeredAccount } : {}),
      };
    } catch (err) {
      if (signal.aborted && err?.code !== "cancelled") {
        throw createAbortError();
      }
      throw err;
    } finally {
      activeDeployments.delete(deployId);
      if (session && tempFilesToClean.length > 0) {
        try {
          const cleanCmd = steps.buildDeleteRemotePathsCommand(tempFilesToClean);
          if (privOpts) {
            await runPrivileged(session, cleanCmd, privOpts, { timeoutMs: 10_000, suppressLogs: true });
          } else {
            await session.exec(cleanCmd, { timeoutMs: 10_000, suppressLogs: true });
          }
        } catch { /* best-effort cleanup */ }
      }
      if (session) {
        await session.close().catch(() => {});
      }
    }
  }

  function cancel(deployId) {
    if (typeof deployId !== "string" || !deployId) {
      return { ok: false, error: { code: "bad_input", message: "deployId is required" } };
    }
    const controller = activeDeployments.get(deployId);
    if (!controller) {
      return { ok: true, cancelled: false };
    }
    controller.abort(new Error("Deployment cancelled by user"));
    return { ok: true, cancelled: true };
  }

  function cancelAll() {
    for (const controller of activeDeployments.values()) {
      controller.abort(new Error("Deployment cancelled"));
    }
    activeDeployments.clear();
  }

  function getActiveDeployIds() {
    return [...activeDeployments.keys()];
  }

  return {
    preflight,
    deploy,
    status,
    doctor,
    cancel,
    cancelAll,
    getActiveDeployIds,
  };
}

module.exports = {
  DEFAULT_RELEASE_REPO,
  DEFAULT_RELEASE_API_URL,
  DEFAULT_RELEASE_URL,
  DEFAULT_INSTALL_SCRIPT_PATH,
  resolveLatestServerReleaseUrl,
  readInstallScriptFile,
  createVpsDeployer,
  openClowderSshSession,
  probeTlsFingerprint,
};
