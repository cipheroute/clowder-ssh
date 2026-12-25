/**
 * Pure parts of A3a (fork: Clowder projects, docs/clowder/projects-design.md
 * 4.5, 8, 3.21, 3.24, 4.1): `clowderMeta` checks and merge, the cloud
 * isolation check, the registry name from a file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkClowderMetaFile,
  checkProjectCloudIsolation,
  cloudPrefixesOverlap,
  CLOWDER_META_CHANGES_LIMIT,
  CLOWDER_META_REMOVED_LIMIT,
  mergeClowderMeta,
  mergeClowderMetaCache,
  normalizeCloudEndpoint,
  readClowderMetaFor,
  withClowderProjectName,
  withoutClowderMeta,
  type ClowderMetaItems,
  type ClowderProjectMeta,
} from './clowderProjects.ts';

const items = (hashes: Record<string, string>): ClowderMetaItems => ({
  has: (key) => key in hashes,
  hash: (key) => hashes[key] ?? null,
});
const meta = (extra: Partial<ClowderProjectMeta> = {}): ClowderProjectMeta => ({
  format: 2, projectId: 'team', members: {}, authors: {}, changes: [], removed: [], ...extra,
});

test('META-pure: checkClowderMetaFile — none, newer format, other project, ok (malformed records dropped, unknown keys kept)', () => {
  assert.deepEqual(checkClowderMetaFile({ hosts: [] }, 'team'), { status: 'none' });
  assert.deepEqual(checkClowderMetaFile({ clowderMeta: [1] }, 'team'), { status: 'none' });
  assert.equal(checkClowderMetaFile({ clowderMeta: { format: 3, projectId: 'team' } }, 'team').status, 'newerFormat');
  assert.equal(checkClowderMetaFile({ clowderMeta: { projectId: 'team' } }, 'team').status, 'newerFormat', 'no format: fail closed');
  assert.equal(checkClowderMetaFile({ clowderMeta: { format: 2.5 } }, 'team').status, 'newerFormat');
  assert.equal(checkClowderMetaFile({ clowderMeta: { format: 2, projectId: 'pabcdefghijklmno' } }, 'team').status, 'otherProject');
  assert.equal(checkClowderMetaFile({ clowderMeta: { format: 2, projectId: 7 } }, 'team').status, 'otherProject');
  const ok = checkClowderMetaFile({
    clowderMeta: {
      format: 2,
      members: { d1: { name: 'A', seenAt: 1, extra: true }, bad: { seenAt: 'x' } },
      authors: { 'hosts:h1': { hash: 'h', addedBy: 'd1' }, 'hosts:h2': { addedBy: 'd1' } },
      changes: [{ at: 1, by: 'd1', kind: 'hosts', id: 'h1', label: 'h1', action: 'added' }, { at: 'x' }],
      removed: [{ kind: 'keys', id: 'k', at: 1, by: 'd1', hash: 'h' }, { kind: 'hosts', id: 'h', at: 1, by: 'd1', hash: 'h' }],
      movedTo: { x: 1 },
    },
  }, 'team');
  assert.equal(ok.status, 'ok');
  if (ok.status !== 'ok') return;
  assert.equal(ok.meta.projectId, 'team', 'Freedom without projectId');
  assert.deepEqual(Object.keys(ok.meta.members), ['d1']);
  assert.equal(ok.meta.members.d1.extra, true);
  assert.deepEqual(Object.keys(ok.meta.authors), ['hosts:h1']);
  assert.equal(ok.meta.changes.length, 1);
  assert.deepEqual(ok.meta.removed.map((record) => record.kind), ['keys'], 'R4 removes keys, identities, proxies only');
  assert.deepEqual(ok.meta.movedTo, { x: 1 });
  assert.equal(readClowderMetaFor({ clowderMeta: { format: 2 } }, 'pabcdefghijklmno'), null);
  const payload = { hosts: [], clowderMeta: {} };
  assert.deepEqual(withoutClowderMeta(payload), { hosts: [] });
  const plain = { hosts: [] };
  assert.equal(withoutClowderMeta(plain), plain, 'the same object when it has none');
});

test('META-pure: the merge — members (largest seenAt, then this device), authors (matching hash, else the newest of the files; the cache only when matching), removed and changes (no repeats, caps; A6: the cache\'s changes too), unknown keys (newer file wins)', () => {
  const older = meta({
    members: { a: { name: 'A', seenAt: 5 }, b: { name: 'B-old', seenAt: 1 } },
    authors: { 'hosts:h1': { addedBy: 'a', addedAt: 1, hash: 'h1-now' }, 'hosts:h2': { changedBy: 'a', changedAt: 9, hash: 'h2-old' } },
    changes: [{ at: 1, by: 'a', kind: 'hosts', id: 'h1', label: 'h1', action: 'added' }],
    removed: [{ kind: 'keys', id: 'k1', at: 1, by: 'a', hash: 'x' }],
    future: 'old',
  });
  const newer = meta({
    members: { b: { name: 'B', seenAt: 3 } },
    authors: { 'hosts:h2': { changedBy: 'b', changedAt: 2, hash: 'h2-now' }, 'hosts:gone': { addedBy: 'b', addedAt: 1, hash: 'g' } },
    changes: [
      { at: 1, by: 'a', kind: 'hosts', id: 'h1', label: 'h1', action: 'added' },
      { at: 2, by: 'b', kind: 'hosts', id: 'h2', label: 'h2', action: 'changed' },
    ],
    removed: [{ kind: 'keys', id: 'k1', at: 4, by: 'b', hash: 'y' }, { kind: 'keys', id: 'k-back', at: 4, by: 'b', hash: 'z' }],
    future: 'new',
  });
  const cache = meta({
    members: { c: { name: 'C', seenAt: 2 } },
    authors: { 'hosts:h3': { addedBy: 'c', addedAt: 1, hash: 'h3-now' }, 'hosts:h4': { addedBy: 'c', addedAt: 9, hash: 'h4-old' } },
    changes: [{ at: 9, by: 'c', kind: 'hosts', id: 'h3', label: 'h3', action: 'added' }],
    removed: [{ kind: 'identities', id: 'i1', at: 2, by: 'c', hash: 'w' }],
  });
  const now = items({ 'hosts:h1': 'h1-now', 'hosts:h2': 'h2-now', 'hosts:h3': 'h3-now', 'hosts:h4': 'h4-now', 'keys:k-back': 'kb' });
  const merged = mergeClowderMeta({
    uid: 'team',
    projectName: 'Freedom',
    self: { deviceId: 'me', name: '', deviceLabel: null, now: 100 },
    files: [older, newer],
    cache,
    items: now,
  });
  assert.equal(merged.format, 2);
  assert.equal(merged.projectId, 'team');
  assert.equal(merged.projectName, 'Freedom');
  assert.deepEqual(merged.members, {
    a: { name: 'A', seenAt: 5 }, b: { name: 'B', seenAt: 3 }, c: { name: 'C', seenAt: 2 }, me: { name: '', seenAt: 100 },
  });
  assert.equal(merged.authors['hosts:h1'].hash, 'h1-now');
  assert.equal(merged.authors['hosts:h2'].changedBy, 'b', 'the record of the current content, though older');
  assert.equal(merged.authors['hosts:h3'].addedBy, 'c', 'from the cache: the hash still matches');
  assert.equal(merged.authors['hosts:h4'], undefined, 'from the cache only when it matches');
  assert.equal(merged.authors['hosts:gone'], undefined, 'no record for an item the payload does not hold');
  // A6 (1.2, WHO-3): the cache's changes come back too (an upload by 1.0.0 dropped them); still no repeats.
  assert.deepEqual(merged.changes.map((change) => change.at), [1, 2, 9], 'no repeats; the cache\'s change is back');
  assert.deepEqual(merged.removed.map((record) => [record.id, record.at]), [['i1', 2], ['k1', 4]], 'newest per id; none for an id held again');
  assert.equal(merged.future, 'new');

  // The other order of the files gives the same members, removed and changes.
  const reversed = mergeClowderMeta({ uid: 'team', self: { deviceId: 'me', name: '', now: 100 }, files: [newer, older], cache, items: now });
  assert.deepEqual(reversed.members, merged.members);
  assert.deepEqual(reversed.removed, merged.removed);
  assert.deepEqual(reversed.changes, merged.changes);
  assert.equal(reversed.projectName, undefined, 'no name here and none in the files');

  // This device: its entered name and label; a name the file has stays when none is entered.
  const named = mergeClowderMeta({
    uid: 'team', files: [meta({ members: { me: { name: 'Владелец', seenAt: 1, deviceLabel: 'old' } } })], items: items({}),
    self: { deviceId: 'me', name: '', deviceLabel: 'рабочий', now: 7 },
  });
  assert.deepEqual(named.members.me, { name: 'Владелец', deviceLabel: 'рабочий', seenAt: 7 });
  const unlabeled = mergeClowderMeta({
    uid: 'team', files: [meta({ members: { me: { name: 'X', seenAt: 1, deviceLabel: 'old' } } })], items: items({}),
    self: { deviceId: 'me', name: 'Y', deviceLabel: null, now: 7 },
  });
  assert.deepEqual(unlabeled.members.me, { name: 'Y', seenAt: 7 });

  // Caps: changes 200, removed 1000.
  const many = meta({
    changes: Array.from({ length: 250 }, (_, at) => ({ at, by: 'a', kind: 'hosts', id: `h${at}`, label: 'h', action: 'added' as const })),
    removed: Array.from({ length: 1200 }, (_, at) => ({ kind: 'keys' as const, id: `k${at}`, at, by: 'a', hash: 'x' })),
  });
  const capped = mergeClowderMeta({ uid: 'team', files: [many], items: items({}) });
  assert.equal(capped.changes.length, CLOWDER_META_CHANGES_LIMIT);
  assert.equal(capped.changes[0].at, 50, 'the last 200');
  assert.equal(capped.removed.length, CLOWDER_META_REMOVED_LIMIT);
  assert.equal(capped.removed[0].at, 200);
});

test('META-pure: the device cache keeps author records of items the file lacks and drops removed for ids it holds; A6: and the changes', () => {
  const cache = meta({
    members: { a: { name: 'A', seenAt: 1 } },
    authors: { 'keys:k-nohost': { addedBy: 'a', addedAt: 1, hash: 'kn' } },
    removed: [{ kind: 'keys', id: 'k-gone', at: 1, by: 'a', hash: 'x' }],
  });
  const file = meta({
    members: { a: { name: 'A2', seenAt: 2 } },
    authors: { 'hosts:h1': { addedBy: 'a', addedAt: 2, hash: 'h1' } },
    changes: [{ at: 1, by: 'a', kind: 'hosts', id: 'h1', label: 'h1', action: 'added' }],
    removed: [{ kind: 'keys', id: 'k-back', at: 2, by: 'a', hash: 'y' }],
  });
  const next = mergeClowderMetaCache(cache, file, (key) => key === 'keys:k-back');
  assert.deepEqual(Object.keys(next.authors).sort(), ['hosts:h1', 'keys:k-nohost']);
  assert.equal(next.members.a.name, 'A2');
  assert.deepEqual(next.removed.map((record) => record.id), ['k-gone']);
  // A6 (1.2, 7.6): «Последние изменения» reads them from the cache.
  assert.deepEqual(next.changes.map((change) => change.id), ['h1'], 'changes are cached (A6)');
});

test('3.24 checkProjectCloudIsolation — refusals and warnings from the connection settings', () => {
  const personal = { provider: 's3' as const, endpoint: 'https://s3.eu-central-003.backblazeb2.com', bucket: 'owner', prefix: 'vault/', accessKeyId: 'KEY-P', fileName: 'netcatty-vault.json' };
  const project = (extra: Record<string, unknown>) => ({ ...personal, accessKeyId: 'KEY-T', prefix: 'team/', fileName: 'netcatty-team-vault.json', ...extra });
  assert.deepEqual(checkProjectCloudIsolation(project({}), personal), { refusals: [], warnings: ['s3SameBucket'] }, 'same bucket, other prefix: a warning');
  assert.deepEqual(checkProjectCloudIsolation(project({ prefix: '' }), personal).refusals, ['s3OverlappingPrefix'], 'an empty prefix overlaps everything');
  assert.deepEqual(checkProjectCloudIsolation(project({ prefix: 'vault/team/' }), personal).refusals, ['s3OverlappingPrefix']);
  assert.deepEqual(checkProjectCloudIsolation(project({ endpoint: 'S3.EU-CENTRAL-003.backblazeb2.com/' , prefix: '' }), personal).refusals, ['s3OverlappingPrefix'], 'endpoints compared normalized');
  assert.deepEqual(checkProjectCloudIsolation(project({ bucket: 'team', accessKeyId: 'KEY-P' }), personal).refusals, ['s3SameAccessKey'], 'the same key in any bucket');
  assert.deepEqual(checkProjectCloudIsolation(project({ bucket: 'team' }), personal), { refusals: [], warnings: [] });
  const webdav = { provider: 'webdav' as const, endpoint: 'https://dav.example:8443/remote.php/dav/files/me', username: 'me', fileName: 'netcatty-vault.json' };
  assert.deepEqual(checkProjectCloudIsolation({ ...webdav, endpoint: 'https://DAV.example:8443/other', fileName: 'netcatty-team-vault.json' }, webdav).refusals, ['webdavSameLogin']);
  assert.deepEqual(checkProjectCloudIsolation({ ...webdav, username: 'team', fileName: 'x' }, webdav).refusals, []);
  assert.deepEqual(checkProjectCloudIsolation({ ...webdav, endpoint: 'https://dav.example/x', fileName: 'x' }, webdav).refusals, [], 'another port');
  assert.deepEqual(checkProjectCloudIsolation(project({}), { provider: 'other', fileName: 'netcatty-vault.json' }), { refusals: [], warnings: [] });
  assert.deepEqual(checkProjectCloudIsolation(project({}), null), { refusals: [], warnings: [] });
  // Other projects here: the same cloud → refusal; the same bucket → a warning.
  const other = project({ bucket: 'shared', fileName: 'clowder-project-pabcdefghijklmno.json' });
  assert.deepEqual(checkProjectCloudIsolation(other, null, [other]).refusals, ['sameCloudAsProject']);
  assert.deepEqual(checkProjectCloudIsolation(other, null, [{ ...other, prefix: 'p2/' }]).warnings, ['s3SameBucketAsProject']);
  assert.equal(cloudPrefixesOverlap('a/', 'a/b'), true);
  assert.equal(cloudPrefixesOverlap('a/', 'b/'), false);
  assert.equal(normalizeCloudEndpoint('example.com:443/'), 'https://example.com');
});

test('4.1 the registry takes a project name from a file: unknown fields kept, unusable names and unchanged names write nothing', () => {
  const registry = {
    v: 1 as const,
    extra: 'kept',
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Команда', fileName: 'netcatty-team-vault.json', createdAt: 1, x: 1 },
      { id: 'pabcdefghijklmno', type: 'server', name: 'S' },
    ],
  };
  const next = withClowderProjectName(registry, 'team', '  Freedom ');
  assert.ok(next);
  assert.equal((next.projects[0] as { name: string }).name, 'Freedom');
  assert.equal((next.projects[0] as { x: number }).x, 1);
  assert.equal(next.extra, 'kept');
  assert.equal(withClowderProjectName(next, 'team', 'Freedom'), null, 'the same name');
  assert.equal(withClowderProjectName(registry, 'team', ''), null);
  assert.equal(withClowderProjectName(registry, 'team', 'a\nb'), null);
  assert.equal(withClowderProjectName(registry, 'team', 'x'.repeat(101)), null);
  assert.equal(withClowderProjectName(registry, 'pabcdefghijklmno', 'S2'), null, 'not a bucket entry');
  assert.equal(withClowderProjectName(null, 'team', 'Freedom'), null);
});

test('META-pure: a file never sets a prototype through its metadata', () => {
  const raw = JSON.parse('{"clowderMeta":{"format":2,"__proto__":{"polluted":1},"members":{"__proto__":{"name":"x","seenAt":1},"d":{"name":"D","seenAt":1}},"authors":{"__proto__":{"hash":"h"}}}}');
  const check = checkClowderMetaFile(raw, 'team');
  assert.equal(check.status, 'ok');
  if (check.status !== 'ok') return;
  assert.deepEqual(Object.keys(check.meta.members), ['d']);
  assert.deepEqual(Object.keys(check.meta.authors), []);
  const merged = mergeClowderMeta({ uid: 'team', files: [check.meta], items: items({}) });
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal((merged as { polluted?: unknown }).polluted, undefined);
  assert.equal(Object.getPrototypeOf(merged.members), Object.prototype);
});
