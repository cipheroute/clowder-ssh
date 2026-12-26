import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import {
  buildGitHubItemAad,
  buildGitHubMetaAad,
  buildGitHubTombstoneAad,
  decodeBase64Url,
  decodeGitHubInviteCode,
  encodeBase64Url,
  encodeGitHubInviteCode,
  GITHUB_AEAD_ALG,
  GITHUB_CRYPTO_VERSION,
  GITHUB_KEY_WRAP_ALG,
  GITHUB_REPO_KEY_WRAPS_DIR,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  githubItemPath,
  githubKeyWrapPath,
  githubRoleToClowderRole,
  isValidGitHubProjectRecord,
  normalizeGitHubLogin,
  validateItemEnvelope,
  validateItemPlaintext,
  validateMetaEnvelope,
  type GitHubKeyWrapEnvelope,
  type GitHubProjectRecord,
  type GitHubRepoMemberRecord,
  type GitHubRole,
  type ItemEnvelope,
  type ItemPlaintext,
  type MetaEnvelope,
  type MetaPayload,
  type TombstoneEnvelope,
  type TombstonePlaintext,
} from '../../../domain/githubRepoContract.ts';
import type {
  GitHubRepoCommitSummary,
  GitHubRepoProjectPin,
  GitHubRepoTreeEntry,
  NetcattyGitHubRepoBridge,
} from '../../../types/global/netcatty-bridge-github-repo.ts';
import {
  GitHubRepoAdapter,
  GitHubRepoClientError,
} from '../../../infrastructure/services/adapters/GitHubRepoAdapter.ts';
import {
  clearGitHubProjectMemoryState,
  createMemoryGitHubConflictStore,
  createMemoryGitHubSyncCacheStore,
  GITHUB_LAST_SYNC_STORAGE_PREFIX,
  GitHubRepoManager,
  runWindowGitHubProjectSync,
  setGitHubRepoManagerForTests,
  type GitHubProjectRuntimeState,
} from './githubRepoManager.ts';
import { encodeGitHubItemId, type GitHubSyncVaultPayload } from './githubRepoSyncRound.ts';

// ---------------------------------------------------------------------------
// Real AES-256-GCM + Exact Wave 0 AAD Framing Multi-Actor Mock GitHub Cloud
// ---------------------------------------------------------------------------

interface StoredRepo {
  id: number;
  owner: string;
  repo: string;
  description: string;
  private: boolean;
  defaultBranch: string;
  collaborators: Map<string, { id: number; role: GitHubRole; pending: boolean }>;
  files: Map<string, { sha: string; content: string }>;
  commits: Array<{
    sha: string;
    treeSha: string;
    message: string;
    authorLogin: string;
    committedAt: string;
    changedPath: string;
    snapshot: Map<string, { sha: string; content: string }>;
  }>;
}

function sha1Hex(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function keyPinOf(key: Buffer): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function gcmSeal(key: Buffer, aad: Uint8Array, plaintextJson: string): { iv: string; ciphertext: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintextJson, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: encodeBase64Url(iv),
    ciphertext: encodeBase64Url(Buffer.concat([ct, tag])),
  };
}

function gcmOpen(key: Buffer, aad: Uint8Array, ivB64u: string, ciphertextB64u: string): string {
  const iv = decodeBase64Url(ivB64u);
  const raw = decodeBase64Url(ciphertextB64u);
  if (!iv || !raw || iv.length !== 12 || raw.length < 16) {
    throw new Error('Malformed GCM envelope');
  }
  const ct = raw.subarray(0, raw.length - 16);
  const tag = raw.subarray(raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag));
  return Buffer.concat([decipher.update(Buffer.from(ct)), decipher.final()]).toString('utf8');
}

class InMemoryGitHubCloud {
  repos = new Map<string, StoredRepo>();
  inviteSecrets = new Map<string, { key: Buffer; keyVersion: number; projectId: string; keyPin: string }>();
  memberKeyWraps = new Map<string, Buffer>();
  private nextRepoId = 1;
  private nextUserId = 100;
  private commitSeq = 0;

  repoKey(owner: string, repo: string): string {
    return `${owner}/${repo}`;
  }

  private recordCommit(repo: StoredRepo, authorLogin: string, message: string, changedPath: string): string {
    this.commitSeq += 1;
    const sha = sha1Hex(`${repo.owner}/${repo.repo}#${this.commitSeq}:${message}`).padEnd(40, '0');
    const treeSha = sha1Hex(JSON.stringify([...repo.files.entries()].sort()));
    const snapshot = new Map<string, { sha: string; content: string }>();
    for (const [k, v] of repo.files) snapshot.set(k, { ...v });
    repo.commits.unshift({
      sha,
      treeSha,
      message,
      authorLogin,
      committedAt: new Date(1_700_000_000_000 + this.commitSeq * 1000).toISOString(),
      changedPath,
      snapshot,
    });
    return sha;
  }

  createActorBridge(login: string): {
    bridge: NetcattyGitHubRepoBridge;
    keyRing: Map<string, Map<number, Buffer>>;
    pins: Map<string, GitHubRepoProjectPin>;
    boxPub: string;
    signPub: string;
    onBeforePut?: (path: string) => void;
    getFileCount: () => number;
    resetGetFileCount: () => void;
  } {
    const userId = this.nextUserId++;
    const keyRing = new Map<string, Map<number, Buffer>>();
    const pins = new Map<string, GitHubRepoProjectPin>();
    const boxPub = encodeBase64Url(crypto.randomBytes(32));
    const signPub = encodeBase64Url(crypto.randomBytes(32));
    const fingerprint = crypto.createHash('sha256').update(signPub).digest('hex').slice(0, 16);
    let getFileCount = 0;

    const handle: {
      bridge: NetcattyGitHubRepoBridge;
      keyRing: Map<string, Map<number, Buffer>>;
      pins: Map<string, GitHubRepoProjectPin>;
      boxPub: string;
      signPub: string;
      onBeforePut?: (path: string) => void;
      getFileCount: () => number;
      resetGetFileCount: () => void;
    } = {
      bridge: null as unknown as NetcattyGitHubRepoBridge,
      keyRing,
      pins,
      boxPub,
      signPub,
      getFileCount: () => getFileCount,
      resetGetFileCount: () => { getFileCount = 0; },
    };

    const normalizedActor = normalizeGitHubLogin(login);

    const getRepoForActor = (owner: string, repoName: string): { repo: StoredRepo; role: GitHubRole } | null => {
      const repo = this.repos.get(this.repoKey(owner, repoName));
      if (!repo) return null;
      const col = repo.collaborators.get(normalizedActor);
      if (!col) return null;
      return { repo, role: col.role };
    };

    const getProjectKey = (projectId: string, keyVersion: number, owner?: string, repoName?: string): Buffer | null => {
      let versions = keyRing.get(projectId);
      const existing = versions?.get(keyVersion);
      if (existing) return existing;
      if (owner && repoName) {
        const unwrapped = this.memberKeyWraps.get(`${owner}/${repoName}::${normalizedActor}::${keyVersion}`);
        if (unwrapped) {
          if (!versions) {
            versions = new Map();
            keyRing.set(projectId, versions);
          }
          versions.set(keyVersion, unwrapped);
          return unwrapped;
        }
      }
      for (const [rk, repo] of this.repos) {
        if (!repo.collaborators.has(normalizedActor)) continue;
        const unwrapped = this.memberKeyWraps.get(`${rk}::${normalizedActor}::${keyVersion}`);
        if (unwrapped) {
          if (!versions) {
            versions = new Map();
            keyRing.set(projectId, versions);
          }
          versions.set(keyVersion, unwrapped);
          return unwrapped;
        }
      }
      return null;
    };

    const latestKeyVersionFor = (projectId: string): number => {
      const versions = keyRing.get(projectId);
      if (!versions || versions.size === 0) return 0;
      return Math.max(...versions.keys());
    };

    const makeMemberRecord = (role: GitHubRole, keyVersion: number): GitHubRepoMemberRecord => ({
      githubLogin: login,
      githubUserId: userId,
      displayName: login,
      role,
      boxPub,
      signPub,
      fingerprint,
      addedAt: Date.now(),
      keyVersion,
    });

    const makeKeyWrapEnvelope = (projectId: string, keyVersion: number, recipientLogin: string): GitHubKeyWrapEnvelope => ({
      v: GITHUB_CRYPTO_VERSION,
      projectId,
      keyVersion,
      recipientLogin: normalizeGitHubLogin(recipientLogin),
      ephemeralPub: encodeBase64Url(crypto.randomBytes(32)),
      alg: GITHUB_KEY_WRAP_ALG,
      iv: encodeBase64Url(crypto.randomBytes(12)),
      ciphertext: encodeBase64Url(crypto.randomBytes(48)),
      signerLogin: login,
      signature: encodeBase64Url(crypto.randomBytes(64)),
      createdAt: Date.now(),
    });

    const bridge: NetcattyGitHubRepoBridge = {
      startDeviceAuth: async () => ({
        ok: true,
        deviceCode: `dev-${login}`,
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        expiresAt: Date.now() + 900_000,
        interval: 5,
        pollId: `poll-${login}`,
      }),
      pollDeviceAuth: async () => ({
        ok: true,
        status: 'authorized',
        account: { id: userId, login, name: login },
      }),
      cancelDeviceAuth: async () => ({ ok: true, cancelled: true }),
      getAuthStatus: async () => ({
        ok: true,
        authenticated: true,
        account: { id: userId, login, name: login },
      }),
      signOut: async () => ({ ok: true, signedOut: true }),

      createPrivateRepo: async ({ name, description }) => {
        const rk = this.repoKey(login, name);
        if (this.repos.has(rk)) {
          return { ok: false, error: { code: 'repo_exists', status: 422, message: 'Repository already exists' } };
        }
        const stored: StoredRepo = {
          id: this.nextRepoId++,
          owner: login,
          repo: name,
          description: description ?? '',
          private: true,
          defaultBranch: 'main',
          collaborators: new Map([[normalizedActor, { id: userId, role: 'admin', pending: false }]]),
          files: new Map(),
          commits: [],
        };
        this.repos.set(rk, stored);
        return {
          ok: true,
          repo: {
            id: stored.id,
            owner: login,
            repo: name,
            fullName: rk,
            private: true,
            defaultBranch: 'main',
            htmlUrl: `https://github.com/${rk}`,
            description: stored.description,
            role: 'admin',
            clowderRole: 'owner',
          },
        };
      },

      ensurePersonalRepo: async ({ repoName, description } = {}) => {
        const name = repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME;
        const rk = this.repoKey(login, name);
        const existing = this.repos.get(rk);
        if (existing) {
          return {
            ok: true,
            created: false,
            repo: {
              id: existing.id,
              owner: existing.owner,
              repo: existing.repo,
              fullName: rk,
              private: true,
              defaultBranch: existing.defaultBranch,
              htmlUrl: `https://github.com/${rk}`,
              role: 'admin',
              clowderRole: 'owner',
            },
          };
        }
        const stored: StoredRepo = {
          id: this.nextRepoId++,
          owner: login,
          repo: name,
          description: description ?? 'Personal Vault',
          private: true,
          defaultBranch: 'main',
          collaborators: new Map([[normalizedActor, { id: userId, role: 'admin', pending: false }]]),
          files: new Map(),
          commits: [],
        };
        this.repos.set(rk, stored);
        return {
          ok: true,
          created: true,
          repo: {
            id: stored.id,
            owner: login,
            repo: name,
            fullName: rk,
            private: true,
            defaultBranch: 'main',
            htmlUrl: `https://github.com/${rk}`,
            role: 'admin',
            clowderRole: 'owner',
          },
        };
      },

      listRepos: async () => {
        const repos = [];
        for (const repo of this.repos.values()) {
          const col = repo.collaborators.get(normalizedActor);
          if (!col) continue;
          repos.push({
            id: repo.id,
            owner: repo.owner,
            repo: repo.repo,
            fullName: `${repo.owner}/${repo.repo}`,
            private: repo.private,
            defaultBranch: repo.defaultBranch,
            htmlUrl: `https://github.com/${repo.owner}/${repo.repo}`,
            role: col.role,
            clowderRole: githubRoleToClowderRole(col.role),
          });
        }
        return { ok: true, repos };
      },

      getRepoInfo: async ({ owner, repo }) => {
        const access = getRepoForActor(owner, repo);
        if (!access) {
          return { ok: false, error: { code: 'not_found', status: 404, message: 'Repository not found or access revoked' } };
        }
        return {
          ok: true,
          repo: {
            id: access.repo.id,
            owner: access.repo.owner,
            repo: access.repo.repo,
            fullName: `${owner}/${repo}`,
            private: access.repo.private,
            defaultBranch: access.repo.defaultBranch,
            htmlUrl: `https://github.com/${owner}/${repo}`,
            role: access.role,
            clowderRole: githubRoleToClowderRole(access.role),
          },
        };
      },

      getTree: async ({ owner, repo, branch }) => {
        const access = getRepoForActor(owner, repo);
        if (!access) return { ok: false, error: { code: 'not_found', status: 404, message: 'No access' } };
        const entries: GitHubRepoTreeEntry[] = [];
        for (const [path, f] of access.repo.files) {
          entries.push({ path, sha: f.sha, type: 'blob', mode: '100644', size: f.content.length });
        }
        return {
          ok: true,
          commitSha: access.repo.commits[0]?.sha ?? '',
          treeSha: sha1Hex(JSON.stringify([...access.repo.files.entries()].sort())),
          branch: branch ?? access.repo.defaultBranch,
          truncated: false,
          entries,
        };
      },

      getFile: async ({ owner, repo, path }) => {
        getFileCount += 1;
        const access = getRepoForActor(owner, repo);
        if (!access) return { ok: false, error: { code: 'not_found', status: 404, message: 'No access' } };
        const file = access.repo.files.get(path);
        if (!file) return { ok: true, exists: false, path };
        return { ok: true, exists: true, path, sha: file.sha, content: file.content, encoding: 'utf8', size: file.content.length };
      },

      putFile: async ({ owner, repo, path, content, message, sha }) => {
        if (handle.onBeforePut) {
          const cb = handle.onBeforePut;
          handle.onBeforePut = undefined;
          cb(path);
        }
        const access = getRepoForActor(owner, repo);
        if (!access) return { ok: false, error: { code: 'not_found', status: 404, message: 'No access' } };
        if (access.role === 'read') {
          return { ok: false, error: { code: 'read_only_forbidden', status: 403, message: 'Viewer cannot write' } };
        }
        const existing = access.repo.files.get(path);
        if (existing && sha !== existing.sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch' } };
        }
        if (!existing && sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'File does not exist for given sha' } };
        }
        const nextSha = sha1Hex(content);
        access.repo.files.set(path, { sha: nextSha, content });
        const commitSha = this.recordCommit(access.repo, login, message, path);
        return { ok: true, path, sha: nextSha, commitSha };
      },

      deleteFile: async ({ owner, repo, path, message, sha }) => {
        const access = getRepoForActor(owner, repo);
        if (!access) return { ok: false, error: { code: 'not_found', status: 404, message: 'No access' } };
        if (access.role === 'read') {
          return { ok: false, error: { code: 'read_only_forbidden', status: 403, message: 'Viewer cannot delete' } };
        }
        const existing = access.repo.files.get(path);
        if (!existing) return { ok: false, error: { code: 'not_found', status: 404, message: 'Not found' } };
        if (existing.sha !== sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch on delete' } };
        }
        access.repo.files.delete(path);
        const commitSha = this.recordCommit(access.repo, login, message, path);
        return { ok: true, path, commitSha };
      },

      listCommits: async ({ owner, repo, path, limit }) => {
        const access = getRepoForActor(owner, repo);
        if (!access) return { ok: false, error: { code: 'not_found', status: 404, message: 'No access' } };
        const filtered = path
          ? access.repo.commits.filter((c) => c.changedPath === path)
          : access.repo.commits;
        const commits: GitHubRepoCommitSummary[] = filtered.slice(0, limit ?? 50).map((c) => ({
          sha: c.sha,
          message: c.message,
          authorLogin: c.authorLogin,
          authorName: c.authorLogin,
          committedAt: c.committedAt,
          parents: [],
        }));
        return { ok: true, commits };
      },

      getCommitSnapshot: async ({ owner, repo, sha, pathPrefix }) => {
        const access = getRepoForActor(owner, repo);
        if (!access) return { ok: false, error: { code: 'not_found', status: 404, message: 'No access' } };
        const commit = access.repo.commits.find((c) => c.sha === sha);
        if (!commit) return { ok: false, error: { code: 'not_found', status: 404, message: 'Commit not found' } };
        const files = [];
        for (const [path, f] of commit.snapshot) {
          if (pathPrefix && !path.startsWith(pathPrefix)) continue;
          files.push({ path, sha: f.sha, content: f.content });
        }
        return { ok: true, sha: commit.sha, committedAt: commit.committedAt, files };
      },

      listCollaborators: async ({ owner, repo }) => {
        const access = getRepoForActor(owner, repo);
        if (!access) return { ok: false, error: { code: 'not_found', status: 404, message: 'No access' } };
        const collaborators = [...access.repo.collaborators.entries()].map(([colLogin, info]) => ({
          id: info.id,
          login: colLogin,
          role: info.role,
          clowderRole: githubRoleToClowderRole(info.role),
        }));
        return { ok: true, collaborators, pendingInvitations: [] };
      },

      setCollaboratorRole: async ({ owner, repo, username, role }) => {
        const access = getRepoForActor(owner, repo);
        if (!access || access.role !== 'admin') {
          return { ok: false, error: { code: 'forbidden', status: 403, message: 'Admin required' } };
        }
        const norm = normalizeGitHubLogin(username);
        const prev = access.repo.collaborators.get(norm);
        access.repo.collaborators.set(norm, { id: prev?.id ?? this.nextUserId++, role, pending: false });
        return { ok: true, invited: !prev, role };
      },

      removeCollaborator: async ({ owner, repo, username }) => {
        const access = getRepoForActor(owner, repo);
        if (!access || access.role !== 'admin') {
          return { ok: false, error: { code: 'forbidden', status: 403, message: 'Admin required' } };
        }
        access.repo.collaborators.delete(normalizeGitHubLogin(username));
        return { ok: true, removed: true };
      },

      initProjectKey: async ({ projectId, owner, repo }) => {
        const key = crypto.randomBytes(32);
        let versions = keyRing.get(projectId);
        if (!versions) {
          versions = new Map();
          keyRing.set(projectId, versions);
        }
        versions.set(1, key);
        this.memberKeyWraps.set(`${owner}/${repo}::${normalizedActor}::1`, key);
        return {
          ok: true,
          keyVersion: 1,
          keyPin: keyPinOf(key),
          memberRecord: makeMemberRecord('admin', 1),
          keyWrap: makeKeyWrapEnvelope(projectId, 1, login),
        };
      },

      encryptItem: async ({ projectId, itemId, revision, keyVersion, plaintext, updatedBy, updatedAt, isTombstone }) => {
        const kv = keyVersion ?? Math.max(1, latestKeyVersionFor(projectId));
        const key = getProjectKey(projectId, kv);
        if (!key) return { ok: false, error: { code: 'key_missing', message: `Missing key v${kv}` } };
        const ts = updatedAt ?? Date.now();
        if (isTombstone) {
          const aad = buildGitHubTombstoneAad({ projectId, itemId, revision, keyVersion: kv });
          const sealed = gcmSeal(key, aad, JSON.stringify(plaintext));
          const envelope: TombstoneEnvelope = {
            v: GITHUB_CRYPTO_VERSION,
            projectId,
            itemId,
            kind: plaintext.kind,
            revision,
            keyVersion: kv,
            alg: GITHUB_AEAD_ALG,
            iv: sealed.iv,
            ciphertext: sealed.ciphertext,
            deletedBy: updatedBy,
            deletedAt: ts,
          };
          return { ok: true, envelope, keyVersion: kv };
        }
        const aad = buildGitHubItemAad({ projectId, itemId, revision, keyVersion: kv });
        const sealed = gcmSeal(key, aad, JSON.stringify(plaintext));
        const envelope: ItemEnvelope = {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          itemId,
          kind: plaintext.kind,
          revision,
          keyVersion: kv,
          alg: GITHUB_AEAD_ALG,
          iv: sealed.iv,
          ciphertext: sealed.ciphertext,
          updatedBy,
          updatedAt: ts,
        };
        assert.equal(validateItemEnvelope(envelope), true);
        return { ok: true, envelope, keyVersion: kv };
      },

      decryptItem: async ({ projectId, envelope, isTombstone }) => {
        const key = getProjectKey(projectId, envelope.keyVersion);
        if (!key) {
          return { ok: false, error: { code: 'key_missing', message: `No key for v${envelope.keyVersion}` } };
        }
        const aad = isTombstone
          ? buildGitHubTombstoneAad({ projectId, itemId: envelope.itemId, revision: envelope.revision, keyVersion: envelope.keyVersion })
          : buildGitHubItemAad({ projectId, itemId: envelope.itemId, revision: envelope.revision, keyVersion: envelope.keyVersion });
        try {
          const plaintext = JSON.parse(gcmOpen(key, aad, envelope.iv, envelope.ciphertext)) as ItemPlaintext | TombstonePlaintext;
          if (!isTombstone) assert.equal(validateItemPlaintext(plaintext), true);
          return { ok: true, plaintext, keyVersion: envelope.keyVersion };
        } catch {
          return { ok: false, error: { code: 'decrypt_failed', message: 'AES-GCM authentication failed' } };
        }
      },

      encryptMeta: async ({ projectId, keyVersion, meta, updatedBy, updatedAt }) => {
        const kv = keyVersion ?? meta.keyVersion;
        const key = getProjectKey(projectId, kv);
        if (!key) return { ok: false, error: { code: 'key_missing', message: `Missing key v${kv}` } };
        const aad = buildGitHubMetaAad({ projectId, keyVersion: kv });
        const sealed = gcmSeal(key, aad, JSON.stringify(meta));
        const envelope: MetaEnvelope = {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          keyVersion: kv,
          alg: GITHUB_AEAD_ALG,
          iv: sealed.iv,
          ciphertext: sealed.ciphertext,
          updatedBy,
          updatedAt: updatedAt ?? meta.updatedAt,
        };
        assert.equal(validateMetaEnvelope(envelope), true);
        return { ok: true, envelope, keyVersion: kv };
      },

      decryptMeta: async ({ projectId, envelope }) => {
        const key = getProjectKey(projectId, envelope.keyVersion);
        if (!key) return { ok: false, error: { code: 'key_missing', message: `Missing key v${envelope.keyVersion}` } };
        const aad = buildGitHubMetaAad({ projectId, keyVersion: envelope.keyVersion });
        try {
          const meta = JSON.parse(gcmOpen(key, aad, envelope.iv, envelope.ciphertext)) as MetaPayload;
          return { ok: true, meta, keyVersion: envelope.keyVersion };
        } catch {
          return { ok: false, error: { code: 'decrypt_failed', message: 'Meta AES-GCM auth failed' } };
        }
      },

      createInvite: async ({ owner, repo, projectId, role, invitedLogin }) => {
        const kv = Math.max(1, latestKeyVersionFor(projectId));
        const key = getProjectKey(projectId, kv, owner, repo);
        if (!key) return { ok: false, error: { code: 'key_missing', message: 'Project key missing' } };
        const inviteSecret = encodeBase64Url(crypto.randomBytes(24));
        const kp = keyPinOf(key);
        this.inviteSecrets.set(inviteSecret, { key, keyVersion: kv, projectId, keyPin: kp });
        const payload = {
          owner,
          repo,
          projectId,
          keyVersion: kv,
          inviteSecret,
          role,
          ...(invitedLogin ? { invitedLogin } : {}),
        };
        const inviteCode = encodeGitHubInviteCode(payload);
        return { ok: true, inviteCode, payload, keyVersion: kv };
      },

      acceptInvite: async ({ inviteCode }) => {
        const decoded = decodeGitHubInviteCode(inviteCode);
        if (decoded.ok === false) {
          return { ok: false, error: { code: 'invalid_invite', message: decoded.message } };
        }
        const secretEntry = this.inviteSecrets.get(decoded.payload.inviteSecret);
        if (!secretEntry || secretEntry.projectId !== decoded.payload.projectId) {
          return { ok: false, error: { code: 'invalid_invite', message: 'Unknown invite secret' } };
        }
        let versions = keyRing.get(decoded.payload.projectId);
        if (!versions) {
          versions = new Map();
          keyRing.set(decoded.payload.projectId, versions);
        }
        versions.set(secretEntry.keyVersion, secretEntry.key);
        return {
          ok: true,
          projectId: decoded.payload.projectId,
          owner: decoded.payload.owner,
          repo: decoded.payload.repo,
          role: decoded.payload.role,
          keyVersion: secretEntry.keyVersion,
          keyPin: secretEntry.keyPin,
          memberRecord: makeMemberRecord(decoded.payload.role, secretEntry.keyVersion),
        };
      },

      rotateProjectKey: async ({ projectId, owner, repo, recipients, removedLogin }) => {
        const prevKv = Math.max(1, latestKeyVersionFor(projectId));
        const nextKv = prevKv + 1;
        const newKey = crypto.randomBytes(32);
        const nextPin = keyPinOf(newKey);
        let versions = keyRing.get(projectId);
        if (!versions) {
          versions = new Map();
          keyRing.set(projectId, versions);
        }
        versions.set(nextKv, newKey);

        const normRemoved = removedLogin ? normalizeGitHubLogin(removedLogin) : '';
        const keyWraps: Record<string, GitHubKeyWrapEnvelope> = {};
        const owners: Array<{ githubLogin: string; signPub: string }> = [];

        for (const recipient of recipients) {
          const normRec = normalizeGitHubLogin(recipient.githubLogin);
          if (normRec === normRemoved) continue;
          this.memberKeyWraps.set(`${owner}/${repo}::${normRec}::${nextKv}`, newKey);
          keyWraps[normRec] = makeKeyWrapEnvelope(projectId, nextKv, normRec);
          if (recipient.role === 'admin') {
            owners.push({ githubLogin: recipient.githubLogin, signPub: recipient.signPub || signPub });
          }
        }

        return {
          ok: true,
          keyVersion: nextKv,
          previousKeyVersion: prevKv,
          keyPin: nextPin,
          keyWraps,
          owners,
        };
      },

      getPins: async ({ projectId }) => ({
        ok: true,
        pin: pins.get(projectId) ?? null,
      }),

      verifyPin: async ({ projectId, keyVersion, keyPin, owner, repo }) => {
        const existing = pins.get(projectId);
        if (existing) {
          if (keyVersion < existing.keyVersion) {
            return {
              ok: true,
              status: 'project_key_rollback',
              pinnedKeyVersion: existing.keyVersion,
              reason: 'Key rollback rejected by pin store',
            };
          }
          if (keyVersion === existing.keyVersion && keyPin && existing.keyPin && keyPin !== existing.keyPin) {
            return {
              ok: true,
              status: 'project_key_changed',
              pinnedKeyVersion: existing.keyVersion,
              pinnedKeyPin: existing.keyPin,
              reason: 'Key pin mismatch for same keyVersion',
            };
          }
          if ((owner && existing.owner !== owner) || (repo && existing.repo !== repo)) {
            return { ok: true, status: 'repo_mismatch', reason: 'Repository binding mismatch' };
          }
        }
        pins.set(projectId, {
          projectId,
          owner: owner ?? existing?.owner ?? '',
          repo: repo ?? existing?.repo ?? '',
          keyVersion,
          keyPin: keyPin ?? existing?.keyPin ?? '',
          owners: existing?.owners ?? [],
          memberFingerprints: existing?.memberFingerprints ?? {},
          updatedAt: Date.now(),
        });
        return {
          ok: true,
          status: existing ? 'verified' : 'unpinned',
          pinnedKeyVersion: keyVersion,
        };
      },

      getDevicePublicKeys: async () => ({ ok: true, boxPub, signPub, fingerprint }),
    };

    handle.bridge = bridge;
    return handle;
  }
}

function makeActorManager(bridge: NetcattyGitHubRepoBridge) {
  return new GitHubRepoManager({
    adapter: new GitHubRepoAdapter(bridge),
    createCacheStore: () => createMemoryGitHubSyncCacheStore(),
    createConflictStore: () => createMemoryGitHubConflictStore(),
    noteLastSync: () => {},
  });
}

const host = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: `Host ${id}`,
  hostname: `${id}.prod.internal`,
  port: 22,
  username: 'ubuntu',
  password: 'secret-password',
  group: 'Prod',
  tags: [],
  os: 'linux',
  ...extra,
}) as NonNullable<GitHubSyncVaultPayload['hosts']>[number];

const note = (id: string, title: string, content = 'secret runbook') => ({
  id,
  title,
  content,
  group: 'Prod',
  updatedAt: 1000,
}) as unknown as NonNullable<GitHubSyncVaultPayload['notes']>[number];

const sshKey = (id: string, label: string) => ({
  id,
  label,
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
  publicKey: 'ssh-ed25519 AAAA...',
}) as unknown as NonNullable<GitHubSyncVaultPayload['keys']>[number];

// ---------------------------------------------------------------------------
// Multi-Actor End-to-End Integration Tests
// ---------------------------------------------------------------------------

test('Multi-actor E2E: 1-click create -> invite -> concurrent edits -> CAS 409 merge & conflict -> viewer 403 -> member removal + key rotation -> history restore', async () => {
  const cloud = new InMemoryGitHubCloud();
  const aliceActor = cloud.createActorBridge('alice');
  const bobActor = cloud.createActorBridge('bob');
  const carolActor = cloud.createActorBridge('carol');

  const aliceMgr = makeActorManager(aliceActor.bridge);
  const bobMgr = makeActorManager(bobActor.bridge);
  const carolMgr = makeActorManager(carolActor.bridge);

  // =========================================================================
  // 1. Leader (Alice) 1-click creates private team repo with initial items
  // =========================================================================
  let aliceVault: GitHubSyncVaultPayload = {
    teamGroupPath: 'Prod',
    hosts: [host('h1', { label: 'API-1' }), host('h2', { label: 'DB-1' })],
    keys: [sshKey('k1', 'Prod Deploy Key')],
    notes: [note('n1', 'Incident Runbook')],
    settings: {
      ai: {
        providers: [{ id: 'anthropic', apiKey: 'sk-ant-DO-NOT-LEAK' }],
        commandBlocklist: ['rm -rf /'],
        quickMessages: [{ id: 'qm1', label: 'Uptime', prompt: 'uptime' }],
      },
    },
  };

  const created = await aliceMgr.createGitHubProject({
    name: 'Prod Infra',
    groupPath: 'Prod',
    initialPayload: aliceVault,
  });
  let aliceProject: GitHubProjectRecord = created.project;

  assert.equal(isValidGitHubProjectRecord(aliceProject), true);
  assert.equal(created.repo.private, true);
  assert.equal(created.repo.repo, 'clowder-prod-infra');
  assert.equal(aliceProject.role, 'admin');
  assert.equal(aliceProject.keyVersion, 1);
  assert.ok(created.syncResult && created.syncResult.stats.pushedItems >= 5);

  // Verify GitHub repo stores ONLY ciphertext (zero plaintext secrets or AI API keys!)
  const storedRepo = cloud.repos.get('alice/clowder-prod-infra')!;
  for (const [path, file] of storedRepo.files) {
    if (path.endsWith('.enc')) {
      assert.equal(file.content.includes('secret-password'), false, `${path} must not leak plaintext password`);
      assert.equal(file.content.includes('sk-ant-DO-NOT-LEAK'), false, `${path} must not leak AI API key`);
      assert.equal(file.content.includes('API-1'), false, `${path} must not leak plaintext host label`);
    }
  }

  // =========================================================================
  // 2. Alice invites Bob (Editor/write) & Carol (Viewer/read); both join & verify pin
  // =========================================================================
  const inviteBob = await aliceMgr.manageMembers(aliceProject, { type: 'add', username: 'bob', role: 'write' });
  assert.equal(inviteBob.action, 'add');
  assert.ok(inviteBob.inviteCode.startsWith('clowder:gh:1:'));

  const inviteCarol = await aliceMgr.manageMembers(aliceProject, { type: 'add', username: 'carol', role: 'read' });
  assert.equal(inviteCarol.action, 'add');

  let bobVault: GitHubSyncVaultPayload = { teamGroupPath: 'Prod', hosts: [] };
  const bobJoined = await bobMgr.joinGitHubProjectByInvite({
    inviteCode: inviteBob.inviteCode,
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });
  let bobProject = bobJoined.project;
  assert.equal(isValidGitHubProjectRecord(bobProject), true);
  assert.equal(bobJoined.role, 'write');
  assert.equal(bobJoined.clowderRole, 'editor');
  assert.equal(bobVault.hosts?.length, 2);
  assert.equal(bobVault.keys?.length, 1);
  assert.equal(bobVault.notes?.length, 1);
  assert.deepEqual(bobVault.settings?.ai?.commandBlocklist, ['rm -rf /']);
  assert.equal(bobActor.pins.get(aliceProject.uid)?.keyVersion, 1);

  let carolVault: GitHubSyncVaultPayload = { teamGroupPath: 'Prod', hosts: [] };
  const carolJoined = await carolMgr.joinGitHubProjectByInvite({
    inviteCode: inviteCarol.inviteCode,
    localPayload: carolVault,
    applyPayload: (p) => { carolVault = p; },
  });
  const carolProject = carolJoined.project;
  assert.equal(carolJoined.role, 'read');
  assert.equal(carolJoined.clowderRole, 'viewer');
  assert.equal(carolVault.hosts?.length, 2);

  // =========================================================================
  // 3. Concurrent edits on DIFFERENT items -> ZERO conflicts + incremental pull
  // =========================================================================
  aliceVault = {
    ...aliceVault,
    hosts: [...(aliceVault.hosts ?? []), host('h3', { label: 'Cache-1' })],
  };
  bobVault = {
    ...bobVault,
    hosts: (bobVault.hosts ?? []).map((h) => (h.id === 'h2' ? { ...h, port: 5432 } : h)),
  };

  const alicePushDiff = await aliceMgr.syncGitHubProject(aliceProject, {
    localPayload: aliceVault,
    applyPayload: (p) => { aliceVault = p; },
  });
  assert.equal(alicePushDiff.conflicts.length, 0);
  assert.equal(alicePushDiff.stats.pushedItems, 1);

  bobActor.resetGetFileCount();
  const bobSyncDiff = await bobMgr.syncGitHubProject(bobProject, {
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(bobSyncDiff.conflicts.length, 0);
  assert.equal(bobSyncDiff.stats.downloadedItems, 1, 'Bob downloads ONLY newly added h3');
  assert.equal(bobSyncDiff.stats.pushedItems, 1, 'Bob pushes ONLY modified h2');
  assert.equal(bobVault.hosts?.length, 3);

  aliceActor.resetGetFileCount();
  const alicePullDiff = await aliceMgr.syncGitHubProject(aliceProject, {
    localPayload: aliceVault,
    applyPayload: (p) => { aliceVault = p; },
  });
  assert.equal(alicePullDiff.stats.downloadedItems, 1);
  assert.equal(aliceVault.hosts?.find((h) => h.id === 'h2')?.port, 5432);

  // =========================================================================
  // 4. Concurrent edits on SAME item (h1):
  //    (a) Non-overlapping fields with real CAS 409 -> auto-merge!
  //    (b) Same field ('label') -> conflict detection + keep-local resolution!
  // =========================================================================
  const commitsBeforeEdit = await aliceMgr.listHistory(aliceProject, { itemId: encodeGitHubItemId('hosts', 'h1') });
  const originalH1CommitSha = commitsBeforeEdit[0].sha;

  aliceVault = {
    ...aliceVault,
    hosts: (aliceVault.hosts ?? []).map((h) => (h.id === 'h1' ? { ...h, username: 'sre' } : h)),
  };
  bobVault = {
    ...bobVault,
    hosts: (bobVault.hosts ?? []).map((h) => (h.id === 'h1' ? { ...h, port: 2222 } : h)),
  };

  let aliceRaced = false;
  bobActor.onBeforePut = (path) => {
    if (aliceRaced || path !== githubItemPath(encodeGitHubItemId('hosts', 'h1'))) return;
    aliceRaced = true;
    const h1Key = aliceActor.keyRing.get(aliceProject.uid)!.get(1)!;
    const h1Id = encodeGitHubItemId('hosts', 'h1');
    const pt: ItemPlaintext = {
      v: GITHUB_CRYPTO_VERSION,
      kind: 'hosts',
      entityId: 'h1',
      category: 'hosts',
      data: aliceVault.hosts!.find((h) => h.id === 'h1'),
      updatedBy: 'alice',
      updatedAt: Date.now(),
    };
    const aad = buildGitHubItemAad({ projectId: aliceProject.uid, itemId: h1Id, revision: 2, keyVersion: 1 });
    const sealed = gcmSeal(h1Key, aad, JSON.stringify(pt));
    const env: ItemEnvelope = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: aliceProject.uid,
      itemId: h1Id,
      kind: 'hosts',
      revision: 2,
      keyVersion: 1,
      alg: GITHUB_AEAD_ALG,
      iv: sealed.iv,
      ciphertext: sealed.ciphertext,
      updatedBy: 'alice',
      updatedAt: pt.updatedAt,
    };
    const raw = JSON.stringify(env);
    storedRepo.files.set(path, { sha: sha1Hex(raw), content: raw });
  };

  const bobMergeRes = await bobMgr.syncGitHubProject(bobProject, {
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(bobMergeRes.status, 'merged');
  assert.equal(bobMergeRes.stats.casRetries, 1);
  assert.equal(bobMergeRes.stats.autoMergedItems, 1);
  assert.equal(bobMergeRes.conflicts.length, 0);
  assert.equal(bobVault.hosts?.find((h) => h.id === 'h1')?.username, 'sre');
  assert.equal(bobVault.hosts?.find((h) => h.id === 'h1')?.port, 2222);

  await aliceMgr.syncGitHubProject(aliceProject, {
    localPayload: aliceVault,
    applyPayload: (p) => { aliceVault = p; },
  });
  assert.equal(aliceVault.hosts?.find((h) => h.id === 'h1')?.port, 2222);

  // (b) Same-field conflict on h1.label!
  aliceVault = {
    ...aliceVault,
    hosts: (aliceVault.hosts ?? []).map((h) => (h.id === 'h1' ? { ...h, label: 'API-Alice' } : h)),
  };
  await aliceMgr.syncGitHubProject(aliceProject, { localPayload: aliceVault });

  bobVault = {
    ...bobVault,
    hosts: (bobVault.hosts ?? []).map((h) => (h.id === 'h1' ? { ...h, label: 'API-Bob' } : h)),
  };
  const bobConflictRes = await bobMgr.syncGitHubProject(bobProject, {
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(bobConflictRes.conflicts.length, 1);
  assert.deepEqual(bobConflictRes.conflicts[0].fields, ['label']);
  assert.equal(bobVault.hosts?.find((h) => h.id === 'h1')?.label, 'API-Alice');

  const pendingBob = await bobMgr.getPendingConflicts(bobProject.uid);
  assert.equal(pendingBob.length, 1);

  const resolved = await bobMgr.resolveConflict(bobProject, pendingBob[0], 'keep-local', {
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(resolved.outcome, 'sent');
  assert.equal(bobVault.hosts?.find((h) => h.id === 'h1')?.label, 'API-Bob');
  assert.equal((await bobMgr.getPendingConflicts(bobProject.uid)).length, 0);

  // =========================================================================
  // 5. Viewer (Carol) pulls updates cleanly, blocked from push (ZERO writes + 403 safety)
  // =========================================================================
  const carolStates: GitHubProjectRuntimeState[] = [];
  const unsubCarol = carolMgr.subscribeToStateChanges((s) => carolStates.push(s));
  carolVault = {
    ...carolVault,
    hosts: [...(carolVault.hosts ?? []), host('carol-local', { label: 'Carol Local Only' })],
  };
  const carolSync = await carolMgr.syncGitHubProject(carolProject, {
    localPayload: carolVault,
    applyPayload: (p) => { carolVault = p; },
  });
  unsubCarol();

  assert.equal(carolSync.readOnly, true);
  assert.equal(carolSync.role, 'read');
  assert.equal(carolSync.stats.pushedItems, 0);
  assert.ok(carolSync.blockedLocalChangesCount >= 1);
  assert.equal(carolVault.hosts?.find((h) => h.id === 'h1')?.label, 'API-Bob');
  assert.equal(carolVault.hosts?.some((h) => h.id === 'carol-local'), true);
  assert.equal(storedRepo.files.has(githubItemPath(encodeGitHubItemId('hosts', 'carol-local'))), false);
  assert.equal(carolStates.at(-1)?.syncState, 'READ_ONLY');

  await assert.rejects(
    carolMgr.restoreRevision(carolProject, { commitSha: originalH1CommitSha }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'read_only_forbidden',
  );
  await assert.rejects(
    carolMgr.manageMembers(carolProject, { type: 'remove', username: 'bob' }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'forbidden_role',
  );

  // Mid-round 403 downgrade: Alice demotes Bob to 'read' while Bob pushes with fetchRole: false
  await aliceMgr.manageMembers(aliceProject, { type: 'changeRole', username: 'bob', role: 'read' });
  bobVault = {
    ...bobVault,
    hosts: [...(bobVault.hosts ?? []), host('bob-after-demote')],
  };
  const bobDemotedSync = await bobMgr.syncGitHubProject(bobProject, {
    localPayload: bobVault,
    fetchRole: false,
    onProjectUpdated: (u) => { bobProject = u; },
  });
  assert.equal(bobDemotedSync.readOnly, true);
  assert.equal(bobDemotedSync.role, 'read');
  assert.equal(bobDemotedSync.roleDowngraded, true);
  assert.equal(bobProject.role, 'read');
  assert.equal(storedRepo.files.has(githubItemPath(encodeGitHubItemId('hosts', 'bob-after-demote'))), false);

  // Last-owner guard
  await assert.rejects(
    aliceMgr.manageMembers(aliceProject, { type: 'changeRole', username: 'alice', role: 'write' }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'last_owner',
  );
  await assert.rejects(
    aliceMgr.manageMembers(aliceProject, { type: 'remove', username: 'alice' }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'last_owner',
  );

  // =========================================================================
  // 6. Member Removal (Bob) + AUTOMATIC Key Rotation (v1 -> v2)
  // =========================================================================
  const removedRes = await aliceMgr.manageMembers(aliceProject, { type: 'remove', username: 'bob' });
  assert.equal(removedRes.action, 'remove');
  assert.equal(removedRes.username, 'bob');
  assert.equal(removedRes.newKeyVersion, 2);
  assert.ok(removedRes.reencryptedItemsCount >= 4);
  assert.ok(removedRes.secretsToChange.some((s) => s.id === 'h1'));
  assert.ok(removedRes.secretsToChange.some((s) => s.id === 'k1'));

  aliceProject = { ...aliceProject, keyVersion: removedRes.newKeyVersion };

  // Key wrap exists for remaining members (alice, carol) and NEVER for bob!
  assert.ok(storedRepo.files.has(githubKeyWrapPath('alice')));
  assert.ok(storedRepo.files.has(githubKeyWrapPath('carol')));
  assert.equal(storedRepo.files.has(`${GITHUB_REPO_KEY_WRAPS_DIR}/bob.enc`), false);

  // Alice adds a new secret host h4 encrypted under v2
  aliceVault = {
    ...aliceVault,
    hosts: [...(aliceVault.hosts ?? []), host('h4', { label: 'Post-Rotation-Secret' })],
  };
  await aliceMgr.syncGitHubProject(aliceProject, { localPayload: aliceVault });

  // Carol (remaining viewer) seamlessly unwraps v2 key and pulls h4!
  const carolAfterRot = await carolMgr.syncGitHubProject(carolProject, {
    localPayload: carolVault,
    applyPayload: (p) => { carolVault = p; },
  });
  assert.equal(carolAfterRot.keyVersion, 2);
  assert.equal(carolVault.hosts?.some((h) => h.id === 'h4'), true);

  // Bob is LOCKED OUT at GitHub (404)!
  await assert.rejects(
    bobMgr.syncGitHubProject(bobProject, { localPayload: bobVault }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'not_found',
  );

  // Cryptographic proof: even with raw v2 envelope of h4, Bob's old v1 key CANNOT decrypt it!
  const h4Raw = storedRepo.files.get(githubItemPath(encodeGitHubItemId('hosts', 'h4')))!;
  const h4Envelope = JSON.parse(h4Raw.content) as ItemEnvelope;
  const bobDecryptAttempt = await bobActor.bridge.decryptItem({
    projectId: aliceProject.uid,
    envelope: h4Envelope,
    isTombstone: false,
  });
  assert.equal(bobDecryptAttempt.ok, false);
  const bobOldV1Key = bobActor.keyRing.get(aliceProject.uid)!.get(1)!;
  assert.throws(() => {
    gcmOpen(
      bobOldV1Key,
      buildGitHubItemAad({ projectId: aliceProject.uid, itemId: h4Envelope.itemId, revision: h4Envelope.revision, keyVersion: 2 }),
      h4Envelope.iv,
      h4Envelope.ciphertext,
    );
  });

  // =========================================================================
  // 7. History & Restore Revision (forward-only revision, never rolls back!)
  // =========================================================================
  const history = await aliceMgr.listHistory(aliceProject);
  assert.ok(history.length >= 5);

  const restored = await aliceMgr.restoreRevision(aliceProject, {
    commitSha: originalH1CommitSha,
    itemIds: [encodeGitHubItemId('hosts', 'h1')],
    localPayload: aliceVault,
    applyPayload: (p) => { aliceVault = p; },
  });
  assert.equal(restored.restoredCount, 1);
  assert.equal(aliceVault.hosts?.find((h) => h.id === 'h1')?.label, 'API-1');

  await carolMgr.syncGitHubProject(carolProject, {
    localPayload: carolVault,
    applyPayload: (p) => { carolVault = p; },
  });
  assert.equal(carolVault.hosts?.find((h) => h.id === 'h1')?.label, 'API-1');
});

test('1-click Personal Vault Repo (clowder-personal-vault) syncs across two devices using the same encrypted per-item layout', async () => {
  const cloud = new InMemoryGitHubCloud();
  const device1 = cloud.createActorBridge('alice');
  const device2 = cloud.createActorBridge('alice');

  const mgr1 = makeActorManager(device1.bridge);
  const mgr2 = makeActorManager(device2.bridge);

  let vault1: GitHubSyncVaultPayload = {
    hosts: [host('p-home', { group: 'Personal', label: 'Home NAS' })],
    keys: [sshKey('pk-1', 'My Laptop Key')],
    notes: [note('pn-1', 'Router Config', '192.168.1.1')],
    settings: { theme: 'dark', terminalFontSize: 14 },
  };

  const setup1 = await mgr1.setupPersonalGitHubVault({
    localPayload: vault1,
    applyPayload: (p) => { vault1 = p; },
  });
  assert.equal(setup1.created, true);
  assert.equal(setup1.repo.repo, GITHUB_REPO_PERSONAL_DEFAULT_NAME);
  assert.equal(setup1.repo.private, true);
  assert.equal(setup1.project.isPersonal, true);
  assert.equal(isValidGitHubProjectRecord(setup1.project), true);
  assert.ok(setup1.syncResult && setup1.syncResult.stats.pushedItems >= 4);

  let vault2: GitHubSyncVaultPayload = { hosts: [], keys: [], notes: [] };
  const setup2 = await mgr2.setupPersonalGitHubVault({
    localPayload: vault2,
    applyPayload: (p) => { vault2 = p; },
  });
  assert.equal(setup2.created, false);
  assert.equal(vault2.hosts?.find((h) => h.id === 'p-home')?.label, 'Home NAS');
  assert.equal(vault2.keys?.length, 1);
  assert.equal(vault2.notes?.length, 1);
  assert.equal(vault2.settings?.theme, 'dark');

  vault2 = { ...vault2, hosts: [...(vault2.hosts ?? []), host('p-vps', { group: 'Personal', label: 'My VPS' })] };
  await mgr2.syncPersonalGitHubVault(setup2.project, { localPayload: vault2 });

  device1.resetGetFileCount();
  const pull1 = await mgr1.syncPersonalGitHubVault(setup1.project, {
    localPayload: vault1,
    applyPayload: (p) => { vault1 = p; },
  });
  assert.equal(pull1.stats.downloadedItems, 1);
  assert.equal(device1.getFileCount(), 1);
  assert.equal(vault1.hosts?.length, 2);
  assert.equal(vault1.hosts?.some((h) => h.id === 'p-vps'), true);
});

test('Disabled category in team project never deletes remote items and re-enabling pulls them cleanly', async () => {
  const cloud = new InMemoryGitHubCloud();
  const aliceActor = cloud.createActorBridge('alice');
  const bobActor = cloud.createActorBridge('bob');
  const aliceMgr = makeActorManager(aliceActor.bridge);
  const bobMgr = makeActorManager(bobActor.bridge);

  const created = await aliceMgr.createGitHubProject({
    name: 'Categories Demo',
    groupPath: 'CatDemo',
    initialPayload: {
      teamGroupPath: 'CatDemo',
      hosts: [host('h1', { group: 'CatDemo' })],
      notes: [note('n1', 'Shared Architecture Doc')],
      snippets: [{ id: 's1', name: 'Restart Nginx', command: 'systemctl restart nginx', package: 'CatDemo' } as unknown as NonNullable<GitHubSyncVaultPayload['snippets']>[number]],
    },
  });

  const invite = await aliceMgr.manageMembers(created.project, { type: 'add', username: 'bob', role: 'write' });
  assert.equal(invite.action, 'add');

  let bobVault: GitHubSyncVaultPayload = { teamGroupPath: 'CatDemo', hosts: [], notes: [], snippets: [] };
  const joined = await bobMgr.joinGitHubProjectByInvite({
    inviteCode: invite.inviteCode,
    syncCategories: { notes: false, snippets: false },
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });

  assert.equal(bobVault.hosts?.length, 1);
  assert.equal(bobVault.notes?.length, 0);
  assert.equal(bobVault.snippets?.length, 0);

  const storedRepo = cloud.repos.get('alice/clowder-categories-demo')!;
  assert.ok(storedRepo.files.has(githubItemPath(encodeGitHubItemId('notes', 'n1'))));
  assert.ok(storedRepo.files.has(githubItemPath(encodeGitHubItemId('snippets', 's1'))));

  bobVault = { ...bobVault, hosts: [host('h1', { group: 'CatDemo', label: 'Updated By Bob' })] };
  const bobSync1 = await bobMgr.syncGitHubProject(joined.project, {
    localPayload: bobVault,
    syncCategories: { notes: false, snippets: false },
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(bobSync1.stats.pushedItems, 1);
  assert.equal(bobSync1.stats.pushedTombstones, 0);
  assert.ok(storedRepo.files.has(githubItemPath(encodeGitHubItemId('notes', 'n1'))));
  assert.ok(storedRepo.files.has(githubItemPath(encodeGitHubItemId('snippets', 's1'))));

  const bobSync2 = await bobMgr.syncGitHubProject(joined.project, {
    localPayload: bobVault,
    syncCategories: { notes: true, snippets: false },
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(bobSync2.status, 'pulled');
  assert.equal(bobVault.notes?.length, 1);
  assert.equal(bobVault.notes?.[0].id, 'n1');
  assert.equal(bobVault.snippets?.length, 0);
});

test('TeamSyncButton (cat button) emits syncing -> ok events via notifyCatButton', async () => {
  const cloud = new InMemoryGitHubCloud();
  const aliceActor = cloud.createActorBridge('alice');
  const aliceMgr = makeActorManager(aliceActor.bridge);

  const created = await aliceMgr.createGitHubProject({
    name: 'Cat Button Test',
    groupPath: 'Cat',
    initialPayload: { teamGroupPath: 'Cat', hosts: [host('h1', { group: 'Cat' })] },
  });

  const events: unknown[] = [];
  const target = new EventTarget();
  target.addEventListener('clowder:team-sync-state', (e) => {
    events.push((e as CustomEvent).detail);
  });

  await aliceMgr.syncGitHubProject(created.project, {
    localPayload: { teamGroupPath: 'Cat', hosts: [host('h1', { group: 'Cat' })] },
    notifyCatButton: true,
    catButtonTarget: target,
  });

  assert.deepEqual(events, [{ phase: 'syncing' }, { phase: 'ok' }]);
});

test('All 8 ProjectSyncCategories (including nested groupConfigs paths) sync cleanly, and deleting locally while disabled never tombstones on re-enable', async () => {
  const cloud = new InMemoryGitHubCloud();
  const aliceActor = cloud.createActorBridge('alice');
  const bobActor = cloud.createActorBridge('bob');
  const aliceMgr = makeActorManager(aliceActor.bridge);
  const bobMgr = makeActorManager(bobActor.bridge);

  const fullAlicePayload: GitHubSyncVaultPayload = {
    teamGroupPath: 'Infra',
    customGroups: ['Infra/Prod/EU'],
    hosts: [host('h-eu', { group: 'Infra/Prod/EU' })],
    groupConfigs: [{ path: 'Infra/Prod/EU', username: 'ops', port: 2222 } as unknown as NonNullable<GitHubSyncVaultPayload['groupConfigs']>[number]],
    keys: [sshKey('k-eu', 'EU Key')],
    identities: [{ id: 'id-1', label: 'Ops Identity', username: 'ops' } as unknown as NonNullable<GitHubSyncVaultPayload['identities']>[number]],
    proxyProfiles: [{ id: 'px-1', label: 'Bastion', type: 'socks5', host: '10.0.0.1', port: 1080 } as unknown as NonNullable<GitHubSyncVaultPayload['proxyProfiles']>[number]],
    snippets: [{ id: 'sn-1', name: 'Healthcheck', command: 'curl localhost/health', package: 'Infra/Ops' } as unknown as NonNullable<GitHubSyncVaultPayload['snippets']>[number]],
    snippetPackages: ['Infra/Ops'],
    notes: [note('nt-1', 'EU Runbook')],
    noteGroups: ['Infra/Runbooks'],
    portForwardingRules: [{ id: 'pf-1', label: 'PG Tunnel', hostId: 'h-eu', localPort: 5432, remotePort: 5432 } as unknown as NonNullable<GitHubSyncVaultPayload['portForwardingRules']>[number]],
    knownHosts: [{ id: 'kh-1', hostname: 'h-eu.prod.internal', port: 22, keyType: 'ssh-ed25519', publicKey: 'AAAA' } as unknown as NonNullable<GitHubSyncVaultPayload['knownHosts']>[number]],
    sftpBookmarks: [{ id: 'sb-1', label: 'Logs', path: '/var/log/app', hostId: 'h-eu' } as unknown as NonNullable<GitHubSyncVaultPayload['sftpBookmarks']>[number]],
    settings: {
      ai: {
        providers: [{ id: 'openai', apiKey: 'sk-never-sync' }],
        commandBlocklist: ['mkfs'],
        quickMessages: [{ id: 'q1', label: 'DF', prompt: 'df -h' }],
        hostPermissions: [{ hostId: 'h-eu', mode: 'observer' }],
      },
    },
  };

  const created = await aliceMgr.createGitHubProject({
    name: 'Full 8 Categories',
    groupPath: 'Infra',
    initialPayload: fullAlicePayload,
  });

  const repo = cloud.repos.get('alice/clowder-full-8-categories')!;
  const groupItemId = encodeGitHubItemId('groupConfigs', 'Infra/Prod/EU');
  assert.equal(groupItemId.includes('/'), false);
  assert.ok(repo.files.has(githubItemPath(groupItemId)));

  const invite = await aliceMgr.manageMembers(created.project, { type: 'add', username: 'bob', role: 'write' });
  assert.equal(invite.action, 'add');

  let bobVault: GitHubSyncVaultPayload = { teamGroupPath: 'Infra', hosts: [] };
  const joined = await bobMgr.joinGitHubProjectByInvite({
    inviteCode: invite.inviteCode,
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });

  assert.equal(bobVault.hosts?.length, 1);
  assert.equal(bobVault.groupConfigs?.[0]?.path, 'Infra/Prod/EU');
  assert.equal(bobVault.keys?.length, 1);
  assert.equal(bobVault.identities?.length, 1);
  assert.equal(bobVault.proxyProfiles?.length, 1);
  assert.equal(bobVault.snippets?.length, 1);
  assert.deepEqual(bobVault.snippetPackages, ['Infra/Ops']);
  assert.equal(bobVault.notes?.length, 1);
  assert.deepEqual(bobVault.noteGroups, ['Infra/Runbooks']);
  assert.equal(bobVault.portForwardingRules?.length, 1);
  assert.equal(bobVault.knownHosts?.length, 1);
  assert.equal(bobVault.sftpBookmarks?.length, 1);
  assert.deepEqual(bobVault.settings?.ai?.commandBlocklist, ['mkfs']);

  // Bob disables notes, deletes nt-1 locally, syncs, then re-enables -> safe union pulls nt-1 back!
  bobVault = { ...bobVault, notes: [] };
  await bobMgr.syncGitHubProject(joined.project, {
    localPayload: bobVault,
    syncCategories: { notes: false },
    applyPayload: (p) => { bobVault = p; },
  });
  assert.ok(repo.files.has(githubItemPath(encodeGitHubItemId('notes', 'nt-1'))));

  const reenabled = await bobMgr.syncGitHubProject(joined.project, {
    localPayload: bobVault,
    syncCategories: { notes: true },
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(reenabled.stats.pushedTombstones, 0);
  assert.equal(bobVault.notes?.length, 1);
  assert.equal(bobVault.notes?.[0].id, 'nt-1');
});

test('resolveConflict handles remote-delete-local-edit (keep-local resurrects, keep-remote deletes) and DL-4 remote-moved check', async () => {
  const cloud = new InMemoryGitHubCloud();
  const aliceActor = cloud.createActorBridge('alice');
  const bobActor = cloud.createActorBridge('bob');
  const aliceMgr = makeActorManager(aliceActor.bridge);
  const bobMgr = makeActorManager(bobActor.bridge);

  let aliceVault: GitHubSyncVaultPayload = {
    teamGroupPath: 'Ops',
    hosts: [host('h1', { group: 'Ops', label: 'H1' }), host('h2', { group: 'Ops', label: 'H2' }), host('h3', { group: 'Ops', label: 'H3' })],
  };
  const created = await aliceMgr.createGitHubProject({
    name: 'Conflict Res',
    groupPath: 'Ops',
    initialPayload: aliceVault,
  });

  const invite = await aliceMgr.manageMembers(created.project, { type: 'add', username: 'bob', role: 'write' });
  assert.equal(invite.action, 'add');

  let bobVault: GitHubSyncVaultPayload = { teamGroupPath: 'Ops', hosts: [] };
  const joined = await bobMgr.joinGitHubProjectByInvite({
    inviteCode: invite.inviteCode,
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });

  aliceVault = {
    teamGroupPath: 'Ops',
    hosts: [host('h3', { group: 'Ops', label: 'Alice-v2' })],
  };
  await aliceMgr.syncGitHubProject(created.project, { localPayload: aliceVault, overrideShrink: true });

  bobVault = {
    teamGroupPath: 'Ops',
    hosts: [
      host('h1', { group: 'Ops', label: 'Bob-Kept-H1' }),
      host('h2', { group: 'Ops', label: 'Bob-Drop-H2' }),
      host('h3', { group: 'Ops', label: 'Bob-Clash-H3' }),
    ],
  };
  await bobMgr.syncGitHubProject(joined.project, {
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });

  const pending = await bobMgr.getPendingConflicts(joined.project.uid);
  assert.equal(pending.length, 3);

  const cH1 = pending.find((c) => c.key === 'h1')!;
  const cH2 = pending.find((c) => c.key === 'h2')!;
  const cH3 = pending.find((c) => c.key === 'h3')!;

  const resH1 = await bobMgr.resolveConflict(joined.project, cH1, 'keep-local');
  assert.equal(resH1.outcome, 'sent');
  await aliceMgr.syncGitHubProject(created.project, {
    localPayload: aliceVault,
    applyPayload: (p) => { aliceVault = p; },
  });
  assert.equal(aliceVault.hosts?.find((h) => h.id === 'h1')?.label, 'Bob-Kept-H1');

  const resH2 = await bobMgr.resolveConflict(joined.project, cH2, 'keep-remote', {
    localPayload: bobVault,
    applyPayload: (p) => { bobVault = p; },
  });
  assert.equal(resH2.outcome, 'accepted_remote');
  assert.equal(bobVault.hosts?.some((h) => h.id === 'h2'), false);

  aliceVault = {
    ...aliceVault,
    hosts: (aliceVault.hosts ?? []).map((h) => (h.id === 'h3' ? { ...h, label: 'Alice-v3' } : h)),
  };
  await aliceMgr.syncGitHubProject(created.project, { localPayload: aliceVault });

  const resH3 = await bobMgr.resolveConflict(joined.project, cH3, 'keep-local');
  assert.equal(resH3.outcome, 'changed');
  assert.equal((resH3.latestRemote as { label: string }).label, 'Alice-v3');
});

test('concurrent syncGitHubProject calls on the same project serialize safely without double-pushing', async () => {
  const cloud = new InMemoryGitHubCloud();
  const aliceActor = cloud.createActorBridge('alice');
  const aliceMgr = makeActorManager(aliceActor.bridge);

  const created = await aliceMgr.createGitHubProject({
    name: 'Mutex Test',
    groupPath: 'M',
    initialPayload: { teamGroupPath: 'M', hosts: [host('h1', { group: 'M' })] },
  });

  const updatedPayload: GitHubSyncVaultPayload = {
    teamGroupPath: 'M',
    hosts: [host('h1', { group: 'M' }), host('h2', { group: 'M' })],
  };

  const [r1, r2] = await Promise.all([
    aliceMgr.syncGitHubProject(created.project, { localPayload: updatedPayload }),
    aliceMgr.syncGitHubProject(created.project, { localPayload: updatedPayload }),
  ]);

  assert.equal(r1.stats.pushedItems + r2.stats.pushedItems, 1);
});

test('real crypto.cjs + pins.cjs + cryptoSession.cjs: manageMembers(remove) survives 409 v1 retry & cold-cache readMeta, then enforces v2 pin rollback; changeRole admin updates cryptographic owners', async (t) => {
  const require = createRequire(import.meta.url);
  const cryptoMod = require('../../../electron/bridges/githubRepo/crypto.cjs');
  const { createGitHubPinStore } = require('../../../electron/bridges/githubRepo/pins.cjs');
  const { createCryptoSession } = require('../../../electron/bridges/githubRepo/cryptoSession.cjs');

  const cloud = new InMemoryGitHubCloud();
  const makeFakeSafeStorage = () => ({
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('enc:')) throw new Error('corrupt');
      return Buffer.from(s.slice(4), 'base64').toString('utf8');
    },
  });

  const makeRealActorBridge = (login: string, actorId: number) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `clowder-real-mgr-${login}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const baseActor = cloud.createActorBridge(login);
    const pinsStore = createGitHubPinStore({ dir });
    const apiAdapter = {
      getFile: async (owner: string, repo: string, filePath: string, ref?: string) => {
        const res = await baseActor.bridge.getFile({ owner, repo, path: filePath, ref });
        if (res.ok === false) throw Object.assign(new Error(res.error.message || res.error.code), { code: res.error.code });
        return res;
      },
      putFile: async (owner: string, repo: string, filePath: string, content: string, message: string, sha?: string, opts?: { branch?: string }) => {
        const res = await baseActor.bridge.putFile({ owner, repo, path: filePath, content, message, sha, branch: opts?.branch });
        if (res.ok === false) throw Object.assign(new Error(res.error.message || res.error.code), { code: res.error.code });
        return res;
      },
    };
    const session = createCryptoSession({
      dir,
      safeStorage: makeFakeSafeStorage(),
      pinsStore,
      apiClient: apiAdapter,
      getAccount: () => ({ id: actorId, login, name: login }),
      cryptoMod,
    });
    const wrap = <T extends object>(fn: () => Promise<T> | T) =>
      Promise.resolve()
        .then(fn)
        .then((res) => ({ ok: true as const, ...res }))
        .catch((err: unknown) => ({
          ok: false as const,
          error: {
            code: (err as { code?: string })?.code ?? 'unknown',
            message: err instanceof Error ? err.message : String(err),
          },
        }));

    const bridge: NetcattyGitHubRepoBridge = {
      ...baseActor.bridge,
      getDevicePublicKeys: () => wrap(() => session.getDevicePublicKeys()),
      initProjectKey: (input) => wrap(() => session.initProjectKey(input)),
      encryptItem: (input) => wrap(() => session.encryptItem(input)),
      decryptItem: (input) => wrap(() => session.decryptItem(input)),
      encryptMeta: (input) => wrap(() => session.encryptMeta(input)),
      decryptMeta: (input) => wrap(() => session.decryptMeta(input)),
      createInvite: (input) => wrap(() => session.createInvite(input)),
      acceptInvite: (input) => wrap(() => session.acceptInvite(input)),
      rotateProjectKey: (input) => wrap(() => session.rotateProjectKey(input)),
      getPins: ({ projectId }) => wrap(() => ({ pin: session.getPin(projectId) })),
      verifyPin: (input) => wrap(() => session.verifyPin(input)),
    };
    return { bridge, baseActor, pinsStore, session };
  };

  const alice = makeRealActorBridge('alice', 1);
  const bob = makeRealActorBridge('bob', 2);
  const carol = makeRealActorBridge('carol', 3);

  const aliceMgr = makeActorManager(alice.bridge);
  const bobMgr = makeActorManager(bob.bridge);
  const carolMgr = makeActorManager(carol.bridge);

  // 1. Alice creates project; Bob (write) and Carol (read) join
  const created = await aliceMgr.createGitHubProject({
    name: 'Real Crypto Team',
    groupPath: 'Prod',
    initialPayload: {
      teamGroupPath: 'Prod',
      hosts: [host('h1', { group: 'Prod', label: 'Prod-1', password: 'pw1' })],
    },
  });
  let aliceProject = created.project;

  const invBob = await aliceMgr.manageMembers(aliceProject, { type: 'add', username: 'bob', role: 'write' });
  const invCarol = await aliceMgr.manageMembers(aliceProject, { type: 'add', username: 'carol', role: 'read' });
  assert.equal(invBob.action, 'add');
  assert.equal(invCarol.action, 'add');

  const bobJoined = await bobMgr.joinGitHubProjectByInvite({ inviteCode: invBob.inviteCode });
  await carolMgr.joinGitHubProjectByInvite({ inviteCode: invCarol.inviteCode });

  // Capture a v1 envelope before rotation so we can verify rollback enforcement after rotation finishes
  const repo = cloud.repos.get(`${aliceProject.owner}/${aliceProject.repo}`)!;
  const h1Path = githubItemPath(encodeGitHubItemId('hosts', 'h1'));
  const v1EnvelopeBefore = JSON.parse(repo.files.get(h1Path)!.content) as ItemEnvelope;

  // 2. Simulate COLD sync cache (meta === null) AND a concurrent v1 item push during re-encryption (409 conflict retry!)
  const coldAliceMgr = makeActorManager(alice.bridge);
  let injectedRace = false;
  // Pre-build Bob's concurrent v1 item synchronously so onBeforePut mutates synchronously
  const bobRaceEnc = await bob.session.encryptItem({
    projectId: aliceProject.projectId!,
    itemId: encodeGitHubItemId('hosts', 'h1'),
    revision: 2,
    keyVersion: 1,
    plaintext: {
      v: 1,
      kind: 'hosts',
      entityId: 'h1',
      category: 'hosts',
      data: host('h1', { group: 'Prod', label: 'Bob-Concurrent-v1', password: 'pw1' }),
      updatedBy: 'bob',
      updatedAt: Date.now(),
    },
    updatedBy: 'bob',
    updatedAt: Date.now(),
  });
  const raceHook = (filePath: string) => {
    if (injectedRace) return;
    if (filePath !== h1Path) {
      alice.baseActor.onBeforePut = raceHook;
      return;
    }
    injectedRace = true;
    const raw = JSON.stringify(bobRaceEnc.envelope);
    repo.files.set(h1Path, { sha: sha1Hex(raw), content: raw });
  };
  alice.baseActor.onBeforePut = raceHook;

  const removedRes = await coldAliceMgr.manageMembers(aliceProject, { type: 'remove', username: 'carol' });
  assert.equal(removedRes.action, 'remove');
  assert.equal(removedRes.newKeyVersion, 2);
  assert.equal(injectedRace, true, '409 conflict retry path ran during rotation');
  aliceProject = { ...aliceProject, keyVersion: 2 };

  // Pin MUST now be committed at v2, and decrypting the old v1 envelope MUST fail with project_key_rollback!
  assert.equal(alice.pinsStore.getPin(aliceProject.projectId!).keyVersion, 2);
  const v1Rollback = await alice.bridge.decryptItem({ projectId: aliceProject.projectId!, envelope: v1EnvelopeBefore });
  assert.equal(v1Rollback.ok, false);
  assert.equal(v1Rollback.error.code, 'project_key_rollback');

  // Bob's concurrent v1 edit was preserved and re-encrypted under v2!
  let bobVaultAfter: GitHubSyncVaultPayload = { teamGroupPath: 'Prod', hosts: [] };
  await bobMgr.syncGitHubProject(bobJoined.project, {
    localPayload: bobVaultAfter,
    applyPayload: (p) => { bobVaultAfter = p; },
  });
  assert.equal(bobVaultAfter.hosts?.find((h) => h.id === 'h1')?.label, 'Bob-Concurrent-v1');
  assert.equal(bob.pinsStore.getPin(aliceProject.projectId!).keyVersion, 2);

  // 3. Promoting Bob to admin rotates & re-endorses cryptographic owners so Bob is in owners!
  const promoted = await coldAliceMgr.manageMembers(aliceProject, { type: 'changeRole', username: 'bob', role: 'admin' });
  assert.equal(promoted.action, 'changeRole');
  assert.equal(promoted.newKeyVersion, 3);
  assert.deepEqual(
    promoted.owners?.map((o) => o.githubLogin).sort(),
    ['alice', 'bob'],
    'promoted admin must be added to cryptographic owners',
  );
  aliceProject = { ...aliceProject, keyVersion: 3 };

  // Bob syncs -> adopts v3 pin with owners=[alice, bob], then demoting Bob removes Bob from owners (v4)!
  await bobMgr.syncGitHubProject({ ...bobJoined.project, role: 'admin', keyVersion: 2 }, {
    localPayload: bobVaultAfter,
    applyPayload: (p) => { bobVaultAfter = p; },
  });
  assert.deepEqual(
    bob.pinsStore.getPin(aliceProject.projectId!).owners.map((o: { githubLogin: string }) => o.githubLogin).sort(),
    ['alice', 'bob'],
  );

  const demoted = await coldAliceMgr.manageMembers(aliceProject, { type: 'changeRole', username: 'bob', role: 'write' });
  assert.equal(demoted.action, 'changeRole');
  assert.equal(demoted.newKeyVersion, 4);
  assert.deepEqual(
    demoted.owners?.map((o) => o.githubLogin),
    ['alice'],
    'demoted admin must be removed from cryptographic owners',
  );
});

test('manageMembers(list) 403 fallback, inspectRevision itemId mismatch rejection, personal aiRules/sftpBookmarks, and clearGitHubProjectMemoryState', async () => {
  const cloud = new InMemoryGitHubCloud();
  const aliceActor = cloud.createActorBridge('alice');
  const aliceMgr = makeActorManager(aliceActor.bridge);

  const created = await aliceMgr.createGitHubProject({
    name: 'Hardening Checks',
    groupPath: 'Sec',
    initialPayload: {
      teamGroupPath: 'Sec',
      hosts: [host('h1', { group: 'Sec', label: 'H1' }), host('h2', { group: 'Sec', label: 'H2' })],
    },
  });

  // 1. listCollaborators 403 falls back cleanly to .clowder/members.json
  const forbiddenBridge: NetcattyGitHubRepoBridge = {
    ...aliceActor.bridge,
    listCollaborators: async () => ({
      ok: false,
      error: { code: 'forbidden', status: 403, message: 'Forbidden for Fine-grained PAT' },
    }),
  };
  const fallbackMgr = makeActorManager(forbiddenBridge);
  const listed = await fallbackMgr.manageMembers(created.project, { type: 'list' });
  assert.equal(listed.action, 'list');
  assert.equal(listed.members.length, 1);
  assert.equal(listed.members[0].login, 'alice');

  // 2. inspectRevision rejects path-swapped item envelope (envelope.itemId !== parsedPath.itemId)
  const storedRepo = cloud.repos.get(`${created.project.owner}/${created.project.repo}`)!;
  const h1Path = githubItemPath(encodeGitHubItemId('hosts', 'h1'));
  const h2Path = githubItemPath(encodeGitHubItemId('hosts', 'h2'));
  const h2File = storedRepo.files.get(h2Path)!;
  const swappedCommitSha = 'deadbeef00001111222233334444555566667777';
  const swappedSnap = new Map(storedRepo.files);
  swappedSnap.set(h1Path, { sha: h2File.sha, content: h2File.content });
  storedRepo.commits.push({
    sha: swappedCommitSha,
    treeSha: 'tree-swap',
    message: 'tampered swap',
    authorLogin: 'mallory',
    committedAt: new Date().toISOString(),
    changedPath: h1Path,
    snapshot: swappedSnap,
  });
  await assert.rejects(
    aliceMgr.inspectRevision(created.project, swappedCommitSha),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'decrypt_failed',
  );

  // 3. Personal GitHub window sync roundtrips aiRules (without API keys) and strips inline host.sftpBookmarks when sftpBookmarks=false
  const storageMap = new Map<string, string>();
  const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
      removeItem: (k: string) => { storageMap.delete(k); },
      clear: () => { storageMap.clear(); },
    },
  });
  try {
    const personal = await aliceMgr.setupPersonalGitHubVault();
    const personalProject: GitHubProjectRecord = {
      ...personal.project,
      syncCategories: {
        hosts: true,
        credentials: true,
        snippets: true,
        portForwarding: true,
        sftpBookmarks: false,
        knownHosts: true,
        notes: true,
        aiRules: true,
      },
    };
    setGitHubRepoManagerForTests(aliceMgr);

    let appliedAiRules: unknown = null;
    await runWindowGitHubProjectSync(personalProject.id, {
      trigger: 'manual',
      project: personalProject,
      manager: aliceMgr,
      getLocalData: () => ({
        hosts: [{ ...host('hp1', { group: '' }), sftpBookmarks: [{ id: 'bm-local', label: 'Local', path: '/tmp' }] } as never],
        keys: [],
        identities: [],
        proxyProfiles: [],
        snippets: [],
        customGroups: [],
        snippetPackages: [],
        groupConfigs: [],
        knownHosts: [],
        aiRules: { commandBlocklist: ['rm -rf /'], apiKey: 'sk-LEAK' } as never,
      }),
      applyResult: (res) => {
        appliedAiRules = res.aiRules;
      },
    });
    const personalRepo = cloud.repos.get(`${personalProject.owner}/${personalProject.repo}`)!;
    const hp1Enc = personalRepo.files.get(githubItemPath(encodeGitHubItemId('hosts', 'hp1')))!;
    assert.equal(hp1Enc.content.includes('bm-local'), false);
    for (const [, f] of personalRepo.files) {
      assert.equal(f.content.includes('sk-LEAK'), false);
    }

    // 2nd device pulls personal vault and receives sanitized aiRules via TeamSyncApplyResult.aiRules
    const device2Mgr = makeActorManager(aliceActor.bridge);
    await runWindowGitHubProjectSync(personalProject.id, {
      trigger: 'manual',
      project: personalProject,
      manager: device2Mgr,
      getLocalData: () => ({
        hosts: [],
        keys: [],
        identities: [],
        proxyProfiles: [],
        snippets: [],
        customGroups: [],
        snippetPackages: [],
        groupConfigs: [],
        knownHosts: [],
      }),
      applyResult: (res) => {
        appliedAiRules = res.aiRules;
      },
    });
    assert.deepEqual((appliedAiRules as { commandBlocklist?: string[] })?.commandBlocklist, ['rm -rf /']);

    // 4. clearGitHubProjectMemoryState removes in-memory runtime state and clowder_github_last_sync_v1:* keys
    storageMap.set(`${GITHUB_LAST_SYNC_STORAGE_PREFIX}${personalProject.id}`, '12345');
    storageMap.set(`${GITHUB_LAST_SYNC_STORAGE_PREFIX}personal`, '12345');
    assert.ok(aliceMgr.getProjectState(personalProject).lastSyncedAt !== null);
    assert.ok(aliceMgr.getProjectState(personalProject).lastStats !== null);
    clearGitHubProjectMemoryState(personalProject.id, personalProject.projectId);
    assert.equal(aliceMgr.getProjectState(personalProject).lastSyncedAt, null);
    assert.equal(aliceMgr.getProjectState(personalProject).lastStats, null);
    assert.equal(storageMap.has(`${GITHUB_LAST_SYNC_STORAGE_PREFIX}${personalProject.id}`), false);
    assert.equal(storageMap.has(`${GITHUB_LAST_SYNC_STORAGE_PREFIX}personal`), false);
  } finally {
    setGitHubRepoManagerForTests(null);
    if (origLocalStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage });
    }
  }
});
