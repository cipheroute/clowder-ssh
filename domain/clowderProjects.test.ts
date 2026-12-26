import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  addClowderProject,
  CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY,
  clowderProjectFileNameForUid,
  clowderProjectLocalStorageKey,
  emptyClowderProjectsRegistry,
  findClowderProjectEntry,
  generateClowderProjectId,
  isClowderProjectId,
  listClowderBucketProjects,
  listClowderProjectEntries,
  markClowderProjectLeft,
  parseClowderProjectsRegistry,
  readClowderProjectsRegistry,
  writeClowderProjectsRegistry,
  type ClowderProject,
  type ClowderProjectsRegistry,
  type ClowderProjectsStoragePort,
} from "./clowderProjects.ts";
import { SYNC_STORAGE_KEYS } from "./sync.ts";
import {
  convergentSyncLockNameForVault,
  getSyncRemoteTarget,
  isSameSyncVaultChannel,
  logicalSyncVaultChannelStorageKey,
  logicalSyncVaultStorageKey,
  resolveSyncVault,
  SYNC_VAULT_ID_PATTERN,
  syncVaultChannelStorageKey,
  syncVaultStorageKey,
  SyncVaultResolveError,
} from "./syncVault.ts";
import {
  STORAGE_KEY_TEAM_SYNC_AGREEMENT,
  STORAGE_KEY_TEAM_SYNC_CONFIG,
  STORAGE_KEY_TEAM_SYNC_RESTORE_EPOCH,
} from "../infrastructure/config/storageKeys.ts";
import { TEAM_SYNC_ROUND_LOCK_NAME } from "../application/state/teamSyncRoundLock.ts";
import {
  runClowderProjectsM0,
  runClowderProjectsStartup,
} from "../application/state/projects/clowderProjectsStartup.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const P_A = "paaaaaaaaaaaaaaa";
const P_B = "pbbbbbbbbbbbbbbb";
const P_C = "pccccccccccccccc";
const P_SRV = "psrvsrvsrvsrvsrv";

function bucketProject(id: string, extra: Partial<ClowderProject> = {}): ClowderProject {
  return {
    id: id as ClowderProject["id"],
    uid: id as ClowderProject["uid"],
    type: "bucket",
    name: `Project ${id}`,
    fileName: `clowder-project-${id}.json`,
    createdAt: 1_700_000_000_000,
    ...extra,
  };
}

function registryWith(...projects: unknown[]): ClowderProjectsRegistry {
  return { v: 1, projects };
}

class MemoryStorage implements ClowderProjectsStoragePort {
  readonly values = new Map<string, string>();
  writes: Array<[string, string]> = [];
  refuseWrites = false;

  constructor(initial: Record<string, unknown> = {}) {
    for (const [key, value] of Object.entries(initial)) {
      this.values.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
  }

  readString(key: string): string | null {
    return this.values.has(key) ? this.values.get(key)! : null;
  }

  writeString(key: string, value: string): boolean {
    this.writes.push([key, value]);
    if (this.refuseWrites) return false;
    this.values.set(key, value);
    return true;
  }

  registry(): unknown {
    const raw = this.values.get(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY);
    return raw === undefined ? undefined : JSON.parse(raw);
  }

  snapshotWithoutRegistry(): Record<string, string> {
    return Object.fromEntries([...this.values].filter(([key]) => key !== CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY));
  }
}

/** A 1.0.0 device with Freedom set up on group "Freedom" (team channel keys only). */
const FREEDOM_DEVICE: Record<string, unknown> = {
  netcatty_team_sync_config_v1: { groupPath: "Freedom", joinDisabled: false },
  "netcatty_team_v1::netcatty_master_key_config_v1": { salt: "s", verificationHash: "h", kdf: "PBKDF2" },
  "netcatty_team_v1::netcatty_provider_s3_v1": { provider: "s3", status: "connected", config: { bucket: "b" } },
  // Personal channel, untouched by M0.
  netcatty_master_key_config_v1: { salt: "personal" },
  netcatty_provider_s3_v1: { provider: "s3", status: "connected", config: { bucket: "personal" } },
  netcatty_device_id_v1: "device-1",
};

// ---------------------------------------------------------------------------
// G1: golden strings of the personal channel and Freedom (5.1, 5.3)
// ---------------------------------------------------------------------------

test("G1 golden personal and team strings", () => {
  for (const registry of [null, emptyClowderProjectsRegistry(), registryWith(bucketProject(P_A))]) {
    const personal = resolveSyncVault("personal", registry);
    assert.equal(personal.id, "personal");
    assert.equal(personal.kind, "personal");
    assert.equal(personal.uid, null);
    assert.equal(personal.isFreedom, false);
    assert.equal(personal.managerStoragePrefix, "");
    assert.deepEqual({ ...personal.remoteTarget }, {
      fileName: "netcatty-vault.json",
      gistDescription: "Netcatty Encrypted Vault (DO NOT EDIT MANUALLY)",
    });
    assert.equal(personal.passwordFileName, "netcatty_cloud_sync_master_password_v1");
    assert.equal(personal.passwordIpcVaultArg, null);
    assert.equal(personal.passwordAvailableChannel, "netcatty:cloudSync:session:passwordAvailable");
    assert.deepEqual([...personal.builtinProviders], ["github", "google", "onedrive", "webdav", "s3"]);
    assert.equal(personal.pluginProviders, true);
    assert.equal(personal.convergentSync, true);
    assert.equal(personal.convergentLockName, "netcatty-convergent-sync-v2");
    assert.equal(personal.teamBackup, null);
    assert.equal(personal.snapshotLimit, 5);
    assert.equal(personal.teamSyncConfigStorageKey, null);
    assert.equal(personal.teamSyncAgreementStorageKey, null);
    assert.equal(personal.projectLocalStoragePrefix, null);
    assert.equal(syncVaultChannelStorageKey(personal, "netcatty_master_key_config_v1"), "netcatty_master_key_config_v1");
    assert.equal(syncVaultChannelStorageKey(personal, "netcatty_provider_s3_v1"), "netcatty_provider_s3_v1");
    assert.equal(syncVaultChannelStorageKey(personal, "netcatty_device_id_v1"), "netcatty_device_id_v1");

    const team = resolveSyncVault("team", registry);
    assert.equal(team.id, "team");
    assert.equal(team.kind, "project");
    assert.equal(team.uid, "team");
    assert.equal(team.isFreedom, true);
    assert.equal(team.managerStoragePrefix, "netcatty_team_v1::");
    assert.deepEqual({ ...team.remoteTarget }, {
      fileName: "netcatty-team-vault.json",
      gistDescription: "Netcatty Team Vault (DO NOT EDIT MANUALLY)",
    });
    assert.equal(team.passwordFileName, "netcatty_team_cloud_sync_master_password_v1");
    assert.equal(team.passwordIpcVaultArg, "team");
    assert.equal(team.passwordAvailableChannel, "netcatty:cloudSync:session:passwordAvailable:team");
    assert.deepEqual([...team.builtinProviders], ["github", "google", "onedrive", "webdav", "s3"]);
    assert.equal(team.pluginProviders, false);
    assert.equal(team.convergentSync, false);
    assert.equal(team.convergentLockName, "netcatty-team-v1-convergent-sync-v2");
    assert.deepEqual({ ...team.teamBackup }, { reason: "before_team_sync", scope: null });
    assert.equal(team.snapshotLimit, 5);
    assert.equal(team.teamSyncConfigStorageKey, "netcatty_team_sync_config_v1");
    assert.equal(team.teamSyncAgreementStorageKey, "netcatty_team_sync_agreement_v1");
    assert.equal(team.projectLocalStoragePrefix, "clowder_project_local_v1:team::");
    assert.equal(syncVaultChannelStorageKey(team, "netcatty_master_key_config_v1"), "netcatty_team_v1::netcatty_master_key_config_v1");
    assert.equal(syncVaultChannelStorageKey(team, "netcatty_provider_s3_v1"), "netcatty_team_v1::netcatty_provider_s3_v1");
    assert.equal(syncVaultChannelStorageKey(team, "netcatty_sync_base_payload_v1"), "netcatty_team_v1::netcatty_sync_base_payload_v1");
    // The device identity is shared by every channel.
    assert.equal(syncVaultChannelStorageKey(team, "netcatty_device_id_v1"), "netcatty_device_id_v1");
    assert.equal(syncVaultChannelStorageKey(team, "netcatty_device_name_v1"), "netcatty_device_name_v1");
  }

  // Shared by every project, unchanged from 1.0.0.
  assert.equal(STORAGE_KEY_TEAM_SYNC_CONFIG, "netcatty_team_sync_config_v1");
  assert.equal(STORAGE_KEY_TEAM_SYNC_AGREEMENT, "netcatty_team_sync_agreement_v1");
  assert.equal(STORAGE_KEY_TEAM_SYNC_RESTORE_EPOCH, "netcatty_team_sync_restore_epoch_v1");
  assert.equal(TEAM_SYNC_ROUND_LOCK_NAME, "netcatty-team-sync-round");
  assert.equal(clowderProjectLocalStorageKey("team", "space_members_v1"), "clowder_project_local_v1:team::space_members_v1");
  assert.equal(clowderProjectLocalStorageKey("team", "migration_v1"), "clowder_project_local_v1:team::migration_v1");
  assert.equal(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, "clowder_projects_v1");
});

test("resolveSyncVault agrees with the 1.0.0 channel helpers", () => {
  for (const vaultId of ["personal", "team"] as const) {
    const channel = resolveSyncVault(vaultId, null);
    assert.deepEqual({ ...channel.remoteTarget }, { ...getSyncRemoteTarget(vaultId) });
    assert.equal(channel.convergentLockName, convergentSyncLockNameForVault(vaultId));
    for (const key of [...Object.values(SYNC_STORAGE_KEYS), "netcatty_sync_history_v1", "x"]) {
      assert.equal(syncVaultChannelStorageKey(channel, key), syncVaultStorageKey(vaultId, key), key);
    }
  }
  assert.equal(resolveSyncVault("team", null).teamSyncConfigStorageKey, STORAGE_KEY_TEAM_SYNC_CONFIG);
  assert.equal(resolveSyncVault("team", null).teamSyncAgreementStorageKey, STORAGE_KEY_TEAM_SYNC_AGREEMENT);
});

test("Freedom resolves without a registry entry; a stage-B team entry is refused", () => {
  assert.equal(resolveSyncVault("team", undefined).isFreedom, true);
  assert.equal(resolveSyncVault("team", markClowderProjectLeft(null, "team")).isFreedom, true);
  // A malformed team entry never changes the Freedom strings.
  const broken = registryWith({ id: "team", uid: "team", type: "bucket", name: "F", fileName: "netcatty-vault.json", createdAt: 1 });
  assert.equal(resolveSyncVault("team", broken).remoteTarget.fileName, "netcatty-team-vault.json");
  const server = registryWith({ id: "team", uid: P_A, type: "server", name: "Freedom" });
  assert.throws(() => resolveSyncVault("team", server), (error: unknown) =>
    error instanceof SyncVaultResolveError && error.reason === "unsupportedProjectType");
});

// ---------------------------------------------------------------------------
// G2: project channel strings
// ---------------------------------------------------------------------------

test("G2 project channel strings from local id and registry fileName", () => {
  const registry = registryWith(
    bucketProject("team", { uid: "team", fileName: "netcatty-team-vault.json", name: "Freedom" }),
    bucketProject(P_A, { name: "Проект 2" }),
    // Another team joined by invite: new local id, uid and file of that team.
    bucketProject(P_B, { uid: "team", fileName: "netcatty-team-vault.json", name: "Their team" }),
  );

  const own = resolveSyncVault(P_A, registry);
  assert.equal(own.id, P_A);
  assert.equal(own.kind, "project");
  assert.equal(own.uid, P_A);
  assert.equal(own.isFreedom, false);
  assert.equal(own.managerStoragePrefix, `clowder_project_v1:${P_A}::`);
  assert.equal(own.remoteTarget.fileName, `clowder-project-${P_A}.json`);
  assert.equal(own.remoteTarget.gistDescription, `Clowder Project ${P_A} (DO NOT EDIT MANUALLY)`);
  assert.equal(own.passwordFileName, `clowder_project_${P_A}_master_password_v1`);
  assert.equal(own.passwordIpcVaultArg, P_A);
  assert.equal(own.passwordAvailableChannel, "netcatty:cloudSync:session:passwordAvailable:project");
  assert.deepEqual([...own.builtinProviders], ["s3", "webdav"]);
  assert.equal(own.pluginProviders, false);
  assert.equal(own.convergentSync, false);
  assert.equal(own.convergentLockName, `clowder-project-${P_A}-convergent-sync-v2`);
  assert.deepEqual({ ...own.teamBackup }, { reason: "before_team_sync", scope: P_A });
  assert.equal(own.snapshotLimit, 2);
  assert.equal(own.teamSyncConfigStorageKey, `clowder_project_local_v1:${P_A}::team_sync_config_v1`);
  assert.equal(own.teamSyncAgreementStorageKey, `clowder_project_local_v1:${P_A}::team_sync_agreement_v1`);
  assert.equal(own.projectLocalStoragePrefix, `clowder_project_local_v1:${P_A}::`);
  assert.equal(syncVaultChannelStorageKey(own, "netcatty_master_key_config_v1"), `clowder_project_v1:${P_A}::netcatty_master_key_config_v1`);
  assert.equal(syncVaultChannelStorageKey(own, "netcatty_device_id_v1"), "netcatty_device_id_v1");

  // Every device-local string comes from the local id; only the remote file
  // follows the foreign team's uid.
  const foreign = resolveSyncVault(P_B, registry);
  assert.equal(foreign.uid, "team");
  assert.equal(foreign.isFreedom, false);
  assert.equal(foreign.remoteTarget.fileName, "netcatty-team-vault.json");
  assert.equal(foreign.managerStoragePrefix, `clowder_project_v1:${P_B}::`);
  assert.equal(foreign.passwordFileName, `clowder_project_${P_B}_master_password_v1`);
  assert.equal(foreign.passwordIpcVaultArg, P_B);
  assert.equal(foreign.convergentLockName, `clowder-project-${P_B}-convergent-sync-v2`);
  assert.deepEqual({ ...foreign.teamBackup }, { reason: "before_team_sync", scope: P_B });
  assert.equal(foreign.teamSyncConfigStorageKey, `clowder_project_local_v1:${P_B}::team_sync_config_v1`);

  // Freedom itself is untouched by the other entries.
  assert.equal(resolveSyncVault("team", registry).managerStoragePrefix, "netcatty_team_v1::");

  // Prefixes of different channels never start one another.
  const prefixes = ["netcatty_team_v1::", own.managerStoragePrefix, foreign.managerStoragePrefix, own.projectLocalStoragePrefix!, "clowder_project_local_v1:team::"];
  for (const a of prefixes) {
    for (const b of prefixes) {
      if (a !== b) assert.equal(a.startsWith(b), false, `${a} starts with ${b}`);
    }
  }
});

test("G2 a project entry whose file is not its own is refused", () => {
  const cases: unknown[] = [
    bucketProject(P_A, { fileName: "netcatty-vault.json" }),
    bucketProject(P_A, { fileName: "netcatty-team-vault.json" }),
    bucketProject(P_A, { fileName: `clowder-project-${P_B}.json` }),
    bucketProject(P_A, { fileName: `../clowder-project-${P_A}.json` }),
    bucketProject(P_A, { uid: P_B }), // file of another uid
    bucketProject(P_A, { uid: "Team" as never }),
    bucketProject(P_A, { name: 5 as never }),
    bucketProject(P_A, { createdAt: Number.NaN }),
  ];
  for (const entry of cases) {
    assert.throws(() => resolveSyncVault(P_A, registryWith(entry)), (error: unknown) =>
      error instanceof SyncVaultResolveError && error.reason === "invalidProject", JSON.stringify(entry));
  }
  assert.throws(() => resolveSyncVault(P_A, registryWith(bucketProject(P_A), bucketProject(P_A))), (error: unknown) =>
    error instanceof SyncVaultResolveError && error.reason === "duplicateProject");
  // B4: a server entry without its server link is malformed (clowderProjects.server.test.ts).
  assert.throws(() => resolveSyncVault(P_A, registryWith({ id: P_A, type: "server", name: "S" })), (error: unknown) =>
    error instanceof SyncVaultResolveError && error.reason === "invalidProject");
});

test("A1c storage keys of a channel map back only to that channel", () => {
  const registry = registryWith(bucketProject(P_A), bucketProject(P_B));
  const channels = [
    resolveSyncVault("personal", registry),
    resolveSyncVault("team", registry),
    resolveSyncVault(P_A, registry),
    resolveSyncVault(P_B, registry),
  ];
  const logicalKeys = [...Object.values(SYNC_STORAGE_KEYS), "netcatty_sync_history_v1", "netcatty.sync.accountId.s3", "x"];
  for (const owner of channels) {
    for (const key of logicalKeys) {
      const physical = syncVaultChannelStorageKey(owner, key);
      for (const reader of channels) {
        const shared = key === SYNC_STORAGE_KEYS.DEVICE_ID || key === SYNC_STORAGE_KEYS.DEVICE_NAME;
        assert.equal(
          logicalSyncVaultChannelStorageKey(reader, physical),
          reader === owner || shared ? key : null,
          `${owner.id} ${key} read by ${reader.id}`,
        );
      }
    }
  }
  // Personal and Freedom agree with the 1.0.0 helper on every key that is
  // not a p… project's.
  const physicalKeys = [
    ...logicalKeys,
    ...logicalKeys.map((key) => `netcatty_team_v1::${key}`),
    "clowder_project_local_v1:team::space_members_v1",
    "netcatty_team_sync_config_v1",
  ];
  for (const vaultId of ["personal", "team"] as const) {
    for (const key of physicalKeys) {
      assert.equal(
        logicalSyncVaultChannelStorageKey(resolveSyncVault(vaultId, null), key),
        logicalSyncVaultStorageKey(vaultId, key),
        `${vaultId} ${key}`,
      );
    }
  }
  assert.equal(isSameSyncVaultChannel(channels[2], resolveSyncVault(P_A, registryWith(bucketProject(P_A, { name: "Renamed" })))), true);
  assert.equal(isSameSyncVaultChannel(channels[2], channels[3]), false);
  assert.equal(isSameSyncVaultChannel(channels[1], resolveSyncVault("team", null)), true);
});

// ---------------------------------------------------------------------------
// G3: unknown ids
// ---------------------------------------------------------------------------

test("G3 unknown ids rejected", () => {
  const registry = registryWith(bucketProject(P_A));
  const invalid: unknown[] = [
    "",
    "Team",
    "p123",
    `P${"a".repeat(15)}`,
    "../x",
    "pabc:defghijklmn",
    "team ",
    " team",
    "TEAM",
    "personal ",
    `p${"a".repeat(14)}`,
    `p${"a".repeat(16)}`,
    `p${"0".repeat(15)}`,
    `p${"A".repeat(15)}`,
    "team/../a",
    `${P_A}\n`,
    undefined,
    null,
    42,
    {},
  ];
  for (const id of invalid) {
    assert.equal(isClowderProjectId(id), false, JSON.stringify(id));
    assert.equal(typeof id === "string" && SYNC_VAULT_ID_PATTERN.test(id), false, JSON.stringify(id));
    assert.throws(() => resolveSyncVault(id, registry), (error: unknown) =>
      error instanceof SyncVaultResolveError && error.reason === "invalidId", JSON.stringify(id));
  }
  // Well-formed, but no project of this device: refused, never personal.
  for (const registryValue of [registry, null]) {
    assert.throws(() => resolveSyncVault(P_C, registryValue), (error: unknown) =>
      error instanceof SyncVaultResolveError && error.reason === "unknownProject");
  }
  // Ids are checked before they become storage keys.
  assert.throws(() => clowderProjectLocalStorageKey("../x", "space_members_v1"), TypeError);
  assert.throws(() => clowderProjectLocalStorageKey("Team", "removals_v1"), TypeError);
  assert.throws(() => addClowderProject(null, bucketProject("../x")), TypeError);
  assert.throws(() => addClowderProject(null, bucketProject("p123")), TypeError);
  assert.throws(() => markClowderProjectLeft(null, "team "), TypeError);
  assert.equal(clowderProjectFileNameForUid("Team"), null);
  assert.equal(isClowderProjectId("team"), true);
  assert.equal(isClowderProjectId(P_A), true);
  assert.equal(isClowderProjectId("personal"), false);
});

test("generated project ids match the id pattern", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i += 1) {
    const id = generateClowderProjectId();
    assert.ok(isClowderProjectId(id), id);
    assert.ok(id.startsWith("p") && id.length === 16);
    seen.add(id);
  }
  assert.equal(seen.size, 200);
  assert.equal(generateClowderProjectId(() => new Uint8Array(15).fill(255)), `p${"7".repeat(15)}`);
  assert.equal(generateClowderProjectId(() => new Uint8Array(15)), `p${"a".repeat(15)}`);
  assert.throws(() => generateClowderProjectId(() => new Uint8Array(3)), RangeError);
});

// ---------------------------------------------------------------------------
// R1: rewriting keeps what this version does not know
// ---------------------------------------------------------------------------

test("R1 registry rewrite keeps unknown fields and unknown-type entries", () => {
  const stored = {
    v: 1,
    futureTopLevel: { flag: true, list: [1, 2] },
    projects: [
      { ...bucketProject("team", { name: "Freedom", fileName: "netcatty-team-vault.json" }), futureEntryField: "keep me" },
      { id: P_SRV, uid: P_SRV, type: "server", name: "On a server", server: { serverId: "s1", projectId: "x", role: "owner" } },
      { id: P_C, uid: P_C, type: "hologram", name: "From the future", whatever: [1] },
      "not an object",
      { id: "../evil", type: "bucket" },
    ],
    left: [P_B, { odd: true }],
  };
  const storage = new MemoryStorage({ [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]: stored });
  const read = readClowderProjectsRegistry(storage);
  assert.equal(read.status, "ok");
  if (read.status !== "ok") return;

  const statuses = listClowderProjectEntries(read.registry).map((entry) => entry.status);
  // B4: the server entry lacks createdAt and a server project id: malformed, kept all the same.
  assert.deepEqual(statuses, ["bucket", "invalid", "unknownType", "invalid", "invalid"]);
  assert.deepEqual(listClowderBucketProjects(read.registry).map((project) => project.id), ["team"]);
  const server = findClowderProjectEntry(read.registry, P_SRV);
  assert.equal(server?.status, "invalid");

  // Add a project: everything stored stays, the new entry is appended.
  const added = addClowderProject(read.registry, bucketProject(P_A, { futureOwnField: 1 }));
  assert.ok(writeClowderProjectsRegistry(storage, added));
  assert.deepEqual(storage.registry(), {
    ...stored,
    projects: [...stored.projects, { ...bucketProject(P_A), futureOwnField: 1 }],
  });

  // Leave a project: only its entry goes, the id joins `left`.
  const reread = readClowderProjectsRegistry(storage);
  assert.equal(reread.status, "ok");
  if (reread.status !== "ok") return;
  const afterLeave = markClowderProjectLeft(reread.registry, "team");
  assert.ok(writeClowderProjectsRegistry(storage, afterLeave));
  assert.deepEqual(storage.registry(), {
    ...stored,
    projects: [...stored.projects.slice(1), { ...bucketProject(P_A), futureOwnField: 1 }],
    left: [P_B, { odd: true }, "team"],
  });

  // M0 adding Freedom keeps the same unknown content.
  const m0Storage = new MemoryStorage({
    ...FREEDOM_DEVICE,
    [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]: { ...stored, projects: stored.projects.slice(1), left: undefined },
  });
  assert.equal(runClowderProjectsM0(m0Storage, 42), "addedFreedom");
  assert.deepEqual(m0Storage.registry(), {
    v: 1,
    futureTopLevel: stored.futureTopLevel,
    projects: [
      ...stored.projects.slice(1),
      { id: "team", uid: "team", type: "bucket", name: "Freedom", fileName: "netcatty-team-vault.json", createdAt: 42 },
    ],
  });
});

test("registry: duplicates are never accepted, joining again leaves `left`", () => {
  const registry = registryWith(bucketProject(P_A));
  assert.throws(() => addClowderProject(registry, bucketProject(P_A)), /already in the registry/);
  // Not even next to an entry this version cannot use.
  assert.throws(() => addClowderProject(registryWith({ id: P_A, type: "server" }), bucketProject(P_A)), /already/);
  assert.throws(() => addClowderProject(null, { ...bucketProject(P_A), type: "server" } as unknown as ClowderProject), TypeError);
  const duplicated = registryWith(bucketProject(P_A), bucketProject(P_A, { name: "again" }));
  assert.deepEqual(listClowderProjectEntries(duplicated).map((entry) => entry.status), ["duplicate", "duplicate"]);
  assert.deepEqual(listClowderBucketProjects(duplicated), []);

  const left = markClowderProjectLeft(registry, P_A);
  assert.deepEqual(left, { v: 1, projects: [], left: [P_A] });
  assert.deepEqual(markClowderProjectLeft(left, P_A).left, [P_A]);
  assert.deepEqual(addClowderProject(left, bucketProject(P_A)), { v: 1, projects: [bucketProject(P_A)] });
  // The input registry is never mutated.
  assert.deepEqual(registry, registryWith(bucketProject(P_A)));
});

test("registry: what this version cannot read is never written over", () => {
  assert.deepEqual(parseClowderProjectsRegistry(null), { status: "missing" });
  assert.deepEqual(parseClowderProjectsRegistry("{not json"), { status: "unreadable", reason: "invalidJson" });
  assert.deepEqual(parseClowderProjectsRegistry("[]"), { status: "unreadable", reason: "invalidShape" });
  assert.deepEqual(parseClowderProjectsRegistry('{"v":2,"projects":[]}'), { status: "unreadable", reason: "unsupportedVersion" });
  assert.deepEqual(parseClowderProjectsRegistry('{"v":1}'), { status: "unreadable", reason: "invalidShape" });
  assert.deepEqual(parseClowderProjectsRegistry('{"v":1,"projects":[],"left":"team"}'), { status: "unreadable", reason: "invalidShape" });
  assert.throws(() => writeClowderProjectsRegistry(new MemoryStorage(), { v: 2 } as never), TypeError);

  for (const raw of ["{not json", '{"v":2,"projects":[{"id":"team"}]}', '{"v":1,"projects":{}}']) {
    const storage = new MemoryStorage({ ...FREEDOM_DEVICE, [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]: raw });
    assert.equal(runClowderProjectsM0(storage, 1), "registryUnreadable");
    assert.deepEqual(storage.writes, []);
    assert.equal(storage.values.get(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY), raw);
  }
});

// ---------------------------------------------------------------------------
// M0 (6.1)
// ---------------------------------------------------------------------------

test("M0-1 team configured → team entry with uid team and netcatty-team-vault.json", () => {
  const storage = new MemoryStorage(FREEDOM_DEVICE);
  const before = storage.snapshotWithoutRegistry();
  assert.equal(runClowderProjectsM0(storage, 1_760_000_000_000), "addedFreedom");
  assert.deepEqual(storage.registry(), {
    v: 1,
    projects: [{
      id: "team",
      uid: "team",
      type: "bucket",
      name: "Freedom",
      fileName: "netcatty-team-vault.json",
      createdAt: 1_760_000_000_000,
    }],
  });
  // Only the registry is written; no other key changes.
  assert.deepEqual(storage.writes.map(([key]) => key), [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]);
  assert.deepEqual(storage.snapshotWithoutRegistry(), before);
  const read = readClowderProjectsRegistry(storage);
  assert.equal(read.status, "ok");
  if (read.status === "ok") {
    assert.deepEqual(listClowderBucketProjects(read.registry).map((project) => project.id), ["team"]);
    assert.equal(resolveSyncVault("team", read.registry).remoteTarget.fileName, "netcatty-team-vault.json");
  }
  // Running again changes nothing.
  assert.equal(runClowderProjectsM0(storage, 2), "unchanged");
  assert.equal(storage.writes.length, 1);

  // Each sign of a set-up Freedom is enough on its own.
  const signs: Array<[string, Record<string, unknown>, string]> = [
    ["group only", { netcatty_team_sync_config_v1: { groupPath: " Work/Freedom/ " } }, "Work/Freedom"],
    ["master key only", { "netcatty_team_v1::netcatty_master_key_config_v1": { salt: "s" } }, "Команда"],
    ["provider only", { "netcatty_team_v1::netcatty_provider_webdav_v1": { provider: "webdav", config: { endpoint: "e" } } }, "Команда"],
    ["provider tokens", { "netcatty_team_v1::netcatty_provider_github_v1": { provider: "github", tokens: { accessToken: "enc" } } }, "Команда"],
    ["not selected, but a key", {
      netcatty_team_sync_config_v1: { groupPath: null, joinDisabled: true },
      "netcatty_team_v1::netcatty_master_key_config_v1": { salt: "s" },
    }, "Команда"],
  ];
  for (const [label, initial, name] of signs) {
    const device = new MemoryStorage(initial);
    assert.equal(runClowderProjectsM0(device, 7), "addedFreedom", label);
    assert.deepEqual(device.registry(), {
      v: 1,
      projects: [{ id: "team", uid: "team", type: "bucket", name, fileName: "netcatty-team-vault.json", createdAt: 7 }],
    }, label);
  }

  // Freedom added after projects already in the registry goes last.
  const withProject = new MemoryStorage({ ...FREEDOM_DEVICE, [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]: registryWith(bucketProject(P_A)) });
  assert.equal(runClowderProjectsM0(withProject, 3), "addedFreedom");
  assert.deepEqual((withProject.registry() as ClowderProjectsRegistry).projects.map((entry) => (entry as ClowderProject).id), [P_A, "team"]);
});

test("M0-2 nothing configured → empty registry, M0 not rerun", () => {
  const notConfigured: Array<[string, Record<string, unknown>]> = [
    ["fresh install", {}],
    ["personal sync only", {
      netcatty_master_key_config_v1: { salt: "personal" },
      netcatty_provider_s3_v1: { provider: "s3", config: { bucket: "personal" } },
      netcatty_sync_config_v2: { autoSync: true },
    }],
    ["not selected, disconnected", {
      netcatty_team_sync_config_v1: { groupPath: null, joinDisabled: true },
      "netcatty_team_v1::netcatty_provider_s3_v1": { provider: "s3", status: "disconnected" },
      "netcatty_team_v1::netcatty_device_id_v1": "ignored",
    }],
    ["unreadable team keys", {
      netcatty_team_sync_config_v1: "{broken",
      "netcatty_team_v1::netcatty_master_key_config_v1": "null",
    }],
  ];
  for (const [label, initial] of notConfigured) {
    const storage = new MemoryStorage(initial);
    const before = storage.snapshotWithoutRegistry();
    assert.equal(runClowderProjectsM0(storage, 1), "createdEmpty", label);
    assert.deepEqual(storage.registry(), { v: 1, projects: [] }, label);
    assert.deepEqual(storage.snapshotWithoutRegistry(), before, label);
    // The next start finds the registry and writes nothing.
    assert.equal(runClowderProjectsM0(storage, 2), "unchanged", label);
    assert.equal(runClowderProjectsM0(storage, 3), "unchanged", label);
    assert.equal(storage.writes.length, 1, label);
  }

  // A refused write is reported and retried at the next start.
  const full = new MemoryStorage();
  full.refuseWrites = true;
  assert.equal(runClowderProjectsM0(full, 1), "writeFailed");
  full.refuseWrites = false;
  assert.equal(runClowderProjectsM0(full, 2), "createdEmpty");
});

test("M0-3 team in left → not re-added", () => {
  const storage = new MemoryStorage({
    ...FREEDOM_DEVICE,
    [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]: { v: 1, projects: [], left: ["team"] },
  });
  assert.equal(runClowderProjectsM0(storage, 1), "unchanged");
  assert.deepEqual(storage.writes, []);
  assert.deepEqual(storage.registry(), { v: 1, projects: [], left: ["team"] });

  // Leaving through the registry has the same effect.
  const joined = new MemoryStorage(FREEDOM_DEVICE);
  assert.equal(runClowderProjectsM0(joined, 1), "addedFreedom");
  const read = readClowderProjectsRegistry(joined);
  assert.equal(read.status, "ok");
  if (read.status !== "ok") return;
  assert.ok(writeClowderProjectsRegistry(joined, markClowderProjectLeft(read.registry, "team")));
  assert.equal(runClowderProjectsM0(joined, 2), "unchanged");
  assert.deepEqual(joined.registry(), { v: 1, projects: [], left: ["team"] });

  // A team entry this version cannot use is not duplicated either.
  for (const entry of [{ id: "team", uid: P_A, type: "server", name: "F" }, { id: "team", type: "bucket" }]) {
    const odd = new MemoryStorage({ ...FREEDOM_DEVICE, [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]: registryWith(entry) });
    assert.equal(runClowderProjectsM0(odd, 1), "unchanged");
    assert.deepEqual(odd.writes, []);
  }
});

test("M0-4 registry without team, team configured later → added", () => {
  const storage = new MemoryStorage({ netcatty_device_id_v1: "device-1" });
  assert.equal(runClowderProjectsM0(storage, 1), "createdEmpty");
  assert.equal(runClowderProjectsM0(storage, 2), "unchanged");

  // The user sets Freedom up in the team tab (1.0.0 keys only).
  storage.values.set("netcatty_team_sync_config_v1", JSON.stringify({ groupPath: "Freedom", joinDisabled: false }));
  assert.equal(runClowderProjectsM0(storage, 3), "addedFreedom");
  assert.deepEqual(storage.registry(), {
    v: 1,
    projects: [{ id: "team", uid: "team", type: "bucket", name: "Freedom", fileName: "netcatty-team-vault.json", createdAt: 3 }],
  });
  assert.equal(runClowderProjectsM0(storage, 4), "unchanged");
  assert.equal(storage.writes.length, 2);
});

test("M0-5 (fix live-4) a device that joins Freedom after start gets the registry entry without a restart", async () => {
  const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  // The main window watches Freedom's group from start (the hook of AppSideEffects).
  assert.match(
    source("../application/state/projects/useClowderProjectsStartup.ts"),
    /runClowderProjectsStartup\(\);\n\s+return [^\n]*watchFreedomGroupForM0\(window\)/,
  );
  const { watchFreedomGroupForM0 } = await import("../application/state/projects/clowderProjectsStartup.ts");
  const target = new EventTarget();
  const storage = new MemoryStorage({ netcatty_device_id_v1: "device-1" });
  // At start nothing is set up: an empty registry.
  assert.equal(runClowderProjectsStartup(storage, () => 1), "createdEmpty");
  const stop = watchFreedomGroupForM0(target, storage, () => 5);
  const changed = (key: string, sameWindow: boolean) => {
    target.dispatchEvent(sameWindow
      ? new CustomEvent("netcatty:local-storage-adapter-changed", { detail: { key } })
      : Object.assign(new Event("storage"), { key }));
  };
  try {
    // The team key and the cloud set up in Settings → Команда: no group yet, nothing written.
    storage.values.set("netcatty_team_v1::netcatty_master_key_config_v1", JSON.stringify({ salt: "s" }));
    changed("netcatty_team_v1::netcatty_master_key_config_v1", false);
    storage.values.set("netcatty_team_sync_config_v1", JSON.stringify({ groupPath: null, joinDisabled: false }));
    changed("netcatty_team_sync_config_v1", false);
    assert.deepEqual(storage.registry(), { v: 1, projects: [] }, "named after the group, so only once a group is stored");
    // The join round adopts the team file's group (this window: the adapter's event).
    storage.values.set("netcatty_team_sync_config_v1", JSON.stringify({ groupPath: "Freedom", joinDisabled: false }));
    changed("netcatty_team_sync_config_v1", true);
    assert.deepEqual(storage.registry(), {
      v: 1,
      projects: [{ id: "team", uid: "team", type: "bucket", name: "Freedom", fileName: "netcatty-team-vault.json", createdAt: 5 }],
    });
    // Idempotent: another change of the group writes nothing; other keys are not looked at.
    const writes = storage.writes.length;
    storage.values.set("netcatty_team_sync_config_v1", JSON.stringify({ groupPath: "Freedom/ops", joinDisabled: false }));
    changed("netcatty_team_sync_config_v1", false);
    changed("netcatty_hosts_v1", true);
    assert.equal(storage.writes.length, writes);
  } finally {
    stop();
  }
  // After leaving (A3b) M0 never brings Freedom back, also on a group change.
  const left = new MemoryStorage({ [CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY]: { v: 1, projects: [], left: ["team"] } });
  const stopLeft = watchFreedomGroupForM0(target, left, () => 6);
  try {
    left.values.set("netcatty_team_sync_config_v1", JSON.stringify({ groupPath: "Freedom", joinDisabled: false }));
    changed("netcatty_team_sync_config_v1", false);
    assert.equal(left.writes.length, 0);
  } finally {
    stopLeft();
  }
});

test("the registry stays on the device and M0 at start never throws", async () => {
  // No localStorage here (node): the start hook reports, never throws.
  const warn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    assert.equal(runClowderProjectsStartup(), null);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1);

  // Not a personal-sync setting (4.1): the personal file does not change.
  // syncPayload reads localStorage while it loads.
  const target = globalThis as { localStorage?: unknown };
  const store = new Map<string, string>();
  target.localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
  };
  try {
    const { SYNCABLE_SETTING_STORAGE_KEYS } = await import("../application/syncPayload.ts");
    const keys = SYNCABLE_SETTING_STORAGE_KEYS as readonly string[];
    assert.ok(keys.length > 0);
    assert.equal(keys.includes(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY), false);
    assert.equal(keys.some((key) => key.startsWith("clowder_")), false);
  } finally {
    delete target.localStorage;
  }
});
