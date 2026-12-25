"use strict";

/**
 * Fork (clowder server): client cryptography of the server mode
 * (docs/clowder/server-design.md 5.1–5.3, 15). Main process only; keys never
 * leave it. node:crypto for everything except Argon2id: Electron's Node is
 * built with BoringSSL, where crypto.argon2 exists but throws
 * ERR_CRYPTO_ARGON2_NOT_SUPPORTED, so Argon2id comes from @noble/hashes
 * (pure JS, MIT; checked against RFC 9106 and against OpenSSL, see the tests)
 * and runs in a worker thread (argon2Worker.cjs), one derivation at a time.
 *
 * Formats (version 1; every one starts with a version byte so it can change):
 * - sealed box  = 0x01 | nonce(12) | AES-256-GCM ciphertext | tag(16)
 * - frame(...)  = for each part: uint32 BE length | UTF-8 bytes (numbers in
 *                 decimal). Used for every HKDF info and AAD, so parts never
 *                 run into each other.
 * - account     : seed = Argon2id(NFC(password), salt; m=65536 KiB, t=3, p=1),
 *                 authHash = HKDF(seed, frame("clowder/auth/v1")),
 *                 wrapKey  = HKDF(seed, frame("clowder/wrap/v1")); the server
 *                 keeps SHA-256(authHash). accountKey (32 random bytes) is
 *                 sealed by wrapKey and by the recovery key, AAD
 *                 frame("clowder/account-key/v1", "password"|"recovery").
 * - recovery    : 16 random bytes, shown as base32 in groups;
 *                 recoveryHash = HKDF(secret, frame("clowder/recovery-auth/v1")),
 *                 recoveryKey  = HKDF(secret, frame("clowder/recovery-wrap/v1")).
 * - key pairs   : X25519 (receive project keys) and Ed25519 (signatures, B9);
 *                 private halves sealed by accountKey, AAD frame("clowder/private-keys/v1").
 * - project key wrap for a member:
 *                 0x01 | ephemeral X25519 public(32) | sealed box;
 *                 key = HKDF(X25519(eph, member), salt = ephPub | memberPub,
 *                            frame("clowder/wrap/v1", projectId, keyVersion, accountId));
 *                 AAD frame("clowder/project-key/v1", projectId, keyVersion, accountId).
 *                 Anyone who knows box_pub can make one — the server too — so a
 *                 device never trusts a key from it alone (B4 review, CRY-1).
 * - own wrap    : 0x02 | sealed box under HKDF(accountKey, frame("clowder/self-wrap/v1")),
 *                 AAD frame("clowder/self-wrap/v1", projectId, keyVersion, accountId).
 *                 Only the account makes it (the server never has accountKey): the
 *                 wrap a device opens a project with.
 * - key pin     : HKDF(projectKey, frame("clowder/key-pin/v1", projectId, keyVersion)),
 *                 HKDF(pathKey, frame("clowder/path-key-pin/v1", projectId)): what a
 *                 device remembers of a project key and its meta (hex), never the key.
 * - key binding : sealed by the project key, {accountId, boxPub, signPub},
 *                 AAD frame("clowder/binding/v1", projectId, keyVersion, accountId).
 * - project meta: sealed by the project key, AAD frame("clowder/meta/v1", projectId, keyVersion).
 * - item        : sealed by the project key,
 *                 AAD frame("clowder/item/v1", projectId, itemId, revision, keyVersion).
 * - invite      : token and secret (16 bytes each); the server gets
 *                 SHA-256(token) and the project key sealed by
 *                 HKDF(secret, frame("clowder/invite/v1", projectId)),
 *                 AAD frame("clowder/invite-key/v1", projectId, keyVersion).
 */

const nodeCrypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { Worker } = require("node:worker_threads");

class ClowderServerCryptoError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "ClowderServerCryptoError";
    this.code = code;
  }
}

// --- encoding --------------------------------------------------------------------

const B64U_RE = /^[A-Za-z0-9_-]*$/;

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

/** Strict base64url (no padding, canonical): the server sends exactly this. */
function fromB64u(text) {
  if (typeof text !== "string" || !B64U_RE.test(text) || text.length % 4 === 1) {
    throw new ClowderServerCryptoError("encoding", "not base64url");
  }
  const out = Buffer.from(text, "base64url");
  if (out.toString("base64url") !== text) throw new ClowderServerCryptoError("encoding", "not canonical base64url");
  return out;
}

/** Length-prefixed parts: an unambiguous HKDF info / AAD. */
function frame(...parts) {
  const chunks = [];
  for (const part of parts) {
    let bytes;
    if (typeof part === "string") bytes = Buffer.from(part, "utf8");
    else if (Number.isSafeInteger(part) && part >= 0) bytes = Buffer.from(String(part), "utf8");
    else throw new ClowderServerCryptoError("frame", "frame parts are strings or non-negative integers");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.length);
    chunks.push(len, bytes);
  }
  return Buffer.concat(chunks);
}

function hkdf(ikm, info, salt = Buffer.alloc(0)) {
  return Buffer.from(nodeCrypto.hkdfSync("sha256", ikm, salt, info, 32));
}

function sha256(...bufs) {
  const h = nodeCrypto.createHash("sha256");
  for (const b of bufs) h.update(b);
  return h.digest();
}

// --- sealed boxes ----------------------------------------------------------------

const BOX_VERSION = 1;
const NONCE_LEN = 12;
const TAG_LEN = 16;

function seal(key, plaintext, aad) {
  const nonce = nodeCrypto.randomBytes(NONCE_LEN);
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LEN });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([BOX_VERSION]), nonce, ct, cipher.getAuthTag()]);
}

function open(key, box, aad) {
  try {
    if (!Buffer.isBuffer(box) || box.length < 1 + NONCE_LEN + TAG_LEN || box[0] !== BOX_VERSION) throw new Error("box");
    const nonce = box.subarray(1, 1 + NONCE_LEN);
    const tag = box.subarray(box.length - TAG_LEN);
    const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LEN });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(box.subarray(1 + NONCE_LEN, box.length - TAG_LEN)), decipher.final()]);
  } catch {
    // Wrong key, other AAD, a changed byte: one answer, no detail.
    throw new ClowderServerCryptoError("decrypt", "cannot decrypt");
  }
}

function sealJson(key, value, aad) {
  return seal(key, Buffer.from(JSON.stringify(value), "utf8"), aad);
}

function openJson(key, box, aad) {
  const plain = open(key, box, aad);
  try {
    return JSON.parse(plain.toString("utf8"));
  } catch {
    throw new ClowderServerCryptoError("decrypt", "not JSON");
  }
}

// --- KDF ---------------------------------------------------------------------------

/** The only Argon2id profile (server L4, L23); prelogin answers are checked against it. */
const KDF_PROFILE = Object.freeze({ alg: "argon2id", m: 65536, t: 3, p: 1 });
const SALT_LEN = 16;

function checkKdfProfile(kdf, salt) {
  const ok =
    kdf && typeof kdf === "object" &&
    kdf.alg === KDF_PROFILE.alg && kdf.m === KDF_PROFILE.m && kdf.t === KDF_PROFILE.t && kdf.p === KDF_PROFILE.p &&
    Buffer.isBuffer(salt) && salt.length === SALT_LEN;
  if (!ok) throw new ClowderServerCryptoError("kdf_profile", "unexpected key derivation parameters");
}

// In a packaged app the thread loads its file (and @noble/hashes) from
// app.asar.unpacked: electron-builder.config.cjs unpacks both.
const ARGON2_WORKER = path.join(__dirname, "argon2Worker.cjs").replace(/app\.asar(?=[\\/])/, "app.asar.unpacked");

/** A private copy of bytes in its own ArrayBuffer, to transfer to the thread. */
function ownBytes(b) {
  return b ? new Uint8Array(b) : undefined;
}

let argon2Queue = Promise.resolve();
let argon2Running = 0;
let argon2PeakRunning = 0;
let makeArgon2Worker = () => new Worker(ARGON2_WORKER);

/** The copies given to a thread, wiped here when it did not take them (transferred ones are empty). */
function wipeJob(job) {
  for (const b of [job.message, job.nonce, job.secret, job.associatedData]) if (b?.byteLength) b.fill(0);
}

/**
 * Tests: a stand-in thread. `fn(job)` returns { seed } or { fail: "exit" | "error" }.
 * Returns a function that puts the real thread back.
 */
function _setArgon2Worker(fn) {
  const saved = makeArgon2Worker;
  makeArgon2Worker = () => {
    const fake = new EventEmitter();
    fake.postMessage = (job) => setImmediate(() => {
      const r = fn(job) || {};
      if (r.seed) fake.emit("message", { seed: r.seed });
      else if (r.fail === "error") fake.emit("error", new Error("thread failed"));
      else fake.emit("exit", 1);
    });
    fake.terminate = async () => {};
    return fake;
  };
  return () => {
    makeArgon2Worker = saved;
  };
}

function argon2InWorker(job) {
  return new Promise((resolve, reject) => {
    argon2Running += 1;
    argon2PeakRunning = Math.max(argon2PeakRunning, argon2Running);
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      argon2Running -= 1;
      if (fn === reject) wipeJob(job);
      fn(value);
    };
    let worker;
    try {
      worker = makeArgon2Worker();
    } catch {
      finish(reject, new ClowderServerCryptoError("kdf", "the key derivation thread did not start"));
      return;
    }
    worker.once("message", (msg) => {
      if (msg?.seed instanceof Uint8Array) finish(resolve, Buffer.from(msg.seed.buffer, msg.seed.byteOffset, msg.seed.length));
      else finish(reject, new ClowderServerCryptoError("kdf", "key derivation failed"));
      void worker.terminate();
    });
    worker.once("error", () => finish(reject, new ClowderServerCryptoError("kdf", "key derivation failed")));
    worker.once("exit", () => finish(reject, new ClowderServerCryptoError("kdf", "the key derivation thread ended")));
    const transfer = [job.message, job.nonce, job.secret, job.associatedData].filter(Boolean).map((b) => b.buffer);
    worker.postMessage(job, transfer);
  });
}

/**
 * Raw Argon2id with node:crypto's parameter names (memory in KiB). 64 MiB,
 * t = 3 takes 1–3 s: it runs in a worker thread, so the main process keeps
 * answering IPC and running timers; derivations queue (one 64 MiB block at a
 * time). The inputs are copied into the thread's own buffers and wiped there.
 */
function argon2idRaw({ message, nonce, parallelism, tagLength, memory, passes, secret, associatedData }) {
  const job = {
    message: ownBytes(message),
    nonce: ownBytes(nonce),
    secret: ownBytes(secret),
    associatedData: ownBytes(associatedData),
    t: passes,
    m: memory,
    p: parallelism,
    dkLen: tagLength,
  };
  const run = argon2Queue.then(() => argon2InWorker(job));
  argon2Queue = run.catch(() => {});
  return run;
}

/** The most derivations that ever ran at once (tests: one at a time). */
function argon2Peak() {
  return argon2PeakRunning;
}

/** password + salt → { authHash, wrapKey } with the one allowed profile. */
async function derivePasswordSecrets(password, salt) {
  checkKdfProfile(KDF_PROFILE, salt);
  if (typeof password !== "string") throw new ClowderServerCryptoError("password", "password must be a string");
  const message = Buffer.from(password.normalize("NFC"), "utf8");
  const run = argon2idRaw({
    message,
    nonce: salt,
    parallelism: KDF_PROFILE.p,
    tagLength: 32,
    memory: KDF_PROFILE.m,
    passes: KDF_PROFILE.t,
  });
  message.fill(0); // the thread has its own copy
  const seed = await run;
  try {
    return { authHash: hkdf(seed, frame("clowder/auth/v1")), wrapKey: hkdf(seed, frame("clowder/wrap/v1")) };
  } finally {
    seed.fill(0);
  }
}

// --- recovery code -------------------------------------------------------------------

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_LEN = 16;
const RECOVERY_CHARS = 26; // ceil(128 / 5)

function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function recoveryText(secret) {
  return base32(secret).match(/.{1,4}/g).join("-");
}

function newRecoveryCode() {
  const secret = nodeCrypto.randomBytes(RECOVERY_LEN);
  return { secret, text: recoveryText(secret) };
}

/** Lenient on case, spaces and dashes; strict on everything else. */
function parseRecoveryCode(text) {
  const clean = typeof text === "string" ? text.toUpperCase().replace(/[\s-]/g, "") : "";
  if (clean.length !== RECOVERY_CHARS || ![...clean].every((ch) => BASE32.includes(ch))) {
    throw new ClowderServerCryptoError("recovery_code", "not a recovery code");
  }
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const secret = Buffer.from(out.slice(0, RECOVERY_LEN));
  if (base32(secret) !== clean) throw new ClowderServerCryptoError("recovery_code", "not a recovery code");
  return secret;
}

function deriveRecoverySecrets(secret) {
  if (!Buffer.isBuffer(secret) || secret.length !== RECOVERY_LEN) throw new ClowderServerCryptoError("recovery_code", "bad recovery secret");
  return {
    recoveryHash: hkdf(secret, frame("clowder/recovery-auth/v1")),
    recoveryKey: hkdf(secret, frame("clowder/recovery-wrap/v1")),
  };
}

// --- key pairs -------------------------------------------------------------------------

// DER prefixes of raw 32-byte keys (RFC 8410).
const DER = {
  x25519: { pkcs8: Buffer.from("302e020100300506032b656e04220420", "hex"), spki: Buffer.from("302a300506032b656e032100", "hex") },
  ed25519: { pkcs8: Buffer.from("302e020100300506032b657004220420", "hex"), spki: Buffer.from("302a300506032b6570032100", "hex") },
};

function rawPublicKey(keyObject) {
  return keyObject.export({ format: "der", type: "spki" }).subarray(12);
}

function rawPrivateKey(keyObject) {
  return keyObject.export({ format: "der", type: "pkcs8" }).subarray(16);
}

function publicKeyFromRaw(type, raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new ClowderServerCryptoError("public_key", "public key must be 32 bytes");
  try {
    return nodeCrypto.createPublicKey({ key: Buffer.concat([DER[type].spki, raw]), format: "der", type: "spki" });
  } catch {
    throw new ClowderServerCryptoError("public_key", "bad public key");
  }
}

function privateKeyFromRaw(type, raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new ClowderServerCryptoError("private_key", "private key must be 32 bytes");
  return nodeCrypto.createPrivateKey({ key: Buffer.concat([DER[type].pkcs8, raw]), format: "der", type: "pkcs8" });
}

function newKeyPairs() {
  const box = nodeCrypto.generateKeyPairSync("x25519");
  const sign = nodeCrypto.generateKeyPairSync("ed25519");
  return {
    boxPub: rawPublicKey(box.publicKey),
    boxPriv: rawPrivateKey(box.privateKey),
    signPub: rawPublicKey(sign.publicKey),
    signPriv: rawPrivateKey(sign.privateKey),
  };
}

function sealPrivateKeys(accountKey, keys) {
  return sealJson(accountKey, { v: 1, box: b64u(keys.boxPriv), sign: b64u(keys.signPriv) }, frame("clowder/private-keys/v1"));
}

/** The private keys of the account; public halves recomputed from them. */
function openPrivateKeys(accountKey, privateKeysEnc) {
  const v = openJson(accountKey, privateKeysEnc, frame("clowder/private-keys/v1"));
  if (!v || v.v !== 1 || typeof v.box !== "string" || typeof v.sign !== "string") {
    throw new ClowderServerCryptoError("decrypt", "bad private keys");
  }
  const boxPriv = fromB64u(v.box);
  const signPriv = fromB64u(v.sign);
  return {
    boxPriv,
    signPriv,
    boxPub: rawPublicKey(nodeCrypto.createPublicKey(privateKeyFromRaw("x25519", boxPriv))),
    signPub: rawPublicKey(nodeCrypto.createPublicKey(privateKeyFromRaw("ed25519", signPriv))),
  };
}

// --- account ---------------------------------------------------------------------------

function sealAccountKey(key, accountKey, kind) {
  return seal(key, accountKey, frame("clowder/account-key/v1", kind));
}

function openAccountKey(key, wrapped, kind) {
  const accountKey = open(key, wrapped, frame("clowder/account-key/v1", kind));
  if (accountKey.length !== 32) throw new ClowderServerCryptoError("decrypt", "bad account key");
  return accountKey;
}

/** New password for an existing account key: new salt, authHash, wrap. */
async function passwordWrap(password, accountKey) {
  const salt = nodeCrypto.randomBytes(SALT_LEN);
  const { authHash, wrapKey } = await derivePasswordSecrets(password, salt);
  return { kdf: { ...KDF_PROFILE }, salt, authHash, wrappedAccountKey: sealAccountKey(wrapKey, accountKey, "password") };
}

/** New recovery code for an existing account key. */
function recoveryWrap(accountKey) {
  const code = newRecoveryCode();
  const { recoveryHash, recoveryKey } = deriveRecoverySecrets(code.secret);
  return { recoveryCode: code.text, recoveryHash, wrappedAccountKeyRecovery: sealAccountKey(recoveryKey, accountKey, "recovery") };
}

/**
 * Everything a new account needs. `register` is what the server receives
 * (Buffers; the client encodes them); `recoveryCode` is shown once.
 */
async function newAccount(password) {
  const accountKey = nodeCrypto.randomBytes(32);
  const pw = await passwordWrap(password, accountKey);
  const rec = recoveryWrap(accountKey);
  const keys = newKeyPairs();
  return {
    accountKey,
    keys,
    recoveryCode: rec.recoveryCode,
    register: {
      kdf: pw.kdf,
      salt: pw.salt,
      authHash: pw.authHash,
      recoveryHash: rec.recoveryHash,
      wrappedAccountKey: pw.wrappedAccountKey,
      wrappedAccountKeyRecovery: rec.wrappedAccountKeyRecovery,
      boxPub: keys.boxPub,
      signPub: keys.signPub,
      privateKeysEnc: sealPrivateKeys(accountKey, keys),
    },
  };
}

// --- projects ----------------------------------------------------------------------------

function newProjectKey() {
  return nodeCrypto.randomBytes(32);
}

function checkKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new ClowderServerCryptoError("project_key", "project key must be 32 bytes");
}

function x25519(privateKey, publicKey) {
  let shared;
  try {
    shared = nodeCrypto.diffieHellman({ privateKey, publicKey });
  } catch {
    throw new ClowderServerCryptoError("public_key", "unusable public key");
  }
  // A low-order point gives all zeros: a key anyone could compute.
  if (shared.every((b) => b === 0)) throw new ClowderServerCryptoError("public_key", "unusable public key");
  return shared;
}

function wrapKeyFor(shared, ephPub, memberPub, projectId, keyVersion, accountId) {
  return hkdf(shared, frame("clowder/wrap/v1", projectId, keyVersion, accountId), Buffer.concat([ephPub, memberPub]));
}

function wrapProjectKey({ projectKey, projectId, keyVersion, accountId, boxPub }) {
  checkKey(projectKey);
  const member = publicKeyFromRaw("x25519", boxPub);
  const eph = nodeCrypto.generateKeyPairSync("x25519");
  const ephPub = rawPublicKey(eph.publicKey);
  const k = wrapKeyFor(x25519(eph.privateKey, member), ephPub, boxPub, projectId, keyVersion, accountId);
  const box = seal(k, projectKey, frame("clowder/project-key/v1", projectId, keyVersion, accountId));
  return Buffer.concat([Buffer.from([1]), ephPub, box]);
}

function unwrapProjectKey({ wrapped, projectId, keyVersion, accountId, boxPriv }) {
  if (!Buffer.isBuffer(wrapped) || wrapped.length < 1 + 32 + 1 + NONCE_LEN + TAG_LEN || wrapped[0] !== 1) {
    throw new ClowderServerCryptoError("decrypt", "bad wrapped key");
  }
  const ephPub = wrapped.subarray(1, 33);
  const priv = privateKeyFromRaw("x25519", boxPriv);
  const memberPub = rawPublicKey(nodeCrypto.createPublicKey(priv));
  let shared;
  try {
    shared = x25519(priv, publicKeyFromRaw("x25519", ephPub));
  } catch {
    throw new ClowderServerCryptoError("decrypt", "bad wrapped key");
  }
  const k = wrapKeyFor(shared, ephPub, memberPub, projectId, keyVersion, accountId);
  const projectKey = open(k, wrapped.subarray(33), frame("clowder/project-key/v1", projectId, keyVersion, accountId));
  checkKey(projectKey);
  return projectKey;
}

const SELF_WRAP_VERSION = 2;

function selfWrapKey(accountKey) {
  if (!Buffer.isBuffer(accountKey) || accountKey.length !== 32) throw new ClowderServerCryptoError("account_key", "account key must be 32 bytes");
  return hkdf(accountKey, frame("clowder/self-wrap/v1"));
}

/**
 * This account's own wrap of a project key (the only one a device opens a
 * project with). B5: with `owners`, the owners of that key version (5.4 п.
 * 3) ride along — a device that later finds only own wraps of older versions
 * checks the next owner-signed key change with them. B5 review (T6): with
 * `endorsement`, an owner's word over this key (`endorseKey`, or the
 * signature of an owner's hand-over) — an own wrap is the whole account's,
 * and a device that pinned an older version takes a newer one only with it.
 */
function selfWrapProjectKey({ accountKey, projectKey, projectId, keyVersion, accountId, owners, endorsement }) {
  checkKey(projectKey);
  const parts = [projectKey];
  if (owners) parts.push(ownersBytes(owners));
  if (owners && endorsement) parts.push(Buffer.from(JSON.stringify(endorsement), "utf8"));
  const box = seal(selfWrapKey(accountKey), Buffer.concat(parts), frame("clowder/self-wrap/v1", projectId, keyVersion, accountId));
  return Buffer.concat([Buffer.from([SELF_WRAP_VERSION]), box]);
}

/** True when `wrapped` is an own wrap (any other is someone else's, the server's included). */
function isSelfWrap(wrapped) {
  return Buffer.isBuffer(wrapped) && wrapped.length > 0 && wrapped[0] === SELF_WRAP_VERSION;
}

/**
 * An own wrap: the project key and, when it names them (B5), the owners of
 * that version (else null) and an owner's endorsement of the key (else null).
 */
function selfUnwrapProject({ accountKey, wrapped, projectId, keyVersion, accountId }) {
  if (!isSelfWrap(wrapped)) throw new ClowderServerCryptoError("decrypt", "not an own wrap");
  const plain = open(selfWrapKey(accountKey), wrapped.subarray(1), frame("clowder/self-wrap/v1", projectId, keyVersion, accountId));
  if (plain.length < 32) throw new ClowderServerCryptoError("decrypt", "bad own wrap");
  const projectKey = Buffer.from(plain.subarray(0, 32));
  if (plain.length === 32) return { projectKey, owners: null, endorsement: null };
  const { owners, end } = readOwners(plain, 32);
  if (end === plain.length) return { projectKey, owners, endorsement: null };
  let endorsement = null;
  try {
    endorsement = JSON.parse(plain.subarray(end).toString("utf8"));
  } catch {
    throw new ClowderServerCryptoError("decrypt", "bad own wrap");
  }
  return { projectKey, owners, endorsement: endorsement && typeof endorsement === "object" ? endorsement : null };
}

function selfUnwrapProjectKey(input) {
  return selfUnwrapProject(input).projectKey;
}

// --- B5: the owners of a key version and the signed hand-over of a new key ---------------

/** At most this many owners sign for a project (each one's wrap of the next key must fit 1 KiB). */
const MAX_OWNERS = 8;
const ACCOUNT_ID_HEX_RE = /^[0-9a-f]{32}$/;

/** Owners as stored: unique account ids (32 hex) with their Ed25519 public keys, sorted by id. */
function normalizeOwners(owners) {
  if (!Array.isArray(owners) || owners.length < 1 || owners.length > MAX_OWNERS) {
    throw new ClowderServerCryptoError("owners", `1–${MAX_OWNERS} owners`);
  }
  const out = owners.map((o) => {
    const signPub = Buffer.isBuffer(o?.signPub) ? o.signPub : null;
    if (typeof o?.accountId !== "string" || !ACCOUNT_ID_HEX_RE.test(o.accountId) || !signPub || signPub.length !== 32) {
      throw new ClowderServerCryptoError("owners", "an owner is an account id and a 32-byte signing key");
    }
    publicKeyFromRaw("ed25519", signPub);
    return { accountId: o.accountId, signPub: Buffer.from(signPub) };
  }).sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  for (let i = 1; i < out.length; i++) {
    if (out[i].accountId === out[i - 1].accountId) throw new ClowderServerCryptoError("owners", "an owner twice");
  }
  return out;
}

/** count (1 byte) | per owner: account id (16 bytes) | signing key (32 bytes). */
function ownersBytes(owners) {
  const list = normalizeOwners(owners);
  return Buffer.concat([Buffer.from([list.length]), ...list.flatMap((o) => [Buffer.from(o.accountId, "hex"), o.signPub])]);
}

function readOwners(buf, offset) {
  const count = buf[offset];
  const end = offset + 1 + count * 48;
  if (!Number.isInteger(count) || count < 1 || count > MAX_OWNERS || buf.length < end) {
    throw new ClowderServerCryptoError("owners", "bad owners");
  }
  const owners = [];
  for (let i = 0; i < count; i++) {
    const at = offset + 1 + i * 48;
    owners.push({ accountId: buf.subarray(at, at + 16).toString("hex"), signPub: Buffer.from(buf.subarray(at + 16, at + 48)) });
  }
  const normalized = normalizeOwners(owners);
  if (!ownersBytes(normalized).equals(buf.subarray(offset, end))) throw new ClowderServerCryptoError("owners", "owners not canonical");
  return { owners: normalized, end };
}

/** Owners in the project meta (JSON): [{ accountId, signPub: base64url }]. */
function ownersToJson(owners) {
  return normalizeOwners(owners).map((o) => ({ accountId: o.accountId, signPub: b64u(o.signPub) }));
}

/** Owners from the project meta; null when it names none (a project of an early build). */
function ownersFromJson(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new ClowderServerCryptoError("owners", "bad owners");
  return normalizeOwners(value.map((o) => ({ accountId: o?.accountId, signPub: typeof o?.signPub === "string" ? fromB64u(o.signPub) : null })));
}

/** True when two owner lists name the same accounts with the same signing keys. */
function sameOwners(a, b) {
  return ownersBytes(a).equals(ownersBytes(b));
}

/** What an owner signs for one member's wrap of key N+1 (server-design 5.4 п. 3, CR-1). */
function rotationMessage({ projectId, keyVersion, accountId, recipientFingerprint, keyPin, prevKeyPin, owners }) {
  return frame("clowder/rotate/v1", projectId, keyVersion, accountId, recipientFingerprint, keyPin, prevKeyPin, b64u(ownersBytes(owners)));
}

const SIGNED_WRAP_VERSION = 3;

/**
 * An owner's wrap of key N+1 (`keyVersion`) for another member: the owners
 * of N+1, which of them signs, the Ed25519 signature over
 * `rotationMessage` (the recipient's keys fingerprint, the key's pin and the
 * pin of key N it follows), then the key wrapped to the member's box key
 * (format 1). The server knows box_pub and could wrap a key of its own; it
 * cannot sign as an owner.
 */
function signedWrapProjectKey({ projectKey, projectId, keyVersion, accountId, boxPub, signPub, owners, signer, prevKeyPin }) {
  checkKey(projectKey);
  const list = normalizeOwners(owners);
  const index = list.findIndex((o) => o.accountId === signer?.accountId);
  const signPriv = privateKeyFromRaw("ed25519", signer?.signPriv);
  if (index < 0 || !rawPublicKey(nodeCrypto.createPublicKey(signPriv)).equals(list[index].signPub)) {
    throw new ClowderServerCryptoError("owners", "the signer is not one of the owners");
  }
  if (!Buffer.isBuffer(signPub) || signPub.length !== 32) {
    throw new ClowderServerCryptoError("owners", "the recipient signing key must be 32 bytes");
  }
  publicKeyFromRaw("ed25519", signPub);
  if (typeof prevKeyPin !== "string" || !/^[0-9a-f]{64}$/.test(prevKeyPin)) throw new ClowderServerCryptoError("owners", "bad previous key pin");
  const recipientFingerprint = memberFingerprint(boxPub, signPub);
  const keyPin = projectKeyPin({ projectKey, projectId, keyVersion });
  const signature = nodeCrypto.sign(null, rotationMessage({ projectId, keyVersion, accountId, recipientFingerprint, keyPin, prevKeyPin, owners: list }), signPriv);
  const wrap = wrapProjectKey({ projectKey, projectId, keyVersion, accountId, boxPub });
  return Buffer.concat([Buffer.from([SIGNED_WRAP_VERSION]), ownersBytes(list), Buffer.from([index]), signature, wrap]);
}

/**
 * B5 review (T6): an owner's word over key V of a project — its pin, the
 * owners of V and (a key change) the pin of the key it follows. Made when a
 * project is created, when an owner changes the key (for its own wrap) and
 * for an invite (no previous pin: a jump, trusted only from an owner the
 * device already trusts). `{ kind: 'endorse', signer, signature, prevPin? }`.
 * An owner's hand-over carries one too (`{ kind: 'handover', … }`, its
 * signature bound to the recipient, `rotationMessage`).
 */
function endorseMessage({ projectId, keyVersion, keyPin, owners, prevPin }) {
  return frame("clowder/endorse/v1", projectId, keyVersion, keyPin, b64u(ownersBytes(owners)), prevPin || "");
}

function endorseKey({ signer, projectId, keyVersion, projectKey, owners, prevPin }) {
  const list = normalizeOwners(owners);
  const signPriv = privateKeyFromRaw("ed25519", signer?.signPriv);
  if (!list.some((o) => o.accountId === signer?.accountId && o.signPub.equals(rawPublicKey(nodeCrypto.createPublicKey(signPriv))))) {
    throw new ClowderServerCryptoError("owners", "the signer is not one of the owners");
  }
  const keyPin = projectKeyPin({ projectKey, projectId, keyVersion });
  const signature = nodeCrypto.sign(null, endorseMessage({ projectId, keyVersion, keyPin, owners: list, prevPin }), signPriv);
  return { kind: "endorse", signer: signer.accountId, signature: b64u(signature), ...(prevPin ? { prevPin } : {}) };
}

/**
 * True when `endorsement` is the word of one of `trustedOwners` (same account,
 * same signing key) over this key with these owners. `recipient`: this
 * account (a hand-over is bound to it). `prevPin`: when given, the
 * endorsement must follow exactly that key (a key change, not a jump).
 */
function checkEndorsement({ endorsement, projectId, keyVersion, projectKey, owners, recipient, recipientFingerprint, trustedOwners, prevPin }) {
  try {
    if (!endorsement || typeof endorsement.signature !== "string") return false;
    const signer = normalizeOwners(trustedOwners).find((o) => o.accountId === endorsement.signer);
    if (!signer) return false;
    if (prevPin !== undefined && endorsement.prevPin !== prevPin) return false;
    const list = normalizeOwners(owners);
    const keyPin = projectKeyPin({ projectKey, projectId, keyVersion });
    let message = null;
    if (endorsement.kind === "handover") {
      if (typeof recipientFingerprint !== "string" || !recipientFingerprint) return false;
      message = rotationMessage({ projectId, keyVersion, accountId: recipient, recipientFingerprint, keyPin, prevKeyPin: endorsement.prevPin, owners: list });
    } else if (endorsement.kind === "endorse") {
      message = endorseMessage({ projectId, keyVersion, keyPin, owners: list, prevPin: endorsement.prevPin });
    }
    if (!message) return false;
    return nodeCrypto.verify(null, message, publicKeyFromRaw("ed25519", signer.signPub), fromB64u(endorsement.signature));
  } catch {
    return false;
  }
}

function isSignedWrap(wrapped) {
  return Buffer.isBuffer(wrapped) && wrapped.length > 0 && wrapped[0] === SIGNED_WRAP_VERSION;
}

/**
 * Open an owner's wrap of key N+1 for this account and check its signature:
 * the signer must be one of `trustedOwners` (the owners of key N as this
 * device trusts them: same account, same signing key), the signed pin of
 * key N must be `prevKeyPin`, the signed pin of key N+1 the key's own, and
 * the signed recipient fingerprint must match `memberFingerprint(boxPub, signPub)`.
 * Gives the key and the owners of N+1. Any mismatch: `signature`.
 */
function openSignedWrap({ wrapped, projectId, keyVersion, accountId, boxPriv, boxPub, signPub, trustedOwners, prevKeyPin }) {
  if (!isSignedWrap(wrapped)) throw new ClowderServerCryptoError("signature", "not an owner-signed wrap");
  let owners;
  let end;
  try {
    ({ owners, end } = readOwners(wrapped, 1));
  } catch {
    throw new ClowderServerCryptoError("signature", "bad owner-signed wrap");
  }
  if (wrapped.length < end + 1 + 64 + 1) throw new ClowderServerCryptoError("signature", "bad owner-signed wrap");
  const signer = owners[wrapped[end]];
  const signature = wrapped.subarray(end + 1, end + 65);
  const trusted = normalizeOwners(trustedOwners);
  if (!signer || !trusted.some((o) => o.accountId === signer.accountId && o.signPub.equals(signer.signPub))) {
    throw new ClowderServerCryptoError("signature", "not signed by an owner this device trusts");
  }
  if (!Buffer.isBuffer(boxPub) || boxPub.length !== 32 || !Buffer.isBuffer(signPub) || signPub.length !== 32) {
    throw new ClowderServerCryptoError("signature", "recipient public keys must be 32 bytes");
  }
  const projectKey = unwrapProjectKey({ wrapped: wrapped.subarray(end + 65), projectId, keyVersion, accountId, boxPriv });
  const recipientFingerprint = memberFingerprint(boxPub, signPub);
  const keyPin = projectKeyPin({ projectKey, projectId, keyVersion });
  const message = rotationMessage({ projectId, keyVersion, accountId, recipientFingerprint, keyPin, prevKeyPin, owners });
  let ok = false;
  try {
    ok = nodeCrypto.verify(null, message, publicKeyFromRaw("ed25519", signer.signPub), signature);
  } catch {
    ok = false;
  }
  if (!ok) {
    const err = new ClowderServerCryptoError("signature", "the project key was handed over to other keys under your name — tell the project owner");
    err.recipientMismatch = true;
    throw err;
  }
  return {
    projectKey, owners, signerAccountId: signer.accountId,
    // What the own wrap of this key keeps as the owner's word (B5 review T6).
    endorsement: { kind: "handover", signer: signer.accountId, signature: b64u(signature), prevPin: prevKeyPin },
  };
}

/** What a device pins of a project key (hex): it names the key, it does not give it. */
function projectKeyPin({ projectKey, projectId, keyVersion }) {
  checkKey(projectKey);
  return hkdf(projectKey, frame("clowder/key-pin/v1", projectId, keyVersion)).toString("hex");
}

/** What a device pins of a project's path key (hex). */
function pathKeyPin({ pathKey, projectId }) {
  if (!Buffer.isBuffer(pathKey) || pathKey.length !== 32) throw new ClowderServerCryptoError("path_key", "path key must be 32 bytes");
  return hkdf(pathKey, frame("clowder/path-key-pin/v1", projectId)).toString("hex");
}

function sealKeyBinding({ projectKey, projectId, keyVersion, accountId, boxPub, signPub }) {
  checkKey(projectKey);
  return sealJson(projectKey, { v: 1, accountId, boxPub: b64u(boxPub), signPub: b64u(signPub) },
    frame("clowder/binding/v1", projectId, keyVersion, accountId));
}

/** The member's public keys, as the member sealed them with the project key. */
function openKeyBinding({ projectKey, projectId, keyVersion, accountId, binding }) {
  const v = openJson(projectKey, binding, frame("clowder/binding/v1", projectId, keyVersion, accountId));
  if (!v || v.v !== 1 || v.accountId !== accountId) throw new ClowderServerCryptoError("decrypt", "binding of another account");
  return { boxPub: fromB64u(v.boxPub), signPub: fromB64u(v.signPub) };
}

function sealProjectMeta({ projectKey, projectId, keyVersion, meta }) {
  checkKey(projectKey);
  return sealJson(projectKey, { v: 1, ...meta }, frame("clowder/meta/v1", projectId, keyVersion));
}

function openProjectMeta({ projectKey, projectId, keyVersion, metaEnc }) {
  const v = openJson(projectKey, metaEnc, frame("clowder/meta/v1", projectId, keyVersion));
  if (!v || v.v !== 1) throw new ClowderServerCryptoError("decrypt", "bad project meta");
  const { v: _version, ...meta } = v;
  return meta;
}

function itemAad(projectId, itemId, revision, keyVersion) {
  return frame("clowder/item/v1", projectId, itemId, revision, keyVersion);
}

function sealItem({ projectKey, projectId, itemId, revision, keyVersion, plaintext }) {
  checkKey(projectKey);
  return seal(projectKey, plaintext, itemAad(projectId, itemId, revision, keyVersion));
}

function openItem({ projectKey, projectId, itemId, revision, keyVersion, ciphertext }) {
  return open(projectKey, ciphertext, itemAad(projectId, itemId, revision, keyVersion));
}

// --- invites --------------------------------------------------------------------------------

function newInviteSecrets() {
  const token = nodeCrypto.randomBytes(16);
  return { token, secret: nodeCrypto.randomBytes(16), tokenHash: sha256(token) };
}

function inviteKey(secret, projectId) {
  if (!Buffer.isBuffer(secret) || secret.length !== 16) throw new ClowderServerCryptoError("invite", "bad invite secret");
  return hkdf(secret, frame("clowder/invite/v1", projectId));
}

function sealInviteKey({ secret, projectId, keyVersion, projectKey, meta, endorsement }) {
  checkKey(projectKey);
  return sealJson(inviteKey(secret, projectId), { v: 1, projectKey: b64u(projectKey), keyVersion, meta, ...(endorsement ? { endorsement } : {}) },
    frame("clowder/invite-key/v1", projectId, keyVersion));
}

function openInviteKey({ secret, projectId, keyVersion, keyBlobEnc }) {
  const v = openJson(inviteKey(secret, projectId), keyBlobEnc, frame("clowder/invite-key/v1", projectId, keyVersion));
  if (!v || v.v !== 1 || v.keyVersion !== keyVersion || typeof v.projectKey !== "string") {
    throw new ClowderServerCryptoError("decrypt", "bad invite key");
  }
  const projectKey = fromB64u(v.projectKey);
  checkKey(projectKey);
  return {
    projectKey,
    meta: v.meta && typeof v.meta === "object" ? v.meta : {},
    endorsement: v.endorsement && typeof v.endorsement === "object" ? v.endorsement : null,
  };
}

/** Short fingerprint of a member's keys, compared by people (5.2). */
function memberFingerprint(boxPub, signPub) {
  const hex = sha256(boxPub, signPub).subarray(0, 16).toString("hex");
  return hex.match(/.{4}/g).join(" ");
}

module.exports = {
  ClowderServerCryptoError,
  KDF_PROFILE,
  SALT_LEN,
  b64u,
  fromB64u,
  frame,
  sha256,
  seal,
  open,
  checkKdfProfile,
  argon2idRaw,
  argon2Peak,
  _setArgon2Worker,
  derivePasswordSecrets,
  newRecoveryCode,
  parseRecoveryCode,
  deriveRecoverySecrets,
  rawPublicKey,
  rawPrivateKey,
  newKeyPairs,
  openPrivateKeys,
  openAccountKey,
  passwordWrap,
  recoveryWrap,
  newAccount,
  newProjectKey,
  wrapProjectKey,
  unwrapProjectKey,
  selfWrapProjectKey,
  selfUnwrapProjectKey,
  selfUnwrapProject,
  isSelfWrap,
  MAX_OWNERS,
  normalizeOwners,
  ownersToJson,
  ownersFromJson,
  sameOwners,
  signedWrapProjectKey,
  openSignedWrap,
  isSignedWrap,
  endorseKey,
  checkEndorsement,
  projectKeyPin,
  pathKeyPin,
  sealKeyBinding,
  openKeyBinding,
  sealProjectMeta,
  openProjectMeta,
  sealItem,
  openItem,
  newInviteSecrets,
  sealInviteKey,
  openInviteKey,
  memberFingerprint,
};
