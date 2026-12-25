/**
 * The round's part of the marks «пришло с другого устройства» (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.22, 3.23, 10.2 A2e).
 *
 * A project round (teamSyncRound.ts) reads the marks of its project and
 * plans what to do with them (`planRoundMarks` → `planOtherDeviceRound`):
 * the marks that went by themselves (and the changes answered «Отправить в
 * проект») are stored right away; the ones it settles by its apply (answered
 * «Взять версию проекта» / «Вынести новое в «Личные»», removed items taken
 * back from the file) are dropped once that apply landed
 * (`withMarksAfterApply`) — from the marks stored THEN, so a personal apply
 * that marked something meanwhile keeps its marks. The removed ones it
 * settles stay listed as taken back for the block 7.9 while a question is
 * open (`writeOtherDeviceMarks`). Each apply also notes what it changed in
 * the slice (`project_writes_v1`, fix loss-2).
 */

import { changedOnBothSides } from '../../../domain/clowderServer/ruleK';
import type { ProjectGroupScope } from '../../../domain/projectSpaces';
import type { SyncPayload } from '../../../domain/sync';
import {
  normalizeTeamGroupPath,
  type TeamItemIdLists,
  type TeamItemMerge,
  type TeamSyncApplyResult,
  type TeamSyncLocalData,
} from '../../../domain/teamSync';
import type { TeamSyncApplyContext, TeamSyncRoundEnvironment, TeamSyncRunOptions } from '../teamSyncRound';
import {
  markStandsFor,
  planOtherDeviceRound,
  projectMarkItems,
  withMergedHeldVersions,
  withoutSettledMarks,
  type OtherDeviceAnswerAction,
  type OtherDeviceMark,
  type OtherDeviceReportItem,
  type OtherDeviceRoundPlan,
  type OtherDeviceShownMark,
  type ProjectMarksAccess,
} from './projectOtherDeviceMarks';
import { ProjectStateWriteError, type TeamSliceRules } from './teamSliceRules';

/** The marks of one round: written now, settled after the round's apply, and reported. */
export interface RoundMarksState {
  access: ProjectMarksAccess | null;
  /** The marks an apply of this round settles once it landed (answered items, items taken back). */
  settleAfterApply: OtherDeviceMark[] | null;
  report: OtherDeviceReportItem[];
  /** Fix (loss-2): where each apply of this round notes what it changed in the slice. */
  writes: RoundWritesJournal | null;
}

interface RoundWritesJournal {
  access: ProjectMarksAccess;
  slice: (data: TeamSyncLocalData) => Partial<SyncPayload>;
  scope: ProjectGroupScope;
}

export const newRoundMarksState = (): RoundMarksState => ({ access: null, settleAfterApply: null, report: [], writes: null });

/** Fix (loss-2): what the apply that landed changed in the project's slice, remembered for a few minutes. */
function noteRoundWrites(journal: RoundWritesJournal | null, basedOn: TeamSyncLocalData | undefined, applied: TeamSyncApplyResult): void {
  if (!journal?.access.noteWrites || !basedOn) return;
  try {
    const before = projectMarkItems(journal.slice(basedOn), journal.scope);
    const after = projectMarkItems(journal.slice({ ...basedOn, ...applied }), journal.scope);
    if (!journal.access.noteWrites(before, after)) console.warn('[Clowder projects] Could not remember what the round wrote');
  } catch (error) {
    // Harmless: a stale personal merge is then asked about, as before.
    console.warn('[Clowder projects] Could not remember what the round wrote', error);
  }
}

/** The round's options whose applies settle the marks once they landed. */
export function withMarksAfterApply<O extends Pick<TeamSyncRunOptions, 'applyResult'>>(options: O, state: RoundMarksState): O {
  return {
    ...options,
    applyResult: async (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => {
      await Promise.resolve(options.applyResult(result, context));
      noteRoundWrites(state.writes, context?.basedOn, result);
      const settled = state.settleAfterApply;
      const access = state.access;
      if (!settled || !access) return;
      state.settleAfterApply = null;
      // Read again: a personal apply may have marked something since (its marks stay).
      const stored = access.read();
      // A2e fix (7.9): the removed items this apply took back stay in the
      // block while a changed or new item still waits for the answer.
      const takenBack = settled.filter((mark) => mark.what === 'removed');
      // Harmless when it fails: the next round clears them by themselves.
      if (!stored.writable || !access.write(withoutSettledMarks(stored.marks, settled), takenBack)) {
        console.warn('[Clowder projects] Could not update the marks «с другого устройства»');
      }
    },
  };
}

/**
 * Fork (clowder server, B4 review 2): rule K of a server project's pull
 * merged items the marks hold (`keys`, `kind:id`). Before the round applies
 * `slice` (the project's slice after the pull), each such mark is stored as
 * standing for the merged version too: the item stays held until the
 * answer, whether the apply lands or not, and «Отправить в проект» sends
 * the merge. Throws `ProjectStateWriteError` when the marks cannot be
 * written (nothing is applied).
 */
export function followMergedHeldItems(state: RoundMarksState, slice: Partial<SyncPayload>, keys: ReadonlySet<string>): void {
  // B5 review (recheck 3): the marks may have been written after the round planned (none to plan with then).
  const access = state.access ?? state.writes?.access;
  const scope = state.writes?.scope;
  if (!access || !scope || keys.size === 0) return;
  const stored = access.read();
  if (!stored.writable) throw new ProjectStateWriteError('marks');
  const next = withMergedHeldVersions(stored.marks, projectMarkItems(slice, scope), keys);
  if (next && !access.write(next, [])) throw new ProjectStateWriteError('marks');
}

/** The kinds of held items rule K merges (the paths of empty groups and packages have no fields). */
const HELD_MERGE_KINDS = ['hosts', 'keys', 'identities', 'proxyProfiles', 'snippets', 'groupConfigs'] as const;
type HeldMergeKind = (typeof HELD_MERGE_KINDS)[number];

const heldItemId = (kind: HeldMergeKind, item: unknown): string | null => {
  if (!item || typeof item !== 'object') return null;
  const id = kind === 'groupConfigs' ? normalizeTeamGroupPath((item as { path?: unknown }).path) : (item as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : null;
};

const itemsOf = (payload: Partial<SyncPayload>, kind: HeldMergeKind): unknown[] => {
  const items = (payload as Record<string, unknown>)[kind];
  return Array.isArray(items) ? items : [];
};

/**
 * Fix (clowder server, F2; B5 review recheck 3, P2): the merge of a 409
 * retry of a server project, as the round applies it, for every item both
 * this device (since the upload: a held version, an edit made while it was
 * on its way) and the server changed. The plain merge kept this device's
 * whole version over a teammate's edit of another field, and the next
 * upload (or «Отправить в проект») then wrote over that edit. Rule K
 * instead, field by field (`itemMerge`; the round's wraps it to note each
 * held key for `followMergedHeldItems`): base — the version the upload
 * carried (a held item as the file has it), local — the version here now,
 * remote — the manager's merge.
 */
export function withItemsMergedByRuleK<P extends Partial<SyncPayload>>(
  merging: P,
  sides: { uploaded: Partial<SyncPayload>; local: Partial<SyncPayload>; remote: Partial<SyncPayload> },
  itemMerge: TeamItemMerge,
): P {
  let out = merging;
  for (const kind of HELD_MERGE_KINDS) {
    for (const local of itemsOf(sides.local, kind)) {
      const id = heldItemId(kind, local);
      if (!id) continue;
      const find = (payload: Partial<SyncPayload>) => itemsOf(payload, kind).find((item) => heldItemId(kind, item) === id);
      const base = find(sides.uploaded);
      const remote = find(sides.remote);
      if (!base || !remote || !changedOnBothSides(base, local, remote)) continue;
      const merged = itemMerge(kind, id, base, local, remote);
      out = { ...out, [kind]: itemsOf(out, kind).map((item) => (heldItemId(kind, item) === id ? merged : item)) };
    }
  }
  return out;
}

/**
 * B5 review (M1, rechecks): the marks that still hold an item after an
 * upload — those whose item's version in `slice` is one the mark stands for:
 * the mark as the round read it (`held`), or as stored now (this round's
 * pull may have made it follow a merge, a personal apply may have written a
 * newer one — of an item not held when the round began too, recheck 3). After
 * a 409 the round applies the vault as it is then: an item edited here
 * meanwhile is this device's edit, not one to keep held.
 */
export function heldStillAsMarked(state: RoundMarksState, held: readonly OtherDeviceMark[], slice: Partial<SyncPayload>): OtherDeviceMark[] {
  const scope = state.writes?.scope;
  if (!scope) return [];
  const items = projectMarkItems(slice, scope);
  const stored = (state.access ?? state.writes?.access)?.read();
  const now = new Map((stored?.writable ? stored.marks : [])
    .filter((mark) => mark.what !== 'removed').map((mark) => [`${mark.kind}:${mark.id}`, mark]));
  const candidates = new Map(held.map((mark) => [`${mark.kind}:${mark.id}`, mark]));
  for (const [key, mark] of now) if (!candidates.has(key)) candidates.set(key, mark);
  return [...candidates].flatMap(([key, mark]) => {
    const item = items.get(key);
    const fresh = now.get(key);
    return item && (markStandsFor(mark, item.hash) || (fresh && markStandsFor(fresh, item.hash))) ? [mark] : [];
  });
}

export interface RoundMarksInput {
  rules: TeamSliceRules;
  localData: TeamSyncLocalData;
  groupPath: string;
  /** The project file as the round sees it (normalized), or the stored base when the file is gone. */
  file: SyncPayload | null;
  /** `file` stands for the project here (false: another group's file — the marks wait). */
  fileKnown: boolean;
  answer: OtherDeviceAnswerAction | null;
  /** The marks the answer was given for, as the block 7.9 showed them (fix concurrency-1). */
  answerMarks?: readonly OtherDeviceShownMark[] | null;
  /** The private copies the agreement record remembers (P4c). */
  privateIds: TeamItemIdLists | null;
}

/**
 * 3.22: what this round does with the project's marks (null: none — the
 * round is exactly as before). The marks that went by themselves (and
 * «Отправить в проект») are stored now; a write that fails stops the round
 * (`projectStateWriteFailed`), and so does a stored value this version
 * cannot read (nothing of the project goes out unmarked).
 */
function planWith(access: ProjectMarksAccess, input: RoundMarksInput): OtherDeviceRoundPlan<TeamSyncLocalData> | null {
  const stored = access.read();
  if (!stored.writable) throw new ProjectStateWriteError('marks');
  return planOtherDeviceRound({
    marks: stored.marks,
    data: input.localData,
    slice: (data) => input.rules.slice(data, input.groupPath),
    file: input.file,
    fileKnown: input.fileKnown,
    scope: access.scope(input.groupPath),
    answer: input.answer,
    answerMarks: input.answerMarks ?? null,
    projects: access.projects(),
    privateIds: input.privateIds,
    projectWrites: access.readWrites?.() ?? null,
  });
}

export function planRoundMarks(
  env: Pick<TeamSyncRoundEnvironment, 'otherDeviceMarks'>,
  state: RoundMarksState,
  input: RoundMarksInput,
): OtherDeviceRoundPlan<TeamSyncLocalData> | null {
  const access = env.otherDeviceMarks?.();
  Object.assign(state, newRoundMarksState());
  if (!access) return null;
  const scope = access.scope(input.groupPath);
  // Fix (loss-2): every apply of this round notes what it changed in the slice.
  state.writes = { access, slice: (data) => input.rules.slice(data, input.groupPath), scope };
  const plan = planWith(access, input);
  if (!plan) return null;
  // Fix (clowder server, F1): the held items let go of are noted with the marks, before them.
  if (plan.released.length > 0 && access.noteReleased && !access.noteReleased(plan.released)) {
    throw new ProjectStateWriteError('marks');
  }
  if (plan.storeNow && !access.write(plan.storeNow, plan.takenBackNow)) throw new ProjectStateWriteError('marks');
  state.access = access;
  state.settleAfterApply = plan.settleAfterApply;
  state.report = plan.report;
  return plan;
}
