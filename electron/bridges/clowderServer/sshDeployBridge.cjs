"use strict";

/**
 * Electron IPC bridge for automated VPS deployment of clowder-server.
 *
 * Registers IPC handlers matching `types/global/netcatty-bridge-vps-deploy.d.ts`:
 * - `clowder:vpsDeploy:preflight` -> Promise<VpsDeployResult<VpsDeployPreflightInfo>>
 * - `clowder:vpsDeploy:deploy`    -> Promise<VpsDeployResult<VpsDeployCompleteInfo>>
 * - `clowder:vpsDeploy:cancel`    -> Promise<VpsDeployResult<{ cancelled: boolean }>>
 * - `clowder:vpsDeploy:status`    -> Promise<VpsDeployResult<VpsDeployStatusInfo>>
 * - `clowder:vpsDeploy:doctor`    -> Promise<VpsDeployResult<VpsDeployDoctorInfo>>
 * - Progress event channel: `clowder:vpsDeploy:progress` (emits VpsDeployEvent)
 *
 * Security invariants:
 * - Blocked whenever App Lock is active (`app_locked`).
 * - Never emits secrets (passwords, private keys, passphrases, setup codes,
 *   account passwords) in progress events or error replies.
 * - Cancels in-flight deployments owned by a renderer window if that window closes.
 */

const nodeCrypto = require("node:crypto");
const { createVpsDeployer } = require("./sshDeploy.cjs");
const { redactSecrets, DEPLOY_STEPS } = require("./sshDeploySteps.cjs");

const CHANNEL_PREFIX = "clowder:vpsDeploy:";
const PROGRESS_EVENT_CHANNEL = `${CHANNEL_PREFIX}progress`;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

function formatError(err, extraSecrets = []) {
  const code = typeof err?.code === "string" && CODE_RE.test(err.code) ? err.code : "unknown";
  const rawMessage = typeof err?.message === "string" ? err.message : code;
  const message = redactSecrets(rawMessage, extraSecrets).slice(0, 500);
  const error = { code, message };
  if (typeof err?.step === "string" && DEPLOY_STEPS.includes(err.step)) error.step = err.step;
  if (typeof err?.details === "string" && err.details.length > 0) {
    error.details = redactSecrets(err.details, extraSecrets).slice(0, 300);
  }
  if (Number.isInteger(err?.exitCode)) error.exitCode = err.exitCode;
  return { ok: false, error };
}

function sanitizeRendererRegisterAccount(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  return {
    username: raw.username,
    displayName: raw.displayName,
    password: raw.password,
    ...(raw.deviceName !== undefined ? { deviceName: raw.deviceName } : {}),
  };
}

function sanitizeRendererDeployConfig(input, deployId) {
  const safe = {
    deployId,
    target: input.target,
    domainMode: input.domainMode,
  };
  if (input.customDomain !== undefined) safe.customDomain = input.customDomain;
  if (input.email !== undefined) safe.email = input.email;
  if (input.releaseSha256 !== undefined) safe.releaseSha256 = input.releaseSha256;
  if (input.sha256 !== undefined) safe.sha256 = input.sha256;
  if (input.registerAccount !== undefined) {
    safe.registerAccount = sanitizeRendererRegisterAccount(input.registerAccount);
  }
  if (input.initialProjectName !== undefined) safe.initialProjectName = input.initialProjectName;
  return safe;
}

function collectInputSecrets(input) {
  const secrets = [];
  const src = input?.target && typeof input.target === "object" ? input.target : input;
  if (src && typeof src === "object") {
    for (const key of ["password", "passphrase", "sudoPassword", "privateKey"]) {
      if (typeof src[key] === "string" && src[key].length > 0) secrets.push(src[key]);
    }
  }
  if (typeof input?.registerAccount?.password === "string" && input.registerAccount.password.length > 0) {
    secrets.push(input.registerAccount.password);
  }
  return secrets;
}

function safeEmitProgress(sender, channel, payload) {
  if (!sender || typeof sender.send !== "function") return;
  try {
    if (typeof sender.isDestroyed === "function" && sender.isDestroyed()) return;
    sender.send(channel, payload);
  } catch { /* renderer closed */ }
}

function registerHandlers(
  ipcMain,
  {
    app,
    getAppLockController,
    deployer: providedDeployer,
    resolveHost,
    registerAccount,
    sshExecutor,
    createSession,
    execCommand,
    fetchImpl,
    getTlsFingerprint,
    installScriptPath,
    installScriptContent,
    defaultReleaseUrl,
    channelPrefix = CHANNEL_PREFIX,
    progressChannel,
  } = {},
) {
  const progressEvtChannel = progressChannel || `${channelPrefix}progress`;
  const deployer = providedDeployer || createVpsDeployer({
    resolveHost,
    registerAccount,
    sshExecutor,
    createSession,
    execCommand,
    fetchImpl,
    getTlsFingerprint,
    installScriptPath,
    installScriptContent,
    defaultReleaseUrl,
    appVersion: () => (typeof app?.getVersion === "function" ? app.getVersion() : "1.2.0"),
  });

  const senderDeploys = new Map(); // webContentsId -> Set<deployId>
  const boundSenders = new Set();

  const locked = () => getAppLockController?.()?.getRuntimeState?.()?.locked === true;

  function trackDeployForSender(sender, deployId) {
    const senderId = sender?.id;
    if (!Number.isInteger(senderId)) return () => {};
    let set = senderDeploys.get(senderId);
    if (!set) {
      set = new Set();
      senderDeploys.set(senderId, set);
    }
    set.add(deployId);
    if (!boundSenders.has(senderId) && typeof sender.once === "function") {
      boundSenders.add(senderId);
      sender.once("destroyed", () => {
        const ids = senderDeploys.get(senderId);
        if (ids) {
          for (const id of ids) deployer.cancel(id);
          senderDeploys.delete(senderId);
        }
        boundSenders.delete(senderId);
      });
    }
    return () => {
      const current = senderDeploys.get(senderId);
      if (current) {
        current.delete(deployId);
        if (current.size === 0) senderDeploys.delete(senderId);
      }
    };
  }

  const handle = (name, fn) => {
    ipcMain.handle(channelPrefix + name, async (event, input) => {
      const inputSecrets = collectInputSecrets(input);
      try {
        if (locked()) return formatError({ code: "app_locked", message: "Application is locked" });
        return await fn(event, input);
      } catch (err) {
        return formatError(err, inputSecrets);
      }
    });
  };

  handle("preflight", async (event, input) => {
    const target = input?.target || input;
    return await deployer.preflight(target, {
      event,
      ...(Number.isFinite(input?.timeoutMs) ? { timeoutMs: input.timeoutMs } : {}),
    });
  });

  handle("deploy", async (event, input) => {
    if (!input || typeof input !== "object") {
      return formatError({ code: "bad_input", message: "Deploy configuration is required", step: "preflight" });
    }
    const deployId = typeof input.deployId === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(input.deployId)
      ? input.deployId
      : nodeCrypto.randomUUID();
    const untrack = trackDeployForSender(event?.sender, deployId);
    try {
      const safeConfig = sanitizeRendererDeployConfig(input, deployId);
      return await deployer.deploy(
        safeConfig,
        {
          event,
          onProgress(evt) {
            safeEmitProgress(event?.sender, progressEvtChannel, evt);
          },
        },
      );
    } finally {
      untrack();
    }
  });

  handle("cancel", async (_event, input) => {
    const deployId = typeof input === "string" ? input : input?.deployId;
    return deployer.cancel(deployId);
  });

  handle("status", async (event, input) => {
    const target = input?.target || input;
    return await deployer.status(target, {
      event,
      ...(Number.isFinite(input?.timeoutMs) ? { timeoutMs: input.timeoutMs } : {}),
      ...(input?.json !== undefined ? { json: Boolean(input.json) } : {}),
    });
  });

  handle("doctor", async (event, input) => {
    const target = input?.target || input;
    return await deployer.doctor(target, {
      event,
      ...(Number.isFinite(input?.timeoutMs) ? { timeoutMs: input.timeoutMs } : {}),
      ...(input?.json !== undefined ? { json: Boolean(input.json) } : {}),
    });
  });

  return {
    deployer,
    channelPrefix,
    progressChannel: progressEvtChannel,
  };
}

module.exports = {
  CHANNEL_PREFIX,
  PROGRESS_EVENT_CHANNEL,
  registerHandlers,
  formatError,
};
