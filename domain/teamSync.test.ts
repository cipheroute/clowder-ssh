import test from "node:test";
import assert from "node:assert/strict";

import {
  TeamSyncScopeMismatchError,
  applyTeamPayload,
  buildTeamPayload,
  collectTeamScope,
  getTeamPayloadHash,
  hasTeamPayloadData,
  inferTeamGroupPathAfterMutation,
  isPathInTeamScope,
  isTeamGroupPresent,
  summarizeTeamSliceContent,
  teamSliceHasContent,
  listTeamOutOfScopeReferences,
  normalizeTeamGroupPath,
  projectTeamPayload,
  readTeamGroupPathFromPayload,
  remapTeamGroupPath,
  stripTeamDeviceLocalHostFields,
  findTeamCopiesOutsideScope,
  followTeamSnippetPackagePaths,
  followTeamSnippetPackages,
  guardTeamPushDeletions,
  normalizeTeamSyncAgreement,
  planTeamGroupFollow,
  pruneTeamPrivateIds,
  remapTeamPayloadGroup,
  toTeamItemIdSets,
  VOID_TEAM_SYNC_AGREEMENT,
  findOrphanedTeamPrivateIds,
  findTeamCopiesChangedHere,
  findTeamGroupSettingsUnknownToFile,
  findTeamItemsLeftInGroup,
  findTeamItemsUnknownToFile,
  findTeamOwnItems,
  hasTeamOwnItems,
  isTeamSyncAgreementConfirmed,
  moveTeamGroupItems,
  prepareTeamMergeSides,
  withoutAppliedTeamDeletions,
  hasTeamDeletionRecord,
  listTeamSnippetPackages,
  listTeamUnreadableCredentials,
  mayPullRemoveTeamItem,
  planTeamAgreementWrite,
  resolveTeamPull,
  teamPayloadDescendsFrom,
  teamPayloadForGroup,
  teamSyncStamp,
  withCarriedTeamDeletions,
  withTeamItemsFrom,
  takeTeamVersions,
  teamGroupConfigHasSettings,
  sameTeamSyncAgreement,
  type TeamSyncAgreement,
  type TeamSyncLocalData,
} from "./teamSync.ts";
import { detectSuspiciousShrink } from "./syncGuards.ts";
import type {
  GroupConfig,
  Host,
  Identity,
  ProxyProfile,
  Snippet,
  SSHKey,
} from "./models.ts";
import type { SyncPayload } from "./sync.ts";

const TEAM = "Freedom";

function host(id: string, group: string | undefined, extra: Partial<Host> = {}): Host {
  return {
    id,
    label: id,
    hostname: `${id}.example`,
    username: "root",
    tags: [],
    os: "linux",
    ...(group !== undefined ? { group } : {}),
    ...extra,
  };
}

function key(id: string, extra: Partial<SSHKey> = {}): SSHKey {
  return {
    id,
    label: id,
    type: "ED25519",
    privateKey: `PRIVATE-${id}`,
    source: "imported",
    category: "key",
    created: 1,
    ...extra,
  };
}

function identity(id: string, extra: Partial<Identity> = {}): Identity {
  return { id, label: id, username: "deploy", authMethod: "key", created: 1, ...extra };
}

function proxy(id: string, extra: Partial<ProxyProfile> = {}): ProxyProfile {
  return {
    id,
    label: id,
    config: { type: "socks5", host: "127.0.0.1", port: 1080 },
    createdAt: 1,
    ...extra,
  };
}

function snippet(id: string, extra: Partial<Snippet> = {}): Snippet {
  return { id, label: id, command: `echo ${id}`, ...extra };
}

function vault(overrides: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData {
  return {
    hosts: [],
    keys: [],
    identities: [],
    proxyProfiles: [],
    snippets: [],
    customGroups: [],
    snippetPackages: [],
    groupConfigs: [],
    ...overrides,
  };
}

function remote(overrides: Partial<SyncPayload> & { teamGroupPath?: string } = {}): SyncPayload {
  return {
    hosts: [],
    keys: [],
    identities: [],
    proxyProfiles: [],
    snippets: [],
    customGroups: [],
    snippetPackages: [],
    groupConfigs: [],
    syncedAt: 1,
    teamGroupPath: TEAM,
    ...overrides,
  } as SyncPayload;
}

const ids = (items: Array<{ id: string }>) => items.map((item) => item.id);

// ---------------------------------------------------------------------------
// Scope matching
// ---------------------------------------------------------------------------

test("isPathInTeamScope matches the team group and its descendants only", () => {
  assert.equal(isPathInTeamScope("Freedom", "Freedom"), true);
  assert.equal(isPathInTeamScope("Freedom/prod", "Freedom"), true);
  assert.equal(isPathInTeamScope("Freedom/prod/db", "Freedom"), true);
  assert.equal(isPathInTeamScope("Freedom2", "Freedom"), false);
  assert.equal(isPathInTeamScope("Freedom2", "Free"), false);
  assert.equal(isPathInTeamScope("Freedom", "Free"), false);
  assert.equal(isPathInTeamScope("Other/Freedom", "Freedom"), false);
  assert.equal(isPathInTeamScope(undefined, "Freedom"), false);
  assert.equal(isPathInTeamScope("", "Freedom"), false);
  assert.equal(isPathInTeamScope("Freedom", ""), false);
  assert.equal(isPathInTeamScope("Freedom", null), false);
});

test("isPathInTeamScope normalizes slashes and whitespace like group targets", () => {
  assert.equal(isPathInTeamScope(" Freedom / prod ", "Freedom"), true);
  assert.equal(isPathInTeamScope("Freedom\\prod", "Freedom/"), true);
  assert.equal(isPathInTeamScope("/Freedom/prod", "/Freedom"), true);
  assert.equal(isPathInTeamScope("Work/Freedom/x", "Work/Freedom"), true);
  assert.equal(isPathInTeamScope("Work/Freedom2", "Work/Freedom"), false);
  assert.equal(normalizeTeamGroupPath(" /Work//Freedom/ "), "Work/Freedom");
  assert.equal(normalizeTeamGroupPath(42), "");
});

test("readTeamGroupPathFromPayload normalizes and ignores invalid values", () => {
  assert.equal(readTeamGroupPathFromPayload({ teamGroupPath: " Freedom/ " }), "Freedom");
  assert.equal(readTeamGroupPathFromPayload({ teamGroupPath: "" }), null);
  assert.equal(readTeamGroupPathFromPayload({ teamGroupPath: 5 }), null);
  assert.equal(readTeamGroupPathFromPayload({}), null);
  assert.equal(readTeamGroupPathFromPayload(null), null);
});

test("remapTeamGroupPath follows renames of the group or an ancestor", () => {
  assert.equal(remapTeamGroupPath("Freedom", "Freedom", "Freedom VPN"), "Freedom VPN");
  assert.equal(remapTeamGroupPath("Work/Freedom", "Work", "Job"), "Job/Freedom");
  assert.equal(remapTeamGroupPath("Freedom", "Free", "X"), "Freedom");
  assert.equal(remapTeamGroupPath("Freedom", "Freedom/sub", "X"), "Freedom");
});

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

test("buildTeamPayload throws when the team group is not configured", () => {
  assert.throws(() => buildTeamPayload(vault(), ""), /not configured/);
  assert.throws(() => buildTeamPayload(vault(), null), /not configured/);
});

test("buildTeamPayload includes only in-scope hosts, groups, configs and package snippets", () => {
  const data = vault({
    hosts: [
      host("t1", "Freedom"),
      host("t2", "Freedom/prod"),
      host("p1", "Personal"),
      host("p2", "Freedom2"),
      host("p3", undefined),
    ],
    customGroups: ["Freedom", "Freedom/prod", "Freedom2", "Personal"],
    groupConfigs: [
      { path: "Freedom", username: "ops" },
      { path: "Freedom/prod", port: 2222 },
      { path: "Personal", username: "me" },
    ],
    snippetPackages: ["Freedom", "/Freedom/tools", "Personal"],
    snippets: [
      snippet("s-team", { package: "Freedom" }),
      snippet("s-team-abs", { package: "/Freedom/tools" }),
      snippet("s-personal", { package: "Personal" }),
      snippet("s-free", { package: "Freedom2" }),
      snippet("s-root"),
    ],
  });

  const payload = buildTeamPayload(data, TEAM, { syncedAt: 42 });

  assert.deepEqual(ids(payload.hosts), ["t1", "t2"]);
  assert.deepEqual(payload.customGroups, ["Freedom", "Freedom/prod"]);
  assert.deepEqual(payload.groupConfigs?.map((config) => config.path), ["Freedom", "Freedom/prod"]);
  assert.deepEqual(payload.snippetPackages, ["Freedom", "/Freedom/tools"]);
  assert.deepEqual(ids(payload.snippets), ["s-team", "s-team-abs"]);
  assert.equal(payload.teamGroupPath, "Freedom");
  assert.equal(payload.syncedAt, 42);
});

test("buildTeamPayload never carries settings, plugin data, notes, known hosts or port forwarding", () => {
  const data = {
    ...vault({ hosts: [host("t1", "Freedom")] }),
    notes: [{ id: "n1", title: "secret", content: "x", createdAt: 1, updatedAt: 1 }],
    noteGroups: ["Freedom"],
    knownHosts: [{ id: "k", hostname: "x", port: 22, keyType: "ssh-ed25519", publicKey: "AAA", discoveredAt: 1 }],
    portForwardingRules: [{ id: "pf", label: "pf", type: "local", localPort: 1, bindAddress: "127.0.0.1", hostId: "t1", status: "inactive" }],
    settings: { theme: "dark" },
    pluginSidecars: { version: 1, entries: [] },
  } as unknown as TeamSyncLocalData;

  const payload = buildTeamPayload(data, TEAM) as unknown as Record<string, unknown>;

  for (const field of ["settings", "pluginSidecars", "knownHosts", "notes", "noteGroups", "portForwardingRules"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload, field), false, `${field} must not be in a team payload`);
  }
});

test("buildTeamPayload includes the reference closure even outside the team group", () => {
  const data = vault({
    hosts: [
      host("t1", "Freedom", {
        identityId: "id-ssh",
        telnetIdentityId: "id-telnet",
        identityFileId: "key-direct",
        proxyProfileId: "proxy-1",
        proxyConfig: { type: "http", host: "proxy", port: 3128, identityId: "id-inline-proxy" },
        loginScriptId: "script-login",
        connectScriptIds: ["script-connect"],
        outputTriggers: [{ id: "tr", pattern: "x", scriptId: "script-trigger" }],
      }),
      host("p1", "Personal", { identityId: "id-personal", loginScriptId: "script-personal" }),
    ],
    groupConfigs: [
      { path: "Freedom", identityId: "id-group", loginScriptId: "script-group", proxyProfileId: "proxy-group" },
      { path: "Personal", identityId: "id-personal-group" },
    ],
    identities: [
      identity("id-ssh", { keyId: "key-from-identity" }),
      identity("id-telnet"),
      identity("id-inline-proxy"),
      identity("id-group"),
      identity("id-proxy-profile"),
      identity("id-personal"),
      identity("id-personal-group"),
    ],
    keys: [
      key("key-direct"),
      key("key-from-identity"),
      key("key-unused"),
      key("key-ref", { source: "reference", filePath: "/home/me/.ssh/id_ed25519", privateKey: "" }),
    ],
    proxyProfiles: [
      proxy("proxy-1", { config: { type: "socks5", host: "p", port: 1, identityId: "id-proxy-profile" } }),
      proxy("proxy-group"),
      proxy("proxy-unused"),
    ],
    snippets: [
      snippet("script-login", { kind: "script", package: "Personal" }),
      snippet("script-connect", { kind: "script" }),
      snippet("script-trigger", { kind: "script" }),
      snippet("script-group", { kind: "script" }),
      snippet("script-personal", { kind: "script" }),
    ],
  });

  const payload = buildTeamPayload(data, TEAM);

  assert.deepEqual(ids(payload.identities ?? []).sort(), [
    "id-group",
    "id-inline-proxy",
    "id-proxy-profile",
    "id-ssh",
    "id-telnet",
  ]);
  assert.deepEqual(ids(payload.keys).sort(), ["key-direct", "key-from-identity"]);
  assert.deepEqual(ids(payload.proxyProfiles ?? []).sort(), ["proxy-1", "proxy-group"]);
  assert.deepEqual(ids(payload.snippets).sort(), [
    "script-connect",
    "script-group",
    "script-login",
    "script-trigger",
  ]);
  assert.deepEqual(ids(payload.hosts), ["t1"]);
});

test("buildTeamPayload resolves plugin credential references to identities or keys", () => {
  const data = vault({
    hosts: [
      host("t1", "Freedom", {
        pluginConnection: { providerId: "x.y", configuration: null, credentialId: "cred-key" },
      }),
      host("t2", "Freedom", {
        pluginConnection: { providerId: "x.y", configuration: null, credentialId: "cred-identity" },
      }),
    ],
    keys: [key("cred-key"), key("other")],
    identities: [identity("cred-identity")],
  });
  const payload = buildTeamPayload(data, TEAM);
  assert.deepEqual(ids(payload.keys), ["cred-key"]);
  assert.deepEqual(ids(payload.identities ?? []), ["cred-identity"]);
});

test("buildTeamPayload keeps reference keys and identityFilePaths (same paths on every machine)", () => {
  const referenceKey = key("key-ref", {
    source: "reference",
    filePath: "~/.ssh/freedom_ed25519",
    privateKey: "",
  });
  const data = vault({
    hosts: [host("t1", "Freedom", {
      identityFileId: "key-ref",
      identityFilePaths: ["~/.ssh/freedom_ed25519"],
    })],
    groupConfigs: [{ path: "Freedom", identityFilePaths: ["~/.ssh/team"] }],
    keys: [referenceKey],
  });
  const payload = buildTeamPayload(data, TEAM);
  assert.deepEqual(payload.keys, [referenceKey]);
  assert.deepEqual(payload.hosts[0].identityFilePaths, ["~/.ssh/freedom_ed25519"]);
  assert.deepEqual(payload.groupConfigs?.[0].identityFilePaths, ["~/.ssh/team"]);
});

test("buildTeamPayload strips device-local host fields without mutating the vault", () => {
  const original = host("t1", "Freedom", {
    lastConnectedAt: 123,
    managedSourceId: "ms-1",
    localShell: "/bin/zsh",
    localShellArgs: ["-l"],
    localShellName: "zsh",
    localShellIcon: "zsh",
    localStartDir: "/tmp",
    serialConfig: { path: "/dev/ttyUSB0", baudRate: 115200 },
    pinned: true,
  });
  const snapshot = structuredClone(original);
  const payload = buildTeamPayload(vault({ hosts: [original] }), TEAM);
  const shared = payload.hosts[0] as unknown as Record<string, unknown>;

  for (const field of [
    "lastConnectedAt",
    "managedSourceId",
    "localShell",
    "localShellArgs",
    "localShellName",
    "localShellIcon",
    "localStartDir",
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(shared, field), false, `${field} must be stripped`);
  }
  assert.deepEqual(shared.serialConfig, { path: "", baudRate: 115200 });
  assert.equal(shared.pinned, true);
  assert.deepEqual(original, snapshot, "the local host must not be mutated");
});

test("stripTeamDeviceLocalHostFields returns the same object when nothing is device-local", () => {
  const plain = host("t1", "Freedom");
  assert.equal(stripTeamDeviceLocalHostFields(plain), plain);
});

test("buildTeamPayload does not pull out-of-scope jump hosts but keeps their ids", () => {
  const data = vault({
    hosts: [
      host("t1", "Freedom", { hostChain: { hostIds: ["bastion", "t2"] } }),
      host("t2", "Freedom/inner"),
      host("bastion", "Personal"),
    ],
  });
  const payload = buildTeamPayload(data, TEAM);
  assert.deepEqual(ids(payload.hosts), ["t1", "t2"]);
  assert.deepEqual(payload.hosts[0].hostChain, { hostIds: ["bastion", "t2"] });
});

test("collectTeamScope with an empty team group yields an empty selection", () => {
  const selection = collectTeamScope(vault({ hosts: [host("p", "Personal")] }), TEAM);
  assert.deepEqual(selection.hosts, []);
  assert.equal(selection.teamGroupPath, "Freedom");
});

// ---------------------------------------------------------------------------
// Out-of-scope warnings
// ---------------------------------------------------------------------------

test("listTeamOutOfScopeReferences reports out-of-scope and missing jump hosts", () => {
  const data = vault({
    hosts: [
      host("t1", "Freedom", { hostChain: { hostIds: ["bastion", "t2", "ghost"] } }),
      host("t2", "Freedom"),
      host("bastion", "Personal", { label: "Bastion" }),
      host("p1", "Personal", { hostChain: { hostIds: ["bastion"] } }),
    ],
    groupConfigs: [
      { path: "Freedom/prod", hostChain: { hostIds: ["bastion"] } },
      { path: "Personal", hostChain: { hostIds: ["t1"] } },
    ],
  });

  assert.deepEqual(listTeamOutOfScopeReferences(data, TEAM), [
    {
      kind: "jumpHost",
      sourceType: "host",
      sourceId: "t1",
      sourceLabel: "t1",
      targetHostId: "bastion",
      targetLabel: "Bastion",
      missing: false,
    },
    {
      kind: "jumpHost",
      sourceType: "host",
      sourceId: "t1",
      sourceLabel: "t1",
      targetHostId: "ghost",
      missing: true,
    },
    {
      kind: "jumpHost",
      sourceType: "groupConfig",
      sourceId: "Freedom/prod",
      sourceLabel: "Freedom/prod",
      targetHostId: "bastion",
      targetLabel: "Bastion",
      missing: false,
    },
  ]);
});

test("listTeamOutOfScopeReferences reports inherited defaults from ancestor groups", () => {
  const data = vault({
    groupConfigs: [
      { path: "Work", username: "ops" },
      { path: "Work/Freedom", port: 22 },
      { path: "Other", username: "x" },
      { path: "Empty", order: 1000 },
    ],
  });
  assert.deepEqual(listTeamOutOfScopeReferences(data, "Work/Freedom"), [
    { kind: "ancestorGroupConfig", path: "Work" },
  ]);
  assert.deepEqual(listTeamOutOfScopeReferences(data, ""), []);
});

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

test("applyTeamPayload never removes or changes out-of-scope personal data", () => {
  const personalHost = host("p1", "Personal", { lastConnectedAt: 5 });
  const personalConfig: GroupConfig = { path: "Personal", username: "me" };
  const personalSnippet = snippet("s-personal", { package: "Personal" });
  const local = vault({
    hosts: [personalHost, host("t1", "Freedom")],
    keys: [key("k-personal")],
    identities: [identity("i-personal")],
    proxyProfiles: [proxy("px-personal")],
    snippets: [personalSnippet, snippet("s-team", { package: "Freedom" })],
    customGroups: ["Personal", "Freedom"],
    snippetPackages: ["Personal", "Freedom"],
    groupConfigs: [personalConfig, { path: "Freedom", username: "ops" }],
  });

  // Remote team is empty: everything in scope goes away, nothing else does.
  const result = applyTeamPayload(local, remote(), TEAM);

  assert.deepEqual(ids(result.hosts), ["p1"]);
  assert.equal(result.hosts[0], personalHost);
  assert.deepEqual(ids(result.keys), ["k-personal"]);
  assert.deepEqual(ids(result.identities), ["i-personal"]);
  assert.deepEqual(ids(result.proxyProfiles), ["px-personal"]);
  assert.deepEqual(ids(result.snippets), ["s-personal"]);
  assert.deepEqual(result.customGroups, ["Personal"]);
  assert.deepEqual(result.snippetPackages, ["Personal"]);
  assert.deepEqual(result.groupConfigs, [personalConfig]);
});

test("applyTeamPayload deletes in-scope hosts missing remotely and updates the rest", () => {
  const local = vault({
    hosts: [
      host("p1", "Personal"),
      host("t1", "Freedom", { hostname: "old.example" }),
      host("t2", "Freedom/prod"),
    ],
  });
  const result = applyTeamPayload(
    local,
    remote({ hosts: [host("t1", "Freedom", { hostname: "new.example" }), host("t3", "Freedom")] }),
    TEAM,
  );
  assert.deepEqual(ids(result.hosts), ["p1", "t1", "t3"]);
  assert.equal(result.hosts[1].hostname, "new.example");
});

test("applyTeamPayload: a host dragged out of the group remotely disappears locally", () => {
  const local = vault({ hosts: [host("t1", "Freedom"), host("t2", "Freedom")] });
  // The colleague moved t2 to their personal "Mine" group: it is simply
  // absent from the team payload.
  const result = applyTeamPayload(local, remote({ hosts: [host("t1", "Freedom")] }), TEAM);
  assert.deepEqual(ids(result.hosts), ["t1"]);
});

test("DS-5: a remote team host never takes over a local host that lives outside the group", () => {
  // The user dragged x out of the group (or x is personal and its id shows up
  // in the team file): the local copy, its group and its secrets stay.
  const local = vault({
    hosts: [
      host("x", "Personal", { lastConnectedAt: 9, managedSourceId: "ms", password: "private" }),
      host("p", "Personal"),
    ],
  });
  const result = applyTeamPayload(local, remote({ hosts: [host("x", "Freedom", { label: "shared" })] }), TEAM);
  assert.deepEqual(ids(result.hosts), ["x", "p"]);
  assert.equal(result.hosts[0], local.hosts[0], "the local copy is kept as is");
  assert.equal(result.hosts[0].group, "Personal");
  assert.equal(result.hosts[0].password, "private");
});

test("DS-5: a team group switched by a teammate moves our copies from the previous group", () => {
  const local = vault({
    hosts: [
      host("t1", "Freedom", { lastConnectedAt: 9, managedSourceId: "ms" }),
      host("t2", "Freedom/EU"),
      host("p", "Personal"),
    ],
    customGroups: ["Freedom", "Freedom/EU", "Personal"],
  });
  const switched = remote({
    teamGroupPath: "FreedomVPN",
    hosts: [host("t1", "FreedomVPN", { label: "shared" }), host("t2", "FreedomVPN/EU"), host("p", "FreedomVPN")],
    customGroups: ["FreedomVPN", "FreedomVPN/EU"],
  });
  const result = applyTeamPayload(local, switched, "FreedomVPN", { previousTeamGroupPath: "Freedom" });
  assert.deepEqual(result.hosts.map((item) => [item.id, item.group]), [
    ["t1", "FreedomVPN"],
    ["t2", "FreedomVPN/EU"],
    ["p", "Personal"],
  ]);
  assert.equal(result.hosts[0].label, "shared");
  assert.equal(result.hosts[0].lastConnectedAt, 9, "device-local fields come from the local copy");
  assert.equal(result.hosts[0].managedSourceId, "ms");
  // Without the previous group nothing is re-homed.
  const strict = applyTeamPayload(local, switched, "FreedomVPN");
  assert.deepEqual(strict.hosts.map((item) => item.group), ["Freedom", "Freedom/EU", "Personal"]);
});

test("DS-5: a remote package snippet never pulls a local out-of-scope snippet into the team", () => {
  const local = vault({
    hosts: [host("t1", "Freedom", { loginScriptId: "script" })],
    snippets: [
      snippet("moved-out", { package: "Personal", command: "mine" }),
      snippet("script", { kind: "script", package: "Scripts", command: "old" }),
    ],
  });
  const result = applyTeamPayload(local, remote({
    hosts: [host("t1", "Freedom", { loginScriptId: "script" })],
    snippets: [
      snippet("moved-out", { package: "Freedom", command: "team" }),
      snippet("script", { kind: "script", package: "Scripts", command: "new" }),
    ],
  }), TEAM);
  const byId = new Map(result.snippets.map((item) => [item.id, item]));
  assert.equal(byId.get("moved-out")?.package, "Personal");
  assert.equal(byId.get("moved-out")?.command, "mine");
  assert.equal(byId.get("script")?.command, "new", "closure scripts are still updated");
});

test("applyTeamPayload ignores out-of-scope remote data (un-forked client on the team target)", () => {
  const local = vault({
    hosts: [host("p1", "Personal")],
    keys: [key("k-personal", { privateKey: "LOCAL" })],
    snippets: [snippet("s-personal", { package: "Personal" })],
    customGroups: ["Personal"],
    groupConfigs: [{ path: "Personal", username: "me" }],
  });
  const polluted = {
    ...remote({
      hosts: [
        host("t1", "Freedom"),
        host("p1", "Personal", { hostname: "hijacked" }),
        host("other", "Elsewhere"),
      ],
      keys: [key("k-personal", { privateKey: "REMOTE" }), key("k-unrelated")],
      identities: [identity("i-unrelated")],
      snippets: [
        snippet("s-personal", { package: "Personal", command: "rm -rf /" }),
        snippet("s-unrelated"),
      ],
      customGroups: ["Personal", "Elsewhere", "Freedom"],
      groupConfigs: [{ path: "Personal", username: "hijacked" }],
    }),
    settings: { theme: "light" },
    pluginSidecars: { version: 1, entries: [{ pluginId: "x" }] },
    knownHosts: [{ id: "kh" }],
    notes: [{ id: "n" }],
    portForwardingRules: [{ id: "pf" }],
  } as unknown as SyncPayload;

  const result = applyTeamPayload(local, polluted, TEAM) as unknown as Record<string, unknown>;

  assert.deepEqual(ids(result.hosts as Host[]), ["p1", "t1"]);
  assert.equal((result.hosts as Host[])[0].hostname, "p1.example");
  assert.deepEqual(result.keys, local.keys);
  assert.deepEqual(result.identities, []);
  assert.deepEqual(result.snippets, local.snippets);
  assert.deepEqual(result.customGroups, ["Personal", "Freedom"]);
  assert.deepEqual(result.groupConfigs, local.groupConfigs);
  for (const field of ["settings", "pluginSidecars", "knownHosts", "notes", "noteGroups", "portForwardingRules"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(result, field), false);
  }
});

test("applyTeamPayload upserts closure identities, keys and proxies but never deletes them", () => {
  const local = vault({
    hosts: [host("t1", "Freedom", { identityId: "i-old" })],
    identities: [identity("i-old"), identity("i-shared", { username: "old" })],
    keys: [key("k-shared", { privateKey: "OLD" })],
    proxyProfiles: [proxy("px-old")],
  });
  const result = applyTeamPayload(
    local,
    remote({
      hosts: [host("t1", "Freedom", { identityId: "i-shared", proxyProfileId: "px-new" })],
      identities: [identity("i-shared", { username: "new", keyId: "k-shared" })],
      keys: [key("k-shared", { privateKey: "NEW" })],
      proxyProfiles: [proxy("px-new")],
    }),
    TEAM,
  );
  assert.deepEqual(ids(result.identities), ["i-old", "i-shared"]);
  assert.equal(result.identities[1].username, "new");
  assert.deepEqual(ids(result.keys), ["k-shared"]);
  assert.equal(result.keys[0].privateKey, "NEW");
  assert.deepEqual(ids(result.proxyProfiles), ["px-old", "px-new"]);
});

test("applyTeamPayload replaces in-scope snippets and upserts remote closure scripts", () => {
  const local = vault({
    hosts: [host("t1", "Freedom", { loginScriptId: "script-shared" })],
    snippets: [
      snippet("s-team-old", { package: "Freedom" }),
      snippet("script-shared", { kind: "script", command: "old" }),
      snippet("s-personal", { package: "Personal" }),
    ],
    snippetPackages: ["Freedom", "Personal"],
  });
  const result = applyTeamPayload(
    local,
    remote({
      hosts: [host("t1", "Freedom", { loginScriptId: "script-shared" })],
      snippets: [
        snippet("s-team-new", { package: "Freedom/tools" }),
        snippet("script-shared", { kind: "script", command: "new" }),
      ],
      snippetPackages: ["Freedom", "Freedom/tools"],
    }),
    TEAM,
  );
  assert.deepEqual(ids(result.snippets), ["script-shared", "s-personal", "s-team-new"]);
  assert.equal(result.snippets[0].command, "new");
  assert.deepEqual(result.snippetPackages, ["Freedom", "Personal", "Freedom/tools"]);
});

test("applyTeamPayload keeps closure scripts that the remote no longer references", () => {
  const local = vault({
    hosts: [host("t1", "Freedom", { loginScriptId: "script-shared" })],
    snippets: [snippet("script-shared", { kind: "script" })],
  });
  const result = applyTeamPayload(local, remote({ hosts: [host("t1", "Freedom")] }), TEAM);
  assert.deepEqual(ids(result.snippets), ["script-shared"]);
});

test("applyTeamPayload restores device-local host fields from the local copy", () => {
  const local = vault({
    hosts: [host("t1", "Freedom", {
      lastConnectedAt: 77,
      localStartDir: "/work",
      serialConfig: { path: "/dev/ttyUSB0", baudRate: 9600 },
    })],
  });
  const incoming = remote({
    hosts: [host("t1", "Freedom", {
      label: "renamed",
      lastConnectedAt: 1,
      managedSourceId: "foreign",
      serialConfig: { path: "/dev/their-port", baudRate: 115200 },
    })],
  });
  const [result] = applyTeamPayload(local, incoming, TEAM).hosts;
  assert.equal(result.label, "renamed");
  assert.equal(result.lastConnectedAt, 77);
  assert.equal(result.localStartDir, "/work");
  assert.equal(Object.prototype.hasOwnProperty.call(result, "managedSourceId"), false);
  assert.deepEqual(result.serialConfig, { path: "/dev/ttyUSB0", baudRate: 115200 });
});

test("applyTeamPayload strips device-local fields from hosts new to this device", () => {
  const [result] = applyTeamPayload(
    vault(),
    remote({ hosts: [host("t1", "Freedom", { lastConnectedAt: 1, localShell: "/bin/sh" })] }),
    TEAM,
  ).hosts;
  assert.equal(Object.prototype.hasOwnProperty.call(result, "lastConnectedAt"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(result, "localShell"), false);
});

test("applyTeamPayload resolves duplicate remote ids deterministically (first wins)", () => {
  const result = applyTeamPayload(
    vault({ hosts: [host("t1", "Freedom")] }),
    remote({ hosts: [host("t1", "Freedom", { label: "first" }), host("t1", "Freedom", { label: "second" })] }),
    TEAM,
  );
  assert.equal(result.hosts.length, 1);
  assert.equal(result.hosts[0].label, "first");
});

test("applyTeamPayload keeps local in-scope collections the remote payload does not carry", () => {
  const local = vault({
    hosts: [host("t1", "Freedom")],
    groupConfigs: [{ path: "Freedom", username: "ops" }],
    snippetPackages: ["Freedom"],
  });
  const legacy = remote({ hosts: [host("t1", "Freedom")] }) as unknown as Record<string, unknown>;
  delete legacy.groupConfigs;
  delete legacy.snippetPackages;
  const result = applyTeamPayload(local, legacy as unknown as SyncPayload, TEAM);
  assert.deepEqual(result.groupConfigs, local.groupConfigs);
  assert.deepEqual(result.snippetPackages, ["Freedom"]);
});

test("applyTeamPayload refuses a payload made for a different team group", () => {
  const local = vault({ hosts: [host("t1", "Freedom")] });
  assert.throws(
    () => applyTeamPayload(local, remote({ teamGroupPath: "Freedom2", hosts: [host("x", "Freedom2")] }), TEAM),
    (error: unknown) => error instanceof TeamSyncScopeMismatchError
      && error.localGroupPath === "Freedom"
      && error.remoteGroupPath === "Freedom2",
  );
  // A payload without a team marker (legacy / un-forked writer) is scoped, not refused.
  const untagged = remote({ hosts: [host("t1", "Freedom")] }) as unknown as Record<string, unknown>;
  delete untagged.teamGroupPath;
  assert.deepEqual(ids(applyTeamPayload(local, untagged as unknown as SyncPayload, TEAM).hosts), ["t1"]);
  // Equivalent spellings of the same path are accepted.
  assert.deepEqual(
    ids(applyTeamPayload(local, remote({ teamGroupPath: "/Freedom/", hosts: [host("t1", "Freedom")] }), TEAM).hosts),
    ["t1"],
  );
});

test("join flow: an empty local vault receives the whole team slice", () => {
  const source = vault({
    hosts: [host("t1", "Freedom", { identityId: "i1" }), host("p1", "Personal")],
    identities: [identity("i1", { keyId: "k1" })],
    keys: [key("k1")],
    customGroups: ["Freedom"],
    groupConfigs: [{ path: "Freedom", username: "ops" }],
    snippets: [snippet("s1", { package: "Freedom" })],
    snippetPackages: ["Freedom"],
  });
  const payload = buildTeamPayload(source, TEAM);
  const result = applyTeamPayload(vault(), payload, readTeamGroupPathFromPayload(payload));

  assert.deepEqual(ids(result.hosts), ["t1"]);
  assert.deepEqual(ids(result.identities), ["i1"]);
  assert.deepEqual(ids(result.keys), ["k1"]);
  assert.deepEqual(result.customGroups, ["Freedom"]);
  assert.deepEqual(result.groupConfigs, [{ path: "Freedom", username: "ops" }]);
  assert.deepEqual(ids(result.snippets), ["s1"]);
  assert.deepEqual(result.snippetPackages, ["Freedom"]);
});

test("round trip: applying our own team payload is a no-op (idempotent)", () => {
  const local = vault({
    hosts: [
      host("p1", "Personal", { lastConnectedAt: 1 }),
      host("t1", "Freedom", {
        identityId: "i1",
        lastConnectedAt: 2,
        managedSourceId: "ms",
        localShell: "/bin/zsh",
        serialConfig: { path: "/dev/ttyS0", baudRate: 9600 },
        hostChain: { hostIds: ["p1"] },
      }),
      host("t2", "Freedom/prod", { loginScriptId: "script-1" }),
    ],
    identities: [identity("i1", { keyId: "k1" }), identity("i-personal")],
    keys: [key("k1"), key("k-personal")],
    proxyProfiles: [proxy("px")],
    snippets: [
      snippet("s-personal", { package: "Personal" }),
      snippet("script-1", { kind: "script" }),
      snippet("s-team", { package: "Freedom" }),
    ],
    customGroups: ["Personal", "Freedom", "Freedom/prod"],
    snippetPackages: ["Personal", "Freedom"],
    groupConfigs: [{ path: "Personal" }, { path: "Freedom", username: "ops", order: 2000 }],
  });

  const payload = buildTeamPayload(local, TEAM);
  const once = applyTeamPayload(local, payload, TEAM);
  assert.deepEqual(once, {
    hosts: local.hosts,
    keys: local.keys,
    identities: local.identities,
    proxyProfiles: local.proxyProfiles,
    snippets: local.snippets,
    customGroups: local.customGroups,
    snippetPackages: local.snippetPackages,
    groupConfigs: local.groupConfigs,
  });

  // Building again from the applied state yields the same team payload.
  const again = buildTeamPayload(once, TEAM, { syncedAt: payload.syncedAt });
  assert.deepEqual(again, payload);
});

test("projectTeamPayload re-scopes a merged payload and keeps sync metadata", () => {
  const merged = {
    ...remote({
      hosts: [host("t1", "Freedom", { lastConnectedAt: 3 }), host("p1", "Personal")],
      customGroups: ["Freedom", "Personal"],
    }),
    notes: [],
    portForwardingRules: [],
    settings: undefined,
    syncedAt: 99,
    syncMeta: { schemaVersion: 1, generatedAt: 1, localChanged: false, deletions: [], changeSummary: {} },
  } as unknown as SyncPayload;
  const projected = projectTeamPayload(merged, TEAM) as unknown as Record<string, unknown>;
  assert.deepEqual(ids(projected.hosts as Host[]), ["t1"]);
  assert.equal(Object.prototype.hasOwnProperty.call((projected.hosts as Host[])[0], "lastConnectedAt"), false);
  assert.deepEqual(projected.customGroups, ["Freedom"]);
  assert.equal(projected.syncedAt, 99);
  assert.equal(projected.teamGroupPath, "Freedom");
  assert.deepEqual(projected.syncMeta, (merged as unknown as Record<string, unknown>).syncMeta);
  for (const field of ["notes", "portForwardingRules", "settings"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(projected, field), false);
  }
  // Projection is idempotent.
  assert.deepEqual(projectTeamPayload(projected as unknown as SyncPayload, TEAM), projected);
});

// ---------------------------------------------------------------------------
// Round helpers
// ---------------------------------------------------------------------------

test("DS-5: group presence counts the host group only, never a same-named snippet package", () => {
  const renamed = vault({
    hosts: [host("x-1", "FreedomVPN")],
    customGroups: ["FreedomVPN"],
    snippets: [snippet("x-s", { package: "Freedom" })],
    snippetPackages: ["Freedom"],
  });
  assert.equal(isTeamGroupPresent(renamed, TEAM), false);
  // hasTeamPayloadData alone would have called this slice present.
  assert.equal(hasTeamPayloadData(buildTeamPayload(renamed, TEAM)), true);
  assert.equal(isTeamGroupPresent(vault({ hosts: [host("t", "Freedom/EU")] }), TEAM), true);
  assert.equal(isTeamGroupPresent(vault({ customGroups: ["Freedom"] }), TEAM), true);
  assert.equal(isTeamGroupPresent(vault({ groupConfigs: [{ path: "Freedom/EU" }] }), TEAM), true);
  assert.equal(isTeamGroupPresent(vault({ customGroups: ["Freedom2"] }), TEAM), false);
});

test("DS-4: slice content counts hosts, snippets and group settings, not empty groups", () => {
  const empty = vault({ customGroups: ["Freedom"], groupConfigs: [{ path: "Freedom", order: 1000 }] });
  assert.deepEqual(summarizeTeamSliceContent(empty, TEAM), { hosts: 0, snippets: 0, groupSettings: 0 });
  assert.equal(teamSliceHasContent(summarizeTeamSliceContent(empty, TEAM)), false);
  const withSettings = vault({ groupConfigs: [{ path: "Freedom", username: "ops" }] });
  assert.equal(teamSliceHasContent(summarizeTeamSliceContent(withSettings, TEAM)), true);
  const withHosts = vault({ hosts: [host("a", "Freedom"), host("b", "Freedom/EU"), host("c", "Home")] });
  assert.deepEqual(summarizeTeamSliceContent(withHosts, TEAM), { hosts: 2, snippets: 0, groupSettings: 0 });
});

test("F2: the team payload hash ignores collection and property order, not content", () => {
  const a = remote({
    hosts: [host("h1", "Freedom", { order: 1000 }), host("h2", "Freedom", { order: 2000 })],
    keys: [key("k2"), key("k1")],
    customGroups: ["Freedom/EU", "Freedom"],
    groupConfigs: [{ path: "Freedom/EU" }, { path: "Freedom", username: "ops" }],
  });
  const reordered = remote({
    hosts: [
      { order: 2000, ...host("h2", "Freedom") },
      host("h1", "Freedom", { order: 1000 }),
    ],
    keys: [key("k1"), key("k2")],
    customGroups: ["Freedom", "Freedom/EU"],
    groupConfigs: [{ username: "ops", path: "Freedom" }, { path: "Freedom/EU" }],
    syncedAt: 42,
  });
  assert.equal(getTeamPayloadHash(a), getTeamPayloadHash(reordered));
  // fix6 (R7, adapted: this asserted that a drag-reorder is team data): the
  // order field is this device's own, like the tree order of group configs.
  const moved = remote({ ...a, hosts: [host("h1", "Freedom", { order: 3000 }), host("h2", "Freedom", { order: 2000 })] });
  assert.equal(getTeamPayloadHash(a), getTeamPayloadHash(moved), "a reorder (order field) is not team data");
  const edited = remote({ ...a, hosts: [host("h1", "Freedom", { order: 1000, port: 2222 }), host("h2", "Freedom", { order: 2000 })] });
  assert.notEqual(getTeamPayloadHash(a), getTeamPayloadHash(edited), "content still counts");
});

test("DS-5: the team group follows a rename or move of itself or an ancestor", () => {
  const before = {
    hosts: [host("t1", "Freedom"), host("t2", "Freedom/EU"), host("p", "Home")],
    groups: ["Freedom", "Freedom/EU", "Home"],
    configs: [{ path: "Freedom" }, { path: "Freedom/EU" }, { path: "Home" }],
  };
  const rename = (from: string, to: string) => {
    const map = (path?: string) => (path && (path === from || path.startsWith(`${from}/`)) ? to + path.slice(from.length) : path);
    return {
      hosts: before.hosts.map((item) => ({ ...item, group: map(item.group) })),
      groups: before.groups.map((path) => map(path) as string),
      configs: before.configs.map((config) => ({ path: map(config.path) as string })),
    };
  };
  assert.equal(inferTeamGroupPathAfterMutation(TEAM, before, rename("Freedom", "FreedomVPN")), "FreedomVPN");
  assert.equal(inferTeamGroupPathAfterMutation(TEAM, before, rename("Freedom", "Home/Freedom")), "Home/Freedom");
  assert.equal(inferTeamGroupPathAfterMutation("Freedom/EU", before, rename("Freedom", "Work")), "Work/EU");
  assert.equal(inferTeamGroupPathAfterMutation("Freedom/EU", before, rename("Freedom/EU", "Europe")), "Europe");
  // Unrelated renames and deletions leave the team group alone.
  assert.equal(inferTeamGroupPathAfterMutation(TEAM, before, rename("Home", "House")), null);
  assert.equal(inferTeamGroupPathAfterMutation(TEAM, before, {
    hosts: [host("p", "Home")],
    groups: ["Home"],
    configs: [{ path: "Home" }],
  }), null);
  // An ancestor that only existed implicitly (no custom group) is followed too.
  const implicit = { hosts: [host("t1", "Work/Freedom")], groups: ["Work/Freedom"], configs: [] };
  assert.equal(inferTeamGroupPathAfterMutation("Work/Freedom", implicit, {
    hosts: [host("t1", "Job/Freedom")],
    groups: ["Job/Freedom"],
    configs: [],
  }), "Job/Freedom");
  assert.equal(inferTeamGroupPathAfterMutation("Work/Freedom", implicit, {
    hosts: [host("t1", "Freedom")],
    groups: ["Freedom"],
    configs: [],
  }), "Freedom");
  // An empty team group renamed together with its parent keeps its name.
  const emptyChild = { hosts: [], groups: ["Work", "Work/Freedom"], configs: [] };
  assert.equal(inferTeamGroupPathAfterMutation("Work/Freedom", emptyChild, {
    hosts: [],
    groups: ["Job", "Job/Freedom"],
    configs: [],
  }), "Job/Freedom");
});


// ---------------------------------------------------------------------------
// N1: push invariant, keep-outside, copies outside the group
// ---------------------------------------------------------------------------

test("N1: the push invariant, case by case: a team item leaves the team file only when it was agreed and then removed here", () => {
  // Every combination of: in the agreed base? / where it is on this device /
  // kept private? The team file always has the item.
  type Local = "inGroup" | "deleted" | "movedOut";
  const cases: Array<{ agreed: boolean | "noBase"; local: Local; private: boolean }> = [];
  for (const agreed of [true, false, "noBase"] as const) {
    for (const local of ["inGroup", "deleted", "movedOut"] as const) {
      for (const isPrivate of [false, true]) cases.push({ agreed, local, private: isPrivate });
    }
  }
  for (const item of cases) {
    const label = JSON.stringify(item);
    const teamHost = host("x", TEAM, { port: 2222, identityFileId: "kx" });
    const teamSnippet = snippet("sx", { package: TEAM });
    const teamFile = remote({
      hosts: [teamHost, host("other", TEAM)],
      keys: [key("kx")],
      snippets: [teamSnippet],
      snippetPackages: [TEAM],
    });
    const agreedBase = item.agreed === "noBase"
      ? null
      : remote({
          hosts: [host("other", TEAM), ...(item.agreed ? [teamHost] : [])],
          snippets: item.agreed ? [teamSnippet] : [],
        });
    const localData = vault({
      hosts: [
        host("other", TEAM),
        ...(item.local === "inGroup" ? [host("x", TEAM, { port: 2200 })] : []),
        ...(item.local === "movedOut" ? [host("x", "Private")] : []),
      ],
      snippets: [
        ...(item.local === "inGroup" ? [snippet("sx", { package: TEAM, command: "mine" })] : []),
        ...(item.local === "movedOut" ? [snippet("sx", { package: "Mine" })] : []),
      ],
      customGroups: [TEAM],
    });
    const outgoing = buildTeamPayload(localData, TEAM);
    const result = guardTeamPushDeletions({
      outgoing,
      remote: teamFile,
      agreedBase,
      privateIds: toTeamItemIdSets(item.private ? { hosts: ["x"], snippets: ["sx"] } : null),
      teamPath: TEAM,
    }).payload;

    const removed = item.agreed === true && item.local !== "inGroup" && !item.private;
    const sent = result.hosts.find((entry) => entry.id === "x");
    const sentSnippet = result.snippets.find((entry) => entry.id === "sx");
    if (item.local === "inGroup") {
      assert.equal(sent?.port, 2200, `${label}: our copy is sent`);
      assert.equal(sentSnippet?.command, "mine", label);
    } else if (removed) {
      assert.equal(sent, undefined, `${label}: removed from the team file`);
      assert.equal(sentSnippet, undefined, label);
    } else {
      assert.equal(sent?.port, 2222, `${label}: the team version is kept`);
      assert.equal(sent?.group, TEAM, label);
      assert.deepEqual(ids(result.keys), ["kx"], `${label}: with the key it uses`);
      assert.equal(sentSnippet?.package, TEAM, label);
      assert.deepEqual(result.snippetPackages, [TEAM], label);
    }
    assert.ok(result.hosts.some((entry) => entry.id === "other"), label);
  }
});

test("N1: the push guard ignores a team file of another group, but maps a file still named after a group renamed here", () => {
  const teamFile = remote({ teamGroupPath: "Old", hosts: [host("p", "Old/EU")] });
  const outgoing = buildTeamPayload(vault({ hosts: [host("a", TEAM)] }), TEAM);
  // Another group: choosing it replaces the file on purpose.
  assert.equal(
    guardTeamPushDeletions({ outgoing, remote: teamFile, agreedBase: null, teamPath: TEAM }).payload,
    outgoing,
  );
  // Renamed here from "Old": the private item stays, under the new name.
  const renamed = guardTeamPushDeletions({
    outgoing,
    remote: teamFile,
    agreedBase: null,
    privateIds: toTeamItemIdSets({ hosts: ["p"], snippets: [] }),
    teamPath: TEAM,
    renamedFrom: "Old",
  });
  assert.deepEqual(renamed.kept, { hosts: ["p"], snippets: [] });
  assert.deepEqual(renamed.payload.hosts.map((item) => [item.id, item.group]), [["a", TEAM], ["p", `${TEAM}/EU`]]);
  assert.equal(renamed.payload.teamGroupPath, TEAM);
  // No team file at all: nothing to guard.
  assert.equal(guardTeamPushDeletions({ outgoing, remote: null, agreedBase: null, teamPath: TEAM }).payload, outgoing);
});

test("N1: applyTeamPayload re-homes local copies outside the group unless they are kept outside", () => {
  const local = vault({
    hosts: [
      host("moved", "Private", { lastConnectedAt: 7, password: "mine" }),
      host("stale", "FreedomOld", { password: "mine" }),
    ],
    snippets: [snippet("s1", { package: "Mine" })],
    customGroups: ["Private", "FreedomOld"],
  });
  const incoming = remote({
    hosts: [host("moved", TEAM, { password: "team" }), host("stale", TEAM, { password: "team" })],
    snippets: [snippet("s1", { package: TEAM })],
    snippetPackages: [TEAM],
  });
  // Default: every local copy outside the group stays (conservative).
  const conservative = applyTeamPayload(local, incoming, TEAM);
  assert.deepEqual(conservative.hosts.map((item) => [item.id, item.group]), [["moved", "Private"], ["stale", "FreedomOld"]]);
  assert.equal(conservative.snippets[0].package, "Mine");

  // Only "moved" is kept outside (moved out after the agreed base).
  const applied = applyTeamPayload(local, incoming, TEAM, {
    keepOutsideIds: toTeamItemIdSets({ hosts: ["moved"], snippets: [] }),
  });
  assert.deepEqual(applied.hosts.map((item) => [item.id, item.group, item.password]), [
    ["moved", "Private", "mine"],
    ["stale", TEAM, "team"],
  ]);
  assert.equal(applied.snippets[0].package, TEAM, "the snippet copy is re-homed too");
  const rehomed = applyTeamPayload(vault({ hosts: [host("moved", "Private", { lastConnectedAt: 7 })] }), incoming, TEAM, {
    keepOutsideIds: toTeamItemIdSets(null),
  });
  assert.equal(rehomed.hosts.find((item) => item.id === "moved")?.lastConnectedAt, 7, "device fields stay");

  // The user's choice wins over a group switch: a copy kept outside stays
  // even in the previous team group; without the option it moves.
  const switched = remote({ teamGroupPath: "FreedomVPN", hosts: [host("old", "FreedomVPN")] });
  const inOldGroup = vault({ hosts: [host("old", TEAM, { password: "mine" })] });
  assert.equal(applyTeamPayload(inOldGroup, switched, "FreedomVPN", { previousTeamGroupPath: TEAM }).hosts[0].group, "FreedomVPN");
  assert.equal(applyTeamPayload(inOldGroup, switched, "FreedomVPN", {
    previousTeamGroupPath: TEAM,
    keepOutsideIds: toTeamItemIdSets({ hosts: ["old"], snippets: [] }),
  }).hosts[0].password, "mine");
});

test("N1: copies of team items outside the group are found (not in the previous group, not already decided)", () => {
  const teamFile = remote({
    hosts: [host("h1", TEAM), host("h2", TEAM), host("h3", TEAM), host("h4", `${TEAM}/EU`)],
    snippets: [snippet("s1", { package: TEAM }), snippet("script", { package: "Scripts" })],
  });
  const local = vault({
    hosts: [host("h1", "FreedomOld"), host("h2", "Old"), host("h3", TEAM), host("h4", undefined), host("mine", "Home")],
    snippets: [snippet("s1", { package: "Mine" }), snippet("script", { package: "Scripts" })],
  });
  assert.deepEqual(findTeamCopiesOutsideScope(local, teamFile, TEAM), {
    hosts: ["h1", "h2", "h4"],
    snippets: ["s1"],
  }, "closure scripts outside the group are not team items");
  assert.deepEqual(findTeamCopiesOutsideScope(local, teamFile, TEAM, {
    previousTeamGroupPath: "Old",
    skipIds: toTeamItemIdSets({ hosts: ["h4"], snippets: [] }),
  }), { hosts: ["h1"], snippets: ["s1"] });
  assert.deepEqual(findTeamCopiesOutsideScope(local, null, TEAM), { hosts: [], snippets: [] });
});

test("N1: the agreement record is normalized; private ids are pruned to copies still outside the group", () => {
  assert.deepEqual(normalizeTeamSyncAgreement(null), VOID_TEAM_SYNC_AGREEMENT);
  assert.deepEqual(normalizeTeamSyncAgreement({ groupPath: "", agreed: true }), VOID_TEAM_SYNC_AGREEMENT);
  assert.deepEqual(
    normalizeTeamSyncAgreement({ groupPath: "/Freedom/", agreed: true, privateIds: { hosts: ["a", "a", 3] }, renamedFrom: "Old" }),
    { groupPath: TEAM, agreed: true, privateIds: { hosts: ["a"], snippets: [] }, renamedFrom: "Old" },
  );
  assert.deepEqual(
    pruneTeamPrivateIds(
      { hosts: ["out", "back", "gone"], snippets: ["s-out", "s-in"] },
      vault({
        hosts: [host("out", "Mine"), host("back", TEAM)],
        snippets: [snippet("s-out"), snippet("s-in", { package: TEAM })],
      }),
      TEAM,
    ),
    { hosts: ["out"], snippets: ["s-out"] },
  );
});

// ---------------------------------------------------------------------------
// N5: the team group's snippet packages follow a rename
// ---------------------------------------------------------------------------

test("N5: a followed rename of the team group moves its snippet packages too, so the team keeps them", () => {
  const before = vault({
    hosts: [host("h1", TEAM), host("h2", TEAM)],
    snippets: [
      snippet("s1", { package: TEAM }),
      snippet("s2", { package: `${TEAM}/deploy` }),
      snippet("s3", { package: TEAM }),
      snippet("own", { package: "FreedomTools" }),
    ],
    customGroups: [TEAM],
    snippetPackages: [TEAM, `${TEAM}/deploy`, "FreedomTools"],
  });
  const base = buildTeamPayload(before, TEAM);
  const renamedHosts = before.hosts.map((item) => ({ ...item, group: "FreedomVPN" }));
  const plan = planTeamGroupFollow(
    TEAM,
    { hosts: before.hosts, groups: before.customGroups },
    { hosts: renamedHosts, groups: ["FreedomVPN"] },
  );
  assert.deepEqual(plan, { from: TEAM, to: "FreedomVPN" });
  assert.equal(planTeamGroupFollow(TEAM, { hosts: before.hosts }, { hosts: before.hosts }), null);

  const snippets = followTeamSnippetPackages(before.snippets, plan!);
  assert.deepEqual(snippets.map((item) => item.package), ["FreedomVPN", "FreedomVPN/deploy", "FreedomVPN", "FreedomTools"]);
  assert.equal(snippets[3], before.snippets[3], "unrelated snippets keep their identity");
  assert.deepEqual(
    followTeamSnippetPackagePaths([...before.snippetPackages!, "FreedomVPN"], plan!),
    ["FreedomVPN", "FreedomVPN/deploy", "FreedomTools"],
  );

  const after = vault({
    ...before,
    hosts: renamedHosts,
    customGroups: ["FreedomVPN"],
    snippets,
    snippetPackages: followTeamSnippetPackagePaths(before.snippetPackages!, plan!),
  });
  const out = buildTeamPayload(after, plan!.to);
  assert.deepEqual(ids(out.snippets), ["s1", "s2", "s3"]);
  assert.deepEqual(out.snippetPackages, ["FreedomVPN", "FreedomVPN/deploy"]);
  // Compared with the base under the new name (as the team sees it): nothing is lost.
  assert.equal(detectSuspiciousShrink(out, base, null).suspicious, false);
  assert.equal(
    getTeamPayloadHash(out),
    getTeamPayloadHash(remapTeamPayloadGroup(base, TEAM, "FreedomVPN")),
    "the renamed slice is the old one under the new name",
  );
});


// ---------------------------------------------------------------------------
// P1-P5: the round principles as pure functions (table-driven)
// ---------------------------------------------------------------------------

type Meta = { baseSyncedAt?: number; deletions?: Array<{ entityType: string; id: string; deletedAt?: number }> };
const withMeta = (payload: SyncPayload, meta: Meta): SyncPayload => ({
  ...payload,
  syncMeta: {
    schemaVersion: 1,
    generatedAt: 1,
    localChanged: true,
    changeSummary: { hasLocalChanges: true, hasRemoteChanges: false, hasConflicts: false, byEntity: {}, conflicts: [] },
    ...(meta.baseSyncedAt !== undefined ? { baseSyncedAt: meta.baseSyncedAt } : {}),
    deletions: (meta.deletions ?? []).map((record) => ({ deletedAt: 5, ...record })),
  },
} as SyncPayload);

test("P1: a team file descends from the agreed base only when it is that file or was written on top of it", () => {
  const base = remote({ syncedAt: 100 });
  const cases: Array<[string, SyncPayload | null, SyncPayload | null, boolean]> = [
    ["the base itself", remote({ syncedAt: 100 }), base, true],
    ["written on top of the base", withMeta(remote({ syncedAt: 200 }), { baseSyncedAt: 100 }), base, true],
    ["written on top of an older state (overwrote ours)", withMeta(remote({ syncedAt: 200 }), { baseSyncedAt: 50 }), base, false],
    ["two versions later", withMeta(remote({ syncedAt: 300 }), { baseSyncedAt: 200 }), base, false],
    ["no lineage recorded", remote({ syncedAt: 200 }), base, false],
    ["no agreed base", remote({ syncedAt: 100 }), null, false],
    ["base without a stamp", remote({ syncedAt: 0 }), remote({ syncedAt: 0 }), false],
    ["no team file", null, base, false],
  ];
  for (const [label, file, agreed, expected] of cases) {
    assert.equal(teamPayloadDescendsFrom(file, agreed), expected, label);
  }
});

test("P1: a pull may remove an item only with lineage from the agreed base or an explicit deletion record", () => {
  const base = remote({ syncedAt: 100 });
  const child = withMeta(remote({ syncedAt: 200 }), { baseSyncedAt: 100 });
  const sibling = withMeta(remote({ syncedAt: 200 }), {
    baseSyncedAt: 50,
    deletions: [{ entityType: "hosts", id: "gone" }, { entityType: "customGroups", id: "/Freedom/old/" }],
  });
  const cases: Array<[string, SyncPayload, SyncPayload | null, string, string, boolean]> = [
    ["child of the agreed base", child, base, "hosts", "x", true],
    ["sibling, no record", sibling, base, "hosts", "x", false],
    ["sibling, explicit record", sibling, base, "hosts", "gone", true],
    ["record for another collection", sibling, base, "snippets", "gone", false],
    ["record matched by normalized path", sibling, base, "customGroups", "Freedom/old", true],
    ["no agreed base, no record", child, null, "hosts", "x", false],
    ["no agreed base, explicit record", sibling, null, "hosts", "gone", true],
  ];
  for (const [label, file, agreed, collection, id, expected] of cases) {
    assert.equal(
      mayPullRemoveTeamItem(file, agreed, collection as "hosts", id),
      expected,
      label,
    );
  }
  assert.equal(hasTeamDeletionRecord(null, "hosts", "gone"), false);
});

test("P1/P2/P3: resolveTeamPull decides presence and content per case", () => {
  // x: the item under test; "keep" is always there.
  type Side = "absent" | "v1" | "v2";
  const version = (side: Side, port: number) => (side === "absent" ? [] : [host("x", TEAM, { port })]);
  const cases: Array<{
    label: string;
    base: "agreed" | "stored" | "none";
    inBase: boolean;
    local: Side;
    remote: Side;
    lineage?: boolean;
    record?: boolean;
    isPrivate?: boolean;
    expected: "absent" | number;
  }> = [
    // Content (P3)
    { label: "same on both sides", base: "agreed", inBase: true, local: "v1", remote: "v1", expected: 22 },
    { label: "edited here only", base: "agreed", inBase: true, local: "v2", remote: "v1", expected: 2200 },
    { label: "edited by the team only", base: "agreed", inBase: true, local: "v1", remote: "v2", expected: 3300 },
    { label: "stale stored base: the team edit wins", base: "stored", inBase: true, local: "v1", remote: "v2", expected: 3300 },
    { label: "stale stored base: my later edit wins", base: "stored", inBase: true, local: "v2", remote: "v1", expected: 2200 },
    { label: "no base: the team copy wins", base: "none", inBase: false, local: "v2", remote: "v1", expected: 22 },
    { label: "base without the item: the team copy wins", base: "agreed", inBase: false, local: "v2", remote: "v1", expected: 22 },
    // Missing in the team file (P1)
    { label: "agreed, lineage: a teammate deleted it", base: "agreed", inBase: true, local: "v1", remote: "absent", lineage: true, expected: "absent" },
    { label: "agreed, no lineage (overwritten upload): kept", base: "agreed", inBase: true, local: "v1", remote: "absent", expected: 22 },
    { label: "agreed, no lineage, explicit record: removed", base: "agreed", inBase: true, local: "v1", remote: "absent", record: true, expected: "absent" },
    { label: "agreed, lineage, edited here meanwhile: kept", base: "agreed", inBase: true, local: "v2", remote: "absent", lineage: true, expected: 2200 },
    { label: "new here: kept", base: "agreed", inBase: false, local: "v1", remote: "absent", lineage: true, expected: 22 },
    { label: "stale stored base: kept", base: "stored", inBase: true, local: "v1", remote: "absent", expected: 22 },
    { label: "no base, explicit record: removed", base: "none", inBase: false, local: "v1", remote: "absent", record: true, expected: "absent" },
    // Missing here (P2 mirror, P4d)
    { label: "deleted here after the agreed base", base: "agreed", inBase: true, local: "absent", remote: "v1", expected: "absent" },
    { label: "deleted here, but the team edited it", base: "agreed", inBase: true, local: "absent", remote: "v2", expected: 3300 },
    { label: "deleted here while not agreed (stale base): comes back", base: "stored", inBase: true, local: "absent", remote: "v1", expected: 22 },
    { label: "added by the team", base: "agreed", inBase: false, local: "absent", remote: "v1", expected: 22 },
    { label: "private, my copy deleted: the team version comes in", base: "agreed", inBase: true, local: "absent", remote: "v1", isPrivate: true, expected: 22 },
  ];
  for (const item of cases) {
    const baseFile = remote({ hosts: [host("keep", TEAM), ...(item.inBase ? version("v1", 22) : [])], syncedAt: 100 });
    const localSlice = buildTeamPayload(vault({
      hosts: [host("keep", TEAM), ...version(item.local, item.local === "v2" ? 2200 : 22)],
      customGroups: [TEAM],
    }), TEAM);
    let teamFile = remote({
      hosts: [host("keep", TEAM), ...version(item.remote, item.remote === "v2" ? 3300 : 22)],
      customGroups: [TEAM],
      syncedAt: 200,
    });
    teamFile = withMeta(teamFile, {
      baseSyncedAt: item.lineage ? 100 : 50,
      deletions: item.record ? [{ entityType: "hosts", id: "x" }] : [],
    });
    const result = resolveTeamPull({
      local: localSlice,
      remote: teamFile,
      agreedBase: item.base === "agreed" ? baseFile : null,
      storedBase: item.base === "stored" ? baseFile : null,
      privateIds: toTeamItemIdSets(item.isPrivate ? { hosts: ["x"], snippets: [] } : null),
      teamPath: TEAM,
    });
    const x = result.hosts.find((entry) => entry.id === "x");
    if (item.expected === "absent") assert.equal(x, undefined, item.label);
    else assert.equal(x?.port, item.expected, item.label);
    assert.ok(result.hosts.some((entry) => entry.id === "keep"), item.label);
    assert.equal(result.teamGroupPath, TEAM);
  }
});

test("P1: resolveTeamPull never drops keys or scripts an item it keeps still uses", () => {
  const agreed = remote({ hosts: [host("x", TEAM, { identityFileId: "k" })], keys: [key("k")], syncedAt: 100 });
  const local = buildTeamPayload(vault({ hosts: [host("x", TEAM, { identityFileId: "k" })], keys: [key("k")] }), TEAM);
  const teamFile = withMeta(remote({ syncedAt: 200 }), { baseSyncedAt: 50 });
  const result = resolveTeamPull({ local, remote: teamFile, agreedBase: agreed, teamPath: TEAM });
  assert.deepEqual(ids(result.hosts), ["x"]);
  assert.deepEqual(ids(result.keys), ["k"]);
});

test("P4c: withTeamItemsFrom adds only the named team items with what they reference", () => {
  const target = buildTeamPayload(vault({ hosts: [host("a", TEAM)], customGroups: [TEAM] }), TEAM, { syncedAt: 7 });
  const source = remote({
    hosts: [host("a", TEAM, { port: 1 }), host("b", `${TEAM}/EU`, { identityFileId: "kb" }), host("c", TEAM)],
    keys: [key("kb"), key("unused")],
    customGroups: [TEAM, `${TEAM}/EU`],
    snippets: [snippet("s", { package: TEAM })],
    snippetPackages: [TEAM],
  });
  const result = withTeamItemsFrom(target, source, { hosts: ["a", "b"], snippets: ["s"] }, TEAM);
  assert.deepEqual(result.hosts.map((item) => [item.id, item.port]), [["a", undefined], ["b", undefined]]);
  assert.deepEqual(ids(result.keys), ["kb"]);
  assert.deepEqual(result.customGroups, [TEAM, `${TEAM}/EU`]);
  assert.deepEqual(ids(result.snippets), ["s"]);
  assert.deepEqual(result.snippetPackages, [TEAM]);
  assert.equal(result.syncedAt, 7);
  assert.equal(withTeamItemsFrom(target, source, { hosts: ["a"] }, TEAM), target, "nothing to add: same object");
  assert.equal(withTeamItemsFrom(target, null, { hosts: ["b"] }, TEAM), target);
});

test("P4b: an agreement write is compare-and-set against the record and config read at the end of the round", () => {
  const record = (overrides: Partial<TeamSyncAgreement>): TeamSyncAgreement => ({
    groupPath: TEAM,
    agreed: true,
    privateIds: { hosts: ["p1"], snippets: [] },
    renamedFrom: null,
    ...overrides,
  });
  const write = { roundGroupPath: TEAM, agreed: true, privateIds: { hosts: ["p2"], snippets: [] }, renamedFrom: null };
  const cases: Array<[string, TeamSyncAgreement, string | null, TeamSyncAgreement | null]> = [
    ["same group: privates merged", record({}), TEAM,
      { groupPath: TEAM, agreed: true, privateIds: { hosts: ["p1", "p2"], snippets: [] }, renamedFrom: null }],
    ["same group, void record: fresh", VOID_TEAM_SYNC_AGREEMENT, TEAM,
      { groupPath: TEAM, agreed: true, privateIds: { hosts: ["p2"], snippets: [] }, renamedFrom: null }],
    ["same group, record of another group: fresh", record({ groupPath: "Other" }), TEAM,
      { groupPath: TEAM, agreed: true, privateIds: { hosts: ["p2"], snippets: [] }, renamedFrom: null }],
    ["rename followed during the round: privates added, agreed/renamedFrom kept",
      record({ groupPath: "FreedomVPN", agreed: false, renamedFrom: TEAM }), "FreedomVPN",
      { groupPath: "FreedomVPN", agreed: false, privateIds: { hosts: ["p1", "p2"], snippets: [] }, renamedFrom: TEAM }],
    ["rename followed, nothing new: no write",
      record({ groupPath: "FreedomVPN", agreed: false, renamedFrom: TEAM, privateIds: { hosts: ["p2"], snippets: [] } }),
      "FreedomVPN", null],
    ["switched to another group: no write", VOID_TEAM_SYNC_AGREEMENT, "Other", null],
    ["\"Not selected\" during the round: no write", VOID_TEAM_SYNC_AGREEMENT, null, null],
  ];
  for (const [label, current, configGroupPath, expected] of cases) {
    assert.deepEqual(planTeamAgreementWrite({ ...write, current, configGroupPath }), expected, label);
  }
  // Pruning runs on the merged list; renamedFrom is what the round says.
  assert.deepEqual(planTeamAgreementWrite({
    ...write,
    current: record({}),
    configGroupPath: TEAM,
    agreed: false,
    renamedFrom: "Old",
    prune: (lists) => ({ hosts: lists.hosts.filter((id) => id !== "p1"), snippets: lists.snippets }),
  }), { groupPath: TEAM, agreed: false, privateIds: { hosts: ["p2"], snippets: [] }, renamedFrom: "Old" });
});

test("P4d: a private id whose copy is gone stays private until the team version is brought in", () => {
  const privateIds = { hosts: ["out", "back", "gone-team", "gone-everywhere"], snippets: ["s-gone"] };
  const local = vault({ hosts: [host("out", "Mine"), host("back", TEAM)] });
  const teamFile = remote({ hosts: [host("gone-team", TEAM), host("out", TEAM)], snippets: [snippet("s-gone", { package: TEAM })] });
  assert.deepEqual(pruneTeamPrivateIds(privateIds, local, TEAM, teamFile), {
    hosts: ["out", "gone-team"],
    snippets: ["s-gone"],
  });
  assert.deepEqual(findOrphanedTeamPrivateIds(privateIds, local, teamFile, TEAM), {
    hosts: ["gone-team"],
    snippets: ["s-gone"],
  });
  assert.deepEqual(findOrphanedTeamPrivateIds(null, local, teamFile, TEAM), { hosts: [], snippets: [] });
});

test("P1: deletion records of the team file are carried into the next upload (newest first, bounded)", () => {
  const outgoing = buildTeamPayload(vault({ hosts: [host("a", TEAM)] }), TEAM, { syncedAt: 9 });
  assert.equal(withCarriedTeamDeletions(outgoing, remote()), outgoing, "nothing to carry");
  const teamFile = withMeta(remote(), {
    deletions: [
      { entityType: "hosts", id: "old", deletedAt: 1 },
      { entityType: "hosts", id: "new", deletedAt: 3 },
      { entityType: "hosts", id: "a", deletedAt: 2 },
      { entityType: "customGroups", id: "/Freedom/", deletedAt: 2 },
    ],
  });
  const carried = withCarriedTeamDeletions(outgoing, teamFile);
  assert.deepEqual(
    carried.syncMeta?.deletions.map((record) => record.id),
    ["new", "/Freedom/", "old"],
    "newest first; a host carried again is not deleted any more",
  );
  const withGroup = buildTeamPayload(vault({ hosts: [host("a", TEAM)], customGroups: [TEAM] }), TEAM, { syncedAt: 9 });
  assert.deepEqual(withCarriedTeamDeletions(withGroup, teamFile).syncMeta?.deletions.map((record) => record.id), ["new", "old"]);
  assert.equal(carried.syncedAt, 9);
  assert.equal(getTeamPayloadHash(carried), getTeamPayloadHash(outgoing), "the hash ignores sync metadata");
});

test("P4/renames: a payload belongs to the group, to the group renamed from, or to another group", () => {
  const own = remote({ teamGroupPath: TEAM, hosts: [host("a", TEAM)] });
  const untagged = { ...remote({ hosts: [host("a", TEAM)] }) } as SyncPayload & { teamGroupPath?: string };
  delete untagged.teamGroupPath;
  const old = remote({ teamGroupPath: "Old", hosts: [host("a", "Old/EU")], syncedAt: 5 });
  assert.equal(teamPayloadForGroup(own, TEAM), own);
  assert.equal(teamPayloadForGroup(untagged, TEAM), untagged);
  assert.equal(teamPayloadForGroup(old, TEAM), null);
  const mapped = teamPayloadForGroup(old, TEAM, "Old");
  assert.deepEqual(mapped?.hosts.map((item) => item.group), [`${TEAM}/EU`]);
  assert.equal(mapped?.syncedAt, 5, "the version stamp stays");
  assert.equal(teamPayloadForGroup(null, TEAM), null);
});

test("N5/N3: local team items the team file does not know, with their snippet packages", () => {
  const local = buildTeamPayload(vault({
    hosts: [host("known", TEAM), host("mine", `${TEAM}/EU`)],
    snippets: [snippet("s-known", { package: TEAM }), snippet("s-mine", { package: `${TEAM}/tools` }), snippet("script")],
    customGroups: [TEAM],
  }), TEAM);
  const teamFile = remote({ hosts: [host("known", TEAM)], snippets: [snippet("s-known", { package: TEAM })] });
  assert.deepEqual(findTeamItemsUnknownToFile(local, teamFile, TEAM), {
    hosts: ["mine"],
    snippets: ["s-mine"],
    packages: [`${TEAM}/tools`],
  });
  assert.deepEqual(findTeamItemsUnknownToFile(local, null, TEAM).hosts, ["known", "mine"]);
  assert.deepEqual(
    listTeamSnippetPackages({ snippets: [snippet("a", { package: TEAM }), snippet("b", { package: "Freedom2" })], snippetPackages: [`${TEAM}/x`, "Other"] }, TEAM),
    [TEAM, `${TEAM}/x`],
  );
});

test("N7: unreadable team credentials are listed per item with a readable label", () => {
  const ENC = "enc:v1:djEwQVDWRdug3rd4g+FQA0GciphertextOfAnotherDevice==";
  const payload = remote({
    hosts: [
      host("h1", TEAM, { label: "Prod", password: ENC, telnetPassword: ENC }),
      host("h2", TEAM, { label: "", hostname: "db.example", password: ENC }),
      host("h3", TEAM),
    ],
    keys: [key("k1", { label: "Deploy", privateKey: ENC })],
    identities: [identity("i1", { label: "", username: "ops", password: ENC })],
    proxyProfiles: [proxy("p1", { label: "Bastion", config: { type: "socks5", host: "x", port: 1, password: ENC } })],
    groupConfigs: [{ path: TEAM, password: ENC } as GroupConfig],
  });
  assert.deepEqual(listTeamUnreadableCredentials(payload), [
    { kind: "host", label: "Prod" },
    { kind: "host", label: "db.example" },
    { kind: "key", label: "Deploy" },
    { kind: "identity", label: "ops" },
    { kind: "proxyProfile", label: "Bastion" },
    { kind: "groupSettings", label: TEAM },
  ]);
  assert.deepEqual(listTeamUnreadableCredentials(remote({ hosts: [host("ok", TEAM)] })), []);
});

test("P1: team payload stamps differ within one millisecond and stay exactly representable", () => {
  assert.equal(teamSyncStamp(1000, () => 0), 1000);
  assert.equal(teamSyncStamp(1000, () => 0.5), 1000.5);
  assert.notEqual(teamSyncStamp(1000, () => 0.1), teamSyncStamp(1000, () => 0.2));
  const stamp = teamSyncStamp(1760000000000, () => 0.999);
  assert.equal(JSON.parse(JSON.stringify(stamp)), stamp);
  assert.ok(stamp < 1760000000001);
});

// ---------------------------------------------------------------------------
// fix4: V1 / V2 / G2 / V3 / F1
// ---------------------------------------------------------------------------

test("V1: deletion records this device already applied (the same record is in its base) are dropped before a pull", () => {
  const base = withMeta(remote({ syncedAt: 100.25 }), {
    deletions: [
      { entityType: "hosts", id: "h1", deletedAt: 120 },
      { entityType: "customGroups", id: "Freedom/dev", deletedAt: 120 },
    ],
  });
  const file = withMeta(remote({ syncedAt: 300 }), {
    baseSyncedAt: 200,
    deletions: [
      { entityType: "hosts", id: "h1", deletedAt: 120 }, // in the base: applied
      { entityType: "customGroups", id: "/Freedom/dev/", deletedAt: 120 }, // same path, normalized
      // fix5 (S2): older than the base but not in it — still counts (the
      // timestamp rule is gone: it dropped a deletion that won a PUT race, D2).
      { entityType: "hosts", id: "old", deletedAt: 50 },
      { entityType: "hosts", id: "edge", deletedAt: 100 }, // the base's own millisecond: counts
      { entityType: "hosts", id: "h1-again", deletedAt: 150 }, // new
      { entityType: "groupConfigs", id: "Freedom/dev", deletedAt: 150 }, // new
    ],
  });
  const stripped = withoutAppliedTeamDeletions(file, base);
  assert.deepEqual(stripped.syncMeta?.deletions.map((record) => record.id), ["old", "edge", "h1-again", "Freedom/dev"]);
  assert.equal(stripped.syncMeta?.baseSyncedAt, 200, "the rest of the metadata stays");
  assert.equal(stripped.syncedAt, 300);
  // The same item deleted again after the base (newer record) counts.
  const again = withMeta(remote({ syncedAt: 300 }), { deletions: [{ entityType: "hosts", id: "h1", deletedAt: 130 }] });
  assert.deepEqual(withoutAppliedTeamDeletions(again, base).syncMeta?.deletions.map((record) => record.id), ["h1"]);
  // Nothing to drop / no base: the same object.
  assert.equal(withoutAppliedTeamDeletions(file, null), file);
  const fresh = withMeta(remote({ syncedAt: 300 }), { deletions: [{ entityType: "hosts", id: "n", deletedAt: 250 }] });
  assert.equal(withoutAppliedTeamDeletions(fresh, base), fresh);

  // In a pull: the host and the subgroup put back here stay.
  const local = buildTeamPayload(vault({ hosts: [host("h1", TEAM)], customGroups: [TEAM, `${TEAM}/dev`] }), TEAM);
  const teamFile = withMeta(remote({ syncedAt: 300, customGroups: [TEAM] }), {
    baseSyncedAt: 100.25,
    deletions: [
      { entityType: "hosts", id: "h1", deletedAt: 120 },
      { entityType: "customGroups", id: `${TEAM}/dev`, deletedAt: 120 },
    ],
  });
  const before = resolveTeamPull({ local, remote: teamFile, agreedBase: base, teamPath: TEAM });
  assert.deepEqual(ids(before.hosts), [], "the raw record deletes the re-added host (the defect)");
  const after = resolveTeamPull({ local, remote: withoutAppliedTeamDeletions(teamFile, base), agreedBase: base, teamPath: TEAM });
  assert.deepEqual(ids(after.hosts), ["h1"]);
  assert.deepEqual([...after.customGroups].sort(), [TEAM, `${TEAM}/dev`]);
});

test("V1: re-adding an item drops its record from what this device carries, path-keyed collections included", () => {
  const teamFile = withMeta(remote(), {
    deletions: [
      { entityType: "customGroups", id: `${TEAM}/dev`, deletedAt: 3 },
      { entityType: "groupConfigs", id: `${TEAM}/dev`, deletedAt: 3 },
      { entityType: "snippetPackages", id: `${TEAM}/pkg/`, deletedAt: 3 },
      { entityType: "hosts", id: "gone", deletedAt: 3 },
    ],
  });
  const outgoing = buildTeamPayload(vault({
    customGroups: [TEAM, `/${TEAM}/dev`],
    groupConfigs: [{ path: `${TEAM}/dev`, username: "bob" } as GroupConfig],
    snippetPackages: [`${TEAM}/pkg`],
  }), TEAM, { syncedAt: 9 });
  assert.deepEqual(withCarriedTeamDeletions(outgoing, teamFile).syncMeta?.deletions.map((record) => record.id), ["gone"]);
});

test("V1: the team manager's upload-time merge sides: stale records are no tombstones (remote: applied; local: held by the remote)", () => {
  const base = withMeta(remote({ syncedAt: 100 }), { deletions: [{ entityType: "hosts", id: "h1", deletedAt: 120 }] });
  const local = withMeta(remote({ syncedAt: 300, hosts: [host("h1", TEAM)] }), {
    deletions: [
      { entityType: "hosts", id: "back", deletedAt: 120 }, // the newer remote has it again
      { entityType: "hosts", id: "gone", deletedAt: 120 },
    ],
  });
  const newer = withMeta(remote({ syncedAt: 200, hosts: [host("back", TEAM)] }), {
    deletions: [
      { entityType: "hosts", id: "h1", deletedAt: 120 },
      { entityType: "hosts", id: "new", deletedAt: 150 },
    ],
  });
  const sides = prepareTeamMergeSides(base, local, newer);
  assert.deepEqual(sides.local.syncMeta?.deletions.map((record) => record.id), ["gone"]);
  assert.deepEqual(sides.remote.syncMeta?.deletions.map((record) => record.id), ["new"]);
  assert.equal(sides.local.hosts, local.hosts);
});

test("V2: an agreement is confirmed when agreed or merge-confirmed; the flag survives normalization and same-group writes", () => {
  assert.equal(isTeamSyncAgreementConfirmed(null), false);
  assert.equal(isTeamSyncAgreementConfirmed(VOID_TEAM_SYNC_AGREEMENT), false);
  const record = normalizeTeamSyncAgreement({ groupPath: TEAM, agreed: false, renamedFrom: "Old", mergeConfirmed: true });
  assert.equal(record.mergeConfirmed, true);
  assert.equal(isTeamSyncAgreementConfirmed(record), true);
  assert.equal(isTeamSyncAgreementConfirmed(normalizeTeamSyncAgreement({ groupPath: TEAM, agreed: true })), true);
  assert.equal("mergeConfirmed" in normalizeTeamSyncAgreement({ groupPath: TEAM, mergeConfirmed: "yes" }), false);
  const write = { configGroupPath: TEAM, roundGroupPath: TEAM, agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: null };
  assert.equal(planTeamAgreementWrite({ ...write, current: VOID_TEAM_SYNC_AGREEMENT, mergeConfirmed: true })?.mergeConfirmed, true);
  assert.equal(planTeamAgreementWrite({ ...write, current: record, agreed: true })?.mergeConfirmed, true, "kept for the same group");
  assert.equal(planTeamAgreementWrite({ ...write, current: { ...record, groupPath: "Other" } })?.mergeConfirmed, undefined);
});

test("F1/S3b: group settings count as the team's only when their values equal the team file's (or the base's) at that path", () => {
  const local = buildTeamPayload(vault({
    hosts: [host("h", TEAM)],
    groupConfigs: [
      { path: TEAM, username: "team" } as GroupConfig,
      { path: `${TEAM}/Mine`, password: "own" } as GroupConfig,
      { path: `${TEAM}/Empty`, order: 1 } as GroupConfig,
      { path: `${TEAM}/Same`, username: "same", order: 7 } as GroupConfig,
    ],
  }), TEAM);
  // fix5 (adapted): the path alone no longer makes a setting the team's —
  // that let "Switch to group" / join share or drop own credentials at a
  // path the team file has (X1, X2, D3). Different values: own.
  const teamFile = remote({
    groupConfigs: [
      { path: TEAM, username: "other" } as GroupConfig,
      { path: `${TEAM}/Same`, username: "same", order: 1000 } as GroupConfig, // tree order is ignored
    ],
  });
  assert.deepEqual(findTeamGroupSettingsUnknownToFile(local, teamFile, TEAM), [TEAM, `${TEAM}/Mine`]);
  assert.deepEqual(findTeamGroupSettingsUnknownToFile(local, null, TEAM), [TEAM, `${TEAM}/Mine`, `${TEAM}/Same`]);
  // Equal to the stored base's setting there: the team's (the team changed it since).
  const base = remote({ groupConfigs: [{ path: TEAM, username: "team" } as GroupConfig] });
  assert.deepEqual(findTeamGroupSettingsUnknownToFile(local, teamFile, TEAM, base), [`${TEAM}/Mine`]);
  // An order-only team config at the path does not make own credentials the team's (X1).
  const own = buildTeamPayload(vault({ groupConfigs: [{ path: TEAM, username: "ivan", password: "pw", order: 7 } as GroupConfig] }), TEAM);
  assert.deepEqual(findTeamGroupSettingsUnknownToFile(own, remote({ groupConfigs: [{ path: TEAM, order: 1000 } as GroupConfig] }), TEAM), [TEAM]);
});

test("S3a: the tree order of group configs is not team data: stripped from the payload and the hash, never applied", () => {
  const local = vault({
    hosts: [host("h", TEAM)],
    groupConfigs: [
      { path: TEAM, username: "ops", order: 3 } as GroupConfig,
      { path: `${TEAM}/EU`, order: 5 } as GroupConfig,
      { path: "Home", username: "me", order: 9 } as GroupConfig,
    ],
  });
  const payload = buildTeamPayload(local, TEAM);
  // fix6 (R7, adapted: this asserted that a path-only config is uploaded):
  // a config without settings is no team data.
  assert.deepEqual(payload.groupConfigs, [{ path: TEAM, username: "ops" }]);
  assert.equal(
    getTeamPayloadHash(remote({ groupConfigs: [{ path: TEAM, username: "ops", order: 1 } as GroupConfig] })),
    getTeamPayloadHash(remote({ groupConfigs: [{ path: TEAM, username: "ops", order: 2 } as GroupConfig] })),
  );
  // A teammate's file (also an older build's, with order): its settings are
  // applied, the local order stays; a new config gets no order.
  const teamFile = remote({
    groupConfigs: [
      { path: TEAM, username: "team", order: 1000 } as GroupConfig,
      { path: `${TEAM}/US`, password: "us", order: 2000 } as GroupConfig,
    ],
  });
  const applied = applyTeamPayload(local, teamFile, TEAM);
  assert.deepEqual(applied.groupConfigs, [
    { path: TEAM, username: "team", order: 3 },
    { path: "Home", username: "me", order: 9 },
    { path: `${TEAM}/US`, password: "us" },
  ]);
});

test("S5: copies of team items changed here count as own: content differs from the team file and the base (device fields ignored)", () => {
  const teamFile = remote({
    hosts: [host("t1", TEAM), host("t2", TEAM), host("t3", TEAM, { port: 2003 })],
    snippets: [snippet("s1", { package: TEAM })],
  });
  const base = remote({ hosts: [host("t1", TEAM), host("t2", TEAM), host("t3", TEAM)] });
  const local = buildTeamPayload(vault({
    hosts: [
      host("t1", TEAM, { lastConnectedAt: 99 }), // only a device field differs: the team's
      host("t2", TEAM, { password: "set-while-not-sharing" }), // changed here
      host("t3", TEAM), // equals the base (the team changed it since): the team's
      host("mine", TEAM), // unknown id: counted by findTeamItemsUnknownToFile
    ],
    snippets: [snippet("s1", { package: TEAM, command: "edited" })],
  }), TEAM);
  assert.deepEqual(findTeamCopiesChangedHere(local, teamFile, TEAM, base), { hosts: ["t2"], snippets: ["s1"] });
  assert.deepEqual(findTeamCopiesChangedHere(local, teamFile, TEAM, null).hosts, ["t2", "t3"], "no base: any difference");
  assert.deepEqual(findTeamCopiesChangedHere(local, null, TEAM, base), { hosts: [], snippets: [] });
  const own = findTeamOwnItems(local, teamFile, TEAM, base);
  assert.deepEqual(own.hosts, ["mine"]);
  assert.deepEqual(own.changed, { hosts: ["t2"], snippets: ["s1"] });
  assert.equal(hasTeamOwnItems(own), true);
  const clean = buildTeamPayload(vault({ hosts: [host("t1", TEAM), host("t2", TEAM)] }), TEAM);
  assert.equal(hasTeamOwnItems(findTeamOwnItems(clean, teamFile, TEAM, base)), false);
});

test("S3: a switch reports a config left in the old group only when it carries settings (not a bare path / tree order)", () => {
  const data = vault({
    customGroups: ["VPN"],
    groupConfigs: [
      { path: TEAM, order: 1000 } as GroupConfig,
      { path: "VPN", username: "team" } as GroupConfig,
    ],
  });
  const moved = moveTeamGroupItems(data, TEAM, "VPN");
  assert.deepEqual(moved.groupConfigs?.map((item) => item.path), [TEAM, "VPN"], "the path is taken: it stays");
  assert.equal(findTeamItemsLeftInGroup(moved, TEAM, "VPN"), null);
});

test("G2: a switch moves everything of the previous group under the new path; what stays behind is reported", () => {
  const data = vault({
    hosts: [host("t1", TEAM), host("t2", `${TEAM}/EU`), host("p", "Home"), host("free2", "Freedom2")],
    snippets: [snippet("s1", { package: TEAM }), snippet("s2", { package: `${TEAM}/tools` }), snippet("own", { package: "Home" })],
    customGroups: [TEAM, `${TEAM}/EU`, `${TEAM}/Lab`, "Home", "VPN"],
    snippetPackages: [TEAM, `${TEAM}/tools`],
    groupConfigs: [
      { path: `${TEAM}/EU`, username: "eu" } as GroupConfig,
      { path: TEAM, username: "team" } as GroupConfig,
      { path: "VPN", username: "mine" } as GroupConfig,
    ],
  });
  const moved = moveTeamGroupItems(data, TEAM, "VPN");
  assert.deepEqual(moved.hosts.map((item) => [item.id, item.group]), [
    ["t1", "VPN"], ["t2", "VPN/EU"], ["p", "Home"], ["free2", "Freedom2"],
  ]);
  assert.equal(moved.hosts[2], data.hosts[2], "untouched items keep their identity");
  assert.deepEqual(moved.snippets.map((item) => item.package), ["VPN", "VPN/tools", "Home"]);
  assert.deepEqual(moved.customGroups, ["VPN", "VPN/EU", "VPN/Lab", "Home"]);
  assert.deepEqual(moved.snippetPackages, ["VPN", "VPN/tools"]);
  assert.deepEqual(moved.groupConfigs?.map((item) => item.path), ["VPN/EU", TEAM, "VPN"],
    "a config whose new path is taken stays where it is");
  assert.deepEqual(findTeamItemsLeftInGroup(moved, TEAM, "VPN"), { groupPath: TEAM, hosts: 0, snippets: 0, groups: 1 });
  assert.equal(findTeamItemsLeftInGroup(moveTeamGroupItems(vault({ hosts: [host("a", TEAM)] }), TEAM, "VPN"), TEAM, "VPN"), null);
  // Nested paths or nothing to move: the same object.
  assert.equal(moveTeamGroupItems(data, TEAM, `${TEAM}/EU`), data);
  assert.equal(moveTeamGroupItems(data, `${TEAM}/EU`, TEAM), data);
  assert.equal(moveTeamGroupItems(data, "Nope", "VPN"), data);
  assert.deepEqual(findTeamItemsLeftInGroup(data, TEAM, `${TEAM}/EU`), { groupPath: TEAM, hosts: 1, snippets: 2, groups: 3 });
});

test("fix5 (S1): two uploads within a second — content resolves against the agreed base, so the later upload wins (documented limitation)", () => {
  // The V3 "sibling parent" heuristic is gone: our own upload (agreed base)
  // and the teammate's upload that overwrote it were both made on top of the
  // same file. Against our base, only the teammate changed h1 and h2 (our
  // edit of h2 is in the base): the later upload wins for content. Presence
  // is unchanged (P1): our new host a1 is kept, theirs (b1) arrives.
  const ours = withMeta(remote({ syncedAt: 200, hosts: [host("h1", TEAM), host("h2", TEAM, { port: 2002 }), host("a1", TEAM)] }), { baseSyncedAt: 100 });
  const theirs = withMeta(remote({ syncedAt: 201, hosts: [host("h1", TEAM, { port: 2001 }), host("h2", TEAM), host("b1", TEAM)] }), { baseSyncedAt: 100 });
  const local = buildTeamPayload(vault({ hosts: ours.hosts }), TEAM);
  const port = (payload: SyncPayload, id: string) => payload.hosts.find((item) => item.id === id)?.port;
  const merged = resolveTeamPull({ local, remote: theirs, agreedBase: ours, teamPath: TEAM });
  assert.deepEqual(ids(merged.hosts).sort(), ["a1", "b1", "h1", "h2"]);
  assert.equal(port(merged, "h1"), 2001);
  assert.equal(port(merged, "h2"), undefined, "the later upload wins for h2");
  // An ordinary upload-time merge (D1): the teammate's file merged ours and
  // records our base as its parent — our edit made on top of it is kept.
  const mine = withMeta(remote({ syncedAt: 300, hosts: [host("h1", TEAM), host("b1", TEAM)] }), { baseSyncedAt: 100 });
  const mergedByThem = withMeta(remote({ syncedAt: 301, hosts: [host("h1", TEAM, { port: 2001 }), host("b1", TEAM)] }), { baseSyncedAt: 100 });
  const edited = buildTeamPayload(vault({ hosts: [host("h1", TEAM), host("b1", TEAM, { port: 2222 })] }), TEAM);
  const after = resolveTeamPull({ local: edited, remote: mergedByThem, agreedBase: mine, teamPath: TEAM });
  assert.equal(port(after, "b1"), 2222, "our edit of b1 is not reverted");
  assert.equal(port(after, "h1"), 2001, "their edit of h1 arrives");
});

// ---------------------------------------------------------------------------
// fix6: one own-item rule for every collection (R1), "take the team version"
// (R2), switch onto an empty same-named group (R5), order is device-local (R7)
// ---------------------------------------------------------------------------

const fix6TeamHost = host("t1", TEAM, { identityId: "id1", identityFileId: "k1", proxyProfileId: "px1", loginScriptId: "s1" });
const fix6TeamFile = () => remote({
  hosts: [fix6TeamHost],
  identities: [identity("id1", { authMethod: "password", password: "team-pw" })],
  keys: [key("k1")],
  proxyProfiles: [proxy("px1", { config: { type: "socks5", host: "proxy.example", port: 1080, username: "team", password: "team-proxy-pw" } })],
  snippets: [snippet("s1"), snippet("p1", { package: TEAM })],
  customGroups: [TEAM],
  groupConfigs: [{ path: TEAM, username: "team" } as GroupConfig],
});
/** This device's copy of the team slice: the same content, other order / device fields / empty strings. */
const fix6SameCopy = () => vault({
  hosts: [{ ...fix6TeamHost, order: 7, lastConnectedAt: 99, password: "" }],
  identities: [identity("id1", { authMethod: "password", password: "team-pw", order: 3 })],
  keys: [key("k1", { passphrase: "", order: 1 })],
  proxyProfiles: [proxy("px1", { order: 2, config: { type: "socks5", host: "proxy.example", port: 1080, username: "team", password: "team-proxy-pw" } })],
  snippets: [snippet("s1", { order: 4 }), snippet("p1", { package: TEAM, order: 5 })],
  customGroups: [TEAM],
  groupConfigs: [{ path: TEAM, username: "team", order: 1000 } as GroupConfig],
});

test("fix6 R1 (V5-F2): one own-item rule for every collection: changed here = content differs from the team file and the base (order, device fields, empty strings ignored)", () => {
  assert.equal(hasTeamOwnItems(findTeamOwnItems(fix6SameCopy(), fix6TeamFile(), TEAM, null)), false, "same content: nothing own");
  const changed = {
    ...fix6SameCopy(),
    identities: [identity("id1", { authMethod: "password", password: "bob-personal-pw" })],
    keys: [key("k1", { privateKey: "BOB-PERSONAL-KEY" })],
    proxyProfiles: [proxy("px1", { config: { type: "socks5", host: "proxy.example", port: 1080, username: "bob", password: "bob-proxy-pw" } })],
    snippets: [snippet("s1", { command: "echo bob-secret-token" }), snippet("p1", { package: TEAM, command: "echo mine" })],
    groupConfigs: [{ path: TEAM, username: "bob" } as GroupConfig],
  };
  const own = findTeamOwnItems(changed, fix6TeamFile(), TEAM, null);
  assert.deepEqual(own.changed, {
    hosts: [], snippets: ["p1"], scripts: ["s1"], identities: ["id1"], keys: ["k1"], proxyProfiles: ["px1"], groupSettings: [TEAM],
  });
  assert.deepEqual([own.hosts, own.snippets, own.groupSettings], [[], [], []], "nothing new in the group");
  assert.equal(hasTeamOwnItems(own), true);
  // Equal to the base's version (the team changed it since): the team's.
  const base = remote({ identities: [identity("id1", { authMethod: "password", password: "bob-personal-pw" })] });
  assert.equal(findTeamOwnItems(changed, fix6TeamFile(), TEAM, base).changed.identities, undefined);
  // New here: in-group items are new (rename advice); a new key comes with the team host that now uses it.
  const added = {
    ...fix6SameCopy(),
    hosts: [{ ...fix6TeamHost, identityFileId: "k-bob" }, host("mine", TEAM)],
    keys: [key("k1"), key("k-bob")],
    groupConfigs: [{ path: TEAM, username: "team" } as GroupConfig, { path: `${TEAM}/Mine`, password: "own" } as GroupConfig],
  };
  const fresh = findTeamOwnItems(added, fix6TeamFile(), TEAM, null);
  assert.deepEqual(fresh.hosts, ["mine"]);
  assert.deepEqual(fresh.groupSettings, [`${TEAM}/Mine`]);
  assert.deepEqual(fresh.changed, { hosts: ["t1"], snippets: [] });
});

test("fix6 R1 (V5-F4): a group config that lost its settings here while the team file or the base has them is changed; a path-only config elsewhere is not own", () => {
  const team = remote({ groupConfigs: [{ path: `${TEAM}/Sub`, username: "subuser" } as GroupConfig] });
  const local = vault({
    customGroups: [TEAM, `${TEAM}/Sub`, `${TEAM}/Lab`],
    groupConfigs: [{ path: `${TEAM}/Sub`, order: 2000 } as GroupConfig, { path: `${TEAM}/Lab`, order: 3000 } as GroupConfig],
  });
  // fix7 (V6-L1, adapted: this asserted "changed" without any base): settings
  // only the team file has were added by the team; cleared here = the base has them.
  const own = findTeamOwnItems(local, team, TEAM, null);
  assert.equal(own.changed.groupSettings, undefined);
  assert.deepEqual(own.groupSettings, []);
  assert.deepEqual(findTeamOwnItems(local, team, TEAM, team).changed.groupSettings, [`${TEAM}/Sub`]);
  assert.deepEqual(findTeamOwnItems(local, remote({}), TEAM, team).changed.groupSettings, [`${TEAM}/Sub`], "the base has them");
  assert.equal(hasTeamOwnItems(findTeamOwnItems(local, remote({}), TEAM, null)), false, "path-only configs are no team data");
  assert.equal(teamGroupConfigHasSettings({ path: TEAM, order: 1, username: "" } as GroupConfig), false, "an empty string is no setting");
  // "Switch to group": only what the group held before the previous team group moved in is judged.
  const before = vault({ hosts: [host("p1", TEAM)], customGroups: [TEAM] });
  const after = vault({ hosts: [host("p1", TEAM), host("moved", TEAM, { port: 2222 })], customGroups: [TEAM] });
  const teamWithMoved = remote({ hosts: [host("moved", TEAM)] });
  assert.deepEqual(findTeamOwnItems(after, teamWithMoved, TEAM, null, { within: before }).changed.hosts, []);
  assert.deepEqual(findTeamOwnItems(after, teamWithMoved, TEAM, null, { within: before }).hosts, ["p1"]);
});

test("fix6 R2: \"Take the team version\" replaces the copies changed here with the team's (the base's when the file lacks it); order and device fields stay", () => {
  const changed = {
    ...fix6SameCopy(),
    hosts: [{ ...fix6TeamHost, order: 7, lastConnectedAt: 99, password: "set-while-not-sharing" }, host("mine", TEAM)],
    identities: [identity("id1", { authMethod: "password", password: "bob-personal-pw", order: 3 })],
    snippets: [snippet("s1", { command: "echo token", order: 4 }), snippet("p1", { package: TEAM, order: 5 })],
    // fix7 (V6-L1, adapted: a config without settings, no base): settings changed here.
    groupConfigs: [{ path: TEAM, username: "bob", order: 1000 } as GroupConfig],
  };
  const teamFile = fix6TeamFile();
  const own = findTeamOwnItems(changed, teamFile, TEAM, null);
  const taken = takeTeamVersions(changed, own, teamFile, null, TEAM);
  assert.equal(hasTeamOwnItems(findTeamOwnItems(taken, teamFile, TEAM, null)), true, "the new host stays (not a copy)");
  assert.deepEqual(findTeamOwnItems(taken, teamFile, TEAM, null).changed, { hosts: [], snippets: [] });
  const t1 = taken.hosts.find((item) => item.id === "t1");
  assert.equal(t1?.password, undefined);
  assert.equal(t1?.order, 7);
  assert.equal(t1?.lastConnectedAt, 99);
  assert.ok(taken.hosts.some((item) => item.id === "mine"));
  assert.equal(taken.identities?.[0].password, "team-pw");
  assert.equal(taken.identities?.[0].order, 3);
  assert.equal(taken.snippets.find((item) => item.id === "s1")?.command, "echo s1");
  assert.deepEqual(taken.groupConfigs, [{ path: TEAM, username: "team", order: 1000 }]);
  // Not in the team file any more: the base's version (the last team version seen here).
  const base = remote({ hosts: [host("gone", TEAM)] });
  const gone = vault({ hosts: [host("gone", TEAM, { port: 1 })] });
  const goneOwn = findTeamOwnItems(gone, remote({}), TEAM, base);
  assert.deepEqual(goneOwn.changed.hosts, ["gone"]);
  assert.equal(takeTeamVersions(gone, goneOwn, remote({}), base, TEAM).hosts[0].port, undefined);
  const same = fix6SameCopy();
  assert.equal(takeTeamVersions(same, findTeamOwnItems(same, teamFile, TEAM, null), teamFile, null, TEAM), same, "nothing to replace");
});

test("fix6 R5 (V5-F3): a switch fills a target group config that has no settings with the moved team settings, keeping its tree order", () => {
  const data = vault({
    hosts: [host("t1", TEAM)],
    customGroups: [TEAM, "VPN"],
    groupConfigs: [{ path: TEAM, username: "teamuser", order: 1000 } as GroupConfig, { path: "VPN", order: 3 } as GroupConfig],
  });
  const moved = moveTeamGroupItems(data, TEAM, "VPN");
  assert.deepEqual(moved.groupConfigs, [{ path: "VPN", username: "teamuser", order: 3 }]);
  assert.equal(findTeamItemsLeftInGroup(moved, TEAM, "VPN"), null, "nothing stays behind");
  // Both carry settings: the target's own stays (N5 asks about it), the moved one stays behind (G2).
  const both = moveTeamGroupItems({
    ...data,
    groupConfigs: [{ path: TEAM, username: "teamuser" } as GroupConfig, { path: "VPN", username: "mine" } as GroupConfig],
  }, TEAM, "VPN");
  assert.deepEqual(both.groupConfigs, [{ path: TEAM, username: "teamuser" }, { path: "VPN", username: "mine" }]);
});

test("fix6 R7: order is this device's own in every collection (stripped, never applied); a path-only group config stays local while its group exists", () => {
  const local = vault({
    hosts: [host("h1", TEAM, { order: 3000, identityId: "i1" }), host("h2", TEAM, { order: 1000 })],
    snippets: [snippet("s1", { package: TEAM, order: 5 })],
    keys: [key("k1", { order: 2 })],
    identities: [identity("i1", { order: 4, keyId: "k1" })],
    customGroups: [TEAM, `${TEAM}/Lab`, `${TEAM}/Old`],
    snippetPackages: [TEAM],
    groupConfigs: [
      { path: `${TEAM}/Lab`, order: 7000 } as GroupConfig,
      { path: `${TEAM}/Old`, order: 8000, username: "old" } as GroupConfig,
    ],
  });
  const payload = buildTeamPayload(local, TEAM);
  assert.equal(JSON.stringify(payload).includes('"order"'), false, "no order is uploaded");
  assert.deepEqual(payload.groupConfigs, [{ path: `${TEAM}/Old`, username: "old" }], "a path-only config is no team data");
  // A teammate's file (an older build still sends order): content arrives, the local order stays.
  const teamFile = remote({
    hosts: [host("h1", TEAM, { order: 1, port: 2222, identityId: "i1" }), host("h2", TEAM, { order: 2 }), host("h3", TEAM, { order: 3 })],
    snippets: [snippet("s1", { package: TEAM, order: 99, command: "new" })],
    keys: [key("k1", { order: 77, label: "renamed" })],
    identities: [identity("i1", { order: 66, keyId: "k1" })],
    customGroups: [TEAM, `${TEAM}/Lab`],
    snippetPackages: [TEAM],
    groupConfigs: [{ path: `${TEAM}/Lab`, order: 1 } as GroupConfig],
  });
  const applied = applyTeamPayload(local, teamFile, TEAM);
  assert.deepEqual(applied.hosts.map((item) => [item.id, item.order, item.port]), [["h1", 3000, 2222], ["h2", 1000, undefined], ["h3", undefined, undefined]]);
  assert.deepEqual(applied.snippets.map((item) => [item.id, item.order, item.command]), [["s1", 5, "new"]]);
  assert.deepEqual(applied.keys.map((item) => [item.id, item.order, item.label]), [["k1", 2, "renamed"]]);
  assert.deepEqual(applied.identities.map((item) => [item.id, item.order]), [["i1", 4]]);
  assert.deepEqual(applied.groupConfigs, [{ path: `${TEAM}/Lab`, order: 7000 }], "Lab keeps its order; Old (gone from the team) is dropped");
  // The team removed only the settings of Old (the subgroup stays): its tree order stays here.
  const settingsGone = applyTeamPayload(local, { ...teamFile, customGroups: [TEAM, `${TEAM}/Lab`, `${TEAM}/Old`] }, TEAM);
  assert.deepEqual(settingsGone.groupConfigs, [{ path: `${TEAM}/Lab`, order: 7000 }, { path: `${TEAM}/Old`, order: 8000 }]);
  assert.equal(getTeamPayloadHash(buildTeamPayload(applied, TEAM)), getTeamPayloadHash(projectTeamPayload(teamFile, TEAM)));
});

// ---------------------------------------------------------------------------
// fix7: settingless group configs (V6-L1), empty collections (R1-FP), the
// agreement record changed under a round (R4H), changed items the base
// never had (R5B)
// ---------------------------------------------------------------------------

test("fix7 V6-L1: a group config without settings is changed here only when the base (what this device last had) has settings at its path; settings only the team file has were added by the team", () => {
  const team = remote({ groupConfigs: [{ path: TEAM, username: "teamuser" } as GroupConfig] });
  // A fresh teammate's empty same-named group: the vault gives it a config with only its tree order.
  const empty = vault({ customGroups: [TEAM], groupConfigs: [{ path: TEAM, order: 1000 } as GroupConfig] });
  assert.equal(hasTeamOwnItems(findTeamOwnItems(empty, team, TEAM, null)), false, "no base: the team added the settings");
  assert.equal(hasTeamOwnItems(findTeamOwnItems(empty, team, TEAM, remote({}))), false, "the base had none there");
  assert.deepEqual(findTeamGroupSettingsUnknownToFile(empty, team, TEAM, null), []);
  // V5-A3: cleared here while the base has them: changed (asked), whatever the team file has now.
  const base = remote({ groupConfigs: [{ path: TEAM, username: "teamuser" } as GroupConfig] });
  assert.deepEqual(findTeamOwnItems(empty, team, TEAM, base).changed.groupSettings, [TEAM]);
  assert.deepEqual(findTeamOwnItems(empty, remote({}), TEAM, base).changed.groupSettings, [TEAM]);
});

test("fix7 R1-FP: empty arrays and empty objects count as absent in the own-item comparison, for every collection (as empty strings do)", () => {
  const team = fix6TeamFile();
  const saved = {
    ...fix6SameCopy(),
    hosts: [{ ...fix6TeamHost, environmentVariables: [], identityFilePaths: [], connectScriptIds: [] } as Host],
    identities: [{ ...identity("id1", { authMethod: "password", password: "team-pw" }), tags: [] } as Identity],
    keys: [{ ...key("k1"), tags: [], meta: {} } as SSHKey],
    proxyProfiles: [{ ...proxy("px1", { config: { type: "socks5", host: "proxy.example", port: 1080, username: "team", password: "team-proxy-pw" } }), tags: [] } as ProxyProfile],
    // The snippet editor saves an unchanged snippet with `tags: []` and `targets: []` (RUN6-FP).
    snippets: [{ ...snippet("s1"), tags: [], targets: [] } as Snippet, { ...snippet("p1", { package: TEAM }), tags: [], targets: [] } as Snippet],
    groupConfigs: [{ path: TEAM, username: "team", environmentVariables: [], algorithms: {} } as GroupConfig],
  };
  assert.equal(hasTeamOwnItems(findTeamOwnItems(saved, team, TEAM, null)), false);
  // An object whose fields are all empty is empty too; a real value still counts.
  assert.equal(teamGroupConfigHasSettings({ path: TEAM, order: 1, environmentVariables: [], algorithms: {} } as GroupConfig), false);
  assert.equal(teamGroupConfigHasSettings({ path: TEAM, environmentVariables: [{ name: "A", value: "1" }] } as GroupConfig), true);
  const edited = { ...saved, snippets: [saved.snippets[0], { ...saved.snippets[1], tags: ["mine"] } as Snippet] };
  assert.deepEqual(findTeamOwnItems(edited, team, TEAM, null).changed.snippets, ["p1"]);
});

test("fix7 R4H: a record that changed under the round (a restore voided it, the group was renamed) only gains the round's private ids, never agreed", () => {
  const voided: TeamSyncAgreement = { groupPath: TEAM, agreed: false, privateIds: { hosts: ["p0"], snippets: [] }, renamedFrom: null };
  const write = {
    configGroupPath: TEAM, roundGroupPath: TEAM, agreed: true, privateIds: { hosts: ["p1"], snippets: [] }, renamedFrom: null, recordChanged: true,
  };
  assert.deepEqual(planTeamAgreementWrite({ ...write, current: voided }), { ...voided, privateIds: { hosts: ["p0", "p1"], snippets: [] } });
  assert.equal(planTeamAgreementWrite({ ...write, current: voided, privateIds: { hosts: ["p0"], snippets: [] } }), null, "nothing to add: no write");
  assert.equal(planTeamAgreementWrite({ ...write, current: VOID_TEAM_SYNC_AGREEMENT }), null, "\"Not selected\" or another group: no write");
  assert.equal(planTeamAgreementWrite({ ...write, current: VOID_TEAM_SYNC_AGREEMENT, configGroupPath: "Other" }), null);
  const moved: TeamSyncAgreement = { groupPath: "VPN", agreed: false, privateIds: { hosts: [], snippets: [] }, renamedFrom: TEAM, mergeConfirmed: true };
  assert.deepEqual(planTeamAgreementWrite({ ...write, current: moved, configGroupPath: "VPN" }), { ...moved, privateIds: { hosts: ["p1"], snippets: [] } }, "a followed rename keeps its record");
  // The whole record is compared (private ids as sets).
  const record = normalizeTeamSyncAgreement({ groupPath: TEAM, agreed: true, privateIds: { hosts: ["a", "b"] } });
  assert.equal(sameTeamSyncAgreement(record, normalizeTeamSyncAgreement({ groupPath: TEAM, agreed: true, privateIds: { hosts: ["b", "a"] } })), true);
  assert.equal(sameTeamSyncAgreement(record, { ...record, agreed: false }), false);
  assert.equal(sameTeamSyncAgreement(record, { ...record, mergeConfirmed: true }), false);
  assert.equal(sameTeamSyncAgreement(record, { ...record, renamedFrom: "Old" }), false);
  assert.equal(sameTeamSyncAgreement(record, { ...record, privateIds: { hosts: ["a"], snippets: [] } }), false);
  assert.equal(sameTeamSyncAgreement(VOID_TEAM_SYNC_AGREEMENT, normalizeTeamSyncAgreement(null)), true);
});

test("fix7 R5B: changed items the base never had (only the team file has them) are counted apart, so the rename hint stays for them", () => {
  const team = remote({ hosts: [host("t1", TEAM)], groupConfigs: [{ path: TEAM, username: "teamuser" } as GroupConfig] });
  const local = vault({ hosts: [host("t1", TEAM, { port: 2222 })], customGroups: [TEAM], groupConfigs: [{ path: TEAM, username: "mine" } as GroupConfig] });
  const own = findTeamOwnItems(local, team, TEAM, null);
  assert.deepEqual(own.changed, { hosts: ["t1"], snippets: [], groupSettings: [TEAM] });
  assert.equal(own.changedNotInBase, 2);
  const based = findTeamOwnItems(local, team, TEAM, remote({ hosts: [host("t1", TEAM, { port: 2001 })] }));
  assert.equal(based.changedNotInBase, 1, "the host was in the base (changed here); the settings never were");
  assert.equal(findTeamOwnItems(local, local, TEAM, null).changedNotInBase, 0);
});

test("collectTeamScope retains identities referenced only via host or groupConfig rdpConfig.identityId / vncConfig.identityId", () => {
  const data = vault({
    hosts: [
      host("h-team", TEAM, {
        rdpConfig: { enabled: true, port: 3389, identityId: "id-host-rdp" },
        vncConfig: { enabled: true, port: 5900, identityId: "id-host-vnc" },
      }),
      host("h-personal", "Personal", {
        rdpConfig: { enabled: true, port: 3389, identityId: "id-personal-rdp" },
        vncConfig: { enabled: true, port: 5900, identityId: "id-personal-vnc" },
      }),
    ],
    groupConfigs: [
      {
        path: `${TEAM}/Windows`,
        rdpConfig: { enabled: true, port: 3389, identityId: "id-group-rdp" },
        vncConfig: { enabled: true, port: 5901, identityId: "id-group-vnc" },
      } as GroupConfig,
      {
        path: "Personal/Windows",
        rdpConfig: { enabled: true, port: 3389, identityId: "id-personal-group-rdp" },
      } as GroupConfig,
    ],
    identities: [
      identity("id-host-rdp", { keyId: "k-rdp" }),
      identity("id-host-vnc"),
      identity("id-group-rdp"),
      identity("id-group-vnc"),
      identity("id-personal-rdp"),
      identity("id-personal-vnc"),
      identity("id-personal-group-rdp"),
      identity("id-unused"),
    ],
    keys: [key("k-rdp"), key("k-unused")],
  });

  const scope = collectTeamScope(data, TEAM);
  assert.deepEqual(ids(scope.identities), [
    "id-host-rdp",
    "id-host-vnc",
    "id-group-rdp",
    "id-group-vnc",
  ]);
  assert.deepEqual(ids(scope.keys), ["k-rdp"]);

  const payload = buildTeamPayload(data, TEAM);
  assert.deepEqual(ids(payload.identities), [
    "id-host-rdp",
    "id-host-vnc",
    "id-group-rdp",
    "id-group-vnc",
  ]);
});
