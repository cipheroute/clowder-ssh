/**
 * The project sync runner (fork: Clowder projects,
 * docs/clowder/projects-design.md 5.2, 10.2 A1d): one queue in registry
 * order, one round at a time, and no round on window data that does not
 * reflect the previous apply yet.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      clear: () => store.clear(),
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}

const runnerModule = await import('./projectSyncRunner.ts');
const { listProjectSyncIds } = await import('./projectSyncEnvironment.ts');
const button = await import('../teamSyncButton.ts');
const { TeamSyncSkippedError } = await import('../teamSyncRound.ts');
const {
  createDataGenerationCounter,
  createProjectAutoSyncScheduler,
  createProjectSyncRunner,
  worstProjectSyncOutcome,
} = runnerModule;
type ProjectRunnerTimers = import('./projectSyncRunner.ts').ProjectRunnerTimers;
type ProjectRoundApplyHooks = import('./projectSyncRunner.ts').ProjectRoundApplyHooks;
type TeamSyncRunResult = import('../teamSyncRound.ts').TeamSyncRunResult;
type TeamSyncTrigger = import('../teamSyncRound.ts').TeamSyncTrigger;

const P_A = 'paaaaaaaaaaaaaaa';
const P_B = 'pbbbbbbbbbbbbbbb';

/** Timers driven by the test (`advance`), never by the clock. */
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; every: number | null; callback: () => void }>();
  const api: ProjectRunnerTimers & { advance(ms: number): void; pending(): number } = {
    setTimeout: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, every: null, callback });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    setInterval: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, every: ms, callback });
      return id;
    },
    clearInterval: (handle) => {
      timers.delete(handle as number);
    },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every === null) timers.delete(id);
        else timer.at += timer.every;
        timer.callback();
      }
      now = until;
    },
    pending: () => timers.size,
  };
  return api;
}

/** Let every queued promise continuation run. */
const settle = async () => {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

interface Gate {
  promise: Promise<void>;
  open(): void;
}
const gate = (): Gate => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

test('runner runs projects in registry order, one at a time', async () => {
  // Registry order, from the stored registry: Freedom is wherever the
  // registry puts it, and always there (first) when the registry lacks it.
  const entry = (id: string) => ({
    id, uid: id, type: 'bucket', name: id, fileName: id === 'team' ? 'netcatty-team-vault.json' : `clowder-project-${id}.json`, createdAt: 1,
  });
  assert.deepEqual(listProjectSyncIds({ v: 1, projects: [entry(P_B), entry('team'), entry(P_A)] }), [P_B, 'team', P_A]);
  assert.deepEqual(listProjectSyncIds({ v: 1, projects: [entry(P_A)] }), ['team', P_A]);
  assert.deepEqual(listProjectSyncIds(null), ['team']);
  assert.deepEqual(listProjectSyncIds({ v: 1, projects: [{ ...entry('team'), type: 'server' }] }), [], 'a stage B `team` is no bucket project');

  const order = ['team', P_A, P_B];
  const started: string[] = [];
  const gates = new Map<string, Gate>();
  let running = 0;
  let maxRunning = 0;
  const generation = createDataGenerationCounter(fakeTimers());
  const runner = createProjectSyncRunner({
    listProjectIds: () => order,
    generation,
    runRound: async (projectId) => {
      started.push(projectId);
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      const wait = gate();
      gates.set(projectId, wait);
      await wait.promise;
      running -= 1;
      return { status: 'unchanged' };
    },
  });

  // Requested out of order: run in registry order.
  const first = runner.request([P_B, 'team', P_A], 'auto');
  await settle();
  assert.deepEqual(started, ['team'], 'one round at a time');
  // Requests made while a pass runs wait for it: background ones join the next pass.
  const second = runner.request([P_B], 'auto');
  const third = runner.request(['team'], 'auto');
  const manual = runner.request([P_A], 'manual');
  gates.get('team')!.open();
  await settle();
  assert.deepEqual(started, ['team', P_A]);
  gates.get(P_A)!.open();
  await settle();
  gates.get(P_B)!.open();
  const outcomes = await first;
  assert.deepEqual(outcomes.map((outcome) => outcome.projectId), ['team', P_A, P_B]);
  await settle();
  // The next background pass holds both later requests, in registry order.
  assert.deepEqual(started, ['team', P_A, P_B, 'team']);
  gates.get('team')!.open();
  await settle();
  assert.deepEqual(started, ['team', P_A, P_B, 'team', P_B]);
  gates.get(P_B)!.open();
  assert.equal(second, third, 'one pass for both background requests');
  assert.deepEqual((await second).map((outcome) => outcome.projectId), ['team', P_B]);
  await settle();
  assert.deepEqual(started, ['team', P_A, P_B, 'team', P_B, P_A], 'the manual request runs after them');
  gates.get(P_A)!.open();
  assert.deepEqual((await manual).map((outcome) => outcome.projectId), [P_A]);
  assert.equal(maxRunning, 1, 'never two rounds at once');

  // A project no longer in the registry is not run.
  assert.deepEqual(await runner.request(['p222222222222222'], 'auto'), []);
});

test('runner waits for a new data generation before the next project', async () => {
  const timers = fakeTimers();
  const generation = createDataGenerationCounter(timers);
  const started: Array<{ projectId: string; generation: number }> = [];
  const applies = new Set<string>(['team']);
  const runner = createProjectSyncRunner({
    listProjectIds: () => ['team', P_A, P_B],
    generation,
    timers,
    generationWaitMs: 10_000,
    runRound: async (projectId: string, _trigger: TeamSyncTrigger, hooks: ProjectRoundApplyHooks): Promise<TeamSyncRunResult> => {
      started.push({ projectId, generation: generation.value() });
      if (applies.has(projectId)) {
        // The round applies its result (the full vault import).
        hooks.beforeApply();
        hooks.afterApply();
        return { status: 'pulled' };
      }
      return { status: 'unchanged' };
    },
  });

  const pass = runner.request(['team', P_A, P_B], 'auto');
  await settle();
  assert.deepEqual(started.map((item) => item.projectId), ['team'], 'P_A waits: the window does not show the apply yet');
  timers.advance(5_000);
  await settle();
  assert.equal(started.length, 1);
  // The window re-renders with the applied vault: the next project runs on it.
  generation.bump();
  await settle();
  assert.deepEqual(started.map((item) => item.projectId), ['team', P_A, P_B]);
  assert.equal(started[1].generation, 1, 'P_A computed from the new generation');
  assert.deepEqual((await pass).map((outcome) => outcome.projectId), ['team', P_A, P_B]);

  // A round without an apply does not make the next one wait.
  applies.clear();
  const quiet = runner.request(['team', P_A], 'auto');
  await settle();
  assert.deepEqual((await quiet).map((outcome) => outcome.result?.status), ['unchanged', 'unchanged']);

  // The window does not catch up in time: the rest of the pass is deferred,
  // never run on the old data, and the next pass still waits for it.
  applies.add(P_A);
  started.length = 0;
  const late = runner.request(['team', P_A, P_B], 'auto');
  await settle();
  assert.deepEqual(started.map((item) => item.projectId), ['team', P_A]);
  timers.advance(10_000);
  const lateOutcomes = await late;
  assert.deepEqual(lateOutcomes.map((outcome) => [outcome.projectId, Boolean(outcome.deferred)]), [
    ['team', false], [P_A, false], [P_B, true],
  ]);
  const next = runner.request([P_B], 'auto');
  await settle();
  assert.deepEqual(started.map((item) => item.projectId), ['team', P_A], 'still waiting for the window');
  generation.bump();
  await settle();
  assert.deepEqual(started.map((item) => item.projectId), ['team', P_A, P_B]);
  assert.deepEqual((await next).map((outcome) => outcome.result?.status), ['unchanged']);
});

test('runner: a staleData round runs again after 3 s; a manual one retries in place, up to three attempts', async () => {
  const timers = fakeTimers();
  const generation = createDataGenerationCounter(timers);
  const calls: Array<[string, TeamSyncTrigger]> = [];
  let staleLeft = 1;
  const retried: string[] = [];
  const runner = createProjectSyncRunner({
    listProjectIds: () => ['team', P_A],
    generation,
    timers,
    onStaleDataRetry: (projectId) => retried.push(projectId),
    runRound: async (projectId, trigger) => {
      calls.push([projectId, trigger]);
      if (staleLeft > 0) {
        staleLeft -= 1;
        if (trigger === 'manual') throw new TeamSyncSkippedError('staleData');
        return { status: 'skipped', reason: 'staleData' };
      }
      return { status: 'pushed' };
    },
  });
  const auto = await runner.request([P_A], 'auto');
  assert.equal(auto[0].result?.reason, 'staleData');
  assert.deepEqual(calls, [[P_A, 'auto']]);
  timers.advance(2_999);
  await settle();
  assert.equal(calls.length, 1);
  timers.advance(1);
  await settle();
  assert.deepEqual(calls, [[P_A, 'auto'], [P_A, 'auto']], 'repeated after 3 s');

  calls.length = 0;
  staleLeft = 1;
  const manual = runner.request(['team'], 'manual');
  await settle();
  assert.deepEqual(retried, ['team'], 'the manual round says it retries');
  timers.advance(3_000);
  await settle();
  const outcome = await manual;
  assert.equal(outcome[0].result?.status, 'pushed');
  assert.deepEqual(calls, [['team', 'manual'], ['team', 'manual']]);

  // Always stale: a manual request gives up after three attempts.
  calls.length = 0;
  staleLeft = 10;
  const stubborn = runner.request(['team'], 'manual');
  for (let index = 0; index < 3; index += 1) {
    await settle();
    timers.advance(3_000);
  }
  const given = await stubborn;
  assert.equal((given[0].error as { reason?: string }).reason, 'staleData');
  assert.equal(calls.length, 3);
  assert.deepEqual(worstProjectSyncOutcome(given), { phase: 'error', reason: 'staleData' });
  runner.dispose();
});

test('scheduler: each project gets the 1.0.0 Freedom schedule (join check, 3 s after a change, every 3 minutes)', () => {
  const timers = fakeTimers();
  const requests: string[] = [];
  const scheduler = createProjectAutoSyncScheduler({ request: (id) => requests.push(id), timers });
  const status = (id: string, extra: Partial<import('./projectSyncRunner.ts').ProjectAutoSyncStatus> = {}) => ({
    id, active: true, groupPath: 'G', joinDisabled: false, securityState: 'UNLOCKED', localHash: 'h1', ...extra,
  });
  // Freedom shares a group; P_A joins from its file (no group yet); P_B is not set up.
  scheduler.update([status('team'), status(P_A, { groupPath: null, localHash: null }), status(P_B, { active: false })]);
  assert.deepEqual(requests, [P_A], 'join check right away');
  timers.advance(3_000);
  assert.deepEqual(requests, [P_A, 'team'], 'the debounced round of the shared group');
  // A change of the slice restarts the 3 s timer.
  scheduler.update([status('team', { localHash: 'h2' }), status(P_A, { groupPath: null, localHash: null }), status(P_B, { active: false })]);
  timers.advance(2_000);
  scheduler.update([status('team', { localHash: 'h3' }), status(P_A, { groupPath: null, localHash: null }), status(P_B, { active: false })]);
  timers.advance(2_000);
  assert.deepEqual(requests, [P_A, 'team']);
  timers.advance(1_000);
  assert.deepEqual(requests, [P_A, 'team', 'team']);
  // An unchanged render schedules nothing.
  scheduler.update([status('team', { localHash: 'h3' }), status(P_A, { groupPath: null, localHash: null }), status(P_B, { active: false })]);
  timers.advance(3_000);
  assert.deepEqual(requests, [P_A, 'team', 'team']);
  // Every 3 minutes: both active projects (sharing or joining), not P_B.
  requests.length = 0;
  timers.advance(3 * 60_000 - 6_000);
  assert.deepEqual(requests.sort(), [P_A, 'team'].sort());
  // A project that goes away (left, registry) stops.
  requests.length = 0;
  scheduler.update([status('team', { localHash: 'h3' })]);
  timers.advance(3 * 60_000);
  assert.deepEqual(requests, ['team']);
  scheduler.dispose();
  assert.equal(timers.pending(), 0);
});

test('scheduler (fork B4): a server project is checked every 60 s, a bucket one every 3 minutes', () => {
  const timers = fakeTimers();
  const requests: string[] = [];
  const scheduler = createProjectAutoSyncScheduler({ request: (id) => requests.push(id), timers });
  const status = (id: string, extra: Partial<import('./projectSyncRunner.ts').ProjectAutoSyncStatus> = {}) => ({
    id, active: true, groupPath: 'G', joinDisabled: false, securityState: 'UNLOCKED', localHash: 'h1', ...extra,
  });
  scheduler.update([status('team'), status(P_A, { periodMs: 60_000 })]);
  timers.advance(3_000);
  requests.length = 0;
  timers.advance(60_000);
  assert.deepEqual(requests, [P_A]);
  timers.advance(3 * 60_000 - 63_000);
  assert.deepEqual(requests.sort(), [P_A, P_A, P_A, 'team'].sort(), 'at 1, 2 and 3 minutes; Freedom at 3');
  // The period follows the status (the project became a server one).
  requests.length = 0;
  scheduler.update([status('team', { periodMs: 60_000 }), status(P_A, { periodMs: 60_000 })]);
  timers.advance(60_000);
  assert.deepEqual(requests.sort(), [P_A, 'team'].sort());
  scheduler.dispose();
  assert.equal(timers.pending(), 0);
});

test('cat button: the request may name a project; the flash is the worst outcome, "not set up" only with nothing to run', () => {
  const target = new EventTarget();
  const details: unknown[] = [];
  target.addEventListener(button.TEAM_SYNC_NOW_EVENT, (event) => details.push((event as CustomEvent).detail));
  button.requestTeamSyncNow(target);
  button.requestTeamSyncNow(target, P_A);
  assert.deepEqual(details, [null, { projectId: P_A }]);

  assert.deepEqual(worstProjectSyncOutcome([]), { phase: 'notReady' });
  assert.deepEqual(worstProjectSyncOutcome([
    { projectId: 'team', result: { status: 'pushed' } },
    { projectId: P_A, result: { status: 'unchanged' } },
  ]), { phase: 'ok' });
  assert.deepEqual(worstProjectSyncOutcome([
    { projectId: 'team', result: { status: 'pushed' } },
    { projectId: P_A, error: new TeamSyncSkippedError('joinNeedsConfirmation') },
  ]), { phase: 'error', reason: 'joinNeedsConfirmation' });
  assert.deepEqual(worstProjectSyncOutcome([
    { projectId: 'team', result: { status: 'pulled' } },
    { projectId: P_A, deferred: true },
  ]), { phase: 'error', reason: 'vaultNotReady' });
});

test('A2b carry-over (A1d): a pass whose project list throws ends, and the next request still runs (the queue recovers)', async () => {
  const generation = createDataGenerationCounter(fakeTimers());
  const started: string[] = [];
  let failures = 1;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const runner = createProjectSyncRunner({
      listProjectIds: () => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('registry unreadable');
        }
        return ['team', P_A];
      },
      generation,
      runRound: async (projectId) => {
        started.push(projectId);
        return { status: 'unchanged' };
      },
    });
    assert.deepEqual(await runner.request(['team'], 'auto'), [], 'the failed pass resolves with nothing run');
    assert.deepEqual(started, []);
    const next = await runner.request(['team', P_A], 'manual');
    assert.deepEqual(next.map((outcome) => outcome.projectId), ['team', P_A], 'the next request runs');
    assert.deepEqual(started, ['team', P_A]);
    // Background requests keep working too.
    assert.deepEqual((await runner.request([P_A], 'auto')).map((outcome) => outcome.projectId), [P_A]);
  } finally {
    console.warn = warn;
  }
});

test('A2b (3.13 п. 11, 5.2): a listed item missing here asks for a round right away, once per change', () => {
  const timers = fakeTimers();
  const requests: string[] = [];
  const scheduler = createProjectAutoSyncScheduler({ request: (id) => requests.push(id), timers });
  const status = (missingMembersKey: string | null, localHash = 'h1') => ({
    id: 'team', active: true, groupPath: 'Freedom', joinDisabled: false, securityState: 'UNLOCKED', localHash, missingMembersKey,
  });
  scheduler.update([status(null)]);
  assert.deepEqual(requests, [], 'nothing missing: only the debounced round later');
  scheduler.update([status('["k1"]', 'h2')]);
  assert.deepEqual(requests, ['team'], 'right away, not after 3 s');
  scheduler.update([status('["k1"]', 'h2')]);
  assert.deepEqual(requests, ['team'], 'the same missing items ask once');
  timers.advance(3_000);
  assert.deepEqual(requests, ['team', 'team'], 'the debounced round of the change still runs');
  scheduler.dispose();
});

test('A2e (6.1 M5, 3.7): the personal split runs after every round — also one that waits for an answer — and on request, always on window data that reflects the previous apply', async () => {
  const timers = fakeTimers();
  const generation = createDataGenerationCounter(timers);
  const events: string[] = [];
  let splitApplies = false;
  const runner = createProjectSyncRunner({
    listProjectIds: () => ['team', P_A],
    generation,
    timers,
    generationWaitMs: 10_000,
    runRound: async (projectId: string, _trigger: TeamSyncTrigger, hooks: ProjectRoundApplyHooks): Promise<TeamSyncRunResult> => {
      events.push(`round:${projectId}@${generation.value()}`);
      if (projectId === 'team') {
        hooks.beforeApply();
        hooks.afterApply();
        return { status: 'pulled' };
      }
      // A round that stops on a question (N5): the split still runs after it.
      return { status: 'skipped', reason: 'joinNeedsConfirmation' };
    },
    runPersonalSplit: async (hooks) => {
      events.push(`split@${generation.value()}`);
      if (splitApplies) {
        hooks.beforeApply();
        hooks.afterApply();
      }
      return { status: splitApplies ? 'applied' : 'none' };
    },
  });

  const pass = runner.request(['team', P_A], 'auto');
  await settle();
  assert.deepEqual(events, ['round:team@0'], 'the split after Freedom waits for the window to show its apply');
  generation.bump();
  await settle();
  assert.deepEqual(events, ['round:team@0', 'split@1', `round:${P_A}@1`, 'split@1']);
  await pass;

  // On request (3 s after a vault change): in the queue; one that applies makes the next round wait.
  events.length = 0;
  splitApplies = true;
  const first = runner.requestPersonalSplit();
  const joined = runner.requestPersonalSplit();
  await Promise.all([first, joined]);
  assert.deepEqual(events, ['split@1'], 'a request made before the pending one started joins it');
  const after = runner.request([P_A], 'auto');
  await settle();
  assert.deepEqual(events, ['split@1'], 'the next round waits for the window to show the split');
  generation.bump();
  await settle();
  await after;
  assert.deepEqual(events, ['split@1', `round:${P_A}@2`, 'split@2'], 'and the split again after that round');

  // A failing split is logged; the queue goes on.
  const warn = console.warn;
  console.warn = () => {};
  try {
    const failing = createProjectSyncRunner({
      listProjectIds: () => ['team'],
      generation: createDataGenerationCounter(timers),
      timers,
      runRound: async () => ({ status: 'unchanged' }),
      runPersonalSplit: async () => {
        throw new Error('split failed');
      },
    });
    await failing.requestPersonalSplit();
    assert.deepEqual((await failing.request(['team'], 'auto')).map((outcome) => outcome.result?.status), ['unchanged']);
  } finally {
    console.warn = warn;
  }
});

test('A2e wiring (6.1 M5): the main window\'s runner runs the personal split 3 s after every vault change and after every round, through the round\'s apply hooks', async () => {
  const { readFileSync } = await import('node:fs');
  assert.equal(runnerModule.PROJECT_AUTO_SYNC_DEBOUNCE_MS, 3_000);
  const hook = readFileSync(new URL('./useProjectsAutoSync.ts', import.meta.url), 'utf8');
  // Fix concurrency-2 (3.23): the split's apply is refused while this window lags a vault write.
  assert.match(hook, /runPersonalSplit: \(hooks\) => runPersonalSplit\(\{\s*getLocalData: \(\) => localDataRef\.current,\s*applyResult: async \(result, context\) => \{\s*hooks\.beforeApply\(\);\s*await applyRef\.current\(result, withWindowVaultLagCheck\(context, windowLag\)\);\s*hooks\.afterApply\(\);/);
  assert.match(hook, /useEffect\(\(\) => \{\s*if \(!enabled\) return undefined;\s*const timer = setTimeout\(\(\) => \{\s*void machine\.runner\.requestPersonalSplit\(\);\s*\}, PROJECT_AUTO_SYNC_DEBOUNCE_MS\);\s*return \(\) => clearTimeout\(timer\);\s*\}, \[enabled, localData, machine\]\);/);
});
