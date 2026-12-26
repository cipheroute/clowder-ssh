import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  canGitHubRoleManageMembers,
  canGitHubRoleWrite,
  clowderRoleToGitHubRole,
  decodeGitHubInviteCode,
  encodeBase64Url,
  encodeGitHubInviteCode,
  GITHUB_AEAD_ALG,
  GITHUB_CRYPTO_VERSION,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  githubItemPath,
  githubKeyWrapPath,
  githubRoleToClowderRole,
  githubTombstonePath,
  isValidGitHubItemId,
  isValidGitHubLogin,
  type MetaEnvelope,
} from '../../../domain/githubRepoContract.ts';
import type { NetcattyGitHubRepoBridge } from '../../../types/global/netcatty-bridge-github-repo.ts';
import {
  GitHubRepoAdapter,
  GitHubRepoClientError,
  mapBridgeError,
} from './GitHubRepoAdapter.ts';

test('path helpers align with domain/githubRepoContract and reject path traversal', () => {
  assert.equal(isValidGitHubItemId('hosts__h-1'), true);
  assert.equal(githubItemPath('hosts__h-1'), '.clowder/items/hosts__h-1.enc');
  assert.equal(githubTombstonePath('hosts__h-1'), '.clowder/tombstones/hosts__h-1.enc');
  assert.equal(githubKeyWrapPath('Alice-Dev'), '.clowder/key_wraps/alice-dev.enc');

  for (const bad of ['', '../secret', 'a/b', 'a\\b', '..hidden', 'foo..bar', '.leading-dot']) {
    assert.equal(isValidGitHubItemId(bad), false);
    assert.throws(() => githubItemPath(bad), TypeError);
  }
  for (const badLogin of ['', '-alice', 'alice-', 'a/b', '../root', 'bad login']) {
    assert.equal(isValidGitHubLogin(badLogin), false);
    assert.throws(() => githubKeyWrapPath(badLogin), TypeError);
  }
});

test('role mapping aligns GitHub permissions with Clowder roles', () => {
  assert.equal(githubRoleToClowderRole('admin'), 'owner');
  assert.equal(githubRoleToClowderRole('write'), 'editor');
  assert.equal(githubRoleToClowderRole('read'), 'viewer');
  assert.equal(clowderRoleToGitHubRole('owner'), 'admin');
  assert.equal(clowderRoleToGitHubRole('editor'), 'write');
  assert.equal(clowderRoleToGitHubRole('viewer'), 'read');
  assert.equal(canGitHubRoleWrite('admin'), true);
  assert.equal(canGitHubRoleWrite('write'), true);
  assert.equal(canGitHubRoleWrite('read'), false);
  assert.equal(canGitHubRoleManageMembers('admin'), true);
  assert.equal(canGitHubRoleManageMembers('write'), false);
});

test('invite encode/decode roundtrip matches Wave 0 clowder:gh:1: contract', () => {
  const inviteSecret = encodeBase64Url(crypto.randomBytes(24));
  const code = encodeGitHubInviteCode({
    owner: 'alice',
    repo: 'clowder-infra',
    projectId: 'pabcdefghijklmo',
    keyVersion: 2,
    inviteSecret,
    invitedLogin: 'Bob',
    role: 'write',
  });
  assert.ok(code.startsWith('clowder:gh:1:'));

  const decoded = decodeGitHubInviteCode(code);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.deepEqual(decoded.payload, {
      owner: 'alice',
      repo: 'clowder-infra',
      projectId: 'pabcdefghijklmo',
      keyVersion: 2,
      inviteSecret,
      invitedLogin: 'bob',
      role: 'write',
    });
  }

  assert.equal(decodeGitHubInviteCode('not-an-invite').ok, false);
  assert.equal(decodeGitHubInviteCode('clowder:gh:1:%%%').ok, false);
});

test('mapBridgeError normalizes HTTP statuses and Wave 0 bridge error codes', () => {
  assert.equal(mapBridgeError({ status: 409 }).code, 'conflict');
  assert.equal(mapBridgeError({ status: 403 }, { isWrite: true }).code, 'read_only_forbidden');
  assert.equal(mapBridgeError({ code: 'forbidden' }, { isWrite: true }).code, 'read_only_forbidden');
  assert.equal(mapBridgeError({ status: 403 }, { isWrite: false }).code, 'forbidden');
  assert.equal(mapBridgeError({ status: 429, retryAfter: 5 }).code, 'rate_limited');
  assert.equal(mapBridgeError({ status: 429, retryAfter: 5 }).retryAfterMs, 5000);
  assert.equal(mapBridgeError({ status: 404 }).code, 'not_found');
  assert.equal(mapBridgeError({ status: 401 }).code, 'auth_expired');
  assert.equal(mapBridgeError({ code: 'project_key_rollback' }).code, 'project_key_rollback');
});

test('adapter throws bridge_unavailable when no bridge is injected or mounted', async () => {
  const adapter = new GitHubRepoAdapter();
  await assert.rejects(
    adapter.getAuthStatus(),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'bridge_unavailable',
  );
});

test('getClowderTree indexes .clowder entries via parseGitHubRepoPath, handles empty repos, ensures personal repo, and enforces pin/projectId checks', async () => {
  let returnEmpty = false;
  const wrongMetaEnvelope: MetaEnvelope = {
    v: GITHUB_CRYPTO_VERSION,
    projectId: 'potherprojectid0',
    keyVersion: 1,
    alg: GITHUB_AEAD_ALG,
    iv: encodeBase64Url(crypto.randomBytes(12)),
    ciphertext: encodeBase64Url(crypto.randomBytes(32)),
    updatedBy: 'mallory',
    updatedAt: 1,
  };

  const partialBridge: Partial<NetcattyGitHubRepoBridge> = {
    getTree: async () => {
      if (returnEmpty) {
        return { ok: false, error: { code: 'not_found', status: 404, message: 'Git Repository is empty.' } };
      }
      return {
        ok: true,
        commitSha: 'c1',
        treeSha: 't1',
        branch: 'main',
        truncated: false,
        entries: [
          { path: 'README.md', sha: 's0', type: 'blob', mode: '100644' },
          { path: '.clowder/meta.enc', sha: 's-meta', type: 'blob', mode: '100644' },
          { path: '.clowder/members.json', sha: 's-mem', type: 'blob', mode: '100644' },
          { path: '.clowder/key_wraps/alice.enc', sha: 's-ka', type: 'blob', mode: '100644' },
          { path: '.clowder/key_wraps/Alice.enc', sha: 's-ka-upper', type: 'blob', mode: '100644' },
          { path: '.clowder/key_wraps/invite-0123456789abcdef0123456789abcdef.enc', sha: 's-inv', type: 'blob', mode: '100644' },
          { path: '.clowder/items/hosts__h-1.enc', sha: 's-h1', type: 'blob', mode: '100644' },
          { path: '.clowder/items/../evil.enc', sha: 's-bad', type: 'blob', mode: '100644' },
          { path: '.clowder/tombstones/hosts__h-2.enc', sha: 's-t2', type: 'blob', mode: '100644' },
          { path: '.clowder/items', sha: 's-dir', type: 'tree', mode: '040000' },
        ],
      };
    },
    ensurePersonalRepo: async (input) => ({
      ok: true,
      created: true,
      repo: {
        id: 1,
        owner: 'alice',
        repo: input?.repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME,
        fullName: `alice/${input?.repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME}`,
        private: true,
        defaultBranch: 'main',
        htmlUrl: 'https://github.com/alice/clowder-personal-vault',
        role: 'admin',
      },
    }),
    getFile: async ({ path }) => ({
      ok: true,
      exists: true,
      path,
      sha: 's-meta',
      content: JSON.stringify(wrongMetaEnvelope),
      encoding: 'utf8',
      size: 100,
    }),
    verifyPin: async () => ({
      ok: true,
      status: 'verified',
      pinnedKeyVersion: 1,
    }),
  };

  const adapter = new GitHubRepoAdapter(partialBridge as NetcattyGitHubRepoBridge);
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'r', projectId: 'pabcdefghijklmo' });

  const tree = await adapter.getClowderTree(target);
  assert.equal(tree.meta?.sha, 's-meta');
  assert.equal(tree.members?.sha, 's-mem');
  assert.equal(tree.keyWraps.get('alice')?.sha, 's-ka');
  assert.equal(tree.keyWraps.size, 1, 'mixed-case Alice.enc and invite-*.enc must not pollute keyWraps');
  assert.deepEqual([...tree.items.keys()], ['hosts__h-1']);
  assert.deepEqual([...tree.tombstones.keys()], ['hosts__h-2']);

  returnEmpty = true;
  const emptyTree = await adapter.getClowderTree(target);
  assert.equal(emptyTree.meta, null);
  assert.equal(emptyTree.items.size, 0);

  const ensured = await adapter.ensurePersonalRepo();
  assert.equal(ensured.created, true);
  assert.equal(ensured.repo.repo, GITHUB_REPO_PERSONAL_DEFAULT_NAME);
  const personalTarget = adapter.createPersonalTarget(ensured.repo.owner);
  assert.equal(personalTarget.mode, 'personal');
  assert.equal(personalTarget.repo, GITHUB_REPO_PERSONAL_DEFAULT_NAME);

  await assert.rejects(
    adapter.readMeta(target),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'project_key_changed',
  );
});

test('putFileText omits/retries without branch on empty repos, getClowderTree handles 409 empty, and readMeta does not pass editor updatedBy as signerLogin', async () => {
  const putInputs: Array<{ path: string; branch?: string; sha?: string }> = [];
  const verifyPinInputs: Array<Record<string, unknown>> = [];
  let repoHasCommit = false;
  let outerUpdatedBy = 'bob-editor';

  const projectId = 'pemptyrepotest01';
  const makeEnvelope = (): MetaEnvelope => ({
    v: GITHUB_CRYPTO_VERSION,
    projectId,
    keyVersion: 1,
    alg: GITHUB_AEAD_ALG,
    iv: encodeBase64Url(crypto.randomBytes(12)),
    ciphertext: encodeBase64Url(crypto.randomBytes(32)),
    updatedBy: outerUpdatedBy,
    updatedAt: 1_700_000_000_000,
  });

  const partialBridge: Partial<NetcattyGitHubRepoBridge> = {
    createPrivateRepo: async ({ name }) => ({
      ok: true,
      repo: {
        id: 77,
        owner: 'alice',
        repo: name,
        fullName: `alice/${name}`,
        private: true,
        defaultBranch: 'main',
        htmlUrl: `https://github.com/alice/${name}`,
        role: 'admin',
      },
    }),
    getTree: async () => ({
      ok: false,
      error: { code: 'conflict', status: 409, message: 'Git Repository is empty.' },
    }),
    putFile: async (input) => {
      putInputs.push({ path: input.path, branch: input.branch, sha: input.sha });
      if (!repoHasCommit && input.branch) {
        return { ok: false, error: { code: 'not_found', status: 404, message: `Branch ${input.branch} not found` } };
      }
      repoHasCommit = true;
      return { ok: true, path: input.path, sha: 'sha-1', commitSha: 'commit-1' };
    },
    getFile: async ({ path }) => ({
      ok: true,
      exists: true,
      path,
      sha: 'meta-sha',
      content: JSON.stringify(makeEnvelope()),
      encoding: 'utf8',
      size: 120,
    }),
    decryptMeta: async () => ({
      ok: true,
      keyVersion: 1,
      meta: {
        v: GITHUB_CRYPTO_VERSION,
        projectId,
        spaceId: projectId,
        projectName: 'Editor Updated',
        keyVersion: 1,
        owners: [{ githubLogin: 'alice', signPub: encodeBase64Url(crypto.randomBytes(32)) }],
        createdAt: 1,
        updatedAt: 2,
        updatedBy: 'bob-editor',
      },
    }),
    verifyPin: async (input) => {
      verifyPinInputs.push({ ...input });
      if (input.signerLogin && input.signerLogin !== 'alice') {
        return { ok: true, status: 'unknown_owner' };
      }
      return { ok: true, status: 'verified', pinnedKeyVersion: 1 };
    },
    getAuthStatus: async () => ({ ok: false, error: { code: 'app_locked', message: 'Locked' } }),
  };

  const adapter = new GitHubRepoAdapter(partialBridge as NetcattyGitHubRepoBridge);

  // 1. mapBridgeError preserves newly added KNOWN_ERROR_CODES (app_locked, invite_wrong_user, store_unreadable, token_unreadable)
  await assert.rejects(
    adapter.getAuthStatus(),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'app_locked',
  );

  // 2. getClowderTree handles HTTP 409 conflict "Git Repository is empty." cleanly
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'brand-new', projectId });
  const emptyTree = await adapter.getClowderTree(target);
  assert.equal(emptyTree.commitSha, '');
  assert.equal(emptyTree.meta, null);

  // 3. putFileText on tracked empty repo omits branch upfront and succeeds on first PUT
  const put1 = await adapter.putFileText(target, { path: '.clowder/meta.enc', text: '{}', message: 'init' });
  assert.equal(put1.sha, 'sha-1');
  assert.equal(putInputs[0].branch, undefined);

  // 4. putFileText on untracked empty repo retries without branch on 404 "Branch main not found"
  repoHasCommit = false;
  const untrackedTarget = adapter.createTeamTarget({ owner: 'alice', repo: 'untracked-empty', projectId });
  const beforeUntracked = putInputs.length;
  await adapter.putFileText(untrackedTarget, { path: '.clowder/meta.enc', text: '{}', message: 'init untracked' });
  assert.equal(putInputs.length - beforeUntracked, 2);
  assert.equal(putInputs[beforeUntracked].branch, 'main');
  assert.equal(putInputs[beforeUntracked + 1].branch, undefined);

  // 5. readMeta succeeds when editor (bob-editor) updated meta.enc (must NOT pass updatedBy as signerLogin)
  const metaRes = await adapter.readMeta(target, { verifyPin: true });
  assert.ok(metaRes);
  assert.equal(metaRes.meta.updatedBy, 'bob-editor');
  assert.ok(verifyPinInputs.every((call) => call.signerLogin === undefined));

  // 6. readMeta rejects tampered outer envelope.updatedBy !== decrypted.meta.updatedBy
  outerUpdatedBy = 'mallory';
  await assert.rejects(
    adapter.readMeta(target, { verifyPin: true }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'decrypt_failed',
  );
});

test('readMeta allows owner-endorsed v1->v2 key rotation auto-unwrap while rejecting rollback and unendorsed key changes (#71)', async () => {
  const projectId = 'protateprojectaa';
  let pinnedVersion = 1;
  let remoteKeyVersion = 2;
  let decryptShouldUpgradePin = true;
  let decryptCalls = 0;

  const makeMetaEnvelope = (kv: number): MetaEnvelope => ({
    v: GITHUB_CRYPTO_VERSION,
    projectId,
    keyVersion: kv,
    alg: GITHUB_AEAD_ALG,
    iv: encodeBase64Url(crypto.randomBytes(12)),
    ciphertext: encodeBase64Url(crypto.randomBytes(32)),
    updatedBy: 'alice',
    updatedAt: 1_700_000_000_000,
  });

  const bridge: Partial<NetcattyGitHubRepoBridge> = {
    getFile: async ({ path }) => ({
      ok: true,
      exists: true,
      path,
      sha: `sha-meta-v${remoteKeyVersion}`,
      content: JSON.stringify(makeMetaEnvelope(remoteKeyVersion)),
      encoding: 'utf8',
      size: 120,
    }),
    verifyPin: async ({ keyVersion, owner, repo }) => {
      if (owner && owner !== 'alice') {
        return { ok: true, status: 'repo_mismatch', pinnedKeyVersion: pinnedVersion, reason: 'repo_mismatch' };
      }
      if (repo && repo !== 'ops-vault') {
        return { ok: true, status: 'repo_mismatch', pinnedKeyVersion: pinnedVersion, reason: 'repo_mismatch' };
      }
      if (keyVersion < pinnedVersion) {
        return { ok: true, status: 'project_key_rollback', pinnedKeyVersion: pinnedVersion, reason: 'rollback' };
      }
      if (keyVersion > pinnedVersion) {
        // Mirrors real electron/bridges/githubRepo/pins.cjs:479-546 when called without endorsement
        return { ok: true, status: 'project_key_changed', pinnedKeyVersion: pinnedVersion, reason: 'missing_endorsement' };
      }
      return { ok: true, status: 'verified', pinnedKeyVersion: pinnedVersion };
    },
    decryptMeta: async ({ envelope }) => {
      decryptCalls += 1;
      if (envelope.keyVersion < pinnedVersion) {
        return { ok: false, error: { code: 'project_key_rollback', message: 'rollback' } };
      }
      if (decryptShouldUpgradePin && envelope.keyVersion > pinnedVersion) {
        // Mirrors cryptoSession.cjs:431 unwrapping `.clowder/key_wraps/<login>.enc`,
        // verifying Alice's Ed25519 endorsement, and committing pinnedVersion -> v2.
        pinnedVersion = envelope.keyVersion;
      }
      return {
        ok: true,
        keyVersion: envelope.keyVersion,
        meta: {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          spaceId: projectId,
          projectName: 'Ops Vault',
          keyVersion: envelope.keyVersion,
          owners: [{ githubLogin: 'alice', signPub: 'sigpub' }],
          createdAt: 1,
          updatedAt: 2,
          updatedBy: 'alice',
          mode: 'team',
        },
      };
    },
  };

  const adapter = new GitHubRepoAdapter(bridge as NetcattyGitHubRepoBridge);
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'ops-vault', projectId });

  // 1. Legitimate v1 -> v2 rotation: pre-check sees missing_endorsement on kv=2 > pinned=1,
  //    proceeds into decryptMeta (which unwraps + commits pin v2), then post-check verifies kv=2.
  const upgraded = await adapter.readMeta(target, { verifyPin: true });
  assert.ok(upgraded);
  assert.equal(upgraded.keyVersion, 2);
  assert.equal(pinnedVersion, 2);
  assert.equal(decryptCalls, 1);

  // 2. Rollback attack (kv=1 < pinned=2): rejected IMMEDIATELY before decryptMeta is even called!
  remoteKeyVersion = 1;
  decryptCalls = 0;
  await assert.rejects(
    adapter.readMeta(target, { verifyPin: true }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'project_key_rollback',
  );
  assert.equal(decryptCalls, 0, 'rollback must be rejected before attempting decryption');

  // 3. Unendorsed v2 -> v3 upgrade (decryptMeta does NOT advance pin): post-decrypt assertPinValid fails closed!
  remoteKeyVersion = 3;
  decryptShouldUpgradePin = false;
  decryptCalls = 0;
  await assert.rejects(
    adapter.readMeta(target, { verifyPin: true }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'project_key_changed',
  );
  assert.equal(decryptCalls, 1);
  assert.equal(pinnedVersion, 2, 'pin must never advance on unendorsed key change');

  // 4. Repo mismatch: rejected pre-decrypt before touching decryptMeta!
  remoteKeyVersion = 2;
  decryptCalls = 0;
  const wrongRepoTarget = adapter.createTeamTarget({ owner: 'evil', repo: 'ops-vault', projectId });
  await assert.rejects(
    adapter.readMeta(wrongRepoTarget, { verifyPin: true }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'project_key_changed',
  );
  assert.equal(decryptCalls, 0, 'repo_mismatch must be rejected before attempting decryption');
});
