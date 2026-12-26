"use strict";

/**
 * Clowder GitHub Private Repo E2E cryptography (main process only).
 *
 * Uses Node built-in `node:crypto` primitives only (zero external crypto deps)
 * and aligns byte-for-byte with `domain/githubRepoContract.ts` (Wave 0):
 * - AES-256-GCM with random 96-bit `iv` (base64url) and detached `ciphertext` (ct || tag(16), base64url)
 * - Strict length-prefixed AAD framing (`uint32 BE byteLen | UTF-8 bytes`, matching `encodeAadFrame`)
 * - HKDF-SHA256 for key wrapping, invite derivation, and non-reversible key fingerprints
 * - X25519 ephemeral-static ECDH for per-member key wraps (with low-order point check)
 * - Ed25519 for owner endorsement & key-wrap signatures over keyVersion + keyFingerprint + owners
 *
 * Wire formats (version 1, matching `domain/githubRepoContract.ts`):
 * - item AAD       = frame("clowder/gh/item/v1", projectId, itemId, revision, keyVersion)
 * - tombstone AAD  = frame("clowder/gh/tombstone/v1", projectId, itemId, revision, keyVersion)
 * - meta AAD       = frame("clowder/gh/meta/v1", projectId, keyVersion)
 * - key wrap AAD   = frame("clowder/gh/key-wrap/v1", projectId, keyVersion, recipientLogin)
 * - key pin        = HKDF-SHA256(projectKey, frame("clowder/gh/key-pin/v1", projectId, keyVersion)) (hex)
 * - endorsement    = Ed25519_sign(ownerSignPriv, frame("clowder/gh/endorse/v1", projectId,
 *                    keyVersion, keyFingerprint, canonicalOwnersB64u, prevKeyPin || ""))
 * - invite code    = "clowder:gh:1:" + base64url(JSON({ owner, repo, projectId, keyVersion,
 *                    inviteSecret, invitedLogin?, role }))
 * - invite blob    = projectKey sealed under HKDF-SHA256(inviteSecret,
 *                    frame("clowder/gh/invite/v1", projectId, keyVersion)),
 *                    AAD = frame("clowder/gh/invite-key/v1", projectId, keyVersion, invitedLogin || "")
 */

const nodeCrypto = require("node:crypto");

const CRYPTO_VERSION = 1;
const AEAD_ALG = "AES-256-GCM";
const KEY_WRAP_ALG = "X25519-HKDF-SHA256-AES-256-GCM";
const INVITE_ALG = "HKDF-SHA256-AES-256-GCM";

const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const INVITE_SECRET_LEN = 32;
const MIN_INVITE_SECRET_LEN = 16;
const MAX_OWNERS = 32;
const MAX_INVITE_CODE_LEN = 4096;

const INVITE_CODE_PREFIX = "clowder:gh:1:";
const ITEM_AAD_DOMAIN = "clowder/gh/item/v1";
const TOMBSTONE_AAD_DOMAIN = "clowder/gh/tombstone/v1";
const META_AAD_DOMAIN = "clowder/gh/meta/v1";
const KEY_PIN_DOMAIN = "clowder/gh/key-pin/v1";
const WRAP_KDF_DOMAIN = "clowder/gh/wrap/v1";
const WRAP_AAD_DOMAIN = "clowder/gh/key-wrap/v1";
const WRAP_SIG_DOMAIN = "clowder/gh/wrap-sig/v1";
const ENDORSE_DOMAIN = "clowder/gh/endorse/v1";
const INVITE_ID_DOMAIN = "clowder/gh/invite-id/v1";
const INVITE_KDF_DOMAIN = "clowder/gh/invite/v1";
const INVITE_AAD_DOMAIN = "clowder/gh/invite-key/v1";

const B64U_RE = /^[A-Za-z0-9_-]*$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const HEX32_RE = /^[0-9a-f]{32}$/;
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$/;
const SAFE_ITEM_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const SAFE_GITHUB_LOGIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const SAFE_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const UNSAFE_PATH_CHARS_RE = /[/\\:%?*"<>|]/;

const ROLE_NORMALIZE_MAP = Object.freeze({
  admin: "admin",
  write: "write",
  read: "read",
  owner: "admin",
  editor: "write",
  viewer: "read",
});

// DER prefixes for raw 32-byte X25519 & Ed25519 keys (RFC 8410).
const DER = {
  x25519: {
    pkcs8: Buffer.from("302e020100300506032b656e04220420", "hex"),
    spki: Buffer.from("302a300506032b656e032100", "hex"),
  },
  ed25519: {
    pkcs8: Buffer.from("302e020100300506032b657004220420", "hex"),
    spki: Buffer.from("302a300506032b6570032100", "hex"),
  },
};

class GitHubRepoCryptoError extends Error {
  constructor(code, message, extra) {
    super(message || code);
    this.name = "GitHubRepoCryptoError";
    this.code = code;
    if (extra && typeof extra === "object") Object.assign(this, extra);
  }
}

// --- encoding & low-level primitives -------------------------------------------------

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function b64u(buf) {
  return Buffer.from(buf).toString("base64url");
}

function fromB64u(text) {
  if (typeof text !== "string" || !B64U_RE.test(text) || text.length % 4 === 1) {
    throw new GitHubRepoCryptoError("encoding", "not base64url");
  }
  const out = Buffer.from(text, "base64url");
  if (out.toString("base64url") !== text) {
    throw new GitHubRepoCryptoError("encoding", "not canonical base64url");
  }
  return out;
}

/** Length-prefixed framing matching `domain/githubRepoContract.ts:encodeAadFrame`. */
function frame(...parts) {
  const chunks = [];
  for (const part of parts) {
    let bytes;
    if (typeof part === "string") {
      bytes = Buffer.from(part, "utf8");
    } else if (Number.isSafeInteger(part) && part >= 0) {
      bytes = Buffer.from(String(part), "utf8");
    } else {
      throw new GitHubRepoCryptoError("frame", "frame parts must be strings or non-negative integers");
    }
    const len = Buffer.alloc(4);
    len.writeUInt32BE(bytes.length);
    chunks.push(len, bytes);
  }
  return Buffer.concat(chunks);
}

function hkdf(ikm, info, salt = Buffer.alloc(0)) {
  return Buffer.from(nodeCrypto.hkdfSync("sha256", ikm, salt, info, KEY_LEN));
}

function sha256(...bufs) {
  const h = nodeCrypto.createHash("sha256");
  for (const b of bufs) h.update(b);
  return h.digest();
}

/** AES-256-GCM sealing into detached `{ iv: Buffer(12), ciphertext: Buffer(ct || tag(16)) }`. */
function sealDetached(key, plaintext, aad) {
  const iv = nodeCrypto.randomBytes(NONCE_LEN);
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ciphertext: Buffer.concat([ct, cipher.getAuthTag()]) };
}

function openDetached(key, iv, ciphertext, aad) {
  try {
    if (!Buffer.isBuffer(iv) || iv.length !== NONCE_LEN || !Buffer.isBuffer(ciphertext) || ciphertext.length < TAG_LEN) {
      throw new Error("box");
    }
    const ct = ciphertext.subarray(0, ciphertext.length - TAG_LEN);
    const tag = ciphertext.subarray(ciphertext.length - TAG_LEN);
    const decipher = nodeCrypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_LEN });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new GitHubRepoCryptoError("decrypt_failed", "cannot decrypt");
  }
}

// --- validators ----------------------------------------------------------------------

function asKeyBytes(value, expectedLen, code, label) {
  let buf;
  if (Buffer.isBuffer(value)) {
    buf = value;
  } else if (value instanceof Uint8Array) {
    buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  } else if (typeof value === "string" && value.length > 0) {
    try {
      buf = fromB64u(value);
    } catch {
      throw new GitHubRepoCryptoError(code, `${label} must be ${expectedLen} bytes`);
    }
  } else {
    throw new GitHubRepoCryptoError(code, `${label} must be ${expectedLen} bytes`);
  }
  if (buf.length !== expectedLen) {
    throw new GitHubRepoCryptoError(code, `${label} must be ${expectedLen} bytes`);
  }
  return buf;
}

function checkProjectKey(projectKey) {
  return asKeyBytes(projectKey, KEY_LEN, "project_key", "project key");
}

function checkProjectId(projectId) {
  if (typeof projectId !== "string" || !PROJECT_ID_RE.test(projectId)) {
    throw new GitHubRepoCryptoError("bad_input", "projectId must be 4..64 chars matching [A-Za-z0-9][A-Za-z0-9_-]*");
  }
  return projectId;
}

function checkKeyVersion(keyVersion) {
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new GitHubRepoCryptoError("key_version", "keyVersion must be an integer >= 1");
  }
  return keyVersion;
}

function checkRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new GitHubRepoCryptoError("bad_input", "revision must be an integer >= 1");
  }
  return revision;
}

function checkSafeItemId(itemId) {
  if (typeof itemId !== "string" || itemId.length === 0 || itemId.length > 128) {
    throw new GitHubRepoCryptoError("invalid_item_id", "itemId must be a non-empty string");
  }
  if (
    itemId.includes("..") ||
    itemId.includes("/") ||
    itemId.includes("\\") ||
    itemId.includes("\0") ||
    /%2e|%2f|%5c/i.test(itemId)
  ) {
    throw new GitHubRepoCryptoError("path_traversal", "itemId contains forbidden path traversal characters");
  }
  if (
    hasControlChars(itemId) ||
    UNSAFE_PATH_CHARS_RE.test(itemId) ||
    itemId.startsWith(".") ||
    itemId.endsWith(".") ||
    !SAFE_ITEM_ID_RE.test(itemId) ||
    WINDOWS_RESERVED_NAME_RE.test(itemId)
  ) {
    throw new GitHubRepoCryptoError("invalid_item_id", "itemId contains disallowed characters");
  }
  return itemId;
}

function normalizeGitHubLogin(login) {
  if (typeof login !== "string") {
    throw new GitHubRepoCryptoError("bad_input", "githubLogin must be a string");
  }
  const trimmed = login.trim();
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /%2e|%2f|%5c/i.test(trimmed)
  ) {
    throw new GitHubRepoCryptoError("path_traversal", "githubLogin contains forbidden path characters");
  }
  const normalized = trimmed.toLowerCase();
  if (!SAFE_GITHUB_LOGIN_RE.test(normalized) || normalized.includes("--")) {
    throw new GitHubRepoCryptoError("bad_input", "invalid githubLogin");
  }
  return normalized;
}

function normalizeGitHubRole(role) {
  if (typeof role !== "string" || !(role in ROLE_NORMALIZE_MAP)) {
    throw new GitHubRepoCryptoError("bad_input", "role must be admin, write, or read");
  }
  return ROLE_NORMALIZE_MAP[role];
}

function checkRepoName(repo) {
  if (typeof repo !== "string") {
    throw new GitHubRepoCryptoError("bad_input", "repo must be a string");
  }
  const trimmed = repo.trim();
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.endsWith(".git") ||
    !SAFE_REPO_NAME_RE.test(trimmed)
  ) {
    throw new GitHubRepoCryptoError("bad_input", "invalid repository name");
  }
  return trimmed;
}

// --- key pairs & fingerprints --------------------------------------------------------

function rawPublicKey(keyObject) {
  return keyObject.export({ format: "der", type: "spki" }).subarray(12);
}

function rawPrivateKey(keyObject) {
  return keyObject.export({ format: "der", type: "pkcs8" }).subarray(16);
}

function publicKeyFromRaw(type, raw) {
  const bytes = asKeyBytes(raw, KEY_LEN, "public_key", `${type} public key`);
  try {
    return nodeCrypto.createPublicKey({ key: Buffer.concat([DER[type].spki, bytes]), format: "der", type: "spki" });
  } catch {
    throw new GitHubRepoCryptoError("public_key", `bad ${type} public key`);
  }
}

function privateKeyFromRaw(type, raw) {
  const bytes = asKeyBytes(raw, KEY_LEN, "private_key", `${type} private key`);
  try {
    return nodeCrypto.createPrivateKey({ key: Buffer.concat([DER[type].pkcs8, bytes]), format: "der", type: "pkcs8" });
  } catch {
    throw new GitHubRepoCryptoError("private_key", `bad ${type} private key`);
  }
}

function generateProjectKey() {
  return nodeCrypto.randomBytes(KEY_LEN);
}

function generateIdentityKeyPair() {
  const box = nodeCrypto.generateKeyPairSync("x25519");
  const sign = nodeCrypto.generateKeyPairSync("ed25519");
  return {
    boxPub: rawPublicKey(box.publicKey),
    boxPriv: rawPrivateKey(box.privateKey),
    signPub: rawPublicKey(sign.publicKey),
    signPriv: rawPrivateKey(sign.privateKey),
  };
}

/** Non-reversible 64-hex pin/fingerprint uniquely binding (projectKey, projectId, keyVersion). */
function projectKeyFingerprint({ projectKey, projectId, keyVersion }) {
  const key = checkProjectKey(projectKey);
  const pid = checkProjectId(projectId);
  const kv = checkKeyVersion(keyVersion);
  return hkdf(key, frame(KEY_PIN_DOMAIN, pid, kv)).toString("hex");
}

function memberKeyFingerprint(boxPub, signPub) {
  const b = asKeyBytes(boxPub, KEY_LEN, "public_key", "boxPub");
  const s = asKeyBytes(signPub, KEY_LEN, "public_key", "signPub");
  const hex = sha256(b, s).subarray(0, 16).toString("hex");
  return hex.match(/.{4}/g).join(" ");
}

function publicIdentityOf(keys) {
  const boxPub = asKeyBytes(keys?.boxPub, KEY_LEN, "public_key", "boxPub");
  const signPub = asKeyBytes(keys?.signPub, KEY_LEN, "public_key", "signPub");
  publicKeyFromRaw("x25519", boxPub);
  publicKeyFromRaw("ed25519", signPub);
  return {
    boxPub: b64u(boxPub),
    signPub: b64u(signPub),
    fingerprint: memberKeyFingerprint(boxPub, signPub),
  };
}

function x25519(privateKey, publicKey) {
  let shared;
  try {
    shared = nodeCrypto.diffieHellman({ privateKey, publicKey });
  } catch {
    throw new GitHubRepoCryptoError("public_key", "unusable X25519 public key");
  }
  if (shared.every((b) => b === 0)) {
    throw new GitHubRepoCryptoError("public_key", "low-order X25519 public key rejected");
  }
  return shared;
}

// --- AAD builders & item / tombstone / meta encryption -------------------------------

function itemAad(projectId, itemId, revision, keyVersion, { isTombstone = false } = {}) {
  return frame(
    isTombstone ? TOMBSTONE_AAD_DOMAIN : ITEM_AAD_DOMAIN,
    checkProjectId(projectId),
    checkSafeItemId(itemId),
    checkRevision(revision),
    checkKeyVersion(keyVersion),
  );
}

function tombstoneAad(projectId, itemId, revision, keyVersion) {
  return itemAad(projectId, itemId, revision, keyVersion, { isTombstone: true });
}

function metaAad(projectId, keyVersion) {
  return frame(META_AAD_DOMAIN, checkProjectId(projectId), checkKeyVersion(keyVersion));
}

function keyWrapAad(projectId, keyVersion, githubLogin) {
  return frame(
    WRAP_AAD_DOMAIN,
    checkProjectId(projectId),
    checkKeyVersion(keyVersion),
    normalizeGitHubLogin(githubLogin),
  );
}

function parseEnvelopeInput(input) {
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      throw new GitHubRepoCryptoError("decrypt_failed", "malformed envelope JSON");
    }
    throw new GitHubRepoCryptoError("decrypt_failed", "malformed envelope JSON");
  }
  if (input && typeof input === "object" && !Array.isArray(input)) return input;
  throw new GitHubRepoCryptoError("decrypt_failed", "envelope must be an object or JSON string");
}

function decodeIvAndCiphertext(ivRaw, ctRaw) {
  let iv;
  let ct;
  try {
    iv = Buffer.isBuffer(ivRaw) ? ivRaw : fromB64u(ivRaw);
    ct = Buffer.isBuffer(ctRaw) ? ctRaw : fromB64u(ctRaw);
  } catch {
    throw new GitHubRepoCryptoError("decrypt_failed", "bad iv or ciphertext encoding");
  }
  if (iv.length !== NONCE_LEN || ct.length < TAG_LEN) {
    throw new GitHubRepoCryptoError("decrypt_failed", "bad iv or ciphertext length");
  }
  return { iv, ct };
}

/**
 * Encrypts a single item (`.clowder/items/<id>.enc`) or tombstone (`.clowder/tombstones/<id>.enc`)
 * into a contract-compliant `ItemEnvelope` / `TombstoneEnvelope`.
 */
function encryptItem({
  projectId,
  itemId,
  revision,
  keyVersion,
  projectKey,
  plaintextJson,
  plaintext,
  kind,
  updatedBy,
  updatedAt,
  deletedBy,
  deletedAt,
  isTombstone = false,
}) {
  const key = checkProjectKey(projectKey);
  const pid = checkProjectId(projectId);
  const iid = checkSafeItemId(itemId);
  const rev = checkRevision(revision);
  const kv = checkKeyVersion(keyVersion);

  const source = plaintextJson !== undefined ? plaintextJson : plaintext;
  if (source === undefined) {
    throw new GitHubRepoCryptoError("bad_input", "plaintextJson is required");
  }
  let serialized;
  if (typeof source === "string") {
    try {
      JSON.parse(source);
    } catch {
      throw new GitHubRepoCryptoError("bad_input", "plaintextJson string must be valid JSON");
    }
    serialized = source;
  } else {
    serialized = JSON.stringify(source);
    if (typeof serialized !== "string") {
      throw new GitHubRepoCryptoError("bad_input", "plaintextJson must be JSON-serializable");
    }
  }

  const { iv, ciphertext } = sealDetached(
    key,
    Buffer.from(serialized, "utf8"),
    itemAad(pid, iid, rev, kv, { isTombstone }),
  );

  const actor = isTombstone
    ? (deletedBy !== undefined ? normalizeGitHubLogin(deletedBy) : updatedBy !== undefined ? normalizeGitHubLogin(updatedBy) : "clowder")
    : (updatedBy !== undefined ? normalizeGitHubLogin(updatedBy) : "clowder");
  const ts = isTombstone
    ? (Number.isFinite(deletedAt) ? deletedAt : Number.isFinite(updatedAt) ? updatedAt : Date.now())
    : (Number.isFinite(updatedAt) ? updatedAt : Date.now());

  if (isTombstone) {
    return {
      v: CRYPTO_VERSION,
      projectId: pid,
      itemId: iid,
      ...(typeof kind === "string" && kind ? { kind } : {}),
      revision: rev,
      keyVersion: kv,
      alg: AEAD_ALG,
      iv: b64u(iv),
      ciphertext: b64u(ciphertext),
      deletedBy: actor,
      deletedAt: ts,
    };
  }

  return {
    v: CRYPTO_VERSION,
    projectId: pid,
    itemId: iid,
    ...(typeof kind === "string" && kind ? { kind } : {}),
    revision: rev,
    keyVersion: kv,
    alg: AEAD_ALG,
    iv: b64u(iv),
    ciphertext: b64u(ciphertext),
    updatedBy: actor,
    updatedAt: ts,
  };
}

function encryptTombstone(input) {
  return encryptItem({ ...input, isTombstone: true });
}

/**
 * Decrypts an `ItemEnvelope` / `TombstoneEnvelope` (or direct iv + ciphertext fields)
 * with strict AAD verification. Tampering projectId, itemId, revision, keyVersion,
 * domain (item vs tombstone), iv, or any ciphertext/tag byte fails.
 */
function decryptItem({
  envelope,
  projectId,
  itemId,
  revision,
  keyVersion,
  projectKey,
  iv,
  ciphertext,
  isTombstone,
}) {
  const key = checkProjectKey(projectKey);

  let pid = projectId;
  let iid = itemId;
  let rev = revision;
  let kv = keyVersion;
  let ivRaw = iv;
  let ctRaw = ciphertext;
  let tombstoneMode = isTombstone;

  if (envelope !== undefined) {
    const env = parseEnvelopeInput(envelope);
    if (env.v !== CRYPTO_VERSION || (env.alg !== undefined && env.alg !== AEAD_ALG)) {
      throw new GitHubRepoCryptoError("decrypt_failed", "unsupported item envelope version or algorithm");
    }
    if (pid !== undefined && env.projectId !== pid) {
      throw new GitHubRepoCryptoError("decrypt_failed", "envelope projectId mismatch");
    }
    if (iid !== undefined && env.itemId !== iid) {
      throw new GitHubRepoCryptoError("decrypt_failed", "envelope itemId mismatch");
    }
    if (rev !== undefined && env.revision !== rev) {
      throw new GitHubRepoCryptoError("decrypt_failed", "envelope revision mismatch");
    }
    if (kv !== undefined && env.keyVersion !== kv) {
      throw new GitHubRepoCryptoError("decrypt_failed", "envelope keyVersion mismatch");
    }
    if (tombstoneMode === undefined) {
      tombstoneMode = typeof env.deletedBy === "string" && env.updatedBy === undefined;
    }
    pid = env.projectId;
    iid = env.itemId;
    rev = env.revision;
    kv = env.keyVersion;
    ivRaw = env.iv;
    ctRaw = env.ciphertext;
  }

  const validPid = checkProjectId(pid);
  const validIid = checkSafeItemId(iid);
  const validRev = checkRevision(rev);
  const validKv = checkKeyVersion(kv);
  const { iv: ivBuf, ct: ctBuf } = decodeIvAndCiphertext(ivRaw, ctRaw);

  const plainBytes = openDetached(
    key,
    ivBuf,
    ctBuf,
    itemAad(validPid, validIid, validRev, validKv, { isTombstone: Boolean(tombstoneMode) }),
  );
  const plaintextJson = plainBytes.toString("utf8");
  let plaintext;
  try {
    plaintext = JSON.parse(plaintextJson);
  } catch {
    throw new GitHubRepoCryptoError("decrypt_failed", "decrypted item is not valid JSON");
  }

  return {
    v: CRYPTO_VERSION,
    projectId: validPid,
    itemId: validIid,
    revision: validRev,
    keyVersion: validKv,
    plaintextJson,
    plaintext,
  };
}

function decryptTombstone(input) {
  return decryptItem({ ...input, isTombstone: true });
}

/**
 * Encrypts `.clowder/meta.enc` into a contract-compliant `MetaEnvelope` with
 * AAD = frame("clowder/gh/meta/v1", projectId, keyVersion).
 */
function encryptMeta({
  projectId,
  keyVersion,
  projectKey,
  meta,
  revision,
  updatedBy,
  updatedAt,
}) {
  const key = checkProjectKey(projectKey);
  const pid = checkProjectId(projectId);
  const kv = checkKeyVersion(keyVersion);
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw new GitHubRepoCryptoError("bad_input", "meta must be an object");
  }
  if (revision !== undefined) checkRevision(revision);
  const actor = updatedBy !== undefined
    ? normalizeGitHubLogin(updatedBy)
    : typeof meta.updatedBy === "string" && meta.updatedBy
      ? normalizeGitHubLogin(meta.updatedBy)
      : "clowder";
  const ts = Number.isFinite(updatedAt)
    ? updatedAt
    : Number.isFinite(meta.updatedAt)
      ? meta.updatedAt
      : Date.now();

  const payload = {
    ...meta,
    v: CRYPTO_VERSION,
    projectId: pid,
    keyVersion: kv,
    updatedBy: actor,
    updatedAt: ts,
  };
  const { iv, ciphertext } = sealDetached(
    key,
    Buffer.from(JSON.stringify(payload), "utf8"),
    metaAad(pid, kv),
  );
  return {
    v: CRYPTO_VERSION,
    projectId: pid,
    ...(revision !== undefined ? { revision } : {}),
    keyVersion: kv,
    alg: AEAD_ALG,
    iv: b64u(iv),
    ciphertext: b64u(ciphertext),
    updatedBy: actor,
    updatedAt: ts,
  };
}

/**
 * Decrypts `.clowder/meta.enc` and verifies inner projectId & keyVersion match AAD.
 */
function decryptMeta({ envelope, projectId, keyVersion, projectKey, iv, ciphertext }) {
  const key = checkProjectKey(projectKey);
  let pid = projectId;
  let kv = keyVersion;
  let ivRaw = iv;
  let ctRaw = ciphertext;
  let outerUpdatedBy;

  if (envelope !== undefined) {
    const env = parseEnvelopeInput(envelope);
    if (env.v !== CRYPTO_VERSION || (env.alg !== undefined && env.alg !== AEAD_ALG)) {
      throw new GitHubRepoCryptoError("decrypt_failed", "unsupported meta envelope version or algorithm");
    }
    if (pid !== undefined && env.projectId !== pid) {
      throw new GitHubRepoCryptoError("decrypt_failed", "meta envelope projectId mismatch");
    }
    if (kv !== undefined && env.keyVersion !== kv) {
      throw new GitHubRepoCryptoError("decrypt_failed", "meta envelope keyVersion mismatch");
    }
    pid = env.projectId;
    kv = env.keyVersion;
    ivRaw = env.iv;
    ctRaw = env.ciphertext;
    outerUpdatedBy = env.updatedBy;
  }

  const validPid = checkProjectId(pid);
  const validKv = checkKeyVersion(kv);
  const { iv: ivBuf, ct: ctBuf } = decodeIvAndCiphertext(ivRaw, ctRaw);

  const plainBytes = openDetached(key, ivBuf, ctBuf, metaAad(validPid, validKv));
  let parsed;
  try {
    parsed = JSON.parse(plainBytes.toString("utf8"));
  } catch {
    throw new GitHubRepoCryptoError("decrypt_failed", "decrypted meta is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || parsed.v !== CRYPTO_VERSION) {
    throw new GitHubRepoCryptoError("decrypt_failed", "invalid decrypted meta payload");
  }
  if (parsed.projectId !== undefined && parsed.projectId !== validPid) {
    throw new GitHubRepoCryptoError("decrypt_failed", "inner meta projectId mismatch");
  }
  if (parsed.keyVersion !== validKv) {
    throw new GitHubRepoCryptoError("decrypt_failed", "inner meta keyVersion mismatch");
  }
  if (
    outerUpdatedBy !== undefined &&
    outerUpdatedBy !== null &&
    outerUpdatedBy !== "" &&
    typeof parsed.updatedBy === "string" &&
    parsed.updatedBy !== ""
  ) {
    let normOuter;
    let normInner;
    try {
      normOuter = normalizeGitHubLogin(outerUpdatedBy);
      normInner = normalizeGitHubLogin(parsed.updatedBy);
    } catch {
      throw new GitHubRepoCryptoError("decrypt_failed", "meta envelope updatedBy mismatch");
    }
    if (normOuter !== normInner) {
      throw new GitHubRepoCryptoError("decrypt_failed", "meta envelope updatedBy mismatch");
    }
  }
  return {
    v: CRYPTO_VERSION,
    projectId: validPid,
    keyVersion: validKv,
    meta: parsed,
  };
}

// --- owners & Ed25519 owner endorsement ----------------------------------------------

function normalizeOwners(owners) {
  if (!Array.isArray(owners) || owners.length < 1 || owners.length > MAX_OWNERS) {
    throw new GitHubRepoCryptoError("owners", `owners must have 1..${MAX_OWNERS} entries`);
  }
  const out = owners.map((o) => {
    const githubLogin = normalizeGitHubLogin(o?.githubLogin);
    const signPub = asKeyBytes(o?.signPub, KEY_LEN, "owners", "owner signPub");
    publicKeyFromRaw("ed25519", signPub);
    return { githubLogin, signPub: Buffer.from(signPub) };
  }).sort((a, b) => (a.githubLogin < b.githubLogin ? -1 : a.githubLogin > b.githubLogin ? 1 : 0));

  for (let i = 1; i < out.length; i += 1) {
    if (out[i].githubLogin === out[i - 1].githubLogin) {
      throw new GitHubRepoCryptoError("owners", "duplicate owner in owners list");
    }
  }
  return out;
}

function ownersCanonicalBytes(owners) {
  const list = normalizeOwners(owners);
  return frame(...list.flatMap((o) => [o.githubLogin, b64u(o.signPub)]));
}

function ownersToJson(owners) {
  return normalizeOwners(owners).map((o) => ({
    githubLogin: o.githubLogin,
    signPub: b64u(o.signPub),
  }));
}

function ownersFromJson(value) {
  if (!Array.isArray(value)) {
    throw new GitHubRepoCryptoError("owners", "owners JSON must be an array");
  }
  return normalizeOwners(value.map((o) => ({
    githubLogin: o?.githubLogin,
    signPub: o?.signPub,
  })));
}

function sameOwners(a, b) {
  return ownersCanonicalBytes(a).equals(ownersCanonicalBytes(b));
}

function endorsementMessage({ projectId, keyVersion, keyFingerprint, owners, prevKeyPin }) {
  if (typeof keyFingerprint !== "string" || !HEX64_RE.test(keyFingerprint)) {
    throw new GitHubRepoCryptoError("bad_input", "keyFingerprint must be 64 lowercase hex chars");
  }
  if (prevKeyPin !== undefined && prevKeyPin !== null && prevKeyPin !== "") {
    if (typeof prevKeyPin !== "string" || !HEX64_RE.test(prevKeyPin)) {
      throw new GitHubRepoCryptoError("bad_input", "prevKeyPin must be 64 lowercase hex chars");
    }
  }
  return frame(
    ENDORSE_DOMAIN,
    checkProjectId(projectId),
    checkKeyVersion(keyVersion),
    keyFingerprint,
    b64u(ownersCanonicalBytes(owners)),
    prevKeyPin || "",
  );
}

/**
 * Signs an Ed25519 owner endorsement covering (projectId, keyVersion, keyFingerprint, owners, prevKeyPin).
 */
function endorseProjectKey({
  projectId,
  keyVersion,
  projectKey,
  owners,
  signer,
  prevKeyPin,
  prevKeyFingerprint,
}) {
  const pid = checkProjectId(projectId);
  const kv = checkKeyVersion(keyVersion);
  const list = normalizeOwners(owners);
  const signerLogin = normalizeGitHubLogin(signer?.githubLogin);
  const signPrivObj = privateKeyFromRaw("ed25519", signer?.signPriv);
  const signerPub = rawPublicKey(nodeCrypto.createPublicKey(signPrivObj));

  const ownerEntry = list.find((o) => o.githubLogin === signerLogin);
  if (!ownerEntry || !ownerEntry.signPub.equals(signerPub)) {
    throw new GitHubRepoCryptoError("owners", "signer is not an owner with a matching Ed25519 public key");
  }

  const prevPin = prevKeyPin ?? prevKeyFingerprint ?? null;
  const keyFingerprint = projectKeyFingerprint({ projectKey, projectId: pid, keyVersion: kv });
  const msg = endorsementMessage({
    projectId: pid,
    keyVersion: kv,
    keyFingerprint,
    owners: list,
    prevKeyPin: prevPin || "",
  });
  const signature = nodeCrypto.sign(null, msg, signPrivObj);

  return {
    v: CRYPTO_VERSION,
    projectId: pid,
    keyVersion: kv,
    keyFingerprint,
    keyPin: keyFingerprint,
    prevKeyPin: prevPin || null,
    prevKeyFingerprint: prevPin || null,
    owners: ownersToJson(list),
    signerLogin,
    signature: b64u(signature),
  };
}

/**
 * Verifies an Ed25519 owner endorsement.
 * When `trustedOwners` is supplied (e.g. from device pins), the signer MUST match
 * one of `trustedOwners` (login + exact signPub).
 */
function verifyEndorsement({
  endorsement,
  projectId,
  keyVersion,
  projectKey,
  keyFingerprint,
  keyPin,
  trustedOwners,
  expectedPrevKeyPin,
  expectedPrevKeyFingerprint,
}) {
  try {
    if (!endorsement || typeof endorsement !== "object" || endorsement.v !== CRYPTO_VERSION) {
      return { valid: false, code: "signature_invalid", reason: "malformed_endorsement" };
    }
    const pid = checkProjectId(projectId);
    const kv = checkKeyVersion(keyVersion);
    if (endorsement.projectId !== pid || endorsement.keyVersion !== kv) {
      return { valid: false, code: "signature_invalid", reason: "scope_mismatch" };
    }

    const expectedFp = projectKey !== undefined
      ? projectKeyFingerprint({ projectKey, projectId: pid, keyVersion: kv })
      : (keyFingerprint ?? keyPin);
    if (typeof expectedFp !== "string" || !HEX64_RE.test(expectedFp)) {
      return { valid: false, code: "signature_invalid", reason: "missing_fingerprint" };
    }
    const endorsedFp = endorsement.keyFingerprint ?? endorsement.keyPin;
    if (endorsedFp !== expectedFp) {
      return { valid: false, code: "signature_invalid", reason: "fingerprint_mismatch" };
    }

    const expectedPrev = expectedPrevKeyPin !== undefined ? expectedPrevKeyPin : expectedPrevKeyFingerprint;
    const actualPrev = endorsement.prevKeyPin ?? endorsement.prevKeyFingerprint ?? null;
    if (expectedPrev !== undefined && actualPrev !== expectedPrev) {
      return { valid: false, code: "signature_invalid", reason: "prev_fingerprint_mismatch" };
    }

    const endorsedOwners = ownersFromJson(endorsement.owners);
    const signerLogin = normalizeGitHubLogin(endorsement.signerLogin);

    const trustPool = trustedOwners !== undefined ? normalizeOwners(trustedOwners) : endorsedOwners;
    const trustedSigner = trustPool.find((o) => o.githubLogin === signerLogin);
    if (!trustedSigner) {
      return { valid: false, code: "signature_invalid", reason: "untrusted_signer" };
    }
    if (trustedOwners !== undefined) {
      const inNew = endorsedOwners.find((o) => o.githubLogin === signerLogin);
      if (inNew && !inNew.signPub.equals(trustedSigner.signPub)) {
        return { valid: false, code: "signature_invalid", reason: "signer_key_mismatch" };
      }
    }

    const sigBytes = fromB64u(endorsement.signature);
    if (sigBytes.length !== 64) {
      return { valid: false, code: "signature_invalid", reason: "bad_signature_length" };
    }

    const msg = endorsementMessage({
      projectId: pid,
      keyVersion: kv,
      keyFingerprint: expectedFp,
      owners: endorsedOwners,
      prevKeyPin: actualPrev || "",
    });
    const ok = nodeCrypto.verify(null, msg, publicKeyFromRaw("ed25519", trustedSigner.signPub), sigBytes);
    if (!ok) {
      return { valid: false, code: "signature_invalid", reason: "invalid_signature" };
    }
    return {
      valid: true,
      signerLogin,
      signerSignPub: Buffer.from(trustedSigner.signPub),
      owners: endorsedOwners,
      keyFingerprint: expectedFp,
      keyPin: expectedFp,
      prevKeyPin: actualPrev || null,
      prevKeyFingerprint: actualPrev || null,
    };
  } catch {
    return { valid: false, code: "signature_invalid", reason: "verification_error" };
  }
}

// --- per-member X25519 key wrapping (.clowder/key_wraps/<githubLogin>.enc) -----------

function wrapKdfKey(shared, ephemeralPub, recipientBoxPub, projectId, keyVersion, recipientLogin) {
  return hkdf(
    shared,
    frame(WRAP_KDF_DOMAIN, projectId, keyVersion, recipientLogin),
    Buffer.concat([ephemeralPub, recipientBoxPub]),
  );
}

function wrapSigMessage({ projectId, keyVersion, recipientLogin, recipientBoxPub, keyFingerprint, owners, prevKeyPin }) {
  return frame(
    WRAP_SIG_DOMAIN,
    projectId,
    keyVersion,
    recipientLogin,
    b64u(recipientBoxPub),
    keyFingerprint,
    b64u(ownersCanonicalBytes(owners)),
    prevKeyPin || "",
  );
}

/**
 * Wraps `projectKey` for a single member into a contract-compliant `GitHubKeyWrapEnvelope`
 * (`.clowder/key_wraps/<githubLogin>.enc`) using ephemeral X25519 + HKDF-SHA256 + AES-256-GCM,
 * signed by an Ed25519 project owner over keyVersion + keyFingerprint + owners + recipientBoxPub.
 */
function wrapProjectKeyForMember({
  projectId,
  keyVersion,
  projectKey,
  recipientLogin,
  recipientBoxPub,
  owners,
  signer,
  prevKeyPin,
  prevKeyFingerprint,
  endorsement,
  createdAt = Date.now(),
}) {
  const key = checkProjectKey(projectKey);
  const pid = checkProjectId(projectId);
  const kv = checkKeyVersion(keyVersion);
  const login = normalizeGitHubLogin(recipientLogin);
  const memberBoxPub = asKeyBytes(recipientBoxPub, KEY_LEN, "public_key", "recipientBoxPub");
  const memberPubObj = publicKeyFromRaw("x25519", memberBoxPub);
  const prevPin = prevKeyPin ?? prevKeyFingerprint ?? undefined;
  if (prevPin !== undefined && (typeof prevPin !== "string" || !HEX64_RE.test(prevPin))) {
    throw new GitHubRepoCryptoError("bad_input", "prevKeyPin must be 64 lowercase hex chars");
  }

  let finalEndorsement = endorsement;
  if (!finalEndorsement) {
    if (!signer || !owners) {
      throw new GitHubRepoCryptoError("owners", "either endorsement or (owners + signer) is required");
    }
    finalEndorsement = endorseProjectKey({
      projectId: pid,
      keyVersion: kv,
      projectKey: key,
      owners,
      signer,
      prevKeyPin: prevPin ?? null,
    });
  } else {
    const check = verifyEndorsement({
      endorsement: finalEndorsement,
      projectId: pid,
      keyVersion: kv,
      projectKey: key,
    });
    if (!check.valid) {
      throw new GitHubRepoCryptoError("signature_invalid", `invalid endorsement: ${check.reason}`);
    }
  }

  const resolvedOwners = ownersFromJson(finalEndorsement.owners);
  const resolvedPrevPin = prevPin ?? finalEndorsement.prevKeyPin ?? undefined;

  const eph = nodeCrypto.generateKeyPairSync("x25519");
  const ephemeralPub = rawPublicKey(eph.publicKey);
  const shared = x25519(eph.privateKey, memberPubObj);
  const wrapKey = wrapKdfKey(shared, ephemeralPub, memberBoxPub, pid, kv, login);
  const { iv, ciphertext } = sealDetached(wrapKey, key, keyWrapAad(pid, kv, login));

  let signature = finalEndorsement.signature;
  let hasRecipientBoundSignature = false;
  if (signer) {
    const signPrivObj = privateKeyFromRaw("ed25519", signer.signPriv);
    const signerLogin = normalizeGitHubLogin(signer.githubLogin);
    if (signerLogin !== finalEndorsement.signerLogin) {
      throw new GitHubRepoCryptoError("owners", "wrap signer must match endorsement signer");
    }
    const sig = nodeCrypto.sign(
      null,
      wrapSigMessage({
        projectId: pid,
        keyVersion: kv,
        recipientLogin: login,
        recipientBoxPub: memberBoxPub,
        keyFingerprint: finalEndorsement.keyFingerprint,
        owners: resolvedOwners,
        prevKeyPin: resolvedPrevPin || "",
      }),
      signPrivObj,
    );
    signature = b64u(sig);
    hasRecipientBoundSignature = true;
  }

  return {
    v: CRYPTO_VERSION,
    projectId: pid,
    keyVersion: kv,
    recipientLogin: login,
    ephemeralPub: b64u(ephemeralPub),
    alg: KEY_WRAP_ALG,
    iv: b64u(iv),
    ciphertext: b64u(ciphertext),
    signerLogin: finalEndorsement.signerLogin,
    signature,
    ...(resolvedPrevPin ? { prevKeyPin: resolvedPrevPin } : {}),
    createdAt,
    endorsement: finalEndorsement,
    ...(hasRecipientBoundSignature ? { signatureScope: "recipient_wrap" } : {}),
  };
}

/**
 * Unwraps a member's `.clowder/key_wraps/<githubLogin>.enc` envelope and verifies
 * both the owner endorsement and the Ed25519 wrap signature.
 */
function unwrapProjectKeyForMember({
  envelope,
  projectId,
  keyVersion,
  recipientLogin,
  recipientBoxPriv,
  trustedOwners,
  expectedPrevKeyPin,
  expectedPrevKeyFingerprint,
  requireWrapSignature = false,
}) {
  const env = parseEnvelopeInput(envelope);
  if (env.v !== CRYPTO_VERSION || env.alg !== KEY_WRAP_ALG) {
    throw new GitHubRepoCryptoError("decrypt_failed", "unsupported key wrap envelope");
  }

  const login = normalizeGitHubLogin(recipientLogin);
  const pid = projectId !== undefined ? checkProjectId(projectId) : checkProjectId(env.projectId);
  const kv = keyVersion !== undefined ? checkKeyVersion(keyVersion) : checkKeyVersion(env.keyVersion);

  if (env.projectId !== pid || env.keyVersion !== kv || env.recipientLogin !== login) {
    throw new GitHubRepoCryptoError("decrypt_failed", "key wrap envelope metadata mismatch");
  }

  const privObj = privateKeyFromRaw("x25519", recipientBoxPriv);
  const memberBoxPub = rawPublicKey(nodeCrypto.createPublicKey(privObj));

  let ephemeralPub;
  let ivBuf;
  let ctBuf;
  try {
    ephemeralPub = asKeyBytes(env.ephemeralPub, KEY_LEN, "decrypt_failed", "ephemeralPub");
    ({ iv: ivBuf, ct: ctBuf } = decodeIvAndCiphertext(env.iv, env.ciphertext));
  } catch {
    throw new GitHubRepoCryptoError("decrypt_failed", "malformed key wrap payload");
  }

  let shared;
  try {
    shared = x25519(privObj, publicKeyFromRaw("x25519", ephemeralPub));
  } catch {
    throw new GitHubRepoCryptoError("decrypt_failed", "unusable ephemeral public key");
  }

  const wrapKey = wrapKdfKey(shared, ephemeralPub, memberBoxPub, pid, kv, login);
  const projectKey = openDetached(wrapKey, ivBuf, ctBuf, keyWrapAad(pid, kv, login));
  checkProjectKey(projectKey);

  const expectedPrev = expectedPrevKeyPin !== undefined ? expectedPrevKeyPin : expectedPrevKeyFingerprint;
  const endorsed = verifyEndorsement({
    endorsement: env.endorsement,
    projectId: pid,
    keyVersion: kv,
    projectKey,
    trustedOwners,
    expectedPrevKeyPin: expectedPrev,
  });
  if (!endorsed.valid) {
    throw new GitHubRepoCryptoError("signature_invalid", `key wrap endorsement rejected: ${endorsed.reason}`, {
      reason: endorsed.reason,
    });
  }

  if (env.signerLogin !== endorsed.signerLogin) {
    throw new GitHubRepoCryptoError("signature_invalid", "key wrap signerLogin does not match endorsement signer");
  }
  if ((env.prevKeyPin ?? null) !== (endorsed.prevKeyPin ?? null)) {
    throw new GitHubRepoCryptoError("signature_invalid", "key wrap prevKeyPin does not match endorsement");
  }

  // Always verify top-level `signature` (either recipient-bound wrap sig or endorsement sig).
  let sigBytes;
  try {
    sigBytes = fromB64u(env.signature);
  } catch {
    throw new GitHubRepoCryptoError("signature_invalid", "malformed key wrap signature");
  }
  if (sigBytes.length !== 64) {
    throw new GitHubRepoCryptoError("signature_invalid", "bad key wrap signature length");
  }

  const recipientWrapOk = nodeCrypto.verify(
    null,
    wrapSigMessage({
      projectId: pid,
      keyVersion: kv,
      recipientLogin: login,
      recipientBoxPub: memberBoxPub,
      keyFingerprint: endorsed.keyFingerprint,
      owners: endorsed.owners,
      prevKeyPin: endorsed.prevKeyPin || "",
    }),
    publicKeyFromRaw("ed25519", endorsed.signerSignPub),
    sigBytes,
  );

  if (!recipientWrapOk) {
    if (requireWrapSignature || env.signatureScope === "recipient_wrap" || env.signature !== env.endorsement.signature) {
      throw new GitHubRepoCryptoError("signature_invalid", "recipient wrap signature mismatch");
    }
  }

  return {
    projectId: pid,
    keyVersion: kv,
    recipientLogin: login,
    projectKey,
    keyFingerprint: endorsed.keyFingerprint,
    keyPin: endorsed.keyFingerprint,
    prevKeyPin: endorsed.prevKeyPin,
    prevKeyFingerprint: endorsed.prevKeyPin,
    owners: endorsed.owners,
    signerLogin: endorsed.signerLogin,
    endorsement: env.endorsement,
  };
}

/**
 * Convenience initializer for creating a brand-new GitHub project's key material (keyVersion 1).
 */
function initProjectCrypto({
  projectId,
  githubLogin,
  displayName,
  keys,
  keyVersion = 1,
  createdAt = Date.now(),
}) {
  const pid = checkProjectId(projectId);
  const kv = checkKeyVersion(keyVersion);
  const login = normalizeGitHubLogin(githubLogin);
  const identityKeys = keys || generateIdentityKeyPair();
  const pub = publicIdentityOf(identityKeys);
  const projectKey = generateProjectKey();
  const keyPin = projectKeyFingerprint({ projectKey, projectId: pid, keyVersion: kv });
  const owners = [{ githubLogin: login, signPub: identityKeys.signPub }];
  const keyWrap = wrapProjectKeyForMember({
    projectId: pid,
    keyVersion: kv,
    projectKey,
    recipientLogin: login,
    recipientBoxPub: identityKeys.boxPub,
    owners,
    signer: { githubLogin: login, signPriv: identityKeys.signPriv },
    createdAt,
  });

  const memberRecord = {
    githubLogin: login,
    ...(typeof displayName === "string" && displayName.trim() ? { displayName: displayName.trim() } : {}),
    role: "admin",
    boxPub: pub.boxPub,
    signPub: pub.signPub,
    fingerprint: pub.fingerprint,
    addedAt: createdAt,
    addedBy: login,
    keyVersion: kv,
  };

  return {
    projectId: pid,
    keyVersion: kv,
    projectKey,
    keyPin,
    keyFingerprint: keyPin,
    identityKeys,
    owners,
    ownersJson: ownersToJson(owners),
    endorsement: keyWrap.endorsement,
    keyWrap,
    memberRecord,
  };
}

// --- invites (clowder:gh:1:...) ------------------------------------------------------

function deriveInviteId(inviteSecretBytes) {
  return sha256(frame(INVITE_ID_DOMAIN, b64u(inviteSecretBytes))).subarray(0, 16).toString("hex");
}

function deriveInviteWrapKey(inviteSecretBytes, projectId, keyVersion) {
  return hkdf(inviteSecretBytes, frame(INVITE_KDF_DOMAIN, projectId, keyVersion));
}

function encodeInviteCode(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GitHubRepoCryptoError("invalid_invite", "invite payload must be an object");
  }
  const owner = normalizeGitHubLogin(payload.owner);
  const repo = checkRepoName(payload.repo);
  const projectId = checkProjectId(payload.projectId);
  const keyVersion = checkKeyVersion(payload.keyVersion);
  const secretBytes = typeof payload.inviteSecret === "string"
    ? fromB64u(payload.inviteSecret)
    : Buffer.isBuffer(payload.inviteSecret)
      ? payload.inviteSecret
      : null;
  if (!secretBytes || secretBytes.length < MIN_INVITE_SECRET_LEN || secretBytes.length > 64) {
    throw new GitHubRepoCryptoError("invalid_invite", "invalid invite secret");
  }
  const role = normalizeGitHubRole(payload.role);
  const normalized = {
    owner,
    repo,
    projectId,
    keyVersion,
    inviteSecret: b64u(secretBytes),
    ...(payload.invitedLogin !== undefined && payload.invitedLogin !== null && payload.invitedLogin !== ""
      ? { invitedLogin: normalizeGitHubLogin(payload.invitedLogin) }
      : {}),
    role,
  };
  const encoded = `${INVITE_CODE_PREFIX}${b64u(Buffer.from(JSON.stringify(normalized), "utf8"))}`;
  if (encoded.length > MAX_INVITE_CODE_LEN) {
    throw new GitHubRepoCryptoError("invalid_invite", "invite code exceeds maximum length");
  }
  return encoded;
}

function decodeInviteCode(inviteCode) {
  const trimmed = typeof inviteCode === "string" ? inviteCode.trim() : "";
  if (!trimmed || trimmed.length > MAX_INVITE_CODE_LEN || !trimmed.startsWith(INVITE_CODE_PREFIX)) {
    throw new GitHubRepoCryptoError("invalid_invite", "not a valid Clowder GitHub invite code");
  }
  let parsed;
  try {
    parsed = JSON.parse(fromB64u(trimmed.slice(INVITE_CODE_PREFIX.length)).toString("utf8"));
  } catch {
    throw new GitHubRepoCryptoError("invalid_invite", "not a valid Clowder GitHub invite code");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new GitHubRepoCryptoError("invalid_invite", "not a valid Clowder GitHub invite code");
  }
  try {
    const owner = normalizeGitHubLogin(parsed.owner);
    const repo = checkRepoName(parsed.repo);
    const projectId = checkProjectId(parsed.projectId);
    const keyVersion = checkKeyVersion(parsed.keyVersion);
    if (typeof parsed.inviteSecret !== "string") throw new Error("secret");
    const inviteSecretBytes = fromB64u(parsed.inviteSecret);
    if (inviteSecretBytes.length < MIN_INVITE_SECRET_LEN || inviteSecretBytes.length > 64) {
      throw new Error("secret_len");
    }
    if (parsed.role !== "admin" && parsed.role !== "write" && parsed.role !== "read") {
      throw new Error("role");
    }
    const invitedLogin = parsed.invitedLogin !== undefined && parsed.invitedLogin !== null && parsed.invitedLogin !== ""
      ? normalizeGitHubLogin(parsed.invitedLogin)
      : undefined;
    return {
      owner,
      repo,
      projectId,
      keyVersion,
      inviteSecret: b64u(inviteSecretBytes),
      inviteSecretBytes,
      inviteId: deriveInviteId(inviteSecretBytes),
      ...(invitedLogin ? { invitedLogin } : {}),
      role: parsed.role,
    };
  } catch {
    // Never echo the invite string or secret in error messages.
    throw new GitHubRepoCryptoError("invalid_invite", "not a valid Clowder GitHub invite code");
  }
}

/**
 * Creates an out-of-band `clowder:gh:1:...` invite code and an encrypted `inviteBlob`
 * safe to commit to GitHub. GitHub never sees `inviteSecret` or `projectKey`.
 */
function createInvite({
  owner,
  repo,
  projectId,
  keyVersion,
  projectKey,
  role = "write",
  invitedLogin,
  owners,
  signer,
  endorsement,
  meta,
}) {
  const key = checkProjectKey(projectKey);
  const pid = checkProjectId(projectId);
  const kv = checkKeyVersion(keyVersion);
  const normOwner = normalizeGitHubLogin(owner);
  const normRepo = checkRepoName(repo);
  const normRole = normalizeGitHubRole(role);
  const normInvitedLogin = invitedLogin !== undefined && invitedLogin !== null && invitedLogin !== ""
    ? normalizeGitHubLogin(invitedLogin)
    : undefined;

  let finalEndorsement = endorsement || null;
  if (!finalEndorsement && signer && owners) {
    finalEndorsement = endorseProjectKey({
      projectId: pid,
      keyVersion: kv,
      projectKey: key,
      owners,
      signer,
    });
  } else if (finalEndorsement) {
    const check = verifyEndorsement({
      endorsement: finalEndorsement,
      projectId: pid,
      keyVersion: kv,
      projectKey: key,
    });
    if (!check.valid) {
      throw new GitHubRepoCryptoError("signature_invalid", `invalid invite endorsement: ${check.reason}`);
    }
  }

  const inviteSecretBytes = nodeCrypto.randomBytes(INVITE_SECRET_LEN);
  const inviteSecret = b64u(inviteSecretBytes);
  const inviteId = deriveInviteId(inviteSecretBytes);
  const wrapKey = deriveInviteWrapKey(inviteSecretBytes, pid, kv);

  const innerPayload = {
    v: CRYPTO_VERSION,
    projectKey: b64u(key),
    keyVersion: kv,
    ...(meta && typeof meta === "object" ? { meta } : {}),
    ...(owners ? { owners: ownersToJson(owners) } : {}),
  };

  const { iv, ciphertext } = sealDetached(
    wrapKey,
    Buffer.from(JSON.stringify(innerPayload), "utf8"),
    frame(INVITE_AAD_DOMAIN, pid, kv, normInvitedLogin || ""),
  );

  const payload = {
    owner: normOwner,
    repo: normRepo,
    projectId: pid,
    keyVersion: kv,
    inviteSecret,
    ...(normInvitedLogin ? { invitedLogin: normInvitedLogin } : {}),
    role: normRole,
  };
  const inviteCode = encodeInviteCode(payload);

  const inviteBlob = {
    v: CRYPTO_VERSION,
    alg: INVITE_ALG,
    inviteId,
    projectId: pid,
    keyVersion: kv,
    invitedLogin: normInvitedLogin || null,
    iv: b64u(iv),
    ciphertext: b64u(ciphertext),
    ...(finalEndorsement ? { endorsement: finalEndorsement } : {}),
  };

  const keyPin = projectKeyFingerprint({ projectKey: key, projectId: pid, keyVersion: kv });

  return {
    inviteCode,
    inviteId,
    invitePath: `.clowder/key_wraps/invite-${inviteId}.enc`,
    payload,
    invitePayload: payload,
    keyVersion: kv,
    inviteBlob,
    wrappedInviteKey: JSON.stringify(inviteBlob),
    keyPin,
    keyFingerprint: keyPin,
  };
}

/**
 * Accepts a `clowder:gh:1:...` invite code and unwraps `projectKey` from the repo's
 * encrypted `inviteBlob`, validating invitedLogin binding and owner endorsement.
 */
function acceptInvite({
  inviteCode,
  inviteBlob,
  wrappedInviteKey,
  accepterLogin,
  githubLogin,
  trustedOwners,
  expectedOwner,
  expectedRepo,
  requireEndorsement = false,
}) {
  const decoded = decodeInviteCode(inviteCode);
  const blob = parseEnvelopeInput(inviteBlob !== undefined ? inviteBlob : wrappedInviteKey);

  if (expectedOwner !== undefined && normalizeGitHubLogin(expectedOwner) !== decoded.owner) {
    throw new GitHubRepoCryptoError("invalid_invite", "invite repository owner mismatch");
  }
  if (expectedRepo !== undefined && checkRepoName(expectedRepo).toLowerCase() !== decoded.repo.toLowerCase()) {
    throw new GitHubRepoCryptoError("invalid_invite", "invite repository name mismatch");
  }

  const rawAccepter = accepterLogin ?? githubLogin;
  const normAccepter = rawAccepter !== undefined && rawAccepter !== null && rawAccepter !== ""
    ? normalizeGitHubLogin(rawAccepter)
    : undefined;
  if (decoded.invitedLogin && normAccepter && decoded.invitedLogin !== normAccepter) {
    throw new GitHubRepoCryptoError("invite_wrong_user", "invite was issued for a different GitHub user");
  }

  if (
    blob.v !== CRYPTO_VERSION ||
    blob.alg !== INVITE_ALG ||
    typeof blob.inviteId !== "string" ||
    !HEX32_RE.test(blob.inviteId) ||
    blob.inviteId !== decoded.inviteId ||
    blob.projectId !== decoded.projectId ||
    blob.keyVersion !== decoded.keyVersion
  ) {
    throw new GitHubRepoCryptoError("invalid_invite", "invite blob does not match invite code");
  }

  const blobInvited = typeof blob.invitedLogin === "string" && blob.invitedLogin.length > 0
    ? normalizeGitHubLogin(blob.invitedLogin)
    : undefined;
  if (blobInvited !== decoded.invitedLogin) {
    throw new GitHubRepoCryptoError("invalid_invite", "invite recipient mismatch");
  }

  const { iv: ivBuf, ct: ctBuf } = decodeIvAndCiphertext(blob.iv, blob.ciphertext);
  const wrapKey = deriveInviteWrapKey(decoded.inviteSecretBytes, decoded.projectId, decoded.keyVersion);
  const plainBytes = openDetached(
    wrapKey,
    ivBuf,
    ctBuf,
    frame(INVITE_AAD_DOMAIN, decoded.projectId, decoded.keyVersion, decoded.invitedLogin || ""),
  );

  let inner;
  try {
    inner = JSON.parse(plainBytes.toString("utf8"));
  } catch {
    throw new GitHubRepoCryptoError("decrypt_failed", "invalid decrypted invite payload");
  }
  if (!inner || inner.v !== CRYPTO_VERSION || inner.keyVersion !== decoded.keyVersion || typeof inner.projectKey !== "string") {
    throw new GitHubRepoCryptoError("decrypt_failed", "invalid decrypted invite payload");
  }

  const projectKey = checkProjectKey(inner.projectKey);
  const keyPin = projectKeyFingerprint({
    projectKey,
    projectId: decoded.projectId,
    keyVersion: decoded.keyVersion,
  });

  let verifiedOwners = null;
  let endorsement = null;
  if (blob.endorsement !== undefined && blob.endorsement !== null) {
    const check = verifyEndorsement({
      endorsement: blob.endorsement,
      projectId: decoded.projectId,
      keyVersion: decoded.keyVersion,
      projectKey,
      trustedOwners,
    });
    if (!check.valid) {
      throw new GitHubRepoCryptoError("signature_invalid", `invite endorsement rejected: ${check.reason}`, {
        reason: check.reason,
      });
    }
    verifiedOwners = check.owners;
    endorsement = blob.endorsement;
  } else if (requireEndorsement || (trustedOwners !== undefined && trustedOwners.length > 0)) {
    throw new GitHubRepoCryptoError("signature_invalid", "invite is missing required owner endorsement");
  } else if (Array.isArray(inner.owners)) {
    verifiedOwners = ownersFromJson(inner.owners);
  }

  return {
    owner: decoded.owner,
    repo: decoded.repo,
    projectId: decoded.projectId,
    keyVersion: decoded.keyVersion,
    role: decoded.role,
    invitedLogin: decoded.invitedLogin || null,
    inviteId: decoded.inviteId,
    projectKey,
    keyPin,
    keyFingerprint: keyPin,
    owners: verifiedOwners,
    endorsement,
    meta: inner.meta && typeof inner.meta === "object" ? inner.meta : null,
  };
}

// --- compromised secrets checklist & key rotation ------------------------------------

const filledStr = (v) => typeof v === "string" && v.length > 0;
const recordOf = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

function labelOf(data, fallback) {
  for (const field of ["label", "name", "hostname", "path", "title", "username"]) {
    if (filledStr(data[field])) return String(data[field]);
  }
  return fallback;
}

/**
 * Inspects active decrypted items and returns a safe checklist of secrets/hosts
 * that a removed member previously had access to (names & metadata ONLY, never secret values).
 */
function extractCompromisedSecrets(items, { removedMember = "", rotatedAt, keyVersion } = {}) {
  const out = [];
  const seen = new Set();

  for (const entry of Array.isArray(items) ? items : []) {
    if (!entry || typeof entry !== "object") continue;
    const rawPayload = entry.plaintext !== undefined
      ? entry.plaintext
      : typeof entry.plaintextJson === "string"
        ? (() => { try { return JSON.parse(entry.plaintextJson); } catch { return null; } })()
        : entry.plaintextJson !== undefined
          ? entry.plaintextJson
          : entry;

    if (!rawPayload || typeof rawPayload !== "object" || rawPayload.deleted === true) continue;

    const kind = typeof rawPayload.kind === "string"
      ? rawPayload.kind
      : typeof entry.kind === "string"
        ? entry.kind
        : "";
    const d = rawPayload.data && typeof rawPayload.data === "object" && !Array.isArray(rawPayload.data)
      ? rawPayload.data
      : rawPayload;

    const secretFields = [];
    let isHostAccess = false;

    if (kind === "hosts" || (!kind && (filledStr(d.hostname) || filledStr(d.host)))) {
      if (filledStr(d.password)) secretFields.push("password");
      if (filledStr(d.telnetPassword)) secretFields.push("telnetPassword");
      if (filledStr(recordOf(d.proxyConfig).password)) secretFields.push("proxyConfig.password");
      if (filledStr(d.privateKey)) secretFields.push("privateKey");
      if (filledStr(d.passphrase)) secretFields.push("passphrase");
      if (filledStr(d.hostname) || filledStr(d.host)) isHostAccess = true;
    } else if (kind === "keys") {
      if (filledStr(d.privateKey)) secretFields.push("privateKey");
      if (filledStr(d.passphrase)) secretFields.push("passphrase");
    } else if (kind === "identities") {
      if (filledStr(d.password)) secretFields.push("password");
      if (filledStr(d.privateKey)) secretFields.push("privateKey");
      if (filledStr(d.passphrase)) secretFields.push("passphrase");
    } else if (kind === "proxyProfiles") {
      if (filledStr(recordOf(d.config).password)) secretFields.push("config.password");
      if (filledStr(d.password)) secretFields.push("password");
    } else if (kind === "groupConfigs") {
      if (filledStr(d.password)) secretFields.push("password");
      if (filledStr(d.telnetPassword)) secretFields.push("telnetPassword");
      if (filledStr(recordOf(d.proxyConfig).password)) secretFields.push("proxyConfig.password");
    } else {
      for (const field of ["password", "privateKey", "passphrase", "telnetPassword", "token", "secret", "apiKey"]) {
        if (filledStr(d[field])) secretFields.push(field);
      }
    }

    if (secretFields.length === 0 && !isHostAccess) continue;

    const itemId = filledStr(entry.itemId)
      ? entry.itemId
      : filledStr(rawPayload.entityId)
        ? rawPayload.entityId
        : filledStr(d.id)
          ? d.id
          : filledStr(d.path)
            ? d.path
            : filledStr(rawPayload.key)
              ? rawPayload.key
              : "";
    const effectiveKind = kind || (isHostAccess ? "hosts" : "unknown");
    const dedupeKey = `${effectiveKind}:${itemId}`;
    if (itemId && seen.has(dedupeKey)) continue;
    if (itemId) seen.add(dedupeKey);

    const hostname = filledStr(d.hostname) ? d.hostname : filledStr(d.host) ? d.host : undefined;
    out.push({
      kind: effectiveKind,
      itemId,
      id: filledStr(d.id) ? d.id : itemId,
      label: labelOf(d, itemId || hostname || effectiveKind),
      ...(hostname ? { hostname } : {}),
      secretFields,
      ...(removedMember ? { removedMember } : {}),
      ...(Number.isFinite(rotatedAt) ? { rotatedAt } : {}),
      ...(Number.isSafeInteger(keyVersion) ? { keyVersion } : {}),
    });
  }

  return out;
}

/**
 * Rotates a GitHub project's key from version N to N+1:
 * 1. Generates fresh 256-bit `projectKey` for v(N+1).
 * 2. Excludes removed member(s) from owners and key_wraps.
 * 3. Signs an Ed25519 owner endorsement chained to `prevKeyPin`.
 * 4. Wraps v(N+1) key for remaining members only (`GitHubKeyWrapEnvelope`).
 * 5. Re-encrypts active items (and optional tombstones / meta) under v(N+1).
 * 6. Produces the "change these secrets" checklist (`secretsToChange` / `compromisedHints`).
 */
function rotateProjectKey({
  projectId,
  currentKeyVersion,
  currentProjectKey,
  signer,
  members,
  recipients,
  excludedLogins = [],
  removedLogin,
  nextOwners,
  items = [],
  tombstones = [],
  meta,
  metaEnvelope,
  rotatedAt = Date.now(),
  bumpRevision = false,
}) {
  const pid = checkProjectId(projectId);
  const prevVersion = checkKeyVersion(currentKeyVersion);
  const prevKey = checkProjectKey(currentProjectKey);
  const nextKeyVersion = prevVersion + 1;

  const memberList = Array.isArray(members) ? members : Array.isArray(recipients) ? recipients : null;
  if (!memberList || memberList.length === 0) {
    throw new GitHubRepoCryptoError("bad_input", "members list must be a non-empty array");
  }

  const excludedSet = new Set();
  for (const login of Array.isArray(excludedLogins) ? excludedLogins : []) {
    excludedSet.add(normalizeGitHubLogin(login));
  }
  if (removedLogin !== undefined && removedLogin !== null && removedLogin !== "") {
    excludedSet.add(normalizeGitHubLogin(removedLogin));
  }

  const signerLogin = normalizeGitHubLogin(signer?.githubLogin);
  if (excludedSet.has(signerLogin)) {
    throw new GitHubRepoCryptoError("owners", "the rotating owner cannot be in excludedLogins");
  }

  const normalizedMembers = [];
  const seenLogins = new Set();
  for (const m of memberList) {
    const githubLogin = normalizeGitHubLogin(m?.githubLogin);
    if (seenLogins.has(githubLogin)) {
      throw new GitHubRepoCryptoError("bad_input", `duplicate member login: ${githubLogin}`);
    }
    seenLogins.add(githubLogin);
    normalizedMembers.push({ ...m, githubLogin });
  }

  const remainingMembers = normalizedMembers.filter((m) => !excludedSet.has(m.githubLogin));
  if (remainingMembers.length === 0) {
    throw new GitHubRepoCryptoError("owners", "cannot rotate key with zero remaining members");
  }

  let resolvedOwners;
  if (nextOwners !== undefined) {
    resolvedOwners = normalizeOwners(nextOwners);
  } else {
    const ownerCandidates = remainingMembers
      .filter((m) => (m.role === "admin" || m.role === "owner" || m.githubLogin === signerLogin) && m.signPub)
      .map((m) => ({ githubLogin: m.githubLogin, signPub: m.signPub }));
    resolvedOwners = normalizeOwners(ownerCandidates);
  }

  for (const o of resolvedOwners) {
    if (excludedSet.has(o.githubLogin)) {
      throw new GitHubRepoCryptoError("owners", `excluded member cannot remain an owner: ${o.githubLogin}`);
    }
  }

  const nextProjectKey = generateProjectKey();
  const prevKeyPin = projectKeyFingerprint({
    projectKey: prevKey,
    projectId: pid,
    keyVersion: prevVersion,
  });
  const nextKeyPin = projectKeyFingerprint({
    projectKey: nextProjectKey,
    projectId: pid,
    keyVersion: nextKeyVersion,
  });

  const endorsement = endorseProjectKey({
    projectId: pid,
    keyVersion: nextKeyVersion,
    projectKey: nextProjectKey,
    owners: resolvedOwners,
    signer,
    prevKeyPin,
  });

  const keyWraps = [];
  const keyWrapsByLogin = {};
  const skippedMembers = [];
  for (const member of remainingMembers) {
    if (!member.boxPub) {
      skippedMembers.push({ githubLogin: member.githubLogin, reason: "missing_box_pub" });
      continue;
    }
    const envelope = wrapProjectKeyForMember({
      projectId: pid,
      keyVersion: nextKeyVersion,
      projectKey: nextProjectKey,
      recipientLogin: member.githubLogin,
      recipientBoxPub: member.boxPub,
      owners: resolvedOwners,
      signer,
      prevKeyPin,
      endorsement,
      createdAt: rotatedAt,
    });
    keyWraps.push({
      githubLogin: member.githubLogin,
      path: `.clowder/key_wraps/${member.githubLogin}.enc`,
      envelope,
    });
    keyWrapsByLogin[member.githubLogin] = envelope;
  }

  if (!keyWraps.some((w) => w.githubLogin === signerLogin)) {
    throw new GitHubRepoCryptoError("owners", "rotating owner must be included in members with a valid boxPub");
  }

  const decryptedForChecklist = [];
  const reencryptBatch = (batch, dirPrefix, isTombstone) => {
    const out = [];
    for (const item of Array.isArray(batch) ? batch : []) {
      let itemId;
      let revision;
      let plaintextJson;
      let plaintext;
      let kind = item.kind;
      let actor;
      let ts;

      if (item.plaintextJson !== undefined || item.plaintext !== undefined) {
        itemId = checkSafeItemId(item.itemId);
        revision = checkRevision(item.revision);
        plaintextJson = item.plaintextJson;
        plaintext = item.plaintext;
        actor = isTombstone ? (item.deletedBy ?? signerLogin) : (item.updatedBy ?? signerLogin);
        ts = isTombstone ? (item.deletedAt ?? rotatedAt) : (item.updatedAt ?? rotatedAt);
      } else if (item.envelope !== undefined || item.ciphertext !== undefined) {
        const opened = decryptItem({
          envelope: item.envelope,
          projectId: pid,
          itemId: item.itemId,
          revision: item.revision,
          keyVersion: item.keyVersion ?? prevVersion,
          projectKey: prevKey,
          iv: item.iv,
          ciphertext: item.ciphertext,
          isTombstone,
        });
        itemId = opened.itemId;
        revision = opened.revision;
        plaintextJson = opened.plaintextJson;
        plaintext = opened.plaintext;
        kind = kind ?? item.envelope?.kind ?? opened.plaintext?.kind;
        actor = isTombstone
          ? (item.envelope?.deletedBy ?? signerLogin)
          : (item.envelope?.updatedBy ?? signerLogin);
        ts = isTombstone
          ? (item.envelope?.deletedAt ?? rotatedAt)
          : (item.envelope?.updatedAt ?? rotatedAt);
      } else {
        throw new GitHubRepoCryptoError("bad_input", "each item must provide plaintextJson/plaintext or envelope/ciphertext");
      }

      if (!isTombstone) {
        decryptedForChecklist.push({
          itemId,
          kind,
          plaintext: plaintext !== undefined ? plaintext : undefined,
          plaintextJson,
        });
      }

      const nextRev = bumpRevision ? revision + 1 : revision;
      const envelope = encryptItem({
        projectId: pid,
        itemId,
        revision: nextRev,
        keyVersion: nextKeyVersion,
        projectKey: nextProjectKey,
        plaintextJson: plaintextJson !== undefined ? plaintextJson : plaintext,
        kind,
        isTombstone,
        ...(isTombstone ? { deletedBy: actor, deletedAt: ts } : { updatedBy: actor, updatedAt: ts }),
      });

      out.push({
        itemId,
        revision: nextRev,
        keyVersion: nextKeyVersion,
        path: `${dirPrefix}/${itemId}.enc`,
        envelope,
      });
    }
    return out;
  };

  const reencryptedItems = reencryptBatch(items, ".clowder/items", false);
  const reencryptedTombstones = reencryptBatch(tombstones, ".clowder/tombstones", true);
  const removedLogins = [...excludedSet].sort();
  const primaryRemoved = removedLogins.join(",");
  const secretsToChange = extractCompromisedSecrets(decryptedForChecklist, {
    removedMember: primaryRemoved,
    rotatedAt,
    keyVersion: nextKeyVersion,
  });

  let nextMetaEnvelope = null;
  let baseMeta = meta;
  if (!baseMeta && metaEnvelope !== undefined) {
    baseMeta = decryptMeta({
      envelope: metaEnvelope,
      projectId: pid,
      keyVersion: prevVersion,
      projectKey: prevKey,
    }).meta;
  }
  if (baseMeta && typeof baseMeta === "object") {
    const existingHints = Array.isArray(baseMeta.compromisedHints) ? baseMeta.compromisedHints : [];
    const newHints = secretsToChange.map((s) => ({
      kind: s.kind,
      id: s.id,
      label: s.label,
      removedMember: primaryRemoved,
      rotatedAt,
      keyVersion: nextKeyVersion,
    }));
    const updatedMeta = {
      ...baseMeta,
      keyVersion: nextKeyVersion,
      rotatedAt,
      owners: ownersToJson(resolvedOwners),
      compromisedHints: [...existingHints, ...newHints],
      updatedBy: signerLogin,
      updatedAt: rotatedAt,
    };
    nextMetaEnvelope = encryptMeta({
      projectId: pid,
      keyVersion: nextKeyVersion,
      projectKey: nextProjectKey,
      meta: updatedMeta,
      updatedBy: signerLogin,
      updatedAt: rotatedAt,
    });
  }

  return {
    projectId: pid,
    previousKeyVersion: prevVersion,
    keyVersion: nextKeyVersion,
    projectKey: nextProjectKey,
    prevKeyPin,
    prevKeyFingerprint: prevKeyPin,
    keyPin: nextKeyPin,
    keyFingerprint: nextKeyPin,
    owners: resolvedOwners,
    ownersJson: ownersToJson(resolvedOwners),
    endorsement,
    keyWraps,
    keyWrapsByLogin,
    removedLogins,
    skippedMembers,
    reencryptedItems,
    reencryptedTombstones,
    metaEnvelope: nextMetaEnvelope,
    secretsToChange,
    rotatedAt,
  };
}

module.exports = {
  GitHubRepoCryptoError,
  CRYPTO_VERSION,
  AEAD_ALG,
  KEY_WRAP_ALG,
  INVITE_ALG,
  INVITE_CODE_PREFIX,
  ITEM_AAD_DOMAIN,
  TOMBSTONE_AAD_DOMAIN,
  META_AAD_DOMAIN,
  WRAP_AAD_DOMAIN,
  KEY_PIN_DOMAIN,
  MAX_OWNERS,
  b64u,
  fromB64u,
  frame,
  hkdf,
  sha256,
  sealDetached,
  openDetached,
  generateProjectKey,
  newProjectKey: generateProjectKey,
  generateIdentityKeyPair,
  newKeyPairs: generateIdentityKeyPair,
  projectKeyFingerprint,
  projectKeyPin: projectKeyFingerprint,
  memberKeyFingerprint,
  publicIdentityOf,
  normalizeGitHubLogin,
  normalizeGitHubRole,
  checkSafeItemId,
  itemAad,
  tombstoneAad,
  metaAad,
  keyWrapAad,
  encryptItem,
  decryptItem,
  encryptTombstone,
  decryptTombstone,
  encryptMeta,
  decryptMeta,
  normalizeOwners,
  ownersToJson,
  ownersFromJson,
  sameOwners,
  endorseProjectKey,
  verifyEndorsement,
  wrapProjectKeyForMember,
  unwrapProjectKeyForMember,
  initProjectCrypto,
  deriveInviteId,
  encodeInviteCode,
  decodeInviteCode,
  createInvite,
  acceptInvite,
  extractCompromisedSecrets,
  rotateProjectKey,
};
