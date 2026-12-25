/**
 * The project sync runner (fork: Clowder projects,
 * docs/clowder/projects-design.md 5.2, 10.2 A1d).
 *
 * One runner in the main window, for every project:
 * - one queue: rounds run one at a time, in registry order;
 * - between rounds, after a round that applied a result, the runner waits
 *   until this window's vault data reflects that apply (the data generation
 *   counts up whenever the window's vault data changes). Otherwise the next
 *   round would compute from — and fully replace the vault with — data from
 *   before the apply. It never runs a round on such data: when the window
 *   does not catch up in time, the rest of the pass is deferred;
 * - a round that ends with `staleData` (3.23: the vault changed under its
 *   apply) runs again after 3 s; a manual round says so and retries.
 *
 * The schedule of each project is the 1.0.0 Freedom schedule
 * (`getTeamAutoSyncSchedule`): a join check right away, a round 3 s after
 * its slice changed, a cloud check every 3 minutes.
 *
 * A2e (6.1 M5, 3.7): the personal split runs in the same queue after every
 * round (also one skipped on a question) and on request (3 s after a vault
 * change, `requestPersonalSplit`) — always on window data that reflects the
 * previous apply.
 *
 * No React here (useProjectsAutoSync.ts wires it), so it is unit-tested.
 */

import { teamSyncOutcomeFromError, teamSyncOutcomeFromResult, type TeamSyncButtonOutcome } from '../teamSyncButton';
import {
  getTeamAutoSyncSchedule,
  type TeamSyncRunResult,
  type TeamSyncTrigger,
} from '../teamSyncRound';

export const PROJECT_AUTO_SYNC_DEBOUNCE_MS = 3_000;
export const PROJECT_REMOTE_CHECK_INTERVAL_MS = 3 * 60_000;
/** Fork (clowder server, B4): a server project is checked every minute (server-design 6.3, without SSE). */
export const SERVER_PROJECT_CHECK_INTERVAL_MS = 60_000;
/** A round refused as `staleData` runs again after this long (3.23). */
export const PROJECT_STALE_DATA_RETRY_MS = 3_000;
/** How long the runner waits for the window to reflect an apply before deferring. */
export const PROJECT_DATA_GENERATION_WAIT_MS = 10_000;
/** Background retries of one project after consecutive `staleData` rounds. */
const MAX_AUTO_STALE_DATA_RETRIES = 5;
/** Attempts of a manual round in all (the first one and the retries). */
export const MANUAL_STALE_DATA_ATTEMPTS = 3;

// ---------------------------------------------------------------------------
// Timers (injectable for tests)
// ---------------------------------------------------------------------------

export interface ProjectRunnerTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const realProjectRunnerTimers: ProjectRunnerTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

const sleepWith = (timers: ProjectRunnerTimers, ms: number): Promise<void> =>
  new Promise((resolve) => {
    timers.setTimeout(resolve, ms);
  });

// ---------------------------------------------------------------------------
// Data generation
// ---------------------------------------------------------------------------

export interface DataGenerationCounter {
  /** Current generation of this window's vault data. */
  value(): number;
  /** The window's vault data changed. */
  bump(): void;
  /** Resolves true once the generation is above `after`, false after `timeoutMs`. */
  waitFor(after: number, timeoutMs: number): Promise<boolean>;
}

export function createDataGenerationCounter(timers: ProjectRunnerTimers = realProjectRunnerTimers): DataGenerationCounter {
  let generation = 0;
  const waiters = new Set<{ after: number; done: (caughtUp: boolean) => void }>();
  return {
    value: () => generation,
    bump: () => {
      generation += 1;
      for (const waiter of [...waiters]) {
        if (generation > waiter.after) waiter.done(true);
      }
    },
    waitFor: (after, timeoutMs) => {
      if (generation > after) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const waiter = {
          after,
          done: (caughtUp: boolean) => {
            if (!waiters.delete(waiter)) return;
            timers.clearTimeout(timer);
            resolve(caughtUp);
          },
        };
        waiters.add(waiter);
        const timer = timers.setTimeout(() => waiter.done(false), timeoutMs);
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** What one project's round did in a pass. */
export interface ProjectRoundOutcome {
  projectId: string;
  /** The round's result (background rounds return skips). */
  result?: TeamSyncRunResult;
  /** What the round threw (manual skips, network, …). */
  error?: unknown;
  /** Not run: this window had not caught up with the previous apply. */
  deferred?: true;
}

/** The runner wraps the apply of a round's result with these. */
export interface ProjectRoundApplyHooks {
  /** Right before the apply starts. */
  beforeApply(): void;
  /** After the apply returned (the vault was written). */
  afterApply(): void;
}

export interface ProjectSyncRunnerDependencies {
  /** Bucket projects in registry order (Freedom included), read when a pass starts. */
  listProjectIds(): readonly string[];
  /** One round of a project; `hooks` must wrap the apply of its results. */
  runRound(projectId: string, trigger: TeamSyncTrigger, hooks: ProjectRoundApplyHooks): Promise<TeamSyncRunResult>;
  generation: Pick<DataGenerationCounter, 'value' | 'waitFor'>;
  timers?: ProjectRunnerTimers;
  generationWaitMs?: number;
  staleDataRetryMs?: number;
  /** A round threw (logged by the caller). */
  onRoundError?(projectId: string, trigger: TeamSyncTrigger, error: unknown): void;
  /** A manual round ended with `staleData` and is retried. */
  onStaleDataRetry?(projectId: string): void;
  /**
   * A2e (6.1 M5): the personal split (`runPersonalSplit`); `hooks` must wrap
   * its apply. Runs after every round and on `requestPersonalSplit`.
   */
  runPersonalSplit?(hooks: ProjectRoundApplyHooks): Promise<unknown>;
}

export interface ProjectSyncRunner {
  /**
   * Run rounds of `projectIds` (in registry order, one at a time). Background
   * requests made before their pass starts join it.
   */
  request(projectIds: readonly string[], trigger: TeamSyncTrigger): Promise<ProjectRoundOutcome[]>;
  /**
   * A2e (6.1 M5): run the personal split in the queue, once the window
   * reflects the previous apply. A request made before a pending one starts
   * joins it.
   */
  requestPersonalSplit(): Promise<void>;
  /**
   * Cancel the pending `staleData` retries (unmount). A pass in flight runs
   * to its end, and the runner keeps accepting requests (a StrictMode
   * remount reuses it).
   */
  dispose(): void;
}

interface Pass {
  trigger: TeamSyncTrigger;
  ids: Set<string>;
  resolve: (outcomes: ProjectRoundOutcome[]) => void;
  promise: Promise<ProjectRoundOutcome[]>;
}

const isStaleData = (outcome: Pick<ProjectRoundOutcome, 'result' | 'error'>): boolean =>
  outcome.result?.reason === 'staleData'
  || (Boolean(outcome.error) && typeof outcome.error === 'object'
    && (outcome.error as { reason?: unknown }).reason === 'staleData');

export function createProjectSyncRunner(dependencies: ProjectSyncRunnerDependencies): ProjectSyncRunner {
  const timers = dependencies.timers ?? realProjectRunnerTimers;
  const generationWaitMs = dependencies.generationWaitMs ?? PROJECT_DATA_GENERATION_WAIT_MS;
  const staleDataRetryMs = dependencies.staleDataRetryMs ?? PROJECT_STALE_DATA_RETRY_MS;
  let chain: Promise<void> = Promise.resolve();
  let pendingAuto: Pass | null = null;
  /** The generation before the last apply, until the window shows a newer one. */
  let awaitedGeneration: number | null = null;
  const staleRetries = new Map<string, number>();
  const retryTimers = new Map<string, unknown>();

  const newPass = (trigger: TeamSyncTrigger, ids: readonly string[]): Pass => {
    let resolve!: Pass['resolve'];
    const promise = new Promise<ProjectRoundOutcome[]>((done) => {
      resolve = done;
    });
    return { trigger, ids: new Set(ids), resolve, promise };
  };

  const scheduleStaleRetry = (projectId: string) => {
    const count = (staleRetries.get(projectId) ?? 0) + 1;
    staleRetries.set(projectId, count);
    if (count > MAX_AUTO_STALE_DATA_RETRIES || retryTimers.has(projectId)) return;
    retryTimers.set(projectId, timers.setTimeout(() => {
      retryTimers.delete(projectId);
      void request([projectId], 'auto');
    }, staleDataRetryMs));
  };

  const createApplyHooks = (): ProjectRoundApplyHooks => {
    let before = 0;
    return {
      beforeApply: () => {
        before = dependencies.generation.value();
      },
      afterApply: () => {
        // The window must show data newer than what it held before this
        // (the latest) apply before any further round computes from it.
        awaitedGeneration = awaitedGeneration === null ? before : Math.max(awaitedGeneration, before);
      },
    };
  };

  /** A2e (6.1 M5): the personal split, on window data that reflects the previous apply. */
  const runSplit = async (): Promise<void> => {
    if (!dependencies.runPersonalSplit) return;
    if (!(await waitForWindowData())) return;
    try {
      await dependencies.runPersonalSplit(createApplyHooks());
    } catch (error) {
      console.warn('[Clowder projects] The personal split failed', error);
    }
  };

  const runOne = async (projectId: string, trigger: TeamSyncTrigger): Promise<ProjectRoundOutcome> => {
    const hooks = createApplyHooks();
    const attempts = trigger === 'manual' ? MANUAL_STALE_DATA_ATTEMPTS : 1;
    let outcome: ProjectRoundOutcome = { projectId };
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) {
        dependencies.onStaleDataRetry?.(projectId);
        await sleepWith(timers, staleDataRetryMs);
        if (!(await waitForWindowData())) return { projectId, deferred: true };
      }
      try {
        outcome = { projectId, result: await dependencies.runRound(projectId, trigger, hooks) };
      } catch (error) {
        outcome = { projectId, error };
        dependencies.onRoundError?.(projectId, trigger, error);
      }
      if (!isStaleData(outcome)) break;
    }
    if (isStaleData(outcome)) {
      if (trigger === 'auto') scheduleStaleRetry(projectId);
    } else {
      staleRetries.delete(projectId);
    }
    return outcome;
  };

  /** True once the window reflects the last apply (or no apply is pending). */
  const waitForWindowData = async (): Promise<boolean> => {
    if (awaitedGeneration === null) return true;
    const awaited = awaitedGeneration;
    const caughtUp = await dependencies.generation.waitFor(awaited, generationWaitMs);
    if (caughtUp && awaitedGeneration === awaited) awaitedGeneration = null;
    return caughtUp;
  };

  const runPass = async (pass: Pass): Promise<void> => {
    if (pendingAuto === pass) pendingAuto = null;
    const outcomes: ProjectRoundOutcome[] = [];
    try {
      // A2b carry-over: a pass that cannot even list the projects (an
      // unreadable registry throws here) ends with what it has; the queue
      // goes on with the next request.
      let ids: readonly string[];
      try {
        ids = dependencies.listProjectIds();
      } catch (error) {
        console.warn('[Clowder projects] Could not list the projects; this pass is skipped', error);
        return;
      }
      const queue = ids.filter((id) => pass.ids.has(id));
      for (let index = 0; index < queue.length; index += 1) {
        if (!(await waitForWindowData())) {
          // Never compute on data from before the previous apply: the rest
          // of this pass waits for the next one.
          console.warn('[Clowder projects] The window did not reflect the last sync apply; deferring', queue.slice(index));
          for (const projectId of queue.slice(index)) outcomes.push({ projectId, deferred: true });
          break;
        }
        outcomes.push(await runOne(queue[index], pass.trigger));
        // A2e (6.1 M5): after every round, also one that waits for an answer.
        await runSplit();
      }
    } finally {
      pass.resolve(outcomes);
    }
  };

  function request(projectIds: readonly string[], trigger: TeamSyncTrigger): Promise<ProjectRoundOutcome[]> {
    if (projectIds.length === 0) return Promise.resolve([]);
    if (trigger === 'auto' && pendingAuto) {
      for (const id of projectIds) pendingAuto.ids.add(id);
      return pendingAuto.promise;
    }
    const pass = newPass(trigger, projectIds);
    if (trigger === 'auto') pendingAuto = pass;
    // A2b carry-over: whatever a pass throws, the queue recovers — the next
    // request still runs (the pass itself resolves with what it has).
    chain = chain.then(() => runPass(pass)).catch((error: unknown) => {
      console.warn('[Clowder projects] A sync pass failed', error);
      pass.resolve([]);
    });
    return pass.promise;
  }

  let pendingSplit: Promise<void> | null = null;
  const requestPersonalSplit = (): Promise<void> => {
    if (!dependencies.runPersonalSplit) return Promise.resolve();
    if (pendingSplit) return pendingSplit;
    const run = chain.then(() => {
      pendingSplit = null;
      return runSplit();
    });
    pendingSplit = run;
    chain = run.catch(() => undefined);
    return run;
  };

  return {
    request,
    requestPersonalSplit,
    dispose: () => {
      for (const handle of retryTimers.values()) timers.clearTimeout(handle);
      retryTimers.clear();
    },
  };
}

/**
 * The cat button's flash after a manual pass over several projects: the
 * worst outcome (5.2). A deferred project counts as a failure.
 */
export function worstProjectSyncOutcome(outcomes: readonly ProjectRoundOutcome[]): TeamSyncButtonOutcome {
  if (outcomes.length === 0) return { phase: 'notReady' };
  for (const outcome of outcomes) {
    const view = outcome.deferred
      ? { phase: 'error' as const, reason: 'vaultNotReady' }
      : outcome.error !== undefined
        ? teamSyncOutcomeFromError(outcome.error)
        : outcome.result
          ? teamSyncOutcomeFromResult(outcome.result)
          : { phase: 'ok' as const };
    if (view.phase === 'error') return view;
  }
  return { phase: 'ok' };
}

// ---------------------------------------------------------------------------
// Schedule (the 1.0.0 Freedom schedule, per project)
// ---------------------------------------------------------------------------

/** What the schedule of one project depends on (read at each render). */
export interface ProjectAutoSyncStatus {
  id: string;
  /** Runner enabled here, provider ready and a key configured. */
  active: boolean;
  groupPath: string | null;
  joinDisabled: boolean;
  securityState: string;
  /** Hash of the project's slice of this window's data (null: no group). */
  localHash: string | null;
  /**
   * A2b (3.13 п. 11, 5.2 «сразу»): the listed items missing here, as a key
   * (null or absent: none). A new key asks for a round right away.
   */
  missingMembersKey?: string | null;
  /** Fork (clowder server, B4): this project's check period (absent: the scheduler's, 3 minutes). */
  periodMs?: number;
}

interface ScheduledProject {
  status: ProjectAutoSyncStatus;
  joinCheck: boolean;
  debounced: boolean;
  periodic: boolean;
  periodMs: number;
  debounceTimer: unknown;
  periodicTimer: unknown;
}

export interface ProjectAutoSyncScheduler {
  update(statuses: readonly ProjectAutoSyncStatus[]): void;
  dispose(): void;
}

/**
 * Per project, exactly the three effects of the 1.0.0 `useTeamAutoSync`:
 * - join check: a round right away while joining, again when the security
 *   state changes;
 * - debounced: a round 3 s after the slice hash (or the security state)
 *   changed, the timer restarting on every change;
 * - periodic: a round every 3 minutes while sharing or joining.
 */
export function createProjectAutoSyncScheduler(input: {
  request: (projectId: string) => void;
  timers?: ProjectRunnerTimers;
  debounceMs?: number;
  periodMs?: number;
}): ProjectAutoSyncScheduler {
  const timers = input.timers ?? realProjectRunnerTimers;
  const debounceMs = input.debounceMs ?? PROJECT_AUTO_SYNC_DEBOUNCE_MS;
  const periodMs = input.periodMs ?? PROJECT_REMOTE_CHECK_INTERVAL_MS;
  const projects = new Map<string, ScheduledProject>();

  const stop = (entry: ScheduledProject) => {
    if (entry.debounceTimer !== null) timers.clearTimeout(entry.debounceTimer);
    if (entry.periodicTimer !== null) timers.clearInterval(entry.periodicTimer);
    entry.debounceTimer = null;
    entry.periodicTimer = null;
  };

  return {
    update(statuses) {
      const seen = new Set<string>();
      for (const status of statuses) {
        seen.add(status.id);
        const schedule = getTeamAutoSyncSchedule(status);
        const previous = projects.get(status.id) ?? null;
        const entry: ScheduledProject = previous ?? {
          status,
          joinCheck: false,
          debounced: false,
          periodic: false,
          debounceTimer: null,
          periodicTimer: null,
          periodMs: status.periodMs ?? periodMs,
        };
        const securityChanged = !previous || previous.status.securityState !== status.securityState;
        // Join flow: provider connected, no group yet, not opted out.
        if ((!previous || previous.joinCheck !== schedule.joinCheck || securityChanged) && schedule.joinCheck) {
          input.request(status.id);
        }
        // A2b (3.13 п. 11): a listed item went missing here: a round right away
        // (it comes back from the project file).
        if (schedule.debounced && status.missingMembersKey
          && status.missingMembersKey !== (previous?.status.missingMembersKey ?? null)) {
          input.request(status.id);
        }
        // Debounced round after local changes of the slice (and on start).
        if (!previous || previous.debounced !== schedule.debounced
          || previous.status.localHash !== status.localHash || securityChanged) {
          if (entry.debounceTimer !== null) timers.clearTimeout(entry.debounceTimer);
          entry.debounceTimer = null;
          if (schedule.debounced && status.localHash !== null) {
            entry.debounceTimer = timers.setTimeout(() => {
              entry.debounceTimer = null;
              input.request(status.id);
            }, debounceMs);
          }
        }
        // Periodic cloud (fork B4: or server) check.
        const every = status.periodMs ?? periodMs;
        if (!previous || previous.periodic !== schedule.periodic || previous.periodMs !== every) {
          if (entry.periodicTimer !== null) timers.clearInterval(entry.periodicTimer);
          entry.periodicTimer = schedule.periodic
            ? timers.setInterval(() => input.request(status.id), every)
            : null;
        }
        entry.periodMs = every;
        entry.status = status;
        entry.joinCheck = schedule.joinCheck;
        entry.debounced = schedule.debounced;
        entry.periodic = schedule.periodic;
        projects.set(status.id, entry);
      }
      for (const [id, entry] of projects) {
        if (seen.has(id)) continue;
        stop(entry);
        projects.delete(id);
      }
    },
    dispose() {
      for (const entry of projects.values()) stop(entry);
      projects.clear();
    },
  };
}
