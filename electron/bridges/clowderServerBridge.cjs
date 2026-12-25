"use strict";

/**
 * Fork (clowder server): IPC of server accounts, clowder:server:*
 * (server-design.md 5.1, 5.3, 5.5, 9). The renderer sends what the person
 * typed (passwords, codes) and gets public account data, device lists and
 * the recovery code to show once. Tokens, account keys, project keys and
 * invite secrets stay in the main process (safeStorage via accountStore).
 *
 * Every answer is { ok: true, ... } or { ok: false, error: { code, status?, retryAfter? } };
 * the renderer turns codes into words. While App Lock is on, nothing runs.
 */

const account = require("./clowderServer/account.cjs");
const codes = require("./clowderServer/codes.cjs");
const project = require("./clowderServer/project.cjs");
const { normalizeServerUrl, request, getServerInfo } = require("./clowderServer/http.cjs");
const { createAccountStore, SERVER_ID_RE } = require("./clowderServer/accountStore.cjs");
const c = require("./clowderServer/crypto.cjs");

const cryptoOwnersToJson = c.ownersToJson;

const CHANNEL = "clowder:server:";
const MIN_PASSWORD = 12;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const DEVICE_ID_RE = /^[0-9a-f]{32}$/;

class BridgeInputError extends Error {
  constructor(code = "bad_input", extra) {
    super(code);
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

/**
 * An error answer. After the server applied a registration or a recovery
 * (or may have), the recovery code comes along: the person must see it.
 */
function fail(err) {
  const code = typeof err?.code === "string" && CODE_RE.test(err.code) ? err.code : "internal";
  const error = { code };
  if (Number.isInteger(err?.status) && err.status > 0) error.status = err.status;
  if (Number.isFinite(err?.retryAfter)) error.retryAfter = err.retryAfter;
  if (typeof err?.refusedAs === "string" && CODE_RE.test(err.refusedAs)) error.refusedAs = err.refusedAs;
  // B5 review (T1): the members a key change refused to reach, named for the person.
  if (Array.isArray(err?.accountIds)) error.accountIds = err.accountIds.filter((a) => typeof a === "string" && /^[0-9a-f]{32}$/.test(a));
  // CR-1: a member's keys changed since this device pinned them.
  if (typeof err?.member === "string") error.member = err.member;
  if (typeof err?.expectedFingerprint === "string") error.expectedFingerprint = err.expectedFingerprint;
  if (typeof err?.actualFingerprint === "string") error.actualFingerprint = err.actualFingerprint;
  const out = { ok: false, error };
  // B5 review (T6, N1): the project an invite was refused for (the page offers to forget it here).
  if (typeof err?.projectId === "string" && /^[0-9a-f]{32}$/.test(err.projectId)) out.projectId = err.projectId;
  // A batch conflict names the items and their revisions on the server (B4).
  if (code === "conflict" && Array.isArray(err?.conflicts)) out.conflicts = err.conflicts;
  if (typeof err?.recoveryCode === "string") {
    out.recoveryCode = err.recoveryCode;
    out.applied = err.applied === "yes" ? "yes" : "maybe";
  }
  return out;
}

function text(input, key, { min = 1, max }) {
  const v = input?.[key];
  if (typeof v !== "string" || v.length < min || v.length > max) throw new BridgeInputError();
  return v;
}

function newPassword(input, key) {
  const pw = text(input, key, { max: 1024 });
  if ([...pw].length < MIN_PASSWORD) throw new BridgeInputError("weak_password");
  return pw;
}

const SPACE_ID_RE = /^p[a-z2-7]{15}$/;

function projectIdOf(input) {
  const id = input?.projectId;
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) throw new BridgeInputError("bad_project");
  return id;
}

function serverId(input) {
  const id = input?.serverId;
  if (typeof id !== "string" || !SERVER_ID_RE.test(id)) throw new BridgeInputError("bad_server_id");
  return id;
}

/** Owners as a waiting key keeps them (JSON), whatever form they came in. */
function codesSafeOwners(owners) {
  try {
    return cryptoOwnersToJson(owners);
  } catch {
    return undefined;
  }
}

function registerHandlers(ipcMain, { app, safeStorage, getAppLockController, fetchImpl } = {}) {
  const store = createAccountStore({ dir: app.getPath("userData"), safeStorage });
  const appVersion = () => app.getVersion();

  const locked = () => getAppLockController?.()?.getRuntimeState?.()?.locked === true;

  const handle = (name, fn) => {
    ipcMain.handle(CHANNEL + name, async (_event, input) => {
      try {
        if (locked()) return fail({ code: "app_locked" });
        return await fn(input ?? undefined);
      } catch (err) {
        return fail(err);
      }
    });
  };

  const publicAccount = (id) => store.list().find((a) => a.serverId === id);

  /**
   * One account per server on this device: refuse before the server creates
   * anything. An invite to such a server says so in its own words: taking it
   * into the existing account comes with B5 (B3 review 3.9).
   */
  const ensureFreeFor = (url, username, { invite = false } = {}) => {
    const existing = store.findByUrl(url);
    if (existing && invite) throw new BridgeInputError("invite_existing_account");
    if (existing && (username === undefined || existing.username !== String(username).trim().toLowerCase())) {
      throw new BridgeInputError("other_account");
    }
  };

  /**
   * Save a session the server just opened. A failure here ends that session
   * on the server (best effort) and carries the recovery code, if any. A
   * project key the server did not take would go with it: the account
   * leaves that project first (B3 review 3.2).
   */
  const saveSession = async (session, deviceName, recoveryCode, pendingKey, { kept = false } = {}) => {
    try {
      return store.save(session, { deviceName, recoveryCode }).serverId;
    } catch (err) {
      // Not saved, so not held by anyone: end it (and leave, if its project
      // key is nowhere). Kept earlier, the same session is stored already.
      if (!kept) {
        if (pendingKey) await account.leaveProject({ session, projectId: pendingKey.projectId, fetchImpl });
        await account.logout({ session, fetchImpl }).catch(() => {});
      }
      if (recoveryCode) Object.assign(err, { recoveryCode, applied: "yes" });
      throw err;
    }
  };

  /** The server ended this very session (not a proxy's 401, not an older session). */
  const sessionEnded = (err, id, session) =>
    err?.status === 401 && err?.code === "unauthorized" && store.markNeedsLogin(id, session.sessionId);

  /** Run fn with the stored session; a 401 ends it on this device. */
  const withSession = async (input, fn) => {
    const id = serverId(input);
    const session = store.loadSession(id);
    if (!session) throw new BridgeInputError("needs_login");
    try {
      return await fn(session, id);
    } catch (err) {
      if (sessionEnded(err, id, session)) throw new BridgeInputError("session_ended");
      throw err;
    }
  };

  /**
   * Put the project key wraps the server did not take yet (registration by
   * invite). Best effort: what stays is tried again at login, recovery and
   * logout, and in the background when the accounts are listed.
   */
  const putPendingKeys = async (id) => {
    const session = store.loadSession(id);
    if (!session?.pendingKeys.length) return;
    try {
      const res = await account.putPendingKeys({ session, pending: session.pendingKeys, fetchImpl });
      for (const p of [...res.put, ...res.dropped, ...res.left]) store.removePendingKey(id, p.projectId, p.keyVersion);
      if (res.left.length) store.noteRejoin(id, res.left.map((p) => p.projectId));
    } catch (err) {
      sessionEnded(err, id, session);
    }
  };

  // Background retries from `list` (every window asks at start, B3 review
  // 3.8): one at a time per account, not more often than once a minute.
  const retrying = new Map();
  const RETRY_EVERY_MS = 60_000;
  const retryPendingInBackground = (accounts) => {
    const now = Date.now();
    for (const a of accounts) {
      if (a.pendingKeys <= 0 || a.needsLogin) continue;
      const last = retrying.get(a.serverId);
      if (last && (last.running || now - last.at < RETRY_EVERY_MS)) continue;
      const entry = { running: true, at: now };
      retrying.set(a.serverId, entry);
      void putPendingKeys(a.serverId).catch(() => {}).finally(() => {
        entry.running = false;
      });
    }
  };

  // --- B4: the projects of an account -------------------------------------------------
  // Opened private keys and project keys live here, in memory, per session;
  // the renderer gets decrypted items only. A project opens with this
  // account's own wrap only, checked against what this device pinned of it
  // (B4 review, CRY-1).
  const accountKeys = new Map(); // serverId -> { sessionId, keys }
  const openedProjects = new Map(); // `${serverId}:${projectId}` -> { sessionId, project }

  const keysOf = async (id, session) => {
    const cached = accountKeys.get(id);
    if (cached?.sessionId === session.sessionId) return cached.keys;
    const view = await request({ url: session.url, method: "GET", path: "/v1/account", token: session.token, fetchImpl });
    const keys = account.openAccountView(view, session.accountKey);
    accountKeys.set(id, { sessionId: session.sessionId, keys });
    return keys;
  };

  /**
   * B5: a current key an owner handed over (checked by its signature) gets
   * this account's own wrap, with the owners — kept as a waiting key first,
   * so a failed PUT is tried again like the wrap of an invite.
   */
  const putOwnWrap = async (id, session, projectId, needed) => {
    const owners = needed.owners ? codesSafeOwners(needed.owners) : undefined;
    const pendingKey = {
      projectId, keyVersion: needed.keyVersion, projectKey: needed.projectKey,
      ...(owners ? { owners } : {}), ...(needed.endorsement ? { endorsement: needed.endorsement } : {}),
    };
    try {
      store.addPendingKey(id, pendingKey);
    } catch {
      // Not kept: the next open hands it over again.
    }
    try {
      const keys = await keysOf(id, session);
      await request({
        url: session.url, method: "PUT", path: `/v1/projects/${projectId}/members/me/key`, token: session.token, fetchImpl,
        body: account.ownKeyBody({ session, keys, projectId, keyVersion: needed.keyVersion, projectKey: needed.projectKey, owners: needed.owners, endorsement: needed.endorsement }),
      });
      store.removePendingKey(id, projectId, needed.keyVersion);
    } catch {
      // Waits with the other keys (login, logout, the background retry).
    }
  };

  // B5 review (T4): one open of a project at a time — a slower, stale open never writes over a newer pin.
  const opening = new Map(); // slot -> the open in flight
  const projectOf = (id, session, projectId, options = {}) => {
    const slot = `${id}:${projectId}`;
    const run = (opening.get(slot) ?? Promise.resolve()).catch(() => undefined).then(() => openNow(id, session, projectId, options));
    opening.set(slot, run);
    return run.finally(() => {
      if (opening.get(slot) === run) opening.delete(slot);
    });
  };

  const openNow = async (id, session, projectId, { fresh = false } = {}) => {
    const slot = `${id}:${projectId}`;
    const cached = openedProjects.get(slot);
    if (!fresh && cached?.sessionId === session.sessionId) return cached.project;
    const pins = { read: () => store.projectPin(id, projectId), write: (pin) => store.setProjectPin(id, projectId, pin) };
    let opened;
    try {
      opened = await project.openProject({ session, projectId, pins, accountKeys: () => keysOf(id, session), fetchImpl });
    } catch (err) {
      // A key change between the project and its key list: once more.
      if (err?.code !== "key_rotated") throw err;
      opened = await project.openProject({ session, projectId, pins, accountKeys: () => keysOf(id, session), fetchImpl });
    }
    if (opened.ownWrapNeeded) await putOwnWrap(id, session, projectId, opened.ownWrapNeeded);
    openedProjects.set(slot, { sessionId: session.sessionId, project: opened });
    return opened;
  };

  handle("projects", async (input) => withSession(input, async (session, id) => ({
    ok: true,
    projects: await project.listProjects({ session, fetchImpl, open: (projectId) => projectOf(id, session, projectId, { fresh: true }) }),
  })));

  handle("projectCreate", async (input) => {
    const name = text(input, "name", { max: 64 }).trim();
    if (!name) throw new BridgeInputError();
    const spaceId = input?.spaceId;
    if (typeof spaceId !== "string" || !SPACE_ID_RE.test(spaceId)) throw new BridgeInputError("bad_space");
    return withSession(input, async (session, id) => {
      const keys = await keysOf(id, session);
      return { ok: true, project: await project.createProject({ session, keys, name, spaceId, fetchImpl }) };
    });
  });

  handle("projectOpen", async (input) => {
    const projectId = projectIdOf(input);
    return withSession(input, async (session, id) => ({
      ok: true, project: project.projectSummary(await projectOf(id, session, projectId, { fresh: true })),
    }));
  });

  /**
   * The changes after `since`, decrypted, with the server's instance id (a
   * restored or replaced server says so, rule С1). A change under a key
   * version not known yet reopens the project once (a key change).
   */
  handle("projectPull", async (input) => {
    const projectId = projectIdOf(input);
    const since = input?.since ?? 0;
    if (!Number.isSafeInteger(since) || since < 0) throw new BridgeInputError();
    return withSession(input, async (session, id) => {
      const info = await getServerInfo({ url: session.url, appVersion: appVersion(), fetchImpl });
      let opened = await projectOf(id, session, projectId, { fresh: input?.fresh === true });
      // MB-2: a role change between editor and viewer keeps the key, so check the server's current role.
      if (input?.fresh !== true) {
        const now = await request({ url: session.url, method: "GET", path: `/v1/projects/${projectId}`, token: session.token, fetchImpl });
        if (now?.role !== opened.role) opened = await projectOf(id, session, projectId, { fresh: true });
      }
      let pulled = await project.pullChanges({ session, project: opened, since, fetchImpl });
      if (pulled.problem?.reason === "no_key" || pulled.keyVersion !== opened.keyVersion) {
        opened = await projectOf(id, session, projectId, { fresh: true });
        pulled = await project.pullChanges({ session, project: opened, since, fetchImpl });
        // The project and its changes name other key versions even now: the server contradicts itself.
        if (pulled.keyVersion !== opened.keyVersion) throw new BridgeInputError("bad_response");
      }
      return { ok: true, instanceId: info.instanceId, role: opened.role, keyVersion: opened.keyVersion, ...pulled };
    });
  });

  /** Put / delete operations in one batch; a changed key reopens the project and tries once more. */
  const rotationOwedFor = (id, projectId, keyVersion) => store.removedMembers(id, projectId)
    .some((m) => !(Number.isSafeInteger(m.keyVersion) && m.keyVersion < keyVersion));

  handle("projectPush", async (input) => {
    const projectId = projectIdOf(input);
    const ops = input?.ops;
    return withSession(input, async (session, id) => {
      // RD-1: a member removed from this device still holds the key this device would write under
      // (no key change above the version of the removal yet) — nothing goes until the key changes.
      const guarded = async (p) => {
        if (!rotationOwedFor(id, projectId, p.keyVersion)) return p;
        const again = await projectOf(id, session, projectId, { fresh: true });
        if (rotationOwedFor(id, projectId, again.keyVersion)) throw new BridgeInputError("rotation_needed");
        return again;
      };
      let opened = await guarded(await projectOf(id, session, projectId));
      try {
        return { ok: true, ...(await project.pushOps({ session, project: opened, ops, fetchImpl })) };
      } catch (err) {
        // MB-2: refused by role — drop the cached open so the next pull reopens with the server's role.
        if (err?.code === "forbidden_role") openedProjects.delete(`${id}:${projectId}`);
        if (err?.code !== "key_rotated") throw err;
        opened = await guarded(await projectOf(id, session, projectId, { fresh: true }));
        return { ok: true, ...(await project.pushOps({ session, project: opened, ops, fetchImpl })) };
      }
    });
  });

  // --- B5: members, roles, invites, the key change -------------------------------------

  const ROLE_RE = /^(owner|editor|viewer)$/;
  const ACCOUNT_RE = /^[0-9a-f]{32}$/;

  function accountIdOf(input) {
    const a = input?.accountId;
    if (typeof a !== "string" || !ACCOUNT_RE.test(a)) throw new BridgeInputError("bad_input");
    return a;
  }

  function roleOf(input) {
    const role = input?.role;
    if (typeof role !== "string" || !ROLE_RE.test(role)) throw new BridgeInputError("bad_input");
    return role;
  }

  /** The recipients of the next key the person saw (B5 review T1/W3): [{ accountId, fingerprint }]. */
  function confirmedOf(input) {
    const list = input?.confirmed;
    if (!Array.isArray(list) || list.length > 500) throw new BridgeInputError("bad_input");
    return list.map((m) => {
      if (typeof m?.accountId !== "string" || !ACCOUNT_RE.test(m.accountId) || typeof m.fingerprint !== "string" || m.fingerprint.length > 64) {
        throw new BridgeInputError("bad_input");
      }
      return { accountId: m.accountId, fingerprint: m.fingerprint };
    });
  }

  /**
   * The key change (an owner), to the recipients the person confirmed only;
   * never to a member this device removed (B5 review T1: kept until a key
   * change went without them); `promote`: made owners in this very action.
   * Then the project opens again with key N+1, pinned.
   */
  const memberPinsOf = (id, projectId) => ({
    read: () => store.memberPins(id, projectId),
    write: (next) => store.setMemberPins(id, projectId, next),
  });

  const rotate = async (id, session, projectId, { confirmed, promote = [] }) => {
    const opened = await projectOf(id, session, projectId, { fresh: true });
    const exclude = store.removedMembers(id, projectId);
    const out = await project.rotateProject({
      session, accountKeys: () => keysOf(id, session), project: opened, fetchImpl,
      confirmed, exclude, promote, memberPins: memberPinsOf(id, projectId),
    });
    if (exclude.length > 0) store.setRemovedMembers(id, projectId, []);
    await projectOf(id, session, projectId, { fresh: true });
    return { keyVersion: out.keyVersion, recipients: out.recipients, skipped: out.skipped };
  };

  /** True when the current key, as this device trusts it, names this account an owner (only such an owner changes it). */
  const namesMe = async (id, session, opened) => {
    const keys = await keysOf(id, session);
    return Boolean(opened.owners?.some((o) => o.accountId === session.accountId && o.signPub.equals(keys.signPub)));
  };

  /** A change of the members that the next key must follow; its failure is told, the change stays. */
  const rotateAfter = async (id, session, projectId, options) => {
    try {
      return { rotated: await rotate(id, session, projectId, options) };
    } catch (err) {
      return { rotated: null, rotateError: fail(err).error };
    }
  };

  handle("members", async (input) => {
    const projectId = projectIdOf(input);
    return withSession(input, async (session, id) => {
      let opened = await projectOf(id, session, projectId, { fresh: input?.fresh === true });
      const pins = opened.role === "owner" ? memberPinsOf(id, projectId) : undefined;
      let list = await project.listMembers({ session, project: opened, fetchImpl, memberPins: pins });
      if (list.keyVersion !== opened.keyVersion) {
        // The key changed since this device opened the project: the bindings check against the new key.
        opened = await projectOf(id, session, projectId, { fresh: true });
        list = await project.listMembers({ session, project: opened, fetchImpl, memberPins: opened.role === "owner" ? memberPinsOf(id, projectId) : undefined });
      }
      const role = list.members.find((m) => m.accountId === session.accountId)?.role ?? opened.role;
      const rotationOwed = rotationOwedFor(id, projectId, opened.keyVersion);
      return { ok: true, role, owners: opened.owners ? opened.owners.map((o) => o.accountId) : [], rotationOwed, ...project.publicMembers(list, session.accountId) };
    });
  });

  /**
   * A new role (an owner). A change of who is an owner changes the key too:
   * the owners of the next key are who may hand over keys after it
   * (server-design 5.4 п. 3).
   */
  handle("memberRole", async (input) => {
    const projectId = projectIdOf(input);
    const accountId = accountIdOf(input);
    const role = roleOf(input);
    const confirmed = confirmedOf(input);
    return withSession(input, async (session, id) => {
      const opened = await projectOf(id, session, projectId, { fresh: true });
      const before = (await project.listMembers({ session, project: opened, fetchImpl })).members.find((m) => m.accountId === accountId);
      // An owner by role the key does not name yet: «Назвать в ключе» (the same role again) changes the key to name them.
      const unnamed = role === "owner" && !opened.owners?.some((o) => o.accountId === accountId);
      const ownersChanged = Boolean(before) && ((before.role === "owner") !== (role === "owner") || unnamed);
      // B5 review (U5): only an owner the key names can change the key after it — checked before anything changes.
      if (ownersChanged && !(await namesMe(id, session, opened))) throw new BridgeInputError("not_key_owner");
      if (before?.role !== role) await project.setMemberRole({ session, projectId, accountId, role, fetchImpl });
      return {
        ok: true,
        ...(ownersChanged ? await rotateAfter(id, session, projectId, { confirmed, promote: role === "owner" ? [accountId] : [] }) : { rotated: null }),
      };
    });
  });

  /** Remove a member (an owner): access ends at once, then the key changes (5.4). */
  handle("memberRemove", async (input) => {
    const projectId = projectIdOf(input);
    const accountId = accountIdOf(input);
    const confirmed = confirmedOf(input);
    return withSession(input, async (session, id) => {
      if (accountId === session.accountId) throw new BridgeInputError("bad_input");
      const opened = await projectOf(id, session, projectId, { fresh: true });
      // B5 review (U5): the key must change after a removal — only an owner the key names can do it.
      if (!(await namesMe(id, session, opened))) throw new BridgeInputError("not_key_owner");
      await project.removeMember({ session, projectId, accountId, fetchImpl });
      // B5 review (T1, N2): remembered once the removal went through — no later key change from this device
      // reaches them while the server lists them, until the person says they were invited again.
      store.setRemovedMembers(id, projectId, [...store.removedMembers(id, projectId).filter((m) => m.accountId !== accountId), { accountId, keyVersion: opened.keyVersion }]);
      // MB-3: read every current secret item from the server right after the cut (key N still opens all).
      let secrets = null;
      try {
        const pulled = await project.pullChanges({ session, project: opened, since: 0, fetchImpl, maxBytes: Number.MAX_SAFE_INTEGER });
        secrets = { items: project.secretItemsFromPull(pulled.items), complete: pulled.complete === true };
      } catch {
        secrets = null;
      }
      return { ok: true, secrets, ...(await rotateAfter(id, session, projectId, { confirmed })) };
    });
  });

  /** Leave the project (this account); the renderer then lets it go here (everything stays personal). */
  handle("leave", async (input) => {
    const projectId = projectIdOf(input);
    return withSession(input, async (session, id) => {
      // B5 review (U5): the last owner the key names stays until the key names another owner —
      // or no one could ever change the key after this account left.
      let opened;
      try {
        opened = await projectOf(id, session, projectId, { fresh: true });
      } catch (err) {
        // IPC-2: a member without their own key wrap may still leave the project on the server.
        if (err?.code === "project_key_missing") {
          await project.removeMember({ session, projectId, accountId: session.accountId, fetchImpl });
          openedProjects.delete(`${id}:${projectId}`);
          return { ok: true };
        }
        throw err;
      }
      if (await namesMe(id, session, opened)) {
        const members = (await project.listMembers({ session, project: opened, fetchImpl })).members;
        const others = members.filter((m) => m.accountId !== session.accountId);
        const anotherKeyOwner = others.some((m) => m.role === "owner" && opened.owners.some((o) => o.accountId === m.accountId && o.signPub.equals(m.signPub)));
        if (others.length > 0 && !anotherKeyOwner) throw new BridgeInputError("last_key_owner");
      }
      await project.removeMember({ session, projectId, accountId: session.accountId, fetchImpl });
      openedProjects.delete(`${id}:${projectId}`);
      return { ok: true };
    });
  });

  /**
   * «Сменить ключ проекта». It names no new owner (B5 review T2: a role the
   * server reports is not the person's decision) — «Назвать в ключе» on a
   * member does that.
   */
  handle("rotate", async (input) => {
    const projectId = projectIdOf(input);
    const confirmed = confirmedOf(input);
    return withSession(input, async (session, id) => ({ ok: true, rotated: await rotate(id, session, projectId, { confirmed }) }));
  });

  /** B5 review (T1): «Приглашён снова» — a member removed from this device may get keys again. */
  handle("letRemovedBack", async (input) => {
    const projectId = projectIdOf(input);
    const accountId = accountIdOf(input);
    return withSession(input, async (_session, id) => {
      store.setRemovedMembers(id, projectId, store.removedMembers(id, projectId).filter((m) => m.accountId !== accountId));
      return { ok: true };
    });
  });

  /** CR-1: an owner explicitly accepts a member's changed key fingerprint after checking it out-of-band. */
  handle("trustMemberKey", async (input) => {
    const projectId = projectIdOf(input);
    const accountId = accountIdOf(input);
    const fingerprint = typeof input?.fingerprint === "string" && /^[0-9a-f]{4}(?: [0-9a-f]{4}){7}$/.test(input.fingerprint)
      ? input.fingerprint
      : null;
    if (!fingerprint) throw new BridgeInputError();
    return withSession(input, async (session, id) => {
      const opened = await projectOf(id, session, projectId, { fresh: true });
      if (opened.role !== "owner") throw new BridgeInputError("forbidden_role");
      store.setMemberPins(id, projectId, { ...store.memberPins(id, projectId), [accountId]: fingerprint });
      return { ok: true };
    });
  });

  /**
   * B5 review (T6, N1): what this device pinned of a project goes; the next invite is a first contact. The members
   * this device removed stay removed (recheck 3).
   */
  handle("forgetProject", async (input) => {
    const projectId = projectIdOf(input);
    return withSession(input, async (_session, id) => {
      store.forgetProject(id, projectId);
      openedProjects.delete(`${id}:${projectId}`);
      return { ok: true };
    });
  });

  handle("invites", async (input) => {
    const projectId = projectIdOf(input);
    return withSession(input, async (session) => ({ ok: true, invites: await project.listInvites({ session, projectId, fetchImpl }) }));
  });

  /** A new invite (an owner): its code goes to the renderer once, to be passed on; nothing keeps it. */
  handle("inviteCreate", async (input) => {
    const projectId = projectIdOf(input);
    const role = roleOf(input);
    return withSession(input, async (session, id) => {
      const opened = await projectOf(id, session, projectId, { fresh: true });
      const out = await project.createInvite({ session, accountKeys: () => keysOf(id, session), project: opened, role, fetchImpl, formatCode: codes.formatInviteCode });
      return { ok: true, code: out.code, invite: out.invite };
    });
  });

  handle("inviteRevoke", async (input) => {
    const projectId = projectIdOf(input);
    const inviteId = input?.inviteId;
    if (typeof inviteId !== "string" || !ACCOUNT_RE.test(inviteId)) throw new BridgeInputError("bad_input");
    return withSession(input, async (session) => {
      await project.revokeInvite({ session, projectId, inviteId, fetchImpl });
      return { ok: true };
    });
  });

  /**
   * An invite taken into the account this device has on its server (B5;
   * registration by invite is B3): the project key opens with the code's
   * secret and is kept here before this account's own wrap is put.
   */
  handle("inviteAccept", async (input) => {
    const parsed = codes.parseServerCode(text(input, "code", { max: 4096 }));
    if (parsed.kind !== "invite") throw new BridgeInputError("code_format");
    return withSession(input, async (session, id) => {
      if (normalizeServerUrl(parsed.url) !== session.url) throw new BridgeInputError("other_server");
      const keys = await keysOf(id, session);
      // B5 review (T6): the code names no project, the server's answer does. A project this account is in
      // already (or a key older than this device trusted) is no invite to take: nothing is kept or wrapped.
      const before = await request({ url: session.url, method: "GET", path: "/v1/projects", token: session.token, fetchImpl });
      const memberOf = new Set((Array.isArray(before?.projects) ? before.projects : []).map((p) => p?.id));
      const res = await request({
        url: session.url, method: "POST", path: "/v1/invites/accept", token: session.token, fetchImpl,
        body: { id: parsed.invite.id, token: parsed.invite.token },
      });
      if (memberOf.has(res?.projectId)) throw new BridgeInputError("invite_known_project");
      // B5 review (T6): the key of an invite is taken only on an owner's word. What this device pinned of the
      // project — or else what this account's own wraps say of it — is the root: the inviting owner must be one
      // of its owners, the key not older (the same version: the same key). With neither, a first contact: the
      // inviting owner is one of the owners the code names. Refused: the account leaves the project again.
      const refuse = async (code) => {
        // IPC-2: the account must not stay a member without a key; a leave that did not go through is said.
        const left = await account.leaveProject({ session, projectId: res.projectId, fetchImpl })
          || await account.leaveProject({ session, projectId: res.projectId, fetchImpl });
        if (!left) throw new BridgeInputError("invite_refused_member", { projectId: res.projectId, refusedAs: code });
        throw new BridgeInputError(code, { projectId: res.projectId });
      };
      const pinned = typeof res?.projectId === "string" ? store.projectPin(id, res.projectId) : null;
      const root = pinned ?? (typeof res?.projectId === "string" ? await project.ownTrustRoot({ session, projectId: res.projectId, fetchImpl }).catch(() => null) : null);
      let verdict = null;
      const check = ({ projectId, keyVersion, projectKey, meta, endorsement }) => {
        let owners = null;
        let trusted = null;
        try {
          owners = c.ownersFromJson(meta?.owners);
          trusted = root?.owners ? c.ownersFromJson(root.owners) : null;
        } catch {
          owners = null;
        }
        if (!owners) verdict = "invite_unsigned";
        // B5 review (recheck 3, P3): a root that names no owners (a project of the B4 build) trusts no signer.
        else if (root && !trusted) verdict = "invite_unknown_signer";
        else if (root && keyVersion < root.keyVersion) verdict = "invite_known_project";
        else if (root && keyVersion === root.keyVersion && root.keys?.[keyVersion] !== c.projectKeyPin({ projectKey, projectId, keyVersion })) verdict = "invite_known_project";
        else if (!c.checkEndorsement({
          endorsement, projectId, keyVersion, projectKey, owners,
          recipient: session.accountId, recipientFingerprint: c.memberFingerprint(keys.boxPub, keys.signPub),
          trustedOwners: trusted ?? owners,
        })) {
          verdict = trusted ? "invite_unknown_signer" : "invite_unsigned";
        }
        if (verdict) throw new BridgeInputError(verdict);
      };
      // B5 review (W4): as a registration by invite — a key this device cannot keep still gets its own wrap;
      // without either, the account leaves the project (a new invite then works).
      let kept = true;
      const keep = async (pendingKey) => {
        try {
          store.addPendingKey(id, pendingKey);
        } catch {
          kept = false;
        }
      };
      let joined;
      try {
        joined = await account.completeJoin({ session, keys, joined: res, secret: parsed.invite.secret, onKey: keep, check, fetchImpl });
      } catch (err) {
        if (verdict) await refuse(verdict);
        throw err;
      }
      if (joined.pendingKey && !kept) {
        const left = await account.leaveProject({ session, projectId: joined.projectId, fetchImpl })
          || await account.leaveProject({ session, projectId: joined.projectId, fetchImpl });
        if (!left) throw new BridgeInputError("invite_refused_member", { projectId: joined.projectId, refusedAs: "store_write" });
        throw new BridgeInputError("store_write");
      }
      if (!joined.keyError && kept) store.removePendingKey(id, joined.projectId, joined.keyVersion);
      const { pendingKey: _key, keyErrorCode: _detail, meta, ...rest } = joined;
      return {
        ok: true,
        joined: { ...rest, name: typeof meta?.name === "string" ? meta.name : "", spaceId: typeof meta?.spaceId === "string" ? meta.spaceId : "" },
      };
    });
  });

  handle("list", async () => {
    const accounts = store.list();
    retryPendingInBackground(accounts);
    return { ok: true, accounts };
  });

  handle("inspectCode", async (input) => {
    const parsed = codes.parseServerCode(text(input, "text", { max: 4096 }));
    // B5: an invite to a server this device has an account on goes into that account.
    const existing = parsed.kind === "invite" ? store.findByUrl(parsed.url) : null;
    return { ok: true, kind: parsed.kind, url: parsed.url, ...(existing ? { serverId: existing.serverId } : {}) };
  });

  handle("register", async (input) => {
    let url;
    let setupCode;
    let invite;
    if (input?.code !== undefined) {
      const parsed = codes.parseServerCode(text(input, "code", { max: 4096 }));
      url = parsed.url;
      if (parsed.kind === "setup") setupCode = parsed.setupCode;
      else invite = parsed.invite;
    } else {
      url = normalizeServerUrl(text(input, "url", { max: 2048 }));
      setupCode = text(input, "setupCode", { max: 256 });
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(setupCode)) throw new BridgeInputError("code_format");
    }
    const username = text(input, "username", { max: 64 });
    const displayName = text(input, "displayName", { max: 64 });
    const deviceName = text(input, "deviceName", { max: 64 });
    const password = newPassword(input, "password");
    store.ready();
    ensureFreeFor(url, undefined, { invite: Boolean(invite) });
    // The account and the project key of an invite are stored before the
    // key wrap is tried (independent review, C1).
    const keep = async ({ session, pendingKey, recoveryCode }) => {
      const id = store.save(session, { deviceName, recoveryCode }).serverId;
      store.addPendingKey(id, pendingKey);
    };
    const out = await account.register({ url, appVersion: appVersion(), deviceName, username, displayName, password, setupCode, invite, keep, fetchImpl });
    const id = await saveSession(out.session, deviceName, out.recoveryCode, out.joined?.pendingKey, { kept: out.kept });
    let joined = null;
    if (out.joined) {
      const { pendingKey, keyErrorCode: _detail, meta, ...rest } = out.joined;
      if (out.kept && !pendingKey) {
        // The wrap reached the server: the stored copy goes.
        store.removePendingKey(id, out.joined.projectId, out.joined.keyVersion);
      } else if (pendingKey && !out.kept) {
        try {
          store.addPendingKey(id, pendingKey);
        } catch (err) {
          // Not kept here, not on the server: leave rather than stay without a key.
          const left = await account.leaveProject({ session: out.session, projectId: pendingKey.projectId, fetchImpl })
            || await account.leaveProject({ session: out.session, projectId: pendingKey.projectId, fetchImpl });
          if (!left) {
            throw new BridgeInputError("invite_refused_member", {
              projectId: pendingKey.projectId,
              refusedAs: typeof err?.code === "string" ? err.code : "store_write",
              recoveryCode: out.recoveryCode,
              applied: "yes",
            });
          }
          throw Object.assign(err, { recoveryCode: out.recoveryCode, applied: "yes" });
        }
      }
      // IPC-1: only name and spaceId reach the renderer (never meta.pathKey or owners' signPub).
      joined = {
        ...rest,
        ...(meta && typeof meta === "object" ? {
          meta: {
            ...(typeof meta.name === "string" ? { name: meta.name } : {}),
            ...(typeof meta.spaceId === "string" ? { spaceId: meta.spaceId } : {}),
          },
        } : {}),
      };
    }
    return { ok: true, account: publicAccount(id), recoveryCode: out.recoveryCode, joined };
  });

  handle("login", async (input) => {
    const url = normalizeServerUrl(text(input, "url", { max: 2048 }));
    const username = text(input, "username", { max: 64 });
    const password = text(input, "password", { max: 1024 });
    const deviceName = text(input, "deviceName", { max: 64 });
    store.ready(url);
    ensureFreeFor(url, username);
    const { session } = await account.login({ url, appVersion: appVersion(), deviceName, username, password, fetchImpl });
    const id = await saveSession(session, deviceName);
    await putPendingKeys(id);
    return { ok: true, account: publicAccount(id), pinnedProjectIds: store.pinnedProjectIds(id) };
  });

  handle("recover", async (input) => {
    const url = normalizeServerUrl(text(input, "url", { max: 2048 }));
    const username = text(input, "username", { max: 64 });
    const recoveryCode = text(input, "recoveryCode", { max: 128 });
    const deviceName = text(input, "deviceName", { max: 64 });
    const password = newPassword(input, "newPassword");
    store.ready(url);
    ensureFreeFor(url, username);
    const out = await account.recover({ url, appVersion: appVersion(), deviceName, username, recoveryCode, newPassword: password, fetchImpl });
    const id = await saveSession(out.session, deviceName, out.recoveryCode);
    await putPendingKeys(id);
    return { ok: true, account: publicAccount(id), recoveryCode: out.recoveryCode, pinnedProjectIds: store.pinnedProjectIds(id) };
  });

  /**
   * The recovery code kept until the person confirms it is saved (3.3). A
   * code a recovery since made void is dropped, not shown (independent
   * review, C8); without an answer it is shown, `unchecked`.
   */
  handle("recoveryCode", async (input) => {
    const id = serverId(input);
    const code = store.recoveryCode(id);
    if (!code) throw new BridgeInputError("no_recovery_code");
    const entry = publicAccount(id);
    const state = await account.checkRecoveryCode({ url: entry.url, username: entry.username, recoveryCode: code, fetchImpl });
    if (state === "void") {
      store.confirmRecovery(id);
      throw new BridgeInputError("recovery_code_void");
    }
    return state === "valid" ? { ok: true, recoveryCode: code } : { ok: true, recoveryCode: code, unchecked: true };
  });

  handle("confirmRecovery", async (input) => {
    store.confirmRecovery(serverId(input));
    return { ok: true };
  });

  /** «Понятно» on the card: the note about projects left after a key change (3.4). */
  handle("dismissRejoin", async (input) => {
    store.dismissRejoin(serverId(input));
    return { ok: true };
  });

  handle("changePassword", async (input) => {
    const currentPassword = text(input, "currentPassword", { max: 1024 });
    const password = newPassword(input, "newPassword");
    await withSession(input, (session) =>
      account.changePassword({ session, currentPassword, newPassword: password, revokeOtherSessions: input?.revokeOtherSessions === true, fetchImpl }));
    return { ok: true };
  });

  handle("devices", async (input) => ({ ok: true, devices: await withSession(input, (session) => account.listDevices({ session, fetchImpl })) }));

  handle("revokeDevice", async (input) => {
    serverId(input);
    const deviceId = input?.deviceId;
    if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) throw new BridgeInputError();
    await withSession(input, (session) => account.revokeDevice({ session, deviceId, lost: input?.lost === true, fetchImpl }));
    return { ok: true };
  });

  /**
   * End the session on the server when it answers; forget the account here
   * either way. Project keys the server has not taken yet would be lost with
   * it: those are tried once more, and what stays needs `force`.
   */
  handle("logout", async (input) => {
    const id = serverId(input);
    const force = input?.force === true;
    // A recovery code never confirmed would go for good (the server has no
    // way to issue a new one): it is saved first (independent review, C4).
    if (!force && publicAccount(id)?.recoveryUnconfirmed) throw new BridgeInputError("recovery_unconfirmed");
    await putPendingKeys(id);
    const now = publicAccount(id);
    const secret = store.secretState(id);
    if ((now?.pendingKeys ?? 0) > 0 && !force) {
      // Why they wait: a keychain that does not open them (C9), a session
      // that ended (3.7), or the server.
      throw new BridgeInputError(secret === "unreadable" ? "secret_unreadable" : now.needsLogin ? "pending_keys_login" : "pending_keys");
    }
    const session = store.loadSession(id);
    // A session the server already ended counts as logged out there.
    let serverLoggedOut = now?.needsLogin === true;
    if (session) {
      try {
        await account.logout({ session, fetchImpl });
        serverLoggedOut = true;
      } catch (err) {
        // The server's own 401, not a proxy's (C5).
        serverLoggedOut = err?.status === 401 && err?.code === "unauthorized";
      }
    }
    store.forget(id);
    accountKeys.delete(id);
    for (const slot of [...openedProjects.keys()]) if (slot.startsWith(`${id}:`)) openedProjects.delete(slot);
    // No session on this device to end it with (an unreadable secret).
    return !session && !serverLoggedOut ? { ok: true, serverLoggedOut, noSession: true } : { ok: true, serverLoggedOut };
  });
}

module.exports = { registerHandlers };
