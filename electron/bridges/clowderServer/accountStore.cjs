"use strict";

/**
 * Fork (clowder server): the server accounts of this device
 * (server-design.md 5.1, 9). One account per server.
 *
 * - clowder_servers_v1.json (userData): the public list — server, account,
 *   role, device name. No secrets.
 * - clowder_server_pins_v1.json (userData): per server address and account,
 *   per project, what this device pinned of its key, owners and meta (key
 *   fingerprints, signing keys, space id — B4 review CRY-1, B5). It outlives
 *   «Выйти»: logged in again, the device still knows the last key it trusted
 *   and takes no older one (server-design 5.4 п. 3). No secrets. (B4 kept
 *   the pins in the list as `projectPins`; they are still read.)
 * - clowder_server_<serverId>_v1 (userData): safeStorage-encrypted
 *   { sessionId, token, accountKey, pendingKeys, unconfirmedRecoveryCode? }.
 *   Without safeStorage nothing is written: no secret ever lands on disk in
 *   plain text. A new recovery code stays here until the person confirms it
 *   is saved (the list says recoveryUnconfirmed), so a crash or a closed
 *   window on that step loses nothing (B3 review 3.3).
 *
 * Files are written to a temporary name and renamed (0600). An unreadable
 * list is an error, never silently replaced with an empty one.
 */

const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const INDEX_FILE = "clowder_servers_v1.json";
const PINS_FILE = "clowder_server_pins_v1.json";
const SERVER_ID_RE = /^s[a-z2-7]{15}$/;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

class ClowderServerStoreError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "ClowderServerStoreError";
    this.code = code;
  }
}

function newServerId() {
  const bytes = nodeCrypto.randomBytes(15);
  return "s" + [...bytes].map((b) => BASE32[b & 31]).join("");
}

function checkServerId(serverId) {
  if (typeof serverId !== "string" || !SERVER_ID_RE.test(serverId)) throw new ClowderServerStoreError("bad_server_id", "not a server id");
  return serverId;
}

const b64u = (b) => Buffer.from(b).toString("base64url");
const fromB64u = (s) => Buffer.from(String(s), "base64url");

function createAccountStore({ dir, safeStorage }) {
  const indexPath = path.join(dir, INDEX_FILE);
  const secretPath = (serverId) => path.join(dir, `clowder_server_${checkServerId(serverId)}_v1`);

  const writeFailed = () => new ClowderServerStoreError("store_write", "the account cannot be saved on this device");

  function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.${nodeCrypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw writeFailed();
    }
  }

  function readIndex() {
    let raw;
    try {
      raw = fs.readFileSync(indexPath, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return { v: 1, servers: [] };
      throw new ClowderServerStoreError("store_unreadable", "the server list cannot be read");
    }
    try {
      const v = JSON.parse(raw);
      if (v && v.v === 1 && Array.isArray(v.servers)) return v;
    } catch {}
    throw new ClowderServerStoreError("store_unreadable", "the server list cannot be read");
  }

  function writeIndex(index) {
    writeAtomic(indexPath, JSON.stringify(index, null, 2));
  }

  const pinsPath = path.join(dir, PINS_FILE);

  /** The pins of every account this device knew (an unreadable file is an error: nothing opens unchecked). */
  function readPins() {
    let raw;
    try {
      raw = fs.readFileSync(pinsPath, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return { v: 1, accounts: {} };
      throw new ClowderServerStoreError("store_unreadable", "the project pins cannot be read");
    }
    try {
      const v = JSON.parse(raw);
      if (v && v.v === 1 && v.accounts && typeof v.accounts === "object" && !Array.isArray(v.accounts)) return v;
    } catch {}
    throw new ClowderServerStoreError("store_unreadable", "the project pins cannot be read");
  }

  const pinsSlot = (entry) => `${entry.url}|${entry.accountId}`;

  function requireSafeStorage() {
    if (!safeStorage?.isEncryptionAvailable?.()) {
      throw new ClowderServerStoreError("secure_storage_unavailable", "secure storage is not available on this system");
    }
  }

  function readSecret(serverId) {
    return openSecret(serverId).secret;
  }

  /** { secret } or { secret: null, unreadable: true } for a file this keychain cannot open. */
  function openSecret(serverId) {
    let text;
    try {
      text = fs.readFileSync(secretPath(serverId), "utf8");
    } catch (err) {
      if (err instanceof ClowderServerStoreError) throw err;
      return { secret: null };
    }
    try {
      requireSafeStorage();
      const v = JSON.parse(safeStorage.decryptString(Buffer.from(text, "base64")));
      if (v && v.v === 1) return { secret: v };
    } catch {}
    return { secret: null, unreadable: true };
  }

  function writeSecret(serverId, secret) {
    requireSafeStorage();
    let blob;
    try {
      blob = safeStorage.encryptString(JSON.stringify({ v: 1, ...secret }));
    } catch {
      throw writeFailed();
    }
    writeAtomic(secretPath(serverId), blob.toString("base64"));
  }

  function publicEntry(e) {
    const hasToken = e.needsLogin !== true && fs.existsSync(secretPath(e.serverId));
    return {
      serverId: e.serverId,
      url: e.url,
      accountId: e.accountId,
      username: e.username,
      displayName: e.displayName,
      serverRole: e.serverRole,
      canCreateProjects: e.canCreateProjects === true,
      instanceId: e.instanceId,
      serverVersion: e.serverVersion,
      deviceName: e.deviceName || "",
      addedAt: e.addedAt,
      needsLogin: !hasToken,
      pendingKeys: Number.isSafeInteger(e.pendingKeys) ? e.pendingKeys : 0,
      recoveryUnconfirmed: e.recoveryUnconfirmed === true,
      rejoinNeeded: Array.isArray(e.rejoinProjects) ? e.rejoinProjects.length : 0,
    };
  }

  function findEntry(index, serverId) {
    checkServerId(serverId);
    return index.servers.find((e) => e.serverId === serverId) || null;
  }

  return {
    /**
     * Secure storage and a readable list: checked before a request the server
     * may apply. With `url`: the secret of this server's account must open
     * if it holds what must not be lost (project keys, a recovery code), or
     * a new session would only be refused after the server opened it.
     */
    ready(url) {
      requireSafeStorage();
      const index = readIndex();
      const entry = url ? index.servers.find((e) => e.url === url) : null;
      if (entry && openSecret(entry.serverId).unreadable &&
        ((Number.isSafeInteger(entry.pendingKeys) && entry.pendingKeys > 0) || entry.recoveryUnconfirmed === true)) {
        throw new ClowderServerStoreError("secret_unreadable", "the keys of this server on this device do not open");
      }
    },

    /** "ok", "missing" or "unreadable" (this keychain cannot open it). */
    secretState(serverId) {
      const opened = openSecret(serverId);
      return opened.secret ? "ok" : opened.unreadable ? "unreadable" : "missing";
    },

    list() {
      return readIndex().servers.map(publicEntry);
    },

    findByUrl(url) {
      const e = readIndex().servers.find((x) => x.url === url);
      return e ? publicEntry(e) : null;
    },

    /**
     * Save (or replace) the account of `session.url`. A `recoveryCode` (new
     * account, recovery) is kept until confirmRecovery; without one an
     * unconfirmed code of this account stays.
     */
    save(session, { deviceName = "", recoveryCode } = {}) {
      requireSafeStorage();
      const index = readIndex();
      let entry = index.servers.find((e) => e.url === session.url);
      if (entry && entry.accountId !== session.accountId) {
        throw new ClowderServerStoreError("other_account", "this device already has another account on this server");
      }
      // MB-1: keep the same local serverId for this url|accountId across «Выйти» → «Войти».
      const kept = entry ? null : readPins().serverIds?.[pinsSlot(session)];
      const serverId = entry
        ? entry.serverId
        : typeof kept === "string" && SERVER_ID_RE.test(kept) && !index.servers.some((e) => e.serverId === kept)
          ? kept
          : newServerId();
      const opened = entry ? openSecret(serverId) : { secret: null };
      const previous = opened.secret;
      if (opened.unreadable) {
        // Never overwrite what this keychain cannot open (B3 review 3.6): with
        // project keys or a recovery code waiting in it, refuse; otherwise
        // put it aside.
        if ((Number.isSafeInteger(entry.pendingKeys) && entry.pendingKeys > 0) || entry.recoveryUnconfirmed === true) {
          throw new ClowderServerStoreError("secret_unreadable", "the keys of this server on this device do not open");
        }
        try {
          fs.renameSync(secretPath(serverId), `${secretPath(serverId)}.unreadable-${Date.now()}`);
        } catch {
          throw writeFailed();
        }
      }
      const pendingKeys = Array.isArray(previous?.pendingKeys) ? previous.pendingKeys : [];
      const unconfirmed = typeof recoveryCode === "string" && recoveryCode
        ? recoveryCode
        : typeof previous?.unconfirmedRecoveryCode === "string" ? previous.unconfirmedRecoveryCode : undefined;
      writeSecret(serverId, {
        sessionId: session.sessionId,
        token: b64u(session.token),
        accountKey: b64u(session.accountKey),
        pendingKeys,
        ...(unconfirmed ? { unconfirmedRecoveryCode: unconfirmed } : {}),
      });
      const fields = {
        serverId,
        url: session.url,
        accountId: session.accountId,
        username: session.username,
        displayName: session.displayName,
        serverRole: session.serverRole,
        canCreateProjects: session.canCreateProjects === true,
        instanceId: session.instanceId,
        serverVersion: session.serverVersion,
        deviceName,
        addedAt: entry?.addedAt || Date.now(),
        needsLogin: false,
        pendingKeys: pendingKeys.length,
        recoveryUnconfirmed: Boolean(unconfirmed),
      };
      if (entry) Object.assign(entry, fields);
      else index.servers.push((entry = fields));
      writeIndex(index);
      return { serverId };
    },

    /** The full session (secrets included) or null when a login is needed. */
    loadSession(serverId) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry || entry.needsLogin === true) return null;
      const secret = readSecret(serverId);
      if (!secret || !secret.token || !secret.accountKey) return null;
      return {
        serverId,
        url: entry.url,
        instanceId: entry.instanceId,
        serverVersion: entry.serverVersion,
        accountId: entry.accountId,
        username: entry.username,
        displayName: entry.displayName,
        serverRole: entry.serverRole,
        canCreateProjects: entry.canCreateProjects === true,
        sessionId: secret.sessionId,
        token: fromB64u(secret.token),
        accountKey: fromB64u(secret.accountKey),
        pendingKeys: (secret.pendingKeys || []).map((p) => ({
          projectId: p.projectId, keyVersion: p.keyVersion, projectKey: fromB64u(p.projectKey),
          ...(Array.isArray(p.owners) ? { owners: p.owners } : {}),
          ...(p.endorsement && typeof p.endorsement === "object" ? { endorsement: p.endorsement } : {}),
        })),
      };
    },

    /**
     * The server ended the session (401): drop the token, keep the account key
     * and pending keys. With `sessionId`, only if that session is still the
     * stored one (a late answer must not end a newer login).
     */
    markNeedsLogin(serverId, sessionId) {
      const index = readIndex();
      const entry = findEntry(index, serverId);
      if (!entry) return false;
      const secret = readSecret(serverId);
      if (sessionId !== undefined && secret?.sessionId !== sessionId) return false;
      if (secret) writeSecret(serverId, { ...secret, token: "", sessionId: "" });
      entry.needsLogin = true;
      writeIndex(index);
      return true;
    },

    /** The recovery code not yet confirmed as saved, or null. */
    recoveryCode(serverId) {
      const entry = findEntry(readIndex(), serverId);
      const code = entry ? readSecret(serverId)?.unconfirmedRecoveryCode : null;
      return typeof code === "string" && code ? code : null;
    },

    /** The person saved the code: it leaves this device. */
    confirmRecovery(serverId) {
      const index = readIndex();
      const entry = findEntry(index, serverId);
      if (!entry) return;
      const secret = readSecret(serverId);
      if (secret?.unconfirmedRecoveryCode) {
        const { unconfirmedRecoveryCode: _gone, ...rest } = secret;
        writeSecret(serverId, rest);
      }
      entry.recoveryUnconfirmed = false;
      writeIndex(index);
    },

    /** The account left these projects (their key changed before ours got there): a new invite is needed. */
    noteRejoin(serverId, projectIds) {
      const index = readIndex();
      const entry = findEntry(index, serverId);
      if (!entry) return;
      entry.rejoinProjects = [...new Set([...(Array.isArray(entry.rejoinProjects) ? entry.rejoinProjects : []), ...projectIds])];
      writeIndex(index);
    },

    dismissRejoin(serverId) {
      const index = readIndex();
      const entry = findEntry(index, serverId);
      if (!entry) return;
      entry.rejoinProjects = [];
      writeIndex(index);
    },

    addPendingKey(serverId, { projectId, keyVersion, projectKey, owners, endorsement }) {
      const index = readIndex();
      const entry = findEntry(index, serverId);
      const secret = entry && readSecret(serverId);
      if (!secret) throw new ClowderServerStoreError("no_session", "the account is not logged in on this device");
      const pending = (secret.pendingKeys || []).filter((p) => !(p.projectId === projectId && p.keyVersion === keyVersion));
      // B5: the owners of that key version (JSON) ride along to the own wrap.
      pending.push({
        projectId, keyVersion, projectKey: b64u(projectKey),
        ...(Array.isArray(owners) ? { owners } : {}),
        ...(endorsement && typeof endorsement === "object" ? { endorsement } : {}),
      });
      writeSecret(serverId, { ...secret, pendingKeys: pending });
      entry.pendingKeys = pending.length;
      writeIndex(index);
    },

    removePendingKey(serverId, projectId, keyVersion) {
      const index = readIndex();
      const entry = findEntry(index, serverId);
      const secret = entry && readSecret(serverId);
      if (!secret) return;
      const pending = (secret.pendingKeys || []).filter((p) => !(p.projectId === projectId && p.keyVersion === keyVersion));
      writeSecret(serverId, { ...secret, pendingKeys: pending });
      entry.pendingKeys = pending.length;
      writeIndex(index);
    },

    /** What this device pinned of a project of this account (fingerprints, no key), or null. */
    projectPin(serverId, projectId) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) return null;
      const pin = readPins().accounts[pinsSlot(entry)]?.[projectId] ?? entry.projectPins?.[projectId];
      return pin && typeof pin === "object" && !Array.isArray(pin) ? pin : null;
    },

    /** Pin what this device saw of a project (throws `store_write` when it cannot be kept). */
    setProjectPin(serverId, projectId, pin) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) throw new ClowderServerStoreError("no_session", "the account is not on this device");
      const all = readPins();
      const slot = pinsSlot(entry);
      all.accounts[slot] = { ...(all.accounts[slot] ?? {}), [projectId]: pin };
      writeAtomic(pinsPath, JSON.stringify(all, null, 2));
    },

    /** «Выйти»: the secrets and the entry go; the pins stay (B5: B4's pins in the entry move to the pins file first). */
    /**
     * B5 review (T6, N1): «Забыть проект на этом устройстве» — its pins go;
     * the next invite into it is a first contact again (the person decides,
     * from the code they were given). The members removed from here stay
     * removed (recheck 3).
     */
    forgetProject(serverId, projectId) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) return;
      const all = readPins();
      const slot = pinsSlot(entry);
      if (all.accounts[slot]) delete all.accounts[slot][projectId];
      writeAtomic(pinsPath, JSON.stringify(all, null, 2));
      if (entry.projectPins?.[projectId]) {
        const index = readIndex();
        const e = findEntry(index, serverId);
        delete e.projectPins[projectId];
        writeIndex(index);
      }
    },

    /** B5 review (T1): members this device removed, until a key change went without them. */
    removedMembers(serverId, projectId) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) return [];
      const list = readPins().removed?.[pinsSlot(entry)]?.[projectId];
      return Array.isArray(list) ? list.filter((m) => typeof m?.accountId === "string") : [];
    },

    setRemovedMembers(serverId, projectId, list) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) throw new ClowderServerStoreError("no_session", "the account is not on this device");
      const all = readPins();
      const slot = pinsSlot(entry);
      const removed = all.removed && typeof all.removed === "object" ? all.removed : {};
      const projects = { ...(removed[slot] ?? {}) };
      if (list.length > 0) projects[projectId] = list;
      else delete projects[projectId];
      all.removed = { ...removed, [slot]: projects };
      writeAtomic(pinsPath, JSON.stringify(all, null, 2));
    },

    /** CR-1: pinned member key fingerprints for a project (url|accountId -> projectId -> memberAccountId -> fingerprint), survives «Выйти». */
    memberPins(serverId, projectId) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) return {};
      const map = readPins().memberPins?.[pinsSlot(entry)]?.[projectId];
      if (!map || typeof map !== "object" || Array.isArray(map)) return {};
      const out = {};
      for (const [accountId, fp] of Object.entries(map)) {
        if (typeof fp === "string" && fp) out[accountId] = fp;
      }
      return out;
    },

    setMemberPins(serverId, projectId, map) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) throw new ClowderServerStoreError("no_session", "the account is not on this device");
      const all = readPins();
      const slot = pinsSlot(entry);
      const memberPins = all.memberPins && typeof all.memberPins === "object" && !Array.isArray(all.memberPins) ? all.memberPins : {};
      const projects = { ...(memberPins[slot] ?? {}) };
      const clean = {};
      if (map && typeof map === "object") {
        for (const [accountId, fp] of Object.entries(map)) {
          if (typeof fp === "string" && fp) clean[accountId] = fp;
        }
      }
      if (Object.keys(clean).length > 0) projects[projectId] = clean;
      else delete projects[projectId];
      all.memberPins = { ...memberPins, [slot]: projects };
      writeAtomic(pinsPath, JSON.stringify(all, null, 2));
    },

    /** Project ids pinned in this account's slot (used once at login to rebind orphaned projects). */
    pinnedProjectIds(serverId) {
      const entry = findEntry(readIndex(), serverId);
      if (!entry) return [];
      const fromPins = readPins().accounts[pinsSlot(entry)];
      const fromEntry = entry.projectPins && typeof entry.projectPins === "object" && !Array.isArray(entry.projectPins) ? entry.projectPins : {};
      return Object.keys({
        ...fromEntry,
        ...(fromPins && typeof fromPins === "object" && !Array.isArray(fromPins) ? fromPins : {}),
      });
    },

    forget(serverId) {
      const index = readIndex();
      checkServerId(serverId);
      const entry = findEntry(index, serverId);
      if (entry) {
        const all = readPins();
        const slot = pinsSlot(entry);
        if (entry.projectPins && typeof entry.projectPins === "object") {
          all.accounts[slot] = { ...entry.projectPins, ...(all.accounts[slot] ?? {}) };
        }
        all.serverIds = { ...(all.serverIds && typeof all.serverIds === "object" ? all.serverIds : {}), [slot]: serverId };
        writeAtomic(pinsPath, JSON.stringify(all, null, 2));
      }
      fs.rmSync(secretPath(serverId), { force: true });
      // And the secrets put aside as unreadable: they hold the same keys.
      const aside = `${path.basename(secretPath(serverId))}.unreadable-`;
      for (const f of fs.readdirSync(dir)) if (f.startsWith(aside)) fs.rmSync(path.join(dir, f), { force: true });
      index.servers = index.servers.filter((e) => e.serverId !== serverId);
      writeIndex(index);
    },
  };
}

module.exports = { createAccountStore, ClowderServerStoreError, SERVER_ID_RE };
