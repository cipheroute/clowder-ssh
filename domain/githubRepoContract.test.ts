import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGitHubItemAad,
  buildGitHubKeyWrapAad,
  buildGitHubMetaAad,
  buildGitHubTombstoneAad,
  canGitHubRoleManageMembers,
  canGitHubRoleWrite,
  categoryForGitHubItemKind,
  clowderRoleToGitHubRole,
  decodeBase64Url,
  decodeGitHubInviteCode,
  encodeAadFrame,
  encodeBase64Url,
  encodeGitHubInviteCode,
  GITHUB_AAD_DOMAIN_ITEM,
  GITHUB_AAD_DOMAIN_META,
  GITHUB_AEAD_ALG,
  GITHUB_CRYPTO_VERSION,
  GITHUB_INVITE_CODE_PREFIX,
  GITHUB_KEY_WRAP_ALG,
  GITHUB_REPO_ITEMS_DIR,
  GITHUB_REPO_KEY_WRAPS_DIR,
  GITHUB_REPO_MEMBERS_PATH,
  GITHUB_REPO_META_PATH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  GITHUB_REPO_TOMBSTONES_DIR,
  githubItemPath,
  githubKeyWrapPath,
  githubRoleToApiPermission,
  githubRoleToClowderRole,
  githubTombstonePath,
  isClowderRole,
  isGitHubItemKind,
  isGitHubRole,
  isValidGitHubBranchName,
  isValidGitHubItemId,
  isValidGitHubLogin,
  isValidGitHubOwner,
  isValidGitHubProjectId,
  isValidGitHubProjectRecord,
  isValidGitHubRepoName,
  looksLikeGitHubInviteCode,
  normalizeGitHubLogin,
  normalizeGitHubPermissionToRole,
  parseGitHubRepoPath,
  validateGitHubInvitePayload,
  validateGitHubKeyWrapEnvelope,
  validateGitHubMembersFile,
  validateItemEnvelope,
  validateItemPlaintext,
  validateMetaEnvelope,
  validateMetaPayload,
  validateTombstoneEnvelope,
  type GitHubInvitePayload,
  type GitHubProjectRecord,
  type ItemEnvelope,
  type MetaPayload,
} from './githubRepoContract.ts';
import {
  addClowderGitHubProject,
  addClowderProject,
  findClowderProjectEntry,
  getClowderProjectProviderKind,
  listClowderBucketProjects,
  listClowderGitHubProjects,
  listClowderProjectEntries,
  listClowderSyncProjects,
  withClowderGitHubProjectKeyVersion,
  withClowderGitHubProjectRole,
  withClowderProjectName,
  withClowderProjectSyncCategories,
  type ClowderProject,
  type ClowderProjectsRegistry,
} from './clowderProjects.ts';
import { DEFAULT_NEW_PROJECT_SYNC_CATEGORIES } from './projectSyncScope.ts';

const P_GH = 'pghghghghghghghg';
const P_SPACE = 'pspacespacespace';
const P_BUCKET = 'paaaaaaaaaaaaaaa';
const SECRET_16 = encodeBase64Url(new Uint8Array(16).map((_, i) => i + 1));
const NONCE_12 = encodeBase64Url(new Uint8Array(12).fill(7));
const PUB_32 = encodeBase64Url(new Uint8Array(32).fill(11));
const SIG_64 = encodeBase64Url(new Uint8Array(64).fill(22));
const CT_48 = encodeBase64Url(new Uint8Array(48).fill(33));

test('repo layout paths validate and reject path traversal / OS-unsafe names', () => {
  assert.equal(GITHUB_REPO_META_PATH, '.clowder/meta.enc');
  assert.equal(GITHUB_REPO_MEMBERS_PATH, '.clowder/members.json');
  assert.equal(GITHUB_REPO_KEY_WRAPS_DIR, '.clowder/key_wraps');
  assert.equal(GITHUB_REPO_ITEMS_DIR, '.clowder/items');
  assert.equal(GITHUB_REPO_TOMBSTONES_DIR, '.clowder/tombstones');
  assert.equal(GITHUB_REPO_PERSONAL_DEFAULT_NAME, 'clowder-personal-vault');

  assert.equal(githubKeyWrapPath('Alice-Dev'), '.clowder/key_wraps/alice-dev.enc');
  assert.equal(githubItemPath('host_550e8400-e29b-41d4-a716-446655440000'), '.clowder/items/host_550e8400-e29b-41d4-a716-446655440000.enc');
  assert.equal(githubTombstonePath('item-1.v2'), '.clowder/tombstones/item-1.v2.enc');

  assert.deepEqual(parseGitHubRepoPath('.clowder/meta.enc'), { kind: 'meta' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/members.json'), { kind: 'members' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/key_wraps/alice.enc'), { kind: 'key_wrap', githubLogin: 'alice' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/key_wraps/Alice.enc'), { kind: 'other' });
  assert.deepEqual(
    parseGitHubRepoPath('.clowder/key_wraps/invite-0123456789abcdef0123456789abcdef.enc'),
    { kind: 'invite_blob', inviteId: '0123456789abcdef0123456789abcdef' },
  );
  assert.deepEqual(parseGitHubRepoPath('.clowder/key_wraps/invite-nothex.enc'), { kind: 'other' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/items/abc_123.enc'), { kind: 'item', itemId: 'abc_123' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/tombstones/abc_123.enc'), { kind: 'tombstone', itemId: 'abc_123' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/items/../meta.enc'), { kind: 'other' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/items/a..enc'), { kind: 'other' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/items/CON.enc'), { kind: 'other' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/items/-flag.enc'), { kind: 'other' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/items/nested/a.enc'), { kind: 'other' });
  assert.deepEqual(parseGitHubRepoPath('.clowder/key_wraps/..enc'), { kind: 'other' });
  assert.deepEqual(parseGitHubRepoPath('README.md'), { kind: 'other' });

  for (const badId of [
    '',
    '.',
    '..',
    '.hidden',
    'a.',
    '-leading-dash',
    'CON',
    'con.txt',
    'NUL',
    'prn',
    'aux',
    'COM1',
    'lpt9.json',
    '../meta',
    'a/b',
    'a\\b',
    'host:1',
    'a..b',
    'space id',
  ]) {
    assert.equal(isValidGitHubItemId(badId), false, badId);
    assert.throws(() => githubItemPath(badId), TypeError, badId);
    assert.throws(() => githubTombstonePath(badId), TypeError, badId);
  }
  for (const badLogin of ['', '-alice', 'alice-', 'a--b', '../evil', 'a/b', 'a'.repeat(40)]) {
    assert.equal(isValidGitHubLogin(badLogin), false, badLogin);
    assert.throws(() => githubKeyWrapPath(badLogin), TypeError, badLogin);
  }
  assert.equal(isValidGitHubOwner('octocat'), true);
  assert.equal(normalizeGitHubLogin(' OctoCat '), 'octocat');
  assert.equal(isValidGitHubRepoName('my-team.vault_1'), true);
  assert.equal(isValidGitHubRepoName('..'), false);
  assert.equal(isValidGitHubRepoName('a/b'), false);
  assert.equal(isValidGitHubBranchName('main'), true);
  assert.equal(isValidGitHubBranchName('sync/v2'), true);
  assert.equal(isValidGitHubBranchName('../main'), false);
  assert.equal(isValidGitHubBranchName('main.lock'), false);
  assert.equal(isValidGitHubProjectId(P_GH), true);
  assert.equal(isValidGitHubProjectId('0123456789abcdef0123456789abcdef'), true);
  assert.equal(isValidGitHubProjectId('../bad'), false);
});

test('isValidGitHubItemId stays in strict parity with githubRepoFormat.ts and crypto.cjs', async () => {
  const { isSafeGitHubItemId } = await import('./githubRepoFormat.ts');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { checkSafeItemId } = require('../electron/bridges/githubRepo/crypto.cjs') as {
    checkSafeItemId: (id: unknown) => string;
  };
  const cryptoAccepts = (id: string): boolean => {
    try {
      checkSafeItemId(id);
      return true;
    } catch {
      return false;
    }
  };
  const samples = [
    '',
    '.',
    '..',
    '.a',
    'a.',
    'a..b',
    '-a',
    '_a',
    '0',
    'a',
    'item-1.v2',
    '_ok_1.2-3',
    'CON',
    'con',
    'Con.enc',
    'PRN',
    'AUX',
    'NUL',
    'COM1',
    'COM9.txt',
    'LPT1',
    'LPT9',
    'COM0',
    'CONSOLE',
    'a/b',
    'a\\b',
    'a:b',
    'a%2eb',
    'a\x00b',
    'a'.repeat(128),
    'a'.repeat(129),
  ];
  for (const sample of samples) {
    const contractOk = isValidGitHubItemId(sample);
    assert.equal(contractOk, isSafeGitHubItemId(sample), `format parity for ${JSON.stringify(sample)}`);
    assert.equal(contractOk, cryptoAccepts(sample), `crypto parity for ${JSON.stringify(sample)}`);
  }
});

test('GitHubRole <-> ClowderRole mapping and permission helpers', () => {
  assert.equal(githubRoleToClowderRole('admin'), 'owner');
  assert.equal(githubRoleToClowderRole('write'), 'editor');
  assert.equal(githubRoleToClowderRole('read'), 'viewer');

  assert.equal(clowderRoleToGitHubRole('owner'), 'admin');
  assert.equal(clowderRoleToGitHubRole('editor'), 'write');
  assert.equal(clowderRoleToGitHubRole('viewer'), 'read');

  assert.equal(normalizeGitHubPermissionToRole('admin'), 'admin');
  assert.equal(normalizeGitHubPermissionToRole('push'), 'write');
  assert.equal(normalizeGitHubPermissionToRole('maintain'), 'write');
  assert.equal(normalizeGitHubPermissionToRole('write'), 'write');
  assert.equal(normalizeGitHubPermissionToRole('pull'), 'read');
  assert.equal(normalizeGitHubPermissionToRole('triage'), 'read');
  assert.equal(normalizeGitHubPermissionToRole('read'), 'read');
  assert.equal(normalizeGitHubPermissionToRole('none'), null);

  assert.equal(githubRoleToApiPermission('admin'), 'admin');
  assert.equal(githubRoleToApiPermission('write'), 'push');
  assert.equal(githubRoleToApiPermission('read'), 'pull');

  assert.equal(canGitHubRoleWrite('admin'), true);
  assert.equal(canGitHubRoleWrite('write'), true);
  assert.equal(canGitHubRoleWrite('read'), false);
  assert.equal(canGitHubRoleManageMembers('admin'), true);
  assert.equal(canGitHubRoleManageMembers('write'), false);
  assert.equal(canGitHubRoleManageMembers('read'), false);

  assert.equal(isGitHubRole('admin'), true);
  assert.equal(isGitHubRole('owner'), false);
  assert.equal(isClowderRole('owner'), true);
  assert.equal(isClowderRole('admin'), false);
});

test('strict canonical base64url roundtrips and rejects non-canonical inputs', () => {
  for (const len of [0, 1, 2, 3, 4, 15, 16, 32, 64]) {
    const input = new Uint8Array(len).map((_, i) => (i * 37 + 13) & 0xff);
    const encoded = encodeBase64Url(input);
    assert.equal(encoded, Buffer.from(input).toString('base64url'));
    const decoded = decodeBase64Url(encoded);
    assert.ok(decoded);
    assert.deepEqual([...decoded], [...input]);
  }
  assert.equal(decodeBase64Url('abc='), null);
  assert.equal(decodeBase64Url('a+b/'), null);
  assert.equal(decodeBase64Url('a'), null);
  // Non-canonical trailing bits: 'AB' has trailing bits 0001 != 0.
  assert.equal(decodeBase64Url('AB'), null);
});

test('invite code clowder:gh:1:<base64url JSON> encode, decode, and validation', () => {
  const payload: GitHubInvitePayload = {
    owner: 'acme-ops',
    repo: 'infra-vault',
    projectId: P_GH,
    keyVersion: 2,
    inviteSecret: SECRET_16,
    invitedLogin: 'Bob-Admin',
    role: 'write',
  };

  const code = encodeGitHubInviteCode(payload);
  assert.ok(code.startsWith(GITHUB_INVITE_CODE_PREFIX));
  assert.equal(looksLikeGitHubInviteCode(code), true);
  assert.equal(looksLikeGitHubInviteCode('clowder:srv:abc'), false);

  const decoded = decodeGitHubInviteCode(`  ${code}\n`);
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.equal(decoded.version, 1);
    assert.deepEqual(decoded.payload, {
      ...payload,
      invitedLogin: 'bob-admin',
    });
  }

  // Without optional invitedLogin
  const openInvite: GitHubInvitePayload = {
    owner: 'acme-ops',
    repo: 'infra-vault',
    projectId: P_GH,
    keyVersion: 1,
    inviteSecret: SECRET_16,
    role: 'read',
  };
  const decodedOpen = decodeGitHubInviteCode(encodeGitHubInviteCode(openInvite));
  assert.equal(decodedOpen.ok, true);
  if (decodedOpen.ok) {
    assert.equal('invitedLogin' in decodedOpen.payload, false);
    assert.equal(decodedOpen.payload.role, 'read');
  }

  // Error cases
  assert.equal(decodeGitHubInviteCode('clowder:srv:1:abc').ok, false);
  const wrongVer = decodeGitHubInviteCode('clowder:gh:2:e30');
  assert.equal(wrongVer.ok, false);
  if (!wrongVer.ok) assert.equal(wrongVer.reason, 'unsupportedVersion');

  const badB64 = decodeGitHubInviteCode('clowder:gh:1:not+valid=');
  assert.equal(badB64.ok, false);
  if (!badB64.ok) assert.equal(badB64.reason, 'invalidEncoding');

  const badJson = decodeGitHubInviteCode(`clowder:gh:1:${encodeBase64Url(new TextEncoder().encode('{bad'))}`);
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.reason, 'invalidJson');

  const shortSecret = validateGitHubInvitePayload({ ...openInvite, inviteSecret: encodeBase64Url(new Uint8Array(8)) });
  assert.equal(shortSecret.ok, false);
  if (!shortSecret.ok) assert.equal(shortSecret.reason, 'invalidInviteSecret');

  const badRole = validateGitHubInvitePayload({ ...openInvite, role: 'owner' });
  assert.equal(badRole.ok, false);
  if (!badRole.ok) assert.equal(badRole.reason, 'invalidRole');

  const badKv = validateGitHubInvitePayload({ ...openInvite, keyVersion: 0 });
  assert.equal(badKv.ok, false);
  if (!badKv.ok) assert.equal(badKv.reason, 'invalidKeyVersion');

  assert.throws(() => encodeGitHubInviteCode({ ...openInvite, owner: '../evil' }), TypeError);
});

test('AAD framing is unambiguous and matches length-prefixed uint32 BE format', () => {
  const f1 = encodeAadFrame('ab', 'c');
  const f2 = encodeAadFrame('a', 'bc');
  assert.notDeepEqual([...f1], [...f2], 'length-prefixed framing prevents boundary collision');

  const itemAad = buildGitHubItemAad({ projectId: P_GH, itemId: 'host_1', revision: 3, keyVersion: 2 });
  assert.deepEqual([...itemAad], [...encodeAadFrame(GITHUB_AAD_DOMAIN_ITEM, P_GH, 'host_1', 3, 2)]);
  // Verify exact uint32 BE length prefix on first part ("clowder/gh/item/v1" = 18 bytes).
  assert.equal(new DataView(itemAad.buffer).getUint32(0, false), GITHUB_AAD_DOMAIN_ITEM.length);

  // Changing any bound field changes AAD.
  assert.notDeepEqual(
    [...itemAad],
    [...buildGitHubItemAad({ projectId: P_GH, itemId: 'host_1', revision: 4, keyVersion: 2 })],
  );
  assert.notDeepEqual(
    [...itemAad],
    [...buildGitHubItemAad({ projectId: P_GH, itemId: 'host_1', revision: 3, keyVersion: 3 })],
  );
  assert.notDeepEqual(
    [...itemAad],
    [...buildGitHubTombstoneAad({ projectId: P_GH, itemId: 'host_1', revision: 3, keyVersion: 2 })],
  );

  const metaAad = buildGitHubMetaAad({ projectId: P_GH, keyVersion: 2 });
  assert.deepEqual([...metaAad], [...encodeAadFrame(GITHUB_AAD_DOMAIN_META, P_GH, 2)]);

  // Key wrap AAD normalizes login case.
  assert.deepEqual(
    [...buildGitHubKeyWrapAad({ projectId: P_GH, keyVersion: 1, githubLogin: 'Alice' })],
    [...buildGitHubKeyWrapAad({ projectId: P_GH, keyVersion: 1, githubLogin: 'alice' })],
  );
});

test('envelope, meta, members, and key-wrap validators enforce wire contract', () => {
  const itemEnv: ItemEnvelope = {
    v: GITHUB_CRYPTO_VERSION,
    projectId: P_GH,
    itemId: 'host_1',
    kind: 'hosts',
    revision: 1,
    keyVersion: 1,
    alg: GITHUB_AEAD_ALG,
    iv: NONCE_12,
    ciphertext: CT_48,
    updatedBy: 'alice',
    updatedAt: 1_760_000_000_000,
  };
  assert.equal(validateItemEnvelope(itemEnv), true);
  assert.equal(validateItemEnvelope({ ...itemEnv, revision: 0 }), false);
  assert.equal(validateItemEnvelope({ ...itemEnv, iv: encodeBase64Url(new Uint8Array(11)) }), false);
  assert.equal(validateItemEnvelope({ ...itemEnv, itemId: '../escape' }), false);

  assert.equal(validateTombstoneEnvelope({
    v: 1,
    projectId: P_GH,
    itemId: 'host_1',
    revision: 2,
    keyVersion: 1,
    alg: GITHUB_AEAD_ALG,
    iv: NONCE_12,
    ciphertext: CT_48,
    deletedBy: 'alice',
    deletedAt: 1_760_000_000_500,
  }), true);

  assert.equal(validateMetaEnvelope({
    v: 1,
    projectId: P_GH,
    keyVersion: 1,
    alg: GITHUB_AEAD_ALG,
    iv: NONCE_12,
    ciphertext: CT_48,
    updatedBy: 'alice',
    updatedAt: 1_760_000_000_000,
  }), true);

  const metaPayload: MetaPayload = {
    v: 1,
    projectId: P_GH,
    spaceId: P_SPACE,
    projectName: 'Prod Team',
    groupPath: 'Prod',
    keyVersion: 1,
    syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
    owners: [{ githubLogin: 'alice', signPub: PUB_32 }],
    createdAt: 1_760_000_000_000,
    updatedAt: 1_760_000_000_000,
    updatedBy: 'alice',
  };
  assert.equal(validateMetaPayload(metaPayload), true);
  assert.equal(validateMetaPayload({ ...metaPayload, owners: [] }), false);
  assert.equal(validateMetaPayload({ ...metaPayload, spaceId: 'team' }), false);

  assert.equal(validateGitHubKeyWrapEnvelope({
    v: 1,
    projectId: P_GH,
    keyVersion: 1,
    recipientLogin: 'bob',
    ephemeralPub: PUB_32,
    alg: GITHUB_KEY_WRAP_ALG,
    iv: NONCE_12,
    ciphertext: CT_48,
    signerLogin: 'alice',
    signature: SIG_64,
    createdAt: 1_760_000_000_000,
  }), true);

  assert.equal(validateGitHubMembersFile({
    v: 1,
    projectId: P_GH,
    keyVersion: 1,
    updatedAt: 1_760_000_000_000,
    updatedBy: 'alice',
    members: [{
      githubLogin: 'alice',
      role: 'admin',
      boxPub: PUB_32,
      signPub: PUB_32,
      fingerprint: 'a1b2 c3d4 e5f6 0718',
      addedAt: 1_760_000_000_000,
      keyVersion: 1,
    }],
  }), true);

  assert.equal(isGitHubItemKind('aiRules'), true);
  assert.equal(categoryForGitHubItemKind('portForwardingRules'), 'portForwarding');
  assert.equal(validateItemPlaintext({
    v: 1,
    kind: 'notes',
    entityId: 'note-1',
    category: 'notes',
    data: { id: 'note-1', title: 'Runbook' },
    updatedBy: 'alice',
    updatedAt: 1_760_000_000_000,
  }), true);
});

test('clowderProjects registry supports GitHubProjectRecord cleanly alongside bucket and server entries', () => {
  const bucketEntry: ClowderProject = {
    id: P_BUCKET,
    uid: P_BUCKET,
    type: 'bucket',
    name: 'Legacy Bucket',
    fileName: `clowder-project-${P_BUCKET}.json`,
    createdAt: 100,
  };
  const ghRecord: GitHubProjectRecord = {
    id: P_GH,
    uid: P_SPACE,
    type: 'github_repo',
    kind: 'github_repo',
    name: 'GitHub Infra',
    createdAt: 200,
    owner: 'acme-ops',
    repo: 'infra-vault',
    branch: 'main',
    githubLogin: 'alice',
    role: 'admin',
    keyVersion: 1,
    syncCategories: { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES },
    extraFutureField: 'preserved',
  };

  assert.equal(isValidGitHubProjectRecord(ghRecord), true);
  assert.equal(getClowderProjectProviderKind(ghRecord), 'github_repo');
  assert.equal(getClowderProjectProviderKind(bucketEntry), 'bucket');

  let registry: ClowderProjectsRegistry = addClowderProject(null, bucketEntry);
  registry = addClowderGitHubProject(registry, ghRecord);

  assert.deepEqual(listClowderProjectEntries(registry).map((e) => e.status), ['bucket', 'github_repo']);
  assert.deepEqual(listClowderBucketProjects(registry).map((p) => p.id), [P_BUCKET]);
  assert.deepEqual(listClowderGitHubProjects(registry).map((p) => p.id), [P_GH]);
  assert.deepEqual(listClowderSyncProjects(registry).map((p) => [p.id, p.type]), [
    [P_BUCKET, 'bucket'],
    [P_GH, 'github_repo'],
  ]);

  const found = findClowderProjectEntry(registry, P_GH);
  assert.equal(found?.status, 'github_repo');
  if (found?.status === 'github_repo') {
    assert.equal(found.project.extraFutureField, 'preserved');
    assert.equal(found.project.kind, 'github_repo');
  }

  // Entry with only `kind: 'github_repo'` (without `type`) is accepted and normalized.
  const kindOnlyReg: ClowderProjectsRegistry = {
    v: 1,
    projects: [{
      id: P_GH,
      uid: P_SPACE,
      kind: 'github_repo',
      name: 'Kind Only',
      createdAt: 200,
      owner: 'acme-ops',
      repo: 'infra-vault',
      branch: 'main',
      githubLogin: 'alice',
      role: 'write',
      keyVersion: 1,
    }],
  };
  const kindEntry = findClowderProjectEntry(kindOnlyReg, P_GH);
  assert.equal(kindEntry?.status, 'github_repo');
  if (kindEntry?.status === 'github_repo') {
    assert.equal(kindEntry.project.type, 'github_repo');
    assert.equal(kindEntry.project.kind, 'github_repo');
  }

  // Duplicate id, duplicate space uid, duplicate owner/repo@branch, and Freedom `team` id are rejected.
  assert.throws(() => addClowderGitHubProject(registry, ghRecord), /already in the registry/);
  assert.throws(() => addClowderGitHubProject(registry, { ...ghRecord, id: 'pzzzzzzzzzzzzzzz' }), /already here/);
  assert.throws(() => addClowderGitHubProject(registry, {
    ...ghRecord,
    id: 'pzzzzzzzzzzzzzzz',
    owner: 'other-org',
    repo: 'other-repo',
  }), /space/);
  assert.throws(() => addClowderGitHubProject(null, { ...ghRecord, id: 'team' }), TypeError);
  assert.throws(() => addClowderGitHubProject(null, { ...ghRecord, keyVersion: 0 }), TypeError);

  // Role, name, keyVersion (monotonic only), and syncCategories updates.
  const renamed = withClowderProjectName(registry, P_GH, '  Infra v2 ');
  assert.ok(renamed);
  assert.equal((renamed.projects[1] as GitHubProjectRecord).name, 'Infra v2');

  const demoted = withClowderGitHubProjectRole(renamed, P_GH, 'read');
  assert.ok(demoted);
  assert.equal((demoted.projects[1] as GitHubProjectRecord).role, 'read');
  assert.equal(withClowderGitHubProjectRole(demoted, P_GH, 'read'), null);
  assert.equal(withClowderGitHubProjectRole(demoted, P_GH, 'owner'), null);

  const rotated = withClowderGitHubProjectKeyVersion(demoted, P_GH, 2);
  assert.ok(rotated);
  assert.equal((rotated.projects[1] as GitHubProjectRecord).keyVersion, 2);
  // Anti-rollback: cannot lower or repeat keyVersion.
  assert.equal(withClowderGitHubProjectKeyVersion(rotated, P_GH, 1), null);
  assert.equal(withClowderGitHubProjectKeyVersion(rotated, P_GH, 2), null);

  const catsUpdated = withClowderProjectSyncCategories(rotated, P_GH, { aiRules: false });
  assert.ok(catsUpdated);
  assert.equal((catsUpdated.projects[1] as GitHubProjectRecord).syncCategories?.aiRules, false);
  assert.equal((catsUpdated.projects[1] as GitHubProjectRecord).syncCategories?.notes, true);
});

test('global IPC bridge types compile cleanly for githubRepo and vpsDeploy', () => {
  type AssertTrue<T extends true> = T;
  type HasGitHubRepo = NonNullable<NetcattyBridge['githubRepo']> extends {
    startDeviceAuth: unknown;
    pollDeviceAuth: unknown;
    getAuthStatus: unknown;
    signOut: unknown;
    createPrivateRepo: unknown;
    listRepos: unknown;
    getRepoInfo: unknown;
    ensurePersonalRepo: unknown;
    getTree: unknown;
    getFile: unknown;
    putFile: unknown;
    deleteFile: unknown;
    listCommits: unknown;
    getCommitSnapshot: unknown;
    listCollaborators: unknown;
    setCollaboratorRole: unknown;
    removeCollaborator: unknown;
    encryptItem: unknown;
    decryptItem: unknown;
    createInvite: unknown;
    acceptInvite: unknown;
    rotateProjectKey: unknown;
    getPins: unknown;
    verifyPin: unknown;
  } ? true : false;
  type HasVpsDeploy = NonNullable<NetcattyBridge['vpsDeploy']> extends {
    preflight: unknown;
    deploy: unknown;
    cancel: unknown;
    status: unknown;
    doctor: unknown;
    onProgress: unknown;
  } ? true : false;

  const checkGh: AssertTrue<HasGitHubRepo> = true;
  const checkVps: AssertTrue<HasVpsDeploy> = true;
  assert.equal(checkGh && checkVps, true);
});
