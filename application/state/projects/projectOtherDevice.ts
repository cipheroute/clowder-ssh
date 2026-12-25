/**
 * Changes of a project that came from another device of yours (fork:
 * Clowder projects, docs/clowder/projects-design.md 3.22, 3.23, 7.9, 10.2
 * A2e).
 *
 * - `withPersonalApplyMarks` wraps every apply of the personal channel
 *   (`handleApplySyncPayload` and `handleApplyConvergentSyncPayload` in
 *   AppSideEffects.tsx, the three applies of SettingsSyncTab.tsx; 3.22 п. 6).
 *   It takes the vault replace lock `clowder-vault-replace` (3.23) and,
 *   right before the apply, writes the marks «пришло с другого устройства»
 *   of each connected project (projectOtherDeviceMarks.ts): the project's
 *   slice of the vault now against its slice of the vault the payload
 *   leaves. A personal apply inside a restore guard is a restore (P4f): it
 *   writes none. One whose marks cannot be written (or computed: the vault
 *   is not loaded) runs as a restore too: every project's agreement is
 *   voided first, so nothing of a project changes for its members unasked
 *   (fix loss-1). The vault it compares with is the
 *   window's once the window shows the last vault writes
 *   (`usePersonalApplyVault`: a project apply of this window, a write of
 *   another window), so a round that just applied is not reverted unmarked.
 * - `createProjectMarksAccess` gives a project round its marks (the
 *   environment's `otherDeviceMarks`).
 * - `readOtherDeviceSummary` / `useOtherDeviceSummary`: what is waiting for
 *   an answer, for the block 7.9 and the cat button's tooltip.
 */

import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';

import { stripSyncPayloadEncryptedCredentials } from '../../../domain/credentials';
import type { ClowderProjectId } from '../../../domain/clowderProjects';
import {
  projectGroupScope,
  projectOutgoingSlice,
  type ProjectSpace,
} from '../../../domain/projectSpaces';
import type { SyncPayload } from '../../../domain/sync';
import { buildTeamPayload, type TeamSyncLocalData } from '../../../domain/teamSync';
import {
  STORAGE_KEY_GROUP_CONFIGS,
  STORAGE_KEY_GROUPS,
  STORAGE_KEY_HOSTS,
  STORAGE_KEY_IDENTITIES,
  STORAGE_KEY_KEYS,
  STORAGE_KEY_PROXY_PROFILES,
  STORAGE_KEY_SNIPPET_PACKAGES,
  STORAGE_KEY_SNIPPETS,
} from '../../../infrastructure/config/storageKeys';
import { LOCAL_STORAGE_ADAPTER_CHANGED_EVENT } from '../../../infrastructure/persistence/localStorageAdapter';
import { isTeamSyncRestoreGuardActive } from '../teamSyncRestore';
import {
  diffProjectMarkItems,
  mergeOtherDeviceMarks,
  noteProjectWrites,
  noteReleasedHeldItems,
  projectMarkItems,
  readOtherDeviceMarks,
  readProjectWrites,
  vaultAfterPersonalApply,
  writeOtherDeviceMarks,
  type OtherDeviceMark,
  type OtherDeviceMarkKind,
  type OtherDeviceShownMark,
  type ProjectMarksAccess,
  type StoredOtherDeviceMarks,
} from './projectOtherDeviceMarks';
import { readProjectNames, readProjectSpaces } from './projectSpaceState';
import { voidAllProjectAgreementsForRestore } from './projectTeamSyncState';
import { isProjectStateWriteError, ProjectStateWriteError } from './teamSliceRules';
import { trackPersonalApply, VAULT_REPLACE_COLLECTIONS, vaultReplaceCount, withVaultReplaceLock } from './vaultReplace';

// ---------------------------------------------------------------------------
// The slice the marks compare
// ---------------------------------------------------------------------------

/**
 * The slice of `project` the marks compare: by references while its list is
 * not in force (Freedom before migration_v1, the 1.0.0 slice), else by the
 * list — with every script a project host or group runs (a superset of what
 * 3.12 lets a round send, as the runner's hash).
 */
export function projectMarkSlice(
  data: TeamSyncLocalData,
  project: ProjectSpace,
  projects: readonly ProjectSpace[],
): Partial<SyncPayload> {
  if (project.listInForce === false) return buildTeamPayload(data, project.groupPath);
  return projectOutgoingSlice(
    data,
    projectGroupScope(project, projects),
    project.members,
    { file: data as SyncPayload },
    0,
  );
}

// ---------------------------------------------------------------------------
// The hook (3.22 п. 1, 6)
// ---------------------------------------------------------------------------

/** Where the marks of a personal apply are read and written (injectable for tests). */
export interface PersonalApplyMarksDependencies {
  /** Every project here (its group '' when none is chosen). */
  readProjects(): ProjectSpace[];
  readMarks(projectId: string): StoredOtherDeviceMarks;
  writeMarks(projectId: string, marks: readonly OtherDeviceMark[]): boolean;
  /** A restore guard is applying in this window (P4f: no marks). */
  isRestoreActive(): boolean;
  /** `clowder-vault-replace` (3.23). */
  withLock<T>(task: () => Promise<T>): Promise<T>;
  /** P4f: void every project's agreement and take every mark away (an apply that cannot be marked, fix loss-1). */
  voidAgreements(): void;
  now(): number;
}

export const LOCAL_PERSONAL_APPLY_MARKS: PersonalApplyMarksDependencies = Object.freeze({
  readProjects: () => readProjectSpaces(),
  readMarks: readOtherDeviceMarks,
  writeMarks: writeOtherDeviceMarks,
  isRestoreActive: isTeamSyncRestoreGuardActive,
  withLock: <T>(task: () => Promise<T>) => withVaultReplaceLock(task),
  voidAgreements: voidAllProjectAgreementsForRestore,
  now: () => Date.now(),
});

/** What one personal apply marked, per project. */
export type PersonalApplyMarksResult = Record<string, OtherDeviceMark[]>;

/**
 * The marks of one personal apply (3.22 п. 1): for each project with a
 * group, its slice of `before` against its slice of `after`, merged into
 * the stored marks. Throws `ProjectStateWriteError` when the marks of a
 * project cannot be written (or a newer version's marks are stored).
 */
export function recordPersonalApplyMarks(
  before: TeamSyncLocalData,
  after: TeamSyncLocalData,
  dependencies: PersonalApplyMarksDependencies = LOCAL_PERSONAL_APPLY_MARKS,
): PersonalApplyMarksResult {
  const projects = dependencies.readProjects();
  const at = dependencies.now();
  const out: PersonalApplyMarksResult = {};
  for (const project of projects) {
    if (!project.groupPath) continue;
    const scope = projectGroupScope(project, projects);
    const fresh = diffProjectMarkItems(
      projectMarkItems(projectMarkSlice(before, project, projects), scope),
      projectMarkItems(projectMarkSlice(after, project, projects), scope),
      at,
    );
    if (fresh.length === 0) continue;
    const stored = dependencies.readMarks(project.id);
    if (!stored.writable) throw new ProjectStateWriteError('marks');
    const merged = mergeOtherDeviceMarks(stored.marks, fresh);
    if (!dependencies.writeMarks(project.id, merged)) throw new ProjectStateWriteError('marks');
    out[project.id] = fresh;
  }
  return out;
}

export interface PersonalApplyMarksInput {
  /** The payload the personal channel applies. */
  payload: SyncPayload;
  /**
   * This window's vault right now (null: not loaded yet), read under the
   * lock — in the app `usePersonalApplyVault`, which first waits until the
   * window shows the last vault writes.
   */
  readVault: () => TeamSyncLocalData | null | undefined | Promise<TeamSyncLocalData | null | undefined>;
}

/**
 * A personal apply in a window whose vault is not loaded yet, while a
 * project has a group here: its marks cannot be computed (nothing to compare
 * with). Unmarked, its removals would reach the project's members as
 * deletions (3.22), so `withPersonalApplyMarks` runs it as a restore (P4f).
 */
export class PersonalApplyVaultNotReadyError extends Error {
  constructor() {
    super('The vault of this window is not loaded yet; the personal sync apply waits (projects 3.22)');
    this.name = 'PersonalApplyVaultNotReadyError';
  }
}

/**
 * Every apply of the personal channel runs inside this hook (3.22 п. 6,
 * 3.23): under `clowder-vault-replace`, after the marks of each connected
 * project were written. A restore guard applying in this window writes no
 * marks (P4f). When the marks cannot be written (or a vault that is not
 * loaded leaves nothing to compare with) the apply still runs — the
 * personal manager may have uploaded it already — as a restore: every
 * project's agreement is voided first (P4f, fix loss-1). With no project
 * group here it is exactly the upstream apply (under the lock).
 */
export function withPersonalApplyMarks<T>(
  input: PersonalApplyMarksInput,
  apply: () => T | Promise<T>,
  dependencies: PersonalApplyMarksDependencies = LOCAL_PERSONAL_APPLY_MARKS,
): Promise<T> {
  return dependencies.withLock(async () => {
    if (!dependencies.isRestoreActive()) {
      try {
        const before = await input.readVault();
        if (before) {
          const after = vaultAfterPersonalApply(before, stripSyncPayloadEncryptedCredentials(input.payload));
          recordPersonalApplyMarks(before, after, dependencies);
        } else if (dependencies.readProjects().some((project) => project.groupPath)) {
          throw new PersonalApplyVaultNotReadyError();
        }
      } catch (error) {
        if (!isProjectStateWriteError(error) && !(error instanceof PersonalApplyVaultNotReadyError)) throw error;
        // Fix (loss-1): the personal manager may already have uploaded this
        // payload and saved it as its base (useAutoSync.syncNow uploads,
        // then applies). Refused here, the next personal upload would record
        // everything it brought as deletions on every device. So it runs as
        // a restore (P4f): every project's agreement is void — the next
        // round of each is a union that asks (N5), nothing missing becomes a
        // deletion in a project file — and the marks go.
        console.warn('[Clowder projects] The marks «с другого устройства» cannot be recorded; the personal apply runs as a restore (P4f)', error);
        dependencies.voidAgreements();
      }
    }
    // Fix (concurrency-0, concurrency-2): until this window shows the import,
    // its rounds read nothing after the network and its applies are refused.
    return trackPersonalApply(apply);
  });
}

// ---------------------------------------------------------------------------
// The vault a personal apply starts from (A2e fix, 3.22, 3.23)
// ---------------------------------------------------------------------------

/** The longest a personal apply waits (under the lock) for this window's vault to show the last writes. */
export const PERSONAL_APPLY_CATCH_UP_MS = 2_000;
const CATCH_UP_POLL_MS = 25;

type VaultCollectionName = (typeof VAULT_REPLACE_COLLECTIONS)[number];

/** The stored vault keys and the window collection each one feeds. */
const VAULT_KEY_COLLECTIONS: ReadonlyMap<string, VaultCollectionName> = new Map([
  [STORAGE_KEY_HOSTS, 'hosts'],
  [STORAGE_KEY_KEYS, 'keys'],
  [STORAGE_KEY_IDENTITIES, 'identities'],
  [STORAGE_KEY_PROXY_PROFILES, 'proxyProfiles'],
  [STORAGE_KEY_SNIPPETS, 'snippets'],
  [STORAGE_KEY_GROUPS, 'customGroups'],
  [STORAGE_KEY_SNIPPET_PACKAGES, 'snippetPackages'],
  [STORAGE_KEY_GROUP_CONFIGS, 'groupConfigs'],
]);

export interface PersonalApplyVaultTracker {
  /** After every commit: this window's vault (null: not loaded). */
  note(vault: TeamSyncLocalData | null | undefined): void;
  /** A `storage` event: another window wrote `key`. */
  noteStorageWrite(key: string | null | undefined): void;
  /** True while the window's vault does not show a write it was told of yet. */
  isBehind(): boolean;
  /** The window's vault once it shows them (or after `waitMs`); stable, for `readVault`. */
  read(): Promise<TeamSyncLocalData | null>;
}

/**
 * The vault a personal apply compares with (3.22 п. 1). The window's React
 * state lags behind two kinds of writes: a project apply of this window
 * (its import is committed by React a moment later) and a write of another
 * window (it arrives as a `storage` event; the state follows after
 * decrypting). A personal apply that compared with the vault from before
 * such a write would revert what a round just brought — unmarked, the next
 * round would send that as this device's deletions. So `read` waits (under
 * the lock, at most `waitMs`) until the window's collections changed after
 * the last such write; then it takes the window's vault. After `waitMs` it
 * takes it anyway (a write that never shows here, e.g. one the vault state
 * ignores, must not stop personal sync) and says so in the console.
 *
 * Limitation: a write of another window whose `storage` event reaches this
 * window only after the lock was granted is not waited for.
 */
export function createPersonalApplyVaultTracker(options: {
  replaceCount?: () => number;
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
} = {}): PersonalApplyVaultTracker {
  const replaceCount = options.replaceCount ?? vaultReplaceCount;
  const waitMs = options.waitMs ?? PERSONAL_APPLY_CATCH_UP_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  let seq = 0;
  let vault: TeamSyncLocalData | null = null;
  const shown = new Map<VaultCollectionName, unknown>();
  const shownAt = new Map<VaultCollectionName, number>();
  const writtenAt = new Map<VaultCollectionName, number>();
  let replacesShown = replaceCount();

  const isBehind = (): boolean => {
    if (replaceCount() > replacesShown) return true;
    for (const [name, at] of writtenAt) {
      if ((shownAt.get(name) ?? 0) < at) return true;
    }
    return false;
  };

  return {
    note(next) {
      vault = next ?? null;
      if (!next) {
        shown.clear();
        return;
      }
      let changed = false;
      for (const name of VAULT_REPLACE_COLLECTIONS) {
        if (shown.has(name) && shown.get(name) === next[name]) continue;
        shown.set(name, next[name]);
        shownAt.set(name, ++seq);
        changed = true;
      }
      if (changed) replacesShown = replaceCount();
    },
    noteStorageWrite(key) {
      const name = key ? VAULT_KEY_COLLECTIONS.get(key) : undefined;
      if (name) writtenAt.set(name, ++seq);
    },
    isBehind,
    async read() {
      const deadline = now() + waitMs;
      while (isBehind() && now() < deadline) await sleep(CATCH_UP_POLL_MS);
      if (isBehind()) {
        console.warn('[Clowder projects] This window has not shown the last vault write yet; the personal sync apply compares with what it shows');
        // Taken as shown: one write that never shows here delays one apply only.
        for (const name of writtenAt.keys()) shownAt.set(name, ++seq);
        replacesShown = replaceCount();
      }
      return vault;
    },
  };
}

/**
 * The `readVault` of `withPersonalApplyMarks` for a window whose vault is
 * `vault` (null while it is not loaded): stable across renders.
 */
export function usePersonalApplyVault(vault: TeamSyncLocalData | null): () => Promise<TeamSyncLocalData | null> {
  const [tracker] = useState(() => createPersonalApplyVaultTracker());
  useLayoutEffect(() => {
    tracker.note(vault);
  });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      tracker.noteStorageWrite(event.key);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [tracker]);
  return tracker.read;
}

// ---------------------------------------------------------------------------
// The round's access (teamSyncRound.ts, `otherDeviceMarks`)
// ---------------------------------------------------------------------------

/**
 * The marks of the project `projectId` on this device. `releases`: the
 * held items its rounds let go of are noted (a server project, fix F1).
 */
export function createProjectMarksAccess(projectId: ClowderProjectId, options: { releases?: boolean } = {}): ProjectMarksAccess {
  return {
    read: () => readOtherDeviceMarks(projectId),
    write: (marks, takenBack) => writeOtherDeviceMarks(projectId, marks, takenBack),
    scope: (groupPath) => projectGroupScope({ id: projectId, groupPath }, readProjectSpaces()),
    projects: () => readProjectSpaces(),
    // Fix (loss-2): what this device's rounds of the project wrote lately.
    readWrites: () => readProjectWrites(projectId),
    noteWrites: (before, after) => noteProjectWrites(projectId, before, after),
    ...(options.releases ? { noteReleased: (keys: readonly string[]) => noteReleasedHeldItems(projectId, keys) } : {}),
  };
}

// ---------------------------------------------------------------------------
// What waits for an answer (7.9, the cat button)
// ---------------------------------------------------------------------------

export interface OtherDeviceSummaryItem {
  kind: OtherDeviceMarkKind;
  id: string;
  label: string;
  /** The mark as shown: the answer names exactly these (fix concurrency-1, `OtherDeviceShownMark`). */
  what: OtherDeviceMark['what'];
  hash: string;
  at: number;
}

/** The marks of one project as the block 7.9 shows them. */
export interface OtherDeviceProjectSummary {
  projectId: string;
  name: string;
  changed: OtherDeviceSummaryItem[];
  added: OtherDeviceSummaryItem[];
  /** Gone here (comes back from the file), and what a round took back while a question is open. */
  removed: OtherDeviceSummaryItem[];
  /** Changed or new items wait for «Отправить в проект» / «Взять версию проекта» / «Вынести…». */
  needsAnswer: boolean;
}

const summaryItem = (mark: OtherDeviceMark): OtherDeviceSummaryItem => ({
  kind: mark.kind,
  id: mark.id,
  label: mark.label || mark.id,
  what: mark.what,
  hash: mark.hash,
  at: mark.at,
});

/** Fix (concurrency-1): the marks an answer to `summary` covers — the changed and new items it shows. */
export const shownOtherDeviceMarks = (summary: Pick<OtherDeviceProjectSummary, 'changed' | 'added'>): OtherDeviceShownMark[] =>
  [...summary.changed, ...summary.added].map(({ kind, id, what, hash, at }) => ({ kind, id, what, hash, at }));

/**
 * The summary of the marks of one project (null: none). `removed`: what went
 * missing here and comes back from the file, and — while a changed or new
 * item waits for the answer — what a round already took back (`takenBack`,
 * A2e fix: «удалён прокси «office»» of 7.9 stays next to the question).
 */
export function summarizeOtherDeviceMarks(
  projectId: string,
  name: string,
  marks: readonly OtherDeviceMark[],
  takenBack: readonly OtherDeviceMark[] = [],
): OtherDeviceProjectSummary | null {
  if (marks.length === 0) return null;
  const of = (what: OtherDeviceMark['what']) => marks.filter((mark) => mark.what === what).map(summaryItem);
  const changed = of('changed');
  const added = of('added');
  const needsAnswer = changed.length + added.length > 0;
  const removed = of('removed');
  if (needsAnswer) {
    const listed = new Set(marks.map((mark) => `${mark.kind}:${mark.id}`));
    for (const mark of takenBack) {
      const key = `${mark.kind}:${mark.id}`;
      if (mark.what !== 'removed' || listed.has(key)) continue;
      listed.add(key);
      removed.push(summaryItem(mark));
    }
  }
  return { projectId, name, changed, added, removed, needsAnswer };
}

/** Every project here with marks, in registry order. */
export function readOtherDeviceSummary(): OtherDeviceProjectSummary[] {
  if (typeof globalThis.localStorage === 'undefined') return [];
  let names: Record<string, string> = {};
  try {
    names = readProjectNames();
  } catch {
    names = {};
  }
  const out: OtherDeviceProjectSummary[] = [];
  for (const project of readProjectSpaces()) {
    if (!project.groupPath) continue;
    const stored = readOtherDeviceMarks(project.id);
    const summary = summarizeOtherDeviceMarks(project.id, names[project.id] ?? project.groupPath, stored.marks, stored.takenBack);
    if (summary) out.push(summary);
  }
  return out;
}

function subscribeMarksChanges(callback: () => void): () => void {
  const target = globalThis as typeof globalThis & {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  if (typeof target.addEventListener !== 'function') return () => {};
  target.addEventListener('storage', callback);
  target.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, callback);
  return () => {
    target.removeEventListener?.('storage', callback);
    target.removeEventListener?.(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, callback);
  };
}

let cachedSummaryKey = '';
let cachedSummary: OtherDeviceProjectSummary[] = [];

/** The summary, the same object while nothing changed (useSyncExternalStore). */
function readOtherDeviceSummarySnapshot(): OtherDeviceProjectSummary[] {
  const next = readOtherDeviceSummary();
  const key = JSON.stringify(next);
  if (key !== cachedSummaryKey) {
    cachedSummaryKey = key;
    cachedSummary = next;
  }
  return cachedSummary;
}

/** The projects with marks here, kept current (this window and the others). */
export function useOtherDeviceSummary(): OtherDeviceProjectSummary[] {
  return useSyncExternalStore(subscribeMarksChanges, readOtherDeviceSummarySnapshot, readOtherDeviceSummarySnapshot);
}
