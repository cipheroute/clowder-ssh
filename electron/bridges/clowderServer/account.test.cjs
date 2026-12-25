"use strict";

// Account flows of the server mode against a real clowder-server on
// 127.0.0.1 (server-design.md 5.1, 5.3, 5.5, 15).

const test = require("node:test");
const assert = require("node:assert/strict");
const nodeCrypto = require("node:crypto");

const account = require("./account.cjs");
const c = require("./crypto.cjs");
const { request } = require("./http.cjs");
const codes = require("./codes.cjs");
const { needsGo, startLocalServer } = require("./test/localServer.cjs");
const { projectWithInvite, projectInvite, rotateProject } = require("./test/projectInvite.cjs");

const APP = "1.1.1";
const base = (url) => ({ url, appVersion: APP, deviceName: "Clowder test" });
let n = 0;
const uniqueName = (prefix) => `${prefix}${process.pid % 1000}${++n}`;

async function owner(server, password = "owner password 1") {
  const out = await account.register({ ...base(server.url), username: uniqueName("owner"), displayName: "Владелец", password, setupCode: server.setupCode("admin") });
  return { ...out, password };
}

test("register with a setup code, then log in on another device: the same account key", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, recoveryCode, joined } = await owner(server);
  assert.equal(joined, null);
  assert.match(recoveryCode, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}-[A-Z2-7]{2}$/);
  assert.equal(session.serverRole, "admin");
  assert.equal(session.canCreateProjects, true);
  assert.equal(session.token.length, 32);
  assert.equal(session.accountKey.length, 32);
  assert.match(session.instanceId, /^[0-9a-f]{32}$/);

  const other = await account.login({ ...base(server.url), username: session.username, password: "owner password 1" });
  assert.deepEqual(other.session.accountKey, session.accountKey);
  assert.equal(other.session.accountId, session.accountId);
  assert.notEqual(other.session.sessionId, session.sessionId);

  await assert.rejects(account.login({ ...base(server.url), username: session.username, password: "owner password 2" }),
    (e) => e.code === "invalid_credentials");
  // A used setup code does not work twice.
  const code = server.setupCode("user");
  await account.register({ ...base(server.url), username: uniqueName("u"), displayName: "U", password: "pw pw pw pw 1", setupCode: code });
  await assert.rejects(account.register({ ...base(server.url), username: uniqueName("u"), displayName: "U", password: "pw pw pw pw 1", setupCode: code }),
    (e) => e.code === "code_invalid");
});

// A fetch that lets a test act as a hostile or broken server.
function tamper(rewrite) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(new URL(url).pathname);
    const res = await fetch(url, init);
    const out = await rewrite(new URL(url).pathname, res);
    return out || res;
  };
  return { fetchImpl, calls };
}

test("login does not trust the server: weak KDF, swapped keys, a broken account key", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, password } = await owner(server);
  const weak = tamper(async (path, res) => {
    if (path !== "/v1/auth/prelogin") return null;
    const body = await res.json();
    return Response.json({ ...body, kdf: { ...body.kdf, m: 1024 } });
  });
  await assert.rejects(account.login({ ...base(server.url), username: session.username, password, fetchImpl: weak.fetchImpl }),
    (e) => e.code === "kdf_profile");
  assert.ok(!weak.calls.includes("/v1/auth/login"), "no authHash is sent for a weakened profile");

  const swapped = tamper(async (path, res) => {
    if (path !== "/v1/auth/login") return null;
    const body = await res.json();
    body.account.boxPub = c.b64u(nodeCrypto.randomBytes(32));
    return Response.json(body);
  });
  await assert.rejects(account.login({ ...base(server.url), username: session.username, password, fetchImpl: swapped.fetchImpl }),
    (e) => e.code === "account_keys");

  const broken = tamper(async (path, res) => {
    if (path !== "/v1/auth/login") return null;
    const body = await res.json();
    const w = c.fromB64u(body.account.wrappedAccountKey);
    w[w.length - 1] ^= 1;
    body.account.wrappedAccountKey = c.b64u(w);
    return Response.json(body);
  });
  await assert.rejects(account.login({ ...base(server.url), username: session.username, password, fetchImpl: broken.fetchImpl }),
    (e) => e.code === "account_key");
});

test("forgotten password: the recovery code sets a new one, gives a new code, ends other sessions", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, recoveryCode } = await owner(server, "first password 1");
  const out = await account.recover({ ...base(server.url), username: session.username, recoveryCode: recoveryCode.toLowerCase(), newPassword: "second password 2" });
  assert.deepEqual(out.session.accountKey, session.accountKey);
  assert.notEqual(out.recoveryCode, recoveryCode);
  // The old session is over, the old password and the old code are void.
  await assert.rejects(account.listDevices({ session }), (e) => e.code === "unauthorized");
  await assert.rejects(account.login({ ...base(server.url), username: session.username, password: "first password 1" }), (e) => e.code === "invalid_credentials");
  await assert.rejects(account.recover({ ...base(server.url), username: session.username, recoveryCode, newPassword: "third password 3" }),
    (e) => e.code === "invalid_credentials");
  const again = await account.login({ ...base(server.url), username: session.username, password: "second password 2" });
  assert.deepEqual(again.session.accountKey, session.accountKey);
  // The new code works.
  await account.recover({ ...base(server.url), username: session.username, recoveryCode: out.recoveryCode, newPassword: "third password 3" });
  await assert.rejects(account.recover({ ...base(server.url), username: session.username, recoveryCode: "AAAA-AAAA", newPassword: "x" }),
    (e) => e.code === "recovery_code");
});

test("devices: list with the current one, end another (lost), log out", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, password } = await owner(server);
  const laptop = (await account.login({ ...base(server.url), deviceName: "Ноутбук", username: session.username, password })).session;
  const devices = await account.listDevices({ session });
  assert.equal(devices.length, 2);
  assert.equal(devices.find((d) => d.current).id, session.sessionId);
  assert.equal(devices.find((d) => !d.current).deviceName, "Ноутбук");
  await account.revokeDevice({ session, deviceId: laptop.sessionId, lost: true });
  await assert.rejects(account.listDevices({ session: laptop }), (e) => e.code === "unauthorized");
  await assert.rejects(account.revokeDevice({ session, deviceId: laptop.sessionId, lost: false }), (e) => e.code === "not_found");
  await account.logout({ session });
  await assert.rejects(account.listDevices({ session }), (e) => e.code === "unauthorized");
});

test("password change: needs the current password, may end other sessions", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, password } = await owner(server);
  const other = (await account.login({ ...base(server.url), username: session.username, password })).session;
  await assert.rejects(account.changePassword({ session, currentPassword: "not it at all", newPassword: "new password 22", revokeOtherSessions: true }),
    (e) => e.code === "invalid_credentials");
  await account.changePassword({ session, currentPassword: password, newPassword: "new password 22", revokeOtherSessions: true });
  await assert.rejects(account.listDevices({ session: other }), (e) => e.code === "unauthorized");
  assert.equal((await account.listDevices({ session })).length, 1);
  const again = await account.login({ ...base(server.url), username: session.username, password: "new password 22" });
  assert.deepEqual(again.session.accountKey, session.accountKey);
  await assert.rejects(account.login({ ...base(server.url), username: session.username, password }), (e) => e.code === "invalid_credentials");
});

test("register by an invite: one step, then the newcomer's own key wrap and binding are on the server", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const { projectId, projectKey, code } = await projectWithInvite(server, own, "editor");
  const parsed = codes.parseServerCode(code);
  const { session, joined, recoveryCode } = await account.register({ ...base(parsed.url), username: uniqueName("ivan"), displayName: "Иван", password: "ivan password 1", invite: parsed.invite });
  assert.ok(recoveryCode);
  assert.equal(session.serverRole, "user");
  assert.deepEqual(joined, { projectId, role: "editor", keyVersion: 1, meta: { name: "Проект 2", spaceId: "pabcdefghijklmno" }, invitedBy: own.accountId });

  // Ivan's wrap is his own (under his account key, B4 review CRY-1); his binding names his keys.
  const ivanKeys = c.openPrivateKeys(session.accountKey, c.fromB64u((await request({ url: server.url, method: "GET", path: "/v1/account", token: session.token })).privateKeysEnc));
  const mine = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/keys`, token: session.token });
  const wrap = mine.keys.find((k) => k.keyVersion === 1);
  assert.deepEqual(c.selfUnwrapProjectKey({ wrapped: c.fromB64u(wrap.wrappedKey), projectId, keyVersion: 1, accountId: session.accountId, accountKey: session.accountKey }), projectKey);
  const members = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/members`, token: own.token });
  const ivan = members.members.find((m) => m.accountId === session.accountId);
  const binding = c.openKeyBinding({ projectKey, projectId, keyVersion: 1, accountId: session.accountId, binding: c.fromB64u(ivan.keyBindingEnc) });
  assert.deepEqual(binding.boxPub, ivanKeys.boxPub);

  // The invite is single use.
  await assert.rejects(account.register({ ...base(parsed.url), username: uniqueName("petr"), displayName: "Пётр", password: "petr password 1", invite: parsed.invite }),
    (e) => e.status === 403);
});

// The server registers and joins in one transaction; that the key does not
// open shows only afterwards. The account exists then: its session and
// recovery code are kept, and the join says what went wrong.
test("an invite whose project key does not open: the account is kept, the join reports it", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const { projectId, code } = await projectWithInvite(server, own, "viewer");
  const parsed = codes.parseServerCode(code);
  const wrongSecret = { ...parsed.invite, secret: nodeCrypto.randomBytes(16) };
  const out = await account.register({ ...base(parsed.url), username: uniqueName("eve"), displayName: "Eve", password: "eve password 11", invite: wrongSecret });
  assert.ok(out.recoveryCode);
  assert.equal(out.session.token.length, 32);
  assert.deepEqual(out.joined, { projectId, role: "viewer", keyVersion: 1, invitedBy: own.accountId, keyError: "invite_key" });
  // No wrap was put for a key that did not open; the newcomer left the project.
  await assert.rejects(request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/keys`, token: out.session.token }),
    (e) => e.status === 403 || e.status === 404);
});

// The server took the registration but not our key wrap (503): the project
// key comes back for a later retry instead of being lost.
test("a key wrap the server did not take comes back as pending, not lost", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const { projectId, projectKey, code } = await projectWithInvite(server, own, "editor");
  const parsed = codes.parseServerCode(code);
  let puts = 0;
  const flaky = tamper(async (path) => {
    if (path.endsWith("/members/me/key")) {
      puts++;
      return Response.json({ error: "busy" }, { status: 503 });
    }
    return null;
  });
  const out = await account.register({ ...base(parsed.url), username: uniqueName("olga"), displayName: "Ольга", password: "olga password 1", invite: parsed.invite, fetchImpl: flaky.fetchImpl });
  assert.equal(puts, 3, "retried before giving up");
  assert.equal(out.joined.keyError, "key_upload");
  assert.deepEqual(out.joined.pendingKey, { projectId, keyVersion: 1, projectKey });
  assert.ok(out.recoveryCode);
});

// Review of B3: once the server has applied a registration or a recovery,
// nothing on this side may lose the recovery code (server-design.md 5.1, 5.5).
const lostAnswer = (wanted) => tamper(async (path) => {
  if (path !== wanted) return null;
  throw new TypeError("fetch failed");
});

test("register: a failure after the server created the account still hands over the recovery code", needsGo, async (t) => {
  const server = await startLocalServer(t);
  // The account view does not come: not fatal, the account comes back as
  // this device knows it (independent review, C1).
  const noView = tamper(async (path, res) => (path === "/v1/account" ? Response.json({ error: "busy" }, { status: 503 }) : res));
  const unverified = await account.register({ ...base(server.url), username: uniqueName("ada"), displayName: "Ада", password: "ada password 11", setupCode: server.setupCode("user"), fetchImpl: noView.fetchImpl });
  assert.equal(unverified.unverified, true);
  assert.ok(unverified.recoveryCode);
  assert.equal(unverified.session.serverRole, "user");
  // The view is a lie (other keys): the account exists, the code is applied.
  const lying = tamper(async (path, res) => {
    if (path !== "/v1/account") return null;
    const body = await res.json();
    return Response.json({ ...body, boxPub: c.b64u(nodeCrypto.randomBytes(32)) });
  });
  const username = uniqueName("anna");
  const err = await account.register({ ...base(server.url), username, displayName: "Анна", password: "anna password 1", setupCode: server.setupCode("user"), fetchImpl: lying.fetchImpl })
    .then(() => null, (e) => e);
  assert.ok(err, "the registration did not finish on this side");
  assert.equal(err.applied, "yes");
  assert.match(err.recoveryCode, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}-[A-Z2-7]{2}$/);
  const logged = await account.login({ ...base(server.url), username, password: "anna password 1" });
  assert.equal((await account.listDevices({ session: logged.session })).length, 1, "the half-made session was ended");
  await account.recover({ ...base(server.url), username, recoveryCode: err.recoveryCode, newPassword: "anna password 2" });

  // The answer to the registration itself is lost: maybe applied.
  const lost = lostAnswer("/v1/auth/register");
  const boris = uniqueName("boris");
  const maybe = await account.register({ ...base(server.url), username: boris, displayName: "Борис", password: "boris password 1", setupCode: server.setupCode("user"), fetchImpl: lost.fetchImpl })
    .then(() => null, (e) => e);
  assert.equal(maybe.code, "network");
  assert.equal(maybe.applied, "maybe");
  await account.recover({ ...base(server.url), username: boris, recoveryCode: maybe.recoveryCode, newPassword: "boris password 2" });

  // A refusal is not applied: no code to keep.
  const taken = await account.register({ ...base(server.url), username: boris, displayName: "Б", password: "boris password 1", setupCode: server.setupCode("user") })
    .then(() => null, (e) => e);
  assert.equal(taken.code, "username_taken");
  assert.equal(taken.recoveryCode, undefined);
});

test("recover: a lost answer to finish still hands over the new recovery code", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, recoveryCode } = await owner(server, "first password 1");
  // The answer to recover/finish is lost after the server applied it: the old code is void now.
  const lost = tamper(async (path, res) => {
    if (path !== "/v1/auth/recover/finish") return null;
    await res.arrayBuffer();
    throw new TypeError("fetch failed");
  });
  const err = await account.recover({ ...base(server.url), username: session.username, recoveryCode, newPassword: "second password 2", fetchImpl: lost.fetchImpl })
    .then(() => null, (e) => e);
  assert.equal(err.code, "network");
  assert.equal(err.applied, "maybe");
  await assert.rejects(account.recover({ ...base(server.url), username: session.username, recoveryCode, newPassword: "x x x x x x x 3" }),
    (e) => e.code === "invalid_credentials");
  await account.recover({ ...base(server.url), username: session.username, recoveryCode: err.recoveryCode, newPassword: "third password 3" });
});

test("login: a session the server opened but this side refused is ended", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, password } = await owner(server);
  const broken = tamper(async (path, res) => {
    if (path !== "/v1/auth/login") return null;
    const body = await res.json();
    body.account.boxPub = c.b64u(nodeCrypto.randomBytes(32));
    return Response.json(body);
  });
  await assert.rejects(account.login({ ...base(server.url), username: session.username, password, fetchImpl: broken.fetchImpl }),
    (e) => e.code === "account_keys");
  assert.equal((await account.listDevices({ session })).length, 1);
});

// Another device made new account keys (POST /v1/account/keys) and left this
// session open: a password change here must not wrap the old account key.
test("password change refuses a stale account key on this device", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, password } = await owner(server);
  const stale = { ...session, accountKey: nodeCrypto.randomBytes(32) };
  await assert.rejects(account.changePassword({ session: stale, currentPassword: password, newPassword: "new password 22" }),
    (e) => e.code === "account_key");
  await account.login({ ...base(server.url), username: session.username, password });
});

test("an invite key that does not open: the newcomer leaves the project, so a new invite works", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const { projectId, code } = await projectWithInvite(server, own, "viewer");
  const parsed = codes.parseServerCode(code);
  const out = await account.register({ ...base(parsed.url), username: uniqueName("eve"), displayName: "Eve", password: "eve password 11", invite: { ...parsed.invite, secret: nodeCrypto.randomBytes(16) } });
  assert.equal(out.joined.keyError, "invite_key");
  const members = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/members`, token: own.token });
  assert.equal(members.members.some((m) => m.accountId === out.session.accountId), false, "not a member any more");
  // A second invite from the owner now works for the same account.
  const again = await projectInvite(server, own, projectId);
  const accepted = await request({ url: server.url, method: "POST", path: "/v1/invites/accept", token: out.session.token, body: { id: again.invite.id, token: again.invite.token } });
  assert.equal(accepted.projectId, projectId);
});

test("pending key wraps are put later; a project the account left drops them", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const { projectId, projectKey, code } = await projectWithInvite(server, own, "editor");
  const parsed = codes.parseServerCode(code);
  const flaky = tamper(async (path) => (path.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : null));
  const out = await account.register({ ...base(parsed.url), username: uniqueName("olga"), displayName: "Ольга", password: "olga password 1", invite: parsed.invite, fetchImpl: flaky.fetchImpl });
  const pending = [out.joined.pendingKey, { projectId: "f".repeat(32), keyVersion: 1, projectKey: c.newProjectKey() }];
  // Still down: everything stays.
  const down = await account.putPendingKeys({ session: out.session, pending, fetchImpl: flaky.fetchImpl });
  assert.deepEqual(down, { put: [], dropped: [], kept: pending, left: [] });
  const res = await account.putPendingKeys({ session: out.session, pending });
  assert.deepEqual(res.put, [pending[0]]);
  assert.deepEqual(res.dropped.map((p) => p.projectId), ["f".repeat(32)], "no such project for this account");
  assert.deepEqual(res.kept, []);
  const mine = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/keys`, token: out.session.token });
  assert.equal(mine.keys.length, 1);
  assert.ok(projectKey);
});

// B3 review 3.2: the project key of a registration by invite is put right
// after the server's answer, before anything else can fail; if it could not
// be put, the newcomer leaves before the session ends (no keyless member).
test("register by invite: the key wrap is put before the account view; a failure after it loses no key", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const first = await projectWithInvite(server, own, "editor");
  const parsed = codes.parseServerCode(first.code);
  const lying = (extra) => tamper(async (path, res) => {
    if (extra?.(path)) return Response.json({ error: "busy" }, { status: 503 });
    if (path !== "/v1/account") return null;
    const body = await res.json();
    return Response.json({ ...body, boxPub: c.b64u(nodeCrypto.randomBytes(32)) });
  });
  const noView = lying();
  const username = uniqueName("ira");
  const err = await account.register({ ...base(parsed.url), username, displayName: "Ира", password: "ira password 11", invite: parsed.invite, fetchImpl: noView.fetchImpl })
    .then(() => null, (e) => e);
  assert.ok(err && err.recoveryCode && err.applied === "yes", "the registration did not finish on this side");
  assert.ok(noView.calls.indexOf(`/v1/projects/${first.projectId}/members/me/key`) >= 0, "the wrap was put");
  assert.ok(noView.calls.indexOf(`/v1/projects/${first.projectId}/members/me/key`) < noView.calls.indexOf("/v1/account"), "before the account view");
  const later = await account.login({ ...base(server.url), username, password: "ira password 11" });
  const mine = await request({ url: server.url, method: "GET", path: `/v1/projects/${first.projectId}/keys`, token: later.session.token });
  assert.equal(mine.keys.length, 1, "the key is on the server for the next login");

  // Neither the wrap nor the view: the newcomer leaves, so a new invite works.
  const second = await projectWithInvite(server, own, "viewer");
  const p2 = codes.parseServerCode(second.code);
  const down = lying((path) => path.endsWith("/members/me/key"));
  const name2 = uniqueName("yan");
  const err2 = await account.register({ ...base(p2.url), username: name2, displayName: "Ян", password: "yan password 111", invite: p2.invite, fetchImpl: down.fetchImpl })
    .then(() => null, (e) => e);
  assert.ok(err2?.recoveryCode);
  const members = await request({ url: server.url, method: "GET", path: `/v1/projects/${second.projectId}/members`, token: own.token });
  const yan = await account.login({ ...base(server.url), username: name2, password: "yan password 111" });
  assert.equal(members.members.some((m) => m.accountId === yan.session.accountId), false, "a member without a key was left behind");
});

// B3 review 3.4: the key changed while our wrap waited. Without a wrap of
// the current key the newcomer leaves (a new invite then works) and says
// so; with one (the owner wrapped for us) the old wrap is simply dropped.
test("a pending key outlived by a key change: leave and ask for a new invite, or drop it when the new key is ours", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const flaky = tamper(async (path) => (path.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : null));

  const first = await projectWithInvite(server, own, "editor");
  const p1 = codes.parseServerCode(first.code);
  const a = await account.register({ ...base(p1.url), username: uniqueName("kira"), displayName: "Кира", password: "kira password 11", invite: p1.invite, fetchImpl: flaky.fetchImpl });
  await rotateProject(server, own, first.projectId, first.projectKey);
  const res = await account.putPendingKeys({ session: a.session, pending: [a.joined.pendingKey] });
  assert.deepEqual(res.left?.map((p) => p.projectId), [first.projectId]);
  assert.deepEqual(res.put, []);
  const members = await request({ url: server.url, method: "GET", path: `/v1/projects/${first.projectId}/members`, token: own.token });
  assert.equal(members.members.some((m) => m.accountId === a.session.accountId), false, "still a member without a key");

  const second = await projectWithInvite(server, own, "editor");
  const p2 = codes.parseServerCode(second.code);
  const b = await account.register({ ...base(p2.url), username: uniqueName("lev"), displayName: "Лев", password: "lev password 111", invite: p2.invite, fetchImpl: flaky.fetchImpl });
  await rotateProject(server, own, second.projectId, second.projectKey, b.session.accountId);
  const res2 = await account.putPendingKeys({ session: b.session, pending: [b.joined.pendingKey] });
  assert.deepEqual(res2.dropped.map((p) => p.projectId), [second.projectId]);
  assert.deepEqual(res2.left ?? [], []);
});

// B3 review 3.5: only the server's own answers make a pending key final; a
// proxy's or a firewall's 4xx (no Clowder error code) keeps it.
test("a proxy's 4xx keeps a pending key; only removed, not_found and key_rotated drop it", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const inv = await projectWithInvite(server, own, "editor");
  const parsed = codes.parseServerCode(inv.code);
  const flaky = tamper(async (path) => (path.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : null));
  const out = await account.register({ ...base(parsed.url), username: uniqueName("mila"), displayName: "Мила", password: "mila password 11", invite: parsed.invite, fetchImpl: flaky.fetchImpl });
  for (const proxy of [
    () => new Response("<html>Forbidden</html>", { status: 403, headers: { "content-type": "text/html" } }),
    () => Response.json({ message: "blocked by WAF" }, { status: 400 }),
    () => new Response("", { status: 404 }),
  ]) {
    const waf = tamper(async (path) => (path.endsWith("/members/me/key") ? proxy() : null));
    const res = await account.putPendingKeys({ session: out.session, pending: [out.joined.pendingKey], fetchImpl: waf.fetchImpl });
    assert.deepEqual({ put: res.put.length, dropped: res.dropped.length, kept: res.kept.length }, { put: 0, dropped: 0, kept: 1 });
  }
});

// B3 review 3.10: the answer to a password change is lost. The account view
// tells whether the new salt is there: then it changed; otherwise nobody
// knows, and the person is told to try the new password.
test("password change with a lost answer: the salt tells whether it changed", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, password } = await owner(server, "first password 1");
  const lostAfter = tamper(async (path, res) => {
    if (path !== "/v1/account/password") return null;
    await res.arrayBuffer();
    throw new TypeError("fetch failed");
  });
  await account.changePassword({ session, currentPassword: password, newPassword: "second password 2", fetchImpl: lostAfter.fetchImpl });
  await account.login({ ...base(server.url), username: session.username, password: "second password 2" });

  const lostBefore = { fetchImpl: async (url, init) => {
    if (new URL(url).pathname === "/v1/account/password") throw new TypeError("fetch failed");
    return fetch(url, init);
  } };
  await assert.rejects(account.changePassword({ session, currentPassword: "second password 2", newPassword: "third password 3", fetchImpl: lostBefore.fetchImpl }),
    (e) => e.code === "password_maybe");
});

// Independent review of the B3 fixes, C1: the network drops right after the
// register answer. The project key is handed to `keep` (the bridge stores
// it) before the wrap is tried, and a verifying GET that does not answer is
// not fatal: the account comes back unverified, the key pending.
test("register by invite with the network gone after the answer: the key is kept before the wrap, the account comes back", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session: own } = await owner(server);
  const inv = await projectWithInvite(server, own, "editor");
  const parsed = codes.parseServerCode(inv.code);
  const order = [];
  let answered = false;
  const dead = { fetchImpl: async (url, init) => {
    const p = new URL(url).pathname;
    if (answered) {
      order.push(p);
      throw new TypeError("fetch failed");
    }
    const res = await fetch(url, init);
    if (p === "/v1/auth/register") answered = true;
    return res;
  } };
  let kept;
  const out = await account.register({ ...base(parsed.url), username: uniqueName("tim"), displayName: "Тим", password: "tim password 111", invite: parsed.invite, fetchImpl: dead.fetchImpl,
    keep: async (draft) => {
      kept = draft;
      order.push("keep");
    } });
  assert.equal(order[0], "keep", `the key was kept before anything was sent: ${order.join(", ")}`);
  assert.deepEqual(kept.pendingKey, { projectId: inv.projectId, keyVersion: 1, projectKey: inv.projectKey });
  assert.equal(kept.session.accountId, out.session.accountId);
  assert.equal(out.unverified, true);
  assert.equal(out.kept, true);
  assert.deepEqual(out.joined.pendingKey, kept.pendingKey);
  assert.ok(out.recoveryCode);
});

// C8: a kept recovery code is checked before it is shown again: after a
// recovery elsewhere it is void.
test("a recovery code can be checked without using it: valid, then void after a recovery", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const { session, recoveryCode } = await owner(server, "first password 1");
  const who = { url: server.url, username: session.username };
  assert.equal(await account.checkRecoveryCode({ ...who, recoveryCode }), "valid");
  await account.recover({ ...base(server.url), username: session.username, recoveryCode, newPassword: "second password 2" });
  assert.equal(await account.checkRecoveryCode({ ...who, recoveryCode }), "void");
  const down = { fetchImpl: async () => { throw new TypeError("fetch failed"); } };
  assert.equal(await account.checkRecoveryCode({ ...who, recoveryCode, fetchImpl: down.fetchImpl }), "unknown");
});

test("IPC-2: leaveProject treats 404 / not_found as left and 500 as failed", async () => {
  const session = { url: "https://clowder.example.com", token: "tok", accountId: "a".repeat(32) };
  const projectId = "b".repeat(32);
  const ok = await account.leaveProject({ session, projectId, fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) });
  assert.equal(ok, true);
  const notFound = await account.leaveProject({ session, projectId, fetchImpl: async () => new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 }) });
  assert.equal(notFound, true);
  const serverErr = await account.leaveProject({ session, projectId, fetchImpl: async () => new Response(JSON.stringify({ error: { code: "internal" } }), { status: 500 }) });
  assert.equal(serverErr, false);
});
