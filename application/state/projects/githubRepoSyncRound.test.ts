import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  decodeBase64Url,
  encodeBase64Url,
  GITHUB_AEAD_ALG,
  GITHUB_CRYPTO_VERSION,
  githubItemPath,
  githubTombstonePath,
  type GitHubRole,
  type ItemEnvelope,
  type ItemPlaintext,
  type MetaEnvelope,
  type MetaPayload,
  type TombstoneEnvelope,
  type TombstonePlaintext,
} from '../../../domain/githubRepoContract.ts';
import type {
  GitHubRepoTreeEntry,
  NetcattyGitHubRepoBridge,
} from '../../../types/global/netcatty-bridge-github-repo.ts';
import {
  GitHubRepoAdapter,
  GitHubRepoClientError,
} from '../../../infrastructure/services/adapters/GitHubRepoAdapter.ts';
import { createMemoryGitHubSyncCacheStore } from './githubRepoManager.ts';
import {
  encodeGitHubItemId,
  extractSanitizedAiRules,
  GITHUB_SHRINK_LIMIT,
  runGitHubRepoSyncRound,
  type GitHubSyncConflict,
  type GitHubSyncVaultPayload,
} from './githubRepoSyncRound.ts';

// ---------------------------------------------------------------------------
// Lightweight in-memory Wave 0 NetcattyGitHubRepoBridge fixture
// ---------------------------------------------------------------------------

class MiniGitHubRepoFixture {
  files = new Map<string, { sha: string; content: string }>();
  role: GitHubRole = 'write';
  forceWrite403 = false;
  getFileCalls: string[] = [];
  putFileCalls: string[] = [];
  deleteFileCalls: string[] = [];
  pinnedKeyVersion = 0;
  private commitCounter = 0;
  beforePut?: (path: string, content: string) => void;

  private shaOf(content: string): string {
    return crypto.createHash('sha1').update(content).digest('hex');
  }

  private encodeEnvelopePayload(obj: unknown): string {
    return encodeBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
  }

  private decodeEnvelopePayload<T>(ciphertext: string): T {
    const bytes = decodeBase64Url(ciphertext);
    if (!bytes) throw new Error('Invalid base64url ciphertext');
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }

  setItemFile(projectId: string, itemId: string, plaintext: ItemPlaintext, revision: number, keyVersion = 1): string {
    const env: ItemEnvelope = {
      v: GITHUB_CRYPTO_VERSION,
      projectId,
      itemId,
      kind: plaintext.kind,
      revision,
      keyVersion,
      alg: GITHUB_AEAD_ALG,
      iv: encodeBase64Url(crypto.randomBytes(12)),
      ciphertext: this.encodeEnvelopePayload(plaintext),
      updatedBy: plaintext.updatedBy,
      updatedAt: plaintext.updatedAt,
    };
    const content = JSON.stringify(env);
    const sha = this.shaOf(content);
    this.files.set(githubItemPath(itemId), { sha, content });
    return sha;
  }

  setMetaFile(meta: MetaPayload): string {
    const env: MetaEnvelope = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: meta.projectId,
      keyVersion: meta.keyVersion,
      alg: GITHUB_AEAD_ALG,
      iv: encodeBase64Url(crypto.randomBytes(12)),
      ciphertext: this.encodeEnvelopePayload(meta),
      updatedBy: meta.updatedBy,
      updatedAt: meta.updatedAt,
    };
    const content = JSON.stringify(env);
    const sha = this.shaOf(content);
    this.files.set('.clowder/meta.enc', { sha, content });
    return sha;
  }

  bridge(): NetcattyGitHubRepoBridge {
    const partial: Partial<NetcattyGitHubRepoBridge> = {
      getRepoInfo: async ({ owner, repo }) => ({
        ok: true,
        repo: {
          id: 1,
          owner,
          repo,
          fullName: `${owner}/${repo}`,
          private: true,
          defaultBranch: 'main',
          htmlUrl: `https://github.com/${owner}/${repo}`,
          role: this.role,
        },
      }),
      getTree: async ({ branch }) => {
        const entries: GitHubRepoTreeEntry[] = [];
        for (const [path, file] of this.files) {
          entries.push({ path, sha: file.sha, type: 'blob', mode: '100644', size: file.content.length });
        }
        return {
          ok: true,
          commitSha: `commit-${this.commitCounter}`,
          treeSha: this.shaOf(JSON.stringify([...this.files.entries()].sort())),
          branch: branch ?? 'main',
          truncated: false,
          entries,
        };
      },
      getFile: async ({ path }) => {
        this.getFileCalls.push(path);
        const f = this.files.get(path);
        if (!f) return { ok: true, exists: false, path };
        return { ok: true, exists: true, path, sha: f.sha, content: f.content, encoding: 'utf8', size: f.content.length };
      },
      putFile: async ({ path, content, sha }) => {
        this.putFileCalls.push(path);
        if (this.beforePut) {
          const hook = this.beforePut;
          this.beforePut = undefined;
          hook(path, content);
        }
        if (this.forceWrite403 || this.role === 'read') {
          return { ok: false, error: { code: 'read_only_forbidden', status: 403, message: 'Read-only access' } };
        }
        const existing = this.files.get(path);
        if (existing && sha !== existing.sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch' } };
        }
        if (!existing && sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'Unexpected SHA for new file' } };
        }
        const nextSha = this.shaOf(content);
        this.commitCounter += 1;
        this.files.set(path, { sha: nextSha, content });
        return { ok: true, path, sha: nextSha, commitSha: `commit-${this.commitCounter}` };
      },
      deleteFile: async ({ path, sha }) => {
        this.deleteFileCalls.push(path);
        if (this.forceWrite403 || this.role === 'read') {
          return { ok: false, error: { code: 'read_only_forbidden', status: 403, message: 'Read-only access' } };
        }
        const existing = this.files.get(path);
        if (!existing) return { ok: false, error: { code: 'not_found', status: 404, message: 'Not found' } };
        if (existing.sha !== sha) {
          return { ok: false, error: { code: 'conflict', status: 409, message: 'SHA mismatch on delete' } };
        }
        this.files.delete(path);
        this.commitCounter += 1;
        return { ok: true, path, commitSha: `commit-${this.commitCounter}` };
      },
      encryptItem: async ({ projectId, itemId, revision, keyVersion, plaintext, updatedBy, updatedAt, isTombstone }) => {
        const kv = keyVersion ?? 1;
        const ts = updatedAt ?? Date.now();
        if (isTombstone) {
          const env: TombstoneEnvelope = {
            v: GITHUB_CRYPTO_VERSION,
            projectId,
            itemId,
            kind: plaintext.kind,
            revision,
            keyVersion: kv,
            alg: GITHUB_AEAD_ALG,
            iv: encodeBase64Url(crypto.randomBytes(12)),
            ciphertext: this.encodeEnvelopePayload(plaintext),
            deletedBy: updatedBy,
            deletedAt: ts,
          };
          return { ok: true, envelope: env, keyVersion: kv };
        }
        const env: ItemEnvelope = {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          itemId,
          kind: plaintext.kind,
          revision,
          keyVersion: kv,
          alg: GITHUB_AEAD_ALG,
          iv: encodeBase64Url(crypto.randomBytes(12)),
          ciphertext: this.encodeEnvelopePayload(plaintext),
          updatedBy,
          updatedAt: ts,
        };
        return { ok: true, envelope: env, keyVersion: kv };
      },
      decryptItem: async ({ envelope }) => ({
        ok: true,
        plaintext: this.decodeEnvelopePayload<ItemPlaintext | TombstonePlaintext>(envelope.ciphertext),
        keyVersion: envelope.keyVersion,
      }),
      encryptMeta: async ({ projectId, keyVersion, meta, updatedBy, updatedAt }) => {
        const kv = keyVersion ?? meta.keyVersion;
        const env: MetaEnvelope = {
          v: GITHUB_CRYPTO_VERSION,
          projectId,
          keyVersion: kv,
          alg: GITHUB_AEAD_ALG,
          iv: encodeBase64Url(crypto.randomBytes(12)),
          ciphertext: this.encodeEnvelopePayload(meta),
          updatedBy,
          updatedAt: updatedAt ?? meta.updatedAt,
        };
        return { ok: true, envelope: env, keyVersion: kv };
      },
      decryptMeta: async ({ envelope }) => ({
        ok: true,
        meta: this.decodeEnvelopePayload<MetaPayload>(envelope.ciphertext),
        keyVersion: envelope.keyVersion,
      }),
      verifyPin: async ({ keyVersion }) => {
        if (this.pinnedKeyVersion > 0 && keyVersion < this.pinnedKeyVersion) {
          return {
            ok: true,
            status: 'project_key_rollback',
            pinnedKeyVersion: this.pinnedKeyVersion,
            reason: 'Key rollback rejected',
          };
        }
        this.pinnedKeyVersion = Math.max(this.pinnedKeyVersion, keyVersion);
        return { ok: true, status: 'verified', pinnedKeyVersion: this.pinnedKeyVersion };
      },
    };
    return partial as NetcattyGitHubRepoBridge;
  }
}

const makeHost = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: `Host ${id}`,
  hostname: `${id}.internal`,
  port: 22,
  username: 'root',
  group: 'Team',
  tags: [],
  os: 'linux',
  ...extra,
}) as NonNullable<GitHubSyncVaultPayload['hosts']>[number];

const makeNote = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Note ${id}`,
  content: `Body ${id}`,
  group: 'Team',
  updatedAt: 1000,
  ...extra,
}) as unknown as NonNullable<GitHubSyncVaultPayload['notes']>[number];

const PROJECT_ID = 'pabcdefghijklmo' as const;

test('incremental Git Tree diffing downloads ONLY changed blobs on subsequent rounds', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });
  const store = createMemoryGitHubSyncCacheStore();

  const initialPayload: GitHubSyncVaultPayload = {
    teamGroupPath: 'Team',
    hosts: [makeHost('h1'), makeHost('h2'), makeHost('h3'), makeHost('h4')],
  };
  const firstPush = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: createMemoryGitHubSyncCacheStore(),
    localPayload: initialPayload,
    actorLogin: 'alice',
  });
  assert.equal(firstPush.status, 'pushed');
  assert.equal(firstPush.stats.pushedItems, 5); // 4 hosts + paths

  fixture.getFileCalls = [];
  let localB: GitHubSyncVaultPayload = { teamGroupPath: 'Team', hosts: [] };
  const pull1 = await runGitHubRepoSyncRound({
    adapter,
    target,
    store,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });
  assert.equal(pull1.status, 'pulled');
  assert.equal(pull1.stats.downloadedItems, 5);
  assert.equal(localB.hosts?.length, 4);

  // Remote changes ONLY h2 (rev 2)
  const h2Id = encodeGitHubItemId('hosts', 'h2');
  fixture.setItemFile(PROJECT_ID, h2Id, {
    v: GITHUB_CRYPTO_VERSION,
    kind: 'hosts',
    entityId: 'h2',
    category: 'hosts',
    data: makeHost('h2', { username: 'deploy' }),
    updatedBy: 'alice',
    updatedAt: 2000,
  }, 2, 1);

  fixture.getFileCalls = [];
  const pull2 = await runGitHubRepoSyncRound({
    adapter,
    target,
    store,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });
  assert.equal(pull2.status, 'pulled');
  assert.equal(pull2.stats.downloadedItems, 1);
  assert.ok(pull2.stats.skippedUnchangedBlobs >= 5);
  assert.deepEqual(fixture.getFileCalls, [githubItemPath(h2Id)]);
  assert.equal(localB.hosts?.find((h) => h.id === 'h2')?.username, 'deploy');
});

test('missing file without tombstone NEVER silently wipes local item; explicit tombstone deletes or prompts on local edit', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });
  const storeA = createMemoryGitHubSyncCacheStore();
  const storeB = createMemoryGitHubSyncCacheStore();

  const payloadA: GitHubSyncVaultPayload = { teamGroupPath: 'Team', hosts: [makeHost('h1'), makeHost('h2')] };
  await runGitHubRepoSyncRound({ adapter, target, store: storeA, localPayload: payloadA, actorLogin: 'alice' });

  let localB: GitHubSyncVaultPayload = { teamGroupPath: 'Team', hosts: [] };
  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });
  assert.equal(localB.hosts?.length, 2);

  // Silent disappearance of h1 WITHOUT a tombstone -> NEVER delete local h1!
  const h1Id = encodeGitHubItemId('hosts', 'h1');
  fixture.files.delete(githubItemPath(h1Id));

  fixture.role = 'read';
  const missingCheck = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });
  assert.equal(missingCheck.stats.missingWithoutTombstone, 1);
  assert.equal(localB.hosts?.length, 2);

  // Alice explicitly deletes h1 & h2 (writes explicit tombstones)
  fixture.role = 'write';
  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeA,
    localPayload: { teamGroupPath: 'Team', hosts: [] },
    actorLogin: 'alice',
    now: () => 5000,
  });
  assert.ok(fixture.files.has(`.clowder/tombstones/${h1Id}.enc`));
  assert.ok(fixture.files.has(`.clowder/tombstones/${encodeGitHubItemId('hosts', 'h2')}.enc`));

  // Bob edits h2 locally newer while leaving h1 unchanged
  localB = {
    ...localB,
    hosts: [makeHost('h1'), makeHost('h2', { label: 'Bob Edited Newer' })],
  };
  const conflicts: GitHubSyncConflict[] = [];
  const resB = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    localModifiedAt: { [encodeGitHubItemId('hosts', 'h2')]: 6000 },
    keepConflicts: (found) => { conflicts.push(...found); },
    applyPayload: (p) => { localB = p; },
  });

  assert.equal(localB.hosts?.some((h) => h.id === 'h1'), false);
  assert.equal(localB.hosts?.some((h) => h.id === 'h2'), true);
  assert.equal(resB.conflicts.length, 1);
  assert.equal(conflicts[0].conflictType, 'remote-delete-local-edit');
  assert.equal(conflicts[0].key, 'h2');
});

test('CAS 409 SHA conflict auto-merges non-overlapping fields and surfaces structured Rule K conflict on same-field clash', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });
  const storeB = createMemoryGitHubSyncCacheStore();

  const basePayload: GitHubSyncVaultPayload = {
    teamGroupPath: 'Team',
    hosts: [makeHost('h1', { label: 'Base1', username: 'root', port: 22 }), makeHost('h2', { label: 'Base2', port: 22 })],
  };
  await runGitHubRepoSyncRound({ adapter, target, store: storeB, localPayload: basePayload, actorLogin: 'bob' });

  const h1Id = encodeGitHubItemId('hosts', 'h1');
  const h2Id = encodeGitHubItemId('hosts', 'h2');
  fixture.beforePut = () => {
    fixture.setItemFile(PROJECT_ID, h1Id, {
      v: GITHUB_CRYPTO_VERSION,
      kind: 'hosts',
      entityId: 'h1',
      category: 'hosts',
      data: makeHost('h1', { label: 'Base1', username: 'alice-ops', port: 22 }),
      updatedBy: 'alice',
      updatedAt: 2000,
    }, 2, 1);
    fixture.setItemFile(PROJECT_ID, h2Id, {
      v: GITHUB_CRYPTO_VERSION,
      kind: 'hosts',
      entityId: 'h2',
      category: 'hosts',
      data: makeHost('h2', { label: 'Alice-Label', port: 22 }),
      updatedBy: 'alice',
      updatedAt: 2000,
    }, 2, 1);
  };

  let localB: GitHubSyncVaultPayload = {
    teamGroupPath: 'Team',
    hosts: [
      makeHost('h1', { label: 'Base1', username: 'root', port: 2222 }),
      makeHost('h2', { label: 'Bob-Label', port: 2200 }),
    ],
  };

  const eventOrder: string[] = [];
  const conflicts: GitHubSyncConflict[] = [];
  const res = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    keepConflicts: (found) => {
      eventOrder.push('keepConflicts');
      conflicts.push(...found);
    },
    applyPayload: (p) => {
      eventOrder.push('applyPayload');
      localB = p;
    },
  });

  assert.equal(res.status, 'merged');
  assert.ok(res.stats.casRetries >= 2);
  assert.equal(res.stats.autoMergedItems, 1);
  assert.deepEqual(eventOrder, ['keepConflicts', 'applyPayload']);

  const h1 = localB.hosts?.find((h) => h.id === 'h1');
  assert.equal(h1?.username, 'alice-ops');
  assert.equal(h1?.port, 2222);

  const h2 = localB.hosts?.find((h) => h.id === 'h2');
  assert.equal(h2?.label, 'Alice-Label');
  assert.equal(h2?.port, 2200);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].conflictType, 'field-conflict');
  assert.equal(conflicts[0].key, 'h2');
  assert.deepEqual(conflicts[0].fields, ['label']);
});

test('viewer role and mid-round HTTP 403 enter clean read-only mode with zero retry loops and intact local view', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });

  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: createMemoryGitHubSyncCacheStore(),
    localPayload: { teamGroupPath: 'Team', hosts: [makeHost('h1')] },
    actorLogin: 'alice',
  });

  fixture.role = 'read';
  fixture.putFileCalls = [];
  let localCarol: GitHubSyncVaultPayload = { teamGroupPath: 'Team', hosts: [makeHost('h-local')] };
  const viewerRes = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: createMemoryGitHubSyncCacheStore(),
    localPayload: localCarol,
    actorLogin: 'carol',
    applyPayload: (p) => { localCarol = p; },
  });
  assert.equal(viewerRes.readOnly, true);
  assert.equal(viewerRes.role, 'read');
  assert.equal(viewerRes.status, 'pulled');
  assert.equal(fixture.putFileCalls.length, 0);
  assert.equal(viewerRes.blockedLocalChangesCount, 1);
  assert.deepEqual(localCarol.hosts?.map((h) => h.id).sort(), ['h-local', 'h1']);

  fixture.role = 'write';
  fixture.forceWrite403 = true;
  fixture.putFileCalls = [];
  const notedRoles: GitHubRole[] = [];
  const res403 = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: createMemoryGitHubSyncCacheStore(),
    localPayload: { teamGroupPath: 'Team', hosts: [makeHost('h1'), makeHost('b1'), makeHost('b2'), makeHost('b3')] },
    actorLogin: 'bob',
    role: 'write',
    fetchRole: false,
    noteRole: (r) => notedRoles.push(r),
  });
  assert.equal(res403.readOnly, true);
  assert.equal(res403.role, 'read');
  assert.equal(res403.roleDowngraded, true);
  assert.deepEqual(notedRoles, ['read']);
  assert.equal(fixture.putFileCalls.length, 1);
  assert.ok(res403.blockedLocalChangesCount >= 3);
});

test('disabled ProjectSyncCategories NEVER push, NEVER tombstone remote items, and AI API keys are hard-stripped', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });
  const storeA = createMemoryGitHubSyncCacheStore();
  const storeB = createMemoryGitHubSyncCacheStore();

  const alicePayload: GitHubSyncVaultPayload = {
    teamGroupPath: 'Team',
    hosts: [makeHost('h1')],
    notes: [makeNote('n1'), makeNote('n2')],
    settings: {
      ai: {
        providers: [{ id: 'openai', apiKey: 'sk-SUPER-SECRET-KEY' }],
        activeProviderId: 'openai',
        webSearchConfig: { apiKey: 'tavily-secret' },
        commandBlocklist: ['rm -rf /'],
        quickMessages: [{ id: 'q1', label: 'Check disk', prompt: 'df -h' }],
        hostPermissions: [{ hostId: 'h1', mode: 'confirm' }],
      },
    },
  };
  await runGitHubRepoSyncRound({ adapter, target, store: storeA, localPayload: alicePayload, actorLogin: 'alice' });

  for (const [, file] of fixture.files) {
    assert.equal(file.content.includes('sk-SUPER-SECRET-KEY'), false);
    assert.equal(file.content.includes('tavily-secret'), false);
  }

  const cleanAi = extractSanitizedAiRules(alicePayload.settings?.ai);
  assert.deepEqual(cleanAi?.commandBlocklist, ['rm -rf /']);
  assert.equal('providers' in (cleanAi as unknown as Record<string, unknown>), false);

  let localB: GitHubSyncVaultPayload = { teamGroupPath: 'Team', hosts: [] };
  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });
  assert.equal(localB.notes?.length, 2);

  localB = {
    ...localB,
    notes: [makeNote('n-local')],
    settings: { ai: { commandBlocklist: ['local-only-block'] } },
  };
  fixture.putFileCalls = [];
  fixture.deleteFileCalls = [];

  const resDisabled = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    syncCategories: { notes: false, aiRules: false },
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });

  assert.equal(resDisabled.stats.pushedItems, 0);
  assert.equal(resDisabled.stats.pushedTombstones, 0);
  assert.equal(fixture.putFileCalls.length, 0);
  assert.equal(fixture.deleteFileCalls.length, 0);
  assert.ok(fixture.files.has(githubItemPath(encodeGitHubItemId('notes', 'n1'))));
  assert.ok(fixture.files.has(githubItemPath(encodeGitHubItemId('notes', 'n2'))));
  assert.equal(fixture.files.has(githubItemPath(encodeGitHubItemId('notes', 'n-local'))), false);
});

test('anti-rollback rejects keyVersion downgrade and C5 shrink guard blocks bulk tombstone wipe', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });
  const store = createMemoryGitHubSyncCacheStore();

  const manyHosts = Array.from({ length: GITHUB_SHRINK_LIMIT + 2 }, (_, i) => makeHost(`h-${i}`));
  await runGitHubRepoSyncRound({
    adapter,
    target,
    store,
    localPayload: { teamGroupPath: 'Team', hosts: manyHosts },
    actorLogin: 'alice',
  });

  fixture.deleteFileCalls = [];
  const blocked = await runGitHubRepoSyncRound({
    adapter,
    target,
    store,
    localPayload: { teamGroupPath: 'Team', hosts: [] },
    actorLogin: 'alice',
  });
  assert.equal(blocked.status, 'shrink_blocked');
  assert.equal(blocked.shrinkBlocked, true);
  assert.equal(blocked.finding?.suspicious, true);
  assert.equal(fixture.deleteFileCalls.length, 0);

  // Pin keyVersion=3 in cache & pin store, then serve meta.enc with keyVersion=2 -> anti-rollback blocks sync!
  const cache = (await store.read())!;
  cache.keyVersion = 3;
  cache.metaSha = 'old-sha';
  await store.write(cache);
  fixture.pinnedKeyVersion = 3;
  fixture.setMetaFile({
    v: GITHUB_CRYPTO_VERSION,
    projectId: PROJECT_ID,
    spaceId: PROJECT_ID,
    projectName: 'Proj',
    keyVersion: 2,
    owners: [{ githubLogin: 'alice', signPub: encodeBase64Url(crypto.randomBytes(32)) }],
    createdAt: 1,
    updatedAt: 2,
    updatedBy: 'alice',
  });

  await assert.rejects(
    runGitHubRepoSyncRound({
      adapter,
      target,
      store,
      localPayload: { teamGroupPath: 'Team', hosts: manyHosts },
      actorLogin: 'alice',
    }),
    (err: unknown) => err instanceof GitHubRepoClientError && err.code === 'project_key_rollback',
  );
});

test('bridges payload.aiRules <-> settings.ai without leaking API keys and strips/preserves inline host.sftpBookmarks when sftpBookmarks=false', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });
  const storeA = createMemoryGitHubSyncCacheStore();
  const storeB = createMemoryGitHubSyncCacheStore();

  const hostWithBookmarks = {
    ...makeHost('h-sftp'),
    sftpBookmarks: [{ id: 'bm-1', label: 'Logs', path: '/var/log' }],
  };
  const alicePayload: GitHubSyncVaultPayload = {
    teamGroupPath: 'Team',
    hosts: [hostWithBookmarks],
    aiRules: {
      commandBlocklist: ['dd if=/dev/zero'],
      webSearchEnabled: true,
    } as never,
    settings: {
      ai: {
        providers: [{ id: 'openai', apiKey: 'sk-NEVER-PUSH' }],
      },
    },
  };

  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeA,
    localPayload: alicePayload,
    syncCategories: { sftpBookmarks: false, aiRules: true },
    actorLogin: 'alice',
  });

  for (const [, file] of fixture.files) {
    assert.equal(file.content.includes('sk-NEVER-PUSH'), false, 'must never leak AI API key');
    const decoded = JSON.parse(Buffer.from(JSON.parse(file.content).ciphertext, 'base64url').toString('utf8'));
    if (decoded?.kind === 'hosts') {
      assert.equal(decoded.data.sftpBookmarks, undefined, 'inline host.sftpBookmarks must be stripped when sftpBookmarks=false');
    }
  }

  let bobPayload: GitHubSyncVaultPayload = {
    teamGroupPath: 'Team',
    hosts: [{ ...makeHost('h-sftp'), sftpBookmarks: [{ id: 'bob-bm', label: 'BobLocal', path: '/home/bob' }] } as never],
    settings: {
      ai: {
        providers: [{ id: 'anthropic', apiKey: 'sk-bob-local' }],
      },
    },
  };
  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: bobPayload,
    syncCategories: { sftpBookmarks: false, aiRules: true },
    actorLogin: 'bob',
    applyPayload: (p) => { bobPayload = p; },
  });

  // aiRules roundtrips into BOTH payload.aiRules and payload.settings.ai while keeping Bob's local providers
  assert.deepEqual(bobPayload.aiRules?.commandBlocklist, ['dd if=/dev/zero']);
  assert.deepEqual(bobPayload.settings?.ai?.commandBlocklist, ['dd if=/dev/zero']);
  assert.deepEqual(bobPayload.settings?.ai?.providers, [{ id: 'anthropic', apiKey: 'sk-bob-local' }]);
  // Bob's inline host.sftpBookmarks is preserved when sftpBookmarks=false
  assert.deepEqual((bobPayload.hosts?.[0] as { sftpBookmarks?: unknown }).sftpBookmarks, [{ id: 'bob-bm', label: 'BobLocal', path: '/home/bob' }]);
});

test('handles concurrent tombstone 409 conflict cleanly and updates baseData on 2nd consecutive CAS 409 retry', async () => {
  const fixture = new MiniGitHubRepoFixture();
  const adapter = new GitHubRepoAdapter(fixture.bridge());
  const target = adapter.createTeamTarget({ owner: 'alice', repo: 'proj', projectId: PROJECT_ID });
  const storeA = createMemoryGitHubSyncCacheStore();
  const storeB = createMemoryGitHubSyncCacheStore();

  const initialHost = makeHost('h-cas', { label: 'Base', username: 'root', port: 22 });
  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeA,
    localPayload: { teamGroupPath: 'Team', hosts: [initialHost, makeHost('h-del')] },
    actorLogin: 'alice',
  });

  let localB: GitHubSyncVaultPayload = { teamGroupPath: 'Team', hosts: [] };
  await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });

  // 1. Two consecutive CAS 409 conflicts on h-cas with non-overlapping fields (Alice updates username on 1st race, label on 2nd race; Bob updates port)
  const hCasId = encodeGitHubItemId('hosts', 'h-cas');
  const hCasPath = githubItemPath(hCasId);
  let casRaceCount = 0;
  fixture.beforePut = (path) => {
    if (path !== hCasPath) return;
    casRaceCount += 1;
    if (casRaceCount === 1) {
      fixture.setItemFile(
        PROJECT_ID,
        hCasId,
        { v: 1, kind: 'hosts', entityId: 'h-cas', category: 'hosts', data: makeHost('h-cas', { label: 'Base', username: 'alice-1', port: 22 }), updatedBy: 'alice', updatedAt: 10 },
        2,
      );
      // Schedule a 2nd concurrent push before Bob's 1st retry!
      fixture.beforePut = (path2) => {
        if (path2 !== hCasPath) return;
        casRaceCount += 1;
        fixture.setItemFile(
          PROJECT_ID,
          hCasId,
          { v: 1, kind: 'hosts', entityId: 'h-cas', category: 'hosts', data: makeHost('h-cas', { label: 'Alice-2', username: 'alice-1', port: 22 }), updatedBy: 'alice', updatedAt: 20 },
          3,
        );
      };
    }
  };

  localB = {
    teamGroupPath: 'Team',
    hosts: [makeHost('h-cas', { label: 'Base', username: 'root', port: 2222 }), makeHost('h-del')],
  };
  const casRes = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });
  assert.equal(casRaceCount, 2);
  assert.equal(casRes.conflicts.length, 0, '2nd consecutive CAS retry must merge cleanly using updated baseData without false conflict');
  const mergedCas = localB.hosts?.find((h) => h.id === 'h-cas');
  assert.equal(mergedCas?.username, 'alice-1');
  assert.equal(mergedCas?.label, 'Alice-2');
  assert.equal(mergedCas?.port, 2222);

  // 2. Concurrent tombstone creation race (409 conflict on writeEncryptedTombstone) resolves cleanly without crashing
  const hDelId = encodeGitHubItemId('hosts', 'h-del');
  const hDelTombPath = githubTombstonePath(hDelId);
  fixture.beforePut = (path) => {
    if (path !== hDelTombPath) return;
    const tombPlain: TombstonePlaintext = {
      v: 1,
      kind: 'hosts',
      entityId: 'h-del',
      category: 'hosts',
      deletedBy: 'alice',
      deletedAt: 50,
    };
    const env: TombstoneEnvelope = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: PROJECT_ID,
      itemId: hDelId,
      kind: 'hosts',
      revision: 3,
      keyVersion: 1,
      alg: GITHUB_AEAD_ALG,
      iv: encodeBase64Url(crypto.randomBytes(12)),
      ciphertext: encodeBase64Url(new TextEncoder().encode(JSON.stringify(tombPlain))),
      deletedBy: 'alice',
      deletedAt: 50,
    };
    const raw = JSON.stringify(env);
    fixture.files.set(hDelTombPath, { sha: crypto.createHash('sha1').update(raw).digest('hex'), content: raw });
  };

  localB = {
    teamGroupPath: 'Team',
    hosts: localB.hosts?.filter((h) => h.id !== 'h-del') ?? [],
  };
  const delRes = await runGitHubRepoSyncRound({
    adapter,
    target,
    store: storeB,
    localPayload: localB,
    actorLogin: 'bob',
    applyPayload: (p) => { localB = p; },
  });
  assert.equal(delRes.conflicts.length, 0);
  assert.equal(localB.hosts?.some((h) => h.id === 'h-del'), false);
});
