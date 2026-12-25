import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import {
  buildGitHubItemAad,
  buildGitHubKeyWrapAad,
  buildGitHubMetaAad,
  buildGitHubTombstoneAad,
  decodeGitHubInviteCode,
  validateGitHubKeyWrapEnvelope,
  validateGitHubMembersFile,
  validateItemEnvelope,
  validateMetaEnvelope,
  validateMetaPayload,
  validateTombstoneEnvelope,
} from './githubRepoContract.ts';

import {
  GITHUB_REPO_META_PATH,
  GITHUB_REPO_MEMBERS_PATH,
  GitHubRepoFormatError,
  githubRepoMetaPath,
  githubRepoMembersPath,
  githubRepoKeyWrapPath,
  githubRepoInviteBlobPath,
  githubRepoItemPath,
  githubRepoTombstonePath,
  isSafeGitHubItemId,
  sanitizeGitHubItemId,
  normalizeGitHubLogin,
  isValidGitHubLogin,
  assertSafeGitHubRepoName,
  parseGitHubRepoPath,
  isSafeGitHubRepoPath,
  mapGitHubRoleToClowderRole,
  mapClowderRoleToGitHubRole,
  mapGitHubPermissionsToRole,
  canWriteWithGitHubRole,
  canManageWithGitHubRole,
  isReadOnlyGitHubRole,
} from './githubRepoFormat.ts';

const require = createRequire(import.meta.url);
const ghCrypto = require('../electron/bridges/githubRepo/crypto.cjs');

test('canonical repo paths match the .clowder/ layout contract', () => {
  assert.equal(githubRepoMetaPath(), GITHUB_REPO_META_PATH);
  assert.equal(githubRepoMetaPath(), '.clowder/meta.enc');
  assert.equal(githubRepoMembersPath(), GITHUB_REPO_MEMBERS_PATH);
  assert.equal(githubRepoMembersPath(), '.clowder/members.json');
  assert.equal(githubRepoKeyWrapPath('Alice-Dev'), '.clowder/key_wraps/alice-dev.enc');
  assert.equal(
    githubRepoInviteBlobPath('0123456789abcdef0123456789abcdef'),
    '.clowder/key_wraps/invite-0123456789abcdef0123456789abcdef.enc',
  );
  assert.equal(githubRepoItemPath('host_prod-01.eu'), '.clowder/items/host_prod-01.eu.enc');
  assert.equal(githubRepoTombstonePath('host_prod-01.eu'), '.clowder/tombstones/host_prod-01.eu.enc');
});

test('sanitizeGitHubItemId and path builders strictly reject path traversal and unsafe names', () => {
  const traversalAttacks = [
    '..',
    '../meta',
    '../../etc/passwd',
    'foo/../bar',
    'foo/bar',
    'foo\\bar',
    '..\\meta',
    'foo..bar',
    '%2e%2e%2fmeta',
    '%2E%2E',
    'host%2f1',
    'host%5c1',
    'host\0id',
  ];

  for (const bad of traversalAttacks) {
    assert.equal(isSafeGitHubItemId(bad), false, `must reject traversal: ${JSON.stringify(bad)}`);
    assert.throws(
      () => sanitizeGitHubItemId(bad),
      (e) => e instanceof GitHubRepoFormatError && e.code === 'path_traversal',
      `expected path_traversal error for ${JSON.stringify(bad)}`,
    );
    assert.throws(() => githubRepoItemPath(bad), GitHubRepoFormatError);
    assert.throws(() => githubRepoTombstonePath(bad), GitHubRepoFormatError);
  }

  const otherInvalidIds = [
    '',
    '.',
    '.hidden',
    'trailing.',
    'has space',
    'colon:id',
    'CON',
    'con.txt',
    'NUL',
    'COM1',
    'LPT9',
    'a'.repeat(129),
    'line\nbreak',
  ];

  for (const bad of otherInvalidIds) {
    assert.equal(isSafeGitHubItemId(bad), false, `must reject invalid id: ${JSON.stringify(bad)}`);
    assert.throws(() => sanitizeGitHubItemId(bad), GitHubRepoFormatError);
  }

  for (const good of ['h1', '_meta_paths', 'host-123', 'key_abc.v2', 'A'.repeat(128), '0', 'note-2026-01']) {
    assert.equal(isSafeGitHubItemId(good), true);
    assert.equal(sanitizeGitHubItemId(good), good);
  }
});

test('normalizeGitHubLogin and assertSafeGitHubRepoName reject traversal and malformed values', () => {
  assert.equal(normalizeGitHubLogin('  Octo-Cat1 '), 'octo-cat1');
  assert.equal(normalizeGitHubLogin('a'), 'a');
  assert.equal(isValidGitHubLogin('alice'), true);

  for (const badLogin of [
    '',
    '-leading',
    'trailing-',
    'double--hyphen',
    '../lead',
    'alice/bob',
    'alice\\bob',
    'alice.bob',
    'a'.repeat(40),
    'alice\0',
  ]) {
    assert.equal(isValidGitHubLogin(badLogin), false, `must reject login ${JSON.stringify(badLogin)}`);
    assert.throws(() => githubRepoKeyWrapPath(badLogin), GitHubRepoFormatError);
  }

  assert.equal(assertSafeGitHubRepoName('clowder-personal-vault'), 'clowder-personal-vault');
  assert.equal(assertSafeGitHubRepoName('infra.vault_2'), 'infra.vault_2');
  for (const badRepo of ['', '.', '..', 'a/b', 'a\\b', 'repo..name', 'repo.git', 'a'.repeat(101)]) {
    assert.throws(() => assertSafeGitHubRepoName(badRepo), GitHubRepoFormatError);
  }
});

test('parseGitHubRepoPath classifies valid .clowder/ paths and rejects malicious Git Tree entries', () => {
  assert.deepEqual(parseGitHubRepoPath('.clowder/meta.enc'), { kind: 'meta', path: '.clowder/meta.enc' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/members.json'), { kind: 'members', path: '.clowder/members.json' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/key_wraps/alice.enc'), {
    kind: 'key_wrap',
    githubLogin: 'alice',
    path: '.clowder/key_wraps/alice.enc',
  });
  assert.deepEqual(
    parseGitHubRepoPath('.clowder/key_wraps/invite-0123456789abcdef0123456789abcdef.enc'),
    {
      kind: 'invite_blob',
      inviteId: '0123456789abcdef0123456789abcdef',
      path: '.clowder/key_wraps/invite-0123456789abcdef0123456789abcdef.enc',
    },
  );
  assert.deepEqual(parseGitHubRepoPath('.clowder/items/host-1.enc'), {
    kind: 'item',
    itemId: 'host-1',
    path: '.clowder/items/host-1.enc',
  });
  assert.deepEqual(parseGitHubRepoPath('.clowder/tombstones/host-1.enc'), {
    kind: 'tombstone',
    itemId: 'host-1',
    path: '.clowder/tombstones/host-1.enc',
  });

  const hostileOrUnsupportedPaths = [
    '',
    'README.md',
    '/.clowder/meta.enc',
    '.clowder//meta.enc',
    '.clowder/items/../meta.enc',
    '.clowder/items/../../etc/passwd.enc',
    '.clowder/items/nested/host-1.enc',
    '.clowder/items/host-1.json',
    '.clowder/items/CON.enc',
    '.clowder/items/.hidden.enc',
    '.clowder/key_wraps/Alice.enc',
    '.clowder/key_wraps/invite-nothex.enc',
    '.clowder/tombstones/foo..bar.enc',
    '.clowder\\items\\host-1.enc',
    '.clowder/unknown/file.enc',
  ];

  for (const bad of hostileOrUnsupportedPaths) {
    assert.equal(parseGitHubRepoPath(bad), null, `must reject tree path: ${JSON.stringify(bad)}`);
    assert.equal(isSafeGitHubRepoPath(bad), false);
  }
});

test('role mapping maps admin/write/read <-> owner/editor/viewer and API permissions accurately', () => {
  assert.equal(mapGitHubRoleToClowderRole('admin'), 'owner');
  assert.equal(mapGitHubRoleToClowderRole('write'), 'editor');
  assert.equal(mapGitHubRoleToClowderRole('read'), 'viewer');

  assert.equal(mapClowderRoleToGitHubRole('owner'), 'admin');
  assert.equal(mapClowderRoleToGitHubRole('editor'), 'write');
  assert.equal(mapClowderRoleToGitHubRole('viewer'), 'read');

  assert.equal(mapGitHubPermissionsToRole({ admin: true, push: true, pull: true }), 'admin');
  assert.equal(mapGitHubPermissionsToRole({ admin: false, maintain: true, pull: true }), 'write');
  assert.equal(mapGitHubPermissionsToRole({ admin: false, push: true, pull: true }), 'write');
  assert.equal(mapGitHubPermissionsToRole({ admin: false, push: false, pull: true }), 'read');
  assert.equal(mapGitHubPermissionsToRole({ admin: false, push: false, triage: true }), 'read');
  assert.equal(mapGitHubPermissionsToRole({ admin: false, push: false, pull: false }), null);
  assert.equal(mapGitHubPermissionsToRole(null), null);

  assert.equal(canManageWithGitHubRole('admin'), true);
  assert.equal(canManageWithGitHubRole('write'), false);
  assert.equal(canManageWithGitHubRole('read'), false);

  assert.equal(canWriteWithGitHubRole('admin'), true);
  assert.equal(canWriteWithGitHubRole('write'), true);
  assert.equal(canWriteWithGitHubRole('read'), false);

  assert.equal(isReadOnlyGitHubRole('read'), true);
  assert.equal(isReadOnlyGitHubRole('write'), false);
  assert.equal(isReadOnlyGitHubRole('admin'), false);

  assert.throws(
    () => mapGitHubRoleToClowderRole('superadmin' as never),
    (e) => e instanceof GitHubRepoFormatError && e.code === 'invalid_role',
  );
  assert.throws(
    () => mapClowderRoleToGitHubRole('guest' as never),
    (e) => e instanceof GitHubRepoFormatError && e.code === 'invalid_role',
  );
});

test('Wave 0 cross-contract proof: crypto.cjs AAD bytes, envelopes, key wraps, members, and invites satisfy domain/githubRepoContract.ts', () => {
  const projectId = 'pabcdef234567234';
  const spaceId = 'p234567234567234';

  // 1. Exact byte-for-byte AAD equivalence
  assert.deepEqual(
    ghCrypto.itemAad(projectId, 'host-1', 3, 2),
    Buffer.from(buildGitHubItemAad({ projectId, itemId: 'host-1', revision: 3, keyVersion: 2 })),
  );
  assert.deepEqual(
    ghCrypto.tombstoneAad(projectId, 'host-1', 4, 2),
    Buffer.from(buildGitHubTombstoneAad({ projectId, itemId: 'host-1', revision: 4, keyVersion: 2 })),
  );
  assert.deepEqual(
    ghCrypto.metaAad(projectId, 2),
    Buffer.from(buildGitHubMetaAad({ projectId, keyVersion: 2 })),
  );
  assert.deepEqual(
    ghCrypto.keyWrapAad(projectId, 2, 'Alice-Dev'),
    Buffer.from(buildGitHubKeyWrapAad({ projectId, keyVersion: 2, githubLogin: 'Alice-Dev' })),
  );

  // 2. initProjectCrypto produces valid GitHubKeyWrapEnvelope & GitHubMembersFile
  const init = ghCrypto.initProjectCrypto({
    projectId,
    githubLogin: 'lead-user',
    displayName: 'Lead User',
  });
  assert.equal(validateGitHubKeyWrapEnvelope(init.keyWrap), true);
  assert.equal(
    validateGitHubMembersFile({
      v: 1,
      projectId,
      keyVersion: 1,
      updatedAt: init.memberRecord.addedAt,
      updatedBy: 'lead-user',
      members: [init.memberRecord],
    }),
    true,
  );

  // 3. ItemEnvelope & TombstoneEnvelope pass Wave 0 validators
  const itemEnv = ghCrypto.encryptItem({
    projectId,
    itemId: 'host-1',
    revision: 1,
    keyVersion: 1,
    projectKey: init.projectKey,
    kind: 'hosts',
    updatedBy: 'lead-user',
    plaintextJson: {
      v: 1,
      kind: 'hosts',
      entityId: 'host-1',
      category: 'hosts',
      data: { id: 'host-1', hostname: '10.0.0.1' },
      updatedBy: 'lead-user',
      updatedAt: 1735000000000,
    },
  });
  assert.equal(validateItemEnvelope(itemEnv), true);

  const tombEnv = ghCrypto.encryptTombstone({
    projectId,
    itemId: 'host-1',
    revision: 2,
    keyVersion: 1,
    projectKey: init.projectKey,
    kind: 'hosts',
    deletedBy: 'lead-user',
    plaintextJson: {
      v: 1,
      kind: 'hosts',
      entityId: 'host-1',
      category: 'hosts',
      deletedBy: 'lead-user',
      deletedAt: 1735000001000,
    },
  });
  assert.equal(validateTombstoneEnvelope(tombEnv), true);

  // 4. MetaEnvelope & decrypted MetaPayload pass Wave 0 validators
  const metaEnv = ghCrypto.encryptMeta({
    projectId,
    keyVersion: 1,
    projectKey: init.projectKey,
    updatedBy: 'lead-user',
    meta: {
      v: 1,
      projectId,
      spaceId,
      projectName: 'Ops Team',
      keyVersion: 1,
      owners: init.ownersJson,
      createdAt: 1735000000000,
      updatedAt: 1735000000000,
      updatedBy: 'lead-user',
    },
  });
  assert.equal(validateMetaEnvelope(metaEnv), true);
  const decMeta = ghCrypto.decryptMeta({ envelope: metaEnv, projectKey: init.projectKey });
  assert.equal(validateMetaPayload(decMeta.meta), true);

  // 5. Invite code decodes cleanly with Wave 0 decodeGitHubInviteCode
  const invite = ghCrypto.createInvite({
    owner: 'lead-user',
    repo: 'ops-vault',
    projectId,
    keyVersion: 1,
    projectKey: init.projectKey,
    role: 'write',
    invitedLogin: 'alice',
    owners: init.owners,
    signer: { githubLogin: 'lead-user', signPriv: init.identityKeys.signPriv },
  });
  const decoded = decodeGitHubInviteCode(invite.inviteCode);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.payload.owner, 'lead-user');
    assert.equal(decoded.payload.repo, 'ops-vault');
    assert.equal(decoded.payload.projectId, projectId);
    assert.equal(decoded.payload.keyVersion, 1);
    assert.equal(decoded.payload.invitedLogin, 'alice');
    assert.equal(decoded.payload.role, 'write');
  }

  // 6. Rotated key wraps & meta pass Wave 0 validators
  const alice = ghCrypto.generateIdentityKeyPair();
  const rotated = ghCrypto.rotateProjectKey({
    projectId,
    currentKeyVersion: 1,
    currentProjectKey: init.projectKey,
    signer: { githubLogin: 'lead-user', signPriv: init.identityKeys.signPriv },
    members: [
      { githubLogin: 'lead-user', boxPub: init.identityKeys.boxPub, signPub: init.identityKeys.signPub, role: 'admin' },
      { githubLogin: 'alice', boxPub: alice.boxPub, signPub: alice.signPub, role: 'write' },
    ],
    items: [{ itemId: 'host-1', envelope: itemEnv }],
    tombstones: [{ itemId: 'host-1', envelope: tombEnv }],
    metaEnvelope: metaEnv,
  });
  assert.equal(validateGitHubKeyWrapEnvelope(rotated.keyWrapsByLogin['lead-user']), true);
  assert.equal(validateGitHubKeyWrapEnvelope(rotated.keyWrapsByLogin.alice), true);
  assert.equal(validateItemEnvelope(rotated.reencryptedItems[0].envelope), true);
  assert.equal(validateTombstoneEnvelope(rotated.reencryptedTombstones[0].envelope), true);
  assert.equal(validateMetaEnvelope(rotated.metaEnvelope), true);
  assert.equal(validateMetaPayload(ghCrypto.decryptMeta({ envelope: rotated.metaEnvelope, projectKey: rotated.projectKey }).meta), true);
});
