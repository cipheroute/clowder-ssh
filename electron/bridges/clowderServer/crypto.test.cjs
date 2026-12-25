"use strict";

// Fork (clowder server): client cryptography of the server mode
// (docs/clowder/server-design.md 5.1–5.3). Everything runs in the main
// process with node:crypto; keys never reach the renderer.

const test = require("node:test");
const assert = require("node:assert/strict");
const nodeCrypto = require("node:crypto");

const c = require("./crypto.cjs");

// OpenSSL's Argon2 (plain Node ≥ 24.7) as an independent check of @noble/hashes;
// Electron's BoringSSL has none, which is why the client does not use it.
let opensslArgon2 = false;
try {
  nodeCrypto.argon2Sync("argon2id", { message: Buffer.alloc(1), nonce: Buffer.alloc(8), parallelism: 1, tagLength: 4, memory: 8, passes: 1 });
  opensslArgon2 = true;
} catch {}
const needsOpenSsl = opensslArgon2 ? {} : { skip: "this Node has no OpenSSL Argon2 to compare with" };
const needsArgon2 = {};

const salt = Buffer.alloc(16, 7);

test("argon2 call matches the RFC 9106 Argon2id vector (memory in KiB, passes, lanes)", needsArgon2, async () => {
  const tag = await c.argon2idRaw({
    message: Buffer.alloc(32, 1),
    nonce: Buffer.alloc(16, 2),
    secret: Buffer.alloc(8, 3),
    associatedData: Buffer.alloc(12, 4),
    parallelism: 4,
    tagLength: 32,
    memory: 32,
    passes: 3,
  });
  assert.equal(tag.toString("hex"), "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
});

test("Argon2id agrees with OpenSSL on random inputs and on the real profile", needsOpenSsl, async () => {
  for (let i = 0; i < 8; i++) {
    const p = { message: nodeCrypto.randomBytes(1 + i * 5), nonce: nodeCrypto.randomBytes(16), parallelism: 1, tagLength: 32, memory: 64 + i * 16, passes: 1 + (i % 3) };
    assert.deepEqual(await c.argon2idRaw(p), nodeCrypto.argon2Sync("argon2id", p), `case ${i}`);
  }
  const real = { message: Buffer.from("correct horse"), nonce: salt, parallelism: 1, tagLength: 32, memory: 65536, passes: 3 };
  assert.deepEqual(await c.argon2idRaw(real), nodeCrypto.argon2Sync("argon2id", real));
});

// B3 review 3.1: @noble/hashes' asyncTick yields to microtasks only, so in
// the main process a derivation froze timers and IPC for seconds (two in a
// row on a password change). Argon2id runs in a worker thread now.
test("Argon2id runs off the main thread: timers tick and an IPC-like call is answered during derivePasswordSecrets", async () => {
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 5);
  const started = Date.now();
  const derive = c.derivePasswordSecrets("correct horse battery staple", salt);
  // An IPC message arrives as a macrotask, its handler answers at once.
  const answeredAfter = await new Promise((resolve) => setImmediate(async () => {
    await new Promise((r) => setTimeout(r, 5));
    resolve(Date.now() - started);
  }));
  await derive;
  const took = Date.now() - started;
  clearInterval(timer);
  assert.ok(answeredAfter < 250, `an IPC call during Argon2id waited ${answeredAfter} ms (derivation ${took} ms)`);
  assert.ok(ticks >= Math.floor(took / 5 / 4), `${ticks} timer ticks of 5 ms in ${took} ms`);
});

test("one Argon2id derivation at a time (64 MiB each), results in call order", async () => {
  const before = c.argon2Peak();
  const runs = await Promise.all(["one", "two", "three"].map((pw) => c.derivePasswordSecrets(`password ${pw}`, salt)));
  assert.equal(c.argon2Peak(), Math.max(before, 1));
  assert.equal(new Set(runs.map((r) => r.authHash.toString("hex"))).size, 3);
  const again = await c.derivePasswordSecrets("password two", salt);
  assert.deepEqual(again.authHash, runs[1].authHash);
});

test("the only KDF profile is argon2id m=65536 t=3 p=1 with a 16-byte salt; prelogin is not trusted", () => {
  assert.deepEqual(c.KDF_PROFILE, { alg: "argon2id", m: 65536, t: 3, p: 1 });
  c.checkKdfProfile({ alg: "argon2id", m: 65536, t: 3, p: 1 }, salt);
  for (const [kdf, s] of [
    [{ alg: "argon2id", m: 1024, t: 3, p: 1 }, salt],
    [{ alg: "argon2id", m: 65536, t: 1, p: 1 }, salt],
    [{ alg: "argon2id", m: 65536, t: 3, p: 4 }, salt],
    [{ alg: "argon2i", m: 65536, t: 3, p: 1 }, salt],
    [{ alg: "argon2id", m: "65536", t: 3, p: 1 }, salt],
    [{ alg: "argon2id", m: 65536, t: 3, p: 1 }, Buffer.alloc(8)],
    [null, salt],
  ]) {
    assert.throws(() => c.checkKdfProfile(kdf, s), (e) => e instanceof c.ClowderServerCryptoError && e.code === "kdf_profile");
  }
});

test("password → authHash and wrapKey: deterministic, salted, NFC-normalized, never equal", needsArgon2, async () => {
  const a = await c.derivePasswordSecrets("correct horse café", salt);
  const b = await c.derivePasswordSecrets("correct horse café", salt);
  assert.equal(a.authHash.length, 32);
  assert.equal(a.wrapKey.length, 32);
  assert.deepEqual(a.authHash, b.authHash);
  assert.notDeepEqual(a.authHash, a.wrapKey);
  const decomposed = await c.derivePasswordSecrets("correct horse café", salt);
  assert.deepEqual(decomposed.authHash, a.authHash, "é typed as e + combining accent is the same password");
  const otherSalt = await c.derivePasswordSecrets("correct horse café", Buffer.alloc(16, 8));
  assert.notDeepEqual(otherSalt.authHash, a.authHash);
  await assert.rejects(() => c.derivePasswordSecrets("x", Buffer.alloc(15)), (e) => e.code === "kdf_profile");
});

test("recovery code: 128 random bits, shown in groups, read back leniently", () => {
  const code = c.newRecoveryCode();
  assert.equal(code.secret.length, 16);
  assert.match(code.text, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}-[A-Z2-7]{2}$/);
  assert.deepEqual(c.parseRecoveryCode(code.text), code.secret);
  assert.deepEqual(c.parseRecoveryCode(` ${code.text.toLowerCase().replaceAll("-", " ")} `), code.secret);
  for (const bad of ["", "ABCD", code.text + "A", code.text.replace(/[A-Z2-7]$/, "1"), code.text.slice(0, -1) + "8"]) {
    assert.throws(() => c.parseRecoveryCode(bad), (e) => e.code === "recovery_code");
  }
  const d = c.deriveRecoverySecrets(code.secret);
  assert.equal(d.recoveryHash.length, 32);
  assert.notDeepEqual(d.recoveryHash, d.recoveryKey);
});

test("new account: the account key opens with the password and with the recovery code", needsArgon2, async () => {
  const acc = await c.newAccount("a long enough password");
  // What goes to the server, in the sizes it checks.
  assert.equal(acc.register.salt.length, 16);
  assert.equal(acc.register.authHash.length, 32);
  assert.equal(acc.register.recoveryHash.length, 32);
  assert.equal(acc.register.boxPub.length, 32);
  assert.equal(acc.register.signPub.length, 32);
  for (const f of ["wrappedAccountKey", "wrappedAccountKeyRecovery"]) {
    assert.ok(acc.register[f].length >= 16 && acc.register[f].length <= 1024, f);
  }
  assert.ok(acc.register.privateKeysEnc.length >= 16 && acc.register.privateKeysEnc.length <= 4096);
  assert.deepEqual(acc.register.kdf, c.KDF_PROFILE);

  const pw = await c.derivePasswordSecrets("a long enough password", acc.register.salt);
  const viaPassword = c.openAccountKey(pw.wrapKey, acc.register.wrappedAccountKey, "password");
  assert.deepEqual(viaPassword, acc.accountKey);
  const rec = c.deriveRecoverySecrets(c.parseRecoveryCode(acc.recoveryCode));
  assert.deepEqual(c.openAccountKey(rec.recoveryKey, acc.register.wrappedAccountKeyRecovery, "recovery"), acc.accountKey);
  // The two wraps are not interchangeable.
  assert.throws(() => c.openAccountKey(pw.wrapKey, acc.register.wrappedAccountKeyRecovery, "password"));

  const wrong = await c.derivePasswordSecrets("a long enough passwore", acc.register.salt);
  assert.throws(() => c.openAccountKey(wrong.wrapKey, acc.register.wrappedAccountKey, "password"),
    (e) => e.code === "decrypt");

  const keys = c.openPrivateKeys(acc.accountKey, acc.register.privateKeysEnc);
  assert.deepEqual(keys.boxPub, acc.register.boxPub);
  assert.deepEqual(keys.signPub, acc.register.signPub);
  assert.equal(keys.boxPriv.length, 32);
  assert.equal(keys.signPriv.length, 32);
});

test("sealed boxes: version byte, nonce, tag; any changed byte or other AAD fails", () => {
  const key = nodeCrypto.randomBytes(32);
  const aad = c.frame("clowder/test/v1", "p", 3);
  const box = c.seal(key, Buffer.from("secret"), aad);
  assert.equal(box[0], 1);
  assert.equal(box.length, 1 + 12 + 6 + 16);
  assert.equal(c.open(key, box, aad).toString(), "secret");
  for (let i = 0; i < box.length; i++) {
    const bad = Buffer.from(box);
    bad[i] ^= 1;
    assert.throws(() => c.open(key, bad, aad), (e) => e.code === "decrypt", `byte ${i}`);
  }
  assert.throws(() => c.open(key, box, c.frame("clowder/test/v1", "p", 4)), (e) => e.code === "decrypt");
  assert.throws(() => c.open(key, box.subarray(0, 20), aad), (e) => e.code === "decrypt");
});

test("frame() is unambiguous: parts never run into each other", () => {
  assert.notDeepEqual(c.frame("ab", "c"), c.frame("a", "bc"));
  assert.notDeepEqual(c.frame("a", 12), c.frame("a1", 2));
  assert.notDeepEqual(c.frame("x"), c.frame("x", ""));
  assert.throws(() => c.frame("x", 1.5));
  assert.throws(() => c.frame("x", -1));
});

function member(accountId) {
  const box = nodeCrypto.generateKeyPairSync("x25519");
  const sign = nodeCrypto.generateKeyPairSync("ed25519");
  return {
    accountId,
    boxPub: c.rawPublicKey(box.publicKey),
    boxPriv: c.rawPrivateKey(box.privateKey),
    signPub: c.rawPublicKey(sign.publicKey),
  };
}

const PROJECT = "00112233445566778899aabbccddeeff";

test("project key wrap: only the recipient opens it, bound to project, version and account", () => {
  const projectKey = c.newProjectKey();
  const ivan = member("acc-ivan");
  const wrapped = c.wrapProjectKey({ projectKey, projectId: PROJECT, keyVersion: 2, accountId: ivan.accountId, boxPub: ivan.boxPub });
  assert.ok(wrapped.length >= 16 && wrapped.length <= 1024);
  const opened = c.unwrapProjectKey({ wrapped, projectId: PROJECT, keyVersion: 2, accountId: ivan.accountId, boxPriv: ivan.boxPriv });
  assert.deepEqual(opened, projectKey);
  for (const [field, value] of [["projectId", "ffeeddccbbaa99887766554433221100"], ["keyVersion", 3], ["accountId", "acc-petr"]]) {
    assert.throws(() => c.unwrapProjectKey({ wrapped, projectId: PROJECT, keyVersion: 2, accountId: ivan.accountId, boxPriv: ivan.boxPriv, [field]: value }),
      (e) => e.code === "decrypt", field);
  }
  const petr = member("acc-ivan");
  assert.throws(() => c.unwrapProjectKey({ wrapped, projectId: PROJECT, keyVersion: 2, accountId: "acc-ivan", boxPriv: petr.boxPriv }),
    (e) => e.code === "decrypt");
  // Two wraps for one recipient differ (fresh ephemeral key).
  assert.notDeepEqual(c.wrapProjectKey({ projectKey, projectId: PROJECT, keyVersion: 2, accountId: ivan.accountId, boxPub: ivan.boxPub }), wrapped);
});

test("own wrap (B4 review CRY-1): only the account key opens it, bound to project, version and account; a member wrap is not one", () => {
  const projectKey = c.newProjectKey();
  const accountKey = nodeCrypto.randomBytes(32);
  const wrapped = c.selfWrapProjectKey({ accountKey, projectKey, projectId: PROJECT, keyVersion: 2, accountId: "acc-ivan" });
  assert.ok(c.isSelfWrap(wrapped) && wrapped.length >= 16 && wrapped.length <= 1024);
  assert.deepEqual(c.selfUnwrapProjectKey({ accountKey, wrapped, projectId: PROJECT, keyVersion: 2, accountId: "acc-ivan" }), projectKey);
  for (const [field, value] of [["projectId", "ffeeddccbbaa99887766554433221100"], ["keyVersion", 3], ["accountId", "acc-petr"], ["accountKey", nodeCrypto.randomBytes(32)]]) {
    assert.throws(() => c.selfUnwrapProjectKey({ accountKey, wrapped, projectId: PROJECT, keyVersion: 2, accountId: "acc-ivan", [field]: value }),
      (e) => e.code === "decrypt", field);
  }
  const ivan = member("acc-ivan");
  const memberWrap = c.wrapProjectKey({ projectKey, projectId: PROJECT, keyVersion: 2, accountId: ivan.accountId, boxPub: ivan.boxPub });
  assert.equal(c.isSelfWrap(memberWrap), false);
  assert.throws(() => c.selfUnwrapProjectKey({ accountKey, wrapped: memberWrap, projectId: PROJECT, keyVersion: 2, accountId: "acc-ivan" }), (e) => e.code === "decrypt");
  // Pins name a key without giving it, and differ per version.
  const pin = c.projectKeyPin({ projectKey, projectId: PROJECT, keyVersion: 2 });
  assert.match(pin, /^[0-9a-f]{64}$/);
  assert.notEqual(pin, c.projectKeyPin({ projectKey, projectId: PROJECT, keyVersion: 3 }));
  assert.equal(pin.includes(projectKey.toString("hex")), false);
});

test("a low-order X25519 point is refused instead of giving a predictable key", () => {
  for (const point of [Buffer.alloc(32), Buffer.concat([Buffer.from([1]), Buffer.alloc(31)])]) {
    assert.throws(() => c.wrapProjectKey({ projectKey: c.newProjectKey(), projectId: PROJECT, keyVersion: 1, accountId: "a", boxPub: point }),
      (e) => e instanceof c.ClowderServerCryptoError);
  }
});

test("key binding: sealed with the project key, names the account and its public keys", () => {
  const projectKey = c.newProjectKey();
  const ivan = member("acc-ivan");
  const binding = c.sealKeyBinding({ projectKey, projectId: PROJECT, keyVersion: 1, accountId: ivan.accountId, boxPub: ivan.boxPub, signPub: ivan.signPub });
  assert.ok(binding.length >= 16 && binding.length <= 4096);
  const b = c.openKeyBinding({ projectKey, projectId: PROJECT, keyVersion: 1, accountId: ivan.accountId, binding });
  assert.deepEqual(b.boxPub, ivan.boxPub);
  assert.deepEqual(b.signPub, ivan.signPub);
  // The server cannot move Ivan's binding to another account.
  assert.throws(() => c.openKeyBinding({ projectKey, projectId: PROJECT, keyVersion: 1, accountId: "acc-server", binding }),
    (e) => e.code === "decrypt");
  assert.throws(() => c.openKeyBinding({ projectKey: c.newProjectKey(), projectId: PROJECT, keyVersion: 1, accountId: ivan.accountId, binding }));
});

test("project meta and items: AAD ties a ciphertext to its project, item, revision and key version", () => {
  const projectKey = c.newProjectKey();
  const meta = c.sealProjectMeta({ projectKey, projectId: PROJECT, keyVersion: 1, meta: { name: "Проект 2", spaceId: "pabcdefghijklmno" } });
  assert.deepEqual(c.openProjectMeta({ projectKey, projectId: PROJECT, keyVersion: 1, metaEnc: meta }),
    { name: "Проект 2", spaceId: "pabcdefghijklmno" });

  const item = Buffer.from('{"kind":"host","label":"db-1"}');
  const box = c.sealItem({ projectKey, projectId: PROJECT, itemId: "h1", revision: 4, keyVersion: 1, plaintext: item });
  assert.deepEqual(c.openItem({ projectKey, projectId: PROJECT, itemId: "h1", revision: 4, keyVersion: 1, ciphertext: box }), item);
  for (const [field, value] of [["projectId", "ffeeddccbbaa99887766554433221100"], ["itemId", "h2"], ["revision", 3], ["keyVersion", 2]]) {
    assert.throws(() => c.openItem({ projectKey, projectId: PROJECT, itemId: "h1", revision: 4, keyVersion: 1, ciphertext: box, [field]: value }),
      (e) => e.code === "decrypt", field);
  }
});

test("invite: token hash for the server, the project key only under the secret", () => {
  const projectKey = c.newProjectKey();
  const inv = c.newInviteSecrets();
  assert.equal(inv.token.length, 16);
  assert.equal(inv.secret.length, 16);
  assert.deepEqual(inv.tokenHash, nodeCrypto.createHash("sha256").update(inv.token).digest());
  const blob = c.sealInviteKey({ secret: inv.secret, projectId: PROJECT, keyVersion: 3, projectKey, meta: { name: "P", spaceId: "pabcdefghijklmno" } });
  assert.ok(blob.length >= 16 && blob.length <= 8192);
  const got = c.openInviteKey({ secret: inv.secret, projectId: PROJECT, keyVersion: 3, keyBlobEnc: blob });
  assert.deepEqual(got.projectKey, projectKey);
  assert.deepEqual(got.meta, { name: "P", spaceId: "pabcdefghijklmno" });
  assert.throws(() => c.openInviteKey({ secret: nodeCrypto.randomBytes(16), projectId: PROJECT, keyVersion: 3, keyBlobEnc: blob }),
    (e) => e.code === "decrypt");
  assert.throws(() => c.openInviteKey({ secret: inv.secret, projectId: PROJECT, keyVersion: 4, keyBlobEnc: blob }),
    (e) => e.code === "decrypt");
});

test("member fingerprint: stable, from both public keys, shown in groups", () => {
  const ivan = member("acc-ivan");
  const fp = c.memberFingerprint(ivan.boxPub, ivan.signPub);
  assert.match(fp, /^([0-9a-f]{4} ){7}[0-9a-f]{4}$/);
  assert.equal(c.memberFingerprint(ivan.boxPub, ivan.signPub), fp);
  assert.notEqual(c.memberFingerprint(ivan.boxPub, member("x").signPub), fp);
});

test("base64url helpers: no padding, strict on input", () => {
  const b = Buffer.from([0xfb, 0xff, 0x00, 0x10]);
  assert.equal(c.b64u(b), "-_8AEA");
  assert.deepEqual(c.fromB64u("-_8AEA"), b);
  for (const bad of ["-_8AEA==", "+/8AEA", "a", 7, null]) {
    assert.throws(() => c.fromB64u(bad), (e) => e.code === "encoding", String(bad));
  }
});

// C7: a derivation thread that fails (no answer, an error, an exit) never
// leaves the copies of the password and salt it was given unwiped.
test("a failed derivation thread: the input copies are wiped", async () => {
  const seen = [];
  const restore = c._setArgon2Worker((job) => {
    seen.push(job);
    return { fail: "exit" };
  });
  try {
    await assert.rejects(c.derivePasswordSecrets("secret password", salt), (e) => e.code === "kdf");
  } finally {
    restore();
  }
  assert.equal(seen.length, 1);
  assert.ok(seen[0].message.every((b) => b === 0), "the password copy is not wiped");
  assert.ok(seen[0].nonce.every((b) => b === 0), "the salt copy is not wiped");
  // The queue is not stuck after a failure.
  const ok = await c.derivePasswordSecrets("after a failure", salt);
  assert.equal(ok.authHash.length, 32);
});

// --- B5: owners and the owner-signed hand-over of a new key (server-design 5.4 п. 3) ---

test("own wrap with the owners of its key version (B5); an early build's own wrap has none", () => {
  const accountKey = nodeCrypto.randomBytes(32);
  const projectKey = c.newProjectKey();
  const signer = c.newKeyPairs();
  const owners = [{ accountId: "b".repeat(32), signPub: signer.signPub }, { accountId: "a".repeat(32), signPub: c.newKeyPairs().signPub }];
  const at = { projectId: "1".repeat(32), keyVersion: 3, accountId: "a".repeat(32) };
  const wrapped = c.selfWrapProjectKey({ accountKey, projectKey, owners, ...at });
  const opened = c.selfUnwrapProject({ accountKey, wrapped, ...at });
  assert.ok(opened.projectKey.equals(projectKey));
  assert.deepEqual(opened.owners.map((o) => o.accountId), ["a".repeat(32), "b".repeat(32)], "sorted by account");
  assert.ok(c.sameOwners(opened.owners, owners));
  assert.ok(c.selfUnwrapProjectKey({ accountKey, wrapped, ...at }).equals(projectKey));
  const early = c.selfWrapProjectKey({ accountKey, projectKey, ...at });
  assert.equal(c.selfUnwrapProject({ accountKey, wrapped: early, ...at }).owners, null);
  assert.ok(wrapped.length <= 1024 && c.selfWrapProjectKey({
    accountKey, projectKey, ...at,
    owners: Array.from({ length: c.MAX_OWNERS }, (_, i) => ({ accountId: String(i).repeat(32).slice(0, 32).replace(/[^0-9]/g, "0"), signPub: c.newKeyPairs().signPub })),
  }).length <= 1024, "fits the server's 1 KiB per wrap");
});

test("owner-signed wrap of key N+1: only from an owner this device trusts, over the pins of N+1 and N and the owners of N+1", () => {
  const owner = c.newKeyPairs();
  const member = c.newKeyPairs();
  const stranger = c.newKeyPairs();
  const projectId = "1".repeat(32);
  const OWNER = "a".repeat(32);
  const MEMBER = "c".repeat(32);
  const keyN = c.newProjectKey();
  const keyNext = c.newProjectKey();
  const prevKeyPin = c.projectKeyPin({ projectKey: keyN, projectId, keyVersion: 1 });
  const owners = [{ accountId: OWNER, signPub: owner.signPub }];
  const nextOwners = [...owners, { accountId: MEMBER, signPub: member.signPub }];
  const wrapped = c.signedWrapProjectKey({
    projectKey: keyNext, projectId, keyVersion: 2, accountId: MEMBER, boxPub: member.boxPub, signPub: member.signPub,
    owners: nextOwners, signer: { accountId: OWNER, signPriv: owner.signPriv }, prevKeyPin,
  });
  assert.ok(c.isSignedWrap(wrapped) && !c.isSelfWrap(wrapped));
  assert.ok(wrapped.length <= 1024);
  const open = (over = {}) => c.openSignedWrap({
    wrapped, projectId, keyVersion: 2, accountId: MEMBER, boxPriv: member.boxPriv, boxPub: member.boxPub, signPub: member.signPub,
    trustedOwners: owners, prevKeyPin, ...over,
  });
  const opened = open();
  assert.ok(opened.projectKey.equals(keyNext));
  assert.ok(c.sameOwners(opened.owners, nextOwners));
  assert.equal(opened.signerAccountId, OWNER);
  const refused = (over, why) => assert.throws(() => open(over), (e) => e.code === "signature" || e.code === "decrypt", why);
  refused({ trustedOwners: [{ accountId: OWNER, signPub: stranger.signPub }] }, "the owner's key this device trusts is another");
  refused({ trustedOwners: [{ accountId: MEMBER, signPub: member.signPub }] }, "signed by someone not trusted as an owner");
  refused({ prevKeyPin: c.projectKeyPin({ projectKey: c.newProjectKey(), projectId, keyVersion: 1 }) }, "follows another key N");
  refused({ keyVersion: 3 }, "another version");
  refused({ accountId: OWNER, boxPriv: owner.boxPriv, boxPub: owner.boxPub, signPub: owner.signPub }, "another recipient");
  refused({ boxPub: stranger.boxPub }, "CR-1: another recipient box key");
  refused({ signPub: stranger.signPub }, "CR-1: another recipient sign key");
  for (const at of [3, 1 + 1 + 48 * 2, 1 + 1 + 48 * 2 + 1 + 10, wrapped.length - 5]) {
    const bad = Buffer.from(wrapped);
    bad[at] ^= 1;
    assert.throws(() => c.openSignedWrap({
      wrapped: bad, projectId, keyVersion: 2, accountId: MEMBER,
      boxPriv: member.boxPriv, boxPub: member.boxPub, signPub: member.signPub, trustedOwners: owners, prevKeyPin,
    }), `byte ${at}`);
  }
  // A plain box wrap — anyone who knows box_pub, the server included — is no owner's hand-over.
  const plain = c.wrapProjectKey({ projectKey: keyNext, projectId, keyVersion: 2, accountId: MEMBER, boxPub: member.boxPub });
  assert.throws(() => c.openSignedWrap({
    wrapped: plain, projectId, keyVersion: 2, accountId: MEMBER,
    boxPriv: member.boxPriv, boxPub: member.boxPub, signPub: member.signPub, trustedOwners: owners, prevKeyPin,
  }), (e) => e.code === "signature");
  // Only an owner signs.
  assert.throws(() => c.signedWrapProjectKey({
    projectKey: keyNext, projectId, keyVersion: 2, accountId: MEMBER, boxPub: member.boxPub, signPub: member.signPub,
    owners, signer: { accountId: MEMBER, signPriv: member.signPriv }, prevKeyPin,
  }), (e) => e.code === "owners");
});

test("owners: 1–8 accounts, each once, with a 32-byte Ed25519 key; the meta keeps them as JSON", () => {
  const k = c.newKeyPairs().signPub;
  assert.throws(() => c.normalizeOwners([]), (e) => e.code === "owners");
  assert.throws(() => c.normalizeOwners([{ accountId: "a".repeat(32), signPub: k }, { accountId: "a".repeat(32), signPub: k }]), (e) => e.code === "owners");
  assert.throws(() => c.normalizeOwners([{ accountId: "A".repeat(32), signPub: k }]), (e) => e.code === "owners");
  assert.throws(() => c.normalizeOwners([{ accountId: "a".repeat(32), signPub: k.subarray(1) }]), (e) => e.code === "owners");
  const json = c.ownersToJson([{ accountId: "a".repeat(32), signPub: k }]);
  assert.deepEqual(json, [{ accountId: "a".repeat(32), signPub: c.b64u(k) }]);
  assert.ok(c.sameOwners(c.ownersFromJson(json), [{ accountId: "a".repeat(32), signPub: k }]));
  assert.equal(c.ownersFromJson(undefined), null);
});
