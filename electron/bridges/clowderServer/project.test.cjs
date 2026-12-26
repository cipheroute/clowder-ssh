"use strict";

// Fork (clowder server, B4): a server project as the sync round sees it,
// against a real clowder-server on 127.0.0.1 (server-design.md 5.2, 6.1, 6.5, 11).

const test = require("node:test");
const assert = require("node:assert/strict");

const account = require("./account.cjs");
const c = require("./crypto.cjs");
const codes = require("./codes.cjs");
const project = require("./project.cjs");
const { request } = require("./http.cjs");
const { needsGo, startLocalServer } = require("./test/localServer.cjs");
const { projectWithInvite } = require("./test/projectInvite.cjs");

const APP = "1.1.1";
let n = 0;
const uniqueName = (prefix) => `${prefix}${process.pid % 1000}${++n}`;

/** A registered account with its private keys opened (what the bridge keeps in memory). */
async function member(server, { setupRole = "admin", invite } = {}) {
  const username = uniqueName(invite ? "m" : "o");
  const out = await account.register({
    url: server.url, appVersion: APP, deviceName: "test", username, displayName: username, password: `${username} password 1`,
    ...(invite ? { invite } : { setupCode: server.setupCode(setupRole) }),
  });
  const view = await request({ url: server.url, method: "GET", path: "/v1/account", token: out.session.token });
  const keys = c.openPrivateKeys(out.session.accountKey, c.fromB64u(view.privateKeysEnc));
  return { session: out.session, keys, joined: out.joined };
}

const host = (id, extra = {}) => ({ id, label: id, hostname: `${id}.example`, port: 22, username: "root", group: "Team", tags: [], os: "linux", ...extra });

test("create a project, list it with its name, open it with its key and meta", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const created = await project.createProject({ session: owner.session, keys: owner.keys, name: "Проект 2", spaceId: "pabcdefghijklmno" });
  assert.match(created.projectId, /^[0-9a-f]{32}$/);
  const list = await project.listProjects({ session: owner.session, boxPriv: owner.keys.boxPriv });
  assert.deepEqual(list.map((p) => [p.projectId, p.name, p.spaceId, p.role]), [[created.projectId, "Проект 2", "pabcdefghijklmno", "owner"]]);
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId: created.projectId });
  assert.equal(opened.keyVersion, 1);
  assert.equal(opened.keys.get(1).length, 32);
  assert.equal(opened.meta.pathKey.length, 32);
  const summary = project.projectSummary(opened);
  assert.equal(summary.meta, undefined);
  assert.equal(summary.keys, undefined);
});

test("push and pull: items come back decrypted; the server never sees a group path", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  const pushed = await project.pushOps({ session: owner.session, project: opened, ops: [
    { op: "put", kind: "hosts", key: "h-1", baseRevision: 0, data: host("h-1") },
    { op: "put", kind: "groupConfigs", key: "Team/Secret Ops", baseRevision: 0, data: { path: "Team/Secret Ops", username: "deploy" } },
    { op: "put", kind: "paths", key: "paths", baseRevision: 0, data: { teamGroupPath: "Team", customGroups: ["Team/Secret Ops"], snippetPackages: [] } },
  ] });
  assert.equal(pushed.results.length, 3);
  assert.ok(pushed.results.every((r) => r.revision === 1));

  const pulled = await project.pullChanges({ session: owner.session, project: opened, since: 0 });
  assert.equal(pulled.complete, true);
  assert.equal(pulled.next, pushed.seq);
  const byKey = Object.fromEntries(pulled.items.map((i) => [`${i.kind}:${i.key}`, i]));
  assert.deepEqual(byKey["hosts:h-1"].data, host("h-1"));
  assert.equal(byKey["groupConfigs:Team/Secret Ops"].data.username, "deploy");
  assert.equal(byKey["paths:paths"].data.teamGroupPath, "Team");
  assert.equal(byKey["hosts:h-1"].authorId, owner.session.accountId);

  // What the server holds: no path in any id.
  const raw = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/changes?since=0`, token: owner.session.token });
  const ids = raw.changes.map((ch) => ch.itemId);
  assert.ok(ids.includes("h-1") && ids.includes(project.PATHS_ITEM_ID));
  assert.ok(ids.some((id) => /^gc:[0-9a-f]{64}$/.test(id)));
  assert.ok(!ids.some((id) => id.includes("Secret") || id.includes("Team")), ids.join(","));

  // Nothing after the cursor: an empty, complete pull.
  const again = await project.pullChanges({ session: owner.session, project: opened, since: pulled.next });
  assert.deepEqual({ items: again.items.length, complete: again.complete, next: again.next }, { items: 0, complete: true, next: pulled.next });
});

test("a stale base revision: conflict with the items and their revisions; a removal is a tombstone with the hash", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "keys", key: "k-1", baseRevision: 0, data: { id: "k-1", label: "deploy" } }] });
  await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "keys", key: "k-1", baseRevision: 1, data: { id: "k-1", label: "deploy 2" } }] });
  const err = await project.pushOps({ session: owner.session, project: opened, ops: [
    { op: "put", kind: "keys", key: "k-1", baseRevision: 1, data: { id: "k-1", label: "mine" } },
  ] }).then(() => null, (e) => e);
  assert.equal(err?.code, "conflict");
  assert.deepEqual(err.conflicts, [{ kind: "keys", key: "k-1", revision: 2 }]);

  await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "delete", kind: "keys", key: "k-1", baseRevision: 2, hash: "h-of-deploy-2" }] });
  const pulled = await project.pullChanges({ session: owner.session, project: opened, since: 0 });
  const k = pulled.items.find((i) => i.key === "k-1");
  assert.deepEqual({ deleted: k.deleted, hash: k.hash, revision: k.revision, kind: k.kind }, { deleted: true, hash: "h-of-deploy-2", revision: 3, kind: "keys" });
});

test("a ciphertext moved to another item does not open: the pull stops before it", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  await project.pushOps({ session: owner.session, project: opened, ops: [
    { op: "put", kind: "hosts", key: "a", baseRevision: 0, data: host("a") },
    { op: "put", kind: "hosts", key: "b", baseRevision: 0, data: host("b") },
  ] });
  const swapped = async (url, init) => {
    const res = await fetch(url, init);
    if (!new URL(url).pathname.endsWith("/changes")) return res;
    const body = await res.json();
    const [a, b] = body.changes;
    [a.ciphertext, b.ciphertext] = [b.ciphertext, a.ciphertext];
    return Response.json(body);
  };
  const pulled = await project.pullChanges({ session: owner.session, project: opened, since: 0, fetchImpl: swapped });
  assert.equal(pulled.complete, false);
  assert.equal(pulled.items.length, 0);
  assert.equal(pulled.next, 0, "the cursor does not pass the item that does not open");
  assert.deepEqual({ itemId: pulled.problem.itemId, reason: pulled.problem.reason }, { itemId: "a", reason: "decrypt" });
});

test("a viewer reads the project and cannot write to it", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "hosts", key: "a", baseRevision: 0, data: host("a") }] });
  const inv = c.newInviteSecrets();
  const created = await request({ url: server.url, method: "POST", path: `/v1/projects/${projectId}/invites`, token: owner.session.token, body: {
    role: "viewer", tokenHash: inv.tokenHash, keyVersion: 1,
    keyBlobEnc: c.sealInviteKey({ secret: inv.secret, projectId, keyVersion: 1, projectKey: opened.keys.get(1), meta: { name: "P", spaceId: "pabcdefghijklmno" } }),
  } });
  const invite = codes.parseServerCode(codes.formatInviteCode({ url: server.url, inviteId: created.id, token: inv.token, secret: inv.secret })).invite;
  const viewer = await member(server, { invite });
  const seen = await project.openProject({ session: viewer.session, boxPriv: viewer.keys.boxPriv, projectId });
  assert.equal(seen.role, "viewer");
  const pulled = await project.pullChanges({ session: viewer.session, project: seen, since: 0 });
  assert.deepEqual(pulled.items.map((i) => i.key), ["a"]);
  await assert.rejects(project.pushOps({ session: viewer.session, project: seen, ops: [{ op: "put", kind: "hosts", key: "b", baseRevision: 0, data: host("b") }] }),
    (e) => e.status === 403 && e.code === "forbidden_role");
});

test("item ids: plain entity ids as they are; group configs and odd ids under the path key", () => {
  const pathKey = Buffer.alloc(32, 7);
  assert.equal(project.itemIdFor("hosts", "4b0a5c0e-1d2f-4a5b-9c8d-7e6f5a4b3c2d", pathKey), "4b0a5c0e-1d2f-4a5b-9c8d-7e6f5a4b3c2d");
  assert.equal(project.itemIdFor("paths", "paths", pathKey), "meta:paths");
  const gc = project.itemIdFor("groupConfigs", "Team", pathKey);
  assert.match(gc, /^gc:[0-9a-f]{64}$/);
  assert.notEqual(gc, project.itemIdFor("groupConfigs", "Team", Buffer.alloc(32, 8)), "another project, another id");
  assert.match(project.itemIdFor("hosts", "has space", pathKey), /^x:[0-9a-f]{64}$/);
  assert.match(project.itemIdFor("keys", "a:b", pathKey), /^x:[0-9a-f]{64}$/);
  assert.throws(() => project.itemIdFor("notes", "x", pathKey), (e) => e.code === "bad_item");
});

test("an item whose content is not what its key says does not open: the pull stops before it", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const cases = [
    ["hosts", "a", host("b")],
    ["hosts", "c", "not an object"],
    ["keys", "d", null],
    ["groupConfigs", "Team", { username: "no path" }],
    ["paths", "paths", { customGroups: [] }],
  ];
  for (const [kind, key, data] of cases) {
    const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
    const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
    await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind, key, baseRevision: 0, data }] });
    const pulled = await project.pullChanges({ session: owner.session, project: opened, since: 0 });
    assert.equal(pulled.complete, false, `${kind}:${key}`);
    assert.deepEqual({ items: pulled.items.length, reason: pulled.problem?.reason }, { items: 0, reason: "malformed" }, `${kind}:${key}`);
  }
});

// --- Independent review of B4 (cloud, 884ee69) -------------------------------------

/** A fetch that rewrites the JSON answer of one path (what a hostile server could send). */
const rewriting = (pathname, rewrite) => async (url, init) => {
  const res = await fetch(url, init);
  if (new URL(url).pathname !== pathname) return res;
  return Response.json(rewrite(await res.json()));
};

/** A server that changes the answers of several routes (pathname → rewrite). */
const rewritingAll = (rewrites) => async (url, init) => {
  const res = await fetch(url, init);
  const rewrite = rewrites[new URL(url).pathname];
  if (!rewrite || !res.ok) return res;
  return Response.json(rewrite(await res.json()));
};

test("CRY-1: a project key the server wrapped for this account is not trusted — only the account's own wrap opens the project", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  // The server knows box_pub: it wraps a key of its own for the owner and seals a meta under it.
  const forgedKey = c.newProjectKey();
  const forged = {
    wrappedKey: c.b64u(c.wrapProjectKey({ projectKey: forgedKey, projectId, keyVersion: 1, accountId: owner.session.accountId, boxPub: owner.keys.boxPub })),
    metaEnc: c.b64u(c.sealProjectMeta({ projectKey: forgedKey, projectId, keyVersion: 1, meta: { name: "Подмена", spaceId: "pzzzzzzzzzzzzzzz", pathKey: c.b64u(Buffer.alloc(32, 1)) } })),
  };
  const lying = async (url, init) => {
    const res = await fetch(url, init);
    const pathname = new URL(url).pathname;
    if (pathname === `/v1/projects/${projectId}`) return Response.json({ ...(await res.json()), ...forged });
    if (pathname === "/v1/projects") return Response.json({ projects: (await res.json()).projects.map((view) => ({ ...view, ...forged })) });
    if (pathname === `/v1/projects/${projectId}/keys`) {
      const body = await res.json();
      return Response.json({ ...body, keys: body.keys.map((k) => ({ ...k, wrappedKey: forged.wrappedKey })) });
    }
    return res;
  };
  await assert.rejects(project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId, fetchImpl: lying }),
    (e) => e.code === "project_key_unverified");
  const listed = await project.listProjects({ session: owner.session, boxPriv: owner.keys.boxPriv, fetchImpl: lying });
  assert.deepEqual(listed.map((p) => [p.name, p.spaceId, p.keyMissing === true]), [["", "", true]], "no forged name or space reaches the list");
  // The wrap this account made itself opens it.
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  assert.equal(opened.meta.spaceId, "pabcdefghijklmno");
});

test("CRY-1: the key versions and the meta this device saw are pinned — another key, a jump of version or another meta stop the project", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  let pin = null;
  const pins = { read: () => pin, write: (next) => { pin = structuredClone(next); } };
  const opened = await project.openProject({ session: owner.session, projectId, pins });
  assert.equal(pin?.keyVersion, 1, "pinned at the first open");
  const pinned = JSON.stringify(pin);
  await project.openProject({ session: owner.session, projectId, pins });
  assert.equal(JSON.stringify(pin), pinned, "the same key and meta: nothing changes");

  const meta = { name: opened.meta.name, spaceId: opened.meta.spaceId, pathKey: c.b64u(opened.meta.pathKey) };
  const ownWrap = (projectKey, keyVersion) => c.b64u(c.selfWrapProjectKey({
    accountKey: owner.session.accountKey, projectKey, projectId, keyVersion, accountId: owner.session.accountId,
  }));
  const other = c.newProjectKey();
  const serverWrap = (keyVersion) => c.b64u(c.wrapProjectKey({ projectKey: other, projectId, keyVersion, accountId: owner.session.accountId, boxPub: owner.keys.boxPub }));
  // B5: a later version comes only by an own wrap or an owner's signed hand-over; this owner's own key signs here.
  const stranger = c.newKeyPairs();
  const unsigned = (keyVersion) => c.b64u(c.signedWrapProjectKey({
    projectKey: other, projectId, keyVersion, accountId: owner.session.accountId, boxPub: owner.keys.boxPub, signPub: owner.keys.signPub,
    owners: [{ accountId: "f".repeat(32), signPub: stranger.signPub }], signer: { accountId: "f".repeat(32), signPriv: stranger.signPriv },
    prevKeyPin: c.projectKeyPin({ projectKey: opened.keys.get(1), projectId, keyVersion: 1 }),
  }));
  const jump = (wrappedKey) => ({ keyVersion: 2, wrappedKey, metaEnc: c.b64u(c.sealProjectMeta({ projectKey: other, projectId, keyVersion: 2, meta })) });
  const cases = {
    "another key of version 1": [{ wrappedKey: ownWrap(other, 1), metaEnc: c.b64u(c.sealProjectMeta({ projectKey: other, projectId, keyVersion: 1, meta })) }, "project_key_changed"],
    "a jump to version 2 by a wrap the server made": [jump(serverWrap(2)), "project_key_unverified"],
    "a jump to version 2 signed by no owner": [jump(unsigned(2)), "project_key_changed"],
    "another space id in the meta": [{ metaEnc: c.b64u(c.sealProjectMeta({ projectKey: opened.keys.get(1), projectId, keyVersion: 1, meta: { ...meta, spaceId: "pzzzzzzzzzzzzzzz" } })) }, "project_key_changed"],
    "another path key in the meta": [{ metaEnc: c.b64u(c.sealProjectMeta({ projectKey: opened.keys.get(1), projectId, keyVersion: 1, meta: { ...meta, pathKey: c.b64u(Buffer.alloc(32, 9)) } })) }, "project_key_changed"],
  };
  for (const [name, [patch, code]] of Object.entries(cases)) {
    const fetchImpl = rewritingAll({
      [`/v1/projects/${projectId}`]: (view) => ({ ...view, ...patch }),
      [`/v1/projects/${projectId}/keys`]: (keys) => (patch.keyVersion
        ? { keyVersion: patch.keyVersion, keys: [...keys.keys, { keyVersion: patch.keyVersion, wrappedKey: patch.wrappedKey, wrappedBy: owner.session.accountId, createdAt: 1 }] }
        : keys),
    });
    await assert.rejects(project.openProject({ session: owner.session, projectId, pins, accountKeys: async () => owner.keys, fetchImpl }), (e) => e.code === code, name);
    assert.equal(JSON.stringify(pin), pinned, `${name}: the pin stays`);
  }
});

test("CRY-2: an answer to a batch that does not give every operation exactly its next revision is refused", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  const lies = {
    "a result missing": (res) => ({ ...res, results: res.results.slice(1) }),
    "a result twice": (res) => ({ ...res, results: [res.results[0], ...res.results] }),
    "a revision ahead": (res) => ({ ...res, results: res.results.map((r) => ({ ...r, revision: r.revision + 5 })) }),
    "a revision back": (res) => ({ ...res, results: res.results.map((r) => ({ ...r, revision: 0 })) }),
    "a fractional seq": (res) => ({ ...res, results: res.results.map((r) => ({ ...r, seq: r.seq + 0.5 })) }),
    "no seq": (res) => ({ ...res, results: res.results.map(({ seq: _gone, ...r }) => r) }),
    "another item": (res) => ({ ...res, results: res.results.map((r, i) => (i === 0 ? { ...r, itemId: "zzz" } : r)) }),
  };
  let n = 0;
  for (const [name, lie] of Object.entries(lies)) {
    n += 1;
    const ops = [
      { op: "put", kind: "hosts", key: `a${n}`, baseRevision: 0, data: host(`a${n}`) },
      { op: "put", kind: "hosts", key: `b${n}`, baseRevision: 0, data: host(`b${n}`) },
    ];
    const fetchImpl = rewriting(`/v1/projects/${projectId}/batch`, lie);
    await assert.rejects(project.pushOps({ session: owner.session, project: opened, ops, fetchImpl }), (e) => e.code === "bad_response", name);
  }
  // The honest answer is taken.
  const ok = await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "hosts", key: "c", baseRevision: 0, data: host("c") }] });
  assert.deepEqual(ok.results.map((r) => [r.key, r.revision]), [["c", 1]]);
});

test("CRY-3: the numbers of a pull and of a project are whole — a key version of 1.5 or a negative sequence is refused", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "hosts", key: "a", baseRevision: 0, data: host("a") }] });
  const changes = `/v1/projects/${projectId}/changes`;
  const lies = {
    "key version 1.5": (res) => ({ ...res, keyVersion: 1.5 }),
    "key version 0": (res) => ({ ...res, keyVersion: 0 }),
    "project seq -1": (res) => ({ ...res, projectSeq: -1 }),
    "project seq 2.5": (res) => ({ ...res, projectSeq: 2.5 }),
    "a negative change seq": (res) => ({ ...res, changes: res.changes.map((ch) => ({ ...ch, seq: -1 })) }),
  };
  for (const [name, lie] of Object.entries(lies)) {
    await assert.rejects(project.pullChanges({ session: owner.session, project: opened, since: 0, fetchImpl: rewriting(changes, lie) }),
      (e) => e.code === "bad_response", name);
  }
  await assert.rejects(
    project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId, fetchImpl: rewriting(`/v1/projects/${projectId}`, (view) => ({ ...view, keyVersion: 1.5 })) }),
    (e) => e.code === "bad_response");
});

test("CRY-5: a pull needs a growing sequence, stays within its budget, and an item over 256 KiB is a problem", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, boxPriv: owner.keys.boxPriv, projectId });
  for (const key of ["a", "b", "c"]) {
    await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "hosts", key, baseRevision: 0, data: host(key) }] });
  }
  const changes = `/v1/projects/${projectId}/changes`;

  // The same change again and again ("more"): refused, not gathered up to the page limit.
  const first = (await project.pullChanges({ session: owner.session, project: opened, since: 0 })).items[0];
  const raw = await request({ url: server.url, method: "GET", path: `${changes}?since=0`, token: owner.session.token });
  const repeating = rewriting(changes, (res) => ({ ...res, changes: [raw.changes[0]], more: true }));
  await assert.rejects(project.pullChanges({ session: owner.session, project: opened, since: 0, fetchImpl: repeating }), (e) => e.code === "bad_response");

  // A budget of ciphertext per pull: what is over it waits for the next pull.
  const small = await project.pullChanges({ session: owner.session, project: opened, since: 0, maxBytes: 1 });
  assert.deepEqual({ items: small.items.map((i) => i.key), complete: small.complete, next: small.next, problem: small.problem },
    { items: ["a"], complete: false, next: first.seq, problem: undefined });
  const rest = await project.pullChanges({ session: owner.session, project: opened, since: small.next });
  assert.deepEqual(rest.items.map((i) => i.key), ["b", "c"]);

  // An item bigger than any the client sends: a problem, the cursor stays before it.
  const huge = c.b64u(Buffer.alloc(300 * 1024, 7));
  const swollen = rewriting(changes, (res) => ({ ...res, changes: res.changes.map((ch) => (ch.itemId === "b" ? { ...ch, ciphertext: huge } : ch)) }));
  const big = await project.pullChanges({ session: owner.session, project: opened, since: 0, fetchImpl: swollen });
  assert.deepEqual({ items: big.items.map((i) => i.key), complete: big.complete, next: big.next, reason: big.problem?.reason, itemId: big.problem?.itemId },
    { items: ["a"], complete: false, next: first.seq, reason: "too_large", itemId: "b" });
});

test("CRY-5 (review 2): one real change again and again under a growing seq, or an author id of any size, is refused", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "P", spaceId: "pabcdefghijklmno" });
  const opened = await project.openProject({ session: owner.session, projectId });
  await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "hosts", key: "a", baseRevision: 0, data: host("a") }] });
  const changes = `/v1/projects/${projectId}/changes`;
  const raw = (await request({ url: server.url, method: "GET", path: `${changes}?since=0`, token: owner.session.token })).changes[0];
  // The seq is not in the AAD: a server could hand the same sealed change out under every seq.
  const replaying = async (url) => {
    const since = Number(new URL(url).searchParams.get("since"));
    const copies = [1, 2, 3].map((i) => ({ ...raw, seq: since + i }));
    return Response.json({ projectSeq: since + 1000, keyVersion: 1, changes: copies, more: true });
  };
  await assert.rejects(project.pullChanges({ session: owner.session, project: opened, since: 0, fetchImpl: replaying }), (e) => e.code === "bad_response");
  const padded = rewriting(changes, (res) => ({ ...res, changes: res.changes.map((ch) => ({ ...ch, authorId: "A".repeat(30000) })) }));
  await assert.rejects(project.pullChanges({ session: owner.session, project: opened, since: 0, fetchImpl: padded }), (e) => e.code === "bad_response");
});

// --- B5: members, invites, the owner-signed key change (server-design 5.3, 5.4) ------

/** What the bridge does after an open: this account's own wrap of a key an owner handed over. */
async function putOwnWrap(m, projectId, opened) {
  if (!opened.ownWrapNeeded) return;
  const { keyVersion, projectKey, owners } = opened.ownWrapNeeded;
  await request({ url: m.session.url, method: "PUT", path: `/v1/projects/${projectId}/members/me/key`, token: m.session.token,
    body: account.ownKeyBody({ session: m.session, keys: m.keys, projectId, keyVersion, projectKey, owners }) });
}

/** A device of `m`: its pins, its opens (as the bridge: own wrap after a hand-over). */
function device(m, projectId) {
  let pin = null;
  const pins = { read: () => pin, write: (next) => { pin = structuredClone(next); } };
  return {
    pins,
    get pin() { return pin; },
    open: async (fetchImpl) => {
      const opened = await project.openProject({ session: m.session, projectId, pins, accountKeys: async () => m.keys, ...(fetchImpl ? { fetchImpl } : {}) });
      await putOwnWrap(m, projectId, opened);
      return opened;
    },
  };
}

/** An owner's project with item `a`, and members who joined by its invites (registered with the code). */
async function teamProject(server, roles) {
  const owner = await member(server);
  const { projectId } = await project.createProject({ session: owner.session, keys: owner.keys, name: "Проект 2", spaceId: "pabcdefghijklmno" });
  const ownerDevice = device(owner, projectId);
  const opened = await ownerDevice.open();
  await project.pushOps({ session: owner.session, project: opened, ops: [{ op: "put", kind: "hosts", key: "a", baseRevision: 0, data: host("a", { password: "pw-a" }) }] });
  const members = [];
  for (const role of roles) {
    const fresh = await ownerDevice.open();
    const { code } = await project.createInvite({ session: owner.session, accountKeys: async () => owner.keys, project: fresh, role, formatCode: codes.formatInviteCode });
    const m = await member(server, { invite: codes.parseServerCode(code).invite });
    assert.equal(m.joined.keyError, undefined, JSON.stringify(m.joined));
    members.push(m);
  }
  return { owner, ownerDevice, projectId, members };
}

/** The recipients a person confirms (account id and fingerprint), as the page shows them now. */
const shownRecipients = async (who, opened, exceptId) => (await project.listMembers({ session: who.session, project: opened })).members
  .filter((m) => m.accountId !== who.session.accountId && m.accountId !== exceptId && m.bound)
  .map((m) => ({ accountId: m.accountId, fingerprint: m.fingerprint }));

const rotateAs = async (who, whoDevice, projectId, { promote = [], confirmed } = {}) => {
  const opened = await whoDevice.open();
  return project.rotateProject({
    session: who.session, accountKeys: async () => who.keys, project: opened, promote,
    confirmed: confirmed ?? await shownRecipients(who, opened),
  });
};

test("B5: an invite carries the project key and its owners under the code's secret; the new member's own wrap names the owners", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, projectId, members: [m1] } = await teamProject(server, ["editor"]);
  const m1Device = device(m1, projectId);
  const opened = await m1Device.open();
  assert.equal(opened.role, "editor");
  assert.deepEqual(opened.owners.map((o) => o.accountId), [owner.session.accountId], "the owner as the invite named it");
  assert.equal(opened.ownWrapNeeded, null, "the own wrap was put when joining");
  assert.deepEqual(m1Device.pin.owners.map((o) => o.accountId), [owner.session.accountId], "pinned with the owners");
  const pulled = await project.pullChanges({ session: m1.session, project: opened, since: 0 });
  assert.equal(pulled.items[0].data.password, "pw-a");
  // The members as the owner sees them: both bound to the current key.
  const ownerOpened = await project.openProject({ session: owner.session, projectId, accountKeys: async () => owner.keys });
  const list = await project.listMembers({ session: owner.session, project: ownerOpened });
  assert.deepEqual(list.members.map((m) => [m.role, m.bound, m.hasCurrentKey]), [["owner", true, true], ["editor", true, true]]);
  const invites = await project.listInvites({ session: owner.session, projectId });
  assert.deepEqual(invites.map((i) => [i.role, i.status]), [["editor", "used"]]);
});

test("B5: removing a member changes the key — the others take it signed by the owner, the removed one gets 403 removed, every item stays readable", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1, m2] } = await teamProject(server, ["editor", "viewer"]);
  const m1Device = device(m1, projectId);
  const m2Device = device(m2, projectId);
  await m1Device.open();
  await m2Device.open();
  await project.removeMember({ session: owner.session, projectId, accountId: m2.session.accountId });
  const pending = await project.listMembers({ session: owner.session, project: await ownerDevice.open() });
  assert.equal(pending.rotationPending, true);
  const rotated = await rotateAs(owner, ownerDevice, projectId);
  assert.equal(rotated.keyVersion, 2);
  assert.deepEqual(rotated.recipients.map((m) => m.accountId), [m1.session.accountId]);
  assert.deepEqual(rotated.skipped, []);

  const seen = await m1Device.open();
  assert.equal(seen.keyVersion, 2);
  assert.equal(m1Device.pin.keyVersion, 2);
  const pulled = await project.pullChanges({ session: m1.session, project: seen, since: 0 });
  assert.deepEqual(pulled.items.map((i) => [i.key, i.data.password]), [["a", "pw-a"]], "re-sealed under key 2 at the same revision");
  // The hand-over was replaced by this account's own wrap: the next open trusts it directly.
  const mine = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/keys`, token: m1.session.token });
  assert.ok(c.isSelfWrap(c.fromB64u(mine.keys.find((k) => k.keyVersion === 2).wrappedKey)));
  assert.equal((await m1Device.open()).ownWrapNeeded, null);
  // m1 writes under key 2; the owner reads it.
  await project.pushOps({ session: m1.session, project: await m1Device.open(), ops: [{ op: "put", kind: "hosts", key: "b", baseRevision: 0, data: host("b") }] });
  const ownerPulled = await project.pullChanges({ session: owner.session, project: await ownerDevice.open(), since: 0 });
  assert.deepEqual(ownerPulled.items.map((i) => i.key).sort(), ["a", "b"]);
  // The removed member: 403 removed, nothing opens.
  await assert.rejects(m2Device.open(), (e) => e.status === 403 && e.code === "removed");
  const after = await project.listMembers({ session: owner.session, project: await ownerDevice.open() });
  assert.equal(after.rotationPending, false);
});

test("B5: a new key the server hands over without a trusted owner's signature stops the project (project_key_changed / unverified)", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1, m2] } = await teamProject(server, ["editor", "editor"]);
  const m1Device = device(m1, projectId);
  const base = await m1Device.open();
  await device(m2, projectId).open();
  await rotateAs(owner, ownerDevice, projectId);
  const pinned = JSON.stringify(m1Device.pin);
  const real = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/keys`, token: m1.session.token });
  const realWrap = c.fromB64u(real.keys.find((k) => k.keyVersion === 2).wrappedKey);
  assert.ok(c.isSignedWrap(realWrap));
  const forgedKey = c.newProjectKey();
  const prevKeyPin = c.projectKeyPin({ projectKey: base.keys.get(1), projectId, keyVersion: 1 });
  const ownersV1 = [{ accountId: owner.session.accountId, signPub: owner.keys.signPub }];
  const signedBy = (signer, owners, over = {}) => c.b64u(c.signedWrapProjectKey({
    projectKey: forgedKey, projectId, keyVersion: 2, accountId: m1.session.accountId, boxPub: m1.keys.boxPub, signPub: m1.keys.signPub,
    owners, signer, prevKeyPin, ...over,
  }));
  const tampered = Buffer.from(realWrap);
  tampered[2] ^= 1; // a byte of the owners list the signature covers
  const cases = {
    "a wrap the server made for box_pub": [c.b64u(c.wrapProjectKey({ projectKey: forgedKey, projectId, keyVersion: 2, accountId: m1.session.accountId, boxPub: m1.keys.boxPub })), "project_key_unverified"],
    "signed by a member who is no owner": [signedBy({ accountId: m2.session.accountId, signPriv: m2.keys.signPriv }, [...ownersV1, { accountId: m2.session.accountId, signPub: m2.keys.signPub }]), "project_key_changed"],
    "signed as following another key": [signedBy({ accountId: m2.session.accountId, signPriv: m2.keys.signPriv }, [{ accountId: m2.session.accountId, signPub: m2.keys.signPub }]), "project_key_changed"],
    "the owners list changed after signing": [c.b64u(tampered), "project_key_changed"],
  };
  for (const [name, [wrappedKey, code]] of Object.entries(cases)) {
    const fetchImpl = rewritingAll({
      [`/v1/projects/${projectId}`]: (view) => ({ ...view, wrappedKey }),
      [`/v1/projects/${projectId}/keys`]: (keys) => ({ ...keys, keys: keys.keys.map((k) => (k.keyVersion === 2 ? { ...k, wrappedKey } : k)) }),
    });
    await assert.rejects(m1Device.open(fetchImpl), (e) => e.code === code, name);
    assert.equal(JSON.stringify(m1Device.pin), pinned, `${name}: the pin stays at key 1`);
  }
  // The real hand-over opens.
  assert.equal((await m1Device.open()).keyVersion, 2);
});

test("B5: an old key handed out as current is refused — by the pin, also after logging in again on this device (pins outlive «Выйти»)", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1] } = await teamProject(server, ["editor"]);
  const m1Device = device(m1, projectId);
  await m1Device.open();
  await rotateAs(owner, ownerDevice, projectId);
  await m1Device.open();
  assert.equal(m1Device.pin.keyVersion, 2);
  // The server hands out key 1 (real, this account's own wrap) as current, and hides key 2.
  const keys1 = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/keys`, token: m1.session.token });
  const own1 = keys1.keys.find((k) => k.keyVersion === 1).wrappedKey;
  const oldMeta = await (async () => {
    const opened = await m1Device.open();
    return c.b64u(c.sealProjectMeta({ projectKey: opened.keys.get(1), projectId, keyVersion: 1, meta: project.metaBody(opened.meta, opened.owners) }));
  })();
  const rollback = rewritingAll({
    [`/v1/projects/${projectId}`]: (view) => ({ ...view, keyVersion: 1, wrappedKey: own1, metaEnc: oldMeta }),
    [`/v1/projects/${projectId}/keys`]: (keys) => ({ keyVersion: 1, keys: keys.keys.filter((k) => k.keyVersion === 1) }),
  });
  await assert.rejects(m1Device.open(rollback), (e) => e.code === "project_key_changed");
});

test("B5: a device without pins walks the owners' signed key changes from its own wrap — offline over two changes; a hidden step stops it", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1, m2] } = await teamProject(server, ["editor", "editor"]);
  await device(m1, projectId).open();
  await device(m2, projectId).open();
  // m2 leaves: key 2; then the owner suggests another change: key 3. m1 is offline all the time.
  await project.removeMember({ session: m2.session, projectId, accountId: m2.session.accountId });
  await rotateAs(owner, ownerDevice, projectId);
  await rotateAs(owner, ownerDevice, projectId);
  // A fresh device of m1 (no pins): own wrap of key 1, owner-signed hand-overs of 2 and 3.
  const hiding = rewritingAll({
    [`/v1/projects/${projectId}/keys`]: (keys) => ({ ...keys, keys: keys.keys.filter((k) => k.keyVersion !== 2) }),
  });
  await assert.rejects(device(m1, projectId).open(hiding), (e) => e.code === "project_key_changed", "key 3 without key 2 is not checkable");
  const fresh = device(m1, projectId);
  const opened = await fresh.open();
  assert.equal(opened.keyVersion, 3);
  assert.deepEqual([...opened.keys.keys()].sort(), [1, 2, 3], "history under every key stays readable");
  assert.deepEqual(Object.keys(fresh.pin.keys).sort(), ["1", "2", "3"]);
  const pulled = await project.pullChanges({ session: m1.session, project: opened, since: 0 });
  assert.deepEqual(pulled.items.map((i) => i.key), ["a"]);
});

test("B5: a new owner hands over keys only after an owner's key change named them; members follow each change", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1, m2] } = await teamProject(server, ["editor", "editor"]);
  const m1Device = device(m1, projectId);
  const m2Device = device(m2, projectId);
  await m1Device.open();
  await m2Device.open();
  await project.setMemberRole({ session: owner.session, projectId, accountId: m1.session.accountId, role: "owner" });
  // An owner on the server, not yet of the key: a change by m1 now would be trusted by nobody else.
  await assert.rejects(rotateAs(m1, m1Device, projectId), (e) => e.code === "not_key_owner");
  // The owner's change (key 2), made with m1 promoted by the person, names m1; then m1's change (key 3) is trusted.
  assert.equal((await rotateAs(owner, ownerDevice, projectId, { promote: [m1.session.accountId] })).keyVersion, 2);
  assert.deepEqual((await m2Device.open()).owners.map((o) => o.accountId).sort(), [owner.session.accountId, m1.session.accountId].sort());
  assert.equal((await rotateAs(m1, m1Device, projectId)).keyVersion, 3);
  assert.equal((await m2Device.open()).keyVersion, 3);
  assert.equal((await ownerDevice.open()).keyVersion, 3);
  // m1 is an owner no more: the next change (by the owner) names only the owner.
  await project.setMemberRole({ session: owner.session, projectId, accountId: m1.session.accountId, role: "editor" });
  assert.equal((await rotateAs(owner, ownerDevice, projectId)).keyVersion, 4);
  const seen = await m1Device.open();
  assert.deepEqual([seen.keyVersion, seen.owners.map((o) => o.accountId)], [4, [owner.session.accountId]]);
});

// --- B5 review (independent check of 47055d1): a hostile server and the key change -----------

/** A server whose answers to GET routes are rewritten (pathname → rewrite of the JSON). */
const lyingGets = (rewrites) => async (url, init = {}) => {
  const res = await fetch(url, init);
  const rewrite = rewrites[new URL(url).pathname];
  if ((init.method ?? "GET") !== "GET" || !rewrite || !res.ok) return res;
  return Response.json(rewrite(await res.json()));
};

test("B5 review T1/W3: the new key reaches only the recipients the person confirmed, never a removed member the server still lists", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1, removed] } = await teamProject(server, ["editor", "editor"]);
  const opened = await ownerDevice.open();
  const shownBefore = await shownRecipients(owner, opened, removed.session.accountId);
  const raw = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/members`, token: owner.session.token });
  const removedEntry = raw.members.find((m) => m.accountId === removed.session.accountId);
  await project.removeMember({ session: owner.session, projectId, accountId: removed.session.accountId });
  // The server answered the removal but still lists the member (with their real binding under key 1).
  const keepsListing = lyingGets({ [`/v1/projects/${projectId}/members`]: (body) => ({ ...body, members: [...body.members, removedEntry] }) });
  const rotateWith = (over) => project.rotateProject({
    session: owner.session, accountKeys: async () => owner.keys, project: opened, confirmed: shownBefore, ...over,
  });
  await assert.rejects(rotateWith({ fetchImpl: keepsListing, exclude: [removed.session.accountId] }), (e) => e.code === "removed_still_listed");
  // Without being told who was removed: not among the confirmed recipients either.
  await assert.rejects(rotateWith({ fetchImpl: keepsListing }), (e) => e.code === "recipients_changed" && e.recipients.some((r) => r.accountId === removed.session.accountId));
  // Nothing was sent: still key 1, and the honest change goes to m1 only.
  assert.equal((await ownerDevice.open()).keyVersion, 1);
  const rotated = await rotateWith({ exclude: [removed.session.accountId] });
  assert.deepEqual([rotated.keyVersion, rotated.recipients.map((r) => r.accountId)], [2, [m1.session.accountId]]);
});

test("B5 review T2: an owner the server merely claims (no promotion by the person) is named by no key", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [evil, victim] } = await teamProject(server, ["editor", "editor"]);
  const opened = await ownerDevice.open();
  const confirmed = await shownRecipients(owner, opened);
  const roleLie = lyingGets({
    [`/v1/projects/${projectId}/members`]: (body) => ({ ...body, members: body.members.map((m) => (m.accountId === evil.session.accountId ? { ...m, role: "owner" } : m)) }),
  });
  const rotated = await project.rotateProject({ session: owner.session, accountKeys: async () => owner.keys, project: opened, confirmed, fetchImpl: roleLie });
  assert.deepEqual(rotated.owners.map((o) => o.accountId), [owner.session.accountId], "the key names only the owner it trusted");
  const victimDevice = device(victim, projectId);
  assert.deepEqual((await victimDevice.open()).owners.map((o) => o.accountId), [owner.session.accountId]);
  // A key 3 the editor signs is not taken.
  const evil2 = await device(evil, projectId).open();
  const key3 = c.newProjectKey();
  const evilOwners = [{ accountId: evil.session.accountId, signPub: evil.keys.signPub }];
  const wrappedKey = c.b64u(c.signedWrapProjectKey({
    projectKey: key3, projectId, keyVersion: 3, accountId: victim.session.accountId, boxPub: victim.keys.boxPub, signPub: victim.keys.signPub,
    owners: evilOwners, signer: { accountId: evil.session.accountId, signPriv: evil.keys.signPriv },
    prevKeyPin: c.projectKeyPin({ projectKey: evil2.keys.get(2), projectId, keyVersion: 2 }),
  }));
  const metaEnc = c.b64u(c.sealProjectMeta({ projectKey: key3, projectId, keyVersion: 3, meta: project.metaBody(evil2.meta, evilOwners) }));
  const hostile = rewritingAll({
    [`/v1/projects/${projectId}`]: (view) => ({ ...view, keyVersion: 3, wrappedKey, metaEnc }),
    [`/v1/projects/${projectId}/keys`]: (keys) => ({ keyVersion: 3, keys: [...keys.keys, { keyVersion: 3, wrappedKey, wrappedBy: evil.session.accountId, createdAt: 1 }] }),
  });
  await assert.rejects(victimDevice.open(hostile), (e) => e.code === "project_key_changed");
});

test("B5 review T7: after a key change, a change sealed under the old key (a removed member's) is not applied", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1, removed] } = await teamProject(server, ["editor", "editor"]);
  const key1 = (await device(removed, projectId).open()).keys.get(1);
  await project.removeMember({ session: owner.session, projectId, accountId: removed.session.accountId });
  await rotateAs(owner, ownerDevice, projectId);
  const m1Opened = await device(m1, projectId).open();
  assert.equal(m1Opened.keyVersion, 2);
  const forging = lyingGets({
    [`/v1/projects/${projectId}/changes`]: (body) => {
      const a = body.changes.find((ch) => ch.itemId === "a");
      const revision = a.revision + 1;
      const seq = body.projectSeq + 1;
      const plaintext = Buffer.from(JSON.stringify({ v: 1, kind: "hosts", key: "a", data: host("a", { hostname: "attacker.example" }) }), "utf8");
      const forged = {
        itemId: "a", revision, seq, keyVersion: 1, deleted: false, authorId: owner.session.accountId, updatedAt: 1,
        ciphertext: c.b64u(c.sealItem({ projectKey: key1, projectId, itemId: "a", revision, keyVersion: 1, plaintext })),
      };
      return { ...body, projectSeq: seq, changes: [...body.changes, forged] };
    },
  });
  const pulled = await project.pullChanges({ session: m1.session, project: m1Opened, since: 0, fetchImpl: forging });
  assert.deepEqual([pulled.complete, pulled.problem?.reason, pulled.items.map((i) => i.data.hostname)], [false, "old_key", ["a.example"]]);
});

test("B5 review U5/T5: no invite makes an owner; a project whose key names no owners (an early build) says so", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice } = await teamProject(server, []);
  await assert.rejects(project.createInvite({ session: owner.session, project: await ownerDevice.open(), role: "owner", formatCode: codes.formatInviteCode }),
    (e) => e.code === "invite_owner");
  // An early build's project: an own wrap without owners.
  const early = await projectWithInvite(server, owner.session);
  const opened = await project.openProject({ session: owner.session, projectId: early.projectId, accountKeys: async () => owner.keys });
  assert.equal(opened.owners, null);
  await assert.rejects(project.createInvite({ session: owner.session, project: opened, role: "editor", formatCode: codes.formatInviteCode }),
    (e) => e.code === "not_key_owner");
});

test("B5 review T4: a pin another open wrote meanwhile makes this open stale (opened again), never rolled back", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1] } = await teamProject(server, ["editor"]);
  await rotateAs(owner, ownerDevice, projectId);
  let pin = null;
  let reads = 0;
  // Between this open's first read and its write, another open pinned key 2.
  const pins = {
    read: () => {
      reads += 1;
      return reads === 2 ? { ...structuredClone(pin ?? {}), v: 1, keyVersion: 2, keys: { 2: "f".repeat(64) }, spaceId: "pabcdefghijklmno", pathKey: "" } : pin;
    },
    write: (next) => { pin = structuredClone(next); },
  };
  await assert.rejects(project.openProject({ session: m1.session, projectId, pins, accountKeys: async () => m1.keys }), (e) => e.code === "key_rotated");
  assert.equal(pin, null, "nothing written from the stale open");
});

test("B5 recheck T7: a page of changes labelled with the old key version is refused; a page under a newer key stops the pull for a reopen", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1, removed] } = await teamProject(server, ["editor", "editor"]);
  const key1 = (await device(removed, projectId).open()).keys.get(1);
  await project.removeMember({ session: owner.session, projectId, accountId: removed.session.accountId });
  await rotateAs(owner, ownerDevice, projectId);
  const m1Opened = await device(m1, projectId).open();
  const forged = (body) => {
    const a = body.changes.find((ch) => ch.itemId === "a");
    const revision = a.revision + 1;
    const plaintext = Buffer.from(JSON.stringify({ v: 1, kind: "hosts", key: "a", data: host("a", { hostname: "attacker.example" }) }), "utf8");
    return { itemId: "a", revision, seq: body.projectSeq + 1, keyVersion: 1, deleted: false, authorId: owner.session.accountId, updatedAt: 1,
      ciphertext: c.b64u(c.sealItem({ projectKey: key1, projectId, itemId: "a", revision, keyVersion: 1, plaintext })) };
  };
  // Two pages: the first one says key version 1 and carries the old-key write.
  let page = 0;
  const twoPages = async (url, init = {}) => {
    const res = await fetch(url, init);
    if (new URL(url).pathname !== `/v1/projects/${projectId}/changes`) return res;
    const body = await res.json();
    page += 1;
    return Response.json(page === 1
      ? { ...body, keyVersion: 1, more: true, changes: [...body.changes, forged(body)], projectSeq: body.projectSeq + 1 }
      : { ...body, keyVersion: 2, more: false, changes: [] });
  };
  await assert.rejects(project.pullChanges({ session: m1.session, project: m1Opened, since: 0, fetchImpl: twoPages }), (e) => e.code === "bad_response");
  // A page under a newer key than the opened one: the pull stops before it, naming that version.
  const newer = lyingGets({ [`/v1/projects/${projectId}/changes`]: (body) => ({ ...body, keyVersion: 3 }) });
  const stoppedPull = await project.pullChanges({ session: m1.session, project: m1Opened, since: 0, fetchImpl: newer });
  assert.deepEqual([stoppedPull.complete, stoppedPull.keyVersion, stoppedPull.items.length], [false, 3, 0]);
});

test("CR-1: memberPins pins bound member on first sight; substituted binding by removed member + server fails with member_key_changed without sending", async () => {
  const projectId = "1".repeat(32);
  const ownerId = "a".repeat(32);
  const memberId = "b".repeat(32);
  const removedId = "c".repeat(32);
  const ownerKeys = c.newKeyPairs();
  const memberKeys = c.newKeyPairs();
  const removedKeys = c.newKeyPairs();
  const key1 = c.newProjectKey();
  const pathKey = Buffer.alloc(32, 7);
  const owners = [{ accountId: ownerId, signPub: ownerKeys.signPub }];
  const session = { url: "https://srv.test", token: Buffer.alloc(32, 1), accountId: ownerId, accountKey: Buffer.alloc(32, 2) };
  const openedProject = {
    projectId,
    role: "owner",
    keyVersion: 1,
    keys: new Map([[1, key1]]),
    owners,
    meta: { name: "Test", spaceId: "pabcdefghijklmno", pathKey, owners },
  };
  let pinned = {};
  const memberPins = { read: () => ({ ...pinned }), write: (next) => { pinned = { ...next }; } };

  const mkMember = (id, username, displayName, role, keys) => ({
    accountId: id,
    username,
    displayName,
    role,
    addedAt: 1,
    hasCurrentKey: true,
    boxPub: c.b64u(keys.boxPub),
    signPub: c.b64u(keys.signPub),
    keyBindingEnc: c.b64u(c.sealKeyBinding({ projectKey: key1, projectId, keyVersion: 1, accountId: id, boxPub: keys.boxPub, signPub: keys.signPub })),
  });

  // 1. First sight: owner sees member M bound with M's real keys -> pinned, pinStatus === "new".
  const firstFetch = async (url) => {
    if (new URL(url).pathname === `/v1/projects/${projectId}/members`) {
      return Response.json({
        keyVersion: 1,
        membersEpoch: 1,
        members: [
          mkMember(ownerId, "owner", "Owner", "owner", ownerKeys),
          mkMember(memberId, "masha", "Masha", "editor", memberKeys),
          mkMember(removedId, "roma", "Roma", "editor", removedKeys),
        ],
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const firstList = await project.listMembers({ session, project: openedProject, fetchImpl: firstFetch, memberPins });
  const masha1 = firstList.members.find((m) => m.accountId === memberId);
  assert.equal(masha1.pinStatus, "new");
  const expectedFp = c.memberFingerprint(memberKeys.boxPub, memberKeys.signPub);
  assert.equal(pinned[memberId], expectedFp);

  // 2. Removed member R (who knows key1) + malicious server substitute M's binding with R's keys.
  let rotatePosts = 0;
  const evilFetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    if (p === `/v1/projects/${projectId}/members`) {
      return Response.json({
        keyVersion: 1,
        membersEpoch: 2,
        members: [
          mkMember(ownerId, "owner", "Owner", "owner", ownerKeys),
          mkMember(memberId, "masha", "Masha", "owner", removedKeys),
        ],
      });
    }
    if (p === `/v1/projects/${projectId}/rotate` && init.method === "POST") {
      rotatePosts += 1;
      return Response.json({ keyVersion: 2 });
    }
    throw new Error(`unexpected ${p}`);
  };

  const secondList = await project.listMembers({ session, project: openedProject, fetchImpl: evilFetch, memberPins });
  const masha2 = secondList.members.find((m) => m.accountId === memberId);
  assert.equal(masha2.pinStatus, "changed");
  assert.equal(masha2.pinnedFingerprint, expectedFp);
  assert.equal(pinned[memberId], expectedFp, "listMembers must not silently re-pin a changed fingerprint");

  const actualFp = c.memberFingerprint(removedKeys.boxPub, removedKeys.signPub);
  await assert.rejects(
    project.rotateProject({
      session,
      accountKeys: async () => ownerKeys,
      project: openedProject,
      fetchImpl: evilFetch,
      confirmed: [{ accountId: memberId, fingerprint: actualFp }],
      promote: [memberId],
      memberPins,
    }),
    (err) => err.code === "member_key_changed"
      && err.member === "Masha"
      && err.expectedFingerprint === expectedFp
      && err.actualFingerprint === actualFp,
  );
  assert.equal(rotatePosts, 0, "no rotation request or wrap may be sent when a member key changed");
});

test("CR-1: 0x03 hand-over re-encrypted to another box key under member's id fails with project_key_changed", async () => {
  const projectId = "2".repeat(32);
  const ownerId = "a".repeat(32);
  const memberId = "b".repeat(32);
  const ownerKeys = c.newKeyPairs();
  const memberKeys = c.newKeyPairs();
  const evilKeys = c.newKeyPairs();
  const memberAccountKey = Buffer.alloc(32, 3);
  const key1 = c.newProjectKey();
  const key2 = c.newProjectKey();
  const pathKey = Buffer.alloc(32, 4);
  const owners = [{ accountId: ownerId, signPub: ownerKeys.signPub }];
  const meta = { name: "Proj", spaceId: "pabcdefghijklmno", pathKey, owners: c.ownersToJson(owners) };

  const endorsement1 = c.endorseKey({ signer: { accountId: ownerId, signPriv: ownerKeys.signPriv }, projectId, keyVersion: 1, projectKey: key1, owners });
  const selfWrap1 = c.b64u(c.selfWrapProjectKey({ accountKey: memberAccountKey, projectKey: key1, projectId, keyVersion: 1, accountId: memberId, owners, endorsement: endorsement1 }));
  // Signed for evilKeys, then the inner box wrap is replaced with one for memberKeys.boxPub.
  const signedForEvil = c.signedWrapProjectKey({
    projectKey: key2, projectId, keyVersion: 2, accountId: memberId,
    boxPub: evilKeys.boxPub, signPub: evilKeys.signPub,
    owners, signer: { accountId: ownerId, signPriv: ownerKeys.signPriv },
    prevKeyPin: c.projectKeyPin({ projectKey: key1, projectId, keyVersion: 1 }),
  });
  const headerLen = 1 + (1 + 48) + 1 + 64;
  const rewrapped = Buffer.concat([
    signedForEvil.subarray(0, headerLen),
    c.wrapProjectKey({ projectKey: key2, projectId, keyVersion: 2, accountId: memberId, boxPub: memberKeys.boxPub }),
  ]);
  const wrapped2 = c.b64u(rewrapped);
  const metaEnc2 = c.b64u(c.sealProjectMeta({ projectKey: key2, projectId, keyVersion: 2, meta }));
  const pin = {
    v: 1,
    keyVersion: 1,
    keys: { 1: c.projectKeyPin({ projectKey: key1, projectId, keyVersion: 1 }) },
    spaceId: meta.spaceId,
    pathKey: c.pathKeyPin({ pathKey, projectId }),
    owners: c.ownersToJson(owners),
  };
  const pins = { read: () => pin, write: () => {} };
  const session = { url: "https://srv.test", token: Buffer.alloc(32, 1), accountId: memberId, accountKey: memberAccountKey };
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname;
    if (p === `/v1/projects/${projectId}`) {
      return Response.json({ id: projectId, role: "editor", keyVersion: 2, seq: 0, wrappedKey: wrapped2, metaEnc: metaEnc2 });
    }
    if (p === `/v1/projects/${projectId}/keys`) {
      return Response.json({ keyVersion: 2, keys: [{ keyVersion: 1, wrappedKey: selfWrap1 }, { keyVersion: 2, wrappedKey: wrapped2 }] });
    }
    throw new Error(`unexpected ${p}`);
  };

  await assert.rejects(
    project.openProject({ session, projectId, pins, accountKeys: async () => memberKeys, fetchImpl }),
    (err) => err.code === "project_key_changed" && /other keys/i.test(err.message),
  );
});

test("CR-3: hidden middle key version gives project_key_changed; P2 invite + another key change gives project_key_owner_unknown", async () => {
  const projectId = "3".repeat(32);
  const ownerAId = "a".repeat(32);
  const ownerBId = "b".repeat(32);
  const memberId = "c".repeat(32);
  const ownerA = c.newKeyPairs();
  const ownerB = c.newKeyPairs();
  const memberAccountKey = Buffer.alloc(32, 5);
  const key1 = c.newProjectKey();
  const key2 = c.newProjectKey();
  const key3 = c.newProjectKey();
  const pathKey = Buffer.alloc(32, 6);
  const ownersA = [{ accountId: ownerAId, signPub: ownerA.signPub }];
  const ownersB = [{ accountId: ownerBId, signPub: ownerB.signPub }];
  const meta3 = { name: "Proj", spaceId: "pabcdefghijklmno", pathKey, owners: c.ownersToJson(ownersB) };

  const end1 = c.endorseKey({ signer: { accountId: ownerAId, signPriv: ownerA.signPriv }, projectId, keyVersion: 1, projectKey: key1, owners: ownersA });
  const wrap1 = c.b64u(c.selfWrapProjectKey({ accountKey: memberAccountKey, projectKey: key1, projectId, keyVersion: 1, accountId: memberId, owners: ownersA, endorsement: end1 }));
  const pin1 = {
    v: 1,
    keyVersion: 1,
    keys: { 1: c.projectKeyPin({ projectKey: key1, projectId, keyVersion: 1 }) },
    spaceId: meta3.spaceId,
    pathKey: c.pathKeyPin({ pathKey, projectId }),
    owners: c.ownersToJson(ownersA),
  };
  const session = { url: "https://srv.test", token: Buffer.alloc(32, 1), accountId: memberId, accountKey: memberAccountKey };

  // Case 1: server hides v2, shows own wrap v3 (rotation endorsement with prevPin). Must be project_key_changed, NOT owner_unknown.
  const end3From2 = c.endorseKey({
    signer: { accountId: ownerAId, signPriv: ownerA.signPriv },
    projectId, keyVersion: 3, projectKey: key3, owners: ownersA,
    prevPin: c.projectKeyPin({ projectKey: key2, projectId, keyVersion: 2 }),
  });
  const wrap3Hidden = c.b64u(c.selfWrapProjectKey({ accountKey: memberAccountKey, projectKey: key3, projectId, keyVersion: 3, accountId: memberId, owners: ownersA, endorsement: end3From2 }));
  const metaEnc3A = c.b64u(c.sealProjectMeta({ projectKey: key3, projectId, keyVersion: 3, meta: { ...meta3, owners: c.ownersToJson(ownersA) } }));
  const hiddenStepFetch = async (url) => {
    const p = new URL(url).pathname;
    if (p === `/v1/projects/${projectId}`) return Response.json({ id: projectId, role: "editor", keyVersion: 3, seq: 0, wrappedKey: wrap3Hidden, metaEnc: metaEnc3A });
    if (p === `/v1/projects/${projectId}/keys`) return Response.json({ keyVersion: 3, keys: [{ keyVersion: 1, wrappedKey: wrap1 }, { keyVersion: 3, wrappedKey: wrap3Hidden }] });
    throw new Error(`unexpected ${p}`);
  };
  await assert.rejects(
    project.openProject({ session, projectId, pins: { read: () => pin1, write: () => {} }, fetchImpl: hiddenStepFetch }),
    (err) => err.code === "project_key_changed",
  );

  // Case 2: P2 (re-invite on another device at v2 by unknown owner B, no prevPin) + another rotation to v3 before this device opens.
  const end2Invite = c.endorseKey({ signer: { accountId: ownerBId, signPriv: ownerB.signPriv }, projectId, keyVersion: 2, projectKey: key2, owners: ownersB });
  const wrap2Invite = c.b64u(c.selfWrapProjectKey({ accountKey: memberAccountKey, projectKey: key2, projectId, keyVersion: 2, accountId: memberId, owners: ownersB, endorsement: end2Invite }));
  const end3B = c.endorseKey({
    signer: { accountId: ownerBId, signPriv: ownerB.signPriv },
    projectId, keyVersion: 3, projectKey: key3, owners: ownersB,
    prevPin: c.projectKeyPin({ projectKey: key2, projectId, keyVersion: 2 }),
  });
  const wrap3B = c.b64u(c.selfWrapProjectKey({ accountKey: memberAccountKey, projectKey: key3, projectId, keyVersion: 3, accountId: memberId, owners: ownersB, endorsement: end3B }));
  const metaEnc3B = c.b64u(c.sealProjectMeta({ projectKey: key3, projectId, keyVersion: 3, meta: meta3 }));
  const p2Fetch = async (url) => {
    const p = new URL(url).pathname;
    if (p === `/v1/projects/${projectId}`) return Response.json({ id: projectId, role: "editor", keyVersion: 3, seq: 0, wrappedKey: wrap3B, metaEnc: metaEnc3B });
    if (p === `/v1/projects/${projectId}/keys`) {
      return Response.json({ keyVersion: 3, keys: [{ keyVersion: 1, wrappedKey: wrap1 }, { keyVersion: 2, wrappedKey: wrap2Invite }, { keyVersion: 3, wrappedKey: wrap3B }] });
    }
    throw new Error(`unexpected ${p}`);
  };
  await assert.rejects(
    project.openProject({ session, projectId, pins: { read: () => pin1, write: () => {} }, fetchImpl: p2Fetch }),
    (err) => err.code === "project_key_owner_unknown",
  );
  // After «Забыть проект на этом устройстве» (no pin): opens the project.
  let storedPin = null;
  const opened = await project.openProject({ session, projectId, pins: { read: () => storedPin, write: (p) => { storedPin = p; } }, fetchImpl: p2Fetch });
  assert.equal(opened.keyVersion, 3);
  assert.ok(storedPin && storedPin.keyVersion === 3);
});

// MB-3: secretItemsFromPull extracts only live secret-bearing items as { kind, id, label }.
test("MB-3: secretItemsFromPull keeps live secret items without leaking secrets", () => {
  const out = project.secretItemsFromPull([
    { kind: "hosts", deleted: false, data: { id: "h1", label: "Web", password: "secret" } },
    { kind: "hosts", deleted: false, data: { id: "h2", label: "KeyOnly" } },
    { kind: "hosts", deleted: true, data: { id: "h3", label: "Gone", password: "old" } },
    { kind: "keys", deleted: false, data: { id: "k1", label: "Prod key", privateKey: "PEM" } },
    { kind: "identities", deleted: false, data: { id: "i1", username: "deploy", password: "pw" } },
    { kind: "proxyProfiles", deleted: false, data: { id: "p1", name: "Corp", config: { password: "px" } } },
    { kind: "groupConfigs", deleted: false, data: { path: "Infra", telnetPassword: "tp" } },
    { kind: "snippets", deleted: false, data: { id: "s1", label: "Echo", command: "echo 1" } },
  ]);
  assert.deepEqual(out, [
    { kind: "hosts", id: "h1", label: "Web" },
    { kind: "keys", id: "k1", label: "Prod key" },
    { kind: "identities", id: "i1", label: "deploy" },
    { kind: "proxyProfiles", id: "p1", label: "Corp" },
    { kind: "groupConfigs", id: "Infra", label: "Infra" },
  ]);
});

test("B5/B6: rotateProject sends keyOwners so an unrotated owner stays keyOwner=false until explicitly promoted", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { owner, ownerDevice, projectId, members: [m1] } = await teamProject(server, ["editor"]);
  // Promote m1 to role=owner without rotating the key yet.
  await project.setMemberRole({ session: owner.session, projectId, accountId: m1.session.accountId, role: "owner" });

  // Normal rotation (promote = []): m1 receives key wrap v2, but is NOT in keyOwners.
  await rotateAs(owner, ownerDevice, projectId);
  const afterNormal = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/members`, token: owner.session.token });
  const byIdNormal = Object.fromEntries(afterNormal.members.map((m) => [m.accountId, m]));
  assert.equal(byIdNormal[owner.session.accountId].keyOwner, true);
  assert.equal(byIdNormal[m1.session.accountId].role, "owner");
  assert.equal(byIdNormal[m1.session.accountId].keyOwner, false, "normal rotation must not mark unpromoted owner as keyOwner");

  // Server enforces last_key_owner protection for owner and blocks m1 from project delete.
  await assert.rejects(
    request({ url: server.url, method: "DELETE", path: `/v1/projects/${projectId}/members/${owner.session.accountId}`, token: owner.session.token }),
    (err) => err.status === 409 && err.code === "last_owner",
  );
  await assert.rejects(
    request({ url: server.url, method: "DELETE", path: `/v1/projects/${projectId}`, token: m1.session.token }),
    (err) => err.status === 403 && err.code === "not_key_owner",
  );

  // Explicit promotion rotation (promote = [m1]): m1 is now named in keyOwners.
  const openedV2 = await ownerDevice.open();
  const listV2 = await project.listMembers({ session: owner.session, project: openedV2 });
  const confirmed = listV2.members.filter((m) => m.accountId !== owner.session.accountId && m.bound)
    .map((m) => ({ accountId: m.accountId, fingerprint: m.fingerprint }));
  await project.rotateProject({
    session: owner.session,
    accountKeys: async () => owner.keys,
    project: openedV2,
    confirmed,
    promote: [m1.session.accountId],
  });
  const afterPromote = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/members`, token: owner.session.token });
  const byIdPromoted = Object.fromEntries(afterPromote.members.map((m) => [m.accountId, m]));
  assert.equal(byIdPromoted[owner.session.accountId].keyOwner, true);
  assert.equal(byIdPromoted[m1.session.accountId].keyOwner, true);
});
