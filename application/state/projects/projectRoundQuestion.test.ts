/**
 * The question a project round stopped at (fork fix live-2: Clowder
 * projects, docs/clowder/projects-design.md 3.6 п. 6, 6.1 M1, 7.4): which
 * outcomes leave it, which take it away, and when the Команда tab and the
 * cat button show it. The real Freedom round is in
 * application/state/projectMigration.test.ts ("live-2 …"), the button and
 * the tab in components/clowderRoundQuestion.test.tsx.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map<string, string>();
let failWrites = false;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
    setItem: (key: string, value: string) => {
      if (failWrites) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      storage.set(key, String(value));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  },
});

const questions = await import('./projectRoundQuestion.ts');
const { TeamSyncSkippedError, TeamSyncShrinkBlockedError } = await import('../teamSyncRound.ts');
const { TeamSyncScopeMismatchError } = await import('../../../domain/teamSync.ts');

const KEY = 'clowder_project_local_v1:team::round_question_v1';
const CONFIG_KEY = 'netcatty_team_sync_config_v1';
const P = 'paaaaaaaaaaaaaaa';
const FOREIGN = [{
  sourceKind: 'host', sourceId: 'f1', sourceLabel: 'db-1', field: 'identityFileId',
  targetKind: 'keys', targetId: 'k-personal', targetLabel: 'deploy', actions: ['addToProject', 'unlink'],
}];

const setGroup = (groupPath: string | null, joinDisabled = false, key = CONFIG_KEY) => {
  storage.set(key, JSON.stringify({ groupPath, joinDisabled }));
};
const config = () => ({ groupPath: 'Freedom', joinDisabled: false });

test.beforeEach(() => {
  storage.clear();
  failWrites = false;
});

test('live-2: what a finished round means for the stored question', () => {
  const plan = questions.planProjectRoundQuestion;
  // A completed round, or nothing to sync any more: the question goes.
  for (const status of ['pulled', 'pushed', 'unchanged'] as const) {
    assert.deepEqual(plan({ result: { status } }), { action: 'clear' }, status);
  }
  for (const reason of ['noGroup', 'joinDisabled', 'groupMissing'] as const) {
    assert.deepEqual(plan({ result: { status: 'skipped', reason } }), { action: 'clear' }, reason);
    assert.deepEqual(plan({ error: new TeamSyncSkippedError(reason) }), { action: 'clear' }, `${reason} (manual)`);
  }
  // Nothing new about the question: it stays as it was.
  for (const reason of ['busy', 'locked', 'noProvider', 'staleData', 'restoreInProgress', 'interruptedApply', 'vaultNotReady', 'groupChanged'] as const) {
    assert.deepEqual(plan({ result: { status: 'skipped', reason } }), { action: 'keep' }, reason);
  }
  assert.deepEqual(plan({ error: new Error('network down') }), { action: 'keep' });

  // An automatic round: the result has only the reason; the details come from the skip it noted.
  const noted = new TeamSyncSkippedError('foreignCredentials', { foreignReferences: FOREIGN as never });
  const foreign = plan({ result: { status: 'skipped', reason: 'foreignCredentials' }, noted });
  assert.equal(foreign.action, 'set');
  assert.equal(foreign.action === 'set' && foreign.view.kind, 'foreign');
  assert.deepEqual(foreign.action === 'set' && foreign.view.message.valueLists?.items, [
    { key: 'teamSync.foreign.item', values: { source: 'db-1', target: 'deploy' } },
  ]);
  // A noted skip of another reason is not this result's (never mixed up).
  const other = plan({ result: { status: 'skipped', reason: 'idCollision' }, noted });
  assert.equal(other.action === 'set' && other.view.kind, 'collision');
  // The manual round throws the same question (the Команда tab, another window).
  assert.deepEqual(plan({ error: noted }), foreign);
  // Every question of the tab: N5, 3.4, unreadable secrets, a full storage, R6 mismatch, the shrink guard, a wrong key.
  const join = { groupPath: 'Freedom', hosts: 2, snippets: 0 };
  assert.equal((plan({ result: { status: 'skipped', reason: 'joinNeedsConfirmation', joinConflict: join } }) as { view: { kind: string } }).view.kind, 'joinConfirm');
  for (const reason of ['idInOtherProject', 'credentialsUnavailable', 'projectStateWriteFailed'] as const) {
    const planned = plan({ result: { status: 'skipped', reason } });
    assert.equal(planned.action === 'set' && planned.view.kind, 'skipped', reason);
  }
  assert.equal((plan({ error: new TeamSyncScopeMismatchError('Freedom', 'Freedom VPN') }) as { view: { kind: string } }).view.kind, 'mismatch');
  assert.equal((plan({ error: new TeamSyncShrinkBlockedError({ suspicious: true } as never) }) as { view: { kind: string } }).view.kind, 'shrinkBlocked');
  const wrongKey = Object.assign(new Error('The operation failed for an operation-specific reason'), { name: 'OperationError' });
  assert.equal((plan({ error: wrongKey }) as { view: { kind: string } }).view.kind, 'wrongKey');
});

test('live-2: the stored question is shown while it is about the current group; a completed round takes it away', async () => {
  setGroup('Freedom');
  const env = { readConfig: config } as never;
  const noted = new TeamSyncSkippedError('foreignCredentials', { foreignReferences: FOREIGN as never });
  // The round reports its skip through noteSkipped; the result is passed on as it was.
  const result = await questions.withProjectRoundQuestion('team', env, async (watched) => {
    watched.noteSkipped?.(noted);
    return { status: 'skipped', reason: 'foreignCredentials' };
  });
  assert.deepEqual(result, { status: 'skipped', reason: 'foreignCredentials' });
  const asked = questions.readProjectRoundQuestion('team');
  assert.equal(asked?.view.kind, 'foreign');
  assert.equal(asked?.name, 'Freedom', 'Freedom before M0 is named after its group');
  assert.deepEqual(questions.readProjectRoundQuestions().map((item) => item.projectId), ['team']);
  assert.doesNotMatch(storage.get(KEY)!, /PRIVATE|privateKey|password/i, 'only what the tab shows is stored');

  // The same question again keeps the time it was first asked; a busy round changes nothing.
  const firstAt = asked!.at;
  await questions.withProjectRoundQuestion('team', env, async (watched) => {
    watched.noteSkipped?.(noted);
    return { status: 'skipped', reason: 'foreignCredentials' };
  });
  await questions.withProjectRoundQuestion('team', env, async () => ({ status: 'skipped', reason: 'busy' }));
  assert.equal(questions.readProjectRoundQuestion('team')?.at, firstAt);

  // Another group picked, or «Не выбрана»: not shown (the next round settles it).
  setGroup('Other');
  assert.equal(questions.readProjectRoundQuestion('team'), null);
  setGroup(null, true);
  assert.equal(questions.readProjectRoundQuestion('team'), null);
  setGroup('Freedom');
  assert.ok(questions.readProjectRoundQuestion('team'));

  // A manual round that throws passes the error on and stores its question.
  const thrown = new TeamSyncSkippedError('idCollision');
  await assert.rejects(
    questions.withProjectRoundQuestion('team', env, async (watched) => {
      watched.noteSkipped?.(thrown);
      throw thrown;
    }),
    (error) => error === thrown,
  );
  assert.equal(questions.readProjectRoundQuestion('team')?.view.kind, 'collision');

  // The answer (a manual round that completes) takes it away.
  await questions.withProjectRoundQuestion('team', env, async () => ({ status: 'pulled', pushedAfterPull: true }));
  assert.equal(storage.has(KEY), false);
  assert.equal(questions.readProjectRoundQuestion('team'), null);
});

test('live-2: a project of the registry keeps its own question; a full storage never breaks the round', async () => {
  storage.set('clowder_projects_v1', JSON.stringify({
    v: 1,
    projects: [
      { id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 },
      { id: P, uid: P, type: 'bucket', name: 'Проект 2', fileName: `clowder-project-${P}.json`, createdAt: 1 },
    ],
  }));
  setGroup('Freedom');
  setGroup('Ops', false, `clowder_project_local_v1:${P}::team_sync_config_v1`);
  const env = { readConfig: () => ({ groupPath: 'Ops', joinDisabled: false }) } as never;
  await questions.withProjectRoundQuestion(P, env, async () => ({ status: 'skipped', reason: 'idInOtherProject' }));
  assert.deepEqual(questions.readProjectRoundQuestions().map((item) => [item.projectId, item.name]), [[P, 'Проект 2']]);
  assert.equal(questions.readProjectRoundQuestion('team'), null, 'Freedom has none');

  // Storage full: the question is not stored, the round's result is the same.
  storage.clear();
  failWrites = true;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const result = await questions.withProjectRoundQuestion('team', { readConfig: config } as never, async () => ({ status: 'skipped', reason: 'idInOtherProject' }));
    assert.deepEqual(result, { status: 'skipped', reason: 'idInOtherProject' });
  } finally {
    console.warn = warn;
  }
  assert.equal(storage.has(KEY), false);
  // Something this version cannot read is never shown.
  failWrites = false;
  setGroup('Freedom');
  for (const raw of ['{', JSON.stringify({ v: 2, view: {} }), JSON.stringify({ v: 1, groupPath: 'Freedom', view: { kind: 'other', message: { key: 'x' } } })]) {
    storage.set(KEY, raw);
    assert.equal(questions.readProjectRoundQuestion('team'), null, raw);
  }
});

test('UI-4 / MB-9: serverReadOnly is saved as a round question across page navigation', async () => {
  storage.clear();
  setGroup('Freedom');
  await questions.withProjectRoundQuestion('team', { readConfig: config } as never, async () => ({ status: 'skipped', reason: 'serverReadOnly' }));
  const saved = questions.readProjectRoundQuestion('team');
  assert.ok(saved);
  assert.equal(saved.view.kind, 'skipped');
  assert.equal((saved.view as { reason?: string }).reason, 'serverReadOnly');
});
