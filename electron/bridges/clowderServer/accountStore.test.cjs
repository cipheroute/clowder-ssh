"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const { createAccountStore } = require("./accountStore.cjs");

/** A reversible stand-in for Electron's safeStorage that never stores plain text. */
function fakeSafeStorage(available = true) {
  const key = nodeCrypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => available,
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

function session(over = {}) {
  return {
    url: "https://clowder.example.com",
    instanceId: "11112222333344445555666677778888",
    serverVersion: "0.3.0",
    accountId: "aaaabbbbccccddddeeeeffff00001111",
    username: "ivan",
    displayName: "Иван",
    serverRole: "user",
    canCreateProjects: false,
    sessionId: "99990000aaaabbbbccccddddeeeeffff",
    token: nodeCrypto.randomBytes(32),
    accountKey: nodeCrypto.randomBytes(32),
    boxPub: nodeCrypto.randomBytes(32),
    signPub: nodeCrypto.randomBytes(32),
    ...over,
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "clowder-accounts-"));

test("saved account: public list without secrets, secrets only through safeStorage", () => {
  const dir = tmp();
  const store = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const s = session();
  const { serverId } = store.save(s, { deviceName: "Мак" });
  assert.match(serverId, /^s[a-z2-7]{15}$/);
  const list = store.list();
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ["accountId", "addedAt", "canCreateProjects", "deviceName", "displayName", "instanceId",
    "needsLogin", "pendingKeys", "recoveryUnconfirmed", "rejoinNeeded", "serverId", "serverRole", "serverVersion", "url", "username"]);
  assert.equal(list[0].needsLogin, false);
  // No secret in any file as plain bytes or base64.
  for (const f of fs.readdirSync(dir)) {
    const raw = fs.readFileSync(path.join(dir, f));
    for (const secret of [s.token, s.accountKey]) {
      for (const form of [secret, Buffer.from(secret.toString("base64")), Buffer.from(secret.toString("base64url")), Buffer.from(secret.toString("hex"))]) {
        assert.equal(raw.includes(form), false, `${f} leaks a secret`);
      }
    }
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, f)).mode & 0o077, 0, `${f} is private`);
  }
  const loaded = store.loadSession(serverId);
  assert.deepEqual(loaded.token, s.token);
  assert.deepEqual(loaded.accountKey, s.accountKey);
  assert.equal(loaded.url, s.url);
  assert.equal(loaded.accountId, s.accountId);
});

test("one account per server on this device; logging in again replaces the session", () => {
  const store = createAccountStore({ dir: tmp(), safeStorage: fakeSafeStorage() });
  const a = store.save(session());
  const again = store.save(session({ token: nodeCrypto.randomBytes(32), sessionId: "0123456789abcdef0123456789abcdef" }));
  assert.equal(again.serverId, a.serverId);
  assert.equal(store.list().length, 1);
  assert.equal(store.loadSession(a.serverId).sessionId, "0123456789abcdef0123456789abcdef");
  assert.throws(() => store.save(session({ accountId: "ffffffffffffffffffffffffffffffff", username: "petr" })),
    (e) => e.code === "other_account");
  // Another server is another entry.
  store.save(session({ url: "https://other.example.org" }));
  assert.equal(store.list().length, 2);
});

test("without safeStorage nothing is written; a lost secret file means log in again", () => {
  const dir = tmp();
  const off = createAccountStore({ dir, safeStorage: fakeSafeStorage(false) });
  assert.throws(() => off.save(session()), (e) => e.code === "secure_storage_unavailable");
  assert.deepEqual(fs.readdirSync(dir), []);

  const store = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const { serverId } = store.save(session());
  fs.rmSync(path.join(dir, `clowder_server_${serverId}_v1`));
  assert.equal(store.list()[0].needsLogin, true);
  assert.equal(store.loadSession(serverId), null);
  store.markNeedsLogin(serverId);
  assert.equal(store.list()[0].needsLogin, true);
});

test("pending project keys stay under safeStorage until the wrap is put", () => {
  const store = createAccountStore({ dir: tmp(), safeStorage: fakeSafeStorage() });
  const { serverId } = store.save(session());
  const projectKey = nodeCrypto.randomBytes(32);
  store.addPendingKey(serverId, { projectId: "00112233445566778899aabbccddeeff", keyVersion: 2, projectKey });
  assert.equal(store.list()[0].pendingKeys, 1);
  assert.deepEqual(store.loadSession(serverId).pendingKeys, [{ projectId: "00112233445566778899aabbccddeeff", keyVersion: 2, projectKey }]);
  store.removePendingKey(serverId, "00112233445566778899aabbccddeeff", 2);
  assert.equal(store.list()[0].pendingKeys, 0);
});

test("forget removes the entry and its secrets; bad ids never reach a path", () => {
  const dir = tmp();
  const store = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const { serverId } = store.save(session());
  store.forget(serverId);
  assert.deepEqual(store.list(), []);
  assert.equal(fs.readdirSync(dir).some((f) => f.includes(serverId)), false);
  for (const bad of ["../x", "s", "team", "sAAAAAAAAAAAAAAA", null]) {
    assert.throws(() => store.loadSession(bad), (e) => e.code === "bad_server_id");
  }
});

test("an unreadable list is reported, never silently replaced", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "clowder_servers_v1.json"), "{not json");
  const store = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  assert.throws(() => store.list(), (e) => e.code === "store_unreadable");
  assert.throws(() => store.save(session()), (e) => e.code === "store_unreadable");
  assert.equal(fs.readFileSync(path.join(dir, "clowder_servers_v1.json"), "utf8"), "{not json");
});

test("a 401 for an older session does not end the newer one", () => {
  const store = createAccountStore({ dir: tmp(), safeStorage: fakeSafeStorage() });
  const { serverId } = store.save(session({ sessionId: "old" }));
  store.save(session({ sessionId: "new" }));
  store.markNeedsLogin(serverId, "old");
  assert.equal(store.list()[0].needsLogin, false);
  assert.equal(store.loadSession(serverId).sessionId, "new");
  store.markNeedsLogin(serverId, "new");
  assert.equal(store.list()[0].needsLogin, true);
});

test("ready(): secure storage and a readable list, checked before any request", () => {
  assert.throws(() => createAccountStore({ dir: tmp(), safeStorage: fakeSafeStorage(false) }).ready(), (e) => e.code === "secure_storage_unavailable");
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "clowder_servers_v1.json"), "{broken");
  assert.throws(() => createAccountStore({ dir, safeStorage: fakeSafeStorage() }).ready(), (e) => e.code === "store_unreadable");
  createAccountStore({ dir: tmp(), safeStorage: fakeSafeStorage() }).ready();
});

// B3 review 3.3: a new recovery code waits in the secret until confirmed.
test("an unconfirmed recovery code is kept under safeStorage until confirmed", () => {
  const dir = tmp();
  const store = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const code = "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ";
  const { serverId } = store.save(session(), { deviceName: "Мак", recoveryCode: code });
  assert.equal(store.list()[0].recoveryUnconfirmed, true);
  assert.equal(store.recoveryCode(serverId), code);
  for (const f of fs.readdirSync(dir)) assert.equal(fs.readFileSync(path.join(dir, f), "utf8").includes(code), false, `${f} holds the code in plain text`);
  // A later login (no code) and a 401 keep it.
  store.save(session({ sessionId: "s2" }), { deviceName: "Мак" });
  store.markNeedsLogin(serverId, "s2");
  assert.equal(store.recoveryCode(serverId), code);
  store.confirmRecovery(serverId);
  assert.equal(store.recoveryCode(serverId), null);
  assert.equal(store.list()[0].recoveryUnconfirmed, false);
});

// B3 review 3.6: a secret this keychain cannot open is never overwritten
// with an empty one: with project keys or a recovery code waiting in it the
// save is refused; otherwise it is put aside as .unreadable-<time>.
test("an unreadable secret is not overwritten: refused with keys waiting, kept aside otherwise", () => {
  const dir = tmp();
  const old = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const { serverId } = old.save(session(), { deviceName: "Мак" });
  old.addPendingKey(serverId, { projectId: "p".repeat(32), keyVersion: 1, projectKey: nodeCrypto.randomBytes(32) });
  const file = path.join(dir, `clowder_server_${serverId}_v1`);
  const before = fs.readFileSync(file);

  const other = createAccountStore({ dir, safeStorage: fakeSafeStorage() }); // another keychain
  assert.throws(() => other.save(session({ sessionId: "s2" }), { deviceName: "Мак" }), (e) => e.code === "secret_unreadable");
  assert.deepEqual(fs.readFileSync(file), before, "the secret was overwritten");

  // Nothing waiting in it: put aside, the new login is saved.
  const dir2 = tmp();
  const a = createAccountStore({ dir: dir2, safeStorage: fakeSafeStorage() });
  const saved = a.save(session(), { deviceName: "Мак" });
  const b = createAccountStore({ dir: dir2, safeStorage: fakeSafeStorage() });
  b.save(session({ sessionId: "s3" }), { deviceName: "Мак" });
  assert.equal(b.loadSession(saved.serverId).sessionId, "s3");
  assert.equal(fs.readdirSync(dir2).filter((f) => f.includes(".unreadable-")).length, 1, "the old secret was not kept aside");
});

// C6: forgetting an account removes the secrets put aside as unreadable too.
test("forget removes the secrets put aside as .unreadable-<time>", () => {
  const dir = tmp();
  const a = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const { serverId } = a.save(session(), { deviceName: "Мак" });
  const b = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  b.save(session({ sessionId: "s2" }), { deviceName: "Мак" });
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".unreadable-")).length, 1);
  b.forget(serverId);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith("clowder_server_s")), []);
});

// C9: the store tells an unreadable secret from a missing one.
test("secretState: ok, missing, unreadable", () => {
  const dir = tmp();
  const a = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const { serverId } = a.save(session(), { deviceName: "Мак" });
  assert.equal(a.secretState(serverId), "ok");
  assert.equal(createAccountStore({ dir, safeStorage: fakeSafeStorage() }).secretState(serverId), "unreadable");
  fs.rmSync(path.join(dir, `clowder_server_${serverId}_v1`));
  assert.equal(a.secretState(serverId), "missing");
});

test("CR-1: memberPins are keyed by server+account+project+member and outlive forget (Выйти)", () => {
  const dir = tmp();
  const store = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const projectId = "a".repeat(32);
  const memberId = "b".repeat(32);
  const fp = "0011 2233 4455 6677 8899 aabb ccdd eeff";
  const { serverId } = store.save(session(), { deviceName: "Мак" });
  store.setMemberPins(serverId, projectId, { [memberId]: fp });
  assert.deepEqual(store.memberPins(serverId, projectId), { [memberId]: fp });

  store.forget(serverId);
  const { serverId: serverId2 } = store.save(session({ sessionId: "s2" }), { deviceName: "Мак" });
  assert.deepEqual(store.memberPins(serverId2, projectId), { [memberId]: fp });
});

// MB-1: serverId stays the same for url|accountId across forget -> save, while another account gets a fresh id.
test("MB-1: forget keeps serverId per url|accountId; logging in again reuses it, another account gets a new one", () => {
  const dir = tmp();
  const store = createAccountStore({ dir, safeStorage: fakeSafeStorage() });
  const { serverId } = store.save(session(), { deviceName: "Мак" });
  const projectId = "p".repeat(32);
  store.setProjectPin(serverId, projectId, { keyVersion: 1 });
  store.forget(serverId);

  // Another account on the same server gets a new serverId.
  const other = store.save(session({ accountId: "b".repeat(32), username: "petya" }), { deviceName: "Мак" });
  assert.notEqual(other.serverId, serverId);
  assert.deepEqual(store.pinnedProjectIds(other.serverId), []);

  // Forget the other account, then log back in as the first account: gets the original serverId and its pins.
  store.forget(other.serverId);
  const again = store.save(session({ sessionId: "s2" }), { deviceName: "Мак" });
  assert.equal(again.serverId, serverId);
  assert.deepEqual(store.pinnedProjectIds(again.serverId), [projectId]);

  // Even without projectPins, forget -> save keeps serverId.
  const dir2 = tmp();
  const s2 = createAccountStore({ dir: dir2, safeStorage: fakeSafeStorage() });
  const first = s2.save(session(), { deviceName: "Мак" });
  s2.forget(first.serverId);
  const restored = s2.save(session({ sessionId: "s3" }), { deviceName: "Мак" });
  assert.equal(restored.serverId, first.serverId);
});
