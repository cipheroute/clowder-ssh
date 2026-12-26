"use strict";

/**
 * Fork (clowder server, B4): one server project as the sync round sees it
 * (docs/clowder/server-design.md 5.2, 6.1, 6.5, 11). Main process only: the
 * project keys never leave it; the renderer gives and gets decrypted items.
 *
 * An item is { kind, key, data }: `kind` one of ITEM_KINDS, `key` the
 * entity id (hosts, keys, identities, proxy profiles, snippets), the path of
 * a group config, or "paths" for the one item with the group and package
 * paths. Its id on the server: the entity id when it is a plain id; else,
 * and always for a group config, "gc:"/"x:" + HMAC(pathKey, kind, key) — the
 * server never sees a path; "meta:paths". pathKey (32 bytes) is in the
 * project meta, so the ids outlive key changes.
 *
 * Plaintext: { v: 1, kind, key, data } or a tombstone
 * { v: 1, kind, key, deleted: true, hash } (the hash of the removed version:
 * a removal at everyone holds only for that version, projects-design 3.13).
 * The AAD binds project, item id, revision and key version (crypto.cjs).
 *
 * B4 review: a project opens only with this account's own wrap of its key
 * (crypto.cjs, CRY-1) — the server can wrap a key of its own to box_pub, it
 * cannot make an own wrap; what a device saw of the key and the meta is
 * pinned (`pins`). Every number the server sends is whole (CRY-3), the
 * changes of a pull only go forward and a pull takes at most `maxBytes` of
 * ciphertext (CRY-5), and an answer to a batch gives each operation exactly
 * its next revision (CRY-2); anything else is `bad_response`.
 */

const nodeCrypto = require("node:crypto");

const c = require("./crypto.cjs");
const { request } = require("./http.cjs");

class ClowderServerProjectError extends Error {
  constructor(code, message, extra) {
    super(message || code);
    this.name = "ClowderServerProjectError";
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

const ITEM_KINDS = Object.freeze(["hosts", "keys", "identities", "proxyProfiles", "snippets", "groupConfigs", "paths"]);
const KIND_SET = new Set(ITEM_KINDS);
const PROJECT_ID_RE = /^[0-9a-f]{32}$/;
// A plain entity id: no ':' (so never "gc:", "x:", "meta:"), not "." or "..".
const PLAIN_ID_RE = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,127}$/;
const PATHS_ITEM_ID = "meta:paths";
const MAX_PAGES = 200;
const MAX_ITEM_BYTES = 256 * 1024;
// A sealed item: version byte, nonce, the plaintext (at most MAX_ITEM_BYTES), tag.
const MAX_SEALED_ITEM_BYTES = 1 + 12 + MAX_ITEM_BYTES + 16;
/** The changes one pull takes at most, by size (CRY-5); the rest waits for the next pull. */
const PULL_BUDGET_BYTES = 32 * 1024 * 1024;
/** What a change costs besides its ciphertext (its numbers and names), counted in the budget. */
const CHANGE_OVERHEAD_BYTES = 256;
// An item id is a plain entity id (≤ 128), "gc:"/"x:" + 64 hex, or "meta:paths"; an author is an account id.
const MAX_ITEM_ID_LENGTH = 160;
const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/;

const isProjectId = (id) => typeof id === "string" && PROJECT_ID_RE.test(id);
/** A whole number ≥ 0 (a sequence). */
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
/** A whole number ≥ 1 (a key version, a revision). */
const isOrdinal = (n) => Number.isSafeInteger(n) && n >= 1;

const badResponse = (message) => new ClowderServerProjectError("bad_response", message);

function hmacId(pathKey, kind, key) {
  return nodeCrypto.createHmac("sha256", pathKey).update(c.frame("clowder/item-id/v1", kind, key)).digest("hex");
}

/** The server item id of (kind, key) in a project with this pathKey. */
function itemIdFor(kind, key, pathKey) {
  if (!KIND_SET.has(kind) || typeof key !== "string" || !key) throw new ClowderServerProjectError("bad_item", "not an item");
  if (kind === "paths") return PATHS_ITEM_ID;
  if (kind !== "groupConfigs" && PLAIN_ID_RE.test(key)) return key;
  if (!Buffer.isBuffer(pathKey) || pathKey.length !== 32) throw new ClowderServerProjectError("project_meta", "the project has no path key");
  return (kind === "groupConfigs" ? "gc:" : "x:") + hmacId(pathKey, kind, key);
}

const authed = (session, extra) => ({ url: session.url, token: session.token, ...extra });

/** The project meta as this client writes it: name, space id, path key and (B5) the owners. */
function openMeta(projectKey, projectId, keyVersion, metaEnc) {
  const meta = c.openProjectMeta({ projectKey, projectId, keyVersion, metaEnc: c.fromB64u(metaEnc) });
  const pathKey = typeof meta.pathKey === "string" ? c.fromB64u(meta.pathKey) : null;
  let owners = null;
  try {
    owners = c.ownersFromJson(meta.owners);
  } catch {
    throw new ClowderServerProjectError("project_key_changed", "the project meta names its owners wrongly");
  }
  return {
    name: typeof meta.name === "string" ? meta.name : "",
    spaceId: typeof meta.spaceId === "string" ? meta.spaceId : "",
    pathKey: pathKey && pathKey.length === 32 ? pathKey : null,
    owners,
  };
}

/** The meta as this client seals it (B5: with the owners of that key version). */
function metaBody(meta, owners) {
  return {
    name: meta.name,
    spaceId: meta.spaceId,
    ...(meta.pathKey ? { pathKey: c.b64u(meta.pathKey) } : {}),
    ...(owners ? { owners: c.ownersToJson(owners) } : {}),
  };
}

const keyError = (code, message) => new ClowderServerProjectError(code, message);

/** A wrap as the server sent it (base64url), or null when it is not one. */
function wrapBytes(text) {
  try {
    return typeof text === "string" && text ? c.fromB64u(text) : null;
  } catch {
    return null;
  }
}

/** The pin of key `version`. */
const pinOf = (projectId, version, key) => c.projectKeyPin({ projectKey: key, projectId, keyVersion: version });

/**
 * The key versions this account can trust, from its wraps (`wraps`: version
 * → bytes) — server-design 5.2, 5.4 п. 3 and the B5 review (T6):
 * - with no pin of the project on this device (first contact): this
 *   account's own wraps (format 2) are its own word;
 * - with a pin: own wraps up to the pinned version (`checkPins` compares
 *   each with its pin); above it, version by version from the last trusted
 *   one, only through an owner of that version — an own wrap whose owner's
 *   endorsement (`checkEndorsement`) follows that key (a key change) or
 *   needs none (a jump: an invite), or an owner's signed hand-over (format 3)
 *   of the very next version. An own wrap is the whole account's: another
 *   device of it may have been handed a member's key, and this one does not
 *   take it on that word alone.
 * Any other wrap (format 1: the server can make one for box_pub) is never
 * trusted. Returns version → { key, owners, endorsement, signed }.
 */
async function trustedKeys({ session, projectId, wraps, pinned, accountKeys, onSignedMismatch }) {
  const own = new Map();
  for (const [version, wrapped] of wraps) {
    if (!c.isSelfWrap(wrapped)) continue;
    try {
      own.set(version, c.selfUnwrapProject({ accountKey: session.accountKey, wrapped, projectId, keyVersion: version, accountId: session.accountId }));
    } catch {
      // An own wrap that does not open: that version stays untrusted.
    }
  }
  const entryOf = (e, signed = false) => ({ key: e.projectKey, owners: e.owners, endorsement: e.endorsement ?? null, signed });
  const trusted = new Map();
  let state = null; // the last version trusted: { version, pin, owners }
  let keys = null;
  const ensureKeys = async () => {
    if (!keys) {
      const k = await accountKeys();
      keys = {
        ...k,
        recipientFingerprint: k?.boxPub && k?.signPub ? c.memberFingerprint(k.boxPub, k.signPub) : "",
      };
    }
    return keys;
  };
  if (pinned && Number.isSafeInteger(pinned.keyVersion)) {
    for (const [version, e] of own) if (version <= pinned.keyVersion) trusted.set(version, entryOf(e));
    // B5 review (recheck 3, P4): a pinned version whose own wrap did not go (the PUT failed): the owner's
    // hand-over of it, checked as when it came and its key the pinned one (the own wrap goes again).
    for (const version of [...wraps.keys()].filter((v) => v <= pinned.keyVersion && !trusted.has(v)).sort((a, b) => a - b)) {
      const wrapped = wraps.get(version);
      const before = trusted.get(version - 1);
      const pin = pinned.keys?.[version];
      if (!c.isSignedWrap(wrapped) || !before?.owners || typeof pin !== "string" || typeof pinned.keys?.[version - 1] !== "string") continue;
      const k = await ensureKeys();
      try {
        const opened = c.openSignedWrap({
          wrapped, projectId, keyVersion: version, accountId: session.accountId,
          boxPriv: k.boxPriv, boxPub: k.boxPub, signPub: k.signPub,
          trustedOwners: before.owners, prevKeyPin: pinned.keys[version - 1],
        });
        if (pinOf(projectId, version, opened.projectKey) === pin) trusted.set(version, { key: opened.projectKey, owners: opened.owners, endorsement: opened.endorsement, signed: true });
      } catch (err) {
        if (err?.recipientMismatch) onSignedMismatch?.(version);
      }
    }
    const at = trusted.get(pinned.keyVersion);
    let pinnedOwners = null;
    try {
      pinnedOwners = pinned.owners ? c.ownersFromJson(pinned.owners) : null;
    } catch {
      pinnedOwners = null;
    }
    const pin = typeof pinned.keys?.[pinned.keyVersion] === "string" ? pinned.keys[pinned.keyVersion] : null;
    state = { version: pinned.keyVersion, pin, owners: pinnedOwners ?? at?.owners ?? null };
  } else {
    for (const [version, e] of own) trusted.set(version, entryOf(e));
    const top = [...own.keys()].filter((version) => own.get(version).owners).sort((a, b) => b - a)[0];
    if (top) state = { version: top, pin: pinOf(projectId, top, own.get(top).projectKey), owners: own.get(top).owners };
  }
  for (const version of [...wraps.keys()].filter((v) => v > (state?.version ?? Infinity)).sort((a, b) => a - b)) {
    if (!state?.owners || !state.pin) break;
    let entry = null;
    const e = own.get(version);
    if (e?.owners && e.endorsement) {
      const recipientFingerprint = e.endorsement.kind === "handover" ? (await ensureKeys()).recipientFingerprint : undefined;
      const word = c.checkEndorsement({
        endorsement: e.endorsement, projectId, keyVersion: version, projectKey: e.projectKey, owners: e.owners,
        recipient: session.accountId, recipientFingerprint, trustedOwners: state.owners,
      });
      const follows = !e.endorsement.prevPin || (version === state.version + 1 && e.endorsement.prevPin === state.pin);
      if (word && follows) entry = entryOf(e);
    }
    const wrapped = wraps.get(version);
    if (!entry && c.isSignedWrap(wrapped) && version === state.version + 1) {
      const k = await ensureKeys();
      try {
        const opened = c.openSignedWrap({
          wrapped, projectId, keyVersion: version, accountId: session.accountId,
          boxPriv: k.boxPriv, boxPub: k.boxPub, signPub: k.signPub,
          trustedOwners: state.owners, prevKeyPin: state.pin,
        });
        entry = { key: opened.projectKey, owners: opened.owners, endorsement: opened.endorsement, signed: true };
      } catch (err) {
        if (err?.recipientMismatch) onSignedMismatch?.(version);
      }
    }
    if (!entry) continue;
    trusted.set(version, entry);
    state = { version, pin: pinOf(projectId, version, entry.key), owners: entry.owners };
  }
  return trusted;
}

/**
 * B5 review (T6): what this account's own wraps say of a project (the highest
 * version with owners) — the trust root of an invite into it on a device that
 * pinned nothing of it (another device of the account may have). Null: no
 * own wrap with owners.
 */
async function ownTrustRoot({ session, projectId, fetchImpl }) {
  const mine = await request(authed(session, { method: "GET", path: `/v1/projects/${projectId}/keys`, fetchImpl }));
  let best = null;
  for (const k of Array.isArray(mine?.keys) ? mine.keys : []) {
    const wrapped = wrapBytes(k?.wrappedKey);
    if (!isOrdinal(k?.keyVersion) || !wrapped || !c.isSelfWrap(wrapped)) continue;
    try {
      const e = c.selfUnwrapProject({ accountKey: session.accountKey, wrapped, projectId, keyVersion: k.keyVersion, accountId: session.accountId });
      if (e.owners && (!best || k.keyVersion > best.keyVersion)) best = { keyVersion: k.keyVersion, key: e.projectKey, owners: e.owners };
    } catch {
      // Not this account's word.
    }
  }
  return best ? { keyVersion: best.keyVersion, keys: { [best.keyVersion]: pinOf(projectId, best.keyVersion, best.key) }, owners: c.ownersToJson(best.owners) } : null;
}

/**
 * What this device saw of a project (CRY-1, B5): the pin of every key
 * version it trusted, the current version and its owners, the space id and
 * the path key of the meta. Another key under a pinned version, a current
 * version below the pinned one (an old key handed out as current), other
 * owners of the pinned version, or another meta: `project_key_changed`,
 * nothing opens and the pin stays. A version above the pinned one is taken
 * only through owner-signed key changes from it (`trustedKeys`). The first
 * open pins.
 */
function checkPins({ pins, pinned, projectId, keyVersion, trusted, meta, owners }) {
  if (!pins) return;
  // B5 review (T4): another open wrote the pin meanwhile — this one is stale: open again.
  if (JSON.stringify(pins.read()) !== JSON.stringify(pinned)) throw keyError("key_rotated", "the pin changed while the project was opened");
  const seen = {};
  for (const [version, entry] of trusted) seen[version] = c.projectKeyPin({ projectKey: entry.key, projectId, keyVersion: version });
  const pathKey = meta.pathKey ? c.pathKeyPin({ pathKey: meta.pathKey, projectId }) : "";
  const ownersJson = owners ? c.ownersToJson(owners) : undefined;
  if (pinned) {
    const known = pinned.keys && typeof pinned.keys === "object" ? pinned.keys : {};
    const sameOwners = pinned.keyVersion !== keyVersion || !pinned.owners || !ownersJson
      || JSON.stringify(pinned.owners) === JSON.stringify(ownersJson);
    const same = Number.isSafeInteger(pinned.keyVersion) && pinned.keyVersion <= keyVersion && sameOwners
      && pinned.spaceId === meta.spaceId && pinned.pathKey === pathKey
      && Object.entries(seen).every(([version, pin]) => known[version] === undefined || known[version] === pin);
    if (!same) throw keyError("project_key_changed", "the project key, its owners or meta is not the one this device knows");
  }
  const next = {
    v: 1, keyVersion, keys: { ...(pinned?.keys ?? {}), ...seen }, spaceId: meta.spaceId, pathKey,
    ...(ownersJson ? { owners: ownersJson } : pinned?.owners && pinned.keyVersion === keyVersion ? { owners: pinned.owners } : {}),
  };
  if (!pinned || JSON.stringify(next) !== JSON.stringify(pinned)) pins.write(next);
}

/** A project of the list as the renderer may see it (no keys). */
function publicProject(view, meta, keyMissing) {
  return {
    projectId: view.id,
    role: view.role,
    keyVersion: view.keyVersion,
    seq: Number(view.seq) || 0,
    rotationPending: view.rotationPending === true,
    rotationSuggested: view.rotationSuggested === true,
    name: meta?.name ?? "",
    spaceId: meta?.spaceId ?? "",
    ...(keyMissing ? { keyMissing: true } : {}),
  };
}

/**
 * The projects of the account, names decrypted with this account's own wrap
 * of the current key (a project whose key does not open that way says so: no
 * name, no space). B5: a current key an owner handed over (format 3) is
 * checked through `open` (the whole chain, as a round opens it).
 */
async function listProjects({ session, fetchImpl, open }) {
  const res = await request(authed(session, { method: "GET", path: "/v1/projects", fetchImpl }));
  const out = [];
  for (const view of Array.isArray(res.projects) ? res.projects : []) {
    if (!isProjectId(view?.id) || !isOrdinal(view.keyVersion)) continue;
    let meta = null;
    try {
      const wrapped = wrapBytes(view.wrappedKey);
      if (wrapped && c.isSignedWrap(wrapped) && open) {
        meta = (await open(view.id)).meta;
      } else {
        const key = c.selfUnwrapProjectKey({ accountKey: session.accountKey, wrapped, projectId: view.id, keyVersion: view.keyVersion, accountId: session.accountId });
        meta = openMeta(key, view.id, view.keyVersion, view.metaEnc);
      }
    } catch {
      meta = null;
    }
    out.push(publicProject(view, meta, !meta));
  }
  return out;
}

/**
 * Create a project owned by this account: a new project id, key and path
 * key; the meta names the space (`spaceId`, the id of the space on every
 * device), the project and (B5) its owner — this account and its signing key.
 */
async function createProject({ session, keys, name, spaceId, fetchImpl }) {
  const projectId = nodeCrypto.randomBytes(16).toString("hex");
  const projectKey = c.newProjectKey();
  const pathKey = nodeCrypto.randomBytes(32);
  const owners = [{ accountId: session.accountId, signPub: keys.signPub }];
  const endorsement = c.endorseKey({ signer: { accountId: session.accountId, signPriv: keys.signPriv }, projectId, keyVersion: 1, projectKey, owners });
  await request(authed(session, {
    method: "POST", path: "/v1/projects", fetchImpl,
    body: {
      id: projectId,
      metaEnc: c.sealProjectMeta({ projectKey, projectId, keyVersion: 1, meta: metaBody({ name, spaceId, pathKey }, owners) }),
      wrappedKey: c.selfWrapProjectKey({ accountKey: session.accountKey, projectKey, projectId, keyVersion: 1, accountId: session.accountId, owners, endorsement }),
      keyBindingEnc: c.sealKeyBinding({ projectKey, projectId, keyVersion: 1, accountId: session.accountId, boxPub: keys.boxPub, signPub: keys.signPub }),
    },
  }));
  return { projectId, role: "owner", keyVersion: 1, seq: 0, name, spaceId, rotationPending: false, rotationSuggested: false };
}

/**
 * Open a project: its role, key version, meta, owners and every key version
 * this account can trust (history under an earlier key stays readable) —
 * own wraps, and owner-signed hand-overs of later keys (`trustedKeys`),
 * checked against what `pins` (this device) saw. The current key must be
 * trusted: no wrap — `project_key_missing`; an own wrap that does not open —
 * `project_key`; an own wrap no owner this device trusts confirmed —
 * `project_key_owner_unknown`; only a wrap anyone could make — `project_key_unverified`;
 * an owner's wrap that does not check — `project_key_changed`.
 * `ownWrapNeeded`: the current key came from an owner's hand-over: the
 * caller puts this account's own wrap of it (and keeps it until then).
 */
async function openProject({ session, projectId, pins, accountKeys, fetchImpl }) {
  if (!isProjectId(projectId)) throw new ClowderServerProjectError("bad_project", "not a project id");
  const view = await request(authed(session, { method: "GET", path: `/v1/projects/${projectId}`, fetchImpl }));
  if (view?.id !== projectId) throw badResponse("another project came back");
  if (!isOrdinal(view.keyVersion)) throw badResponse("the key version is not a whole number");
  if (!view.wrappedKey) throw keyError("project_key_missing", "this account has no key of the project yet");
  const mine = await request(authed(session, { method: "GET", path: `/v1/projects/${projectId}/keys`, fetchImpl }));
  // A key change between the two answers: the caller opens again.
  if (mine?.keyVersion !== view.keyVersion) throw keyError("key_rotated", "the project key changed while it was opened");
  const wraps = new Map();
  for (const k of Array.isArray(mine?.keys) ? mine.keys : []) {
    const bytes = wrapBytes(k?.wrappedKey);
    if (isOrdinal(k?.keyVersion) && k.keyVersion <= view.keyVersion && bytes && !wraps.has(k.keyVersion)) wraps.set(k.keyVersion, bytes);
  }
  const current = wrapBytes(view.wrappedKey);
  if (!current) throw keyError("project_key", "the project key does not open");
  wraps.set(view.keyVersion, current);
  const pinned = pins ? pins.read() : null;
  let signedMismatch = false;
  const trusted = await trustedKeys({
    session, projectId, wraps, pinned,
    accountKeys: accountKeys ?? (() => Promise.reject(keyError("project_key", "no account keys"))),
    onSignedMismatch: (version) => { if (version === view.keyVersion) signedMismatch = true; },
  });
  const top = trusted.get(view.keyVersion);
  if (!top) {
    if (c.isSelfWrap(current)) {
      // B5 review (recheck 3, P2): this account's own wrap, its key confirmed by no owner this device trusts
      // (another device of the account took an invite from an owner this one never knew): the person decides.
      let mine = false;
      try {
        c.selfUnwrapProject({ accountKey: session.accountKey, wrapped: current, projectId, keyVersion: view.keyVersion, accountId: session.accountId });
        mine = true;
      } catch {
        mine = false;
      }
      // CR-3 corrected fix: owner_unknown only when, above the last version this device trusts, an own wrap
      // carries an invite's endorsement (no previous key: a jump). Any other gap is a hidden step.
      if (mine) {
        const floor = Math.max(pinned?.keyVersion ?? 0, ...trusted.keys());
        let invite = false;
        for (const [version, wrapped] of wraps) {
          if (version <= floor || !c.isSelfWrap(wrapped)) continue;
          try {
            const e = c.selfUnwrapProject({ accountKey: session.accountKey, wrapped, projectId, keyVersion: version, accountId: session.accountId });
            if (e.endorsement?.kind === "endorse" && !e.endorsement.prevPin) invite = true;
          } catch {
            // Not this account's word.
          }
        }
        if (!invite) throw keyError("project_key_changed", "a key version between the pinned one and the current one is missing");
      }
      throw mine
        ? keyError("project_key_owner_unknown", "no owner this device trusts confirmed the project key")
        : keyError("project_key", "the project key does not open");
    }
    if (c.isSignedWrap(current)) {
      throw keyError("project_key_changed", signedMismatch
        ? "the project key was handed over to other keys under your name — tell the project owner"
        : "the new project key is not handed over by an owner this device trusts");
    }
    throw keyError("project_key_unverified", "the project key was not wrapped by this account");
  }
  const meta = openMeta(top.key, projectId, view.keyVersion, view.metaEnc);
  // The owners of the current key: as its own or an owner's wrap names them (never the meta
  // alone: any holder of the key can seal one — B5 review T3); the meta must agree.
  if (top.owners && meta.owners && !c.sameOwners(top.owners, meta.owners)) {
    throw keyError("project_key_changed", "the project meta names other owners than the key");
  }
  const owners = top.owners;
  checkPins({ pins, pinned, projectId, keyVersion: view.keyVersion, trusted, meta, owners });
  const keys = new Map([...trusted].map(([version, entry]) => [version, entry.key]));
  return {
    ...publicProject(view, meta, false),
    meta: { ...meta, owners },
    keys,
    owners,
    ownWrapNeeded: top.signed ? { keyVersion: view.keyVersion, projectKey: top.key, owners, endorsement: top.endorsement } : null,
  };
}

/** The renderer's view of an opened project (no keys, no path key). */
function projectSummary(project) {
  const { meta: _meta, keys: _keys, owners, ownWrapNeeded: _own, ...rest } = project;
  return { ...rest, owners: owners ? owners.map((o) => o.accountId) : [] };
}

function decodeItem(project, change) {
  const key = project.keys.get(change.keyVersion);
  if (!change.ciphertext) return { problem: "no_key" };
  if (!key) return { problem: "no_key" };
  let body;
  try {
    const plain = c.openItem({
      projectKey: key, projectId: project.projectId, itemId: change.itemId, revision: change.revision,
      keyVersion: change.keyVersion, ciphertext: c.fromB64u(change.ciphertext),
    });
    body = JSON.parse(plain.toString("utf8"));
  } catch {
    return { problem: "decrypt" };
  }
  if (!body || body.v !== 1 || !KIND_SET.has(body.kind) || typeof body.key !== "string") return { problem: "malformed" };
  // The id must be the id of what the item says it is (a member cannot put one item under another's id).
  let expected;
  try {
    expected = itemIdFor(body.kind, body.key, project.meta.pathKey);
  } catch {
    return { problem: "malformed" };
  }
  if (expected !== change.itemId) return { problem: "malformed" };
  if (change.deleted || body.deleted === true) {
    if (!(change.deleted && body.deleted === true)) return { problem: "malformed" };
    return { kind: body.kind, key: body.key, deleted: true, hash: typeof body.hash === "string" ? body.hash : "" };
  }
  if (!itemDataFits(body.kind, body.key, body.data)) return { problem: "malformed" };
  return { kind: body.kind, key: body.key, deleted: false, data: body.data };
}

/**
 * The content of a live item is what its key says (B4 review 8): an object;
 * an entity carries its own id, a group config a path, the paths item the
 * project's group. Anything else would drop out of the project file here —
 * a removal without a tombstone — so it does not open.
 */
function itemDataFits(kind, key, data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (kind === "groupConfigs") return typeof data.path === "string" && data.path.length > 0;
  if (kind === "paths") return typeof data.teamGroupPath === "string" && data.teamGroupPath.length > 0;
  return data.id === key;
}

/**
 * The changes after `since`, decrypted and checked (AAD, kind and key
 * against the id). The first change that does not open stops the pull
 * there: nothing after it is given, `next` stays before it (server-design
 * 6.1) and `problem` names it. Each change comes after the one before it,
 * and each revision of an item after the one before it — the seq is not in
 * the AAD, so one sealed change handed out again under another seq is a
 * replay (CRY-5); an author is an account id. A pull takes at most
 * `maxBytes` of changes: what is over it waits for the next pull
 * (`complete: false`, no problem).
 */
async function pullChanges({ session, project, since, fetchImpl, maxBytes = PULL_BUDGET_BYTES }) {
  let cursor = isCount(since) ? since : 0;
  const items = [];
  let projectSeq = cursor;
  let keyVersion = project.keyVersion;
  let taken = 0;
  const revisions = new Map();
  const stopped = (problem) => ({ items, next: cursor, projectSeq, keyVersion, complete: false, ...(problem ? { problem } : {}) });
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await request(authed(session, { method: "GET", path: `/v1/projects/${project.projectId}/changes?since=${cursor}&limit=500`, fetchImpl }));
    // CRY-3: whole numbers only (a key version of 1.5 would leave a mirror nothing can read).
    if (!isCount(res?.projectSeq) || !isOrdinal(res?.keyVersion) || !Array.isArray(res?.changes)) throw badResponse("a malformed page of changes");
    // B5 review (T7): the key version of every page is the opened one. Lower: the server went back (С2).
    // Higher: the key changed meanwhile — stop here, the caller opens the project again.
    if (res.keyVersion < project.keyVersion) throw badResponse("the changes are under an older key than the project's");
    if (res.keyVersion > project.keyVersion) return { ...stopped(null), keyVersion: res.keyVersion };
    const changes = res.changes;
    projectSeq = res.projectSeq;
    keyVersion = res.keyVersion;
    for (const change of changes) {
      if (typeof change?.itemId !== "string" || !change.itemId || change.itemId.length > MAX_ITEM_ID_LENGTH
        || !isOrdinal(change.revision) || !isCount(change.seq)) throw badResponse("a malformed change");
      const authorId = change.authorId ?? "";
      if (typeof authorId !== "string" || (authorId !== "" && !ACCOUNT_ID_RE.test(authorId))) throw badResponse("a malformed author");
      if (change.seq <= cursor) throw badResponse("the changes do not go forward");
      if (change.revision <= (revisions.get(change.itemId) ?? 0)) throw badResponse("a change came again");
      revisions.set(change.itemId, change.revision);
      const problemOf = (reason) => ({ itemId: change.itemId, revision: change.revision, seq: change.seq, reason });
      // B5 review (T7): a key change seals every current item again, and the server takes writes under the
      // current key only — a change under another key is someone who kept an old key (a removed member).
      if (change.keyVersion !== project.keyVersion && change.ciphertext) return stopped(problemOf("old_key"));
      const sealed = typeof change.ciphertext === "string" ? Math.floor((change.ciphertext.length * 3) / 4) : 0;
      if (sealed > MAX_SEALED_ITEM_BYTES) return stopped(problemOf("too_large"));
      const size = sealed + CHANGE_OVERHEAD_BYTES;
      if (items.length > 0 && taken + size > maxBytes) return stopped(null);
      taken += size;
      const decoded = decodeItem(project, change);
      if (decoded.problem) return stopped(problemOf(decoded.problem));
      items.push({
        ...decoded, itemId: change.itemId, revision: change.revision, seq: change.seq,
        authorId, updatedAt: Number(change.updatedAt) || 0,
      });
      cursor = change.seq;
    }
    if (res?.more !== true) return { items, next: cursor, projectSeq, keyVersion, complete: true };
    if (changes.length === 0) throw badResponse("the change pages do not advance");
  }
  return stopped(null);
}

function checkOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > 500) throw new ClowderServerProjectError("bad_input", "1–500 operations");
  const ids = new Set();
  for (const op of ops) {
    if (!op || (op.op !== "put" && op.op !== "delete") || !KIND_SET.has(op.kind) || typeof op.key !== "string"
      || !op.key || op.key.length > 1024 || !Number.isSafeInteger(op.baseRevision) || op.baseRevision < 0) {
      throw new ClowderServerProjectError("bad_input", "a malformed operation");
    }
    if (op.op === "delete" && typeof op.hash !== "string") throw new ClowderServerProjectError("bad_input", "a removal names the hash");
    const id = `${op.kind}\u0000${op.key}`;
    if (ids.has(id)) throw new ClowderServerProjectError("bad_input", "an item appears twice");
    ids.add(id);
  }
}

/**
 * Send put / delete operations in one batch (all or nothing), each sealed
 * under the current key with the revision the server will give it
 * (baseRevision + 1). A conflict throws `conflict` with the items and their
 * revisions on the server; a changed key `key_rotated`.
 */
async function pushOps({ session, project, ops, fetchImpl }) {
  checkOps(ops);
  const key = project.keys.get(project.keyVersion);
  if (!key) throw new ClowderServerProjectError("project_key", "no current project key");
  const byId = new Map();
  const wire = ops.map((op) => {
    const itemId = itemIdFor(op.kind, op.key, project.meta.pathKey);
    if (byId.has(itemId)) throw new ClowderServerProjectError("item_id_collision", "two items share an id");
    byId.set(itemId, op);
    const body = op.op === "delete"
      ? { v: 1, kind: op.kind, key: op.key, deleted: true, hash: op.hash }
      : { v: 1, kind: op.kind, key: op.key, data: op.data };
    const plaintext = Buffer.from(JSON.stringify(body), "utf8");
    if (plaintext.length > MAX_ITEM_BYTES) throw new ClowderServerProjectError("item_too_large", "an item is over 256 KiB");
    return {
      op: op.op, itemId, baseRevision: op.baseRevision,
      ciphertext: c.sealItem({ projectKey: key, projectId: project.projectId, itemId, revision: op.baseRevision + 1, keyVersion: project.keyVersion, plaintext }),
    };
  });
  let res;
  try {
    res = await request(authed(session, { method: "POST", path: `/v1/projects/${project.projectId}/batch`, body: { keyVersion: project.keyVersion, ops: wire }, fetchImpl }));
  } catch (err) {
    if (err?.status === 409 && err?.code === "conflict") {
      const conflicts = (Array.isArray(err.conflicts) ? err.conflicts : [])
        .map((x) => ({ op: byId.get(x?.itemId), revision: Number(x?.revision) || 0 }))
        .filter((x) => x.op)
        .map((x) => ({ kind: x.op.kind, key: x.op.key, revision: x.revision }));
      throw new ClowderServerProjectError("conflict", "items changed on the server", { status: 409, conflicts });
    }
    throw err;
  }
  // CRY-2: exactly one result per operation, at its base revision + 1, with a whole seq —
  // anything else would move the mirror where the server never was (rule С2 bypassed).
  const results = Array.isArray(res?.results) ? res.results : null;
  if (!results || results.length !== wire.length || !isCount(res?.seq)) throw badResponse("the batch answer does not match the batch");
  const answered = new Set();
  return {
    seq: res.seq,
    results: results.map((r) => {
      const op = byId.get(r?.itemId);
      if (!op || answered.has(r.itemId) || r.revision !== op.baseRevision + 1 || !isOrdinal(r.seq)) {
        throw badResponse("the batch answer does not match the batch");
      }
      answered.add(r.itemId);
      return { kind: op.kind, key: op.key, revision: r.revision, seq: r.seq };
    }),
  };
}

// --- B5: members, invites, the key change ------------------------------------------------

const ROLES = new Set(["owner", "editor", "viewer"]);
const isAccountId = (id) => typeof id === "string" && ACCOUNT_ID_RE.test(id);

/**
 * The members of a project with what the current key says of them: a
 * member's binding (`keyBindingEnc`, sealed by the member with the project
 * key) must name the same public keys the server lists (`bound`) — only such
 * a member gets the next key (server-design 5.2, 5.4).
 */
async function listMembers({ session, project, fetchImpl, memberPins }) {
  const res = await request(authed(session, { method: "GET", path: `/v1/projects/${project.projectId}/members`, fetchImpl }));
  if (!Array.isArray(res?.members) || !isOrdinal(res.keyVersion) || !isCount(res.membersEpoch)) throw badResponse("a malformed list of members");
  const key = project.keys.get(res.keyVersion);
  const pinned = memberPins ? memberPins.read() : null;
  const nextPins = pinned ? { ...pinned } : null;
  let pinsChanged = false;
  const members = res.members.flatMap((m) => {
    if (!isAccountId(m?.accountId) || !ROLES.has(m.role)) return [];
    let boxPub = null;
    let signPub = null;
    let bound = false;
    try {
      boxPub = c.fromB64u(m.boxPub);
      signPub = c.fromB64u(m.signPub);
      if (key && m.keyBindingEnc) {
        const binding = c.openKeyBinding({ projectKey: key, projectId: project.projectId, keyVersion: res.keyVersion, accountId: m.accountId, binding: c.fromB64u(m.keyBindingEnc) });
        bound = binding.boxPub.equals(boxPub) && binding.signPub.equals(signPub);
      }
    } catch {
      bound = false;
    }
    const fingerprint = boxPub?.length === 32 && signPub?.length === 32 ? c.memberFingerprint(boxPub, signPub) : "";
    let pinStatus = bound ? "pinned" : "unbound";
    let pinnedFingerprint;
    if (memberPins && m.accountId !== session.accountId) {
      const known = typeof pinned?.[m.accountId] === "string" ? pinned[m.accountId] : "";
      if (bound && fingerprint) {
        if (!known) {
          nextPins[m.accountId] = fingerprint;
          pinsChanged = true;
          pinStatus = "new";
        } else if (known === fingerprint) {
          pinStatus = "pinned";
        } else {
          pinStatus = "changed";
          pinnedFingerprint = known;
        }
      } else if (known && fingerprint && known !== fingerprint) {
        pinStatus = "changed";
        pinnedFingerprint = known;
      } else {
        pinStatus = known ? "pinned" : "unbound";
      }
    }
    return [{
      accountId: m.accountId,
      username: typeof m.username === "string" ? m.username : "",
      displayName: typeof m.displayName === "string" ? m.displayName : "",
      role: m.role,
      addedAt: Number(m.addedAt) || 0,
      hasCurrentKey: m.hasCurrentKey === true,
      bound,
      fingerprint,
      pinStatus,
      ...(pinnedFingerprint ? { pinnedFingerprint } : {}),
      boxPub,
      signPub,
    }];
  });
  if (pinsChanged && memberPins) memberPins.write(nextPins);
  return {
    members,
    keyVersion: res.keyVersion,
    membersEpoch: res.membersEpoch,
    rotationPending: res.rotationPending === true,
    rotationSuggested: res.rotationSuggested === true,
  };
}

/** The members as the renderer sees them (no public keys). */
function publicMembers(list, accountId) {
  return {
    ...list,
    members: list.members.map(({ boxPub: _box, signPub: _sign, ...m }) => ({ ...m, me: m.accountId === accountId })),
  };
}

async function setMemberRole({ session, projectId, accountId, role, fetchImpl }) {
  if (!isProjectId(projectId) || !isAccountId(accountId) || !ROLES.has(role)) throw new ClowderServerProjectError("bad_input", "a member and a role");
  await request(authed(session, { method: "PATCH", path: `/v1/projects/${projectId}/members/${accountId}`, body: { role }, fetchImpl }));
}

/** Remove a member (an owner), or leave (this account): access ends at once, the project waits for a key change. */
async function removeMember({ session, projectId, accountId, fetchImpl }) {
  if (!isProjectId(projectId) || !isAccountId(accountId)) throw new ClowderServerProjectError("bad_input", "a member");
  await request(authed(session, { method: "DELETE", path: `/v1/projects/${projectId}/members/${accountId}`, fetchImpl }));
}

/** A member as the person confirmed them: account id and the fingerprint of their keys. */
const confirmedAs = (confirmed) => new Map((Array.isArray(confirmed) ? confirmed : [])
  .filter((m) => isAccountId(m?.accountId) && typeof m.fingerprint === "string")
  .map((m) => [m.accountId, m.fingerprint]));

/**
 * Change the project key (server-design 5.4; an owner): key N+1, wrapped for
 * this account (its own wrap, with the owners) and for every other member
 * whose binding checks (an owner-signed wrap each, `signedWrapProjectKey`);
 * new bindings under N+1; the meta and every current item sealed again under
 * N+1 at the same revision — one transaction (`POST rotate`) with the
 * `membersEpoch` the wraps were made for. A change of the members or of an
 * item meanwhile (409): read again and redo, at most three times.
 *
 * B5 review: the server's list of members is not the person's decision.
 * - `confirmed`: the recipients the person saw (account id and fingerprint):
 *   anyone else the server lists now — `recipients_changed` (nothing sent;
 *   the caller shows the new list and asks again).
 * - `exclude`: members removed from this device: the key never reaches them
 *   while the server lists them — `removed_still_listed` with their ids. A
 *   time the server reports is no proof of a new invite: the person says so
 *   (the caller lets go of them first).
 * - The owners of N+1: this account, the owners of N this device trusts that
 *   are still owners and get the key, and the accounts the person made
 *   owners in this very action (`promote`). A role the server merely claims
 *   names no one.
 * Gives the new version, its key and owners, who got it and who did not (no
 * binding that checks).
 */
async function rotateProject({ session, accountKeys, project, fetchImpl, confirmed, exclude = [], promote = [], memberPins }) {
  if (project.role !== "owner") throw new ClowderServerProjectError("forbidden_role", "only an owner changes the key");
  const keys = await accountKeys();
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = project.keyVersion;
    const keyN = project.keys.get(version);
    if (!keyN) throw new ClowderServerProjectError("project_key", "no current project key");
    const list = await listMembers({ session, project, fetchImpl, memberPins });
    if (list.keyVersion !== version) throw new ClowderServerProjectError("key_rotated", "the project key changed meanwhile");
    const me = list.members.find((m) => m.accountId === session.accountId);
    if (me?.role !== "owner") throw new ClowderServerProjectError("forbidden_role", "only an owner changes the key");
    // Only an owner of the current key as this device trusts it: a change by
    // an owner the key does not name yet would be trusted by no one else.
    if (!project.owners?.some((o) => o.accountId === session.accountId && o.signPub.equals(keys.signPub))) {
      throw new ClowderServerProjectError("not_key_owner", "the current key does not name this account as an owner");
    }
    const others = list.members.filter((m) => m.accountId !== session.accountId);
    const stillListed = others.filter((m) => exclude.some((x) => (typeof x === "string" ? x : x?.accountId) === m.accountId));
    if (stillListed.length > 0) {
      throw new ClowderServerProjectError("removed_still_listed", "the server still lists a removed member", { accountIds: stillListed.map((m) => m.accountId) });
    }
    const recipients = others.filter((m) => m.bound);
    const skipped = others.filter((m) => !m.bound);
    // CR-1: check every recipient and promoted owner against the member fingerprints pinned on this device.
    const pinnedMembers = memberPins ? memberPins.read() : null;
    if (pinnedMembers) {
      const checked = [...recipients, ...others.filter((m) => promote.includes(m.accountId) && !recipients.includes(m))];
      for (const m of checked) {
        const expected = typeof pinnedMembers[m.accountId] === "string" ? pinnedMembers[m.accountId] : "";
        if (expected && expected !== m.fingerprint) {
          throw new ClowderServerProjectError("member_key_changed", "a member's keys changed", {
            accountId: m.accountId,
            member: m.displayName?.trim() || m.username || m.accountId,
            expectedFingerprint: expected,
            actualFingerprint: m.fingerprint,
          });
        }
      }
    }
    const seen = confirmedAs(confirmed);
    if (recipients.some((m) => seen.get(m.accountId) !== m.fingerprint)) {
      throw new ClowderServerProjectError("recipients_changed", "the members who would get the key are not the ones confirmed", {
        recipients: recipients.map((m) => ({ accountId: m.accountId, username: m.username, displayName: m.displayName, fingerprint: m.fingerprint })),
      });
    }
    const trustedOwner = (m) => project.owners.some((o) => o.accountId === m.accountId && o.signPub.equals(m.signPub));
    const owners = c.normalizeOwners([
      { accountId: session.accountId, signPub: keys.signPub },
      ...recipients.filter((m) => m.role === "owner" && (trustedOwner(m) || promote.includes(m.accountId)))
        .map((m) => ({ accountId: m.accountId, signPub: m.signPub })),
    ]);
    const next = version + 1;
    const keyNext = c.newProjectKey();
    const prevKeyPin = c.projectKeyPin({ projectKey: keyN, projectId: project.projectId, keyVersion: version });
    const signer = { accountId: session.accountId, signPriv: keys.signPriv };
    const endorsement = c.endorseKey({ signer, projectId: project.projectId, keyVersion: next, projectKey: keyNext, owners, prevPin: prevKeyPin });
    const wraps = [
      { accountId: session.accountId, wrappedKey: c.b64u(c.selfWrapProjectKey({ accountKey: session.accountKey, projectKey: keyNext, projectId: project.projectId, keyVersion: next, accountId: session.accountId, owners, endorsement })) },
      ...recipients.map((m) => ({
        accountId: m.accountId,
        wrappedKey: c.b64u(c.signedWrapProjectKey({ projectKey: keyNext, projectId: project.projectId, keyVersion: next, accountId: m.accountId, boxPub: m.boxPub, signPub: m.signPub, owners, signer, prevKeyPin })),
      })),
    ];
    const bindings = [{ accountId: session.accountId, boxPub: keys.boxPub, signPub: keys.signPub }, ...recipients].map((m) => ({
      accountId: m.accountId,
      keyBindingEnc: c.b64u(c.sealKeyBinding({ projectKey: keyNext, projectId: project.projectId, keyVersion: next, accountId: m.accountId, boxPub: m.boxPub, signPub: m.signPub })),
    }));
    // Every current item (tombstones too) as this device can read it, sealed again under N+1.
    const pulled = await pullChanges({ session, project, since: 0, fetchImpl, maxBytes: Number.MAX_SAFE_INTEGER });
    if (!pulled.complete || pulled.keyVersion !== version) {
      throw new ClowderServerProjectError("rotation_blocked", "an item of the project does not open here", pulled.problem ? { problem: pulled.problem } : undefined);
    }
    const items = pulled.items.map((item) => {
      const body = item.deleted
        ? { v: 1, kind: item.kind, key: item.key, deleted: true, hash: item.hash }
        : { v: 1, kind: item.kind, key: item.key, data: item.data };
      return {
        itemId: item.itemId,
        revision: item.revision,
        ciphertext: c.b64u(c.sealItem({
          projectKey: keyNext, projectId: project.projectId, itemId: item.itemId, revision: item.revision, keyVersion: next,
          plaintext: Buffer.from(JSON.stringify(body), "utf8"),
        })),
      };
    });
    const metaEnc = c.b64u(c.sealProjectMeta({ projectKey: keyNext, projectId: project.projectId, keyVersion: next, meta: metaBody(project.meta, owners) }));
    try {
      const res = await request(authed(session, {
        method: "POST", path: `/v1/projects/${project.projectId}/rotate`, fetchImpl,
        body: {
          fromKeyVersion: version,
          membersEpoch: list.membersEpoch,
          metaEnc,
          keyOwners: owners.map((o) => o.accountId),
          wraps,
          bindings,
          items,
        },
      }));
      if (res?.keyVersion !== next) throw badResponse("the key change answer names another version");
    } catch (err) {
      // The members or an item changed under the wraps: read them again.
      if (err?.status === 409 && (err.code === "members_changed" || err.code === "conflict")) continue;
      throw err;
    }
    return {
      keyVersion: next,
      projectKey: keyNext,
      owners,
      recipients: recipients.map((m) => ({ accountId: m.accountId, username: m.username, displayName: m.displayName })),
      skipped: skipped.map((m) => ({ accountId: m.accountId, username: m.username, displayName: m.displayName })),
    };
  }
  throw new ClowderServerProjectError("members_changed", "the members kept changing during the key change");
}

/**
 * An invite to the project (an owner, server-design 5.3): a token (the server
 * gets its hash) and a secret (never sent) — the project key, the meta and
 * the owners of the current key sealed under the secret. Gives the code to
 * pass on outside the server (shown once, kept nowhere).
 */
async function createInvite({ session, accountKeys, project, role, expiresInSeconds, fetchImpl, formatCode }) {
  if (project.role !== "owner") throw new ClowderServerProjectError("forbidden_role", "only an owner invites");
  // B5 review (U5): an owner comes only by «Сделать владельцем», which changes the key so it names them;
  // one who joined as owner would be named by no key, and no key could change after the others left.
  if (role === "owner") throw new ClowderServerProjectError("invite_owner", "invite as an editor, then make an owner");
  if (!ROLES.has(role)) throw new ClowderServerProjectError("bad_input", "a role");
  const key = project.keys.get(project.keyVersion);
  if (!key) throw new ClowderServerProjectError("project_key", "no current project key");
  if (!project.owners) throw new ClowderServerProjectError("not_key_owner", "the current key names no owners (an early build)");
  // B5 review (T6): signed by this owner of the key, so a device that knew the project before trusts it.
  const keys = await accountKeys();
  if (!project.owners.some((o) => o.accountId === session.accountId && o.signPub.equals(keys.signPub))) {
    throw new ClowderServerProjectError("not_key_owner", "the current key does not name this account as an owner");
  }
  const secrets = c.newInviteSecrets();
  const keyBlobEnc = c.sealInviteKey({
    secret: secrets.secret, projectId: project.projectId, keyVersion: project.keyVersion, projectKey: key,
    meta: metaBody(project.meta, project.owners),
    endorsement: c.endorseKey({
      signer: { accountId: session.accountId, signPriv: keys.signPriv }, projectId: project.projectId, keyVersion: project.keyVersion,
      projectKey: key, owners: project.owners,
    }),
  });
  const res = await request(authed(session, {
    method: "POST", path: `/v1/projects/${project.projectId}/invites`, fetchImpl,
    body: {
      role, tokenHash: c.b64u(secrets.tokenHash), keyVersion: project.keyVersion, keyBlobEnc: c.b64u(keyBlobEnc),
      ...(Number.isSafeInteger(expiresInSeconds) ? { expiresInSeconds } : {}),
    },
  }));
  if (typeof res?.id !== "string" || !/^[0-9a-f]{32}$/.test(res.id)) throw badResponse("a malformed invite");
  return {
    code: formatCode({ url: session.url, inviteId: res.id, token: secrets.token, secret: secrets.secret }),
    invite: { id: res.id, role: res.role, keyVersion: res.keyVersion, expiresAt: Number(res.expiresAt) || 0 },
  };
}

async function listInvites({ session, projectId, fetchImpl }) {
  const res = await request(authed(session, { method: "GET", path: `/v1/projects/${projectId}/invites`, fetchImpl }));
  return (Array.isArray(res?.invites) ? res.invites : []).flatMap((i) => (typeof i?.id === "string" && /^[0-9a-f]{32}$/.test(i.id) && ROLES.has(i.role)
    ? [{
      id: i.id, role: i.role, createdBy: typeof i.createdBy === "string" ? i.createdBy : "", keyVersion: Number(i.keyVersion) || 0,
      createdAt: Number(i.createdAt) || 0, expiresAt: Number(i.expiresAt) || 0, status: typeof i.status === "string" ? i.status : "pending",
      usedBy: typeof i.usedBy === "string" ? i.usedBy : "",
    }]
    : []));
}

async function revokeInvite({ session, projectId, inviteId, fetchImpl }) {
  if (!isProjectId(projectId) || typeof inviteId !== "string" || !/^[0-9a-f]{32}$/.test(inviteId)) throw new ClowderServerProjectError("bad_input", "an invite");
  await request(authed(session, { method: "DELETE", path: `/v1/projects/${projectId}/invites/${inviteId}`, fetchImpl }));
}

const filledStr = (v) => typeof v === "string" && v.length > 0;
const recordOf = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const secretLabelOf = (item, fallback) => {
  for (const field of ["label", "name", "hostname", "path", "username"]) {
    if (filledStr(item[field])) return String(item[field]);
  }
  return fallback;
};

/**
 * Live items from `pullChanges` that hold a secret a removed member could read
 * (same fields as `domain/clowderServer/members.ts:secretItemsOf`). Returns only
 * `{ kind, id, label }` so no secret crosses back to the renderer.
 */
function secretItemsFromPull(items) {
  const out = [];
  for (const entry of Array.isArray(items) ? items : []) {
    if (!entry || entry.deleted) continue;
    const d = recordOf(entry.data);
    let id = null;
    if (entry.kind === "hosts") {
      if (filledStr(d.password) || filledStr(d.telnetPassword) || filledStr(recordOf(d.proxyConfig).password)) id = d.id;
    } else if (entry.kind === "keys") {
      if (filledStr(d.privateKey) || filledStr(d.passphrase)) id = d.id;
    } else if (entry.kind === "identities") {
      if (filledStr(d.password)) id = d.id;
    } else if (entry.kind === "proxyProfiles") {
      if (filledStr(recordOf(d.config).password)) id = d.id;
    } else if (entry.kind === "groupConfigs") {
      if (filledStr(d.password) || filledStr(d.telnetPassword) || filledStr(recordOf(d.proxyConfig).password)) id = d.path;
    }
    if (typeof id === "string" && id) out.push({ kind: entry.kind, id, label: secretLabelOf(d, id) });
  }
  return out;
}

module.exports = {
  ClowderServerProjectError,
  ITEM_KINDS,
  PATHS_ITEM_ID,
  itemIdFor,
  secretItemsFromPull,
  listProjects,
  createProject,
  openProject,
  projectSummary,
  pullChanges,
  pushOps,
  metaBody,
  ownTrustRoot,
  listMembers,
  publicMembers,
  setMemberRole,
  removeMember,
  rotateProject,
  createInvite,
  listInvites,
  revokeInvite,
};
