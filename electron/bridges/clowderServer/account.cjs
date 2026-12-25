"use strict";

/**
 * Fork (clowder server): account flows of the server mode
 * (server-design.md 5.1, 5.3, 5.5, 15). Main process only.
 *
 * A "session" here is what the device keeps for one server:
 *   { url, instanceId, serverVersion, accountId, username, displayName,
 *     serverRole, canCreateProjects, sessionId, token, accountKey, boxPub, signPub }
 * token and accountKey are secrets (safeStorage, never the renderer).
 *
 * The server is not trusted with key material: the KDF profile of prelogin
 * is checked before any authHash is sent, the account key must open with our
 * own wrap key, and the public keys the server returns must be the ones the
 * account's private keys give.
 */

const c = require("./crypto.cjs");
const { request, getServerInfo, normalizeServerUrl } = require("./http.cjs");

class ClowderServerAccountError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "ClowderServerAccountError";
    this.code = code;
  }
}

const ID_RE = /^[0-9a-f]{32}$/;

function deviceLabel(name) {
  const label = typeof name === "string" ? name.trim() : "";
  if (!label || [...label].length > 64 || /\p{Cc}/u.test(label)) {
    throw new ClowderServerAccountError("device_name", "device name: 1–64 characters");
  }
  return label;
}

/** The account key and key pairs from a server account view; checks they belong together. */
function openAccountView(view, accountKey) {
  let keys;
  try {
    keys = c.openPrivateKeys(accountKey, c.fromB64u(view.privateKeysEnc));
  } catch {
    throw new ClowderServerAccountError("account_key", "the account keys do not open");
  }
  if (!keys.boxPub.equals(c.fromB64u(view.boxPub)) || !keys.signPub.equals(c.fromB64u(view.signPub))) {
    throw new ClowderServerAccountError("account_keys", "the server returned other public keys for this account");
  }
  return keys;
}

function makeSession({ url, info, view, sessionId, token, accountKey, keys }) {
  return {
    url,
    instanceId: info.instanceId,
    serverVersion: info.version,
    accountId: view.accountId,
    username: view.username,
    displayName: view.displayName,
    serverRole: view.serverRole,
    canCreateProjects: view.canCreateProjects === true,
    sessionId,
    token,
    accountKey,
    boxPub: keys.boxPub,
    signPub: keys.signPub,
  };
}

/** Account key from a wrap: the server's copy must open with our own key. */
function openWrapped(key, wrapped, kind) {
  try {
    return c.openAccountKey(key, c.fromB64u(wrapped), kind);
  } catch {
    throw new ClowderServerAccountError("account_key", "the account key does not open");
  }
}

function authed(session, extra) {
  return { url: session.url, token: session.token, ...extra };
}

/**
 * After the server applied a registration or a recovery ("yes"), or may have
 * (a lost answer, a 5xx: "maybe"), the recovery code is the person's only way
 * back in: it rides on the error, the caller shows it.
 */
function withRecovery(err, recoveryCode, applied) {
  const out = err instanceof Error ? err : new ClowderServerAccountError("internal");
  out.recoveryCode = recoveryCode;
  out.applied = applied;
  return out;
}

/** A 4xx is a refusal (nothing applied); anything else may have been applied. */
const mayBeApplied = (err) => !(err?.status >= 400 && err.status < 500);

/** A session the server opened but this side does not keep: end it, best effort. */
async function endSession(url, token, fetchImpl) {
  try {
    await request({ url, method: "POST", path: "/v1/auth/logout", token, fetchImpl });
  } catch {
    // It expires on its own.
  }
}

/**
 * Leave a project (DELETE members/{me}), best effort: a member whose key
 * wrap never reached the server and is not kept here could not open the
 * project, and could not take a new invite either (already_member).
 */
async function leaveProject({ session, projectId, fetchImpl }) {
  try {
    await request(authed(session, { method: "DELETE", path: `/v1/projects/${projectId}/members/${session.accountId}`, fetchImpl }));
    return true;
  } catch (err) {
    // IPC-2: 404 / not_found means the account is already not a member.
    return err?.status === 404 || err?.code === "not_found";
  }
}

/**
 * Our own wrap of a project key (under the account key: the only wrap a
 * device opens a project with, B4 review CRY-1) and its binding, for PUT
 * members/me/key. B5: `owners` — the owners of that key version as this
 * account trusts them (an invite's sealed meta, or an owner's checked
 * hand-over) ride in the own wrap; JSON (`ownersToJson`) or null.
 */
function ownKeyBody({ session, keys, projectId, keyVersion, projectKey, owners, endorsement }) {
  let trustedOwners = null;
  try {
    const json = Array.isArray(owners) && !Buffer.isBuffer(owners[0]?.signPub);
    trustedOwners = !owners ? null : json ? c.ownersFromJson(owners) : c.normalizeOwners(owners);
  } catch {
    trustedOwners = null;
  }
  return {
    keyVersion,
    wrappedKey: c.selfWrapProjectKey({
      accountKey: session.accountKey, projectKey, projectId, keyVersion, accountId: session.accountId,
      ...(trustedOwners ? { owners: trustedOwners } : {}),
      ...(trustedOwners && endorsement && typeof endorsement === "object" ? { endorsement } : {}),
    }),
    keyBindingEnc: c.sealKeyBinding({ projectKey, projectId, keyVersion, accountId: session.accountId, boxPub: keys.boxPub, signPub: keys.signPub }),
  };
}

/**
 * After registration by invite: open the project key with the invite secret,
 * put our own wrap and binding. A key that does not open is reported, not
 * thrown: the account exists by then (one server transaction). The newcomer
 * then leaves the project, so the owner's next invite works (a member
 * without a key could not accept one: already_member); the server marks the
 * project for a key change as for any member who leaves.
 */
async function completeJoin({ session, keys, joined, secret, onKey, check, fetchImpl }) {
  const projectId = joined?.projectId;
  const keyVersion = joined?.keyVersion;
  if (typeof projectId !== "string" || !ID_RE.test(projectId) || !Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new ClowderServerAccountError("bad_response", "the server's join answer is malformed");
  }
  const summary = { projectId, role: joined.role, keyVersion, invitedBy: joined.invitedBy };
  let opened;
  try {
    opened = c.openInviteKey({ secret, projectId, keyVersion, keyBlobEnc: c.fromB64u(joined.keyBlobEnc) });
  } catch {
    try {
      await request(authed(session, { method: "DELETE", path: `/v1/projects/${projectId}/members/${session.accountId}`, fetchImpl }));
      return { ...summary, keyError: "invite_key" };
    } catch {
      return { ...summary, keyError: "invite_key_member" };
    }
  }
  // B5 review (T6): what this device knew of the project decides whether this key may be taken
  // (`check` throws: nothing is kept, no wrap is put).
  if (check) check({ projectId, keyVersion, ...opened });
  const { projectKey } = opened;
  // B5: the owners of this key version as the invite (sealed under its
  // secret, which the server never saw) names them — the root this account
  // checks every later key change of the project with.
  let owners = null;
  try {
    owners = c.ownersFromJson(opened.meta.owners);
  } catch {
    owners = null;
  }
  const ownersJson = owners ? c.ownersToJson(owners) : null;
  // B5 review (T6): the inviting owner's word over the key rides in the own wrap.
  const endorsement = opened.endorsement ?? null;
  // Kept on this device before the wrap is tried: a dropped connection or a
  // quit while it is on its way loses nothing (independent review, C1).
  if (onKey) await onKey({ projectId, keyVersion, projectKey, ...(ownersJson ? { owners: ownersJson } : {}), ...(endorsement ? { endorsement } : {}) });
  let meta = opened.meta;
  try {
    meta = c.openProjectMeta({ projectKey, projectId, keyVersion, metaEnc: c.fromB64u(joined.metaEnc) });
  } catch {
    // The invite's own copy of the meta stands in.
  }
  const body = ownKeyBody({ session, keys, projectId, keyVersion, projectKey, owners, endorsement });
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await request(authed(session, { method: "PUT", path: `/v1/projects/${projectId}/members/me/key`, body, fetchImpl }));
      return { ...summary, meta };
    } catch (err) {
      lastError = err;
      if (err.status && err.status < 500) break;
    }
  }
  // The project key is not lost: the caller keeps it under the account key
  // and puts the wrap later.
  return {
    ...summary, meta, keyError: "key_upload", keyErrorCode: lastError?.code,
    pendingKey: { projectId, keyVersion, projectKey, ...(ownersJson ? { owners: ownersJson } : {}), ...(endorsement ? { endorsement } : {}) },
  };
}

/**
 * Register with a setup code or an invite. `keep({ session, pendingKey,
 * recoveryCode })`, if given, gets the account and the project key of an
 * invite before the key wrap is tried (the bridge stores them); `kept` says
 * it took them. When the check of the new account (GET /v1/account) does
 * not answer, the account comes back as the device knows it (`unverified`):
 * the next login checks it.
 */
async function register({ url, appVersion, deviceName, username, displayName, password, setupCode, invite, keep, fetchImpl }) {
  url = normalizeServerUrl(url);
  const device = deviceLabel(deviceName);
  if (!setupCode === !invite) throw new ClowderServerAccountError("code_required", "a setup code or an invite is needed");
  const info = await getServerInfo({ url, appVersion, fetchImpl });
  const acc = await c.newAccount(password);
  let res;
  try {
    res = await request({
      url, method: "POST", path: "/v1/auth/register", fetchImpl,
      body: {
        username, displayName, deviceName: device,
        ...(setupCode ? { setupCode } : { invite: { id: invite.id, token: invite.token } }),
        ...acc.register,
      },
    });
  } catch (err) {
    throw mayBeApplied(err) ? withRecovery(err, acc.recoveryCode, "maybe") : err;
  }
  // The account exists from here on.
  const token = c.fromB64u(String(res.token ?? ""));
  let joined = null;
  let kept = false;
  try {
    if (typeof res.accountId !== "string" || !ID_RE.test(res.accountId)) {
      throw new ClowderServerAccountError("bad_response", "the server's registration answer is malformed");
    }
    // The account as this device knows it, until the server confirms it.
    const draft = makeSession({
      url, info, sessionId: res.sessionId, token, accountKey: acc.accountKey, keys: acc.keys,
      view: { accountId: res.accountId, username: String(username).trim().toLowerCase(), displayName, serverRole: res.serverRole, canCreateProjects: false },
    });
    // The project key first, with our own keys, before anything else can
    // fail (B3 review 3.2): kept here, then the wrap is tried.
    if (res.joined) {
      const onKey = keep ? async (pendingKey) => {
        try {
          await keep({ session: draft, pendingKey, recoveryCode: acc.recoveryCode });
          kept = true;
        } catch {
          // Not kept: the key stays in memory, and the newcomer leaves if the wrap fails.
        }
      } : undefined;
      joined = await completeJoin({ session: draft, keys: acc.keys, joined: res.joined, secret: invite.secret, onKey, fetchImpl });
    }
    let view;
    try {
      view = await request({ url, method: "GET", path: "/v1/account", token, fetchImpl });
    } catch (err) {
      if (!mayBeApplied(err)) throw err;
      return { session: draft, recoveryCode: acc.recoveryCode, joined, kept, unverified: true };
    }
    const keys = openAccountView(view, acc.accountKey);
    if (!keys.boxPub.equals(acc.register.boxPub) || view.accountId !== res.accountId) {
      throw new ClowderServerAccountError("account_keys", "the server stored other keys for this account");
    }
    const session = makeSession({ url, info, view, sessionId: res.sessionId, token, accountKey: acc.accountKey, keys });
    return { session, recoveryCode: acc.recoveryCode, joined, kept };
  } catch (err) {
    // A key that never reached the server and is not kept here goes with
    // this side's session: leave the project before ending it.
    if (joined?.pendingKey && !kept) await leaveProject({ session: { url, token, accountId: res.accountId }, projectId: joined.projectId, fetchImpl });
    await endSession(url, token, fetchImpl);
    throw Object.assign(withRecovery(err, acc.recoveryCode, "yes"), { kept });
  }
}

async function login({ url, appVersion, deviceName, username, password, fetchImpl }) {
  url = normalizeServerUrl(url);
  const device = deviceLabel(deviceName);
  const info = await getServerInfo({ url, appVersion, fetchImpl });
  const pre = await request({ url, method: "POST", path: "/v1/auth/prelogin", body: { username }, fetchImpl });
  let salt;
  try {
    salt = c.fromB64u(pre.salt);
  } catch {
    throw new c.ClowderServerCryptoError("kdf_profile", "unexpected key derivation parameters");
  }
  c.checkKdfProfile(pre.kdf, salt);
  const { authHash, wrapKey } = await c.derivePasswordSecrets(password, salt);
  const res = await request({ url, method: "POST", path: "/v1/auth/login", body: { username, authHash, deviceName: device }, fetchImpl });
  const token = c.fromB64u(String(res.token ?? ""));
  try {
    const accountKey = openWrapped(wrapKey, res.account?.wrappedAccountKey, "password");
    const keys = openAccountView(res.account, accountKey);
    return { session: makeSession({ url, info, view: res.account, sessionId: res.sessionId, token, accountKey, keys }) };
  } catch (err) {
    await endSession(url, token, fetchImpl);
    throw err;
  }
}

/** Forgotten password: the recovery code sets a new password and a new code; every other session ends. */
async function recover({ url, appVersion, deviceName, username, recoveryCode, newPassword, fetchImpl }) {
  url = normalizeServerUrl(url);
  const device = deviceLabel(deviceName);
  const { recoveryHash, recoveryKey } = c.deriveRecoverySecrets(c.parseRecoveryCode(recoveryCode));
  const info = await getServerInfo({ url, appVersion, fetchImpl });
  const start = await request({ url, method: "POST", path: "/v1/auth/recover/start", body: { username, recoveryHash }, fetchImpl });
  const accountKey = openWrapped(recoveryKey, start.wrappedAccountKeyRecovery, "recovery");
  const pw = await c.passwordWrap(newPassword, accountKey);
  const rec = c.recoveryWrap(accountKey);
  let res;
  try {
    res = await request({
      url, method: "POST", path: "/v1/auth/recover/finish", fetchImpl,
      body: {
        recoveryToken: c.fromB64u(start.recoveryToken),
        kdf: pw.kdf, salt: pw.salt, authHash: pw.authHash, wrappedAccountKey: pw.wrappedAccountKey,
        recoveryHash: rec.recoveryHash, wrappedAccountKeyRecovery: rec.wrappedAccountKeyRecovery,
        deviceName: device,
      },
    });
  } catch (err) {
    throw mayBeApplied(err) ? withRecovery(err, rec.recoveryCode, "maybe") : err;
  }
  // The new password and code hold from here on; the old code is void.
  const token = c.fromB64u(String(res.token ?? ""));
  try {
    const keys = openAccountView(res.account, accountKey);
    return {
      session: makeSession({ url, info, view: res.account, sessionId: res.sessionId, token, accountKey, keys }),
      recoveryCode: rec.recoveryCode,
    };
  } catch (err) {
    await endSession(url, token, fetchImpl);
    throw withRecovery(err, rec.recoveryCode, "yes");
  }
}

/**
 * Change the password. When the answer is lost the account view tells
 * whether the new salt is there (B3 review 3.10): then it changed;
 * otherwise nobody knows (password_maybe: try the new one, then the old).
 */
async function changePassword({ session, currentPassword, newPassword, revokeOtherSessions = true, fetchImpl }) {
  const view = await request(authed(session, { method: "GET", path: "/v1/account", fetchImpl }));
  let salt;
  try {
    salt = c.fromB64u(view.salt);
  } catch {
    throw new c.ClowderServerCryptoError("kdf_profile", "unexpected key derivation parameters");
  }
  c.checkKdfProfile(view.kdf, salt);
  // The account key here must still be the account's: another device may have made new keys.
  openAccountView(view, session.accountKey);
  const current = await c.derivePasswordSecrets(currentPassword, salt);
  const pw = await c.passwordWrap(newPassword, session.accountKey);
  try {
    await request(authed(session, {
      method: "POST", path: "/v1/account/password", fetchImpl,
      body: { authHash: current.authHash, kdf: pw.kdf, salt: pw.salt, newAuthHash: pw.authHash, wrappedAccountKey: pw.wrappedAccountKey, revokeOtherSessions: revokeOtherSessions === true },
    }));
  } catch (err) {
    if (!mayBeApplied(err)) throw err;
    let after;
    try {
      after = await request(authed(session, { method: "GET", path: "/v1/account", fetchImpl }));
    } catch {
      after = null;
    }
    if (after && after.salt === c.b64u(pw.salt)) return;
    throw new ClowderServerAccountError("password_maybe", "the server did not answer: it is unknown whether the password changed");
  }
}

async function getAccount({ session, fetchImpl }) {
  const view = await request(authed(session, { method: "GET", path: "/v1/account", fetchImpl }));
  openAccountView(view, session.accountKey);
  return { accountId: view.accountId, username: view.username, displayName: view.displayName, serverRole: view.serverRole, canCreateProjects: view.canCreateProjects === true };
}

async function listDevices({ session, fetchImpl }) {
  const res = await request(authed(session, { method: "GET", path: "/v1/devices", fetchImpl }));
  return (Array.isArray(res.devices) ? res.devices : []).map((d) => ({
    id: String(d.id), deviceName: String(d.deviceName), createdAt: Number(d.createdAt), lastSeenAt: Number(d.lastSeenAt),
    expiresAt: Number(d.expiresAt), current: d.current === true,
  }));
}

/** End a session; `lost` asks the owners of this account's projects to rotate keys (5.5, L25). */
async function revokeDevice({ session, deviceId, lost = false, fetchImpl }) {
  if (typeof deviceId !== "string" || !ID_RE.test(deviceId)) throw new ClowderServerAccountError("bad_device", "not a device id");
  await request(authed(session, { method: "DELETE", path: `/v1/devices/${deviceId}${lost ? "?lost=1" : ""}`, fetchImpl }));
}

// The server's own answers that make a waiting wrap final; a proxy's or a
// firewall's 4xx (no Clowder code: http_NNN) keeps it (B3 review 3.5).
const FINAL_PUT_CODES = new Set(["removed", "not_found", "key_rotated"]);

/**
 * Put the project key wraps the server did not take at registration. Only
 * the server's removed / not_found (left, removed, no such project) drop a
 * key; anything else keeps it for the next try. key_rotated: the key
 * changed while ours waited — with a wrap of the current key on the server
 * ours is dropped, without one the account leaves the project (`left`: a
 * new invite is needed; a member without a key could not take one,
 * B3 review 3.4). A 401 is thrown (the session ended); re-putting a wrap
 * later is harmless.
 */
async function putPendingKeys({ session, pending, fetchImpl }) {
  const out = { put: [], dropped: [], kept: [], left: [] };
  if (!pending.length) return out;
  let keys;
  try {
    keys = openAccountView(await request(authed(session, { method: "GET", path: "/v1/account", fetchImpl })), session.accountKey);
  } catch (err) {
    if (err?.status === 401) throw err;
    return { ...out, kept: [...pending] };
  }
  for (const p of pending) {
    try {
      await request(authed(session, { method: "PUT", path: `/v1/projects/${p.projectId}/members/me/key`, body: ownKeyBody({ session, keys, ...p }), fetchImpl }));
      out.put.push(p);
    } catch (err) {
      if (err?.status === 401) throw err;
      if (err?.code === "key_rotated") {
        (await keyChanged({ session, projectId: p.projectId, fetchImpl }))(out, p);
      } else {
        (FINAL_PUT_CODES.has(err?.code) && err.status >= 400 && err.status < 500 ? out.dropped : out.kept).push(p);
      }
    }
  }
  return out;
}

/** Where a waiting wrap goes after key_rotated (see putPendingKeys). */
async function keyChanged({ session, projectId, fetchImpl }) {
  let mine;
  try {
    mine = await request(authed(session, { method: "GET", path: `/v1/projects/${projectId}/keys`, fetchImpl }));
  } catch (err) {
    if (err?.status === 401) throw err;
    if (FINAL_PUT_CODES.has(err?.code)) return (out, p) => out.dropped.push(p);
    return (out, p) => out.kept.push(p);
  }
  const current = Number(mine?.keyVersion);
  if (Array.isArray(mine?.keys) && mine.keys.some((k) => Number(k.keyVersion) === current)) return (out, p) => out.dropped.push(p);
  const left = await leaveProject({ session, projectId, fetchImpl });
  return (out, p) => (left ? out.left : out.kept).push(p);
}

/**
 * Is a recovery code still the account's? recover/start answers without
 * changing anything (a ticket that expires): "valid", "void" (refused: a
 * recovery since made it void) or "unknown" (no answer).
 */
async function checkRecoveryCode({ url, username, recoveryCode, fetchImpl }) {
  let recoveryHash;
  try {
    ({ recoveryHash } = c.deriveRecoverySecrets(c.parseRecoveryCode(recoveryCode)));
  } catch {
    return "void";
  }
  try {
    await request({ url, method: "POST", path: "/v1/auth/recover/start", body: { username, recoveryHash }, fetchImpl });
    return "valid";
  } catch (err) {
    return err?.status === 401 && err?.code === "invalid_credentials" ? "void" : "unknown";
  }
}

async function logout({ session, fetchImpl }) {
  await request(authed(session, { method: "POST", path: "/v1/auth/logout", fetchImpl }));
}

module.exports = {
  ClowderServerAccountError,
  ownKeyBody,
  register,
  login,
  recover,
  changePassword,
  getAccount,
  listDevices,
  revokeDevice,
  logout,
  completeJoin,
  leaveProject,
  checkRecoveryCode,
  openAccountView,
  putPendingKeys,
};
