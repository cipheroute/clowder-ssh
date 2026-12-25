"use strict";

/**
 * Fork (clowder projects): sync channel identity at the IPC boundary
 * (docs/clowder/projects-design.md 5.1, sub-stage A1b).
 *
 * Before projects, preload sent everything that was not "team" as a
 * personal call and main stored any non-"team" password in the personal
 * safeStorage file. A project id reaching that code would have overwritten
 * the owner's personal master password. Here one pattern, shared by preload
 * and main, accepts exactly `personal`, `team` (Freedom) and a project id
 * `p` + 15 base32 characters; anything else throws and is never treated as
 * the personal vault. The personal vault and Freedom keep every upstream /
 * Clowder 1.0.0 string: file names, IPC arguments, events.
 *
 * The same patterns live in the renderer domain (`SYNC_VAULT_ID_PATTERN`
 * in domain/syncVault.ts, `CLOWDER_PROJECT_FILE_NAME_PATTERN` in
 * domain/clowderProjects.ts); a test keeps the copies equal.
 */

/** Vault ids accepted at the IPC boundary (preload and main). */
const CLOUD_SYNC_VAULT_ID_PATTERN = /^(personal|team|p[a-z2-7]{15})$/;

/** Remote file of a new project: `clowder-project-<uid>.json`. */
const CLOWDER_PROJECT_SYNC_FILE_NAME_PATTERN = /^clowder-project-p[a-z2-7]{15}\.json$/;

const PERSONAL_SYNC_FILE_NAME = "netcatty-vault.json";
const TEAM_SYNC_FILE_NAME = "netcatty-team-vault.json";

/** safeStorage files in userData (upstream / Clowder 1.0.0 names). */
const PERSONAL_PASSWORD_FILE_NAME = "netcatty_cloud_sync_master_password_v1";
const TEAM_PASSWORD_FILE_NAME = "netcatty_team_cloud_sync_master_password_v1";

/** "The master password is available" events. */
const PASSWORD_AVAILABLE_CHANNEL = "netcatty:cloudSync:session:passwordAvailable";
const TEAM_PASSWORD_AVAILABLE_CHANNEL = "netcatty:cloudSync:session:passwordAvailable:team";
/** One event for every project; its single argument is the project's local id. */
const PROJECT_PASSWORD_AVAILABLE_CHANNEL = "netcatty:cloudSync:session:passwordAvailable:project";

class CloudSyncVaultIdError extends Error {
  constructor() {
    // The value is never echoed: a swapped argument could be a password.
    super("Unsupported cloud sync vault id");
    this.name = "CloudSyncVaultIdError";
  }
}

const PERSONAL_VAULT = Object.freeze({
  kind: "personal",
  id: "personal",
  /** Extra IPC arguments after the payload: none (the upstream call). */
  ipcArgs: Object.freeze([]),
  passwordAvailableChannel: PASSWORD_AVAILABLE_CHANNEL,
  passwordAvailableArgs: Object.freeze([]),
});

const TEAM_VAULT = Object.freeze({
  kind: "team",
  id: "team",
  ipcArgs: Object.freeze(["team"]),
  passwordAvailableChannel: TEAM_PASSWORD_AVAILABLE_CHANNEL,
  passwordAvailableArgs: Object.freeze([]),
});

/**
 * Resolve the vault id of a cloud sync session call.
 *
 * - `undefined` (argument omitted, the upstream personal call) and
 *   `'personal'` → the personal vault;
 * - `'team'` → Freedom (the Clowder 1.0.0 team channel);
 * - `p` + 15 base32 characters → that project (local id);
 * - anything else (including `null`, `'Team'`, `'team '`, `'../x'`) throws.
 */
function resolveCloudSyncVaultId(vaultId) {
  if (vaultId === undefined) return PERSONAL_VAULT;
  if (typeof vaultId !== "string" || !CLOUD_SYNC_VAULT_ID_PATTERN.test(vaultId)) {
    throw new CloudSyncVaultIdError();
  }
  if (vaultId === "personal") return PERSONAL_VAULT;
  if (vaultId === "team") return TEAM_VAULT;
  return Object.freeze({
    kind: "project",
    id: vaultId,
    ipcArgs: Object.freeze([vaultId]),
    passwordAvailableChannel: PROJECT_PASSWORD_AVAILABLE_CHANNEL,
    passwordAvailableArgs: Object.freeze([vaultId]),
  });
}

/**
 * safeStorage file name (in userData) of a vault's master password.
 * `names.personal` / `names.team` let main pass its own constants; the
 * defaults are the upstream / 1.0.0 names. An unknown id throws, which also
 * keeps `../` out of the path.
 */
function cloudSyncPasswordFileName(vaultId, names = {}) {
  const vault = resolveCloudSyncVaultId(vaultId);
  if (vault.kind === "personal") return names.personal || PERSONAL_PASSWORD_FILE_NAME;
  if (vault.kind === "team") return names.team || TEAM_PASSWORD_FILE_NAME;
  return `clowder_project_${vault.id}_master_password_v1`;
}

/** True for the remote file name of a new project (`clowder-project-p….json`). */
function isClowderProjectSyncFileName(fileName) {
  return typeof fileName === "string" && CLOWDER_PROJECT_SYNC_FILE_NAME_PATTERN.test(fileName);
}

/**
 * Subscription of the preload API: the event channel and a filter on its
 * arguments. Personal and Freedom keep their own payload-free events; a
 * project listens to the shared project event and reacts only to its id.
 */
function cloudSyncPasswordAvailableSubscription(vaultId) {
  const vault = resolveCloudSyncVaultId(vaultId);
  if (vault.kind !== "project") {
    return { channel: vault.passwordAvailableChannel, matches: () => true };
  }
  return {
    channel: vault.passwordAvailableChannel,
    matches: (payloadId) => payloadId === vault.id,
  };
}

module.exports = {
  CLOUD_SYNC_VAULT_ID_PATTERN,
  CLOWDER_PROJECT_SYNC_FILE_NAME_PATTERN,
  PERSONAL_SYNC_FILE_NAME,
  TEAM_SYNC_FILE_NAME,
  PERSONAL_PASSWORD_FILE_NAME,
  TEAM_PASSWORD_FILE_NAME,
  PASSWORD_AVAILABLE_CHANNEL,
  TEAM_PASSWORD_AVAILABLE_CHANNEL,
  PROJECT_PASSWORD_AVAILABLE_CHANNEL,
  CloudSyncVaultIdError,
  resolveCloudSyncVaultId,
  cloudSyncPasswordFileName,
  isClowderProjectSyncFileName,
  cloudSyncPasswordAvailableSubscription,
};
