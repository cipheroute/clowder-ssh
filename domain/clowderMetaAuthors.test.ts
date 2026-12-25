/**
 * «Кто что изменил» — the pure part (fork: Clowder projects,
 * docs/clowder/projects-design.md section 8, 7.6, 7.7; 10.2 A6, Clowder 1.2):
 * WHO-1, WHO-6, WHO-7 and the rules of the records.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLOWDER_META_CHANGES_LIMIT,
  CLOWDER_META_REMOVED_LIMIT,
  mergeClowderMeta,
  mergeClowderMetaCache,
  withClowderMetaRemovals,
  type ClowderMetaItems,
  type ClowderProjectMeta,
} from './clowderProjects.ts';
import {
  clowderAuthorshipView,
  clowderMemberView,
  findReplacedOwnEdits,
  formatClowderMetaTime,
  heldClowderEdits,
  recordClowderMetaChanges,
  withHeldClowderEdits,
  type ClowderMetaPayloadItems,
} from './clowderMetaAuthors.ts';

const meta = (extra: Partial<ClowderProjectMeta> = {}): ClowderProjectMeta => ({
  format: 2, projectId: 'team', members: {}, authors: {}, changes: [], removed: [], ...extra,
});
const items = (hashes: Record<string, string>, labels: Record<string, string> = {}): ClowderMetaPayloadItems => ({
  has: (key) => key in hashes,
  hash: (key) => hashes[key] ?? null,
  keys: () => Object.keys(hashes).sort(),
  label: (key) => labels[key] ?? null,
});
const plain = (hashes: Record<string, string>): ClowderMetaItems => ({ has: (key) => key in hashes, hash: (key) => hashes[key] ?? null });

const sortedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortedDeep);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value as object).sort().map((key) => [key, sortedDeep((value as Record<string, unknown>)[key])]));
};
const canonical = (value: unknown): string => JSON.stringify(sortedDeep(value));

const permutations = <T>(list: readonly T[]): T[][] => (list.length <= 1
  ? [list.slice()]
  : list.flatMap((item, index) => permutations([...list.slice(0, index), ...list.slice(index + 1)]).map((rest) => [item, ...rest])));

// ---------------------------------------------------------------------------
// WHO-1
// ---------------------------------------------------------------------------

test('WHO-1 meta merge is order independent', () => {
  // Three versions that disagree exactly where an order-dependent merge would show it:
  // the same seenAt with other names, author records of the same time, the same
  // change twice with another label, removals of the same time.
  const a = meta({
    members: { d1: { name: 'Иван', seenAt: 10 }, d2: { name: 'Анна', seenAt: 5 } },
    authors: {
      'hosts:h1': { addedBy: 'd1', addedAt: 7, hash: 'h1-now' },
      'hosts:h2': { changedBy: 'd1', changedAt: 9, hash: 'h2-old' },
    },
    changes: [
      { at: 7, by: 'd1', kind: 'hosts', id: 'h1', label: 'db-1', action: 'added' },
      { at: 8, by: 'd2', kind: 'hosts', id: 'h3', label: 'web', action: 'changed' },
    ],
    removed: [{ kind: 'keys', id: 'k1', at: 4, by: 'd1', hash: 'x' }],
    onlyInA: { kept: true },
  });
  const b = meta({
    members: { d1: { name: 'Иван Петров', seenAt: 10 }, d3: { name: 'Олег', seenAt: 2 } },
    authors: {
      'hosts:h1': { addedBy: 'd3', addedAt: 7, hash: 'h1-now' },
      'hosts:h2': { changedBy: 'd3', changedAt: 9, hash: 'h2-older' },
    },
    changes: [
      { at: 7, by: 'd1', kind: 'hosts', id: 'h1', label: 'db-1 (old name)', action: 'added' },
      { at: 8, by: 'd3', kind: 'keys', id: 'k2', label: 'deploy', action: 'added' },
    ],
    removed: [{ kind: 'keys', id: 'k1', at: 4, by: 'd3', hash: 'y' }, { kind: 'identities', id: 'i1', at: 4, by: 'd3', hash: 'z' }],
    onlyInB: [1, 2],
  });
  const c = meta({
    members: { d2: { name: 'Анна К.', seenAt: 5 } },
    authors: { 'hosts:h3': { addedBy: 'd2', addedAt: 1, hash: 'h3-now' } },
    changes: [{ at: 8, by: 'd2', kind: 'hosts', id: 'h3', label: 'web', action: 'changed' }],
    removed: [{ kind: 'proxyProfiles', id: 'p1', at: 6, by: 'd2', hash: 'w' }],
  });
  const cache = meta({
    members: { d4: { name: 'Кэш', seenAt: 1 } },
    changes: [{ at: 3, by: 'd4', kind: 'hosts', id: 'h9', label: 'old', action: 'removed' }],
  });
  const now = plain({ 'hosts:h1': 'h1-now', 'hosts:h2': 'h2-now', 'hosts:h3': 'h3-now' });
  const results = permutations([a, b, c]).map((files) => mergeClowderMeta({ uid: 'team', files, cache, items: now }));
  const known = (merged: ClowderProjectMeta) => canonical({
    members: merged.members, authors: merged.authors, changes: merged.changes, removed: merged.removed,
  });
  for (const merged of results) assert.equal(known(merged), known(results[0]), 'the same members, authors, changes and removed in every order');
  const first = results[0];
  assert.deepEqual(Object.keys(first.members), ['d1', 'd2', 'd3', 'd4'], 'members in one order (the union)');
  assert.equal(first.changes.length, 4, 'a change both versions have is there once');
  assert.deepEqual(first.removed.map((record) => record.id), ['i1', 'k1', 'p1']);
  // Keys of a future version that only one version has are kept, whatever the order.
  for (const merged of results) {
    assert.deepEqual(merged.onlyInA, { kept: true });
    assert.deepEqual(merged.onlyInB, [1, 2]);
  }
  // The device cache (the other merge of section 8) is order independent too.
  const cacheAB = mergeClowderMetaCache(mergeClowderMetaCache(null, a, now.has), b, now.has);
  const cacheBA = mergeClowderMetaCache(mergeClowderMetaCache(null, b, now.has), a, now.has);
  assert.equal(canonical(cacheAB.members), canonical(cacheBA.members));
  assert.equal(canonical(cacheAB.changes), canonical(cacheBA.changes));
  assert.equal(canonical(cacheAB.removed), canonical(cacheBA.removed));
});

// ---------------------------------------------------------------------------
// WHO-6
// ---------------------------------------------------------------------------

test('WHO-6 changes capped at 200, removed at 1000', () => {
  // The upload's own records join a full ring: the newest 200 stay.
  const full = meta({
    changes: Array.from({ length: 190 }, (_, at) => ({ at, by: 'd1', kind: 'hosts', id: `old${at}`, label: 'old', action: 'changed' as const })),
  });
  const outgoing = items(Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`hosts:new${index}`, `n${index}`])));
  const recorded = recordClowderMetaChanges({ meta: full, deviceId: 'me', now: 1000, outgoing, file: items({}) });
  assert.equal(recorded.meta.changes.length, CLOWDER_META_CHANGES_LIMIT);
  assert.equal(recorded.meta.changes[0].at, 20, 'the oldest went');
  assert.equal(recorded.meta.changes.filter((change) => change.by === 'me').length, 30, 'every new line is there');
  // The merge of versions and the device cache keep 200 too.
  const many = meta({
    changes: Array.from({ length: 450 }, (_, at) => ({ at, by: 'd', kind: 'hosts', id: `h${at}`, label: 'h', action: 'added' as const })),
  });
  assert.equal(mergeClowderMeta({ uid: 'team', files: [many], cache: many, items: plain({}) }).changes.length, CLOWDER_META_CHANGES_LIMIT);
  assert.equal(mergeClowderMetaCache(many, many, () => false).changes.length, CLOWDER_META_CHANGES_LIMIT);
  // removed: at most 1000 — the newest kept, this device's own included.
  const removed = meta({
    removed: Array.from({ length: 1000 }, (_, at) => ({ kind: 'keys' as const, id: `k${at}`, at, by: 'd', hash: 'a'.repeat(64) })),
  });
  const withOwn = withClowderMetaRemovals(removed, [{ kind: 'identities', id: 'mine', at: 5000, hash: 'b'.repeat(64) }], 'me', () => false);
  assert.equal(withOwn.removed.length, CLOWDER_META_REMOVED_LIMIT);
  assert.equal(withOwn.removed.at(-1)?.id, 'mine');
  assert.equal(withOwn.removed[0].id, 'k1', 'the oldest went');
  const merged = mergeClowderMeta({ uid: 'team', files: [removed, withOwn], cache: removed, items: plain({}) });
  assert.equal(merged.removed.length, CLOWDER_META_REMOVED_LIMIT);
  // A recorded removal (R4) of the upload goes into `changes`, not past the cap.
  const r4 = recordClowderMetaChanges({
    meta: withOwn, deviceId: 'me', now: 6000, outgoing: items({}), file: items({ 'identities:mine': 'm' }, { 'identities:mine': 'Мой' }), removed: ['identities:mine'],
  });
  assert.equal(r4.meta.removed.length, CLOWDER_META_REMOVED_LIMIT);
  assert.deepEqual(r4.meta.changes.map((change) => [change.id, change.action, change.label]), [['mine', 'removed', 'Мой']]);
});

// ---------------------------------------------------------------------------
// WHO-7 (the pure part; the round: application/state/projectWhoChanged.test.ts)
// ---------------------------------------------------------------------------

test('WHO-7 items held by 3.22 marks are not recorded as changed', () => {
  // The vault here: h1 and k1 as another device of yours made them (marked), h2 as this device changed it.
  const file = items({ 'hosts:h1': 'v1', 'hosts:h2': 'v1', 'keys:k1': 'k-file' });
  // The round holds the marked ones back: the upload carries them as the file has them (3.22 п. 3).
  // Records compare what goes out with the file, never the vault: only h2 is this device's change.
  const held = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 5, file,
    outgoing: items({ 'hosts:h1': 'v1', 'hosts:h2': 'v2-mine', 'keys:k1': 'k-file' }),
  });
  assert.deepEqual(held.meta.changes.map((change) => change.id), ['h2'], 'only this device\'s own edit');
  assert.deepEqual(Object.keys(held.meta.authors), ['hosts:h2']);
  // A new item held back is not in the upload: no «добавил»; a removed one stays in it (P1): no «удалил».
  const notSent = recordClowderMetaChanges({ meta: meta(), deviceId: 'me', now: 5, file, outgoing: items({ 'hosts:h1': 'v1', 'hosts:h2': 'v1', 'keys:k1': 'k-file' }) });
  assert.deepEqual(notSent.meta.changes, []);
  // Once they go («Отправить в проект»), they are recorded.
  const sent = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 6, file,
    outgoing: items({ 'hosts:h1': 'v2-other-device', 'hosts:h2': 'v2-mine', 'keys:k1': 'k-other-device', 'keys:k-new': 'n' }),
  });
  assert.deepEqual(
    sent.meta.changes.map((change) => `${change.kind}:${change.id}:${change.action}`).sort(),
    ['hosts:h1:changed', 'hosts:h2:changed', 'keys:k-new:added', 'keys:k1:changed'],
  );
});

// ---------------------------------------------------------------------------
// The records (section 8)
// ---------------------------------------------------------------------------

test('A6 records: new → added, other content → changed (the addition kept), R4 and P2 → removed; nothing when the file version is not known', () => {
  const before = meta({
    authors: { 'hosts:h1': { addedBy: 'ivan', addedAt: 1, hash: 'v1' }, 'hosts:gone': { addedBy: 'ivan', addedAt: 1, hash: 'g' } },
    changes: [{ at: 1, by: 'ivan', kind: 'hosts', id: 'h1', label: 'db-1', action: 'added' }],
  });
  const file = items(
    { 'hosts:h1': 'v1', 'hosts:same': 's', 'hosts:gone': 'g', 'keys:k-r4': 'k', 'keys:k-dropped': 'd', 'groupConfigs:Infra/db': 'c' },
    { 'hosts:gone': 'old-host', 'keys:k-r4': 'deploy', 'groupConfigs:Infra/db': 'Infra/db' },
  );
  const outgoing = items({ 'hosts:h1': 'v2', 'hosts:same': 's', 'hosts:new': 'n', 'keys:k-dropped': 'd' }, { 'hosts:h1': 'db-1', 'hosts:new': 'web-1' });
  const out = recordClowderMetaChanges({ meta: before, deviceId: 'me', now: 50, outgoing, file, removed: ['keys:k-r4'] });
  assert.deepEqual(out.meta.authors['hosts:h1'], { addedBy: 'ivan', addedAt: 1, changedBy: 'me', changedAt: 50, hash: 'v2' });
  assert.deepEqual(out.meta.authors['hosts:new'], { addedBy: 'me', addedAt: 50, hash: 'n' });
  assert.equal(out.meta.authors['hosts:same'], undefined, 'no change, no record');
  assert.equal(out.meta.authors['hosts:gone'], undefined, 'a removed item has none');
  const lines = out.meta.changes.filter((change) => change.by === 'me').map((change) => [change.kind, change.id, change.action, change.label]);
  assert.deepEqual(lines, [
    ['groupConfigs', 'Infra/db', 'removed', 'Infra/db'],
    ['hosts', 'gone', 'removed', 'old-host'],
    ['hosts', 'h1', 'changed', 'db-1'],
    ['hosts', 'new', 'added', 'web-1'],
    ['keys', 'k-r4', 'removed', 'deploy'],
  ]);
  assert.ok(!out.meta.changes.some((change) => change.id === 'k-dropped'), 'a key the upload still carries');
  // A key missing from the upload without a removal of R4 (by references) is no removal.
  const byReferences = recordClowderMetaChanges({ meta: meta(), deviceId: 'me', now: 51, outgoing: items({}), file: items({ 'keys:k': 'k' }) });
  assert.deepEqual(byReferences.meta.changes, []);
  // The file version is not known here: nothing is recorded (never every item as new).
  const unknown = recordClowderMetaChanges({ meta: before, deviceId: 'me', now: 52, outgoing, file: null });
  assert.equal(unknown.meta, before);
  // An item an upload by Clowder 1.0.0 dropped (a record knows its version) is no new item.
  const restored = recordClowderMetaChanges({
    meta: meta({ authors: { 'keys:k-nohost': { addedBy: 'ivan', addedAt: 3, hash: 'kn' } } }),
    deviceId: 'me', now: 53, outgoing: items({ 'keys:k-nohost': 'kn' }), file: items({}),
  });
  assert.deepEqual(restored.meta.changes, []);
  assert.equal(restored.meta.authors['keys:k-nohost'].addedBy, 'ivan');
  // … and another version of it is a change, never an addition.
  const changedBack = recordClowderMetaChanges({
    meta: meta({ authors: { 'keys:k-nohost': { addedBy: 'ivan', addedAt: 3, hash: 'kn' } } }),
    deviceId: 'me', now: 54, outgoing: items({ 'keys:k-nohost': 'kn2' }), file: items({}),
  });
  assert.deepEqual(changedBack.meta.authors['keys:k-nohost'], { addedBy: 'ivan', addedAt: 3, changedBy: 'me', changedAt: 54, hash: 'kn2' });
  // Labels are cut (one line in the list) and never empty.
  const long = recordClowderMetaChanges({ meta: meta(), deviceId: 'me', now: 55, outgoing: items({ 'hosts:x': 'x' }, { 'hosts:x': 'я'.repeat(300) }), file: items({}) });
  assert.equal([...long.meta.changes[0].label].length, 100);
  const unnamed = recordClowderMetaChanges({ meta: meta(), deviceId: 'me', now: 55, outgoing: items({ 'hosts:x': 'x' }), file: items({}) });
  assert.equal(unnamed.meta.changes[0].label, 'x', 'the id when there is no name');
});

test('A6 (s2 fix) an item the file lacks: «добавил» only when no record and no edit base knows it; known → the same version is nothing, another one «изменил» with the addition kept', () => {
  // The merged metadata has no record (its hash is not the content and no file holds the item);
  // the device cache does: Ivan added the key, a 1.0.0 upload dropped it, this device renamed it.
  const ivan = { addedBy: 'ivan', addedAt: 3, hash: 'kn' };
  const renamed = recordClowderMetaChanges({
    meta: meta({ changes: [{ at: 3, by: 'ivan', kind: 'keys', id: 'k', label: 'k', action: 'added' }] }),
    deviceId: 'me', now: 60, outgoing: items({ 'keys:k': 'kn2' }), file: items({}), knownAuthors: { 'keys:k': ivan },
  });
  assert.deepEqual(renamed.meta.authors['keys:k'], { addedBy: 'ivan', addedAt: 3, changedBy: 'me', changedAt: 60, hash: 'kn2' });
  assert.deepEqual(renamed.meta.changes.map((change) => [change.by, change.action]), [['ivan', 'added'], ['me', 'changed']]);
  // A file deleted from the cloud: every item goes up again; the records know them.
  const known = { 'hosts:h1': { addedBy: 'me', addedAt: 1, hash: 'v1' }, 'hosts:h2': { addedBy: 'me', addedAt: 1, hash: 'v2' } };
  const deleted = recordClowderMetaChanges({
    meta: meta({ authors: { 'hosts:h1': known['hosts:h1'] } }),
    deviceId: 'me', now: 61, outgoing: items({ 'hosts:h1': 'v1', 'hosts:h2': 'v2-edited' }), file: items({}), knownAuthors: known,
  });
  assert.deepEqual(deleted.meta.changes.map((change) => [change.id, change.action]), [['h2', 'changed']]);
  assert.deepEqual(deleted.meta.authors['hosts:h2'], { addedBy: 'me', addedAt: 1, changedBy: 'me', changedAt: 61, hash: 'v2-edited' });
  // No record anywhere (added on 1.1.x), but this device's edits started from a version of it: no invented addition.
  const fromBase = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 62,
    outgoing: items({ 'hosts:old': 'o', 'hosts:old-edited': 'e2', 'hosts:new': 'n' }), file: items({}),
    editBase: plain({ 'hosts:old': 'o', 'hosts:old-edited': 'e1' }),
  });
  assert.deepEqual(fromBase.meta.changes.map((change) => [change.id, change.action]), [['new', 'added'], ['old-edited', 'changed']]);
  assert.deepEqual(fromBase.meta.authors['hosts:old-edited'], { changedBy: 'me', changedAt: 62, hash: 'e2' }, 'whose addition is not known');
  assert.equal(fromBase.meta.authors['hosts:old'], undefined);
  // The item went (a removal line newer than the record: moved out to Personal) and is sent again: a new one.
  const back = recordClowderMetaChanges({
    meta: meta({ authors: { 'hosts:h3': { addedBy: 'ivan', addedAt: 3, hash: 'h3' } }, changes: [{ at: 5, by: 'me', kind: 'hosts', id: 'h3', label: 'h3', action: 'removed' }] }),
    deviceId: 'me', now: 63, outgoing: items({ 'hosts:h3': 'h3' }), file: items({}), knownAuthors: { 'hosts:h3': { addedBy: 'ivan', addedAt: 3, hash: 'h3' } },
  });
  assert.deepEqual(back.meta.authors['hosts:h3'], { addedBy: 'me', addedAt: 63, hash: 'h3' });
  assert.deepEqual(back.meta.changes.map((change) => [change.action, change.at]), [['removed', 5], ['added', 63]]);
  // In the file, without a record there (a 1.0.0 upload lost the metadata), changed here: the cache's addition is kept.
  const after100 = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 64, outgoing: items({ 'hosts:h1': 'mine' }), file: items({ 'hosts:h1': 'v1' }),
    knownAuthors: { 'hosts:h1': { addedBy: 'ivan', addedAt: 2, hash: 'v1' } },
  });
  assert.deepEqual(after100.meta.authors['hosts:h1'], { addedBy: 'ivan', addedAt: 2, changedBy: 'me', changedAt: 64, hash: 'mine' });
});

test('A6 7.7: both sides changed since the edit base → this version stays, its record names whose version it replaced; a sequential edit names none', () => {
  const fileMeta = { 'hosts:h1': { changedBy: 'ivan', changedAt: 1_000, hash: 'ivan-version' } };
  const conflict = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 2_000,
    outgoing: items({ 'hosts:h1': 'my-version' }, { 'hosts:h1': 'db-1' }),
    file: items({ 'hosts:h1': 'ivan-version' }),
    fileAuthors: fileMeta,
    editBase: plain({ 'hosts:h1': 'base-version' }),
  });
  assert.deepEqual(conflict.conflicts, [{ kind: 'hosts', id: 'h1', label: 'db-1', at: 2_000, theirs: { by: 'ivan', at: 1_000 } }]);
  assert.deepEqual(conflict.meta.authors['hosts:h1'].replaced, { by: 'ivan', at: 1_000, hash: 'ivan-version' });
  // This device edited Ivan's version (its base is his): no conflict.
  const sequential = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 2_000,
    outgoing: items({ 'hosts:h1': 'my-version' }), file: items({ 'hosts:h1': 'ivan-version' }), fileAuthors: fileMeta,
    editBase: plain({ 'hosts:h1': 'ivan-version' }),
  });
  assert.deepEqual(sequential.conflicts, []);
  assert.equal(sequential.meta.authors['hosts:h1'].replaced, undefined);
  // The file's record is for another content (a member on an older version): whose is not known.
  const unknownTheirs = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 2_000,
    outgoing: items({ 'hosts:h1': 'my-version' }), file: items({ 'hosts:h1': 'old-client-version' }), fileAuthors: fileMeta,
    editBase: plain({ 'hosts:h1': 'base-version' }),
  });
  assert.deepEqual(unknownTheirs.conflicts[0].theirs, {});
  assert.deepEqual(unknownTheirs.meta.authors['hosts:h1'].replaced, { hash: 'old-client-version' });

  // The member whose version was replaced learns it once, from the record that names their device.
  const next = meta({ authors: { 'hosts:h1': { changedBy: 'owner', changedAt: 3_000, hash: 'owner-version', replaced: { by: 'ivan', at: 1_000, hash: 'ivan-version' } } } });
  const seen = findReplacedOwnEdits(meta({ authors: { 'hosts:h1': { changedBy: 'ivan', changedAt: 1_000, hash: 'ivan-version' } } }), next, 'ivan', () => 'db-1');
  assert.deepEqual(seen, [{ kind: 'hosts', id: 'h1', label: 'db-1', ownAt: 1_000, by: 'owner', at: 3_000, hash: 'owner-version' }]);
  assert.deepEqual(findReplacedOwnEdits(next, next, 'ivan', () => 'db-1'), [], 'already seen');
  assert.deepEqual(findReplacedOwnEdits(null, next, 'petr', () => 'db-1'), [], 'another member\'s edit');
  assert.deepEqual(findReplacedOwnEdits(null, next, 'ivan', () => 'db-1'), [], 'a fresh cache (joined again): no old conflicts');
  assert.deepEqual(
    findReplacedOwnEdits(meta({ authors: { 'hosts:h1': { changedBy: 'ivan', changedAt: 900, hash: 'older-ivan-version' } } }), next, 'ivan', () => 'db-1'),
    [],
    'this device\'s last version here was another one',
  );
});

test('A6 (r3) 7.7: this device edits the item again before the replaced member pulls → the record keeps `replaced`; that member is told once', () => {
  const replaced = { by: 'ivan', at: 1_000, hash: 'ivan-version' };
  const conflictRecord = { addedBy: 'me', addedAt: 1, changedBy: 'me', changedAt: 2_000, hash: 'my-version', replaced };
  const again = recordClowderMetaChanges({
    meta: meta({ authors: { 'hosts:h1': conflictRecord } }), deviceId: 'me', now: 3_000,
    outgoing: items({ 'hosts:h1': 'my-version-2' }, { 'hosts:h1': 'db-1' }),
    file: items({ 'hosts:h1': 'my-version' }),
    fileAuthors: { 'hosts:h1': conflictRecord },
    editBase: plain({ 'hosts:h1': 'my-version' }),
  });
  assert.deepEqual(again.conflicts, [], 'a plain edit of its own version: no new conflict');
  assert.deepEqual(again.meta.authors['hosts:h1'], { addedBy: 'me', addedAt: 1, changedBy: 'me', changedAt: 3_000, hash: 'my-version-2', replaced });
  // Ivan (offline meanwhile) pulls: his cache still has his version as the last edit — told once.
  const ivanCache = meta({ authors: { 'hosts:h1': { changedBy: 'ivan', changedAt: 1_000, hash: 'ivan-version' } } });
  assert.deepEqual(findReplacedOwnEdits(ivanCache, again.meta, 'ivan', () => 'db-1'), [
    { kind: 'hosts', id: 'h1', label: 'db-1', ownAt: 1_000, by: 'me', at: 3_000, hash: 'my-version-2' },
  ]);
  assert.deepEqual(findReplacedOwnEdits(again.meta, again.meta, 'ivan', () => 'db-1'), [], 'seen: not again');
  // A third edit of this device keeps it too; Ivan, told already (his cache holds a later version), hears nothing.
  const third = recordClowderMetaChanges({
    meta: again.meta, deviceId: 'me', now: 4_000,
    outgoing: items({ 'hosts:h1': 'my-version-3' }), file: items({ 'hosts:h1': 'my-version-2' }),
    fileAuthors: again.meta.authors, editBase: plain({ 'hosts:h1': 'my-version-2' }),
  });
  assert.deepEqual(third.meta.authors['hosts:h1'].replaced, replaced);
  assert.deepEqual(findReplacedOwnEdits(again.meta, third.meta, 'ivan', () => 'db-1'), []);
  // The last edit is another member's: their `replaced` is not this device's to carry.
  const petrRecord = { changedBy: 'petr', changedAt: 2_500, hash: 'petr-version', replaced };
  const overPetr = recordClowderMetaChanges({
    meta: meta({ authors: { 'hosts:h1': petrRecord } }), deviceId: 'me', now: 3_000,
    outgoing: items({ 'hosts:h1': 'my-version' }), file: items({ 'hosts:h1': 'petr-version' }),
    fileAuthors: { 'hosts:h1': petrRecord }, editBase: plain({ 'hosts:h1': 'petr-version' }),
  });
  assert.equal(overPetr.meta.authors['hosts:h1'].replaced, undefined);
  // A `replaced` that names no member (written by an older version) is not carried either: nobody can be told.
  const anonymous = { ...conflictRecord, replaced: { hash: 'old-client-version' } };
  const overAnonymous = recordClowderMetaChanges({
    meta: meta({ authors: { 'hosts:h1': anonymous } }), deviceId: 'me', now: 3_000,
    outgoing: items({ 'hosts:h1': 'my-version-2' }), file: items({ 'hosts:h1': 'my-version' }),
    fileAuthors: { 'hosts:h1': anonymous }, editBase: plain({ 'hosts:h1': 'my-version' }),
  });
  assert.equal(overAnonymous.meta.authors['hosts:h1'].replaced, undefined);
});

test('A6 (r3) 7.7: the held edits — what a pull leaves to send against a teammate\'s version keeps the version its edit started from until it goes', () => {
  const base = plain({ 'hosts:h1': 'base-1', 'hosts:h2': 'base-2', 'hosts:h3': 'base-3', 'hosts:h4': 'base-4' });
  const file = items({ 'hosts:h1': 'ivan-1', 'hosts:h2': 'base-2', 'hosts:h3': 'ivan-3', 'hosts:h4': 'base-4' });
  // After the pull: h1 this device's against Ivan's, h2 only this device changed, h3 Ivan's taken, h4 nobody's, h5 new.
  const outgoing = items({ 'hosts:h1': 'mine-1', 'hosts:h2': 'mine-2', 'hosts:h3': 'ivan-3', 'hosts:h4': 'base-4', 'hosts:h5': 'new' });
  const held = heldClowderEdits(base, file, outgoing);
  assert.deepEqual(held, { 'hosts:h1': { base: 'base-1', file: 'ivan-1' } });
  // The upload failed; the stored base is the pulled file now. The retry's edit base keeps h1's.
  const stored = plain({ 'hosts:h1': 'ivan-1', 'hosts:h2': 'base-2', 'hosts:h3': 'ivan-3', 'hosts:h4': 'base-4' });
  const view = withHeldClowderEdits(stored, held, file)!;
  assert.equal(view.hash('hosts:h1'), 'base-1');
  assert.equal(view.hash('hosts:h3'), 'ivan-3');
  assert.equal(view.has('hosts:h5'), false);
  // h3 edited on top of Ivan's version before the retry: a plain edit; h1 is the conflict.
  const ivanRecords = {
    'hosts:h1': { changedBy: 'ivan', changedAt: 1_000, hash: 'ivan-1' },
    'hosts:h3': { changedBy: 'ivan', changedAt: 1_000, hash: 'ivan-3' },
  };
  const retry = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 3_000,
    outgoing: items({ 'hosts:h1': 'mine-1', 'hosts:h2': 'mine-2', 'hosts:h3': 'mine-3', 'hosts:h4': 'base-4' }),
    file, fileAuthors: ivanRecords, editBase: view,
  });
  assert.deepEqual(retry.conflicts.map((conflict) => [conflict.id, conflict.theirs]), [['h1', { by: 'ivan', at: 1_000 }]]);
  assert.deepEqual(retry.meta.authors['hosts:h1'].replaced, { by: 'ivan', at: 1_000, hash: 'ivan-1' });
  assert.equal(retry.meta.authors['hosts:h3'].replaced, undefined);
  // Without the held edits (the stored base alone) the retry names nothing — what the hold is for.
  const lost = recordClowderMetaChanges({
    meta: meta(), deviceId: 'me', now: 3_000, outgoing: items({ 'hosts:h1': 'mine-1' }), file, fileAuthors: ivanRecords, editBase: stored,
  });
  assert.deepEqual(lost.conflicts, []);
  // Ivan sent h1 once more: the stored base names both sides already.
  assert.equal(withHeldClowderEdits(stored, held, items({ 'hosts:h1': 'ivan-1b' }))!.hash('hosts:h1'), 'ivan-1');
  // The file holds this device's version (its upload went): the hold no longer applies.
  assert.equal(withHeldClowderEdits(stored, held, items({ 'hosts:h1': 'mine-1' }))!.hash('hosts:h1'), 'ivan-1');
  // No edit base: none (no conflict is named), and nothing is held.
  assert.equal(withHeldClowderEdits(null, held, file), null);
  assert.deepEqual(heldClowderEdits(null, file, outgoing), {});
  assert.equal(withHeldClowderEdits(stored, {}, file), stored, 'nothing held: the stored base itself');
});

test('A6 (r3) WHO-4: a name cleared here leaves the file; a name never entered here keeps the file\'s', () => {
  const file = meta({ members: { me: { name: 'Пётр', seenAt: 1 }, ivan: { name: 'Иван', seenAt: 1 } } });
  const noItems = plain({});
  const cleared = mergeClowderMeta({ uid: 'team', self: { deviceId: 'me', name: '', nameCleared: true, now: 5 }, files: [file], items: noItems });
  assert.deepEqual(cleared.members.me, { name: '', seenAt: 5 });
  assert.deepEqual(cleared.members.ivan, { name: 'Иван', seenAt: 1 }, 'another member\'s name is theirs');
  const never = mergeClowderMeta({ uid: 'team', self: { deviceId: 'me', name: '', now: 5 }, files: [file], items: noItems });
  assert.equal(never.members.me.name, 'Пётр', 'nothing stored here (joined again): the file\'s name stays');
  const entered = mergeClowderMeta({ uid: 'team', self: { deviceId: 'me', name: 'Пётр И.', nameCleared: true, now: 5 }, files: [file], items: noItems });
  assert.equal(entered.members.me.name, 'Пётр И.');
  // Members merge by seenAt: a teammate's cache with the old name takes the cleared entry.
  assert.deepEqual(mergeClowderMetaCache(file, cleared, () => false).members.me, { name: '', seenAt: 5 });
});

test('A6 7.6: what a mark says — the addition and the change; a record for another content: the author of the last edit is unknown', () => {
  const record = { addedBy: 'ivan', addedAt: 1, changedBy: 'owner', changedAt: 2, hash: 'h' };
  assert.deepEqual(clowderAuthorshipView(record, true), { added: { by: 'ivan', at: 1 }, changed: { by: 'owner', at: 2 }, lastEditUnknown: false });
  assert.deepEqual(clowderAuthorshipView(record, false), { added: { by: 'ivan', at: 1 }, changed: null, lastEditUnknown: true });
  assert.equal(clowderAuthorshipView(undefined, true), null);
  // Members: a label when entered; two devices of one name without one → the device id's tail.
  const members = {
    'dev-0000a1f3': { name: 'Иван', seenAt: 1 },
    'dev-0000b2c4': { name: 'иван', seenAt: 2 },
    'dev-0000c5d6': { name: 'Иван', deviceLabel: 'ноутбук', seenAt: 3 },
    'dev-0000e7f8': { name: '', seenAt: 4 },
  };
  assert.deepEqual(clowderMemberView(members, 'dev-0000a1f3', null), { name: 'Иван', deviceLabel: null, deviceTail: 'a1f3', self: false, showTail: true });
  assert.equal(clowderMemberView(members, 'dev-0000c5d6', null).showTail, false, 'the label tells the device');
  assert.equal(clowderMemberView({ 'dev-1': { name: 'Анна', seenAt: 1 } }, 'dev-1', 'dev-1').showTail, false, 'one device of that name');
  assert.equal(clowderMemberView(members, 'dev-0000e7f8', 'dev-0000e7f8').self, true);
  assert.equal(formatClowderMetaTime(new Date(2026, 9, 15, 14, 2).getTime()), '15.10\u00a014:02');
});
