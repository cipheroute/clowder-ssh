"use strict";

/**
 * Main-process safeStorage-backed session adapter bridging `githubRepoBridge.cjs`
 * to stateless `crypto.cjs` primitives and `pins.cjs` anti-rollback pins.
 *
 * - Persists the device X25519/Ed25519 identity keypair and per-project AES-256 keys
 *   keyed by `(projectId, keyVersion)` encrypted via Electron `safeStorage` in
 *   `clowder_github_keys_v1` (atomic 0600 writes).
 * - Strictly refuses plaintext fallback when `safeStorage` is unavailable
 *   (`secure_storage_unavailable`).
 * - Enforces anti-rollback via `pins.cjs` before encrypting, decrypting, accepting invites,
 *   or rotating keys.
 * - Never returns raw symmetric project keys or private identity keys across IPC.
 */

const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const KEYS_FILE = "clowder_github_keys_v1";

class GitHubCryptoSessionError extends Error {
  constructor(code, message, extra) {
    super(message || code);
    this.name = "GitHubCryptoSessionError";
    this.code = code;
    if (extra && typeof extra === "object") Object.assign(this, extra);
  }
}

function createCryptoSession({
  dir,
  safeStorage,
  cryptoMod,
  pinsStore,
  apiClient,
  getAccount,
}) {
  if (typeof dir !== "string" || !dir) {
    throw new GitHubCryptoSessionError("bad_input", "userData directory is required");
  }
  const keysPath = path.join(dir, KEYS_FILE);

  function requireSafeStorage() {
    if (!safeStorage?.isEncryptionAvailable?.()) {
      throw new GitHubCryptoSessionError(
        "secure_storage_unavailable",
        "secure storage is not available on this system (Linux requires an unlocked Secret Service / keyring)",
      );
    }
  }

  function writeAtomic(filePath, data) {
    const tmp = `${filePath}.${process.pid}.${nodeCrypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw new GitHubCryptoSessionError("store_write", "failed to save GitHub encryption keys on this device");
    }
  }

  function readState() {
    let encoded;
    try {
      encoded = fs.readFileSync(keysPath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { v: 1, identity: null, projects: {} };
      }
      throw new GitHubCryptoSessionError("store_unreadable", "GitHub key store cannot be read");
    }
    requireSafeStorage();
    try {
      const decrypted = safeStorage.decryptString(Buffer.from(encoded.trim(), "base64"));
      const parsed = JSON.parse(decrypted);
      if (parsed && parsed.v === 1 && parsed.projects && typeof parsed.projects === "object" && !Array.isArray(parsed.projects)) {
        return parsed;
      }
    } catch {
      // Never silently wipe an undecryptable key store.
    }
    throw new GitHubCryptoSessionError("store_unreadable", "GitHub key store cannot be decrypted on this device");
  }

  function writeState(state) {
    requireSafeStorage();
    let encrypted;
    try {
      encrypted = safeStorage.encryptString(JSON.stringify(state));
    } catch {
      throw new GitHubCryptoSessionError("store_write", "failed to encrypt GitHub key store with safeStorage");
    }
    writeAtomic(keysPath, encrypted.toString("base64"));
  }

  function deserializeIdentity(raw) {
    if (!raw || typeof raw !== "object") return null;
    return {
      boxPub: cryptoMod.fromB64u(raw.boxPub),
      boxPriv: cryptoMod.fromB64u(raw.boxPriv),
      signPub: cryptoMod.fromB64u(raw.signPub),
      signPriv: cryptoMod.fromB64u(raw.signPriv),
    };
  }

  function serializeIdentity(keys) {
    return {
      boxPub: cryptoMod.b64u(keys.boxPub),
      boxPriv: cryptoMod.b64u(keys.boxPriv),
      signPub: cryptoMod.b64u(keys.signPub),
      signPriv: cryptoMod.b64u(keys.signPriv),
    };
  }

  function ensureIdentity(state) {
    if (state.identity) {
      return deserializeIdentity(state.identity);
    }
    const generated = cryptoMod.generateIdentityKeyPair();
    state.identity = serializeIdentity(generated);
    writeState(state);
    return generated;
  }

  function getAccountSafe() {
    try {
      return typeof getAccount === "function" ? getAccount() : null;
    } catch {
      return null;
    }
  }

  function getStoredProjectKey(proj, keyVersion) {
    const raw = proj?.keys?.[String(keyVersion)];
    if (typeof raw !== "string" || !raw) return null;
    return cryptoMod.fromB64u(raw);
  }

  function enforcePinMatches({ projectId, keyVersion, projectKey, owner, repo, endorsement }) {
    if (!pinsStore) return;
    const keyPin = cryptoMod.projectKeyFingerprint({ projectKey, projectId, keyVersion });
    const res = pinsStore.verifyPin({
      projectId,
      keyVersion,
      keyPin,
      ...(owner ? { owner } : {}),
      ...(repo ? { repo } : {}),
      ...(endorsement ? { endorsement } : {}),
    });
    if (!res.ok) {
      throw new GitHubCryptoSessionError(
        res.error?.code || res.verificationStatus || "project_key_changed",
        res.error?.message || "project key pin verification failed",
        res.error,
      );
    }
  }

  async function tryUnwrapRotatedKeyFromRepo({ state, projectId, targetKeyVersion, owner, repo, branch }) {
    if (!apiClient || !state.identity) return null;
    const account = getAccountSafe();
    const login = account?.login;
    if (!login || !owner || !repo) return null;

    const normLogin = cryptoMod.normalizeGitHubLogin(login);
    const wrapPath = `.clowder/key_wraps/${normLogin}.enc`;
    const resolvedBranch = (typeof branch === "string" && branch.trim())
      ? branch.trim()
      : (typeof state.projects[projectId]?.branch === "string" && state.projects[projectId].branch.trim())
        ? state.projects[projectId].branch.trim()
        : undefined;
    let file;
    try {
      file = await apiClient.getFile(owner, repo, wrapPath, resolvedBranch, { allowMissing: true });
    } catch {
      return null;
    }
    if (!file?.exists || typeof file.content !== "string") return null;

    let wrapEnvelope;
    try {
      wrapEnvelope = JSON.parse(file.content);
    } catch {
      return null;
    }
    if (!wrapEnvelope || wrapEnvelope.keyVersion !== targetKeyVersion) return null;

    const identity = deserializeIdentity(state.identity);
    const existingPin = pinsStore?.getPin?.(projectId) || null;
    const expectedPrevKeyPin =
      existingPin && targetKeyVersion === existingPin.keyVersion + 1
        ? existingPin.keyPin
        : undefined;
    const unwrapped = cryptoMod.unwrapProjectKeyForMember({
      envelope: wrapEnvelope,
      projectId,
      keyVersion: targetKeyVersion,
      recipientLogin: normLogin,
      recipientBoxPriv: identity.boxPriv,
      trustedOwners: existingPin?.owners?.length ? existingPin.owners : undefined,
      ...(expectedPrevKeyPin ? { expectedPrevKeyPin } : {}),
      requireWrapSignature: true,
    });

    if (pinsStore) {
      pinsStore.assertAndPin({
        projectId,
        keyVersion: unwrapped.keyVersion,
        keyPin: unwrapped.keyPin,
        owner,
        repo,
        owners: unwrapped.owners,
        endorsement: unwrapped.endorsement,
      });
    }

    const prevProj = state.projects[projectId] || { owner, repo, currentKeyVersion: 0, keys: {}, owners: [], endorsements: {} };
    const nextProj = {
      ...prevProj,
      owner,
      repo,
      ...(resolvedBranch ? { branch: resolvedBranch } : {}),
      currentKeyVersion: Math.max(prevProj.currentKeyVersion || 0, unwrapped.keyVersion),
      keys: {
        ...(prevProj.keys || {}),
        [String(unwrapped.keyVersion)]: cryptoMod.b64u(unwrapped.projectKey),
      },
      owners: cryptoMod.ownersToJson(unwrapped.owners),
      endorsements: {
        ...(prevProj.endorsements || {}),
        [String(unwrapped.keyVersion)]: unwrapped.endorsement,
      },
    };
    delete nextProj.pendingRotation;
    state.projects[projectId] = nextProj;
    writeState(state);
    return unwrapped.projectKey;
  }

  async function resolveProjectKey(
    state,
    projectId,
    requestedKeyVersion,
    { allowRepoUnwrap = false, preferPending = false, branch } = {},
  ) {
    const proj = state.projects[projectId];
    const kv = requestedKeyVersion ?? (preferPending ? proj?.pendingRotation?.keyVersion : undefined) ?? proj?.currentKeyVersion;
    if (!Number.isSafeInteger(kv) || kv < 1) {
      throw new GitHubCryptoSessionError("key_missing", `no project key stored for ${projectId}`);
    }
    let projectKey = getStoredProjectKey(proj, kv);
    if (!projectKey && allowRepoUnwrap) {
      const existingPin = pinsStore?.getPin?.(projectId) || null;
      const owner = proj?.owner || existingPin?.owner;
      const repo = proj?.repo || existingPin?.repo;
      projectKey = await tryUnwrapRotatedKeyFromRepo({
        state,
        projectId,
        targetKeyVersion: kv,
        owner,
        repo,
        branch: branch || proj?.branch,
      });
    }
    if (!projectKey) {
      throw new GitHubCryptoSessionError("key_missing", `project key v${kv} is not available on this device`);
    }
    return {
      project: state.projects[projectId],
      keyVersion: kv,
      projectKey,
    };
  }

  function resolveSignerLogin({ state, proj, identity, recipients }) {
    const account = getAccountSafe();
    if (account?.login) return cryptoMod.normalizeGitHubLogin(account.login);

    const mySignPubB64u = cryptoMod.b64u(identity.signPub);
    const ownerMatch = Array.isArray(proj?.owners)
      ? proj.owners.find((o) => o?.signPub === mySignPubB64u)
      : null;
    if (ownerMatch?.githubLogin) return cryptoMod.normalizeGitHubLogin(ownerMatch.githubLogin);

    const recipMatch = Array.isArray(recipients)
      ? recipients.find((r) => r?.signPub === mySignPubB64u)
      : null;
    if (recipMatch?.githubLogin) return cryptoMod.normalizeGitHubLogin(recipMatch.githubLogin);

    throw new GitHubCryptoSessionError("bad_input", "cannot determine signer GitHub login");
  }

  return {
    getDevicePublicKeys() {
      const state = readState();
      const identity = ensureIdentity(state);
      return cryptoMod.publicIdentityOf(identity);
    },

    initProjectKey({ projectId, owner, repo, branch, githubLogin, displayName }) {
      const state = readState();
      const identity = ensureIdentity(state);
      const normOwner = cryptoMod.normalizeGitHubLogin(owner);
      const normLogin = cryptoMod.normalizeGitHubLogin(githubLogin);
      const resolvedBranch = typeof branch === "string" && branch.trim() ? branch.trim() : undefined;

      const init = cryptoMod.initProjectCrypto({
        projectId,
        githubLogin: normLogin,
        displayName,
        keys: identity,
      });

      if (pinsStore) {
        pinsStore.assertAndPin({
          projectId: init.projectId,
          keyVersion: init.keyVersion,
          keyPin: init.keyPin,
          owner: normOwner,
          repo,
          owners: init.ownersJson,
          endorsement: init.endorsement,
          memberFingerprints: {
            [normLogin]: init.memberRecord.fingerprint,
          },
        });
      }

      const account = getAccountSafe();
      const memberRecord = {
        ...init.memberRecord,
        ...(account?.id && cryptoMod.normalizeGitHubLogin(account.login) === normLogin
          ? { githubUserId: account.id }
          : {}),
      };

      state.projects[init.projectId] = {
        owner: normOwner,
        repo,
        ...(resolvedBranch ? { branch: resolvedBranch } : {}),
        currentKeyVersion: init.keyVersion,
        keys: {
          [String(init.keyVersion)]: cryptoMod.b64u(init.projectKey),
        },
        owners: init.ownersJson,
        endorsements: {
          [String(init.keyVersion)]: init.endorsement,
        },
      };
      writeState(state);

      return {
        keyVersion: init.keyVersion,
        keyPin: init.keyPin,
        memberRecord,
        keyWrap: init.keyWrap,
      };
    },

    async encryptItem({ projectId, itemId, revision, keyVersion, plaintext, updatedBy, updatedAt, isTombstone }) {
      const state = readState();
      const { project, keyVersion: kv, projectKey } = await resolveProjectKey(state, projectId, keyVersion, {
        preferPending: true,
      });
      enforcePinMatches({
        projectId,
        keyVersion: kv,
        projectKey,
        owner: project?.owner,
        repo: project?.repo,
        endorsement: project?.endorsements?.[String(kv)],
      });
      const tombstone = isTombstone === true;
      const envelope = cryptoMod.encryptItem({
        projectId,
        itemId,
        revision,
        keyVersion: kv,
        projectKey,
        plaintext,
        kind: plaintext?.kind,
        isTombstone: tombstone,
        ...(tombstone
          ? { deletedBy: updatedBy, deletedAt: updatedAt }
          : { updatedBy, updatedAt }),
      });
      return { envelope, keyVersion: kv };
    },

    async decryptItem({ projectId, envelope, isTombstone, branch }) {
      if (!envelope || typeof envelope !== "object") {
        throw new GitHubCryptoSessionError("bad_input", "envelope is required");
      }
      if (pinsStore && Number.isSafeInteger(envelope.keyVersion) && envelope.keyVersion >= 1) {
        const preCheck = pinsStore.verifyPin({ projectId, keyVersion: envelope.keyVersion });
        if (!preCheck.ok && preCheck.verificationStatus === "project_key_rollback") {
          throw new GitHubCryptoSessionError("project_key_rollback", preCheck.error?.message || "project key rollback refused", preCheck.error);
        }
      }
      const state = readState();
      const { project, keyVersion: kv, projectKey } = await resolveProjectKey(state, projectId, envelope.keyVersion, {
        allowRepoUnwrap: true,
        branch,
      });
      enforcePinMatches({
        projectId,
        keyVersion: kv,
        projectKey,
        owner: project?.owner,
        repo: project?.repo,
        endorsement: project?.endorsements?.[String(kv)],
      });
      const opened = cryptoMod.decryptItem({
        envelope,
        projectId,
        projectKey,
        isTombstone,
      });
      return { plaintext: opened.plaintext, keyVersion: opened.keyVersion };
    },

    async encryptMeta({ projectId, revision, keyVersion, meta, updatedBy, updatedAt }) {
      const state = readState();
      const { project, keyVersion: kv, projectKey } = await resolveProjectKey(state, projectId, keyVersion, {
        preferPending: true,
      });
      enforcePinMatches({
        projectId,
        keyVersion: kv,
        projectKey,
        owner: project?.owner,
        repo: project?.repo,
        endorsement: project?.endorsements?.[String(kv)],
      });
      const envelope = cryptoMod.encryptMeta({
        projectId,
        revision,
        keyVersion: kv,
        projectKey,
        meta,
        updatedBy,
        updatedAt,
      });
      return { envelope, keyVersion: kv };
    },

    async decryptMeta({ projectId, envelope, branch }) {
      if (!envelope || typeof envelope !== "object") {
        throw new GitHubCryptoSessionError("bad_input", "envelope is required");
      }
      if (pinsStore && Number.isSafeInteger(envelope.keyVersion) && envelope.keyVersion >= 1) {
        const preCheck = pinsStore.verifyPin({ projectId, keyVersion: envelope.keyVersion });
        if (!preCheck.ok && preCheck.verificationStatus === "project_key_rollback") {
          throw new GitHubCryptoSessionError("project_key_rollback", preCheck.error?.message || "project key rollback refused", preCheck.error);
        }
      }
      const state = readState();
      const { project, keyVersion: kv, projectKey } = await resolveProjectKey(state, projectId, envelope.keyVersion, {
        allowRepoUnwrap: true,
        branch,
      });
      enforcePinMatches({
        projectId,
        keyVersion: kv,
        projectKey,
        owner: project?.owner,
        repo: project?.repo,
        endorsement: project?.endorsements?.[String(kv)],
      });
      const opened = cryptoMod.decryptMeta({
        envelope,
        projectId,
        projectKey,
      });
      return { meta: opened.meta, keyVersion: opened.keyVersion };
    },

    async createInvite({ owner, repo, branch, projectId, role, invitedLogin, upload = true }) {
      const state = readState();
      const identity = ensureIdentity(state);
      const { project, keyVersion: kv, projectKey } = await resolveProjectKey(state, projectId, undefined);
      enforcePinMatches({
        projectId,
        keyVersion: kv,
        projectKey,
        owner,
        repo,
        endorsement: project?.endorsements?.[String(kv)],
      });
      const signerLogin = resolveSignerLogin({ state, proj: project, identity });
      const created = cryptoMod.createInvite({
        owner,
        repo,
        projectId,
        keyVersion: kv,
        projectKey,
        role,
        invitedLogin,
        owners: project.owners,
        signer: { githubLogin: signerLogin, signPriv: identity.signPriv },
        endorsement: project.endorsements?.[String(kv)],
      });

      const resolvedBranch = (typeof branch === "string" && branch.trim())
        ? branch.trim()
        : (typeof project?.branch === "string" && project.branch.trim())
          ? project.branch.trim()
          : undefined;

      if (upload && apiClient) {
        try {
          await apiClient.putFile(
            owner,
            repo,
            created.invitePath,
            created.wrappedInviteKey,
            `Add Clowder invite wrap (${created.inviteId})`,
            undefined,
            { encoding: "utf8", ...(resolvedBranch ? { branch: resolvedBranch } : {}) },
          );
        } catch (err) {
          // Allow local/offline invite creation when not signed into GitHub yet;
          // surface real API errors (403, network, etc.) when authenticated.
          if (err?.code !== "not_authenticated") throw err;
        }
      }

      return {
        inviteCode: created.inviteCode,
        payload: created.payload,
        keyVersion: created.keyVersion,
        wrappedInviteKey: created.wrappedInviteKey,
      };
    },

    async acceptInvite({ inviteCode, githubLogin, expectedOwner, expectedRepo, branch, wrappedInviteKey, inviteBlob }) {
      const state = readState();
      const identity = ensureIdentity(state);
      const decoded = cryptoMod.decodeInviteCode(inviteCode);

      const account = getAccountSafe();
      const rawLogin = githubLogin || account?.login || decoded.invitedLogin;
      if (!rawLogin) {
        throw new GitHubCryptoSessionError("bad_input", "githubLogin is required to accept an invite");
      }
      const normLogin = cryptoMod.normalizeGitHubLogin(rawLogin);
      const resolvedBranch = typeof branch === "string" && branch.trim() ? branch.trim() : undefined;

      let resolvedBlob = inviteBlob !== undefined ? inviteBlob : wrappedInviteKey;
      if (resolvedBlob === undefined) {
        if (!apiClient) {
          throw new GitHubCryptoSessionError("invalid_invite", "invite wrap is unavailable");
        }
        const invitePath = `.clowder/key_wraps/invite-${decoded.inviteId}.enc`;
        const fetched = await apiClient.getFile(decoded.owner, decoded.repo, invitePath, resolvedBranch, {
          allowMissing: true,
        });
        if (!fetched?.exists || typeof fetched.content !== "string") {
          throw new GitHubCryptoSessionError("invalid_invite", "invite wrap was not found in the repository");
        }
        resolvedBlob = fetched.content;
      }

      const existingPin = pinsStore?.getPin?.(decoded.projectId) || null;
      const accepted = cryptoMod.acceptInvite({
        inviteCode,
        inviteBlob: resolvedBlob,
        accepterLogin: normLogin,
        trustedOwners: existingPin?.owners?.length ? existingPin.owners : undefined,
        expectedOwner,
        expectedRepo,
      });

      if (pinsStore) {
        pinsStore.assertAndPin({
          projectId: accepted.projectId,
          keyVersion: accepted.keyVersion,
          keyPin: accepted.keyPin,
          owner: accepted.owner,
          repo: accepted.repo,
          owners: accepted.owners || undefined,
          endorsement: accepted.endorsement || undefined,
        });
      }

      const prevProj = state.projects[accepted.projectId] || {
        owner: accepted.owner,
        repo: accepted.repo,
        currentKeyVersion: 0,
        keys: {},
        owners: [],
        endorsements: {},
      };
      state.projects[accepted.projectId] = {
        ...prevProj,
        owner: accepted.owner,
        repo: accepted.repo,
        ...(resolvedBranch ? { branch: resolvedBranch } : prevProj.branch ? { branch: prevProj.branch } : {}),
        currentKeyVersion: Math.max(prevProj.currentKeyVersion || 0, accepted.keyVersion),
        keys: {
          ...(prevProj.keys || {}),
          [String(accepted.keyVersion)]: cryptoMod.b64u(accepted.projectKey),
        },
        owners: accepted.owners ? cryptoMod.ownersToJson(accepted.owners) : prevProj.owners || [],
        endorsements: {
          ...(prevProj.endorsements || {}),
          ...(accepted.endorsement ? { [String(accepted.keyVersion)]: accepted.endorsement } : {}),
        },
      };
      writeState(state);

      const pub = cryptoMod.publicIdentityOf(identity);
      const memberRecord = {
        githubLogin: normLogin,
        ...(account?.id && cryptoMod.normalizeGitHubLogin(account.login) === normLogin
          ? { githubUserId: account.id }
          : {}),
        ...(account?.name && cryptoMod.normalizeGitHubLogin(account.login) === normLogin
          ? { displayName: account.name }
          : {}),
        role: accepted.role,
        boxPub: pub.boxPub,
        signPub: pub.signPub,
        fingerprint: pub.fingerprint,
        addedAt: Date.now(),
        keyVersion: accepted.keyVersion,
      };

      return {
        projectId: accepted.projectId,
        owner: accepted.owner,
        repo: accepted.repo,
        role: accepted.role,
        keyVersion: accepted.keyVersion,
        keyPin: accepted.keyPin,
        memberRecord,
      };
    },

    async rotateProjectKey({ projectId, owner, repo, branch, recipients, removedLogin, excludedLogins, nextOwners, items, tombstones, meta, metaEnvelope }) {
      const state = readState();
      const identity = ensureIdentity(state);
      const existingPin = pinsStore?.getPin?.(projectId) || null;
      const baseKeyVersion = existingPin?.keyVersion ?? state.projects[projectId]?.currentKeyVersion;
      const { project, keyVersion: currentKeyVersion, projectKey: currentProjectKey } = await resolveProjectKey(
        state,
        projectId,
        baseKeyVersion,
      );
      const signerLogin = resolveSignerLogin({ state, proj: project, identity, recipients });

      let resolvedNextOwners = nextOwners;
      if (resolvedNextOwners === undefined && Array.isArray(recipients)) {
        const excludedSet = new Set(
          [
            ...(Array.isArray(excludedLogins) ? excludedLogins : []),
            ...(removedLogin ? [removedLogin] : []),
          ].map((l) => cryptoMod.normalizeGitHubLogin(l)),
        );
        const explicitAdmins = recipients
          .filter(
            (m) =>
              m &&
              !excludedSet.has(cryptoMod.normalizeGitHubLogin(m.githubLogin)) &&
              (m.role === "admin" || m.role === "owner") &&
              m.signPub,
          )
          .map((m) => ({ githubLogin: m.githubLogin, signPub: m.signPub }));
        if (
          explicitAdmins.length > 0 &&
          explicitAdmins.some((o) => cryptoMod.normalizeGitHubLogin(o.githubLogin) === signerLogin)
        ) {
          resolvedNextOwners = explicitAdmins;
        }
      }

      const rotated = cryptoMod.rotateProjectKey({
        projectId,
        currentKeyVersion,
        currentProjectKey,
        signer: { githubLogin: signerLogin, signPriv: identity.signPriv },
        recipients,
        removedLogin,
        excludedLogins,
        ...(resolvedNextOwners !== undefined ? { nextOwners: resolvedNextOwners } : {}),
        items,
        tombstones,
        meta,
        metaEnvelope,
      });

      const normOwner = cryptoMod.normalizeGitHubLogin(owner);
      const resolvedBranch = (typeof branch === "string" && branch.trim())
        ? branch.trim()
        : (typeof project?.branch === "string" && project.branch.trim())
          ? project.branch.trim()
          : undefined;

      // Stage the rotation: verify endorsement + repo binding WITHOUT advancing the disk pin yet,
      // so in-flight vN reads (e.g. 409 conflict retries and cold-cache readMeta) still succeed
      // while re-encryption finishes; verifyPin commits the v(N+1) pin once meta.enc is uploaded.
      if (pinsStore) {
        const check = pinsStore.verifyPin({
          projectId: rotated.projectId,
          keyVersion: rotated.keyVersion,
          keyPin: rotated.keyPin,
          owner: normOwner,
          repo,
          owners: rotated.ownersJson,
          endorsement: rotated.endorsement,
          commit: false,
        });
        if (!check.ok) {
          throw new GitHubCryptoSessionError(
            check.error?.code || check.verificationStatus || "project_key_changed",
            check.error?.message || "project key rotation pin verification failed",
            check.error,
          );
        }
      }

      state.projects[rotated.projectId] = {
        ...project,
        owner: normOwner,
        repo,
        ...(resolvedBranch ? { branch: resolvedBranch } : {}),
        currentKeyVersion,
        keys: {
          ...(project.keys || {}),
          [String(rotated.keyVersion)]: cryptoMod.b64u(rotated.projectKey),
        },
        owners: project.owners,
        endorsements: {
          ...(project.endorsements || {}),
          [String(rotated.keyVersion)]: rotated.endorsement,
        },
        pendingRotation: {
          keyVersion: rotated.keyVersion,
          previousKeyVersion: currentKeyVersion,
          keyPin: rotated.keyPin,
          owner: normOwner,
          repo,
          owners: rotated.ownersJson,
          endorsement: rotated.endorsement,
        },
      };
      writeState(state);

      return {
        keyVersion: rotated.keyVersion,
        previousKeyVersion: rotated.previousKeyVersion,
        keyPin: rotated.keyPin,
        keyWraps: rotated.keyWrapsByLogin,
        owners: rotated.ownersJson,
        ...(Array.isArray(items) && items.length > 0
          ? { reencryptedItems: rotated.reencryptedItems, secretsToChange: rotated.secretsToChange }
          : {}),
        ...(rotated.metaEnvelope ? { metaEnvelope: rotated.metaEnvelope } : {}),
      };
    },

    getPin(projectId) {
      if (!pinsStore) {
        throw new GitHubCryptoSessionError("bridge_unavailable", "GitHub repo pin store is not available");
      }
      const raw = pinsStore.getPin(projectId);
      if (!raw) return null;
      return {
        projectId: raw.projectId,
        owner: raw.owner,
        repo: raw.repo,
        keyVersion: raw.keyVersion,
        keyPin: raw.keyPin,
        owners: raw.owners,
        memberFingerprints: raw.memberFingerprints || {},
        updatedAt: raw.updatedAt,
      };
    },

    verifyPin(input) {
      if (!pinsStore) {
        throw new GitHubCryptoSessionError("bridge_unavailable", "GitHub repo pin store is not available");
      }
      if (
        input &&
        typeof input.projectId === "string" &&
        Number.isSafeInteger(input.keyVersion) &&
        fs.existsSync(keysPath) &&
        safeStorage?.isEncryptionAvailable?.()
      ) {
        const state = readState();
        const proj = state.projects[input.projectId];
        const pending = proj?.pendingRotation;
        const providedPin = input.keyPin ?? input.keyFingerprint;
        if (
          pending &&
          input.keyVersion === pending.keyVersion &&
          (providedPin === undefined || providedPin === pending.keyPin)
        ) {
          const committed = pinsStore.verifyAndPin({
            ...input,
            keyPin: providedPin ?? pending.keyPin,
            owner: input.owner ?? pending.owner,
            repo: input.repo ?? pending.repo,
            owners: pending.owners,
            endorsement: pending.endorsement,
          });
          if (committed.ok) {
            const nextProj = {
              ...proj,
              currentKeyVersion: Math.max(proj.currentKeyVersion || 0, pending.keyVersion),
              owners: pending.owners,
            };
            delete nextProj.pendingRotation;
            state.projects[input.projectId] = nextProj;
            writeState(state);
          }
          const status = committed.verificationStatus || (committed.ok ? "verified" : committed.error?.code || "project_key_changed");
          return {
            status,
            ...(committed.pinnedKeyVersion !== undefined ? { pinnedKeyVersion: committed.pinnedKeyVersion } : {}),
            ...(committed.pinnedKeyPin !== undefined ? { pinnedKeyPin: committed.pinnedKeyPin } : {}),
            ...(committed.reason ? { reason: committed.reason } : {}),
          };
        }
      }
      const res = pinsStore.verifyPin(input);
      const status = res.verificationStatus || (res.ok ? "verified" : res.error?.code || "project_key_changed");
      return {
        status,
        ...(res.pinnedKeyVersion !== undefined ? { pinnedKeyVersion: res.pinnedKeyVersion } : {}),
        ...(res.pinnedKeyPin !== undefined ? { pinnedKeyPin: res.pinnedKeyPin } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
      };
    },
  };
}

module.exports = {
  KEYS_FILE,
  GitHubCryptoSessionError,
  createCryptoSession,
};
