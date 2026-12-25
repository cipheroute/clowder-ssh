"use strict";

// Fork (clowder server): the IPC bridge of server accounts. Driven through
// its handlers against a real clowder-server on 127.0.0.1.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const bridge = require("./clowderServerBridge.cjs");
const { needsGo, startLocalServer } = require("./clowderServer/test/localServer.cjs");
const { projectWithInvite } = require("./clowderServer/test/projectInvite.cjs");
const account = require("./clowderServer/account.cjs");

function fakeSafeStorage() {
  const key = nodeCrypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const iv = nodeCrypto.randomBytes(12);
      const ci = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([ci.update(text, "utf8"), ci.final()]);
      return Buffer.concat([iv, ci.getAuthTag(), ct]);
    },
    decryptString(buf) {
      const de = nodeCrypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
      de.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([de.update(buf.subarray(28)), de.final()]).toString("utf8");
    },
  };
}

function harness({ locked = false, safeStorage = fakeSafeStorage(), fetchImpl, userData = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-bridge-")) } = {}) {
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const state = { locked };
  bridge.registerHandlers(ipcMain, {
    app: { getPath: () => userData, getVersion: () => "1.1.1" },
    safeStorage,
    getAppLockController: () => ({ getRuntimeState: () => ({ locked: state.locked }) }),
    fetchImpl,
  });
  const responses = [];
  const call = async (channel, input) => {
    const fn = handlers.get(`clowder:server:${channel}`);
    assert.ok(fn, `handler ${channel}`);
    const out = await fn({}, input);
    responses.push(out);
    return out;
  };
  return { call, handlers, userData, state, responses, safeStorage };
}

const setupPaste = (url, code) => "clowder:setup:1:" + Buffer.from(JSON.stringify({ url, code })).toString("base64url");

test("the bridge registers exactly the clowder:server:* channels", () => {
  const h = harness();
  assert.deepEqual([...h.handlers.keys()].sort(), [
    "clowder:server:changePassword", "clowder:server:confirmRecovery", "clowder:server:devices", "clowder:server:dismissRejoin", "clowder:server:forgetProject",
    "clowder:server:inspectCode", "clowder:server:inviteAccept", "clowder:server:inviteCreate", "clowder:server:inviteRevoke", "clowder:server:invites", "clowder:server:leave",
    "clowder:server:letRemovedBack", "clowder:server:list", "clowder:server:login", "clowder:server:logout", "clowder:server:memberRemove", "clowder:server:memberRole",
    "clowder:server:members", "clowder:server:projectCreate", "clowder:server:projectOpen",
    "clowder:server:projectPull", "clowder:server:projectPush", "clowder:server:projects", "clowder:server:recover",
    "clowder:server:recoveryCode", "clowder:server:register", "clowder:server:revokeDevice", "clowder:server:rotate",
    "clowder:server:trustMemberKey",
  ]);
});

test("register by pasting a setup code, then devices, password, logout, login and recovery — no secret reaches the renderer", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  const pasted = setupPaste(server.url, server.setupCode("admin"));

  const inspected = await h.call("inspectCode", { text: pasted });
  assert.deepEqual(inspected, { ok: true, kind: "setup", url: server.url });

  const weak = await h.call("register", { code: pasted, username: "anna", displayName: "Анна", password: "short", deviceName: "Мак" });
  assert.deepEqual(weak, { ok: false, error: { code: "weak_password" } });

  const reg = await h.call("register", { code: pasted, username: "anna", displayName: "Анна", password: "anna password 1", deviceName: "Мак" });
  assert.equal(reg.ok, true, JSON.stringify(reg));
  assert.match(reg.recoveryCode, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}-[A-Z2-7]{2}$/);
  assert.equal(reg.account.username, "anna");
  assert.equal(reg.account.serverRole, "admin");
  assert.equal(reg.account.needsLogin, false);
  const serverId = reg.account.serverId;

  const list = await h.call("list");
  assert.equal(list.accounts.length, 1);

  const devices = await h.call("devices", { serverId });
  assert.equal(devices.devices.length, 1);
  assert.equal(devices.devices[0].current, true);
  assert.equal(devices.devices[0].deviceName, "Мак");

  assert.equal((await h.call("changePassword", { serverId, currentPassword: "anna password 1", newPassword: "anna password 22", revokeOtherSessions: true })).ok, true);

  assert.deepEqual(await h.call("logout", { serverId }), { ok: false, error: { code: "recovery_unconfirmed" } });
  await h.call("confirmRecovery", { serverId });
  const out = await h.call("logout", { serverId });
  assert.deepEqual(out, { ok: true, serverLoggedOut: true });
  assert.deepEqual((await h.call("list")).accounts, []);

  const login = await h.call("login", { url: server.url, username: "anna", password: "anna password 22", deviceName: "Мак" });
  assert.equal(login.ok, true);
  const wrong = await h.call("login", { url: server.url, username: "anna", password: "anna password 1", deviceName: "Мак" });
  assert.equal(wrong.error.code, "invalid_credentials");

  const rec = await h.call("recover", { url: server.url, username: "anna", recoveryCode: reg.recoveryCode, newPassword: "anna password 333", deviceName: "Мак" });
  assert.equal(rec.ok, true);
  assert.notEqual(rec.recoveryCode, reg.recoveryCode);
  assert.equal((await h.call("list")).accounts.length, 1, "the same server: one account entry");

  // Nothing secret in any answer the renderer got.
  const sent = JSON.stringify(h.responses);
  for (const f of fs.readdirSync(h.userData).filter((f) => f.startsWith("clowder_server_s"))) {
    assert.equal(sent.includes(fs.readFileSync(path.join(h.userData, f), "utf8")), false);
  }
  for (const word of ["token", "accountKey", "projectKey", "authHash", "wrapKey", "privateKeys", "secret", "pathKey", "signPub", "boxPub", "boxPriv", "signPriv"]) {
    assert.equal(sent.includes(`"${word}"`), false, `"${word}" reached the renderer`);
  }
});

test("a session the server ended asks to log in again; app lock blocks account calls", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "boris", displayName: "Борис", password: "boris password 1", deviceName: "Мак" });
  assert.equal(reg.ok, true, JSON.stringify(reg));
  const serverId = reg.account.serverId;
  // Another device of Boris ends this session.
  const other = harness();
  const otherLogin = await other.call("login", { url: server.url, username: "boris", password: "boris password 1", deviceName: "Ноутбук" });
  const devs = await other.call("devices", { serverId: otherLogin.account.serverId });
  const mine = devs.devices.find((d) => !d.current);
  assert.equal((await other.call("revokeDevice", { serverId: otherLogin.account.serverId, deviceId: mine.id, lost: true })).ok, true);

  const after = await h.call("devices", { serverId });
  assert.deepEqual(after, { ok: false, error: { code: "session_ended" } });
  assert.equal((await h.call("list")).accounts[0].needsLogin, true);

  h.state.locked = true;
  for (const [ch, input] of [["devices", { serverId }], ["login", { url: server.url, username: "boris", password: "boris password 1", deviceName: "Мак" }]]) {
    assert.deepEqual(await h.call(ch, input), { ok: false, error: { code: "app_locked" } }, ch);
  }
});

test("inputs are checked before anything happens", async () => {
  const h = harness();
  for (const [ch, input, code] of [
    ["inspectCode", { text: "clowder-invite:v1:abc" }, "code_format"],
    ["register", { url: "http://example.com", setupCode: "x".repeat(20), username: "a", displayName: "A", password: "long enough password", deviceName: "M" }, "bad_url"],
    ["register", { code: "nonsense", username: "a", displayName: "A", password: "long enough password", deviceName: "M" }, "code_format"],
    ["login", { url: "https://x.y", username: "a".repeat(100), password: "p", deviceName: "M" }, "bad_input"],
    ["login", null, "bad_input"],
    ["devices", { serverId: "../../etc" }, "bad_server_id"],
    ["revokeDevice", { serverId: "sabcdefghijklmno", deviceId: "x", lost: true }, "bad_input"],
  ]) {
    const out = await h.call(ch, input);
    assert.equal(out.ok, false, ch);
    assert.equal(out.error.code, code, `${ch}: ${JSON.stringify(out)}`);
  }
});

// Review of B3: the recovery code must survive anything that fails on this
// side after the server applied a registration or a recovery.
test("no secure storage: refused before anything reaches the server", async () => {
  const urls = [];
  const h = harness({ safeStorage: { isEncryptionAvailable: () => false }, fetchImpl: async (url) => { urls.push(url); throw new Error("no"); } });
  const pasted = setupPaste("https://clowder.example.com", "x".repeat(22));
  for (const [ch, input] of [
    ["register", { code: pasted, username: "anna", displayName: "Анна", password: "anna password 1", deviceName: "Мак" }],
    ["login", { url: "https://clowder.example.com", username: "anna", password: "anna password 1", deviceName: "Мак" }],
    ["recover", { url: "https://clowder.example.com", username: "anna", recoveryCode: "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GG", newPassword: "anna password 2", deviceName: "Мак" }],
  ]) {
    assert.deepEqual(await h.call(ch, input), { ok: false, error: { code: "secure_storage_unavailable" } }, ch);
  }
  assert.deepEqual(urls, []);
});

test("a save that fails after the server created the account still hands over the recovery code", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const storage = fakeSafeStorage();
  const breaking = { ...storage, encryptString: () => { throw new Error("keychain said no"); } };
  const h = harness({ safeStorage: breaking });
  const out = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "vera", displayName: "Вера", password: "vera password 1", deviceName: "Мак" });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "store_write");
  assert.equal(out.applied, "yes");
  assert.match(out.recoveryCode, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}-[A-Z2-7]{2}$/);
  assert.deepEqual((await h.call("list")).accounts, []);
  const logged = await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "vera", password: "vera password 1" });
  assert.equal((await account.listDevices({ session: logged.session })).length, 1, "the unsaved session was ended");
  await account.recover({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "vera", recoveryCode: out.recoveryCode, newPassword: "vera password 2" });

  // The answer to the registration is lost: maybe applied.
  const lost = harness({ fetchImpl: async (url, init) => {
    const res = await fetch(url, init);
    if (new URL(url).pathname === "/v1/auth/register") throw new TypeError("fetch failed");
    return res;
  } });
  const maybe = await lost.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "gleb", displayName: "Глеб", password: "gleb password 1", deviceName: "Мак" });
  assert.deepEqual({ ok: maybe.ok, code: maybe.error.code, applied: maybe.applied }, { ok: false, code: "network", applied: "maybe" });
  assert.ok(maybe.recoveryCode);
});

test("a late 401 for an old session does not end a newer login; a proxy's 401 ends nothing", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const gate = { hold: null, proxy401: false };
  const h = harness({ fetchImpl: async (url, init) => {
    const p = new URL(url).pathname;
    if (p === "/v1/devices" && gate.proxy401) return new Response("<html>login</html>", { status: 401 });
    if (p === "/v1/devices" && gate.hold) {
      await gate.hold;
      return Response.json({ error: "unauthorized", message: "missing or invalid session" }, { status: 401 });
    }
    return fetch(url, init);
  } });
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "dina", displayName: "Дина", password: "dina password 1", deviceName: "Мак" });
  const serverId = reg.account.serverId;
  let release;
  gate.hold = new Promise((r) => { release = r; });
  const stale = h.call("devices", { serverId });
  const relogin = await h.call("login", { url: server.url, username: "dina", password: "dina password 1", deviceName: "Мак" });
  assert.equal(relogin.ok, true);
  release();
  assert.equal((await stale).ok, false);
  gate.hold = null;
  assert.equal((await h.call("list")).accounts[0].needsLogin, false, "the newer login stays");

  gate.proxy401 = true;
  const proxied = await h.call("devices", { serverId });
  assert.equal(proxied.error.code, "http_401");
  assert.equal((await h.call("list")).accounts[0].needsLogin, false);
});

test("pending project keys: put at the next login; logging out with them needs force", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "owner", displayName: "O", password: "owner password 1", setupCode: server.setupCode("admin") });
  const flaky = { on: true };
  const fetchImpl = async (url, init) => (flaky.on && new URL(url).pathname.endsWith("/members/me/key")
    ? Response.json({ error: "busy" }, { status: 503 })
    : fetch(url, init));
  const h = harness({ fetchImpl });

  const first = await projectWithInvite(server, owner.session);
  const reg = await h.call("register", { code: first.code, username: "lena", displayName: "Лена", password: "lena password 1", deviceName: "Мак" });
  assert.equal(reg.ok, true, JSON.stringify(reg));
  assert.equal(reg.joined.keyError, "key_upload");
  assert.equal(reg.account.pendingKeys, 1);
  const serverId = reg.account.serverId;
  await h.call("confirmRecovery", { serverId });

  // The server is still busy: logging out would lose the key.
  assert.deepEqual(await h.call("logout", { serverId }), { ok: false, error: { code: "pending_keys" } });
  assert.equal((await h.call("list")).accounts.length, 1);

  // Back up: the next login puts it.
  flaky.on = false;
  const login = await h.call("login", { url: server.url, username: "lena", password: "lena password 1", deviceName: "Мак" });
  assert.equal(login.account.pendingKeys, 0);
  assert.equal((await h.call("list")).accounts[0].pendingKeys, 0);
  assert.deepEqual(await h.call("logout", { serverId }), { ok: true, serverLoggedOut: true });

  // Forced: forgotten even with a key that never reached the server.
  flaky.on = true;
  const second = await projectWithInvite(server, owner.session);
  const h2 = harness({ fetchImpl });
  const reg2 = await h2.call("register", { code: second.code, username: "mira", displayName: "Мира", password: "mira password 1", deviceName: "Мак" });
  assert.equal(reg2.account.pendingKeys, 1);
  assert.deepEqual(await h2.call("logout", { serverId: reg2.account.serverId, force: true }), { ok: true, serverLoggedOut: true });
  assert.deepEqual((await h2.call("list")).accounts, []);
});

// B3 review 3.2: the account was registered by invite, the server did not
// take the key wrap, and saving on this device fails: the project key would
// be lost, so the newcomer leaves the project before the session ends.
test("a save that fails after registering by invite leaves no member without a key", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "owner", displayName: "O", password: "owner password 1", setupCode: server.setupCode("admin") });
  const inv = await projectWithInvite(server, owner.session);
  const storage = fakeSafeStorage();
  const breaking = { ...storage, encryptString: () => { throw new Error("keychain said no"); } };
  const h = harness({ safeStorage: breaking, fetchImpl: async (url, init) => (new URL(url).pathname.endsWith("/members/me/key")
    ? Response.json({ error: "busy" }, { status: 503 })
    : fetch(url, init)) });
  const out = await h.call("register", { code: inv.code, username: "zoya", displayName: "Зоя", password: "zoya password 1", deviceName: "Мак" });
  assert.equal(out.ok, false);
  assert.ok(out.recoveryCode);
  const zoya = await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "zoya", password: "zoya password 1" });
  const { request } = require("./clowderServer/http.cjs");
  const members = await request({ url: server.url, method: "GET", path: `/v1/projects/${inv.projectId}/members`, token: owner.session.token });
  assert.equal(members.members.some((m) => m.accountId === zoya.session.accountId), false, "a member without a key was left behind");
});

// B3 review 3.3: the recovery code is kept (safeStorage) until the person
// says it is saved: a crash or a closed window on that step loses nothing,
// and the next start shows it again.
test("the recovery code stays on this device until confirmed, across a restart", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "nika", displayName: "Ника", password: "nika password 1", deviceName: "Мак" });
  assert.equal(reg.account.recoveryUnconfirmed, true);
  const serverId = reg.account.serverId;
  // Not in the public list file.
  const index = fs.readFileSync(path.join(h.userData, "clowder_servers_v1.json"), "utf8");
  assert.equal(index.includes(reg.recoveryCode), false, "the code sits in the plain list");

  // «Restart»: a new bridge on the same folder and keychain.
  const again = harness({ userData: h.userData, safeStorage: h.safeStorage });
  assert.equal((await again.call("list")).accounts[0].recoveryUnconfirmed, true);
  assert.deepEqual(await again.call("recoveryCode", { serverId }), { ok: true, recoveryCode: reg.recoveryCode });
  assert.deepEqual(await again.call("confirmRecovery", { serverId }), { ok: true });
  assert.equal((await again.call("list")).accounts[0].recoveryUnconfirmed, false);
  assert.deepEqual(await again.call("recoveryCode", { serverId }), { ok: false, error: { code: "no_recovery_code" } });

  // A login keeps nothing to confirm; a recovery brings a new code to confirm.
  const rec = await again.call("recover", { url: server.url, username: "nika", recoveryCode: reg.recoveryCode, newPassword: "nika password 22", deviceName: "Мак" });
  assert.equal(rec.account.recoveryUnconfirmed, true);
  assert.deepEqual(await again.call("recoveryCode", { serverId }), { ok: true, recoveryCode: rec.recoveryCode });
});

/** Lena registers by invite while the server refuses her key wrap: one pending key. */
async function withPendingKey(server, fetchFlaky) {
  const owner = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: `owner${nodeCrypto.randomBytes(3).toString("hex")}`, displayName: "O", password: "owner password 1", setupCode: server.setupCode("admin") });
  const inv = await projectWithInvite(server, owner.session);
  const h = harness({ fetchImpl: fetchFlaky });
  const name = `lena${nodeCrypto.randomBytes(3).toString("hex")}`;
  const reg = await h.call("register", { code: inv.code, username: name, displayName: "Лена", password: "lena password 1", deviceName: "Мак" });
  assert.equal(reg.account.pendingKeys, 1, JSON.stringify(reg));
  await h.call("confirmRecovery", { serverId: reg.account.serverId });
  return { h, owner, inv, reg, name, serverId: reg.account.serverId };
}

// B3 review 3.7: the session already ended (needs login) and keys still
// wait: logging in again sends them; the answer says so, not «the server».
test("log out with waiting keys after the session ended: «log in again», and the server counts as logged out", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const flaky = { on: true };
  const fetchImpl = async (url, init) => (flaky.on && new URL(url).pathname.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : fetch(url, init));
  const { h, serverId, name } = await withPendingKey(server, fetchImpl);
  // Another device of Lena's ends this session.
  const other = await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "phone", username: name, password: "lena password 1" });
  const mine = (await account.listDevices({ session: other.session })).find((d) => !d.current);
  await account.revokeDevice({ session: other.session, deviceId: mine.id });

  assert.deepEqual(await h.call("logout", { serverId }), { ok: false, error: { code: "pending_keys_login" } });
  assert.equal((await h.call("list")).accounts[0].needsLogin, true);
  assert.deepEqual(await h.call("logout", { serverId }), { ok: false, error: { code: "pending_keys_login" } });
  assert.deepEqual(await h.call("logout", { serverId, force: true }), { ok: true, serverLoggedOut: true });
});

// B3 review 3.8: waiting keys are tried again on their own (the list of
// accounts, which every window asks for at start), not only at login.
test("waiting keys go out when the accounts are listed, without a login", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const flaky = { on: true };
  const fetchImpl = async (url, init) => (flaky.on && new URL(url).pathname.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : fetch(url, init));
  const { h, owner, inv, serverId } = await withPendingKey(server, fetchImpl);
  flaky.on = false;
  await h.call("list");
  let pending = 1;
  for (let i = 0; i < 100 && pending; i++) {
    await new Promise((r) => setTimeout(r, 50));
    pending = (await h.call("list")).accounts.find((a) => a.serverId === serverId).pendingKeys;
  }
  assert.equal(pending, 0, "the waiting key was not sent");
  const { request } = require("./clowderServer/http.cjs");
  const members = await request({ url: server.url, method: "GET", path: `/v1/projects/${inv.projectId}/members`, token: owner.session.token });
  assert.ok(members.members.every((m) => m.hasCurrentKey), "the key is on the server");
});

// B3 review 3.9: an invite to a server where this device already has an
// account: an honest answer, not «another account», and the invite stays.
test("an invite to a server this device already has an account on: its own answer, the invite unused", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "petya", displayName: "Петя", password: "petya password 1", deviceName: "Мак" });
  const owner = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "owner", displayName: "O", password: "owner password 1", setupCode: server.setupCode("admin") });
  const inv = await projectWithInvite(server, owner.session);
  const out = await h.call("register", { code: inv.code, username: "petya2", displayName: "Петя", password: "petya password 2", deviceName: "Мак" });
  assert.deepEqual(out, { ok: false, error: { code: "invite_existing_account" } });
  // The invite still works elsewhere.
  const fresh = harness();
  assert.equal((await fresh.call("register", { code: inv.code, username: "vasya", displayName: "Вася", password: "vasya password 1", deviceName: "Мак" })).ok, true);
});

// B3 review 3.4 in the bridge: the key changed before Lena's waiting wrap got
// there; the background retry makes her leave and the card says to ask for
// a new invite until «Got it».
test("a waiting key outlived by a key change: the account leaves, the card asks for a new invite", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const flaky = { on: true };
  const fetchImpl = async (url, init) => (flaky.on && new URL(url).pathname.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : fetch(url, init));
  const { h, owner, inv, serverId } = await withPendingKey(server, fetchImpl);
  const { rotateProject } = require("./clowderServer/test/projectInvite.cjs");
  await rotateProject(server, owner.session, inv.projectId, inv.projectKey);
  flaky.on = false;
  await h.call("list");
  let acc;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 50));
    acc = (await h.call("list")).accounts.find((a) => a.serverId === serverId);
    if (acc.rejoinNeeded) break;
  }
  assert.deepEqual({ pendingKeys: acc.pendingKeys, rejoinNeeded: acc.rejoinNeeded }, { pendingKeys: 0, rejoinNeeded: 1 });
  assert.deepEqual(await h.call("dismissRejoin", { serverId }), { ok: true });
  assert.equal((await h.call("list")).accounts[0].rejoinNeeded, 0);
});

const httpReq = () => require("./clowderServer/http.cjs").request;

// Independent review of the B3 fixes, C1: everything after the register
// answer fails. The account and the project key are on this device (the key
// before the wrap was even tried), and go out when the network is back.
test("register by invite, the network gone after the answer: the account and its key stay, and go out later", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "owner", displayName: "O", password: "owner password 1", setupCode: server.setupCode("admin") });
  const inv = await projectWithInvite(server, owner.session);
  const net = { down: false };
  const h = harness({ fetchImpl: async (url, init) => {
    if (net.down) throw new TypeError("fetch failed");
    const res = await fetch(url, init);
    if (new URL(url).pathname === "/v1/auth/register") net.down = true;
    return res;
  } });
  const reg = await h.call("register", { code: inv.code, username: "rita", displayName: "Рита", password: "rita password 1", deviceName: "Мак" });
  assert.equal(reg.ok, true, JSON.stringify(reg));
  assert.equal(reg.account.pendingKeys, 1);
  assert.ok(reg.recoveryCode);
  net.down = false;
  let acc = reg.account;
  for (let i = 0; i < 100 && acc.pendingKeys; i++) {
    await new Promise((r) => setTimeout(r, 50));
    acc = (await h.call("list")).accounts[0];
  }
  assert.equal(acc.pendingKeys, 0);
  const members = await httpReq()({ url: server.url, method: "GET", path: `/v1/projects/${inv.projectId}/members`, token: owner.session.token });
  assert.ok(members.members.find((m) => m.accountId === acc.accountId)?.hasCurrentKey, "the key reached the server");
});

// C1, the crash window: while the wrap is on its way the account and the
// key are already stored (a restart now loses nothing).
test("while the key wrap is on its way, the account and its key are already stored", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const owner = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "owner", displayName: "O", password: "owner password 1", setupCode: server.setupCode("admin") });
  const inv = await projectWithInvite(server, owner.session);
  let release;
  const held = new Promise((r) => { release = r; });
  let putStarted;
  const started = new Promise((r) => { putStarted = r; });
  const h = harness({ fetchImpl: async (url, init) => {
    if (new URL(url).pathname.endsWith("/members/me/key")) {
      putStarted();
      await held;
    }
    return fetch(url, init);
  } });
  const pending = h.call("register", { code: inv.code, username: "oleg", displayName: "Олег", password: "oleg password 1", deviceName: "Мак" });
  await started;
  const restarted = harness({ userData: h.userData, safeStorage: h.safeStorage });
  const list = (await restarted.call("list")).accounts;
  assert.equal(list.length, 1);
  assert.equal(list[0].pendingKeys, 1);
  assert.equal(list[0].recoveryUnconfirmed, true);
  release();
  const reg = await pending;
  assert.equal(reg.ok, true);
  assert.equal(reg.account.pendingKeys, 0, "the stored key goes once the wrap is put");
});

// C2: the list file breaks while a registration is on its way: the code is
// still handed over and the unsaved session ends.
test("a list file that breaks during registration: the recovery code comes, the session ends", needsGo, async (t) => {
  const server = await startLocalServer(t);
  let h;
  h = harness({ fetchImpl: async (url, init) => {
    if (new URL(url).pathname === "/v1/account") fs.writeFileSync(path.join(h.userData, "clowder_servers_v1.json"), "garbage");
    return fetch(url, init);
  } });
  const out = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "inna", displayName: "Инна", password: "inna password 1", deviceName: "Мак" });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "store_unreadable");
  assert.ok(out.recoveryCode, "the recovery code was not handed over");
  const logged = await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "x", username: "inna", password: "inna password 1" });
  assert.equal((await account.listDevices({ session: logged.session })).length, 1, "the unsaved session is still open");
});

// C3: keys waiting in a secret this keychain cannot open: login is refused
// before the server opens a session.
test("an unreadable secret with waiting keys: login refused before the server opens a session", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const flaky = async (url, init) => (new URL(url).pathname.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : fetch(url, init));
  const { h, name } = await withPendingKey(server, flaky);
  const other = harness({ userData: h.userData, safeStorage: fakeSafeStorage() });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await other.call("login", { url: server.url, username: name, password: "lena password 1", deviceName: "Мак" }), { ok: false, error: { code: "secret_unreadable" } });
  }
  const phone = await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "phone", username: name, password: "lena password 1" });
  assert.equal((await account.listDevices({ session: phone.session })).length, 2, "orphan sessions were opened");
});

// C4: logging out would erase a recovery code never confirmed.
test("logout with an unconfirmed recovery code: refused until it is confirmed or forced", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "alla", displayName: "Алла", password: "alla password 1", deviceName: "Мак" });
  const serverId = reg.account.serverId;
  assert.deepEqual(await h.call("logout", { serverId }), { ok: false, error: { code: "recovery_unconfirmed" } });
  await h.call("confirmRecovery", { serverId });
  assert.deepEqual(await h.call("logout", { serverId }), { ok: true, serverLoggedOut: true });
});

// C5: a proxy's 401 on logout is not «the server ended the session».
test("logout through a proxy that answers 401: not logged out on the server", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness({ fetchImpl: async (url, init) => (new URL(url).pathname === "/v1/auth/logout"
    ? new Response("<html>auth</html>", { status: 401 })
    : fetch(url, init)) });
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "gena", displayName: "Гена", password: "gena password 1", deviceName: "Мак" });
  await h.call("confirmRecovery", { serverId: reg.account.serverId });
  assert.deepEqual(await h.call("logout", { serverId: reg.account.serverId }), { ok: true, serverLoggedOut: false });
});

// C8: a kept code a recovery elsewhere made void is not shown again.
test("a kept recovery code made void by a recovery elsewhere is dropped, not shown", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "vova", displayName: "Вова", password: "vova password 1", deviceName: "Мак" });
  const serverId = reg.account.serverId;
  await account.recover({ url: server.url, appVersion: "1.1.1", deviceName: "phone", username: "vova", recoveryCode: reg.recoveryCode, newPassword: "vova password 22" });
  assert.deepEqual(await h.call("recoveryCode", { serverId }), { ok: false, error: { code: "recovery_code_void" } });
  assert.equal((await h.call("list")).accounts[0].recoveryUnconfirmed, false);
});

// C9: keys waiting in a secret this keychain cannot open: logout says so;
// forced, it does not claim the server was unreachable.
test("logout with waiting keys in an unreadable secret: its own answer; forced, no session to end", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const flaky = async (url, init) => (new URL(url).pathname.endsWith("/members/me/key") ? Response.json({ error: "busy" }, { status: 503 }) : fetch(url, init));
  const { h, serverId } = await withPendingKey(server, flaky);
  const other = harness({ userData: h.userData, safeStorage: fakeSafeStorage() });
  assert.deepEqual(await other.call("logout", { serverId }), { ok: false, error: { code: "secret_unreadable" } });
  assert.deepEqual(await other.call("logout", { serverId, force: true }), { ok: true, serverLoggedOut: false, noSession: true });
});

// B4: the projects of a server account through the bridge: create, list,
// push and pull decrypted items; a conflict names the items; no key reaches
// the renderer.
test("server projects through the bridge: create, list, push, pull; conflicts named; no key leaves main", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("admin"), username: "olga", displayName: "Ольга", password: "olga password 1", deviceName: "Мак" });
  const serverId = reg.account.serverId;
  const created = await h.call("projectCreate", { serverId, name: "Проект 2", spaceId: "pabcdefghijklmno" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const projectId = created.project.projectId;
  assert.deepEqual((await h.call("projects", { serverId })).projects.map((p) => [p.projectId, p.name, p.role]), [[projectId, "Проект 2", "owner"]]);

  const pushed = await h.call("projectPush", { serverId, projectId, ops: [
    { op: "put", kind: "hosts", key: "h-1", baseRevision: 0, data: { id: "h-1", label: "web", group: "P2" } },
  ] });
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  const pulled = await h.call("projectPull", { serverId, projectId, since: 0 });
  assert.equal(pulled.ok, true);
  assert.match(pulled.instanceId, /^[0-9a-f]{32}$/);
  assert.equal(pulled.role, "owner");
  assert.deepEqual(pulled.items.map((i) => [i.kind, i.key, i.revision, i.data.label]), [["hosts", "h-1", 1, "web"]]);

  const stale = await h.call("projectPush", { serverId, projectId, ops: [
    { op: "put", kind: "hosts", key: "h-1", baseRevision: 0, data: { id: "h-1", label: "mine", group: "P2" } },
  ] });
  assert.deepEqual(stale, { ok: false, error: { code: "conflict", status: 409 }, conflicts: [{ kind: "hosts", key: "h-1", revision: 1 }] });

  assert.deepEqual(await h.call("projectPull", { serverId, projectId: "nothex" }), { ok: false, error: { code: "bad_project" } });
  const sent = JSON.stringify(h.responses);
  for (const word of ["projectKey", "pathKey", "boxPriv", "\"keys\""]) assert.equal(sent.includes(word), false, `${word} reached the renderer`);
});

test("CRY-1: the key and meta pinned at the first open outlive a restart — another key of the same version stops the pull", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const h = harness();
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("admin"), username: "olga", displayName: "Ольга", password: "olga password 1", deviceName: "Мак" });
  const serverId = reg.account.serverId;
  const created = await h.call("projectCreate", { serverId, name: "Проект 2", spaceId: "pabcdefghijklmno" });
  const projectId = created.project.projectId;
  assert.equal((await h.call("projectPull", { serverId, projectId, since: 0 })).ok, true);

  // The test knows the password: it opens the account key and wraps another key "of its own" for version 1.
  const c = require("./clowderServer/crypto.cjs");
  const project = require("./clowderServer/project.cjs");
  const { session } = await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "test", username: "olga", password: "olga password 1" });
  const real = await project.openProject({ session, projectId });
  const other = c.newProjectKey();
  const meta = { name: real.meta.name, spaceId: real.meta.spaceId, pathKey: c.b64u(real.meta.pathKey) };
  const lying = async (url, init) => {
    const res = await fetch(url, init);
    if (new URL(url).pathname !== `/v1/projects/${projectId}`) return res;
    return Response.json({
      ...(await res.json()),
      wrappedKey: c.b64u(c.selfWrapProjectKey({ accountKey: session.accountKey, projectKey: other, projectId, keyVersion: 1, accountId: session.accountId })),
      metaEnc: c.b64u(c.sealProjectMeta({ projectKey: other, projectId, keyVersion: 1, meta })),
    });
  };
  const restarted = harness({ userData: h.userData, safeStorage: h.safeStorage, fetchImpl: lying });
  assert.deepEqual(await restarted.call("projectPull", { serverId, projectId, since: 0 }), { ok: false, error: { code: "project_key_changed" } });
  assert.deepEqual(await restarted.call("projectPush", { serverId, projectId, ops: [{ op: "put", kind: "hosts", key: "h-1", baseRevision: 0, data: { id: "h-1", label: "x", group: "P2" } }] }),
    { ok: false, error: { code: "project_key_changed" } });
});

// --- B5: members, invites, the key change through the bridge -----------------------------------

/** An owner (h1) with a project and item h-1, a member (h2) with an account on the same server, joined by an invite. */
async function ownerAndMember(t, role = "editor") {
  const server = await startLocalServer(t);
  const h1 = harness();
  const ownerReg = await h1.call("register", { url: server.url, setupCode: server.setupCode("admin"), username: "olga", displayName: "Ольга", password: "olga password 1", deviceName: "Мак" });
  const ownerId = ownerReg.account.serverId;
  const projectId = (await h1.call("projectCreate", { serverId: ownerId, name: "Проект 2", spaceId: "pabcdefghijklmno" })).project.projectId;
  assert.equal((await h1.call("projectPush", { serverId: ownerId, projectId, ops: [
    { op: "put", kind: "hosts", key: "h-1", baseRevision: 0, data: { id: "h-1", label: "web", group: "P2", password: "pw" } },
  ] })).ok, true);
  const h2 = harness();
  const memberReg = await h2.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "petya", displayName: "Петя", password: "petya password 1", deviceName: "Мак" });
  const memberId = memberReg.account.serverId;
  const invite = await h1.call("inviteCreate", { serverId: ownerId, projectId, role });
  assert.equal(invite.ok, true, JSON.stringify(invite));
  assert.match(invite.code, /^clowder:srv:1:/);
  assert.deepEqual(await h2.call("inspectCode", { text: invite.code }), { ok: true, kind: "invite", url: server.url, serverId: memberId });
  const joined = await h2.call("inviteAccept", { serverId: memberId, code: invite.code });
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.deepEqual([joined.joined.projectId, joined.joined.role, joined.joined.name, joined.joined.spaceId], [projectId, role, "Проект 2", "pabcdefghijklmno"]);
  return { server, h1, h2, ownerId, memberId, projectId, memberReg };
}

test("B5: an invite taken into the account this device has; members, roles, removal with the key change — no key reaches the renderer", needsGo, async (t) => {
  const { h1, h2, ownerId, memberId, projectId, memberReg } = await ownerAndMember(t);
  const pulled = await h2.call("projectPull", { serverId: memberId, projectId, since: 0 });
  assert.deepEqual(pulled.items.map((i) => [i.key, i.data.password]), [["h-1", "pw"]]);
  // The same code again: used.
  const members = await h1.call("members", { serverId: ownerId, projectId });
  assert.equal(members.ok, true, JSON.stringify(members));
  assert.deepEqual(members.members.map((m) => [m.username, m.role, m.bound, m.me]), [["olga", "owner", true, true], ["petya", "editor", true, false]]);
  assert.deepEqual(members.owners, [members.members[0].accountId]);
  const memberAccount = memberReg.account.accountId;
  // A role change that keeps the owners: no key change.
  const shown = members.members.filter((m) => !m.me && m.bound).map((m) => ({ accountId: m.accountId, fingerprint: m.fingerprint }));
  assert.deepEqual(await h1.call("memberRole", { serverId: ownerId, projectId, accountId: memberAccount, role: "viewer", confirmed: shown }), { ok: true, rotated: null });
  assert.equal((await h2.call("members", { serverId: memberId, projectId })).role, "viewer");
  // Invites: a new one, revoked.
  const second = await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "viewer" });
  const listed = await h1.call("invites", { serverId: ownerId, projectId });
  assert.deepEqual(listed.invites.map((i) => i.status).sort(), ["pending", "used"]);
  const pendingId = listed.invites.find((i) => i.status === "pending").id;
  assert.deepEqual(await h1.call("inviteRevoke", { serverId: ownerId, projectId, inviteId: pendingId }), { ok: true });
  assert.equal(second.ok, true);
  // Removal: the key changes at once; the removed member is refused.
  const removed = await h1.call("memberRemove", { serverId: ownerId, projectId, accountId: memberAccount, confirmed: [] });
  assert.deepEqual(removed, {
    ok: true,
    secrets: { items: [{ kind: "hosts", id: "h-1", label: "web" }], complete: true },
    rotated: { keyVersion: 2, recipients: [], skipped: [] },
  });
  assert.deepEqual(await h2.call("projectPull", { serverId: memberId, projectId, since: 0 }), { ok: false, error: { code: "removed", status: 403 } });
  const after = await h1.call("projectPull", { serverId: ownerId, projectId, since: 0 });
  assert.deepEqual([after.keyVersion, after.items.map((i) => i.key)], [2, ["h-1"]]);
  const sent = JSON.stringify([...h1.responses, ...h2.responses].map((r) => ({ ...r, code: undefined })));
  for (const word of ["projectKey", "pathKey", "boxPriv", "signPriv", "boxPub", "signPub", "\"keys\""]) assert.equal(sent.includes(word), false, `${word} reached the renderer`);
});

test("B5: a member takes the owner's signed hand-over and puts its own wrap; pins outlive «Выйти» — an old key handed out as current after a new login stops the project", needsGo, async (t) => {
  const { server, h1, h2, ownerId, memberId, projectId } = await ownerAndMember(t);
  assert.equal((await h2.call("projectPull", { serverId: memberId, projectId, since: 0 })).keyVersion, 1);
  const shown = (await h1.call("members", { serverId: ownerId, projectId })).members.filter((m) => !m.me && m.bound)
    .map((m) => ({ accountId: m.accountId, fingerprint: m.fingerprint }));
  const rotated = await h1.call("rotate", { serverId: ownerId, projectId, confirmed: shown });
  assert.equal(rotated.ok, true, JSON.stringify(rotated));
  assert.equal(rotated.rotated.keyVersion, 2);
  assert.equal((await h2.call("projectPull", { serverId: memberId, projectId, since: 0 })).keyVersion, 2);
  assert.equal((await h2.call("list")).accounts[0].pendingKeys, 0, "the own wrap of key 2 reached the server");
  // «Выйти» (the recovery code saved first), then log in again on this device.
  await h2.call("confirmRecovery", { serverId: memberId });
  const out = await h2.call("logout", { serverId: memberId });
  assert.equal(out.ok, true, JSON.stringify(out));
  const again = await h2.call("login", { url: server.url, username: "petya", password: "petya password 1", deviceName: "Мак" });
  assert.equal(again.ok, true, JSON.stringify(again));
  const c = require("./clowderServer/crypto.cjs");
  const project = require("./clowderServer/project.cjs");
  const { session } = await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "test", username: "petya", password: "petya password 1" });
  const keys = await (async () => {
    const view = await require("./clowderServer/http.cjs").request({ url: server.url, method: "GET", path: "/v1/account", token: session.token });
    return account.openAccountView(view, session.accountKey);
  })();
  const real = await project.openProject({ session, projectId, accountKeys: async () => keys });
  const own1 = c.b64u(c.selfWrapProjectKey({ accountKey: session.accountKey, projectKey: real.keys.get(1), projectId, keyVersion: 1, accountId: session.accountId, owners: real.owners }));
  const meta1 = c.b64u(c.sealProjectMeta({ projectKey: real.keys.get(1), projectId, keyVersion: 1, meta: project.metaBody(real.meta, real.owners) }));
  const rollback = async (url, init) => {
    const res = await fetch(url, init);
    const pathname = new URL(url).pathname;
    if (pathname === `/v1/projects/${projectId}`) return Response.json({ ...(await res.json()), keyVersion: 1, wrappedKey: own1, metaEnc: meta1 });
    if (pathname === `/v1/projects/${projectId}/keys`) return Response.json({ keyVersion: 1, keys: [{ keyVersion: 1, wrappedKey: own1, wrappedBy: session.accountId, createdAt: 1 }] });
    // Everything under key 2 hidden: the project as it was before the key change.
    if (pathname === `/v1/projects/${projectId}/changes`) return Response.json({ ...(await res.json()), keyVersion: 1, changes: [], more: false });
    return res;
  };
  const restarted = harness({ userData: h2.userData, safeStorage: h2.safeStorage, fetchImpl: rollback });
  const newId = again.account.serverId;
  assert.deepEqual(await restarted.call("projectPull", { serverId: newId, projectId, since: 0 }), { ok: false, error: { code: "project_key_changed" } });
});

// --- B5 review (independent check of 47055d1) -----------------------------------------------------

test("B5 review T6: an invite the server answers with a project this account is already in is refused — nothing kept, no own wrap", needsGo, async (t) => {
  const c = require("./clowderServer/crypto.cjs");
  const codes = require("./clowderServer/codes.cjs");
  const project = require("./clowderServer/project.cjs");
  const { request } = require("./clowderServer/http.cjs");
  const server = await startLocalServer(t);
  const state = { on: false, accept: null, putOwnKey: false };
  const hostile = async (url, init = {}) => {
    const u = new URL(url);
    if (state.on && init.method === "POST" && u.pathname === "/v1/invites/accept") return Response.json(state.accept);
    if (state.on && init.method === "PUT" && u.pathname.endsWith("/members/me/key")) state.putOwnKey = true;
    return fetch(url, init);
  };
  const h1 = harness();
  const ownerId = (await h1.call("register", { url: server.url, setupCode: server.setupCode("admin"), username: "olga", displayName: "Ольга", password: "olga password 1", deviceName: "Мак" })).account.serverId;
  const projectId = (await h1.call("projectCreate", { serverId: ownerId, name: "Проект 2", spaceId: "pabcdefghijklmno" })).project.projectId;
  const h2 = harness({ fetchImpl: hostile });
  const victimId = (await h2.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "petya", displayName: "Петя", password: "petya password 1", deviceName: "Мак" })).account.serverId;
  assert.equal((await h2.call("inviteAccept", { serverId: victimId, code: (await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "editor" })).code })).ok, true);
  assert.equal((await h2.call("projectOpen", { serverId: victimId, projectId })).project.keyVersion, 1);
  // A member's code: a key of their own for the same project at version 2.
  const evil = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "t", username: "evil", displayName: "evil", password: "evil password 1",
    invite: codes.parseServerCode((await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "editor" })).code).invite });
  const evilKeys = account.openAccountView(await request({ url: server.url, method: "GET", path: "/v1/account", token: evil.session.token }), evil.session.accountKey);
  const evilOpened = await project.openProject({ session: evil.session, projectId, accountKeys: async () => evilKeys });
  const evilKey = c.newProjectKey();
  const secrets = c.newInviteSecrets();
  const meta = project.metaBody(evilOpened.meta, evilOpened.owners);
  state.accept = {
    projectId, keyVersion: 2, role: "editor", invitedBy: evil.session.accountId,
    keyBlobEnc: c.b64u(c.sealInviteKey({ secret: secrets.secret, projectId, keyVersion: 2, projectKey: evilKey, meta })),
    metaEnc: c.b64u(c.sealProjectMeta({ projectKey: evilKey, projectId, keyVersion: 2, meta })),
  };
  state.on = true;
  const code = codes.formatInviteCode({ url: server.url, inviteId: nodeCrypto.randomBytes(16).toString("hex"), token: secrets.token, secret: secrets.secret });
  assert.deepEqual(await h2.call("inviteAccept", { serverId: victimId, code }), { ok: false, error: { code: "invite_known_project" } });
  assert.equal(state.putOwnKey, false, "no own wrap of the member-made key");
  assert.equal((await h2.call("list")).accounts[0].pendingKeys, 0, "nothing kept");
  assert.equal((await h2.call("projectOpen", { serverId: victimId, projectId })).project.keyVersion, 1);
});

test("B5 review W4: «Вступить в проект» when the key cannot be kept here — the own wrap still goes; if it cannot either, the account leaves", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const failing = { encrypt: false };
  const base = fakeSafeStorage();
  const safeStorage = { ...base, encryptString: (text) => {
    if (failing.encrypt) throw new Error("keychain locked");
    return base.encryptString(text);
  } };
  const h1 = harness();
  const ownerId = (await h1.call("register", { url: server.url, setupCode: server.setupCode("admin"), username: "olga", displayName: "Ольга", password: "olga password 1", deviceName: "Мак" })).account.serverId;
  const projectId = (await h1.call("projectCreate", { serverId: ownerId, name: "Проект 2", spaceId: "pabcdefghijklmno" })).project.projectId;
  let failPut = false;
  const network = async (url, init = {}) => (failPut && init.method === "PUT" ? Response.json({ error: "internal" }, { status: 500 }) : fetch(url, init));
  const h2 = harness({ safeStorage, fetchImpl: network });
  const memberId = (await h2.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "petya", displayName: "Петя", password: "petya password 1", deviceName: "Мак" })).account.serverId;
  // Kept nowhere, but the own wrap reaches the server: a member with a key.
  failing.encrypt = true;
  const joined = await h2.call("inviteAccept", { serverId: memberId, code: (await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "editor" })).code });
  failing.encrypt = false;
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal((await h2.call("projectPull", { serverId: memberId, projectId, since: 0 })).ok, true);
  // Neither kept nor put: the account leaves, a new invite works.
  const second = await h1.call("projectCreate", { serverId: ownerId, name: "Проект 3", spaceId: "pbcdefghijklmnop" });
  const code = (await h1.call("inviteCreate", { serverId: ownerId, projectId: second.project.projectId, role: "editor" })).code;
  failing.encrypt = true;
  failPut = true;
  assert.deepEqual(await h2.call("inviteAccept", { serverId: memberId, code }), { ok: false, error: { code: "store_write" } });
  failing.encrypt = false;
  failPut = false;
  const members = await h1.call("members", { serverId: ownerId, projectId: second.project.projectId });
  assert.deepEqual(members.members.map((m) => m.username), ["olga"], "the account left the project");
  const again = await h2.call("inviteAccept", { serverId: memberId, code: (await h1.call("inviteCreate", { serverId: ownerId, projectId: second.project.projectId, role: "editor" })).code });
  assert.equal(again.ok, true, JSON.stringify(again));
});

// --- B5 review, check of the fixes (006a1e5) ------------------------------------------------------

/** What the page sends as the recipients a person saw (from the members view). */
const shownBy = async (h, serverId, projectId, exceptId) => (await h.call("members", { serverId, projectId })).members
  .filter((m) => !m.me && m.bound && m.accountId !== exceptId).map((m) => ({ accountId: m.accountId, fingerprint: m.fingerprint }));

test("B5 recheck T6: a project hidden from the list, an invite of a newer key no owner this device trusts signed — refused; an owner's re-invite of a former member — taken", needsGo, async (t) => {
  const c = require("./clowderServer/crypto.cjs");
  const codes = require("./clowderServer/codes.cjs");
  const project = require("./clowderServer/project.cjs");
  const { request } = require("./clowderServer/http.cjs");
  const server = await startLocalServer(t);
  const state = { hide: null, accept: null, putOwnKey: false };
  const hostile = async (url, init = {}) => {
    const u = new URL(url);
    if (state.accept && init.method === "POST" && u.pathname === "/v1/invites/accept") return Response.json(state.accept);
    if (state.accept && init.method === "PUT" && u.pathname.endsWith("/members/me/key")) state.putOwnKey = true;
    const res = await fetch(url, init);
    if (state.hide && (init.method ?? "GET") === "GET" && u.pathname === "/v1/projects" && res.ok) {
      const body = await res.json();
      return Response.json({ projects: body.projects.filter((p) => p.id !== state.hide) });
    }
    return res;
  };
  const h1 = harness();
  const ownerId = (await h1.call("register", { url: server.url, setupCode: server.setupCode("admin"), username: "olga", displayName: "Ольга", password: "olga password 1", deviceName: "Мак" })).account.serverId;
  const projectId = (await h1.call("projectCreate", { serverId: ownerId, name: "Проект 2", spaceId: "pabcdefghijklmno" })).project.projectId;
  const h2 = harness({ fetchImpl: hostile });
  const reg2 = await h2.call("register", { url: server.url, setupCode: server.setupCode("user"), username: "petya", displayName: "Петя", password: "petya password 1", deviceName: "Мак" });
  const victimId = reg2.account.serverId;
  assert.equal((await h2.call("inviteAccept", { serverId: victimId, code: (await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "editor" })).code })).ok, true);
  assert.equal((await h2.call("projectOpen", { serverId: victimId, projectId })).project.keyVersion, 1);
  // A member's code: a key of their own for the project at version 2; the server hides the project from the list.
  const evil = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "t", username: "evil", displayName: "evil", password: "evil password 1",
    invite: codes.parseServerCode((await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "editor" })).code).invite });
  const evilKeys = account.openAccountView(await request({ url: server.url, method: "GET", path: "/v1/account", token: evil.session.token }), evil.session.accountKey);
  const evilOpened = await project.openProject({ session: evil.session, projectId, accountKeys: async () => evilKeys });
  const evilKey = c.newProjectKey();
  const secrets = c.newInviteSecrets();
  const meta = project.metaBody(evilOpened.meta, evilOpened.owners);
  state.hide = projectId;
  state.accept = {
    projectId, keyVersion: 2, role: "editor", invitedBy: evil.session.accountId,
    keyBlobEnc: c.b64u(c.sealInviteKey({ secret: secrets.secret, projectId, keyVersion: 2, projectKey: evilKey, meta })),
    metaEnc: c.b64u(c.sealProjectMeta({ projectKey: evilKey, projectId, keyVersion: 2, meta })),
  };
  const code = codes.formatInviteCode({ url: server.url, inviteId: nodeCrypto.randomBytes(16).toString("hex"), token: secrets.token, secret: secrets.secret });
  // Refused (no owner this device trusts signed it), and the account leaves again rather than stay without a key.
  assert.deepEqual(await h2.call("inviteAccept", { serverId: victimId, code }), { ok: false, error: { code: "invite_unknown_signer" }, projectId });
  assert.equal(state.putOwnKey, false, "no own wrap of the member-made key");
  state.hide = null;
  state.accept = null;
  assert.deepEqual((await h1.call("members", { serverId: ownerId, projectId })).members.map((m) => m.username).sort(), ["evil", "olga"]);
  // Honest: Olga changes the key without him, then invites him again — his device knew the project (pins at 1).
  assert.equal((await h1.call("rotate", { serverId: ownerId, projectId, confirmed: await shownBy(h1, ownerId, projectId) })).rotated?.keyVersion, 2);
  const again = await h2.call("inviteAccept", { serverId: victimId, code: (await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "editor" })).code });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal((await h2.call("projectPull", { serverId: victimId, projectId, since: 0 })).keyVersion, 2, "the owner's signed invite of key 2 is trusted");
});

test("B5 recheck U5/NEW-1: an owner the key does not name removes no one and the last owner the key names cannot leave; «Назвать в ключе» fixes it", needsGo, async (t) => {
  const { h1, h2, ownerId, memberId, projectId, memberReg } = await ownerAndMember(t);
  const petyaId = memberReg.account.accountId;
  // Promoted on the server, the key change after it not made (a role change by hand on the server).
  const project = require("./clowderServer/project.cjs");
  const { request } = require("./clowderServer/http.cjs");
  const ownerSession = await account.login({ url: (await h1.call("list")).accounts[0].url, appVersion: "1.1.1", deviceName: "t", username: "olga", password: "olga password 1" });
  await project.setMemberRole({ session: ownerSession.session, projectId, accountId: petyaId, role: "owner" });
  const ownerAccountId = (await h1.call("list")).accounts[0].accountId;
  const view2 = await h2.call("members", { serverId: memberId, projectId });
  assert.deepEqual([view2.role, view2.owners], ["owner", [ownerAccountId]]);
  // Petya, an owner the key does not name: refused before anything changes.
  assert.deepEqual(await h2.call("memberRemove", { serverId: memberId, projectId, accountId: ownerAccountId, confirmed: [] }), { ok: false, error: { code: "not_key_owner" } });
  assert.equal((await h1.call("members", { serverId: ownerId, projectId })).members.length, 2, "Olga is still there");
  // Olga, the only owner the key names, cannot leave while Petya is not named.
  assert.deepEqual(await h1.call("leave", { serverId: ownerId, projectId }), { ok: false, error: { code: "last_key_owner" } });
  // «Назвать в ключе»: the role «owner» chosen again by Olga.
  const named = await h1.call("memberRole", { serverId: ownerId, projectId, accountId: petyaId, role: "owner", confirmed: await shownBy(h1, ownerId, projectId) });
  assert.equal(named.rotated?.keyVersion, 2, JSON.stringify(named));
  assert.deepEqual((await h2.call("members", { serverId: memberId, projectId })).owners.sort(), [ownerAccountId, petyaId].sort());
  assert.deepEqual(await h1.call("leave", { serverId: ownerId, projectId }), { ok: true });
  // Petya can change the key now.
  assert.equal((await h2.call("rotate", { serverId: memberId, projectId, confirmed: [] })).rotated?.keyVersion, 3);
  void request;
});

test("B5 recheck T2/T1: «Сменить ключ проекта» names no owner the server merely claims; a removed member stays excluded on every later try", needsGo, async (t) => {
  const project = require("./clowderServer/project.cjs");
  const { request } = require("./clowderServer/http.cjs");
  const server = await startLocalServer(t);
  const lies = { roleOf: null, keepListing: null };
  const hostile = async (url, init = {}) => {
    const u = new URL(url);
    const res = await fetch(url, init);
    if ((init.method ?? "GET") === "GET" && /\/members$/.test(u.pathname) && res.ok) {
      const body = await res.json();
      let members = body.members.map((m) => (m.accountId === lies.roleOf ? { ...m, role: "owner" } : m));
      if (lies.keepListing && !members.some((m) => m.accountId === lies.keepListing.accountId)) members = [...members, lies.keepListing];
      return Response.json({ ...body, members });
    }
    return res;
  };
  const h1 = harness({ fetchImpl: hostile });
  const ownerId = (await h1.call("register", { url: server.url, setupCode: server.setupCode("admin"), username: "olga", displayName: "Ольга", password: "olga password 1", deviceName: "Мак" })).account.serverId;
  const projectId = (await h1.call("projectCreate", { serverId: ownerId, name: "Проект 2", spaceId: "pabcdefghijklmno" })).project.projectId;
  const joined = [];
  for (const name of ["evil", "petya"]) {
    const h = harness();
    const reg = await h.call("register", { url: server.url, setupCode: server.setupCode("user"), username: name, displayName: name, password: `${name} password 1`, deviceName: "Мак" });
    assert.equal((await h.call("inviteAccept", { serverId: reg.account.serverId, code: (await h1.call("inviteCreate", { serverId: ownerId, projectId, role: "editor" })).code })).ok, true);
    joined.push(reg.account.accountId);
  }
  const [evilId, petyaId] = joined;
  // The server says evil is an owner: the key change names only Olga.
  lies.roleOf = evilId;
  const rotated = await h1.call("rotate", { serverId: ownerId, projectId, confirmed: await shownBy(h1, ownerId, projectId) });
  assert.equal(rotated.rotated?.keyVersion, 2, JSON.stringify(rotated));
  assert.deepEqual((await h1.call("members", { serverId: ownerId, projectId })).owners, [(await h1.call("list")).accounts[0].accountId]);
  lies.roleOf = null;
  // Petya removed; the server keeps listing him (his entry as before) — every later try refuses.
  const ownerSession = (await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "t", username: "olga", password: "olga password 1" })).session;
  const raw = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/members`, token: ownerSession.token });
  lies.keepListing = raw.members.find((m) => m.accountId === petyaId);
  const removed = await h1.call("memberRemove", { serverId: ownerId, projectId, accountId: petyaId, confirmed: await shownBy(h1, ownerId, projectId, petyaId) });
  assert.deepEqual(removed.rotateError, { code: "removed_still_listed", accountIds: [petyaId] });
  const retry = await h1.call("rotate", { serverId: ownerId, projectId, confirmed: await shownBy(h1, ownerId, projectId) });
  assert.deepEqual(retry, { ok: false, error: { code: "removed_still_listed", accountIds: [petyaId] } }, "the notice's retry does not hand him the key");
  // A time of joining the server makes up is no new invite (B5 recheck 2): still refused.
  lies.keepListing = { ...lies.keepListing, addedAt: lies.keepListing.addedAt + 1000 };
  assert.equal((await h1.call("rotate", { serverId: ownerId, projectId, confirmed: await shownBy(h1, ownerId, projectId) })).error?.code, "removed_still_listed");
  // Once the server stops listing him, the key changes without him.
  lies.keepListing = null;
  const done = await h1.call("rotate", { serverId: ownerId, projectId, confirmed: await shownBy(h1, ownerId, projectId) });
  assert.deepEqual(done.rotated?.recipients.map((r) => r.accountId), [evilId]);
  void project;
});

// --- B5 review, second check of the fixes (10a2ade) ---------------------------------------------

/** A person's account on a device of its own; `call(ch, input)` names the server. */
async function person(server, name, role = "user", opts = {}) {
  const h = harness(opts);
  const reg = await h.call("register", { url: server.url, setupCode: server.setupCode(role), username: name, displayName: name, password: `${name} password 1`, deviceName: "Мак" });
  assert.equal(reg.ok, true, JSON.stringify(reg));
  return { h, name, accountId: reg.account.accountId, serverId: reg.account.serverId, call: (ch, input = {}) => h.call(ch, { serverId: reg.account.serverId, ...input }) };
}

/** The same account on another device of the person. */
async function otherDeviceOf(server, who, opts = {}) {
  const h = harness(opts);
  const res = await h.call("login", { url: server.url, username: who.name, password: `${who.name} password 1`, deviceName: "Второй" });
  assert.equal(res.ok, true, JSON.stringify(res));
  return { ...who, h, serverId: res.account.serverId, call: (ch, input = {}) => h.call(ch, { serverId: res.account.serverId, ...input }) };
}

const confirmedBy = (who, projectId, exceptId) => shownBy(who.h, who.serverId, projectId, exceptId);

/**
 * A member (registered by an invite, by hand) who makes codes of their own for the project — or, with no
 * `owner`, an account that is no member at all (`meta`: the project's meta as it knows it).
 */
async function memberByHand(server, owner, projectId, name = "evil", knownMeta = null) {
  const c = require("./clowderServer/crypto.cjs");
  const codes = require("./clowderServer/codes.cjs");
  const project = require("./clowderServer/project.cjs");
  const { request } = require("./clowderServer/http.cjs");
  const reg = await account.register({ url: server.url, appVersion: "1.1.1", deviceName: "t", username: name, displayName: name, password: `${name} password 1`,
    ...(owner
      ? { invite: codes.parseServerCode((await owner.call("inviteCreate", { projectId, role: "editor" })).code).invite }
      : { setupCode: server.setupCode("user") }) });
  const keys = account.openAccountView(await request({ url: server.url, method: "GET", path: "/v1/account", token: reg.session.token }), reg.session.accountKey);
  const opened = () => project.openProject({ session: reg.session, projectId, accountKeys: async () => keys });
  /** A code for `projectKey` at `keyVersion` naming this member the only owner, endorsed by it; and the accept the server answers with it. */
  const code = async ({ keyVersion, projectKey }) => {
    const owners = [{ accountId: reg.session.accountId, signPub: keys.signPub }];
    const meta = project.metaBody(knownMeta ?? (await opened()).meta, owners);
    const secrets = c.newInviteSecrets();
    const endorsement = c.endorseKey({ signer: { accountId: reg.session.accountId, signPriv: keys.signPriv }, projectId, keyVersion, projectKey, owners });
    const metaEnc = c.b64u(c.sealProjectMeta({ projectKey, projectId, keyVersion, meta }));
    return {
      code: codes.formatInviteCode({ url: server.url, inviteId: nodeCrypto.randomBytes(16).toString("hex"), token: secrets.token, secret: secrets.secret }),
      accept: { projectId, keyVersion, role: "editor", invitedBy: reg.session.accountId, metaEnc,
        keyBlobEnc: c.b64u(c.sealInviteKey({ secret: secrets.secret, projectId, keyVersion, projectKey, meta, endorsement })) },
    };
  };
  return { accountId: reg.session.accountId, opened, code };
}

for (const hiddenWraps of [false, true]) {
  test(`B5 recheck 2 T6: a device that never opened the project, the server hiding it${hiddenWraps ? " and the account's own wraps" : ""} — ${hiddenWraps ? "a first contact takes the member's code, the device that knew the project does not" : "the own wraps are the root: the member's code is refused"}`, needsGo, async (t) => {
    const c = require("./clowderServer/crypto.cjs");
    const server = await startLocalServer(t);
    const lie = { projectId: null, accept: null, hideKeys: hiddenWraps, ownWrap: null, plant: null };
    const hostile = (device) => async (url, init = {}) => {
      const u = new URL(url);
      const method = init.method ?? "GET";
      const atB = device === "B" && lie.accept;
      if (atB && method === "POST" && u.pathname === "/v1/invites/accept") return Response.json(lie.accept);
      if (atB && method === "PUT" && u.pathname === `/v1/projects/${lie.projectId}/members/me/key`) {
        lie.ownWrap = JSON.parse(init.body);
        return new Response(null, { status: 204 });
      }
      // A refusal's «leave» is swallowed: the server keeps the account in (as a hostile one would).
      if (atB && method === "DELETE" && u.pathname.startsWith(`/v1/projects/${lie.projectId}/members/`)) return new Response(null, { status: 204 });
      const res = await fetch(url, init);
      if (!res.ok || method !== "GET") return res;
      if (atB && u.pathname === "/v1/projects") {
        const body = await res.json();
        return Response.json({ ...body, projects: body.projects.filter((p) => p.id !== lie.projectId) });
      }
      if (atB && lie.hideKeys && u.pathname === `/v1/projects/${lie.projectId}/keys`) return Response.json({ ...(await res.json()), keys: [] });
      // Device A is then handed the own wrap device B put, as the current key 2.
      if (device === "A" && lie.plant && u.pathname === `/v1/projects/${lie.projectId}`) {
        return Response.json({ ...(await res.json()), keyVersion: 2, wrappedKey: lie.plant.wrappedKey, metaEnc: lie.plant.metaEnc });
      }
      if (device === "A" && lie.plant && u.pathname === `/v1/projects/${lie.projectId}/keys`) {
        const body = await res.json();
        return Response.json({ keyVersion: 2, keys: [...body.keys, { keyVersion: 2, wrappedKey: lie.plant.wrappedKey, wrappedBy: "x", createdAt: 1 }] });
      }
      if (device === "A" && lie.plant && u.pathname === `/v1/projects/${lie.projectId}/changes`) return Response.json({ ...(await res.json()), keyVersion: 2 });
      return res;
    };
    const olga = await person(server, "olga", "admin");
    const projectId = (await olga.call("projectCreate", { name: "P", spaceId: "pabcdefghijklmno" })).project.projectId;
    const deviceA = await person(server, "petya", "user", { fetchImpl: hostile("A") });
    assert.equal((await deviceA.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
    assert.equal((await deviceA.call("projectOpen", { projectId })).project.keyVersion, 1, "device A pins the project (owners: Olga)");
    const deviceB = await otherDeviceOf(server, deviceA, { fetchImpl: hostile("B") });
    const evil = await memberByHand(server, olga, projectId);
    const made = await evil.code({ keyVersion: 2, projectKey: c.newProjectKey() });
    Object.assign(lie, { projectId, accept: made.accept });
    const accepted = await deviceB.call("inviteAccept", { code: made.code });
    lie.accept = null;
    if (!hiddenWraps) {
      assert.deepEqual(accepted, { ok: false, error: { code: "invite_unknown_signer" }, projectId });
      assert.equal(lie.ownWrap, null, "no own wrap of the member's key");
      return;
    }
    // Residual risk (server-design 15.3): with nothing to go by, the code's own owners are the first contact.
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.ok(lie.ownWrap, "device B put the account's own wrap of the member's key");
    lie.plant = { wrappedKey: lie.ownWrap.wrappedKey, metaEnc: made.accept.metaEnc };
    // Device A takes no key the owners it pinned did not endorse: the person is told, and decides (recheck 3).
    assert.deepEqual(await deviceA.call("projectOpen", { projectId }), { ok: false, error: { code: "project_key_owner_unknown" } });
  });
}

test("B5 recheck 2 T6: the current key in a member's code naming other owners — refused on a device that pinned it; no own wrap names the member an owner", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const lie = { projectId: null, accept: null, ownWrap: false };
  const hostile = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    if (lie.accept && method === "POST" && u.pathname === "/v1/invites/accept") return Response.json(lie.accept);
    if (lie.accept && method === "PUT" && u.pathname.endsWith("/members/me/key")) lie.ownWrap = true;
    if (lie.accept && method === "DELETE" && u.pathname.startsWith(`/v1/projects/${lie.projectId}/members/`)) return new Response(null, { status: 204 });
    const res = await fetch(url, init);
    if (lie.accept && method === "GET" && u.pathname === "/v1/projects" && res.ok) {
      const body = await res.json();
      return Response.json({ ...body, projects: body.projects.filter((p) => p.id !== lie.projectId) });
    }
    return res;
  };
  const olga = await person(server, "olga", "admin");
  const projectId = (await olga.call("projectCreate", { name: "P", spaceId: "pabcdefghijklmno" })).project.projectId;
  const petya = await person(server, "petya", "user", { fetchImpl: hostile });
  assert.equal((await petya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  const vasya = await person(server, "vasya");
  assert.equal((await vasya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  const evil = await memberByHand(server, olga, projectId);
  assert.equal((await olga.call("memberRemove", { projectId, accountId: vasya.accountId, confirmed: await confirmedBy(olga, projectId, vasya.accountId) })).rotated?.keyVersion, 2);
  assert.deepEqual((await petya.call("projectOpen", { projectId })).project.keyVersion, 2, "Petya's device pins key 2 (owners: Olga)");
  const evilOpened = await evil.opened();
  const made = await evil.code({ keyVersion: 2, projectKey: evilOpened.keys.get(2) });
  Object.assign(lie, { projectId, accept: made.accept });
  assert.deepEqual(await petya.call("inviteAccept", { code: made.code }), { ok: false, error: { code: "invite_unknown_signer" }, projectId });
  lie.accept = null;
  assert.equal(lie.ownWrap, false, "no own wrap of key 2 naming evil");
  const opened = await petya.call("projectOpen", { projectId });
  assert.deepEqual([opened.project?.keyVersion, opened.project?.owners], [2, [olga.accountId]], JSON.stringify(opened));
});

test("B5 recheck 2 N1: a former member invited again by an owner the device never knew — refused with no key left behind; «Забыть проект на этом устройстве», then taken", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const olga = await person(server, "olga", "admin");
  const petya = await person(server, "petya");
  const vasya = await person(server, "vasya");
  const projectId = (await olga.call("projectCreate", { name: "P", spaceId: "pabcdefghijklmno" })).project.projectId;
  assert.equal((await vasya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  assert.equal((await vasya.call("projectOpen", { projectId })).project.keyVersion, 1, "Vasya's device pins the project (owners: Olga)");
  assert.equal((await olga.call("memberRemove", { projectId, accountId: vasya.accountId, confirmed: await confirmedBy(olga, projectId, vasya.accountId) })).rotated?.keyVersion, 2);
  assert.equal((await petya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  assert.equal((await olga.call("memberRole", { projectId, accountId: petya.accountId, role: "owner", confirmed: await confirmedBy(olga, projectId) })).rotated?.keyVersion, 3);
  assert.deepEqual(await olga.call("leave", { projectId }), { ok: true });
  assert.equal((await petya.call("rotate", { projectId, confirmed: await confirmedBy(petya, projectId) })).rotated?.keyVersion, 4);
  // Petya, the only owner now, invites Vasya: his device pinned Olga's word only.
  assert.deepEqual(await vasya.call("inviteAccept", { code: (await petya.call("inviteCreate", { projectId, role: "editor" })).code }),
    { ok: false, error: { code: "invite_unknown_signer" }, projectId });
  assert.deepEqual((await petya.call("members", { projectId })).members.map((m) => m.username), ["petya"], "Vasya is not left a member without a key");
  assert.deepEqual(await vasya.call("forgetProject", { projectId }), { ok: true });
  const again = await vasya.call("inviteAccept", { code: (await petya.call("inviteCreate", { projectId, role: "editor" })).code });
  assert.equal(again.ok, true, JSON.stringify(again));
  const opened = await vasya.call("projectOpen", { projectId });
  assert.deepEqual([opened.project?.keyVersion, opened.project?.owners], [4, [petya.accountId]]);
});

test("B5 recheck 2 N2: a removal whose DELETE does not go through remembers no one as removed — later key changes still go", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const flags = { failDelete: 0 };
  const flaky = async (url, init = {}) => {
    if (flags.failDelete > 0 && init.method === "DELETE" && /\/members\/[0-9a-f]{32}$/.test(new URL(url).pathname)) {
      flags.failDelete -= 1;
      throw new TypeError("fetch failed");
    }
    return fetch(url, init);
  };
  const olga = await person(server, "olga", "admin", { fetchImpl: flaky });
  const projectId = (await olga.call("projectCreate", { name: "P", spaceId: "pabcdefghijklmno" })).project.projectId;
  const [vasya, kolya] = [await person(server, "vasya"), await person(server, "kolya")];
  for (const who of [vasya, kolya]) assert.equal((await who.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  flags.failDelete = 1;
  const failed = await olga.call("memberRemove", { projectId, accountId: vasya.accountId, confirmed: await confirmedBy(olga, projectId, vasya.accountId) });
  assert.equal(failed.ok, false, JSON.stringify(failed));
  const removed = await olga.call("memberRemove", { projectId, accountId: kolya.accountId, confirmed: await confirmedBy(olga, projectId, kolya.accountId) });
  assert.deepEqual(removed.rotated?.recipients.map((r) => r.accountId), [vasya.accountId], JSON.stringify(removed));
  assert.equal((await olga.call("rotate", { projectId, confirmed: await confirmedBy(olga, projectId) })).rotated?.keyVersion, 3);
});

test("B5 recheck 2 T1: a removed member invited again before the key changed — «Они приглашены снова» lets the next key reach them", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const flags = { failRotate: 0 };
  const flaky = async (url, init = {}) => {
    if (flags.failRotate > 0 && init.method === "POST" && new URL(url).pathname.endsWith("/rotate")) {
      flags.failRotate -= 1;
      throw new TypeError("fetch failed");
    }
    return fetch(url, init);
  };
  const olga = await person(server, "olga", "admin", { fetchImpl: flaky });
  const projectId = (await olga.call("projectCreate", { name: "P", spaceId: "pabcdefghijklmno" })).project.projectId;
  const vasya = await person(server, "vasya");
  assert.equal((await vasya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  flags.failRotate = 1;
  const removed = await olga.call("memberRemove", { projectId, accountId: vasya.accountId, confirmed: [] });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.ok(removed.rotateError, "the key change did not go");
  const again = await vasya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(await olga.call("rotate", { projectId, confirmed: await confirmedBy(olga, projectId) }),
    { ok: false, error: { code: "removed_still_listed", accountIds: [vasya.accountId] } });
  assert.deepEqual(await olga.call("letRemovedBack", { projectId, accountId: vasya.accountId }), { ok: true });
  const rotated = await olga.call("rotate", { projectId, confirmed: await confirmedBy(olga, projectId) });
  assert.deepEqual(rotated.rotated?.recipients.map((r) => r.accountId), [vasya.accountId], JSON.stringify(rotated));
  assert.equal((await vasya.call("projectOpen", { projectId })).project?.keyVersion, 2);
});

// --- B5 review, third check (the second check's fixes) -----------------------------------------

test("B5 recheck 3 P2: a re-invite taken on another device of the account — the device that knew the former owners says so; «Забыть проект» opens it", needsGo, async (t) => {
  const server = await startLocalServer(t);
  const olga = await person(server, "olga", "admin");
  const petya = await person(server, "petya");
  const vasya = await person(server, "vasya");
  const projectId = (await olga.call("projectCreate", { name: "P", spaceId: "pabcdefghijklmno" })).project.projectId;
  assert.equal((await vasya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  assert.equal((await vasya.call("projectOpen", { projectId })).project.keyVersion, 1, "Vasya's first device pins the project (owners: Olga)");
  assert.equal((await olga.call("memberRemove", { projectId, accountId: vasya.accountId, confirmed: await confirmedBy(olga, projectId, vasya.accountId) })).rotated?.keyVersion, 2);
  assert.equal((await petya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  assert.equal((await olga.call("memberRole", { projectId, accountId: petya.accountId, role: "owner", confirmed: await confirmedBy(olga, projectId) })).rotated?.keyVersion, 3);
  assert.deepEqual(await olga.call("leave", { projectId }), { ok: true });
  assert.equal((await petya.call("rotate", { projectId, confirmed: await confirmedBy(petya, projectId) })).rotated?.keyVersion, 4);
  const laptop = await otherDeviceOf(server, vasya);
  assert.equal((await laptop.call("inviteAccept", { code: (await petya.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  assert.deepEqual(await vasya.call("projectOpen", { projectId }), { ok: false, error: { code: "project_key_owner_unknown" } });
  assert.deepEqual(await vasya.call("forgetProject", { projectId }), { ok: true });
  const opened = await vasya.call("projectOpen", { projectId });
  assert.deepEqual([opened.project?.keyVersion, opened.project?.owners], [4, [petya.accountId]]);
});

test("B5 recheck 3 P3: a project of the B4 build (its pin names no owners) — no code of a newer key is taken", needsGo, async (t) => {
  const c = require("./clowderServer/crypto.cjs");
  const project = require("./clowderServer/project.cjs");
  const { request } = require("./clowderServer/http.cjs");
  const server = await startLocalServer(t);
  const lie = { projectId: null, accept: null, ownWrap: false };
  const hostile = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    if (lie.accept && method === "POST" && u.pathname === "/v1/invites/accept") return Response.json(lie.accept);
    if (lie.accept && method === "PUT" && u.pathname.endsWith("/members/me/key")) lie.ownWrap = true;
    if (lie.accept && method === "DELETE" && u.pathname.startsWith(`/v1/projects/${lie.projectId}/members/`)) return new Response(null, { status: 204 });
    const res = await fetch(url, init);
    if (lie.accept && method === "GET" && u.pathname === "/v1/projects" && res.ok) {
      const body = await res.json();
      return Response.json({ ...body, projects: body.projects.filter((p) => p.id !== lie.projectId) });
    }
    return res;
  };
  const olga = await person(server, "olga", "admin", { fetchImpl: hostile });
  // Made by the B4 build: the own wrap and the meta name no owners.
  const session = (await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "t", username: "olga", password: "olga password 1" })).session;
  const keys = account.openAccountView(await request({ url: server.url, method: "GET", path: "/v1/account", token: session.token }), session.accountKey);
  const projectId = nodeCrypto.randomBytes(16).toString("hex");
  const projectKey = c.newProjectKey();
  const meta = { name: "B4", spaceId: "pabcdefghijklmno", pathKey: nodeCrypto.randomBytes(32) };
  await request({ url: server.url, method: "POST", path: "/v1/projects", token: session.token, body: {
    id: projectId,
    metaEnc: c.b64u(c.sealProjectMeta({ projectKey, projectId, keyVersion: 1, meta: project.metaBody(meta) })),
    wrappedKey: c.b64u(c.selfWrapProjectKey({ accountKey: session.accountKey, projectKey, projectId, keyVersion: 1, accountId: session.accountId })),
    keyBindingEnc: c.b64u(c.sealKeyBinding({ projectKey, projectId, keyVersion: 1, accountId: session.accountId, boxPub: keys.boxPub, signPub: keys.signPub })),
  } });
  assert.equal((await olga.call("projectOpen", { projectId })).project?.keyVersion, 1);
  // An account that is no member, with the server: a code of key 2, itself the owner.
  const stranger = await memberByHand(server, null, projectId, "evil", meta);
  const made = await stranger.code({ keyVersion: 2, projectKey: c.newProjectKey() });
  Object.assign(lie, { projectId, accept: made.accept });
  assert.deepEqual(await olga.call("inviteAccept", { code: made.code }), { ok: false, error: { code: "invite_unknown_signer" }, projectId });
  lie.accept = null;
  assert.equal(lie.ownWrap, false, "no own wrap of the stranger's key");
});

test("B5 recheck 3 P4: the own wrap after an owner's hand-over did not go — the next open still takes the pinned key and puts it again", needsGo, async (t) => {
  const c = require("./clowderServer/crypto.cjs");
  const { request } = require("./clowderServer/http.cjs");
  const server = await startLocalServer(t);
  const flags = { failPut: 0 };
  const flaky = async (url, init = {}) => {
    if (flags.failPut > 0 && init.method === "PUT" && new URL(url).pathname.endsWith("/members/me/key")) {
      flags.failPut -= 1;
      throw new TypeError("fetch failed");
    }
    return fetch(url, init);
  };
  const olga = await person(server, "olga", "admin");
  const projectId = (await olga.call("projectCreate", { name: "P", spaceId: "pabcdefghijklmno" })).project.projectId;
  const vasya = await person(server, "vasya", "user", { fetchImpl: flaky });
  assert.equal((await vasya.call("inviteAccept", { code: (await olga.call("inviteCreate", { projectId, role: "editor" })).code })).ok, true);
  assert.equal((await vasya.call("projectOpen", { projectId })).project.keyVersion, 1);
  assert.equal((await olga.call("rotate", { projectId, confirmed: await confirmedBy(olga, projectId) })).rotated?.keyVersion, 2);
  flags.failPut = 1;
  assert.equal((await vasya.call("projectOpen", { projectId })).project?.keyVersion, 2);
  assert.equal((await vasya.call("projectOpen", { projectId })).project?.keyVersion, 2, "the pinned key of the hand-over");
  const session = (await account.login({ url: server.url, appVersion: "1.1.1", deviceName: "t", username: "vasya", password: "vasya password 1" })).session;
  const mine = await request({ url: server.url, method: "GET", path: `/v1/projects/${projectId}/keys`, token: session.token });
  assert.equal(c.isSelfWrap(c.fromB64u(mine.keys.find((k) => k.keyVersion === 2).wrappedKey)), true, "the own wrap went this time");
});

test("RD-1: after memberRemove, projectPush refuses with rotation_needed until the key rotates above the removal version, even if server hides rotationPending", async () => {
  const c = require("./clowderServer/crypto.cjs");
  const { createAccountStore } = require("./clowderServer/accountStore.cjs");
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-rd1-"));
  const safeStorage = fakeSafeStorage();
  const store = createAccountStore({ dir: userData, safeStorage });

  const ownerId = "1".repeat(32);
  const petyaId = "2".repeat(32);
  const projectId = "a".repeat(32);
  const serverUrl = "https://clowder.example";
  const accountKey = nodeCrypto.randomBytes(32);
  const b64u = (b) => Buffer.from(b).toString("base64url");
  const ownerKeys = c.newKeyPairs();
  const petyaKeys = c.newKeyPairs();
  const { serverId } = store.save({
    url: serverUrl,
    username: "olga",
    displayName: "Olga",
    accountId: ownerId,
    serverRole: "admin",
    deviceId: "d".repeat(32),
    deviceName: "mac",
    token: "tok-1",
    sessionId: "s-1",
    accountKey,
    signPub: ownerKeys.signPub,
    boxPub: ownerKeys.boxPub,
    privateKeysEnc: b64u(c.seal(accountKey, Buffer.from(JSON.stringify({ v: 1, box: b64u(ownerKeys.boxPriv), sign: b64u(ownerKeys.signPriv) })), c.frame("clowder/private-keys/v1"))),
    recoveryConfirmed: true,
  });

  const k1 = c.newProjectKey();
  const k2 = c.newProjectKey();
  const pathKey = nodeCrypto.randomBytes(32);
  const owners = [{ accountId: ownerId, signPub: ownerKeys.signPub }];
  const metaBody = { v: 1, name: "P", spaceId: "pabcdefghijklmno", pathKey: b64u(pathKey), owners: c.ownersToJson(owners) };
  const meta1 = c.sealProjectMeta({ projectId, keyVersion: 1, projectKey: k1, meta: metaBody });
  const meta2 = c.sealProjectMeta({ projectId, keyVersion: 2, projectKey: k2, meta: metaBody });
  const endorse1 = c.endorseKey({ signer: { accountId: ownerId, signPriv: ownerKeys.signPriv }, projectId, keyVersion: 1, projectKey: k1, owners });
  const wrap1 = c.selfWrapProjectKey({ accountKey, projectKey: k1, projectId, keyVersion: 1, accountId: ownerId, owners, endorsement: endorse1 });
  const wrap2 = c.selfWrapProjectKey({
    accountKey, projectKey: k2, projectId, keyVersion: 2, accountId: ownerId, owners,
    endorsement: c.endorseKey({ signer: { accountId: ownerId, signPriv: ownerKeys.signPriv }, projectId, keyVersion: 2, projectKey: k2, owners, prevPin: c.projectKeyPin({ projectKey: k1, projectId, keyVersion: 1 }) }),
  });
  const bindPetya1 = c.sealKeyBinding({ projectKey: k1, projectId, keyVersion: 1, accountId: petyaId, boxPub: petyaKeys.boxPub, signPub: petyaKeys.signPub });

  const state = { keyVersion: 1, pushes: 0, petyaRemoved: false };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    const method = init.method || "GET";
    if (method === "GET" && pathname === "/v1/account") {
      return json(200, {
        accountId: ownerId, username: "olga", displayName: "Olga", serverRole: "admin",
        boxPub: b64u(ownerKeys.boxPub), signPub: b64u(ownerKeys.signPub),
        privateKeysEnc: b64u(c.seal(accountKey, Buffer.from(JSON.stringify({ v: 1, box: b64u(ownerKeys.boxPriv), sign: b64u(ownerKeys.signPriv) })), c.frame("clowder/private-keys/v1"))),
      });
    }
    if (method === "GET" && pathname === `/v1/projects/${projectId}`) {
      const v = state.keyVersion;
      return json(200, {
        id: projectId, name: "P", spaceId: "pabcdefghijklmno", role: "owner", keyVersion: v, seq: 0,
        rotationPending: false, rotationSuggested: false, membersEpoch: 1,
        wrappedKey: b64u(v === 1 ? wrap1 : wrap2),
        metaEnc: b64u(v === 1 ? meta1 : meta2),
      });
    }
    if (method === "GET" && pathname === `/v1/projects/${projectId}/keys`) {
      const keys = [{ keyVersion: 1, wrappedKey: b64u(wrap1) }];
      if (state.keyVersion >= 2) keys.push({ keyVersion: 2, wrappedKey: b64u(wrap2) });
      return json(200, { keyVersion: state.keyVersion, keys });
    }
    if (method === "GET" && pathname === `/v1/projects/${projectId}/members`) {
      const members = [{ accountId: ownerId, username: "olga", displayName: "Olga", role: "owner", boxPub: b64u(ownerKeys.boxPub), signPub: b64u(ownerKeys.signPub), addedAt: 1, hasCurrentKey: true, binding: null }];
      if (!state.petyaRemoved) {
        members.push({ accountId: petyaId, username: "petya", displayName: "Petya", role: "editor", boxPub: b64u(petyaKeys.boxPub), signPub: b64u(petyaKeys.signPub), addedAt: 2, hasCurrentKey: true, binding: b64u(bindPetya1) });
      }
      return json(200, { keyVersion: state.keyVersion, membersEpoch: 1, rotationPending: false, rotationSuggested: false, members });
    }
    if (method === "DELETE" && pathname === `/v1/projects/${projectId}/members/${petyaId}`) {
      state.petyaRemoved = true;
      return json(200, {});
    }
    if (method === "POST" && pathname === `/v1/projects/${projectId}/rotate`) {
      return json(500, { code: "internal" });
    }
    if (method === "POST" && pathname === `/v1/projects/${projectId}/batch`) {
      const reqBody = JSON.parse(init.body);
      state.pushes += 1;
      return json(200, { seq: 1, results: reqBody.ops.map((op) => ({ itemId: op.itemId, revision: op.baseRevision + 1, seq: 1 })) });
    }
    throw new Error(`unexpected ${method} ${pathname}`);
  };

  const h = harness({ userData, safeStorage, fetchImpl });
  const removed = await h.call("memberRemove", { serverId, projectId, accountId: petyaId, confirmed: [] });
  assert.equal(removed.ok, true);
  assert.ok(removed.rotateError, "rotate failed as simulated");

  const membersView = await h.call("members", { serverId, projectId });
  assert.equal(membersView.ok, true);
  assert.equal(membersView.rotationPending, false);
  assert.equal(membersView.rotationOwed, true, "local flag marks rotation owed despite server hiding rotationPending");

  const pushed = await h.call("projectPush", { serverId, projectId, ops: [{ op: "put", kind: "hosts", key: "h1", baseRevision: 0, data: { id: "h1" } }] });
  assert.deepEqual(pushed, { ok: false, error: { code: "rotation_needed" } });
  assert.equal(state.pushes, 0, "nothing sent under old key");

  // Another owner/device rotates the key to v2: this device's push now succeeds and rotationOwed clears.
  state.keyVersion = 2;
  const pushedAfter = await h.call("projectPush", { serverId, projectId, ops: [{ op: "put", kind: "hosts", key: "h1", baseRevision: 0, data: { id: "h1" } }] });
  assert.equal(pushedAfter.ok, true, JSON.stringify(pushedAfter));
  assert.equal(state.pushes, 1);
  const membersAfter = await h.call("members", { serverId, projectId });
  assert.equal(membersAfter.rotationOwed, false);
});

async function mockBridgeProject({ role = "viewer", failChanges = false, failRotate = false } = {}) {
  const c = require("./clowderServer/crypto.cjs");
  const { createAccountStore } = require("./clowderServer/accountStore.cjs");
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-bridge-mock-"));
  const safeStorage = fakeSafeStorage();
  const store = createAccountStore({ dir: userData, safeStorage });
  const accountId = "a".repeat(32);
  const memberId = "b".repeat(32);
  const projectId = "c".repeat(32);
  const acc = await c.newAccount("test password 1");
  const accountKey = acc.accountKey;
  const keys = acc.keys;
  const projectKey = c.newProjectKey();
  const pathKey = c.newProjectKey();
  const owners = [{ accountId, signPub: keys.signPub }];
  const meta = { name: "Mock", spaceId: "pabcdefghijklmno", pathKey: c.b64u(pathKey), owners: c.ownersToJson(owners) };
  const wrappedKey = c.b64u(c.selfWrapProjectKey({ accountKey, projectKey, projectId, keyVersion: 1, accountId, owners }));
  const metaEnc = c.b64u(c.sealProjectMeta({ projectKey, projectId, keyVersion: 1, meta }));
  const { serverId } = store.save({
    url: "https://mock.example.com",
    accountId,
    username: "olga",
    displayName: "Olga",
    serverRole: "user",
    canCreateProjects: true,
    instanceId: "i".repeat(32),
    serverVersion: "1.0.0",
    sessionId: "s".repeat(32),
    token: nodeCrypto.randomBytes(32),
    accountKey,
  }, { deviceName: "Test" });

  const state = { role, failChanges, failRotate, changes: [] };
  const h9Plain = Buffer.from(JSON.stringify({ v: 1, kind: "hosts", key: "h9", data: { id: "h9", label: "Host 9", group: "Infra", password: "pw9" } }), "utf8");
  state.changes.push({
    itemId: "h9",
    revision: 1,
    seq: 1,
    keyVersion: 1,
    deleted: false,
    authorId: accountId,
    updatedAt: 1000,
    ciphertext: c.b64u(c.sealItem({ projectKey, projectId, itemId: "h9", revision: 1, keyVersion: 1, plaintext: h9Plain })),
  });

  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/info") return Response.json({ name: "clowder-server", apiVersion: 1, instanceId: "i".repeat(32), version: "1.0.0" });
    if (pathname === "/v1/account") {
      return Response.json({
        privateKeysEnc: c.b64u(acc.register.privateKeysEnc),
        boxPub: c.b64u(keys.boxPub),
        signPub: c.b64u(keys.signPub),
      });
    }
    if (pathname === `/v1/projects/${projectId}`) {
      return Response.json({
        id: projectId, name: "Mock", spaceId: "pabcdefghijklmno", role: state.role,
        keyVersion: 1, wrappedKey, metaEnc, membersEpoch: 1,
      });
    }
    if (pathname === `/v1/projects/${projectId}/keys`) {
      return Response.json({ keyVersion: 1, keys: [{ keyVersion: 1, wrappedKey, metaEnc }] });
    }
    if (pathname === `/v1/projects/${projectId}/changes`) {
      if (state.failChanges) return Response.json({ error: "internal" }, { status: 500 });
      return Response.json({ keyVersion: 1, projectSeq: state.changes.length, more: false, changes: state.changes });
    }
    if (pathname === `/v1/projects/${projectId}/batch`) {
      if (state.role === "viewer") return Response.json({ error: "forbidden_role" }, { status: 403 });
      return Response.json({ ok: true, results: [] });
    }
    if (pathname === `/v1/projects/${projectId}/members` && (!init.method || init.method === "GET")) {
      return Response.json({
        keyVersion: 1,
        membersEpoch: 1,
        members: [{ accountId, username: "olga", displayName: "Olga", role: state.role, boxPub: c.b64u(keys.boxPub), signPub: c.b64u(keys.signPub) }],
      });
    }
    if (pathname === `/v1/projects/${projectId}/members/${memberId}` && init.method === "DELETE") {
      return Response.json({ ok: true });
    }
    if (pathname === `/v1/projects/${projectId}/rotate` && init.method === "POST") {
      if (state.failRotate) return Response.json({ error: "internal" }, { status: 500 });
      return Response.json({ keyVersion: 2 });
    }
    return Response.json({ code: "not_found" }, { status: 404 });
  };

  const h = harness({ userData, safeStorage, fetchImpl });
  return { h, state, serverId, projectId, memberId };
}

test("MB-2: role changes on the server update on the next projectPull and drop cache on forbidden_role", async () => {
  const { h, state, serverId, projectId } = await mockBridgeProject({ role: "viewer" });
  const pull1 = await h.call("projectPull", { serverId, projectId, since: 0 });
  assert.equal(pull1.ok, true, JSON.stringify(pull1));
  assert.equal(pull1.role, "viewer");

  // Promoted to editor (same key version): next pull sees editor without fresh: true.
  state.role = "editor";
  const pull2 = await h.call("projectPull", { serverId, projectId, since: 0 });
  assert.equal(pull2.ok, true);
  assert.equal(pull2.role, "editor");

  // Demoted back to viewer: push gets forbidden_role and clears cache, next pull sees viewer.
  state.role = "viewer";
  const push = await h.call("projectPush", {
    serverId, projectId,
    ops: [{ op: "put", kind: "hosts", key: "h1", baseRevision: 0, data: { id: "h1", label: "H1", group: "Infra" } }],
  });
  assert.equal(push.ok, false);
  assert.equal(push.error.code, "forbidden_role");
  const pull3 = await h.call("projectPull", { serverId, projectId, since: 0 });
  assert.equal(pull3.ok, true);
  assert.equal(pull3.role, "viewer");
});

test("MB-3: memberRemove returns server secret items even if rotate fails, and secrets: null when pull fails", async () => {
  const { h, state, serverId, projectId, memberId } = await mockBridgeProject({ role: "owner", failRotate: true });
  const res1 = await h.call("memberRemove", { serverId, projectId, accountId: memberId, confirmed: [] });
  assert.equal(res1.ok, true, JSON.stringify(res1));
  assert.deepEqual(res1.secrets, { items: [{ kind: "hosts", id: "h9", label: "Host 9" }], complete: true });
  assert.ok(res1.rotateError);

  state.failChanges = true;
  const res2 = await h.call("memberRemove", { serverId, projectId, accountId: memberId, confirmed: [] });
  assert.equal(res2.ok, true);
  assert.equal(res2.secrets, null);
});

test("IPC-1: register with an invite strips meta.pathKey and owners.signPub from joined", async () => {
  const c = require("./clowderServer/crypto.cjs");
  const codes = require("./clowderServer/codes.cjs");
  const project = require("./clowderServer/project.cjs");
  const { publicAccount } = (() => ({ publicAccount: null }))();
  void publicAccount;
  const projectId = "a".repeat(32);
  const inviterId = "b".repeat(32);
  const inviterKeys = c.newKeyPairs();
  const owners = [{ accountId: inviterId, signPub: inviterKeys.signPub }];
  const projectKey = c.newProjectKey();
  const secrets = c.newInviteSecrets();
  const meta = { name: "SecretProject", spaceId: "pabcdefghijklmno", pathKey: nodeCrypto.randomBytes(32) };
  const code = codes.formatInviteCode({ url: "https://clowder.example.com", inviteId: "c".repeat(32), token: secrets.token, secret: secrets.secret });
  let regBody;
  const fakeFetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/info") {
      return new Response(JSON.stringify({
        name: "clowder-server", version: "1.0.0", instanceId: "inst-1", apiVersion: 1,
        kdf: { algorithm: "argon2id", memoryKiB: 65536, passes: 3, lanes: 1 },
      }), { status: 200 });
    }
    if (pathname === "/v1/auth/register") {
      regBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        token: c.b64u(nodeCrypto.randomBytes(16)), sessionId: "s".repeat(32), accountId: "d".repeat(32), username: "ann", displayName: "Ann",
        serverRole: "user", canCreateProjects: false, expiresAt: Date.now() + 60_000,
        joined: {
          projectId, role: "editor", keyVersion: 1, invitedBy: inviterId,
          keyBlobEnc: c.b64u(c.sealInviteKey({ secret: secrets.secret, projectId, keyVersion: 1, projectKey, meta })),
          metaEnc: c.b64u(c.sealProjectMeta({ projectKey, projectId, keyVersion: 1, meta: project.metaBody(meta, owners) })),
          endorsement: c.endorseKey({ signer: { accountId: inviterId, signPriv: inviterKeys.signPriv }, projectId, keyVersion: 1, projectKey, owners }),
        },
      }), { status: 200 });
    }
    if (pathname === "/v1/account") {
      return new Response(JSON.stringify({
        accountId: "d".repeat(32), username: "ann", displayName: "Ann",
        serverRole: "user", canCreateProjects: false,
        boxPub: regBody.boxPub, signPub: regBody.signPub, privateKeysEnc: regBody.privateKeysEnc,
      }), { status: 200 });
    }
    if (pathname.endsWith("/members/me/key") && init.method === "PUT") {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
  };
  const h = harness({ fetchImpl: fakeFetch });
  const res = await h.call("register", {
    code, username: "ann", displayName: "Ann", password: "ann password 123", deviceName: "Mac",
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.joined.meta, { name: "SecretProject", spaceId: "pabcdefghijklmno" });
  const sent = JSON.stringify(res);
  for (const word of ["pathKey", "signPub", "owners", "projectKey"]) {
    assert.equal(sent.includes(`"${word}"`), false, `${word} leaked to renderer`);
  }
});

test("IPC-2: inviteAccept returns invite_refused_member when leaving fails, and leave works for project_key_missing", async () => {
  const c = require("./clowderServer/crypto.cjs");
  const codes = require("./clowderServer/codes.cjs");
  const project = require("./clowderServer/project.cjs");
  const projectId = "e".repeat(32);
  const strangerId = "f".repeat(32);
  const strangerKeys = c.newKeyPairs();
  const owners = [{ accountId: strangerId, signPub: strangerKeys.signPub }];
  const projectKey = c.newProjectKey();
  const secrets = c.newInviteSecrets();
  const meta = { name: "P", spaceId: "pabcdefghijklmno", pathKey: nodeCrypto.randomBytes(32) };
  const code = codes.formatInviteCode({ url: "https://clowder.example.com", inviteId: "1".repeat(32), token: secrets.token, secret: secrets.secret });
  const flags = { failLeave: true, deleteCalled: 0 };
  let regBody;
  const fakeFetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/v1/info") {
      return new Response(JSON.stringify({
        name: "clowder-server", version: "1.0.0", instanceId: "inst-1", apiVersion: 1,
        kdf: { algorithm: "argon2id", memoryKiB: 65536, passes: 3, lanes: 1 },
      }), { status: 200 });
    }
    if (pathname === "/v1/auth/register") {
      regBody = JSON.parse(init.body);
      return new Response(JSON.stringify({
        token: c.b64u(nodeCrypto.randomBytes(16)), sessionId: "s".repeat(32), accountId: "a".repeat(32), username: "ann", displayName: "Ann",
        serverRole: "user", canCreateProjects: false, expiresAt: Date.now() + 60_000,
      }), { status: 200 });
    }
    if (pathname === "/v1/account") {
      return new Response(JSON.stringify({
        accountId: "a".repeat(32), username: "ann", displayName: "Ann",
        serverRole: "user", canCreateProjects: false,
        boxPub: regBody.boxPub, signPub: regBody.signPub, privateKeysEnc: regBody.privateKeysEnc,
      }), { status: 200 });
    }
    if (pathname === "/v1/projects" && init.method === "GET") {
      return new Response(JSON.stringify({ projects: [] }), { status: 200 });
    }
    if (pathname === "/v1/invites/accept" && init.method === "POST") {
      return new Response(JSON.stringify({
        projectId, role: "editor", keyVersion: 1, invitedBy: strangerId,
        keyBlobEnc: c.b64u(c.sealInviteKey({ secret: secrets.secret, projectId, keyVersion: 1, projectKey, meta })),
        metaEnc: c.b64u(c.sealProjectMeta({ projectKey, projectId, keyVersion: 1, meta: project.metaBody(meta, owners) })),
        endorsement: c.endorseKey({ signer: { accountId: strangerId, signPriv: strangerKeys.signPriv }, projectId, keyVersion: 1, projectKey, owners }),
      }), { status: 200 });
    }
    if (pathname === `/v1/projects/${projectId}` && init.method === "GET") {
      return new Response(JSON.stringify({ id: projectId, role: "editor", keyVersion: 1 }), { status: 200 });
    }
    if (pathname === `/v1/projects/${projectId}/keys` && init.method === "GET") {
      return new Response(JSON.stringify({ keys: [] }), { status: 200 });
    }
    if (pathname === `/v1/projects/${projectId}/members/${"a".repeat(32)}` && init.method === "DELETE") {
      flags.deleteCalled += 1;
      if (flags.failLeave) return new Response(JSON.stringify({ error: { code: "internal" } }), { status: 500 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
  };
  const h = harness({ fetchImpl: fakeFetch });
  const reg = await h.call("register", {
    url: "https://clowder.example.com", setupCode: "setup-code-1234567890",
    username: "ann", displayName: "Ann", password: "ann password 123", deviceName: "Mac",
  });
  assert.equal(reg.ok, true);
  const serverId = reg.account.serverId;
  const refused = await h.call("inviteAccept", { serverId, code });
  assert.deepEqual(refused, {
    ok: false,
    error: { code: "invite_refused_member", refusedAs: "invite_unsigned" },
    projectId,
  });
  assert.equal(flags.deleteCalled, 2, "retried leave once");

  flags.failLeave = false;
  const left = await h.call("leave", { serverId, projectId });
  assert.deepEqual(left, { ok: true });
  assert.equal(flags.deleteCalled, 3);
});
