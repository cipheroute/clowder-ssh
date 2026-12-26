import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  PROJECT_ITEM_KINDS,
  PROJECT_REFERENCE_FIELDS,
  ProjectForeignItemError,
  carryProjectFileCredentials,
  nextProjectSpaceMembers,
  projectOutgoingPayload,
  resolveProjectPullCredentials,
  upsertProjectCredentials,
  checkProjectFileGroup,
  checkProjectGroupMove,
  checkProjectGroups,
  classifyFileCredentials,
  copyId,
  effectiveMembers,
  findCrossSpaceReferences,
  groupMoveCrossesSpace,
  isAllowedLegacyScript,
  mergeProjectDeviceFields,
  minusCredentialIds,
  normalizeSpaceMembers,
  planAddToProject,
  projectCopyId,
  projectFileView,
  projectGroupScope,
  projectItemHash,
  selectProjectSlice,
  spaceOfPath,
  splitPersonalUses,
  stripProjectDeviceFields,
  withFileSnippetTargets,
  type CredentialIdLists,
  type ProjectItemHashScope,
  type ProjectItemKind,
  type ProjectItemKinds,
  type ProjectSpace,
} from "./projectSpaces.ts";
import { collectTeamScope, type TeamSyncLocalData } from "./teamSync.ts";
import { makeEncryptedCredentialPlaceholder } from "./credentialsTestFixtures.ts";
import type { SyncPayload } from "./sync.ts";
import type {
  GroupConfig,
  Host,
  Identity,
  ProxyProfile,
  Snippet,
  SSHKey,
} from "./models.ts";

const SCOPE: ProjectItemHashScope = {
  groupPath: "Freedom",
  hostIds: ["h-freedom", "h-freedom-db"],
};

function host(id: string, extra: Partial<Host> = {}): Host {
  return {
    id,
    label: id,
    hostname: `${id}.example`,
    username: "root",
    tags: [],
    os: "linux",
    group: "Freedom",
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
  return { id, label: id, command: `echo ${id}`, package: "Freedom", ...extra };
}

function groupConfig(path: string, extra: Partial<GroupConfig> = {}): GroupConfig {
  return { path, username: "admin", port: 2222, ...extra };
}

const hashOf = <K extends ProjectItemKind>(kind: K, item: ProjectItemKinds[K]): string =>
  projectItemHash(kind, item, SCOPE);

const SAMPLES: { [K in ProjectItemKind]: ProjectItemKinds[K] } = {
  keys: key("k1"),
  identities: identity("i1", { keyId: "k1" }),
  proxyProfiles: proxy("p1"),
  hosts: host("h-freedom"),
  snippets: snippet("s1"),
  groupConfigs: groupConfig("Freedom/db"),
};

test("projectItemHash ignores order and device host fields", () => {
  // `order` is this device's own for every kind.
  for (const kind of PROJECT_ITEM_KINDS) {
    const item = SAMPLES[kind];
    const plain = hashOf(kind, item);
    assert.match(plain, /^[0-9a-f]{64}$/, kind);
    assert.equal(hashOf(kind, { ...item, order: 7 }), plain, `${kind}: order`);
  }

  const shared = host("h-freedom", {
    serialConfig: { path: "", baudRate: 115200 },
  });
  const onThisDevice = host("h-freedom", {
    order: 3,
    lastConnectedAt: 1_700_000_000_000,
    managedSourceId: "managed-1",
    localShell: "/bin/zsh",
    localShellArgs: ["-l"],
    localShellName: "zsh",
    localShellIcon: "zsh",
    localStartDir: "/home/owner",
    serialConfig: { path: "/dev/ttyUSB0", baudRate: 115200 },
  });
  assert.equal(projectItemHash("hosts", onThisDevice), projectItemHash("hosts", shared));
  // A field the project shares does change the hash.
  assert.notEqual(projectItemHash("hosts", { ...shared, hostname: "other.example" }), projectItemHash("hosts", shared));
  assert.notEqual(projectItemHash("hosts", { ...shared, notes: "rack 4" }), projectItemHash("hosts", shared));
  assert.notEqual(projectItemHash("hosts", { ...shared, group: "Freedom/db" }), projectItemHash("hosts", shared));
  assert.notEqual(
    projectItemHash("hosts", { ...shared, serialConfig: { path: "", baudRate: 9600 } }),
    projectItemHash("hosts", shared),
  );

  // Property order and empty fields (`''`, `[]`, `{}`, undefined) are not content (R1-FP).
  const reordered = Object.fromEntries(Object.entries(shared).reverse()) as unknown as Host;
  assert.equal(projectItemHash("hosts", reordered), projectItemHash("hosts", shared));
  assert.equal(
    projectItemHash("hosts", { ...shared, tags: [], password: "", environmentVariables: [], notes: undefined }),
    projectItemHash("hosts", { ...shared, tags: undefined }),
  );
  assert.equal(projectItemHash("snippets", snippet("s1", { tags: [] }), SCOPE), projectItemHash("snippets", snippet("s1"), SCOPE));

  // The id is not content (a copy hashes like its source, 3.5); the kind is.
  assert.equal(projectItemHash("keys", key("k1")), projectItemHash("keys", { ...key("k1"), id: "copy-of-k1" }));
  assert.notEqual(projectItemHash("keys", key("k1")), projectItemHash("keys", key("k1", { created: 2 })));
  const sameFields = { id: "x", label: "x", created: 1 } as unknown;
  assert.notEqual(
    projectItemHash("keys", sameFields as SSHKey),
    projectItemHash("identities", sameFields as Identity),
  );
  // A group config hashes its settings, not its path.
  assert.equal(
    projectItemHash("groupConfigs", groupConfig("Freedom/db")),
    projectItemHash("groupConfigs", groupConfig("Freedom/web")),
  );
  assert.notEqual(
    projectItemHash("groupConfigs", groupConfig("Freedom/db", { port: 22 })),
    projectItemHash("groupConfigs", groupConfig("Freedom/db")),
  );

  // Pure: the inputs are not modified.
  const before = JSON.stringify(onThisDevice);
  projectItemHash("hosts", onThisDevice);
  assert.equal(JSON.stringify(onThisDevice), before);
});

test("projectItemHash ignores passphrase of reference keys and snippet targets outside the project", () => {
  // A key by path: every member has their own file at that path, so its
  // passphrase is a device field (3.8).
  const byPath = key("k-ref", { source: "reference", privateKey: "", filePath: "~/.ssh/id_ed25519" });
  const byPathHere = { ...byPath, passphrase: "owner-secret", savePassphrase: true };
  assert.equal(projectItemHash("keys", byPathHere), projectItemHash("keys", byPath));
  assert.equal(
    projectItemHash("keys", byPathHere),
    projectItemHash("keys", { ...byPath, passphrase: "ivan-secret", savePassphrase: false }),
  );
  // The path itself is shared.
  assert.notEqual(projectItemHash("keys", { ...byPath, filePath: "~/.ssh/other" }), projectItemHash("keys", byPath));
  // An imported key carries its private key: there the passphrase is part of the shared key.
  const imported = key("k-imp");
  assert.notEqual(projectItemHash("keys", { ...imported, passphrase: "secret" }), projectItemHash("keys", imported));
  assert.notEqual(
    projectItemHash("keys", { ...imported, passphrase: "secret", savePassphrase: true }),
    projectItemHash("keys", { ...imported, passphrase: "secret" }),
  );

  // Snippet targets: host ids and group paths outside the project are device fields (3.12).
  const scope: ProjectItemHashScope = {
    groupPath: "Freedom",
    hostIds: new Set(["h-freedom", "h-freedom-db"]),
    otherGroupPaths: ["Freedom/p2", "Infra"],
  };
  const asSent = snippet("s1", { targets: ["h-freedom"], targetGroups: ["Freedom/db"] });
  const here = snippet("s1", {
    targets: ["h-personal", "h-freedom", "h-other-project"],
    targetGroups: ["Personal", "Freedom/db", "Freedom/p2", "Freedom/p2/web", "Infra", "Free"],
  });
  assert.equal(projectItemHash("snippets", here, scope), projectItemHash("snippets", asSent, scope));
  // Only outside targets: the same as no targets.
  assert.equal(
    projectItemHash("snippets", snippet("s1", { targets: ["h-personal"], targetGroups: ["Personal"] }), scope),
    projectItemHash("snippets", snippet("s1"), scope),
  );
  // A target inside the project is content.
  assert.notEqual(
    projectItemHash("snippets", { ...here, targets: [...(here.targets ?? []), "h-freedom-db"] }, scope),
    projectItemHash("snippets", here, scope),
  );
  assert.notEqual(
    projectItemHash("snippets", { ...here, targetGroups: [...(here.targetGroups ?? []), "Freedom"] }, scope),
    projectItemHash("snippets", here, scope),
  );
  // Only another project's group nested under this one is cut out: an
  // enclosing (or, by mistake, equal) group never takes the project's own subtree.
  const nestedFreedom: ProjectItemHashScope = { groupPath: "Ops/Freedom", hostIds: [], otherGroupPaths: ["Ops", "Ops/Freedom"] };
  assert.notEqual(
    projectItemHash("snippets", snippet("s1", { targetGroups: ["Ops/Freedom/db"] }), nestedFreedom),
    projectItemHash("snippets", snippet("s1"), nestedFreedom),
  );
  assert.equal(
    projectItemHash("snippets", snippet("s1", { targetGroups: ["Ops/Freedom/db", "Ops/web"] }), nestedFreedom),
    projectItemHash("snippets", snippet("s1", { targetGroups: ["Ops/Freedom/db"] }), nestedFreedom),
  );
  // Without the project scope a snippet hash would differ per device: refused.
  assert.throws(
    () => (projectItemHash as (kind: ProjectItemKind, item: unknown) => string)("snippets", asSent),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// A2a: the pure functions of the spaces (projects-design.md 10.2)
// ---------------------------------------------------------------------------

const P2 = "pabcdefghijklmno";
const P3 = "pqrstuvwxyz23456";

function vault(extra: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData {
  return {
    hosts: [],
    keys: [],
    identities: [],
    proxyProfiles: [],
    snippets: [],
    customGroups: [],
    snippetPackages: [],
    groupConfigs: [],
    ...extra,
  };
}

function space(
  id: ProjectSpace["id"],
  groupPath: string,
  members: Partial<CredentialIdLists> = {},
  uid: ProjectSpace["uid"] = id,
): ProjectSpace {
  return { id, uid, groupPath, members };
}

const ids = (items: ReadonlyArray<{ id: string }> | undefined): string[] => (items ?? []).map((item) => item.id);

/** uuid8 of SHA-256(text), computed with node:crypto (an independent implementation). */
function expectedUuid8(text: string): string {
  const bytes = Buffer.from(createHash("sha256").update(text, "utf8").digest().subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID8_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const UNREADABLE = makeEncryptedCredentialPlaceholder("other-device");

test("PS-SLICE-1 a listed key without a host is in the slice; an unlisted key a project host uses is not", () => {
  const data = vault({
    hosts: [
      host("h-freedom", { identityFileId: "k-personal", identityId: "i-personal", proxyProfileId: "p-personal" }),
      host("h-home", { group: "Home", identityFileId: "k-member" }),
    ],
    keys: [key("k-member"), key("k-personal"), key("k-other")],
    identities: [identity("i-member", { keyId: "k-personal" }), identity("i-personal")],
    proxyProfiles: [proxy("p-member"), proxy("p-personal")],
    groupConfigs: [groupConfig("Freedom/db", { identityFileId: "k-other" }), groupConfig("Home")],
    customGroups: ["Freedom/empty", "Home/empty"],
    snippetPackages: ["Freedom", "Home"],
    snippets: [snippet("s-freedom"), snippet("s-home", { package: "Home" })],
  });
  const members = { keys: ["k-member"], identities: ["i-member"], proxyProfiles: ["p-member"] };
  const slice = selectProjectSlice(data, { groupPath: "Freedom" }, members);

  // A listed key no host uses is in the slice; nothing is pulled in by reference.
  assert.deepEqual(ids(slice.keys), ["k-member"]);
  assert.deepEqual(ids(slice.identities), ["i-member"]);
  assert.deepEqual(ids(slice.proxyProfiles), ["p-member"]);
  assert.deepEqual(ids(slice.hosts), ["h-freedom"]);
  assert.deepEqual(slice.groupConfigs.map((config) => config.path), ["Freedom/db"]);
  assert.deepEqual(slice.customGroups, ["Freedom/empty"]);
  assert.deepEqual(slice.snippetPackages, ["Freedom"]);
  assert.deepEqual(ids(slice.snippets), ["s-freedom"]);
  assert.equal(slice.teamGroupPath, "Freedom");
  // The vault's own objects, nothing stripped.
  assert.equal(slice.keys[0], data.keys[0]);
  assert.equal(slice.hosts[0], data.hosts[0]);

  // 1.0.0 selects by references and would send the personal ones (what P5-K replaces).
  const byReferences = collectTeamScope(data, "Freedom");
  assert.ok(ids(byReferences.keys).includes("k-personal"));
  assert.ok(!ids(byReferences.keys).includes("k-member"));

  // No list: no credentials. A listed id that is not here is simply not in the slice.
  assert.deepEqual(selectProjectSlice(data, { groupPath: "Freedom" }, null).keys, []);
  assert.deepEqual(selectProjectSlice(data, { groupPath: "Freedom" }, { keys: ["k-gone"] }).keys, []);
  // No group: refused, never an empty slice that would empty the file.
  assert.throws(() => selectProjectSlice(data, { groupPath: "" }, members), TypeError);
  assert.throws(() => projectFileView({ hosts: [] }, { groupPath: " / " }), TypeError);
});

test("effectiveMembers: the list ∪ the file; the stored base only when there is no file", () => {
  const file: Partial<SyncPayload> = { keys: [key("k-file"), key("k-both")], identities: [identity("i-file")], proxyProfiles: [] };
  const base: Partial<SyncPayload> = { keys: [key("k-base")], proxyProfiles: [proxy("p-base")] };
  const list = { keys: ["k-both", "k-list"], proxyProfiles: ["p-list"] };
  assert.deepEqual(effectiveMembers(list, file, base), {
    v: 1, keys: ["k-both", "k-list", "k-file"], identities: ["i-file"], proxyProfiles: ["p-list"],
  });
  // No file (gone, or another group's): the base fills in.
  assert.deepEqual(effectiveMembers(list, null, base), {
    v: 1, keys: ["k-both", "k-list", "k-base"], identities: [], proxyProfiles: ["p-list", "p-base"],
  });
  // A lost list is no dead end: the file restores it.
  assert.deepEqual(effectiveMembers(null, file).keys, ["k-file", "k-both"]);
  assert.deepEqual(effectiveMembers(undefined, undefined, undefined), { v: 1, keys: [], identities: [], proxyProfiles: [] });

  // The stored form (4.2): readable, deduplicated; unreadable values are not guessed at.
  assert.deepEqual(normalizeSpaceMembers({ v: 1, keys: ["a", "a", "", 3], identities: ["i"] }), {
    v: 1, keys: ["a"], identities: ["i"], proxyProfiles: [],
  });
  assert.equal(normalizeSpaceMembers({ v: 2, keys: [] }), null);
  assert.equal(normalizeSpaceMembers({ v: 1, keys: "a" }), null);
  assert.equal(normalizeSpaceMembers(null), null);
});

test("PS-SLICE-2 hosts under another project's group are never in the slice, even when the groups nest by mistake", () => {
  const data = vault({
    hosts: [
      host("h-ops", { group: "Ops" }),
      host("h-ops-web", { group: "Ops/web" }),
      host("h-p2", { group: "Ops/p2" }),
      host("h-p2-web", { group: "Ops/p2/web" }),
      host("h-p2x", { group: "Ops/p2x" }),
    ],
    groupConfigs: [groupConfig("Ops/web"), groupConfig("Ops/p2"), groupConfig("Ops/p2/web")],
    customGroups: ["Ops/empty", "Ops/p2/empty"],
    snippetPackages: ["Ops", "Ops/p2"],
    snippets: [snippet("s-ops", { package: "Ops" }), snippet("s-p2", { package: "Ops/p2/tools" })],
  });
  const projects = [space("team", "Ops"), space(P2, "Ops/p2")];
  const freedom = selectProjectSlice(data, projectGroupScope(projects[0], projects), {});
  assert.deepEqual(ids(freedom.hosts), ["h-ops", "h-ops-web", "h-p2x"]);
  assert.deepEqual(freedom.groupConfigs.map((config) => config.path), ["Ops/web"]);
  assert.deepEqual(freedom.customGroups, ["Ops/empty"]);
  assert.deepEqual(freedom.snippetPackages, ["Ops"]);
  assert.deepEqual(ids(freedom.snippets), ["s-ops"]);

  const p2 = selectProjectSlice(data, projectGroupScope(projects[1], projects), {});
  assert.deepEqual(ids(p2.hosts), ["h-p2", "h-p2-web"]);
  assert.deepEqual(p2.groupConfigs.map((config) => config.path), ["Ops/p2", "Ops/p2/web"]);
  assert.deepEqual(p2.customGroups, ["Ops/p2/empty"]);
  assert.deepEqual(ids(p2.snippets), ["s-p2"]);

  // The file view cuts the same subtree; a path belongs to the deepest project.
  const view = projectFileView({ ...data, syncedAt: 1 } as SyncPayload, projectGroupScope(projects[0], projects));
  assert.deepEqual(ids(view.hosts), ["h-ops", "h-ops-web", "h-p2x"]);
  assert.equal(spaceOfPath("Ops/p2/web", projects), P2);
  assert.equal(spaceOfPath("Ops/p2x", projects), "team");
  assert.equal(spaceOfPath("Opsx", projects), "personal");
  assert.equal(spaceOfPath(undefined, projects), "personal");
});

test("3.15 / P4a groupMoveCrossesSpace: a project's group, or a group that holds it, stays in its space (the project follows); other groups cross by their paths", () => {
  const freedom = [space("team", "Freedom")];
  // The project's group renamed or put under a personal group: the project follows (P4a).
  assert.equal(groupMoveCrossesSpace("Freedom", "Freedom2", freedom), false);
  assert.equal(groupMoveCrossesSpace("Freedom", "Private/Freedom", freedom), false);
  // A group that holds the project's group, renamed or moved.
  const nested = [space("team", "Infra/Freedom")];
  assert.equal(groupMoveCrossesSpace("Infra", "Infra2", nested), false);
  assert.equal(groupMoveCrossesSpace("Infra", "Private/Infra", nested), false);
  // ... but into another project's group it crosses (the window of 3.15).
  assert.equal(groupMoveCrossesSpace("Infra", "P2/Infra", [...nested, space(P2, "P2")]), true);
  // Groups inside the project and personal groups: by their paths.
  assert.equal(groupMoveCrossesSpace("Freedom/a", "Freedom/b", freedom), false);
  assert.equal(groupMoveCrossesSpace("Freedom/a", "Private/a", freedom), true);
  assert.equal(groupMoveCrossesSpace("Lab", "Freedom/Lab", freedom), true);
  assert.equal(groupMoveCrossesSpace("Lab", "Private/Lab", freedom), false);
  assert.equal(groupMoveCrossesSpace("Lab", "Lab2", freedom), false);
  // A rename onto the path of a project whose group is not here: the group becomes the project's.
  assert.equal(groupMoveCrossesSpace("Lab", "Freedom", freedom), true);
  assert.equal(groupMoveCrossesSpace("Freedom", "Freedom", freedom), false);
  assert.equal(groupMoveCrossesSpace("Freedom", "Freedom2", [space("team", "")]), false);
});

test("PS-SLICE-3 a script by reference is allowed only by 3.12", () => {
  const projects = [space("team", "Freedom"), space(P2, "Infra")];
  const scope = projectGroupScope(projects[0], projects);
  const data = vault({
    hosts: [host("h1", {
      loginScriptId: "s-file",
      connectScriptIds: ["s-base", "s-none"],
      outputTriggers: [{ id: "t1", pattern: "x", scriptId: "s-p2" }],
    })],
    groupConfigs: [groupConfig("Freedom", { loginScriptId: "s-moved" })],
    snippets: [
      snippet("s-file", { package: "Mine" }),
      snippet("s-base", { package: undefined }),
      snippet("s-none", { package: "Mine" }),
      snippet("s-p2", { package: "Infra/tools" }),
      snippet("s-moved", { package: "Mine" }),
      snippet("s-unref", { package: "Mine" }),
      snippet("s-pkg", { package: "Freedom" }),
    ],
  });
  const file: Partial<SyncPayload> = {
    snippets: [
      snippet("s-file", { package: "Mine" }),
      // It was a script in the file; here it lies in the package of "Infra" now (3.12, edge 59).
      snippet("s-p2", { package: "Mine" }),
      // In the file it is a Freedom package snippet; this device moved it out of the packages.
      snippet("s-moved", { package: "Freedom" }),
      snippet("s-unref", { package: "Mine" }),
    ],
  };
  const base: Partial<SyncPayload> = { snippets: [snippet("s-base", { package: undefined })] };

  const slice = selectProjectSlice(data, scope, {}, { file, base });
  assert.deepEqual(ids(slice.snippets), ["s-file", "s-base", "s-pkg"]);
  // Without the file and the base no script by reference is allowed (the agreed state is not needed).
  assert.deepEqual(ids(selectProjectSlice(data, scope, {}).snippets), ["s-pkg"]);
  assert.deepEqual(ids(selectProjectSlice(data, scope, {}, { base }).snippets), ["s-base", "s-pkg"]);

  const allowed = (id: string) =>
    isAllowedLegacyScript(data.snippets.find((item) => item.id === id) as Snippet, scope, { file, base });
  assert.equal(allowed("s-file"), true);
  assert.equal(allowed("s-base"), true);
  assert.equal(allowed("s-none"), false);
  assert.equal(allowed("s-p2"), false);
  assert.equal(allowed("s-moved"), false);
  // Allowed as a script, but no project host runs it: not in the slice.
  assert.equal(allowed("s-unref"), true);
  // A package snippet of the project is not a script by reference.
  assert.equal(allowed("s-pkg"), false);
  assert.equal(isAllowedLegacyScript(snippet("s-file", { package: "Mine" }), { groupPath: "" }, { file }), false);
});

test("PS-FILE-1 projectFileView keeps every key, identity and proxy of the file and drops hosts outside the group, order and device fields", () => {
  const payload = {
    hosts: [
      host("h-in", {
        order: 4,
        lastConnectedAt: 99,
        localShell: "/bin/zsh",
        serialConfig: { path: "/dev/ttyUSB0", baudRate: 9600 },
        notes: "rack 4",
        loginScriptId: "s-script",
      }),
      host("h-home", { group: "Home" }),
      host("h-p2", { group: "Freedom/p2" }),
    ],
    keys: [
      key("k-ref", { source: "reference", privateKey: "", filePath: "~/.ssh/id", passphrase: "mine", savePassphrase: true, order: 1 }),
      key("k-imp", { passphrase: "shared", order: 2 }),
      key("k-unused"),
    ],
    identities: [identity("i1", { order: 3 })],
    proxyProfiles: [proxy("p1", { order: 5, updatedAt: 7 })],
    snippets: [
      snippet("s-pkg", { order: 2, targets: ["h-in", "h-home"], targetGroups: ["Freedom/db", "Home"] }),
      snippet("s-script", { package: "Mine" }),
      snippet("s-home", { package: "Home" }),
      snippet("s-p2", { package: "Freedom/p2" }),
    ],
    customGroups: ["Freedom/empty", "Home/empty"],
    snippetPackages: ["Freedom", "Home"],
    groupConfigs: [
      groupConfig("Freedom/db", { order: 6 }),
      { path: "Freedom/bare", order: 2 },
      groupConfig("Home"),
    ],
    notes: [{ id: "n1", title: "t", content: "c", createdAt: 1, updatedAt: 1 }],
    knownHosts: [],
    portForwardingRules: [],
    settings: { theme: "dark" },
    syncedAt: 123,
    syncMeta: { schemaVersion: 1, generatedAt: 1, localChanged: false, deletions: [] },
    clowderMeta: { format: 2, projectId: "team" },
  } as unknown as SyncPayload;
  const before = JSON.stringify(payload);
  const scope = { groupPath: "Freedom", otherGroupPaths: ["Freedom/p2"] };
  const view = projectFileView(payload, scope);

  assert.deepEqual(ids(view.hosts), ["h-in"]);
  const shared = view.hosts[0];
  for (const field of ["order", "lastConnectedAt", "localShell"]) assert.ok(!(field in shared), field);
  assert.equal(shared.serialConfig?.path, "");
  assert.equal(shared.notes, "rack 4");
  // Every credential of the file, referenced or not, without order.
  assert.deepEqual(ids(view.keys), ["k-ref", "k-imp", "k-unused"]);
  assert.deepEqual(ids(view.identities), ["i1"]);
  assert.deepEqual(ids(view.proxyProfiles), ["p1"]);
  for (const item of [...view.keys, ...(view.identities ?? []), ...(view.proxyProfiles ?? []), ...view.snippets]) {
    assert.ok(!("order" in item), item.id);
  }
  // The passphrase of a key by path is a device field; an imported key's is shared (3.8).
  assert.ok(!("passphrase" in view.keys[0]) && !("savePassphrase" in view.keys[0]));
  assert.equal(view.keys[0].filePath, "~/.ssh/id");
  assert.equal(view.keys[1].passphrase, "shared");
  assert.equal(view.proxyProfiles?.[0].updatedAt, 7);
  // Package snippets and the scripts the hosts run; snippet targets outside the project dropped.
  assert.deepEqual(ids(view.snippets), ["s-pkg", "s-script"]);
  assert.deepEqual(view.snippets[0].targets, ["h-in"]);
  assert.deepEqual(view.snippets[0].targetGroups, ["Freedom/db"]);
  assert.deepEqual(view.customGroups, ["Freedom/empty"]);
  assert.deepEqual(view.snippetPackages, ["Freedom"]);
  // Group settings only (a path and an order are no project data).
  assert.deepEqual(view.groupConfigs?.map((config) => config.path), ["Freedom/db"]);
  assert.ok(!("order" in (view.groupConfigs?.[0] ?? {})));
  // Nothing else of the payload.
  assert.deepEqual(Object.keys(view).sort(), [
    "customGroups", "groupConfigs", "hosts", "identities", "keys", "proxyProfiles", "snippetPackages",
    "snippets", "syncMeta", "syncedAt", "teamGroupPath",
  ]);
  assert.equal(view.syncedAt, 123);
  assert.equal(view.teamGroupPath, "Freedom");
  assert.deepEqual(view.syncMeta, payload.syncMeta);
  // The view hashes like the payload's items (device fields never were content).
  const hashScope = { ...scope, hostIds: ["h-in"] };
  assert.equal(projectItemHash("hosts", view.hosts[0]), projectItemHash("hosts", payload.hosts[0]));
  assert.equal(projectItemHash("keys", view.keys[0]), projectItemHash("keys", payload.keys[0]));
  assert.equal(projectItemHash("snippets", view.snippets[0], hashScope), projectItemHash("snippets", payload.snippets[0], hashScope));
  // Pure.
  assert.equal(JSON.stringify(payload), before);

  // Cloud ciphertext: healed from the local copy as the team round does, else dropped;
  // without `heal` it stays, so the round's unreadable check still sees it.
  const poisoned = {
    hosts: [],
    keys: [key("k-heal", { privateKey: UNREADABLE }), key("k-lost", { privateKey: UNREADABLE })],
    snippets: [],
    customGroups: [],
    syncedAt: 1,
  } as SyncPayload;
  const local = { hosts: [], keys: [key("k-heal", { privateKey: "PLAIN" })], snippets: [], customGroups: [], syncedAt: 1 } as SyncPayload;
  const healed = projectFileView(poisoned, scope, { heal: { preferred: local, fallback: null } });
  assert.equal(healed.keys.find((item) => item.id === "k-heal")?.privateKey, "PLAIN");
  assert.equal(healed.keys.find((item) => item.id === "k-lost")?.privateKey, "");
  assert.equal(projectFileView(poisoned, scope).keys[0].privateKey, UNREADABLE);
});

test("PS-COPY-1 copyId('personal', x) is stable, a version 8 UUID of 36 characters", () => {
  const id = copyId("personal", "k1");
  assert.equal(id, copyId("personal", "k1"));
  assert.equal(id, expectedUuid8("clowder-space-copy:v1:personal:k1"));
  assert.equal(id.length, 36);
  assert.match(id, UUID8_PATTERN);
  assert.notEqual(copyId("personal", "k2"), id);
  // Long enough for pluginConnection.credentialId (16 characters at least, 4.4).
  assert.ok(id.length >= 16);
  // Only personal copies have this id; an empty source is refused.
  assert.throws(() => (copyId as (space: string, id: string) => string)("team", "k1"), TypeError);
  assert.throws(() => copyId("personal", ""), TypeError);
});

test("PS-COPY-2 projectCopyId differs for other content, matches for the same content, differs for another uid", () => {
  const source = key("deploy");
  const hash = projectItemHash("keys", source);
  const id = projectCopyId("team", "deploy", hash);
  assert.equal(id, expectedUuid8(`clowder-space-copy:v2:team:deploy:${hash}`));
  assert.match(id, UUID8_PATTERN);
  // The same content on another device (other order, another passphrase of a key by path): the same id.
  assert.equal(projectCopyId("team", "deploy", projectItemHash("keys", { ...source, order: 9 })), id);
  // Owner and Ivan, two different personal keys behind one personal-copy id: two ids (3.5, edge 70).
  assert.notEqual(projectCopyId("team", "deploy", projectItemHash("keys", { ...source, privateKey: "IVAN" })), id);
  assert.notEqual(projectCopyId(P2, "deploy", hash), id);
  assert.notEqual(projectCopyId("team", "other", hash), id);
  // Never the personal copy id.
  assert.notEqual(id, copyId("personal", "deploy"));
  assert.throws(() => projectCopyId("Team", "deploy", hash), TypeError);
  assert.throws(() => projectCopyId("personal", "deploy", hash), TypeError);
  assert.throws(() => projectCopyId("team", "deploy", "not-a-hash"), TypeError);
  assert.throws(() => projectCopyId("team", "", hash), TypeError);
});

test("PS-COPY-3 a copy keeps label and times without order; identity → key and proxy → identity go to the same space", () => {
  const data = vault({
    keys: [key("k", { label: "deploy", created: 11, order: 1, publicKey: "ssh-ed25519 AAA" })],
    identities: [identity("i", { label: "ops", keyId: "k", created: 22, order: 2 })],
    proxyProfiles: [proxy("p", {
      label: "office",
      createdAt: 33,
      updatedAt: 44,
      order: 3,
      config: { type: "socks5", host: "10.0.0.1", port: 1080, identityId: "i", username: "u" },
    })],
  });
  const freedom = space("team", "Freedom");
  const plan = planAddToProject(data, freedom, { kind: "proxyProfiles", id: "p" }, { projects: [freedom] });
  assert.equal(plan.status, "ok");
  if (plan.status !== "ok") return;

  const keyCopyId = projectCopyId("team", "k", projectItemHash("keys", data.keys[0]));
  const identityCopyId = projectCopyId("team", "i", projectItemHash("identities", data.identities?.[0] as Identity));
  const proxyCopyId = projectCopyId("team", "p", projectItemHash("proxyProfiles", data.proxyProfiles?.[0] as ProxyProfile));
  assert.equal(plan.id, proxyCopyId);
  assert.deepEqual(plan.created.keys, [{ ...withoutOrderOf(data.keys[0]), id: keyCopyId }]);
  assert.deepEqual(plan.created.identities, [{ ...withoutOrderOf(data.identities?.[0] as Identity), id: identityCopyId, keyId: keyCopyId }]);
  assert.deepEqual(plan.created.proxyProfiles, [{
    ...withoutOrderOf(data.proxyProfiles?.[0] as ProxyProfile),
    id: proxyCopyId,
    config: { type: "socks5", host: "10.0.0.1", port: 1080, identityId: identityCopyId, username: "u" },
  }]);
  assert.equal(plan.created.keys[0].label, "deploy");
  assert.equal(plan.created.keys[0].created, 11);
  assert.equal(plan.created.identities[0].created, 22);
  assert.equal(plan.created.proxyProfiles[0].createdAt, 33);
  assert.equal(plan.created.proxyProfiles[0].updatedAt, 44);
  assert.deepEqual(plan.addMembers, { keys: [keyCopyId], identities: [identityCopyId], proxyProfiles: [proxyCopyId] });
  assert.deepEqual(plan.idMap, { keys: { k: keyCopyId }, identities: { i: identityCopyId }, proxyProfiles: { p: proxyCopyId }, snippets: {} });
  assert.deepEqual(plan.steps.map((step) => `${step.kind}:${step.action}`), ["keys:newCopy", "identities:newCopy", "proxyProfiles:newCopy"]);
  assert.deepEqual(plan.copiesAdded, { k: [keyCopyId], i: [identityCopyId], p: [proxyCopyId] });
  assert.deepEqual(plan.fromOtherProjects, []);
  // The same plan on another device with the same items: the same copies (no clock, no randomness).
  assert.deepEqual(planAddToProject(structuredClone(data), freedom, { kind: "proxyProfiles", id: "p" }, { projects: [freedom] }), plan);

  // The automatic personal copies chain the same way (3.7).
  const listed = space("team", "Freedom", { keys: ["k"], identities: ["i"], proxyProfiles: ["p"] });
  const split = splitPersonalUses(vault({ ...data, hosts: [host("h-home", { group: "Home", proxyProfileId: "p" })] }), [listed]);
  const personalProxy = split.data.proxyProfiles?.find((item) => item.id === copyId("personal", "p"));
  const personalIdentity = split.data.identities?.find((item) => item.id === copyId("personal", "i"));
  const personalKey = split.data.keys.find((item) => item.id === copyId("personal", "k"));
  assert.equal(personalProxy?.config.identityId, copyId("personal", "i"));
  assert.equal(personalIdentity?.keyId, copyId("personal", "k"));
  assert.equal(personalKey?.created, 11);
  assert.equal(personalProxy?.updatedAt, 44);
  assert.ok(!("order" in (personalProxy ?? {})) && !("order" in (personalKey ?? {})));
});

function withoutOrderOf<T extends { order?: number }>(item: T): Omit<T, "order"> {
  const { order: _order, ...rest } = item;
  return rest;
}

test("PS-COPY-4 planAddToProject: a listed source → nothing; copyId('personal', Y) with Y listed → Y; the computed copy is here → it", () => {
  const source = key("k-personal", { label: "deploy" });
  const existingCopyId = projectCopyId("team", "k-personal", projectItemHash("keys", source));
  const data = vault({
    keys: [
      key("k-listed"),
      key("Y"),
      key(copyId("personal", "Y"), { label: "Y copy" }),
      source,
      key(existingCopyId, { label: "deploy" }),
      key("k-other", { label: "other" }),
      key("k-old", { label: "other (old copy)" }),
      key("k-p2", { label: "p2 key" }),
      key("k-bad", { privateKey: UNREADABLE }),
    ],
    identities: [identity("i-personal", { keyId: "k-listed" })],
  });
  const freedom = space("team", "Freedom", { keys: ["k-listed", "Y", "k-old"] });
  const p2 = space(P2, "Infra", { keys: ["k-p2"] });
  const projects = [freedom, p2];
  const plan = (id: string, extra: Partial<Parameters<typeof planAddToProject>[3]> = {}, kind: "keys" | "identities" = "keys") =>
    planAddToProject(data, freedom, { kind, id }, { projects, ...extra });

  // Listed: nothing to copy.
  const listed = plan("k-listed");
  assert.ok(listed.status === "ok");
  if (listed.status === "ok") {
    assert.equal(listed.id, "k-listed");
    assert.deepEqual(listed.steps, [{ kind: "keys", sourceId: "k-listed", id: "k-listed", action: "inProject" }]);
    assert.deepEqual(listed.created.keys, []);
    assert.deepEqual(listed.addMembers.keys, []);
  }
  // A personal copy of a listed Y: Y itself (a host taken out and back makes no duplicate).
  const original = plan(copyId("personal", "Y"));
  assert.ok(original.status === "ok" && original.id === "Y" && original.steps[0].action === "original");
  // The computed copy is here (made on your other device): used and listed, no new copy.
  const existing = plan("k-personal");
  assert.ok(existing.status === "ok");
  if (existing.status === "ok") {
    assert.equal(existing.id, existingCopyId);
    assert.deepEqual(existing.steps, [{ kind: "keys", sourceId: "k-personal", id: existingCopyId, action: "existingCopy", adopt: true }]);
    assert.deepEqual(existing.created.keys, []);
    assert.deepEqual(existing.addMembers.keys, [existingCopyId]);
  }
  // An identity whose key is listed: only the identity is copied, it keeps the key.
  const identityPlan = plan("i-personal", {}, "identities");
  assert.ok(identityPlan.status === "ok" && identityPlan.created.identities[0].keyId === "k-listed");

  // An older copy in the project (copies_v1): the question, then the answer.
  const copies = { "k-other": ["k-old"] };
  const asked = plan("k-other", { copies });
  assert.equal(asked.status, "olderCopy");
  if (asked.status === "olderCopy") assert.deepEqual(asked.copies, [{ id: "k-old", label: "other (old copy)" }]);
  const used = plan("k-other", { copies, olderCopy: "use" });
  assert.ok(used.status === "ok" && used.id === "k-old" && used.steps[0].action === "olderCopy");
  const fresh = plan("k-other", { copies, olderCopy: "new" });
  assert.ok(fresh.status === "ok" && fresh.steps[0].action === "newCopy" && fresh.created.keys.length === 1);
  // A copies_v1 entry that is no longer here or no longer listed does not ask.
  assert.equal(plan("k-other", { copies: { "k-other": ["gone", "k-p2"] } }).status, "ok");

  // A key of another project: the second confirmation first (3.5, No. 53).
  const fromP2 = plan("k-p2");
  assert.deepEqual(fromP2, { status: "confirmOtherProjects", projects: [P2] });
  const confirmed = plan("k-p2", { confirmOtherProjects: true });
  assert.ok(confirmed.status === "ok" && confirmed.fromOtherProjects[0] === P2);
  if (confirmed.status === "ok") assert.equal(confirmed.steps[0].action === "newCopy" && confirmed.steps[0].sourceSpace, P2);
  // A secret this device cannot read: no copy.
  assert.deepEqual(plan("k-bad"), { status: "unreadableSecret", kind: "keys", id: "k-bad", label: "k-bad" });
  assert.deepEqual(plan("k-none"), { status: "notFound", kind: "keys", id: "k-none" });

  // An identity copy made with its key on another device: both are listed, no new copy.
  const personalKey = key("k-mine");
  const personalIdentity = identity("i-mine", { keyId: "k-mine" });
  const keyCopy = { ...personalKey, id: projectCopyId("team", "k-mine", projectItemHash("keys", personalKey)) };
  const identityCopy = {
    ...personalIdentity,
    id: projectCopyId("team", "i-mine", projectItemHash("identities", personalIdentity)),
    keyId: keyCopy.id,
  };
  const pair = planAddToProject(
    vault({ keys: [personalKey, keyCopy], identities: [personalIdentity, identityCopy] }),
    freedom, { kind: "identities", id: "i-mine" }, { projects },
  );
  assert.ok(pair.status === "ok");
  if (pair.status === "ok") {
    assert.equal(pair.id, identityCopy.id);
    assert.deepEqual(pair.addMembers, { keys: [keyCopy.id], identities: [identityCopy.id], proxyProfiles: [] });
    assert.deepEqual(pair.created, { keys: [], identities: [], proxyProfiles: [], snippets: [] });
  }

  // «Скопировать скрипт в проект» (3.12): the copy lands in the package of the project group.
  const script = snippet("s-personal", { package: "Mine", targets: ["h1"] });
  const scriptPlan = planAddToProject(
    vault({ hosts: [host("h1")], snippets: [script, snippet("s-pkg")] }), freedom, { kind: "snippets", id: "s-personal" }, { projects },
  );
  assert.ok(scriptPlan.status === "ok");
  if (scriptPlan.status === "ok") {
    const copy = scriptPlan.created.snippets[0];
    assert.equal(copy.package, "Freedom");
    assert.equal(copy.id, projectCopyId("team", "s-personal", projectItemHash("snippets", script, { groupPath: "Freedom", otherGroupPaths: ["Infra"], hostIds: ["h1"] })));
    assert.deepEqual(scriptPlan.addMembers, { keys: [], identities: [], proxyProfiles: [] });
  }
  const packaged = planAddToProject(vault({ snippets: [snippet("s-pkg")] }), freedom, { kind: "snippets", id: "s-pkg" }, { projects });
  assert.ok(packaged.status === "ok" && packaged.steps[0].action === "inProject");
});

test("PS-COPY-5 a copy of a key by path into a project has no passphrase and no savePassphrase", () => {
  const byPath = key("k-ref", { source: "reference", privateKey: "", filePath: "~/.ssh/id_ed25519", passphrase: "owner", savePassphrase: true });
  const imported = key("k-imp", { passphrase: "shared", savePassphrase: true });
  const freedom = space("team", "Freedom");
  const data = vault({ keys: [byPath, imported] });
  const plan = planAddToProject(data, freedom, { kind: "keys", id: "k-ref" }, { projects: [freedom] });
  assert.ok(plan.status === "ok");
  if (plan.status !== "ok") return;
  const copy = plan.created.keys[0];
  assert.ok(!("passphrase" in copy) && !("savePassphrase" in copy));
  assert.equal(copy.filePath, "~/.ssh/id_ed25519");
  assert.equal(copy.source, "reference");
  // An unreadable passphrase of a key by path does not stop the copy: it is not copied.
  const unreadablePassphrase = planAddToProject(
    vault({ keys: [{ ...byPath, passphrase: UNREADABLE }] }), freedom, { kind: "keys", id: "k-ref" }, { projects: [freedom] },
  );
  assert.equal(unreadablePassphrase.status, "ok");
  // An imported key carries its private key: its passphrase is part of the shared key.
  const importedPlan = planAddToProject(data, freedom, { kind: "keys", id: "k-imp" }, { projects: [freedom] });
  assert.ok(importedPlan.status === "ok" && importedPlan.created.keys[0].passphrase === "shared");
  // A personal copy stays here: it keeps the passphrase.
  const split = splitPersonalUses(
    vault({ keys: [byPath], hosts: [host("h-home", { group: "Home", identityFileId: "k-ref" })] }),
    [space("team", "Freedom", { keys: ["k-ref"] })],
  );
  const personal = split.data.keys.find((item) => item.id === copyId("personal", "k-ref"));
  assert.equal(personal?.passphrase, "owner");
  assert.equal(personal?.savePassphrase, true);
});

function splitFixture(): { data: TeamSyncLocalData; projects: ProjectSpace[] } {
  const data = vault({
    hosts: [
      host("h-freedom", { identityFileId: "K", identityId: "I", proxyProfileId: "P" }),
      host("h-home", {
        group: "Home",
        identityFileId: "K",
        identityId: "I",
        telnetIdentityId: "I",
        proxyProfileId: "P",
        proxyConfig: { type: "http", host: "proxy", port: 3128, identityId: "I" },
      }),
      host("h-plugin", {
        group: undefined,
        protocol: "plugin:x",
        pluginConnection: { providerId: "x.provider", configuration: null, credentialId: "K" },
      }),
      host("h-own", { group: "Home", identityFileId: "k-own" }),
    ],
    keys: [key("K", { label: "deploy" }), key("k-own")],
    identities: [identity("I", { keyId: "K" }), identity("i-own", { keyId: "K" })],
    proxyProfiles: [proxy("P", { config: { type: "socks5", host: "p", port: 1, identityId: "I" } }), proxy("p-own", {
      config: { type: "socks5", host: "p", port: 1, identityId: "I" },
    })],
    groupConfigs: [groupConfig("Home", { identityId: "I" }), groupConfig("Freedom/db", { identityFileId: "K" })],
  });
  return { data, projects: [space("team", "Freedom", { keys: ["K"], identities: ["I"], proxyProfiles: ["P"] })] };
}

test("PS-SPLIT-1 personal references to a project key move to copyId('personal'); project references stay", () => {
  const { data, projects } = splitFixture();
  const before = JSON.stringify(data);
  const result = splitPersonalUses(data, projects);
  const K = copyId("personal", "K");
  const I = copyId("personal", "I");
  const P = copyId("personal", "P");
  assert.equal(result.changed, true);
  assert.deepEqual(result.created, [
    { kind: "keys", id: K, sourceId: "K" },
    { kind: "identities", id: I, sourceId: "I" },
    { kind: "proxyProfiles", id: P, sourceId: "P" },
  ]);
  const byId = <T extends { id: string }>(items: T[] | undefined, id: string) => (items ?? []).find((item) => item.id === id) as T;
  const home = byId(result.data.hosts, "h-home");
  assert.equal(home.identityFileId, K);
  assert.equal(home.identityId, I);
  assert.equal(home.telnetIdentityId, I);
  assert.equal(home.proxyProfileId, P);
  assert.equal(home.proxyConfig?.identityId, I);
  assert.equal(byId(result.data.hosts, "h-plugin").pluginConnection?.credentialId, K);
  assert.equal((result.data.groupConfigs ?? []).find((config) => config.path === "Home")?.identityId, I);
  assert.equal(byId(result.data.identities, "i-own").keyId, K);
  assert.equal(byId(result.data.proxyProfiles, "p-own").config.identityId, I);
  // The copies point at each other, not at the project items.
  assert.equal(byId(result.data.identities, I).keyId, K);
  assert.equal(byId(result.data.proxyProfiles, P).config.identityId, I);
  assert.equal(result.switched, 9);
  // Project items and their references are untouched (the same objects).
  assert.equal(byId(result.data.hosts, "h-freedom"), data.hosts[0]);
  assert.equal(byId(result.data.hosts, "h-own"), data.hosts[3]);
  assert.equal(byId(result.data.keys, "K"), data.keys[0]);
  assert.equal(byId(result.data.identities, "I"), data.identities?.[0]);
  assert.equal(byId(result.data.proxyProfiles, "P"), data.proxyProfiles?.[0]);
  assert.equal((result.data.groupConfigs ?? []).find((config) => config.path === "Freedom/db"), data.groupConfigs?.[1]);
  // Copies are appended; nothing else is added or lost.
  assert.deepEqual(ids(result.data.keys), ["K", "k-own", K]);
  assert.deepEqual(ids(result.data.identities), ["I", "i-own", I]);
  assert.deepEqual(ids(result.data.proxyProfiles), ["P", "p-own", P]);
  assert.deepEqual(result.warnings, []);
  assert.equal(JSON.stringify(data), before);
});

test("PS-SPLIT-2 a second run changes nothing and returns the same object", () => {
  const { data, projects } = splitFixture();
  const first = splitPersonalUses(data, projects);
  const second = splitPersonalUses(first.data, projects);
  assert.equal(second.data, first.data);
  assert.equal(second.changed, false);
  assert.deepEqual(second.created, []);
  assert.equal(second.switched, 0);
  // Nothing personal uses a project item: the input itself.
  const clean = vault({ hosts: [host("h-home", { group: "Home", identityFileId: "k-own" })], keys: [key("k-own")] });
  assert.equal(splitPersonalUses(clean, projects).data, clean);
  // A project whose list is not in force (empty): its hosts are not personal, nothing is split.
  const unlisted = splitPersonalUses(data, [space("team", "Freedom")]);
  assert.equal(unlisted.data, data);
});

test("PS-SPLIT-3 dangling personal references are repaired both ways", () => {
  const projects = [space("team", "Freedom", { keys: ["K", "K-gone"] })];
  // A personal host on a missing copyId('personal', K) while the listed K is here: the copy is made again.
  const missingCopy = vault({
    keys: [key("K", { label: "deploy" })],
    hosts: [host("h-home", { group: "Home", identityFileId: copyId("personal", "K") })],
  });
  const repaired = splitPersonalUses(missingCopy, projects);
  assert.equal(repaired.changed, true);
  assert.deepEqual(repaired.created, [{ kind: "keys", id: copyId("personal", "K"), sourceId: "K" }]);
  assert.equal(repaired.data.hosts[0], missingCopy.hosts[0]);
  assert.equal(repaired.data.keys[1].label, "deploy");
  // A personal host on a missing project key while its personal copy is here: switched to the copy.
  const missingKey = vault({
    keys: [key(copyId("personal", "K-gone"))],
    hosts: [host("h-home", { group: "Home", identityFileId: "K-gone" })],
  });
  const switched = splitPersonalUses(missingKey, projects);
  assert.equal(switched.data.hosts[0].identityFileId, copyId("personal", "K-gone"));
  assert.equal(switched.switched, 1);
  assert.deepEqual(switched.created, []);
  // Dangling with nothing to repair it with: left as it is.
  const nothing = vault({ hosts: [host("h-home", { group: "Home", identityFileId: "K-gone" })] });
  assert.equal(splitPersonalUses(nothing, projects).data, nothing);
});

test("PS-SPLIT-4 an unreadable secret: no copy, a warning, everything else goes on", () => {
  const data = vault({
    keys: [key("K-bad", { label: "old", privateKey: UNREADABLE }), key("K-ok")],
    identities: [identity("I", { keyId: "K-bad" })],
    hosts: [
      host("h1", { group: "Home", identityFileId: "K-bad" }),
      host("h2", { group: "Home", identityFileId: "K-bad", identityId: "I" }),
      host("h3", { group: "Home", identityFileId: "K-ok" }),
    ],
  });
  const projects = [space("team", "Freedom", { keys: ["K-bad", "K-ok"], identities: ["I"] })];
  const result = splitPersonalUses(data, projects);
  assert.deepEqual(result.created, [{ kind: "keys", id: copyId("personal", "K-ok"), sourceId: "K-ok" }]);
  assert.equal(result.data.hosts[0], data.hosts[0]);
  assert.equal(result.data.hosts[1], data.hosts[1]);
  assert.equal(result.data.hosts[2].identityFileId, copyId("personal", "K-ok"));
  assert.ok(!result.data.keys.some((item) => item.id === copyId("personal", "K-bad")));
  assert.ok(!(result.data.identities ?? []).some((item) => item.id === copyId("personal", "I")));
  assert.deepEqual(result.warnings, [
    {
      kind: "keys", id: "K-bad", label: "old", reason: "unreadableSecret",
      unreadable: { kind: "keys", id: "K-bad" }, personalHosts: 2, personalUses: 2,
    },
    {
      kind: "identities", id: "I", label: "I", reason: "dependencyUnreadable",
      unreadable: { kind: "keys", id: "K-bad" }, personalHosts: 1, personalUses: 1,
    },
  ]);
  // Still the warning on a second run, and the same object.
  const again = splitPersonalUses(result.data, projects);
  assert.equal(again.data, result.data);
  assert.equal(again.warnings.length, 2);
});

test("PS-SPLIT-5 two devices with the same input get the same output", () => {
  const { data, projects } = splitFixture();
  const owner = splitPersonalUses(structuredClone(data), structuredClone(projects));
  const laptop = splitPersonalUses(structuredClone(data), structuredClone(projects));
  assert.deepEqual(owner, laptop);
  assert.deepEqual(JSON.parse(JSON.stringify(owner.data)), JSON.parse(JSON.stringify(laptop.data)));
});

function referenceFixture() {
  const data = vault({
    hosts: [host("h1", {
      identityFileId: "K",
      identityId: "I-gone",
      proxyProfileId: "P-gone",
      telnetIdentityId: "i-personal",
      loginScriptId: "s-personal",
    })],
    keys: [key("K"), key("k-p2"), key("k-personal", { label: "deploy" })],
    identities: [identity("I", { keyId: "k-p2" }), identity("i-personal", { label: "mine" })],
    snippets: [snippet("s-personal", { package: "Mine" })],
  });
  const freedom = space("team", "Freedom", { keys: ["K"], identities: ["I", "I-gone"] });
  const p2 = space(P2, "Infra", { keys: ["k-p2"] });
  return { data, freedom, p2, projects: [freedom, p2] };
}

const refKey = (ref: { sourceKind: string; field: string; targetId: string }) => `${ref.sourceKind}.${ref.field}->${ref.targetId}`;

test("PS-REF-1 references split into in the slice, dangling and foreign", () => {
  const { data, freedom, projects } = referenceFixture();
  const outgoing = selectProjectSlice(data, projectGroupScope(freedom, projects), freedom.members);
  const refs = findCrossSpaceReferences(outgoing, data, freedom, { projects });
  assert.deepEqual(refs.inSlice.map(refKey), ["hosts.identityFileId->K"]);
  assert.deepEqual(refs.dangling.map((ref) => [refKey(ref), ref.listed]), [
    ["hosts.identityId->I-gone", true],
    ["hosts.proxyProfileId->P-gone", false],
  ]);
  assert.deepEqual(refs.foreign.map((ref) => [refKey(ref), ref.targetSpace, ref.actions]), [
    ["hosts.telnetIdentityId->i-personal", "personal", ["addToProject", "unlink"]],
    ["hosts.loginScriptId->s-personal", "personal", ["copyScriptToProject", "unlink"]],
    ["identities.keyId->k-p2", P2, ["addToProject", "unlink"]],
  ]);
  assert.equal(refs.foreign[0].targetLabel, "mine");
  assert.equal(refs.foreign[0].sourceLabel, "h1");
  assert.deepEqual(refs.recognizedCopies, []);
  // An allowed inherited script is in the slice, not foreign.
  const file = { snippets: [snippet("s-personal", { package: "Mine" })] };
  const withScript = selectProjectSlice(data, projectGroupScope(freedom, projects), freedom.members, { file });
  assert.ok(findCrossSpaceReferences(withScript, data, freedom, { projects }).inSlice.some((ref) => ref.targetId === "s-personal"));
});

test("PS-REF-2 an id with an active removal record offers only «Снять ссылку»", () => {
  const { data, freedom, projects } = referenceFixture();
  const outgoing = selectProjectSlice(data, projectGroupScope(freedom, projects), freedom.members);
  const removed = findCrossSpaceReferences(outgoing, data, freedom, { projects, removedIds: { identities: ["i-personal"] } });
  const ref = removed.foreign.find((entry) => entry.targetId === "i-personal");
  assert.equal(ref?.removed, true);
  assert.deepEqual(ref?.actions, ["unlink"]);
  // Others keep both actions.
  assert.deepEqual(removed.foreign.find((entry) => entry.targetId === "k-p2")?.actions, ["addToProject", "unlink"]);
  // A removed id that is also a recognized copy is still only «Снять ссылку»: it is never shared again.
  const personal = key("k-mine");
  const copy = { ...personal, id: projectCopyId("team", "k-mine", projectItemHash("keys", personal)) };
  const recognizedData = vault({ hosts: [host("h1", { identityFileId: copy.id })], keys: [personal, copy] });
  const slice = selectProjectSlice(recognizedData, { groupPath: "Freedom" }, {});
  const both = findCrossSpaceReferences(slice, recognizedData, space("team", "Freedom"), { removedIds: { keys: [copy.id] } });
  assert.deepEqual(both.recognizedCopies, []);
  assert.deepEqual(both.foreign.map((entry) => entry.actions), [["unlink"]]);
});

test("PS-REF-3 F == projectCopyId(P, X, hash X) for your own X is a recognized copy", () => {
  const personal = key("k-mine", { label: "deploy" });
  const copy = { ...personal, id: projectCopyId("team", "k-mine", projectItemHash("keys", personal)) };
  const otherUidCopy = { ...personal, id: projectCopyId(P2, "k-mine", projectItemHash("keys", personal)) };
  const data = vault({
    hosts: [host("h1", { identityFileId: copy.id }), host("h2", { identityFileId: otherUidCopy.id })],
    keys: [personal, copy, otherUidCopy],
  });
  const freedom = space("team", "Freedom");
  const refs = findCrossSpaceReferences(selectProjectSlice(data, { groupPath: "Freedom" }, {}), data, freedom, { projects: [freedom] });
  assert.deepEqual(refs.recognizedCopies.map((ref) => [ref.targetId, ref.copyOf, ref.verdict]), [[copy.id, "k-mine", "recognizedCopy"]]);
  // A copy made for another project is foreign here.
  assert.deepEqual(refs.foreign.map((ref) => ref.targetId), [otherUidCopy.id]);
  // A copy another project lists is never adopted (one id, one space, 3.4).
  const listedInP2 = findCrossSpaceReferences(
    selectProjectSlice(data, { groupPath: "Freedom" }, {}), data, freedom,
    { projects: [freedom, space(P2, "Infra", { keys: [copy.id] })] },
  );
  assert.deepEqual(listedInP2.recognizedCopies, []);
  assert.equal(listedInP2.foreign.find((ref) => ref.targetId === copy.id)?.targetSpace, P2);
  // Once listed it is simply in the slice.
  const listed = space("team", "Freedom", { keys: [copy.id] });
  const after = findCrossSpaceReferences(selectProjectSlice(data, { groupPath: "Freedom" }, listed.members), data, listed);
  assert.deepEqual(after.inSlice.map((ref) => ref.targetId), [copy.id]);
});

test("PS-REF-4 every reference field of 3.6 is covered", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(PROJECT_REFERENCE_FIELDS).map(([kind, fields]) => [kind, fields.map((entry) => entry.field)])),
    {
      hosts: [
        "identityId", "identityFileId", "telnetIdentityId", "rdpConfig.identityId", "vncConfig.identityId",
        "proxyProfileId", "proxyConfig.identityId",
        "pluginConnection.credentialId", "loginScriptId", "connectScriptIds", "outputTriggers.scriptId",
      ],
      groupConfigs: [
        "identityId", "identityFileId", "telnetIdentityId", "rdpConfig.identityId", "vncConfig.identityId",
        "proxyProfileId", "proxyConfig.identityId", "loginScriptId",
      ],
      identities: ["keyId"],
      proxyProfiles: ["config.identityId"],
    },
  );
  const data = vault({
    hosts: [
      host("h-all", {
        identityId: "i-a",
        identityFileId: "k-a",
        telnetIdentityId: "i-b",
        rdpConfig: { enabled: true, identityId: "i-rdp" },
        vncConfig: { enabled: true, identityId: "i-vnc" },
        proxyProfileId: "p-a",
        proxyConfig: { type: "socks5", host: "x", port: 1, identityId: "i-c" },
        pluginConnection: { providerId: "x.p", configuration: null, credentialId: "i-d" },
        loginScriptId: "s-a",
        connectScriptIds: ["s-b", "s-c"],
        outputTriggers: [{ id: "t", pattern: "x", scriptId: "s-d" }],
      }),
      host("h-plugin-key", { pluginConnection: { providerId: "x.p", configuration: null, credentialId: "k-b" } }),
    ],
    groupConfigs: [groupConfig("Freedom/db", {
      identityId: "i-a",
      identityFileId: "k-a",
      telnetIdentityId: "i-b",
      rdpConfig: { enabled: true, identityId: "i-rdp" },
      vncConfig: { enabled: true, identityId: "i-vnc" },
      proxyProfileId: "p-a",
      proxyConfig: { type: "http", host: "x", port: 1, identityId: "i-c" },
      loginScriptId: "s-a",
    })],
    identities: [
      identity("i-in", { keyId: "k-a" }),
      identity("i-a"),
      identity("i-b"),
      identity("i-rdp"),
      identity("i-vnc"),
      identity("i-c"),
      identity("i-d"),
    ],
    proxyProfiles: [proxy("p-in", { config: { type: "socks5", host: "x", port: 1, identityId: "i-a" } }), proxy("p-a")],
    keys: [key("k-a"), key("k-b")],
    snippets: ["s-a", "s-b", "s-c", "s-d"].map((id) => snippet(id, { package: "Mine" })),
  });
  const freedom = space("team", "Freedom", { identities: ["i-in"], proxyProfiles: ["p-in"] });
  const refs = findCrossSpaceReferences(selectProjectSlice(data, { groupPath: "Freedom" }, freedom.members), data, freedom);
  assert.deepEqual(refs.foreign.map((ref) => `${refKey(ref)}:${ref.targetKind}`), [
    "hosts.identityId->i-a:identities",
    "hosts.identityFileId->k-a:keys",
    "hosts.telnetIdentityId->i-b:identities",
    "hosts.rdpConfig.identityId->i-rdp:identities",
    "hosts.vncConfig.identityId->i-vnc:identities",
    "hosts.proxyProfileId->p-a:proxyProfiles",
    "hosts.proxyConfig.identityId->i-c:identities",
    "hosts.pluginConnection.credentialId->i-d:identities",
    "hosts.loginScriptId->s-a:snippets",
    "hosts.connectScriptIds->s-b:snippets",
    "hosts.connectScriptIds->s-c:snippets",
    "hosts.outputTriggers.scriptId->s-d:snippets",
    "hosts.pluginConnection.credentialId->k-b:keys",
    "groupConfigs.identityId->i-a:identities",
    "groupConfigs.identityFileId->k-a:keys",
    "groupConfigs.telnetIdentityId->i-b:identities",
    "groupConfigs.rdpConfig.identityId->i-rdp:identities",
    "groupConfigs.vncConfig.identityId->i-vnc:identities",
    "groupConfigs.proxyProfileId->p-a:proxyProfiles",
    "groupConfigs.proxyConfig.identityId->i-c:identities",
    "groupConfigs.loginScriptId->s-a:snippets",
    "identities.keyId->k-a:keys",
    "proxyProfiles.config.identityId->i-a:identities",
  ]);
  assert.equal(refs.foreign.find((ref) => ref.sourceKind === "groupConfigs")?.sourceId, "Freedom/db");
  // A plugin credential found nowhere is dangling, listed when either list has it.
  const lost = vault({ hosts: [host("h", { pluginConnection: { providerId: "x.p", configuration: null, credentialId: "c-gone" } })] });
  const dangling = findCrossSpaceReferences(
    selectProjectSlice(lost, { groupPath: "Freedom" }, {}), lost, space("team", "Freedom", { keys: ["c-gone"] }),
  ).dangling;
  assert.deepEqual(dangling.map((ref) => [ref.targetKind, ref.listed]), [["credential", true]]);
});

function collisionFixture() {
  const shared = key("k-same", { label: "deploy", created: 5 });
  const data = vault({
    keys: [
      { ...shared, order: 3 },
      key("k-diff", { privateKey: "MINE" }),
      key("k-p2"),
      key("k-listed"),
    ],
    identities: [identity("i-same")],
  });
  const file: Partial<SyncPayload> = {
    keys: [key("k-new"), shared, key("k-diff", { privateKey: "THEIRS" }), key("k-listed")],
    identities: [identity("i-same"), identity("i-new")],
    proxyProfiles: [proxy("p-new")],
  };
  const freedom = space("team", "Freedom", { keys: ["k-listed"] });
  const p2 = space(P2, "Infra", { keys: ["k-p2"] });
  return { data, file, freedom, p2 };
}

test("PS-COLL-1 an id from the file that you do not have → a new member", () => {
  const { data, file, freedom } = collisionFixture();
  const result = classifyFileCredentials({ ...file, keys: [key("k-new"), key("k-listed")] }, data, freedom, [freedom]);
  assert.deepEqual(result.newMembers, { keys: ["k-new"], identities: ["i-new"], proxyProfiles: ["p-new"] });
  assert.deepEqual(result.listed.keys, ["k-listed"]);
  assert.equal(result.skip, null);
});

test("PS-COLL-2 a personal item with the same hash → listed", () => {
  const { data, file, freedom } = collisionFixture();
  const result = classifyFileCredentials({ ...file, keys: [file.keys?.[1] as SSHKey] }, data, freedom, [freedom]);
  // The same content (this device's order is no content): adopted, nothing skipped.
  assert.deepEqual(result.adopted, { keys: ["k-same"], identities: ["i-same"], proxyProfiles: [] });
  assert.deepEqual(result.collisions, []);
  assert.equal(result.skip, null);
});

test("PS-COLL-3 a personal item with another hash → idCollision", () => {
  const { data, file, freedom } = collisionFixture();
  const result = classifyFileCredentials({ keys: file.keys }, data, freedom, [freedom]);
  assert.deepEqual(result.collisions, [{ kind: "keys", id: "k-diff", label: "k-diff" }]);
  assert.equal(result.skip, "idCollision");
  // The other ids are still classified.
  assert.deepEqual(result.adopted.keys, ["k-same"]);
  assert.deepEqual(result.newMembers.keys, ["k-new"]);
});

test("PS-COLL-4 an id listed in another project → idInOtherProject", () => {
  const { data, file, freedom, p2 } = collisionFixture();
  const result = classifyFileCredentials({ keys: [...(file.keys ?? []), key("k-p2")] }, data, freedom, [freedom, p2]);
  assert.deepEqual(result.inOtherProject, [{ kind: "keys", id: "k-p2", label: "k-p2", projectId: P2 }]);
  // idInOtherProject wins over idCollision.
  assert.equal(result.skip, "idInOtherProject");
  // Listed in another project even when it is not here: still another project's.
  const notHere = classifyFileCredentials({ keys: [key("k-p2-gone")] }, vault(), freedom, [freedom, space(P2, "Infra", { keys: ["k-p2-gone"] })]);
  assert.equal(notHere.skip, "idInOtherProject");
});

test("PS-GROUP-1 the same, nested or enclosing group conflicts; neighbours «Infra» and «Infra2» do not", () => {
  const projects = [space("team", "Freedom"), space(P2, "Infra"), space(P3, "Ops/Team")];
  const check = (path: string, options: Parameters<typeof checkProjectGroups>[2] = {}) =>
    checkProjectGroups(path, projects, { projectId: "pnewnewnewnewnew", ...options });
  assert.deepEqual(check("Freedom"), { ok: false, reason: "sameGroup", groupPath: "Freedom", otherProjectId: "team", otherGroupPath: "Freedom" });
  assert.deepEqual(check(" Freedom / "), { ok: false, reason: "sameGroup", groupPath: "Freedom", otherProjectId: "team", otherGroupPath: "Freedom" });
  assert.equal((check("Freedom/x") as { reason: string }).reason, "insideOtherProject");
  assert.equal((check("Ops") as { reason: string }).reason, "containsOtherProject");
  assert.deepEqual(check("Infra2"), { ok: true, groupPath: "Infra2" });
  assert.deepEqual(check("Free"), { ok: true, groupPath: "Free" });
  assert.deepEqual(check("Ops/Teams"), { ok: true, groupPath: "Ops/Teams" });
  assert.deepEqual(checkProjectGroups("Infra", [space("team", "Infra2")]), { ok: true, groupPath: "Infra" });
  // Its own entry is not a conflict.
  assert.deepEqual(checkProjectGroups("Infra", projects, { projectId: P2 }), { ok: true, groupPath: "Infra" });
  // A new project: top level only; no group: refused.
  assert.deepEqual(check("Work/Infra3", { requireTopLevel: true }), { ok: false, reason: "notTopLevel", groupPath: "Work/Infra3" });
  assert.deepEqual(check(""), { ok: false, reason: "noGroup", groupPath: "" });
});

test("PS-GROUP-2 moving a group that holds a project's group into another project is refused", () => {
  const projects = [space("team", "Work/Freedom"), space(P2, "Infra")];
  const into = checkProjectGroupMove("Work", "Infra/Work", projects);
  assert.deepEqual(into, {
    ok: false,
    reason: "insideOtherProject",
    projectId: "team",
    groupPath: "Work/Freedom",
    newGroupPath: "Infra/Work/Freedom",
    otherProjectId: P2,
    otherGroupPath: "Infra",
  });
  // Under another (personal) group: refused too (3.15, «Группа целиком»).
  assert.equal((checkProjectGroupMove("Work", "Home/Work", projects) as { reason: string }).reason, "projectGroupMoved");
  assert.equal((checkProjectGroupMove("Infra", "Home/Infra", projects) as { reason: string }).reason, "projectGroupMoved");
  // A rename in place follows (P4a), unless it lands on another project's group.
  assert.deepEqual(checkProjectGroupMove("Work", "Job", projects), {
    ok: true, follows: [{ projectId: "team", from: "Work/Freedom", to: "Job/Freedom" }],
  });
  assert.deepEqual(checkProjectGroupMove("Infra", "Infra-old", projects), {
    ok: true, follows: [{ projectId: P2, from: "Infra", to: "Infra-old" }],
  });
  assert.equal((checkProjectGroupMove("Work/Freedom", "Work/Infra", [space("team", "Work/Freedom"), space(P2, "Work/Infra")]) as { reason: string }).reason, "sameGroup");
  // A group that holds no project group is not this check's.
  assert.deepEqual(checkProjectGroupMove("Home", "Infra/Home", projects), { ok: true, follows: [] });
});

test("PS-GROUP-3 the file's group conflicts → projectGroupConflict", () => {
  const freedom = space("team", "Freedom");
  const p2 = space(P2, "Proj2");
  const projects = [freedom, p2];
  // A colleague (not in Freedom) renamed the group of "Проект 2" to «Freedom».
  assert.deepEqual(checkProjectFileGroup({ teamGroupPath: "Freedom" }, p2, projects), {
    ok: false,
    code: "projectGroupConflict",
    reason: "sameGroup",
    groupPath: "Freedom",
    otherProjectId: "team",
    otherGroupPath: "Freedom",
  });
  assert.equal((checkProjectFileGroup({ teamGroupPath: "Freedom/sub" }, p2, projects) as { reason: string }).reason, "insideOtherProject");
  // Its own group, a rename by a colleague to a free name, a file still named as before a local rename: fine.
  assert.deepEqual(checkProjectFileGroup({ teamGroupPath: "Proj2" }, p2, projects), { ok: true, groupPath: "Proj2" });
  assert.deepEqual(checkProjectFileGroup({ teamGroupPath: "Proj3" }, p2, projects), { ok: true, groupPath: "Proj3" });
  assert.deepEqual(checkProjectFileGroup({ teamGroupPath: "Freedom" }, p2, projects, "Freedom"), { ok: true, groupPath: "Proj2" });
  assert.deepEqual(checkProjectFileGroup({ hosts: [] }, p2, projects), { ok: true, groupPath: "Proj2" });
});

test("PS-DEV-1 snippet targets outside the project are dropped on send and come back on apply", () => {
  const scope: ProjectItemHashScope = { groupPath: "Freedom", hostIds: ["h-freedom", "h-freedom-db"], otherGroupPaths: ["Infra"] };
  const local = snippet("s1", {
    order: 4,
    targets: ["h-freedom", "h-personal"],
    targetGroups: ["Freedom/db", "Home", "Infra"],
  });
  const sent = stripProjectDeviceFields("snippets", local, scope);
  assert.deepEqual(sent.targets, ["h-freedom"]);
  assert.deepEqual(sent.targetGroups, ["Freedom/db"]);
  assert.ok(!("order" in sent));
  assert.equal(projectItemHash("snippets", sent, scope), projectItemHash("snippets", local, scope));
  // The file's version (a colleague added a project target; a 1.0.0 file still carries his personal host).
  const incoming = snippet("s1", {
    command: "echo new",
    targets: ["h-freedom", "h-freedom-db", "h-ivan-personal"],
    targetGroups: ["Freedom", "IvanHome"],
  });
  const applied = mergeProjectDeviceFields("snippets", incoming, local, scope);
  assert.equal(applied.command, "echo new");
  assert.deepEqual(applied.targets, ["h-freedom", "h-freedom-db", "h-personal"]);
  assert.deepEqual(applied.targetGroups, ["Freedom", "Home", "Infra"]);
  assert.equal(applied.order, 4);
  // A new snippet (nothing here): only the targets inside the project.
  assert.deepEqual(mergeProjectDeviceFields("snippets", incoming, undefined, scope).targets, ["h-freedom", "h-freedom-db"]);
  // Nothing outside: the same object.
  const inside = snippet("s2", { targets: ["h-freedom"] });
  assert.equal(stripProjectDeviceFields("snippets", inside, scope), inside);
  assert.throws(() => (stripProjectDeviceFields as (kind: string, item: unknown) => unknown)("snippets", local), TypeError);
});

test("PS-DEV-2 the passphrase of a key by path is a device field", () => {
  const mine = key("k-ref", {
    source: "reference", privateKey: "", filePath: "~/.ssh/id", passphrase: "owner", savePassphrase: true, order: 2,
  });
  const sent = stripProjectDeviceFields("keys", mine);
  assert.ok(!("passphrase" in sent) && !("savePassphrase" in sent) && !("order" in sent));
  assert.equal(sent.filePath, "~/.ssh/id");
  assert.equal(projectItemHash("keys", sent), projectItemHash("keys", mine));
  // Ivan's version from the file (1.0.0 still sends his passphrase): yours stays.
  const theirs = { ...mine, label: "deploy (renamed)", passphrase: "ivan", savePassphrase: false, order: 9 };
  const applied = mergeProjectDeviceFields("keys", theirs, mine);
  assert.equal(applied.label, "deploy (renamed)");
  assert.equal(applied.passphrase, "owner");
  assert.equal(applied.savePassphrase, true);
  assert.equal(applied.order, 2);
  // No local key by path: no passphrase at all (never the sender's).
  const fresh = mergeProjectDeviceFields("keys", theirs, undefined);
  assert.ok(!("passphrase" in fresh) && !("savePassphrase" in fresh) && !("order" in fresh));
  const fromImported = mergeProjectDeviceFields("keys", theirs, key("k-ref", { passphrase: "imported" }));
  assert.ok(!("passphrase" in fromImported));
  // An imported key: the passphrase is part of the shared key.
  const imported = key("k-imp", { passphrase: "shared", savePassphrase: true });
  assert.equal(stripProjectDeviceFields("keys", imported), imported);
  assert.equal(mergeProjectDeviceFields("keys", imported, { ...imported, passphrase: "old", order: 1 }).passphrase, "shared");
  // Host device fields come from this device's copy, never from the file.
  const hereHost = host("h1", { lastConnectedAt: 5, localShell: "/bin/zsh", order: 1, serialConfig: { path: "/dev/ttyS0", baudRate: 9600 } });
  const fileHost = host("h1", { hostname: "new.example", lastConnectedAt: 99, localShell: "/bin/fish", serialConfig: { path: "COM9", baudRate: 9600 } });
  const appliedHost = mergeProjectDeviceFields("hosts", fileHost, hereHost);
  assert.equal(appliedHost.hostname, "new.example");
  assert.equal(appliedHost.lastConnectedAt, 5);
  assert.equal(appliedHost.localShell, "/bin/zsh");
  assert.equal(appliedHost.order, 1);
  assert.equal(appliedHost.serialConfig?.path, "/dev/ttyS0");
  const newHost = mergeProjectDeviceFields("hosts", fileHost, undefined);
  assert.ok(!("lastConnectedAt" in newHost) && !("localShell" in newHost));
  assert.equal(newHost.serialConfig?.path, "");
});

// ---------------------------------------------------------------------------
// A2b carry-over (from A2a)
// ---------------------------------------------------------------------------

test("A2b carry-over (A2a): a copy of another project's item that is here already (computed or older) still needs the second confirmation (3.5, No. 53)", () => {
  const p2Key = key("k-p2", { label: "deploy (Freedom of Ivan)" });
  const computedCopy = { ...p2Key, id: projectCopyId("team", "k-p2", projectItemHash("keys", p2Key)) };
  const freedom = space("team", "Freedom", { keys: ["k-old2"] });
  const p2 = space(P2, "Infra", { keys: ["k-p2", "k-p2b"] });
  const projects = [freedom, p2];

  // The computed copy was made on another device of yours: no new copy, but still the confirmation.
  const data = vault({ keys: [p2Key, computedCopy] });
  const asked = planAddToProject(data, freedom, { kind: "keys", id: "k-p2" }, { projects });
  assert.deepEqual(asked, { status: "confirmOtherProjects", projects: [P2] });
  const confirmed = planAddToProject(data, freedom, { kind: "keys", id: "k-p2" }, { projects, confirmOtherProjects: true });
  assert.ok(confirmed.status === "ok");
  if (confirmed.status === "ok") {
    assert.deepEqual(confirmed.steps, [{ kind: "keys", sourceId: "k-p2", id: computedCopy.id, action: "existingCopy", adopt: true }]);
    assert.deepEqual(confirmed.fromOtherProjects, [P2]);
    assert.deepEqual(confirmed.created.keys, []);
  }

  // An older copy of it in the project, chosen with «Использовать её»: the confirmation too.
  const older = vault({ keys: [key("k-p2b", { label: "other" }), key("k-old2", { label: "other (old copy)" })] });
  const copies = { "k-p2b": ["k-old2"] };
  assert.deepEqual(
    planAddToProject(older, freedom, { kind: "keys", id: "k-p2b" }, { projects, copies, olderCopy: "use" }),
    { status: "confirmOtherProjects", projects: [P2] },
  );
  const used = planAddToProject(older, freedom, { kind: "keys", id: "k-p2b" }, {
    projects, copies, olderCopy: "use", confirmOtherProjects: true,
  });
  assert.ok(used.status === "ok" && used.id === "k-old2" && used.steps[0].action === "olderCopy");

  // A personal identity's copy is here, and the key copy it points at is a
  // recognized copy of P2's key: adopting that dependency needs it as well.
  const mineIdentity = identity("i-mine", { keyId: "k-p2" });
  const mineIdentityCopy = {
    ...mineIdentity,
    id: projectCopyId("team", "i-mine", projectItemHash("identities", mineIdentity)),
    keyId: computedCopy.id,
  };
  const withDependency = vault({ keys: [p2Key, computedCopy], identities: [mineIdentity, mineIdentityCopy] });
  assert.deepEqual(
    planAddToProject(withDependency, freedom, { kind: "identities", id: "i-mine" }, { projects }),
    { status: "confirmOtherProjects", projects: [P2] },
  );
  const adopted = planAddToProject(withDependency, freedom, { kind: "identities", id: "i-mine" }, {
    projects, confirmOtherProjects: true,
  });
  assert.ok(adopted.status === "ok");
  if (adopted.status === "ok") {
    assert.deepEqual(adopted.addMembers, { keys: [computedCopy.id], identities: [mineIdentityCopy.id], proxyProfiles: [] });
    assert.deepEqual(adopted.fromOtherProjects, [P2]);
  }

  // A personal source with a copy here already: no confirmation (nothing comes from another project).
  const personal = key("k-mine");
  const personalCopy = { ...personal, id: projectCopyId("team", "k-mine", projectItemHash("keys", personal)) };
  const mine = planAddToProject(vault({ keys: [personal, personalCopy] }), freedom, { kind: "keys", id: "k-mine" }, { projects });
  assert.ok(mine.status === "ok" && mine.fromOtherProjects.length === 0);
});

// ---------------------------------------------------------------------------
// A2b: the slice in the sync pipeline (3.19 P5-K, P1-K…P4-K)
// ---------------------------------------------------------------------------

test("A2b P5-K/P1-K/P2-K/P4-K: the last line, the pull, the carry, the apply and the next list", () => {
  const scope = { groupPath: "Freedom" };
  const payload: Partial<SyncPayload> = {
    hosts: [host("h1", { group: "Freedom", identityFileId: "k1" })],
    keys: [key("k1"), key("k2", { order: 3 })],
    syncedAt: 1,
  };
  // The last line: everything allowed by one of the sets leaves (as the view); anything else throws.
  const view = projectOutgoingPayload(payload, scope, [{ keys: ["k1"] }, null, { keys: ["k2"] }]);
  assert.deepEqual(ids(view.keys), ["k1", "k2"]);
  assert.equal((view.keys[1] as { order?: number }).order, undefined, "the view: no order");
  assert.throws(() => projectOutgoingPayload(payload, scope, [{ keys: ["k1"] }]), (error: unknown) =>
    error instanceof ProjectForeignItemError && error.items.length === 1 && error.items[0].id === "k2");
  assert.throws(() => projectOutgoingPayload({ ...payload, keys: [{ label: "no id" } as SSHKey] }, scope, [{ keys: ["k1"] }]),
    ProjectForeignItemError, "an item without an id is never allowed");

  // The pull: never removes a credential (P1-K); content three-way (P3-K).
  const base = { keys: [key("k1", { label: "v1" }), key("k3")], syncedAt: 1 };
  const local = { keys: [key("k1", { label: "v1" }), key("k-mine")], syncedAt: 2 };
  const remote = { keys: [key("k1", { label: "v2" }), key("k-theirs")], syncedAt: 3 };
  const pulled = resolveProjectPullCredentials(local, remote, base);
  assert.deepEqual(ids(pulled.keys).sort(), ["k-mine", "k-theirs", "k1"], "k3 gone on both sides is no deletion of a held key; nothing held is removed");
  assert.equal(pulled.keys.find((item) => item.id === "k1")?.label, "v2", "changed only in the file: the file's");
  const changedBoth = resolveProjectPullCredentials({ keys: [key("k1", { label: "mine" })] }, remote, base);
  assert.equal(changedBoth.keys.find((item) => item.id === "k1")?.label, "mine", "changed on both sides: yours");
  assert.equal(resolveProjectPullCredentials({ keys: [key("k9", { label: "mine" })] }, { keys: [key("k9", { label: "file" })] }, null)
    .keys[0].label, "file", "no base knows it: the file's");

  // The carry (P2-K): the file's credentials the upload lacks, unchanged; a removed one stays out.
  const carried = carryProjectFileCredentials({ keys: [key("k1")] }, { keys: [key("k1", { label: "file" }), key("k2"), key("k3")] }, { keys: ["k3"] });
  assert.deepEqual(ids(carried.keys), ["k1", "k2"]);
  assert.equal(carried.keys[0].label, "k1", "an outgoing item is never replaced by the file's");

  // The apply: upsert by id, this device's order and passphrase of a key by path kept, nothing removed.
  const vaultKeys = { keys: [key("k-ref", { source: "reference", passphrase: "mine", order: 2 }), key("k-personal")], identities: [], proxyProfiles: [] };
  const applied = upsertProjectCredentials(vaultKeys, { keys: [key("k-ref", { source: "reference", label: "new label" }), key("k-new")] });
  assert.deepEqual(ids(applied.keys), ["k-ref", "k-personal", "k-new"]);
  assert.deepEqual([applied.keys[0].label, applied.keys[0].passphrase, (applied.keys[0] as { order?: number }).order], ["new label", "mine", 2]);

  // The next list (P4-K): the round's members held here ∪ the project's ∪ added meanwhile; gone ones dropped.
  const next = nextProjectSpaceMembers({
    finalData: { keys: [key("k1"), key("k-personal")], identities: [], proxyProfiles: [] },
    roundMembers: { keys: ["k1", "k-gone"] },
    shared: { keys: [key("k-file")] },
    listAtStart: { keys: ["k1", "k-gone"] },
    listNow: { keys: ["k1", "k-gone", "k-added"] },
  });
  assert.deepEqual(next, { v: 1, keys: ["k1", "k-file", "k-added"], identities: [], proxyProfiles: [] });
});

// ---------------------------------------------------------------------------
// A2d: references across spaces (3.4a, 3.6, 3.7, 3.8, 3.9, 3.12)
// ---------------------------------------------------------------------------

import {
  checkAgentCrossSpaceReferences,
  CROSS_SPACE_AGENT_REFUSAL,
  findAssignedForeignReferences,
  keepLocalAsPersonalCopy,
  keySpaceFilter,
  planPersonalCopy,
  resolveForeignReferences,
  retargetItemReferences,
  retargetProjectReferences,
  unlinkItemReferences,
  unlinkProjectReferences,
} from "./projectSpaces.ts";

const A2D_FREEDOM: ProjectSpace = { id: "team", uid: "team", groupPath: "Freedom", members: { keys: ["k-team"], identities: ["i-team"] } };

function a2dVault(extra: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData {
  return {
    hosts: [],
    keys: [key("k-team"), key("k-mine", { label: "mine" })],
    identities: [identity("i-team", { keyId: "k-team" }), identity("i-mine", { keyId: "k-mine" })],
    proxyProfiles: [],
    snippets: [],
    customGroups: ["Freedom", "Private"],
    snippetPackages: [],
    groupConfigs: [],
    ...extra,
  };
}

test("A2d retargetProjectReferences and unlinkProjectReferences touch only the project's items", () => {
  const data = a2dVault({
    hosts: [
      host("h-team", { identityFileId: "k-mine", connectScriptIds: ["s-mine"], outputTriggers: [{ id: "t", pattern: "x", scriptId: "s-mine" }] }),
      host("h-own", { group: "Private", identityFileId: "k-mine" }),
    ],
    groupConfigs: [groupConfig("Freedom", { identityFileId: "k-mine" }), groupConfig("Private", { identityFileId: "k-mine" })],
  });
  const scope = { groupPath: "Freedom" };
  const switched = retargetProjectReferences(data, scope, A2D_FREEDOM.members, { keys: { "k-mine": "k-copy" } });
  assert.equal(switched.hosts[0].identityFileId, "k-copy");
  assert.equal(switched.hosts[1].identityFileId, "k-mine", "a personal host is never touched");
  assert.equal(switched.groupConfigs?.[0].identityFileId, "k-copy");
  assert.equal(switched.groupConfigs?.[1].identityFileId, "k-mine");
  assert.equal(retargetProjectReferences(data, scope, A2D_FREEDOM.members, {}), data, "nothing to switch: the same object");
  const unlinked = unlinkProjectReferences(data, scope, A2D_FREEDOM.members, [{ kind: "keys", id: "k-mine" }, { kind: "snippets", id: "s-mine" }]);
  assert.equal(unlinked.hosts[0].identityFileId, undefined);
  assert.deepEqual(unlinked.hosts[0].connectScriptIds, []);
  assert.deepEqual(unlinked.hosts[0].outputTriggers, [], "the trigger of the unlinked script is dropped");
  assert.equal(unlinked.hosts[1].identityFileId, "k-mine");
  // One edited item.
  const item = host("x", { identityId: "i-mine", proxyConfig: { type: "socks5", host: "h", port: 1, identityId: "i-mine" } as never });
  assert.equal(retargetItemReferences(item, "hosts", { identities: { "i-mine": "i-copy" } }).proxyConfig?.identityId, "i-copy");
  assert.equal(unlinkItemReferences(item, "hosts", [{ kind: "identities", id: "i-mine" }]).identityId, undefined);
});

test("A2d «Снять ссылку» leaves no key login without a key: the editors can save the item, teammates get a usable host (live-1)", async () => {
  const { hasRequiredHostAuthCredential } = await import("./sshAuth.ts");
  const data = a2dVault({
    hosts: [
      host("h-pw", { identityFileId: "k-mine", authMethod: "key", password: "pw" }),
      host("h-auto", { identityFileId: "k-mine", authMethod: "key" }),
      host("h-cert", { identityFileId: "k-mine", authMethod: "certificate" }),
      host("h-path", { identityFileId: "k-mine", authMethod: "key", identityFilePaths: ["~/.ssh/id_team"] }),
      host("h-ident", { identityFileId: "k-mine", authMethod: "key", identityId: "i-team" }),
      host("h-own", { group: "Private", identityFileId: "k-mine", authMethod: "key" }),
    ],
    identities: [identity("i-team", { keyId: "k-mine", authMethod: "key" }), identity("i-mine", { keyId: "k-mine" })],
    groupConfigs: [groupConfig("Freedom", { identityFileId: "k-mine", authMethod: "key" })],
  });
  const outgoing = selectProjectSlice(data, { groupPath: "Freedom" }, A2D_FREEDOM.members);
  const references = findCrossSpaceReferences(outgoing, data, A2D_FREEDOM, {});
  const resolved = resolveForeignReferences(data, A2D_FREEDOM, references, { action: "unlink", targets: [{ kind: "keys", id: "k-mine" }] });
  assert.equal(resolved.status, "ok");
  const next = (resolved as { data: TeamSyncLocalData }).data;
  const byId = (id: string) => next.hosts.find((item) => item.id === id)!;
  assert.equal(byId("h-pw").identityFileId, undefined);
  assert.equal(byId("h-pw").authMethod, "password", "as the host editor: the password login");
  assert.equal(byId("h-auto").authMethod, "auto", "no password: the automatic login");
  assert.equal(byId("h-cert").authMethod, "auto");
  assert.equal(byId("h-path").authMethod, "key", "a key file path still logs in by key");
  assert.equal(byId("h-ident").authMethod, "key", "an identity decides the login");
  for (const id of ["h-pw", "h-auto", "h-cert", "h-path"]) {
    assert.equal(hasRequiredHostAuthCredential({ host: byId(id), keys: next.keys, identities: next.identities }), true, `${id} passes the editor's check`);
  }
  assert.equal(byId("h-own").authMethod, "key", "a personal host is never touched");
  assert.equal(byId("h-own").identityFileId, "k-mine");
  const teamIdentity = next.identities?.find((item) => item.id === "i-team");
  assert.equal(teamIdentity?.keyId, undefined);
  assert.equal(teamIdentity?.authMethod, "password", "as the identity editor");
  assert.equal(next.identities?.find((item) => item.id === "i-mine")?.authMethod, "key", "a personal identity is never touched");
  const config = next.groupConfigs?.find((item) => item.path === "Freedom");
  assert.equal(config?.identityFileId, undefined);
  assert.equal(config?.authMethod, undefined, "as the group editor: the method is dropped");
  // What the project file gets.
  const sent = selectProjectSlice(next, { groupPath: "Freedom" }, A2D_FREEDOM.members);
  assert.equal(sent.hosts.find((item) => item.id === "h-auto")?.authMethod, "auto");
  assert.equal(sent.hosts.some((item) => item.identityFileId === "k-mine"), false);
});

test("A2d resolveForeignReferences: «Добавить в проект» copies and switches; a removed id is only unlinked; a recognized copy is listed", () => {
  const recognized = projectCopyId("team", "k-mine", projectItemHash("keys", key("k-mine", { label: "mine" })));
  const data = a2dVault({
    keys: [key("k-team"), key("k-mine", { label: "mine" }), { ...key("k-mine", { label: "mine" }), id: recognized }, key("k-gone")],
    hosts: [
      host("h1", { identityFileId: "k-mine" }),
      host("h2", { identityFileId: recognized }),
      host("h3", { identityFileId: "k-gone" }),
    ],
  });
  const outgoing = selectProjectSlice(data, { groupPath: "Freedom" }, A2D_FREEDOM.members);
  const references = findCrossSpaceReferences(outgoing, data, A2D_FREEDOM, { removedIds: { keys: ["k-gone"] } });
  assert.deepEqual(references.foreign.map((item) => [item.targetId, item.actions]), [["k-mine", ["addToProject", "unlink"]], ["k-gone", ["unlink"]]]);
  assert.deepEqual(references.recognizedCopies.map((item) => item.targetId), [recognized]);
  const added = resolveForeignReferences(data, A2D_FREEDOM, references, { action: "addToProject" }, { projects: [A2D_FREEDOM] });
  assert.equal(added.status, "ok");
  const ok = added as Extract<typeof added, { status: "ok" }>;
  // k-mine's computed copy is the recognized one: used, no second copy.
  assert.equal(ok.created, 0);
  assert.deepEqual(ok.addMembers.keys, [recognized]);
  assert.equal(ok.data.hosts[0].identityFileId, recognized);
  assert.equal(ok.data.hosts[1].identityFileId, recognized);
  assert.equal(ok.data.hosts[2].identityFileId, "k-gone", "a removed key is never added again");
  const unlinked = resolveForeignReferences(data, A2D_FREEDOM, references, { action: "unlink", targets: [{ kind: "keys", id: "k-gone" }] });
  assert.equal((unlinked as { data: TeamSyncLocalData }).data.hosts[2].identityFileId, undefined);
  assert.equal((unlinked as { data: TeamSyncLocalData }).data.hosts[0].identityFileId, "k-mine");
  // Another project's key needs the second confirmation.
  const other: ProjectSpace = { id: "pabcdefghijklmno", uid: "pabcdefghijklmno", groupPath: "Other", members: { keys: ["k-other"] } };
  const withOther = a2dVault({ keys: [key("k-team"), key("k-other")], hosts: [host("h4", { identityFileId: "k-other" })] });
  const otherRefs = findCrossSpaceReferences(
    selectProjectSlice(withOther, projectGroupScope(A2D_FREEDOM, [A2D_FREEDOM, other]), A2D_FREEDOM.members),
    withOther, A2D_FREEDOM, { projects: [A2D_FREEDOM, other] },
  );
  const asked = resolveForeignReferences(withOther, A2D_FREEDOM, otherRefs, { action: "addToProject" }, { projects: [A2D_FREEDOM, other] });
  assert.equal(asked.status, "confirmOtherProjects");
  const confirmed = resolveForeignReferences(withOther, A2D_FREEDOM, otherRefs, { action: "addToProject", confirmOtherProjects: true }, { projects: [A2D_FREEDOM, other] });
  assert.equal(confirmed.status, "ok");
  assert.equal((confirmed as { created: number }).created, 1);
});

test("A2d keepLocalAsPersonalCopy (3.4a): mine becomes copyId('personal'), personal references follow, the id takes the file's version", () => {
  const data = a2dVault({
    keys: [key("k-x", { label: "mine", privateKey: "MINE" })],
    hosts: [host("h-own", { group: "Private", identityFileId: "k-x" }), host("h-team", { identityFileId: "k-x" })],
    identities: [identity("i-own", { keyId: "k-x" })],
  });
  const file = { keys: [key("k-x", { label: "project", privateKey: "PROJECT" })] };
  const kept = keepLocalAsPersonalCopy(data, [{ kind: "keys", id: "k-x" }], file, [A2D_FREEDOM]);
  assert.equal(kept.status, "ok");
  const next = (kept as { data: TeamSyncLocalData }).data;
  const personal = copyId("personal", "k-x");
  assert.equal(next.keys.find((item) => item.id === personal)?.privateKey, "MINE");
  assert.equal(next.keys.find((item) => item.id === "k-x")?.privateKey, "PROJECT");
  assert.equal(next.hosts[0].identityFileId, personal, "a personal host follows the copy");
  assert.equal(next.hosts[1].identityFileId, "k-x", "the project host keeps the project's key");
  assert.equal(next.identities?.[0].keyId, personal, "a personal identity follows too");
  // An unreadable secret: no copy, nothing changes.
  const unreadable = a2dVault({ keys: [key("k-x", { privateKey: makeEncryptedCredentialPlaceholder("x") })] });
  assert.equal(keepLocalAsPersonalCopy(unreadable, [{ kind: "keys", id: "k-x" }], file, [A2D_FREEDOM]).status, "unreadableSecret");
});

test("A2d findAssignedForeignReferences / checkAgentCrossSpaceReferences: a project item uses only its items; 1.0.0 before migration_v1", () => {
  const data = a2dVault({ snippets: [snippet("s-team"), snippet("s-mine", { package: "" })] });
  const projectHost = host("h", { identityId: "i-mine", identityFileId: "k-team", loginScriptId: "s-mine" });
  const refs = findAssignedForeignReferences(projectHost, "hosts", "team", data, [A2D_FREEDOM]);
  assert.deepEqual(refs.map((item) => [item.field, item.targetId, item.targetSpace]), [["identityId", "i-mine", "personal"], ["loginScriptId", "s-mine", "personal"]]);
  // An inherited script reference (already there) is not counted.
  assert.deepEqual(findAssignedForeignReferences(projectHost, "hosts", "team", data, [A2D_FREEDOM], projectHost).map((item) => item.targetId), ["i-mine"]);
  // A personal host using a project key (3.7: the editor binds a personal copy).
  assert.deepEqual(findAssignedForeignReferences(host("p", { group: "Private", identityFileId: "k-team" }), "hosts", "personal", data, [A2D_FREEDOM])
    .map((item) => item.targetSpace), ["team"]);
  // Freedom before migration_v1: no check.
  assert.deepEqual(findAssignedForeignReferences(projectHost, "hosts", "team", data, [{ ...A2D_FREEDOM, members: {}, listInForce: false }]), []);
  const refused = checkAgentCrossSpaceReferences(projectHost, "hosts", data, [A2D_FREEDOM]);
  assert.equal(refused.ok, false);
  assert.ok((refused as { error: string }).error.startsWith(CROSS_SPACE_AGENT_REFUSAL));
  assert.deepEqual(checkAgentCrossSpaceReferences(host("p", { group: "Private", identityId: "i-team" }), "hosts", data, [A2D_FREEDOM]), { ok: true });
  assert.deepEqual(checkAgentCrossSpaceReferences(groupConfig("Freedom", { identityId: "i-team" }), "groupConfigs", data, [A2D_FREEDOM]), { ok: true });
  assert.equal(checkAgentCrossSpaceReferences(groupConfig("Freedom", { identityFileId: "k-mine" }), "groupConfigs", data, [A2D_FREEDOM]).ok, false);
});

test("A2d keySpaceFilter (3.8 / 3.9) and planPersonalCopy (3.7)", () => {
  const personalOnly = keySpaceFilter("personal", [A2D_FREEDOM]);
  const projectOnly = keySpaceFilter("team", [A2D_FREEDOM]);
  assert.deepEqual(["k-team", "k-mine"].filter((id) => personalOnly!({ id })), ["k-mine"]);
  assert.deepEqual(["k-team", "k-mine"].filter((id) => projectOnly!({ id })), ["k-team"]);
  assert.equal(keySpaceFilter("team", [{ ...A2D_FREEDOM, listInForce: false }]), null, "1.0.0: no filter");
  assert.equal(keySpaceFilter("personal", []), null);
  // The personal copy of a project identity brings its key's copy along; a second plan reuses them.
  const data = a2dVault();
  const plan = planPersonalCopy(data, [A2D_FREEDOM], "identities", "i-team");
  assert.equal(plan.status, "ok");
  const ok = plan as Extract<typeof plan, { status: "ok" }>;
  assert.equal(ok.id, copyId("personal", "i-team"));
  assert.deepEqual(ok.created.keys.map((item) => item.id), [copyId("personal", "k-team")]);
  assert.equal(ok.created.identities[0].keyId, copyId("personal", "k-team"));
  const again = planPersonalCopy({ ...data, keys: [...data.keys, ...ok.created.keys], identities: [...(data.identities ?? []), ...ok.created.identities] },
    [A2D_FREEDOM], "identities", "i-team");
  assert.deepEqual(again, { status: "ok", id: copyId("personal", "i-team"), created: { keys: [], identities: [], proxyProfiles: [] } });
  assert.deepEqual(planPersonalCopy(data, [A2D_FREEDOM], "keys", "k-mine"), { status: "ok", id: "k-mine", created: { keys: [], identities: [], proxyProfiles: [] } });
});

test("A2d planPersonalCopy plans only the chain of the picked id (other pending splits neither fail it nor add copies)", () => {
  const project: ProjectSpace = {
    id: "team", uid: "team", groupPath: "Freedom",
    members: { keys: ["k-ok", "k-unreadable", "k-a", "k-b", "k-c"], identities: ["i-team"], proxyProfiles: ["p-team"] },
  };
  const data = a2dVault({
    keys: [
      key("k-ok"),
      key("k-unreadable", { privateKey: makeEncryptedCredentialPlaceholder("other-device") }),
      key("k-a"),
      key("k-b"),
      key("k-c"),
    ],
    identities: [identity("i-team", { keyId: "k-a" }), identity("i-own", { keyId: "k-c" })],
    proxyProfiles: [proxy("p-team", { config: { type: "socks5", host: "h", port: 1, identityId: "i-team" } })],
    hosts: [
      // After the migration (MIG-8): a personal host stays on a project key whose secret is not readable here.
      host("h-unreadable", { group: "Private", identityFileId: "k-unreadable" }),
      // Pending splits of readable keys (a personal host, a personal group config, a personal identity).
      host("h-b", { group: "Private", identityFileId: "k-b" }),
    ],
    groupConfigs: [groupConfig("Private", { identityFileId: "k-b" })],
  });
  const empty = { keys: [], identities: [], proxyProfiles: [] };
  // (a) An unrelated unreadable key does not make a readable pick fail.
  const ok = planPersonalCopy(data, [project], "keys", "k-ok");
  assert.equal(ok.status, "ok");
  const okPlan = ok as Extract<typeof ok, { status: "ok" }>;
  assert.equal(okPlan.id, copyId("personal", "k-ok"));
  // (b) Only the picked key's copy: none for k-b (h-b, the group config) or k-c (i-own).
  assert.deepEqual(okPlan.created.keys.map((item) => item.id), [copyId("personal", "k-ok")]);
  assert.deepEqual(okPlan.created.identities, []);
  assert.deepEqual(okPlan.created.proxyProfiles, []);
  // A proxy's chain: its identity's copy and that identity's key's copy, nothing else.
  const viaProxy = planPersonalCopy(data, [project], "proxyProfiles", "p-team") as Extract<PersonalCopyPlanForTest, { status: "ok" }>;
  assert.equal(viaProxy.id, copyId("personal", "p-team"));
  assert.deepEqual(viaProxy.created.keys.map((item) => item.id), [copyId("personal", "k-a")]);
  assert.deepEqual(viaProxy.created.identities.map((item) => [item.id, item.keyId]), [[copyId("personal", "i-team"), copyId("personal", "k-a")]]);
  assert.deepEqual(viaProxy.created.proxyProfiles.map((item) => [item.id, item.config.identityId]), [[copyId("personal", "p-team"), copyId("personal", "i-team")]]);
  // The picked key itself unreadable: still no copy.
  const unreadable = planPersonalCopy(data, [project], "keys", "k-unreadable");
  assert.equal(unreadable.status, "unreadableSecret");
  assert.equal((unreadable as { warning: { id: string } }).warning.id, "k-unreadable");
  // A personal key: itself, nothing made, whatever else is pending.
  assert.deepEqual(planPersonalCopy(data, [project], "keys", "k-mine"), { status: "ok", id: "k-mine", created: empty });
  // A dangling copyId('personal', X) of a listed readable X: the copy is made again, only it.
  const dangling = planPersonalCopy(data, [project], "keys", copyId("personal", "k-ok")) as Extract<PersonalCopyPlanForTest, { status: "ok" }>;
  assert.equal(dangling.id, copyId("personal", "k-ok"));
  assert.deepEqual(dangling.created.keys.map((item) => item.id), [copyId("personal", "k-ok")]);
});

type PersonalCopyPlanForTest = ReturnType<typeof planPersonalCopy>;

test("compat-1 (3.12 next to 1.0.0): the last line keeps an outside snippet target only as a given file has it for that snippet; the upload carries the file's foreign targets, never this device's own", () => {
  const scope = { groupPath: "Freedom" };
  const s1 = { id: "s1", label: "s1", command: "x", package: "Freedom", targets: ["h-freedom", "p-ivan", "p-owner"], targetGroups: ["IvanOwn", "Private"] };
  const payload = {
    hosts: [host("h-freedom")], keys: [], identities: [], proxyProfiles: [], customGroups: [], snippetPackages: ["Freedom"], groupConfigs: [],
    snippets: [s1], syncedAt: 1,
  } as unknown as SyncPayload;
  const file = { snippets: [{ id: "s1", targets: ["h-freedom", "p-ivan"], targetGroups: ["IvanOwn"] }, { id: "s2", targets: ["p-owner"] }] } as unknown as SyncPayload;
  const out = projectOutgoingPayload(payload, scope, [], [file]);
  assert.deepEqual(out.snippets[0].targets, ["h-freedom", "p-ivan"], "p-owner is not in the file for s1");
  assert.deepEqual(out.snippets[0].targetGroups, ["IvanOwn"]);
  assert.deepEqual(projectOutgoingPayload(payload, scope, []).snippets[0].targets, ["h-freedom"], "without files: as before");
  assert.deepEqual(projectFileView(payload, scope, { keepTargetsFrom: [null, undefined] }).snippets[0].targets, ["h-freedom"]);
  // The carry: the file's version of s1, minus this device's hosts and groups, the file's hosts and the project's groups.
  const data = {
    hosts: [host("h-freedom"), host("p-owner", { group: "Private/eu" })], keys: [], identities: [], proxyProfiles: [],
    snippets: [], customGroups: ["Freedom", "Mine"], snippetPackages: [], groupConfigs: [{ path: "Cfg" }],
  } as unknown as TeamSyncLocalData;
  const view = projectFileView(payload, scope);
  const withFile = {
    hosts: [host("h-freedom-db")],
    snippets: [{ id: "s1", targets: ["h-freedom", "h-freedom-db", "p-owner", "p-ivan"], targetGroups: ["Private", "Mine", "Cfg", "Freedom/sub", "IvanOwn"] }],
  } as unknown as SyncPayload;
  const carried = withFileSnippetTargets(view, data, scope, withFile);
  assert.deepEqual(carried.snippets[0].targets, ["h-freedom", "p-ivan"], "own host p-owner and the file host h-freedom-db are never added");
  assert.deepEqual(carried.snippets[0].targetGroups, ["IvanOwn"], "own groups (also a parent of a host's group) and inside groups are never added");
  assert.equal(withFileSnippetTargets(view, data, scope, null), view, "no file: the payload itself");
  assert.equal(withFileSnippetTargets(view, data, scope, { snippets: [{ id: "s1", targets: ["h-freedom"] }] } as unknown as SyncPayload), view);
  assert.deepEqual(minusCredentialIds({ keys: ["a", "b", "a"], identities: ["i"] }, { keys: ["b"] }), { keys: ["a"], identities: ["i"], proxyProfiles: [] });
});

// ---------------------------------------------------------------------------
// A3b: the removal in the project (R4, 3.13)
// ---------------------------------------------------------------------------

import {
  CLOWDER_R4_DELETION_MARK,
  REMOVAL_JOURNAL_LIMIT,
  REMOVAL_PUSHED_TTL_MS,
  activeRemovalRecords,
  findProjectItemUses,
  markedRemovalDeletion,
  normalizeRemovalJournal,
  pruneRemovalJournal,
  readMarkedRemovalDeletions,
  removalEntryOf,
  removeProjectItems,
  removeVaultItems,
  withMarkedRemovalDeletions,
  withoutRemovedItems,
  type RemovalEntry,
} from "./projectSpaces.ts";
import { withClowderMetaRemovals, type ClowderProjectMeta } from "./clowderProjects.ts";
import { applyTeamPayload } from "./teamSync.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const A3B_FREEDOM: ProjectSpace = {
  id: "team", uid: "team", groupPath: "Freedom",
  members: { keys: ["k-team", "k-two"], identities: ["i-team"], proxyProfiles: ["p-team"] },
};
const entryOf = (id: string, extra: Partial<RemovalEntry> = {}): RemovalEntry => ({ kind: "keys", id, at: 10, hash: HASH_A, pushed: false, ...extra });

test("A3b normalizeRemovalJournal / pruneRemovalJournal (4.2, 3.13 п. 10): unreadable → null; one entry per item; 30 days for pushed ones; at most 1000", () => {
  assert.equal(normalizeRemovalJournal(null), null);
  assert.equal(normalizeRemovalJournal({ v: 2, entries: [] }), null, "a newer journal is never read (never written over)");
  assert.equal(normalizeRemovalJournal({ v: 1, entries: "x" }), null);
  const entries = normalizeRemovalJournal({
    v: 1,
    entries: [
      entryOf("k1", { at: 1, future: { x: 1 } }),
      { kind: "notes", id: "n1", at: 1, hash: HASH_A },
      { kind: "keys", id: "", at: 1, hash: HASH_A },
      { kind: "keys", id: "k2", at: 1, hash: "short" },
      { kind: "keys", id: "k3", at: Number.NaN, hash: HASH_A },
      { ...entryOf("k1", { at: 2 }), pushed: "yes", label: 5 },
      entryOf("g", { kind: "groupConfigs", id: "Freedom/db", pushed: true, label: "Freedom/db" }),
    ],
  });
  assert.ok(entries);
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.id, entry.at, entry.pushed]), [["keys", "k1", 2, false], ["groupConfigs", "Freedom/db", 10, true]],
    "the last entry of an item wins; anything else is dropped");
  assert.equal("label" in entries[0], false, "a label that is not text is dropped");
  assert.deepEqual(normalizeRemovalJournal({ v: 1, entries: [entryOf("k1", { future: { x: 1 } })] })?.[0].future, { x: 1 }, "unknown fields are kept");

  const now = 100 * 24 * 60 * 60 * 1000;
  const old = now - REMOVAL_PUSHED_TTL_MS - 1;
  const pruned = pruneRemovalJournal([entryOf("pushed-old", { at: old, pushed: true }), entryOf("unpushed-old", { at: old }),
    entryOf("pushed-new", { at: now - 1, pushed: true })], now);
  assert.deepEqual(pruned.map((entry) => entry.id), ["unpushed-old", "pushed-new"], "only pushed entries older than 30 days go");
  const many = Array.from({ length: REMOVAL_JOURNAL_LIMIT + 5 }, (_, index) => entryOf(`k${index}`, { at: index }));
  const capped = pruneRemovalJournal(many, 0);
  assert.equal(capped.length, REMOVAL_JOURNAL_LIMIT);
  assert.equal(capped[0].id, "k5", "the oldest go, the order is kept");
});

test("A3b removalEntryOf, markedRemovalDeletion and readMarkedRemovalDeletions (3.13 п. 1, п. 3, п. 12)", () => {
  const k = key("k-team", { label: "Prod key" });
  assert.deepEqual(removalEntryOf("keys", k, 7), { kind: "keys", id: "k-team", at: 7, hash: projectItemHash("keys", k), pushed: false, label: "Prod key" });
  const config = removalEntryOf("groupConfigs", groupConfig("/Freedom/db/"), 8, { pushed: true });
  assert.equal(config.id, "Freedom/db", "a group config by its normalized path");
  assert.equal(config.pushed, true);
  assert.equal(removalEntryOf("hosts", host("h-freedom"), 9, { scope: SCOPE }).hash, projectItemHash("hosts", host("h-freedom"), SCOPE));

  assert.deepEqual(markedRemovalDeletion({ kind: "keys", id: "k-team", at: 7, hash: HASH_A }),
    { entityType: "keys", id: "k-team", deletedAt: 7, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_A}` });
  const payload = {
    syncMeta: {
      schemaVersion: 1, generatedAt: 1,
      deletions: [
        { entityType: "keys", id: "k-plain", deletedAt: 1, deviceId: "device-1" },
        { entityType: "keys", id: "k-marked", deletedAt: 2, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_B}` },
        { entityType: "keys", id: "k-bad", deletedAt: 3, deviceId: `${CLOWDER_R4_DELETION_MARK}nothex` },
        { entityType: "hosts", id: "h-marked", deletedAt: 4, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_B}` },
        { entityType: "proxyProfiles", id: "p-marked", deletedAt: 5, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_A}` },
      ],
    },
  } as unknown as SyncPayload;
  assert.deepEqual(readMarkedRemovalDeletions(payload), [
    { kind: "keys", id: "k-marked", at: 2, hash: HASH_B },
    { kind: "proxyProfiles", id: "p-marked", at: 5, hash: HASH_A },
  ], "the manager's own records (no mark) never count; a host is no R4 record");
  assert.deepEqual(readMarkedRemovalDeletions(null), []);
});

test("A3b withMarkedRemovalDeletions (3.13 п. 3): the marked record replaces the engine's record of an id the upload lacks", () => {
  const payload = {
    hosts: [], keys: [key("k-here")], identities: [], snippets: [], customGroups: [], syncedAt: 1,
    syncMeta: { schemaVersion: 1, generatedAt: 1, deletions: [
      { entityType: "keys", id: "k-gone", deletedAt: 5, deviceId: "device-1" },
      { entityType: "hosts", id: "h1", deletedAt: 5, deviceId: "device-1" },
    ] },
  } as unknown as SyncPayload;
  const out = withMarkedRemovalDeletions(payload, [
    { kind: "keys", id: "k-gone", at: 6, hash: HASH_A },
    { kind: "keys", id: "k-gone", at: 9, hash: HASH_B },
    { kind: "keys", id: "k-here", at: 9, hash: HASH_A },
    { kind: "identities", id: "i-gone", at: 3, hash: HASH_A },
  ]);
  assert.deepEqual(out.syncMeta?.deletions, [
    { entityType: "hosts", id: "h1", deletedAt: 5, deviceId: "device-1" },
    { entityType: "identities", id: "i-gone", deletedAt: 3, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_A}` },
    { entityType: "keys", id: "k-gone", deletedAt: 9, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_B}` },
  ], "the newest record per item; none for an item the upload holds");
  assert.equal(payload.syncMeta?.deletions.length, 2, "pure");
  assert.equal(withMarkedRemovalDeletions(out, [{ kind: "keys", id: "k-gone", at: 9, hash: HASH_B }]), out, "nothing changes: the payload itself");
  const bare = { ...payload, syncMeta: undefined };
  assert.equal(withMarkedRemovalDeletions(bare, [{ kind: "keys", id: "k-gone", at: 9, hash: HASH_B }]), bare, "no syncMeta: the payload itself");
  assert.equal(withMarkedRemovalDeletions(payload, []), payload);
});

test("A3b activeRemovalRecords (3.13 п. 6): the file's records, its marked deletions and the cache — for ids the file lacks, the newest per item", () => {
  const file = {
    keys: [key("k-back")],
    syncMeta: { schemaVersion: 1, generatedAt: 1, deletions: [
      { entityType: "keys", id: "k-old100", deletedAt: 4, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_A}` },
      { entityType: "keys", id: "k-plain", deletedAt: 4, deviceId: "device-1" },
      { entityType: "keys", id: "k-both", deletedAt: 5, deviceId: `${CLOWDER_R4_DELETION_MARK}${HASH_A}` },
    ] },
  } as unknown as SyncPayload;
  const records = activeRemovalRecords({
    file,
    fileRemoved: [
      { kind: "keys", id: "k-both", at: 5, by: "ivan", hash: HASH_A },
      { kind: "keys", id: "k-back", at: 6, by: "ivan", hash: HASH_A },
      { kind: "identities", id: "i-x", at: 2, by: "ivan", hash: "bad" } as never,
    ],
    cacheRemoved: [
      { kind: "keys", id: "k-cached", at: 1, by: "olga", hash: HASH_B },
      { kind: "keys", id: "k-old100", at: 3, by: "olga", hash: HASH_B },
    ],
  });
  assert.deepEqual(records.map((record) => [record.id, record.at, record.hash, record.by ?? null]), [
    ["k-cached", 1, HASH_B, "olga"],
    ["k-old100", 4, HASH_A, null],
    ["k-both", 5, HASH_A, "ivan"],
  ], "k-back is in the file again (no record); an unmarked record is none; at the same time the record naming its device wins");
  assert.deepEqual(activeRemovalRecords({ file: null }), []);
});

test("A3b withoutRemovedItems (3.13 п. 9): the removed version of every kind is left out, another version stays", () => {
  const payload = {
    hosts: [host("h-freedom"), host("h-freedom-db", { port: 2200 })],
    keys: [key("k-team"), key("k-two", { label: "edited" })],
    identities: [identity("i-team")],
    proxyProfiles: [proxy("p-team")],
    snippets: [snippet("s1", { targets: ["h-freedom"] })],
    groupConfigs: [groupConfig("Freedom/db")],
    customGroups: ["Freedom"],
    syncedAt: 1,
  } as unknown as SyncPayload;
  const scope = { groupPath: "Freedom" };
  const snippetScope: ProjectItemHashScope = { groupPath: "Freedom", hostIds: ["h-freedom", "h-freedom-db"] };
  const out = withoutRemovedItems(payload, [
    { kind: "keys", id: "k-team", hash: projectItemHash("keys", key("k-team")) },
    { kind: "keys", id: "k-two", hash: projectItemHash("keys", key("k-two")) },
    { kind: "hosts", id: "h-freedom-db", hash: projectItemHash("hosts", host("h-freedom-db", { port: 2200 })) },
    { kind: "snippets", id: "s1", hash: projectItemHash("snippets", snippet("s1", { targets: ["h-freedom"] }), snippetScope) },
    { kind: "groupConfigs", id: "Freedom/db", hash: projectItemHash("groupConfigs", groupConfig("Freedom/db")) },
    { kind: "proxyProfiles", id: "p-team", hash: HASH_A },
  ], scope);
  assert.deepEqual(out.keys.map((item) => item.id), ["k-two"], "an edited k-two stays (the edit wins)");
  assert.deepEqual(out.hosts.map((item) => item.id), ["h-freedom"]);
  assert.deepEqual(out.snippets.map((item) => item.id), [], "a snippet is hashed with the payload's project hosts");
  assert.deepEqual(out.groupConfigs, []);
  assert.deepEqual(out.proxyProfiles?.map((item) => item.id), ["p-team"], "another hash: it stays");
  assert.deepEqual(out.identities?.map((item) => item.id), ["i-team"]);
  assert.equal(payload.keys.length, 2, "pure");
  assert.equal(withoutRemovedItems(payload, [], scope), payload);
  assert.equal(withoutRemovedItems(payload, [{ kind: "keys", id: "k-team", hash: HASH_B }], scope), payload, "nothing left out: the payload itself");
});

test("A3b findProjectItemUses / removeProjectItems (3.13 п. 2, п. 8): the cascade in the project, personal uses on a personal copy first; an unreadable one is kept", () => {
  const data = a2dVault({
    keys: [key("k-team"), key("k-two"), key("k-mine")],
    identities: [identity("i-team", { keyId: "k-team" }), identity("i-mine", { keyId: "k-team" })],
    proxyProfiles: [proxy("p-team", { config: { type: "socks5", host: "h", port: 1, identityId: "i-team" } })],
    hosts: [
      host("h-team", { identityFileId: "k-team" }),
      host("h-two", { identityFileId: "k-two" }),
      host("h-own", { group: "Private", identityFileId: "k-team" }),
    ],
    groupConfigs: [groupConfig("Freedom", { identityFileId: "k-team" }), groupConfig("Private", { identityFileId: "k-two" })],
  });
  const uses = findProjectItemUses(data, A3B_FREEDOM, [A3B_FREEDOM], "keys", "k-team");
  assert.deepEqual(uses.hosts.map((item) => item.id), ["h-team"], "the personal host is not the project's");
  assert.deepEqual(uses.groupConfigs, ["Freedom"]);
  assert.deepEqual(uses.identities.map((item) => item.id), ["i-team"], "i-mine is personal");

  const result = removeProjectItems(data, A3B_FREEDOM, [A3B_FREEDOM], [{ kind: "keys", id: "k-team" }, { kind: "keys", id: "k-none" }]);
  const personal = copyId("personal", "k-team");
  assert.deepEqual(result.removed.map((item) => [item.id, item.hash]), [["k-team", projectItemHash("keys", key("k-team"))]]);
  assert.deepEqual(result.kept, []);
  assert.deepEqual(result.copies, [{ kind: "keys", id: personal, sourceId: "k-team" }]);
  assert.deepEqual(result.data.keys.map((item) => item.id), ["k-two", "k-mine", personal]);
  const hostOf = (id: string) => result.data.hosts.find((item) => item.id === id);
  assert.equal(hostOf("h-team")?.identityFileId, undefined, "the project host's reference goes");
  assert.equal(hostOf("h-own")?.identityFileId, personal, "the personal host is on its personal copy");
  assert.equal(hostOf("h-two")?.identityFileId, "k-two", "another key is untouched");
  assert.equal(result.data.groupConfigs?.find((item) => item.path === "Freedom")?.identityFileId, undefined);
  assert.equal(result.data.identities?.find((item) => item.id === "i-team")?.keyId, undefined, "the project identity's key reference goes");
  assert.equal(result.data.identities?.find((item) => item.id === "i-mine")?.keyId, personal, "the personal identity follows the copy");
  assert.deepEqual(result.unlinked.hosts.map((item) => item.id), ["h-team"]);
  assert.deepEqual(data.keys.map((item) => item.id), ["k-team", "k-two", "k-mine"], "pure");

  // A proxy profile: only the project's items lose the reference.
  const proxyRemoval = removeProjectItems(data, A3B_FREEDOM, [A3B_FREEDOM], [{ kind: "identities", id: "i-team" }]);
  assert.equal(proxyRemoval.data.identities?.some((item) => item.id === "i-team"), false);
  assert.equal((proxyRemoval.data.proxyProfiles?.[0].config as { identityId?: string }).identityId, undefined);

  // 3.13 п. 8: a personal use and an unreadable secret: not removed (kept), the project references go all the same.
  const unreadable = { ...data, keys: data.keys.map((item) => (item.id === "k-team" ? { ...item, privateKey: makeEncryptedCredentialPlaceholder("x") } : item)) };
  const kept = removeProjectItems(unreadable, A3B_FREEDOM, [A3B_FREEDOM], [{ kind: "keys", id: "k-team" }]);
  assert.deepEqual(kept.removed, []);
  assert.deepEqual(kept.kept.map((item) => item.id), ["k-team"]);
  assert.ok(kept.data.keys.some((item) => item.id === "k-team"), "it stays (as a personal key)");
  assert.equal(kept.data.hosts.find((item) => item.id === "h-own")?.identityFileId, "k-team");
  assert.equal(kept.data.hosts.find((item) => item.id === "h-team")?.identityFileId, undefined);
  // Nothing of the project: the vault itself.
  assert.equal(removeProjectItems(data, A3B_FREEDOM, [A3B_FREEDOM], [{ kind: "keys", id: "k-none" }]).data, data);
});

test("A3b removeVaultItems (3.13 п. 16): hosts, snippets and group configs by path, nothing else", () => {
  const data = a2dVault({
    hosts: [host("h1"), host("h2")],
    snippets: [snippet("s1"), snippet("s2")],
    groupConfigs: [groupConfig("Freedom/db"), groupConfig("Freedom/web")],
  });
  const out = removeVaultItems(data, [{ kind: "hosts", id: "h2" }, { kind: "snippets", id: "s1" }, { kind: "groupConfigs", id: "/Freedom/db/" }]);
  assert.deepEqual(out.hosts.map((item) => item.id), ["h1"]);
  assert.deepEqual(out.snippets.map((item) => item.id), ["s2"]);
  assert.deepEqual(out.groupConfigs?.map((item) => item.path), ["Freedom/web"]);
  assert.equal(out.keys, data.keys);
  assert.equal(removeVaultItems(data, []), data);
  assert.equal(removeVaultItems(data, [{ kind: "hosts", id: "none" }]), data);
});

test("A3b withClowderMetaRemovals (3.13 п. 3): this device's records join `removed` (newest per item), none for an item the upload holds", () => {
  const meta: ClowderProjectMeta = {
    format: 2, projectId: "team", members: {}, authors: {}, changes: [],
    removed: [{ kind: "keys", id: "k-old", at: 1, by: "ivan", hash: HASH_A }],
  };
  const out = withClowderMetaRemovals(meta, [
    { kind: "keys", id: "k-gone", at: 5, hash: HASH_B },
    { kind: "keys", id: "k-here", at: 5, hash: HASH_B },
    { kind: "keys", id: "k-old", at: 7, hash: HASH_B },
  ], "own-device", (key) => key === "keys:k-here");
  assert.deepEqual(out.removed.map((record) => [record.id, record.at, record.by, record.hash]).sort(), [
    ["k-gone", 5, "own-device", HASH_B],
    ["k-old", 7, "own-device", HASH_B],
  ]);
  assert.equal(meta.removed.length, 1, "pure");
  assert.equal(withClowderMetaRemovals(meta, [], "own-device", () => false), meta);
  assert.equal(withClowderMetaRemovals(meta, null, "own-device", () => false), meta);
});

test("A3b (replaces «applyTeamPayload … never deletes them» for a listed project): applyTeamPayload still never deletes a key; only an active removal record does, by removeProjectItems before the apply", () => {
  const local = a2dVault({ hosts: [host("h-team", { identityFileId: "k-team" })] });
  const file = {
    hosts: [host("h-team")], keys: [], identities: [], proxyProfiles: [], snippets: [], customGroups: ["Freedom"], snippetPackages: [], groupConfigs: [],
    syncedAt: 2, teamGroupPath: "Freedom",
  };
  // Without a record (1.0.0, or a key a teammate simply no longer uses): the key stays.
  const applied = applyTeamPayload(local, file as never, "Freedom");
  assert.ok(applied.keys.some((item) => item.id === "k-team"), "the apply never deletes a key");
  // With an active record of the same version: removed with its cascade, then applied.
  const records = activeRemovalRecords({ file: file as never, fileRemoved: [{ kind: "keys", id: "k-team", at: 3, by: "ivan", hash: projectItemHash("keys", key("k-team")) }] });
  assert.equal(records.length, 1);
  const removed = removeProjectItems(local, A2D_FREEDOM, [A2D_FREEDOM], records.map((record) => ({ kind: record.kind, id: record.id })));
  const after = applyTeamPayload(removed.data, file as never, "Freedom");
  assert.equal(after.keys.some((item) => item.id === "k-team"), false);
  assert.equal(after.identities?.find((item) => item.id === "i-team")?.keyId, undefined, "the project identity lost the reference");
  assert.equal(after.identities?.find((item) => item.id === "i-mine")?.keyId, "k-mine", "personal items untouched");
});

// ---------------------------------------------------------------------------
// A3b fix (verification of A3b): a copy removed in the project, the undo of a cascade
// ---------------------------------------------------------------------------

import { cascadeUndoOf, removedCopiesOfAdd, restoreCascade } from "./projectSpaces.ts";

test("A3b fix removedCopiesOfAdd (7.2, 3.13): «Добавить в проект» would share again a copy removed in the project — the key itself or the one an identity brings", () => {
  const data = a2dVault({ hosts: [host("h-team", { identityFileId: "k-team" })] });
  const copy = projectCopyId("team", "k-mine", projectItemHash("keys", key("k-mine", { label: "mine" })));
  const removedCopy = (kind: string, id: string) => kind === "keys" && id === copy;
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "keys", id: "k-mine" }, [A3B_FREEDOM], removedCopy),
    [{ kind: "keys", id: copy, sourceId: "k-mine" }], "the same id every time for the same version");
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "identities", id: "i-mine" }, [A3B_FREEDOM], removedCopy),
    [{ kind: "keys", id: copy, sourceId: "k-mine" }], "the identity's key copy counts too");
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "keys", id: "k-mine" }, [A3B_FREEDOM], () => false), []);
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "keys", id: "k-team" }, [A3B_FREEDOM], () => true), [],
    "the project's own item: nothing is copied");
  // Another version of the key is another copy: it may be added.
  const edited = { ...data, keys: data.keys.map((item) => (item.id === "k-mine" ? { ...item, label: "mine v2" } : item)) };
  assert.deepEqual(removedCopiesOfAdd(edited, A3B_FREEDOM, { kind: "keys", id: "k-mine" }, [A3B_FREEDOM], removedCopy), []);
});

test("A3b fix cascadeUndoOf / restoreCascade (3.13 п. 3): the cascade of a cancelled removal goes back where the item is unchanged; no secret is kept", () => {
  const data = a2dVault({
    hosts: [
      host("h-team", { identityFileId: "k-team", authMethod: "key", password: "host-secret" }),
      host("h-two", { identityFileId: "k-team", authMethod: "key" }),
    ],
    groupConfigs: [groupConfig("Freedom", { identityFileId: "k-team" })],
  });
  const removal = removeProjectItems(data, A3B_FREEDOM, [A3B_FREEDOM], [{ kind: "keys", id: "k-team" }]);
  const undo = cascadeUndoOf(data, removal.data, removal.unlinked);
  assert.deepEqual(undo.map((record) => [record.kind, record.id]).sort(),
    [["groupConfigs", "Freedom"], ["hosts", "h-team"], ["hosts", "h-two"], ["identities", "i-team"]]);
  assert.equal(JSON.stringify(undo).includes("host-secret"), false, "only references and login fields");
  assert.equal(JSON.stringify(undo).includes("PRIVATE-"), false);

  // h-two was edited after the cascade: it stays as edited.
  const later = { ...removal.data, hosts: removal.data.hosts.map((item) => (item.id === "h-two" ? { ...item, port: 2200 } : item)) };
  const restored = restoreCascade(later, undo);
  const hostOf = (id: string) => restored.hosts.find((item) => item.id === id);
  assert.equal(hostOf("h-team")?.identityFileId, "k-team");
  assert.equal(hostOf("h-team")?.authMethod, "key");
  assert.equal(hostOf("h-team")?.password, "host-secret", "nothing else is touched");
  assert.equal(projectItemHash("hosts", hostOf("h-team") as Host), projectItemHash("hosts", data.hosts[0]), "the version before the cascade");
  assert.equal(hostOf("h-two")?.identityFileId, undefined, "changed since: not restored");
  assert.equal(restored.groupConfigs?.[0].identityFileId, "k-team");
  assert.equal(restored.identities?.find((item) => item.id === "i-team")?.keyId, "k-team");
  assert.equal(restoreCascade(restored, undo), restored, "applied again: nothing changes");
  assert.equal(restoreCascade(later, []), later);
  // A stored undo naming a field outside the cascade (a secret) is never applied.
  const forged = [{ ...undo.find((record) => record.id === "h-team"), set: { password: "x" }, unset: ["password"] }];
  assert.equal(restoreCascade(removal.data, forged), removal.data);
});

test("A3b fix r2 resolveForeignReferences: «Добавить в проект» of a mixed question leaves a removed target as it is; with `unlinkRemoved` its references go in the same answer", () => {
  const data = a2dVault({
    keys: [key("k-team"), key("k-mine", { label: "mine" }), key("k-gone")],
    hosts: [host("h1", { identityFileId: "k-mine" }), host("h3", { identityFileId: "k-gone", authMethod: "key" }), host("h-own", { group: "Private", identityFileId: "k-gone" })],
  });
  const outgoing = selectProjectSlice(data, { groupPath: "Freedom" }, A2D_FREEDOM.members);
  const references = findCrossSpaceReferences(outgoing, data, A2D_FREEDOM, { removedIds: { keys: ["k-gone"] } });
  const byId = (next: TeamSyncLocalData, id: string) => next.hosts.find((item) => item.id === id)!;
  const added = resolveForeignReferences(data, A2D_FREEDOM, references, { action: "addToProject" }, { projects: [A2D_FREEDOM] });
  assert.equal(added.status, "ok");
  const left = added as Extract<typeof added, { status: "ok" }>;
  assert.deepEqual(left.addMembers.keys.includes("k-gone"), false, "never listed");
  assert.equal(left.data.keys.some((item) => item.privateKey === "PRIVATE-k-gone" && item.id !== "k-gone"), false, "never copied");
  assert.equal(byId(left.data, "h3").identityFileId, "k-gone", "left as it is: the next check asks again");
  assert.notEqual(byId(left.data, "h1").identityFileId, "k-mine", "the addable one is added");
  const both = resolveForeignReferences(data, A2D_FREEDOM, references, { action: "addToProject", unlinkRemoved: true }, { projects: [A2D_FREEDOM] });
  assert.equal(both.status, "ok");
  const next = (both as Extract<typeof both, { status: "ok" }>).data;
  assert.equal(byId(next, "h3").identityFileId, undefined, "the removed key's reference is removed");
  assert.equal(byId(next, "h1").identityFileId, byId(left.data, "h1").identityFileId);
  assert.equal(byId(next, "h-own").identityFileId, "k-gone", "a personal host is never touched");
  assert.equal(next.keys.some((item) => item.privateKey === "PRIVATE-k-gone" && item.id !== "k-gone"), false);
  assert.deepEqual((both as Extract<typeof both, { status: "ok" }>).addMembers.keys.includes("k-gone"), false);
});

// ---------------------------------------------------------------------------
// A3b fix r3 (verification of A3b): a removed id brought along by what is added
// ---------------------------------------------------------------------------

import { removedIdResolver } from "./projectSpaces.ts";

/** k-gone was removed in the project; here it is personal (a restore), and so is what uses it. */
function a3bR3Vault(extra: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData {
  return a2dVault({
    keys: [key("k-team"), key("k-mine", { label: "mine" }), key("k-gone")],
    identities: [identity("i-team", { keyId: "k-team" }), identity("i-gone", { keyId: "k-gone" }), identity("i-mine", { keyId: "k-mine" })],
    proxyProfiles: [proxy("p-gone", { config: { type: "socks5", host: "127.0.0.1", port: 1080, identityId: "i-gone" } })],
    ...extra,
  });
}
const A3B_R3_REMOVED = { keys: ["k-gone"] };
const a3bR3Removed = (kind: string, id: string) => removedIdResolver(A3B_R3_REMOVED)(kind as "keys", id) !== null;
const A3B_R3_KEY_COPY = projectCopyId("team", "k-gone", projectItemHash("keys", key("k-gone")));

test("A3b fix r3 removedIdResolver (3.13 п. 7–8, 7.3): a removed id stands for itself, and its automatic personal copy stands for it too", () => {
  const resolve = removedIdResolver(A3B_R3_REMOVED);
  assert.equal(resolve("keys", "k-gone"), "k-gone");
  assert.equal(resolve("keys", copyId("personal", "k-gone")), "k-gone", "the personal copy the removal left carries the removed secret");
  assert.equal(resolve("keys", "k-mine"), null);
  assert.equal(resolve("identities", "k-gone"), null, "per kind");
  assert.equal(removedIdResolver(null)("keys", "k-gone"), null);
  assert.equal(removedIdResolver({})("keys", copyId("personal", "k-gone")), null);
});

test("A3b fix r3 removedCopiesOfAdd (3.13 п. 7, 3.6 п. 6, 3.5): a source whose id was removed is never copied again — as the key of an identity, through a proxy profile, as a copy that is here, as a copy another device made, or as its personal copy", () => {
  const data = a3bR3Vault();
  // The key of a personal identity: the identity's plan copies the removed key under a new id.
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "identities", id: "i-gone" }, [A3B_FREEDOM], a3bR3Removed),
    [{ kind: "keys", id: A3B_R3_KEY_COPY, sourceId: "k-gone", removedId: "k-gone" }]);
  // A proxy profile brings its identity, and that one its key.
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "proxyProfiles", id: "p-gone" }, [A3B_FREEDOM], a3bR3Removed),
    [{ kind: "keys", id: A3B_R3_KEY_COPY, sourceId: "k-gone", removedId: "k-gone" }]);
  // The key itself (the round and the guard check it first; the plan says it too).
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "keys", id: "k-gone" }, [A3B_FREEDOM], a3bR3Removed),
    [{ kind: "keys", id: A3B_R3_KEY_COPY, sourceId: "k-gone", removedId: "k-gone" }]);
  // A key the project does not remove: nothing.
  assert.deepEqual(removedCopiesOfAdd(data, A3B_FREEDOM, { kind: "identities", id: "i-mine" }, [A3B_FREEDOM], a3bR3Removed), []);
  // The copy with the computed id is here already (another device of yours made it), not listed: listing it shares the removed secret.
  const withCopy = a3bR3Vault({ keys: [...data.keys, key("k-gone", { id: A3B_R3_KEY_COPY })] });
  assert.deepEqual(removedCopiesOfAdd(withCopy, A3B_FREEDOM, { kind: "identities", id: "i-gone" }, [A3B_FREEDOM], a3bR3Removed),
    [{ kind: "keys", id: A3B_R3_KEY_COPY, sourceId: "k-gone", removedId: "k-gone" }]);
  // An identity that uses that copy (a copy another device made for this project): the copy stands for the removed key.
  const onCopy = a3bR3Vault({
    keys: withCopy.keys,
    identities: [...(data.identities ?? []), identity("i-on-copy", { keyId: A3B_R3_KEY_COPY })],
  });
  assert.deepEqual(removedCopiesOfAdd(onCopy, A3B_FREEDOM, { kind: "identities", id: "i-on-copy" }, [A3B_FREEDOM], a3bR3Removed)
    .map((entry) => [entry.kind, entry.sourceId, entry.removedId]), [["keys", A3B_R3_KEY_COPY, "k-gone"]]);
  // The identity's copy is here too, and lists the key copy along with it (adopted dependencies).
  const identityCopy = projectCopyId("team", "i-gone", projectItemHash("identities", identity("i-gone", { keyId: "k-gone" })));
  const adopted = a3bR3Vault({
    keys: withCopy.keys,
    identities: [...(data.identities ?? []), identity("i-gone", { id: identityCopy, keyId: A3B_R3_KEY_COPY })],
  });
  assert.deepEqual(removedCopiesOfAdd(adopted, A3B_FREEDOM, { kind: "identities", id: "i-gone" }, [A3B_FREEDOM], a3bR3Removed)
    .map((entry) => [entry.kind, entry.id, entry.removedId]), [["keys", A3B_R3_KEY_COPY, "k-gone"]]);
  // The automatic personal copy of the removed key (a host moved out of the project before the removal).
  const personal = copyId("personal", "k-gone");
  const withPersonal = a3bR3Vault({
    keys: [key("k-team"), key("k-gone", { id: personal })],
    identities: [identity("i-team", { keyId: "k-team" }), identity("i-gone", { keyId: personal })],
  });
  assert.deepEqual(removedCopiesOfAdd(withPersonal, A3B_FREEDOM, { kind: "keys", id: personal }, [A3B_FREEDOM], a3bR3Removed)
    .map((entry) => [entry.kind, entry.sourceId, entry.removedId]), [["keys", personal, personal]]);
  assert.deepEqual(removedCopiesOfAdd(withPersonal, A3B_FREEDOM, { kind: "identities", id: "i-gone" }, [A3B_FREEDOM], a3bR3Removed)
    .map((entry) => [entry.kind, entry.sourceId, entry.removedId]), [["keys", personal, personal]]);
});

test("A3b fix r3 findCrossSpaceReferences (3.13 п. 7, 3.6 п. 6, R4-11): a project host on a personal identity or proxy profile that brings a removed key, on a copy of it another device made, or on its personal copy → only «Снять ссылку», named", () => {
  const personal = copyId("personal", "k-gone");
  const data = a3bR3Vault({
    keys: [key("k-team"), key("k-mine", { label: "mine" }), key("k-gone"), key("k-gone", { id: A3B_R3_KEY_COPY }), key("k-gone", { id: personal })],
    hosts: [
      host("h-id", { identityId: "i-gone", authMethod: "key" }),
      host("h-proxy", { proxyProfileId: "p-gone" }),
      host("h-copy", { identityFileId: A3B_R3_KEY_COPY, authMethod: "key" }),
      host("h-personal", { identityFileId: personal, authMethod: "key" }),
      host("h-mine", { identityId: "i-mine", authMethod: "key" }),
    ],
  });
  const outgoing = selectProjectSlice(data, { groupPath: "Freedom" }, A3B_FREEDOM.members);
  const rows = (references: ReturnType<typeof findCrossSpaceReferences>) =>
    references.foreign.map((reference) => [reference.sourceId, reference.targetId, reference.actions, reference.removed, reference.removedVia]);
  const references = findCrossSpaceReferences(outgoing, data, A3B_FREEDOM, { removedIds: A3B_R3_REMOVED });
  assert.deepEqual(rows(references), [
    ["h-id", "i-gone", ["unlink"], true, "k-gone"],
    ["h-proxy", "p-gone", ["unlink"], true, "k-gone"],
    ["h-copy", A3B_R3_KEY_COPY, ["unlink"], true, undefined],
    ["h-personal", personal, ["unlink"], true, undefined],
    ["h-mine", "i-mine", ["addToProject", "unlink"], false, undefined],
  ]);
  assert.deepEqual(references.recognizedCopies, [], "a copy of a removed key is never simply listed");
  // Without the removal record: as before.
  const plain = findCrossSpaceReferences(outgoing, data, A3B_FREEDOM);
  assert.deepEqual(plain.foreign.map((reference) => [reference.targetId, reference.removed]),
    [["i-gone", false], ["p-gone", false], [personal, false], ["i-mine", false]]);
  assert.deepEqual(plain.recognizedCopies.map((reference) => [reference.targetId, reference.copyOf]), [[A3B_R3_KEY_COPY, "k-gone"]]);
});

test("A3b fix r3 resolveForeignReferences (3.13, 3.6 п. 6): even with references computed before the removal was known, «Добавить в проект» never takes a plan that brings a removed key; the reference stays to be asked again", () => {
  const data = a3bR3Vault({
    keys: [key("k-team"), key("k-mine", { label: "mine" }), key("k-gone"), key("k-gone", { id: A3B_R3_KEY_COPY })],
    hosts: [
      host("h-id", { identityId: "i-gone", authMethod: "key" }),
      host("h-copy", { identityFileId: A3B_R3_KEY_COPY, authMethod: "key" }),
      host("h-mine", { identityId: "i-mine", authMethod: "key" }),
    ],
  });
  const outgoing = selectProjectSlice(data, { groupPath: "Freedom" }, A3B_FREEDOM.members);
  const stale = findCrossSpaceReferences(outgoing, data, A3B_FREEDOM);
  const result = resolveForeignReferences(data, A3B_FREEDOM, stale, { action: "addToProject" }, { projects: [A3B_FREEDOM], removedIds: A3B_R3_REMOVED });
  assert.equal(result.status, "ok");
  const ok = result as Extract<typeof result, { status: "ok" }>;
  const listed = [...ok.addMembers.keys, ...ok.addMembers.identities];
  assert.equal(listed.includes(A3B_R3_KEY_COPY), false, "the removed key's copy is never listed");
  assert.equal(listed.some((id) => ok.data.keys.find((item) => item.id === id)?.privateKey === "PRIVATE-k-gone"), false);
  assert.equal(ok.data.keys.filter((item) => item.privateKey === "PRIVATE-k-gone").length, 2, "no new copy of it");
  const byId = (id: string) => ok.data.hosts.find((item) => item.id === id);
  assert.equal(byId("h-id")?.identityId, "i-gone", "left as it is: the next check asks again");
  assert.equal(byId("h-copy")?.identityFileId, A3B_R3_KEY_COPY);
  assert.notEqual(byId("h-mine")?.identityId, "i-mine", "the addable one is added");
  // Without the removal record the same answer adds them all (as before).
  const before = resolveForeignReferences(data, A3B_FREEDOM, stale, { action: "addToProject" }, { projects: [A3B_FREEDOM] });
  assert.equal(before.status, "ok");
  assert.ok((before as Extract<typeof before, { status: "ok" }>).addMembers.keys.includes(A3B_R3_KEY_COPY));
});

test("RDP/VNC identityId links on hosts and groupConfigs participate in cross-space guards, splitPersonalUses, unlinkItemReferences, and removal cascade", () => {
  const freedom = space("team", "Freedom", { identities: ["i-proj-rdp", "i-proj-vnc"] });
  const data = vault({
    hosts: [
      host("h-proj", {
        group: "Freedom",
        rdpConfig: { enabled: true, port: 3389, identityId: "i-pers-rdp" },
        vncConfig: { enabled: true, port: 5901, identityId: "i-pers-vnc" },
      }),
      host("h-pers", {
        group: "Private",
        rdpConfig: { enabled: true, port: 3390, identityId: "i-proj-rdp" },
        vncConfig: { enabled: true, port: 5902, identityId: "i-proj-vnc" },
      }),
    ],
    groupConfigs: [
      groupConfig("Freedom/win", {
        rdpConfig: { enabled: true, port: 3389, identityId: "i-pers-rdp" },
        vncConfig: { enabled: true, port: 5900, identityId: "i-pers-vnc" },
      }),
      groupConfig("Private/win", {
        rdpConfig: { enabled: true, port: 3391, identityId: "i-proj-rdp" },
        vncConfig: { enabled: true, port: 5903, identityId: "i-proj-vnc" },
      }),
    ],
    identities: [
      identity("i-proj-rdp", { label: "Proj RDP", password: "p1" }),
      identity("i-proj-vnc", { label: "Proj VNC", password: "p2" }),
      identity("i-pers-rdp", { label: "Pers RDP", password: "p3" }),
      identity("i-pers-vnc", { label: "Pers VNC", password: "p4" }),
    ],
  });

  // 1. Assigned foreign references & agent check catch personal RDP/VNC identities on project host & groupConfig.
  const hostForeign = findAssignedForeignReferences(data.hosts[0], "hosts", "team", data, [freedom]);
  assert.deepEqual(hostForeign.map((r) => `${r.field}:${r.targetId}`), [
    "rdpConfig.identityId:i-pers-rdp",
    "vncConfig.identityId:i-pers-vnc",
  ]);
  const groupForeign = findAssignedForeignReferences(data.groupConfigs![0], "groupConfigs", "team", data, [freedom]);
  assert.deepEqual(groupForeign.map((r) => `${r.field}:${r.targetId}`), [
    "rdpConfig.identityId:i-pers-rdp",
    "vncConfig.identityId:i-pers-vnc",
  ]);
  assert.equal(checkAgentCrossSpaceReferences(data.hosts[0], "hosts", data, [freedom]).ok, false);
  assert.equal(checkAgentCrossSpaceReferences(data.groupConfigs![0], "groupConfigs", data, [freedom]).ok, false);

  // 2. splitPersonalUses rewrites personal host & groupConfig RDP/VNC identityId to personal copies.
  const split = splitPersonalUses(data, [freedom]);
  assert.equal(split.changed, true);
  assert.equal(split.switched, 4);
  const persHost = split.data.hosts.find((h) => h.id === "h-pers")!;
  assert.equal(persHost.rdpConfig?.identityId, copyId("personal", "i-proj-rdp"));
  assert.equal(persHost.rdpConfig?.port, 3390);
  assert.equal(persHost.vncConfig?.identityId, copyId("personal", "i-proj-vnc"));
  assert.equal(persHost.vncConfig?.port, 5902);
  const persGroup = split.data.groupConfigs!.find((g) => g.path === "Private/win")!;
  assert.equal(persGroup.rdpConfig?.identityId, copyId("personal", "i-proj-rdp"));
  assert.equal(persGroup.vncConfig?.identityId, copyId("personal", "i-proj-vnc"));

  // 3. unlinkItemReferences removes rdpConfig.identityId / vncConfig.identityId while preserving sibling fields.
  const unlinkedHost = unlinkItemReferences(data.hosts[0], "hosts", [
    { kind: "identities", id: "i-pers-rdp" },
    { kind: "identities", id: "i-pers-vnc" },
  ]);
  assert.equal(unlinkedHost.rdpConfig?.identityId, undefined);
  assert.equal(unlinkedHost.rdpConfig?.port, 3389);
  assert.equal(unlinkedHost.vncConfig?.identityId, undefined);
  assert.equal(unlinkedHost.vncConfig?.port, 5901);

  // 4. removeProjectItems cascades removal of project RDP/VNC identities out of project hosts & groupConfigs.
  const projectOnlyData = vault({
    hosts: [
      host("h-proj-rdp", {
        group: "Freedom",
        rdpConfig: { enabled: true, port: 3389, identityId: "i-proj-rdp" },
        vncConfig: { enabled: true, port: 5901, identityId: "i-proj-vnc" },
      }),
    ],
    groupConfigs: [
      groupConfig("Freedom/win", {
        rdpConfig: { enabled: true, port: 3389, identityId: "i-proj-rdp" },
        vncConfig: { enabled: true, port: 5900, identityId: "i-proj-vnc" },
      }),
    ],
    identities: [
      identity("i-proj-rdp", { label: "Proj RDP", password: "p1" }),
      identity("i-proj-vnc", { label: "Proj VNC", password: "p2" }),
    ],
  });
  const removed = removeProjectItems(projectOnlyData, freedom, [freedom], [
    { kind: "identities", id: "i-proj-rdp" },
    { kind: "identities", id: "i-proj-vnc" },
  ]);
  assert.deepEqual(removed.unlinked.hosts.map((u) => u.id), ["h-proj-rdp"]);
  assert.deepEqual(removed.unlinked.groupConfigs, ["Freedom/win"]);
  assert.equal(removed.data.hosts[0].rdpConfig?.identityId, undefined);
  assert.equal(removed.data.hosts[0].vncConfig?.identityId, undefined);
  assert.equal(removed.data.groupConfigs![0].rdpConfig?.identityId, undefined);
  assert.equal(removed.data.groupConfigs![0].vncConfig?.identityId, undefined);
});
