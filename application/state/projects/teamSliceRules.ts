/**
 * How a sync round of a project selects, compares and applies its slice
 * (fork: Clowder projects, docs/clowder/projects-design.md 3.19, 4.3, 10.2
 * A2b).
 *
 * The round (`teamSyncRound.ts`) asks these rules wherever it used the
 * team functions of 1.0.0 directly:
 * - `LEGACY_TEAM_SLICE_RULES` — exactly those functions (the slice by
 *   references, `collectTeamScope`). Freedom keeps them until its
 *   `migration_v1` is written (3.19 P5-K: «До отметки migration_v1 у Freedom
 *   всё как в 1.0.0»), byte for byte.
 * - `createProjectSliceRules` — the slice by the project's list (P5-K): the
 *   group of the project plus the keys, identities and proxy profiles listed
 *   «for the round» (the list ∪ the project file, else the stored base,
 *   4.3); a reference never pulls an item in. The file view keeps every
 *   credential of the file; a pull never removes one (P1-K); an upload
 *   carries the file's credentials this device lacks (P2-K); content is
 *   three-way (P3-K); a successful round rewrites the list (P4-K). Device
 *   fields — the passphrase of a key by path, snippet targets outside the
 *   project — never leave and are kept on apply (3.8, 3.12); fork
 *   (compat-1): the outside targets a teammate on 1.0.0 put into the file
 *   go back out as the file has them (`forUpload`).
 * - A2d: the check 3.6 п. 6 of the outgoing slice (`crossSpace`), the
 *   answers to `foreignCredentials` and to 3.4a, and the ids those answers
 *   list at once (`listNow`).
 * - A3b (3.13): the removals of a round (`withRemovals`, planned by
 *   projectRemovalsRound.ts) — an item removed in the project is never
 *   pulled back, carried from the file or uploaded with the removed
 *   version, and its references offer only «Снять ссылку»; «удалён в
 *   проекте, у вас другая версия» is one more N5 item; an item removed in a
 *   merge of the manager is removed here too (`applyMergeRemovals`); an id
 *   that stopped being the project's (п. 8) leaves the list (`unlistNow`).
 */

import {
  healPoisonedSecretsForMerge,
  stripSyncPayloadEncryptedCredentials,
} from '../../../domain/credentials';
import {
  carryProjectFileCredentials,
  classifyFileCredentials,
  activeRemovalRecords,
  removeProjectItems,
  withoutRemovedItems,
  credentialIdsOf,
  effectiveMembers,
  emptySpaceMembers,
  findCrossSpaceReferences,
  keepLocalAsPersonalCopy,
  resolveForeignReferences,
  findMissingProjectMembers,
  findProjectChangedCredentials,
  hasCredentialIds,
  listProjectUnreadableItems,
  minusCredentialIds,
  nextProjectSpaceMembers,
  PROJECT_CREDENTIAL_KINDS,
  projectFileView,
  projectOutgoingSlice,
  resolveProjectPullCredentials,
  resolveProjectUnreadable,
  restoreProjectDeviceFields,
  sameCredentialIds,
  unionCredentialIds,
  unlinkProjectReferences,
  upsertProjectCredentials,
  withFileSnippetTargets,
  withLocalProjectSnippetFields,
  type CollisionResolution,
  type CopiesMap,
  type CredentialIdLists,
  type CrossSpaceReferences,
  type FileCredentialEntry,
  type ForeignReferenceAnswer,
  type ForeignReferenceResolution,
  type ProjectGroupScope,
  type ProjectItemHashScope,
  type ProjectCredentialKind,
  type ProjectItemKind,
  type ProjectItemRemoval,
  type ProjectSpace,
  type ProjectUnreadableAnswer,
  type SpaceMembers,
  projectItemHash,
  // A4 (3.4, 3.16): the other projects' items, «Отделить копию для «B»».
  findOtherProjectItems,
  otherProjectsMembers,
  planProjectSplit,
  retargetProjectReferences,
  type OtherProjectItemIds,
  type ProjectSplitItem,
  type ProjectSplitPlan,
} from '../../../domain/projectSpaces';
import { FREEDOM_PROJECT_ID, readClowderMetaFor, type ClowderMetaRemoved } from '../../../domain/clowderProjects';
import type { Host } from '../../../domain/models';
import {
  type ProjectCategoryPayload,
  type ProjectCategoryScope,
} from '../../../domain/projectCategories';
import {
  normalizeProjectSyncCategories,
  sanitizeProjectAiRules,
  usesLegacyBucketPayloadFormat,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
} from '../../../domain/projectSyncScope';
import type { SyncPayload } from '../../../domain/sync';
import {
  applyTeamPayload,
  buildTeamPayload,
  findTeamOwnItems,
  getTeamPayloadHash,
  guardTeamPushDeletions,
  isPathInTeamScope,
  listTeamUnreadableCredentials,
  projectTeamPayload,
  resolveTeamPull,
  takeTeamVersions,
  teamPayloadForGroup,
  teamSyncStamp,
  withTeamItemsFrom,
  type ApplyTeamPayloadOptions,
  type TeamItemIdLists,
  type TeamOwnItems,
  type TeamPullInput,
  type TeamPushGuardInput,
  type TeamPushGuardResult,
  type TeamSyncApplyResult,
  type TeamSyncLocalData,
  type TeamSyncPayload,
  type TeamUnreadableCredential,
} from '../../../domain/teamSync';
import type { SyncVaultChannel } from '../../../domain/syncVault';
import {
  applyProjectCategoriesToLocal,
  mergeProjectCategoryPayloads,
} from './projectCategoryApply';
import {
  attachProjectCategoriesToTeamPayload,
  filterDeletionsForEnabledCategories,
  preserveDisabledCategoriesForBucketUpload,
  sliceProjectCategories,
  type ProjectCategoryLocalVault,
} from './projectCategorySlice';
import {
  addProjectCopies,
  projectScopeFor,
  readProjectCopies,
  readProjectNames,
  readProjectSpaceMembers,
  readProjectSpaceSnapshot,
  readProjectSpaces,
  readProjectSyncCategories,
  writeProjectSpaceMembers,
  type ProjectSpaceSnapshot,
  type StoredSpaceMembers,
} from './projectSpaceState';

/** 3.4 / 3.4a: the project file brings an id this round must not take. */
export interface ProjectFileItemsCheck {
  reason: 'idInOtherProject' | 'idCollision';
  /** A4 (3.4): `projectName` — the name of the project that lists the id here. */
  items: Array<FileCredentialEntry & { projectId?: string; projectName?: string }>;
  /** A4 (3.4): the name of the project whose file brings them («Отделить копию для «B»»). */
  projectName?: string;
}

/** A list, journal or mark write failed: the round stops (4.2, `projectStateWriteFailed`). */
export class ProjectStateWriteError extends Error {
  constructor(what: string) {
    super(`Unable to persist the project ${what}`);
    this.name = 'ProjectStateWriteError';
  }
}

export const isProjectStateWriteError = (error: unknown): boolean =>
  error instanceof ProjectStateWriteError
  || (Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'ProjectStateWriteError');

/** The team functions a round uses, chosen per project (see the module comment). */
export interface TeamSliceRules {
  /** True for the rules by the project's list. */
  readonly byList: boolean;
  /**
   * The rules of one round: «listed for the round» = the list ∪ the
   * credentials of this group's project file (`file`, as decrypted), else of
   * the stored base of the group (4.3).
   */
  forRound(file: SyncPayload | null, base: SyncPayload | null): TeamSliceRules;
  /** The slice this device would upload (`buildTeamPayload`). */
  slice(data: TeamSyncLocalData, groupPath: string): TeamSyncPayload;
  /** A payload as the group sees it — a base, a merge result (`projectTeamPayload`). */
  view(payload: SyncPayload, groupPath: string): TeamSyncPayload;
  /** P5: the project file healed with `local` (then `base`), stripped and seen. */
  normalizeFile(file: SyncPayload, local: SyncPayload, base: SyncPayload | null, groupPath: string): TeamSyncPayload;
  /** What this device holds after a pull (`resolveTeamPull`). */
  pull(input: TeamPullInput): TeamSyncPayload;
  /** The full vault arrays after applying `remote` (`applyTeamPayload`). */
  apply(
    local: TeamSyncLocalData,
    remote: SyncPayload,
    groupPath: string,
    options?: ApplyTeamPayloadOptions,
  ): TeamSyncApplyResult;
  /** P2: what an upload may remove from the file (`guardTeamPushDeletions`). */
  guardPush(input: TeamPushGuardInput): TeamPushGuardResult;
  /** `target` plus kept team items from `source` (`withTeamItemsFrom`). */
  withItemsFrom(
    target: TeamSyncPayload,
    source: Partial<SyncPayload> | null | undefined,
    ids: Partial<TeamItemIdLists>,
    groupPath: string,
  ): TeamSyncPayload;
  /** N5: this device's own items in the group (`findTeamOwnItems`). */
  ownItems(
    local: TeamSyncLocalData,
    file: Partial<SyncPayload> | null | undefined,
    groupPath: string,
    base?: Partial<SyncPayload> | null,
    options?: { within?: Partial<SyncPayload> | null },
  ): TeamOwnItems;
  /** «Взять версию команды» (`takeTeamVersions`). */
  takeVersions<T extends TeamSyncLocalData>(
    data: T,
    own: TeamOwnItems,
    file: Partial<SyncPayload> | null | undefined,
    base: Partial<SyncPayload> | null | undefined,
    groupPath: string,
  ): T;
  /** The check before the network (1.0.0); the rules by the list check with the file (3.19a). */
  unreadableBeforeNetwork(data: TeamSyncLocalData, groupPath: string): TeamUnreadableCredential[];
  /** Items of the slice this session cannot read (with their 3.19a action, by the list). */
  unreadable(local: SyncPayload): TeamUnreadableCredential[];
  /** 3.19a answers applied to the vault (the 1.0.0 rules: none). */
  resolveUnreadable<T extends TeamSyncLocalData>(data: T, groupPath: string, answer: ProjectUnreadableAnswer): T;
  /** 3.4 / 3.4a on this group's project file; null: fine. */
  checkFile(data: TeamSyncLocalData): ProjectFileItemsCheck | null;
  /** 3.13 п. 11: a listed item missing here that the file has: pull. */
  hasMissingMembers(data: TeamSyncLocalData, file: SyncPayload | null): boolean;
  /** P4-K: rewrite the list after a successful round; throws `ProjectStateWriteError`. */
  commitMembers(data: TeamSyncLocalData, shared: Partial<SyncPayload> | null): void;
  /**
   * A2d (3.6 п. 6): the references of an outgoing slice of this device
   * (`data`: this device's vault it was taken from) across spaces; null for
   * the 1.0.0 rules (Freedom before migration_v1: no check).
   */
  crossSpace(outgoing: Partial<SyncPayload>, data: TeamSyncLocalData): CrossSpaceReferences | null;
  /** A2d: the answer to `foreignCredentials` applied to the vault; null for the 1.0.0 rules. */
  resolveForeign<T extends TeamSyncLocalData>(
    data: T,
    groupPath: string,
    answer: ForeignReferenceAnswer,
  ): ForeignReferenceResolution<T> | null;
  /** A2d (3.4a): «Взять версию проекта, мой — личной копией» for this group's file; null: nothing to do. */
  keepCollisionsAsPersonal<T extends TeamSyncLocalData>(data: T, groupPath: string): CollisionResolution<T> | null;
  /**
   * A2d (P4-K: «Добавить в проект» and the answers to 3.4 / 3.4a list at
   * once): `add` is written to the stored list now, `copies` to `copies_v1`,
   * and the rules of the rest of the round list them too. Throws
   * `ProjectStateWriteError` when the list cannot be written.
   * `persist: false`: only the rules of this round list them (an id whose
   * vault item changes with the answer — 3.4a — is listed by the round's
   * commit after the apply, never before: a failed apply must not leave a
   * listed id with this device's personal content).
   */
  listNow(add: CredentialIdLists, copies?: CopiesMap, options?: { persist?: boolean }): TeamSliceRules;
  /**
   * 3.4 / 3.4a at upload time: the key, identity and proxy profile ids
   * `data` holds outside the project (not the project's by `checkFile`'s
   * rule, not in `outgoing`). A newer file the manager merges into the
   * upload must not bring one: the manager refuses before anything leaves
   * (`ProjectForeignItemError`) and the next round asks. null for the 1.0.0
   * rules.
   */
  heldOutside(data: TeamSyncLocalData, outgoing: Partial<SyncPayload>): CredentialIdLists | null;
  /**
   * The payload as it goes to the manager (compat-1, 3.12): the outside
   * snippet targets a teammate on Clowder 1.0.0 put into the file stay
   * there. Every comparison of the round stays on `payload`. The 1.0.0
   * rules: `payload` itself.
   */
  forUpload(payload: TeamSyncPayload, data: TeamSyncLocalData, groupPath: string): TeamSyncPayload;
  /**
   * A3b: the project as this round sees it — its ids, group and the round's
   * members («числится для раунда») — or null for the 1.0.0 rules.
   */
  project(groupPath: string): ProjectSpace | null;
  /** A3b: every project here, this one with the round's members (the 1.0.0 rules: none). */
  spaces(groupPath: string): ProjectSpace[];
  /** A3b: the group scope of the project (the other projects' groups cut out). */
  scope(groupPath: string): ProjectGroupScope;
  /** A3b (3.13): the rules with this round's removals in force (the 1.0.0 rules: themselves). */
  withRemovals(removals: SliceRemovals): TeamSliceRules;
  /**
   * A3b (3.13 п. 8): ids that stop being the project's now (a removal whose
   * personal copy cannot be made here): written to the stored list now
   * (throws `ProjectStateWriteError` when it cannot be), and the rest of the
   * round does not list them. The 1.0.0 rules: themselves.
   */
  unlistNow(ids: CredentialIdLists): TeamSliceRules;
  /**
   * A3b (3.13 п. 6, R4-10): the manager merged a newer file into this
   * device's upload (`merged`, as the manager returned it, with its
   * `clowderMeta` and `syncMeta`). A key, identity or proxy profile the
   * merge left out under an active removal record, whose version in
   * `uploaded` is the removed one (or unchanged since `base`), is removed
   * here too — from the vault and from what is applied. The 1.0.0 rules:
   * as they are.
   */
  applyMergeRemovals<T extends TeamSyncLocalData>(input: {
    latest: T;
    toApply: TeamSyncPayload;
    merged: SyncPayload;
    uploaded: Partial<SyncPayload>;
    base: Partial<SyncPayload> | null;
    groupPath: string;
  }): { latest: T; toApply: TeamSyncPayload };
  /**
   * A4 (3.16): the hosts and package snippets of `data` that lie in another
   * project's group here: this round never takes one into its group, never
   * asks about it as a copy outside the group (P4c) and never overwrites it.
   */
  otherProjectItems(data: TeamSyncLocalData): OtherProjectItemIds;
  /**
   * A4 (3.4 «Отделить копию для «B»»): the split of the ids this group's
   * project file brings while another project here lists them — the plan
   * (copies of the file's versions), or null: nothing to split (the 1.0.0
   * rules, no file, no such id).
   */
  planSplit(data: TeamSyncLocalData): ProjectSplitPlan | null;
  /**
   * A4 (3.4): the rules with these splits in force — the ids are no
   * conflict while the file has the version the split recorded, and the
   * project's references to them go to their copies (in what is applied
   * and in what goes out). The 1.0.0 rules: themselves.
   */
  withSplit(items: readonly ProjectSplitItem[]): TeamSliceRules;
  /** A4 (3.4): the splits in force in these rules. */
  readonly splits: readonly ProjectSplitItem[];
}

/** A3b (3.13): what a round's removals change in its rules (projectRemovalsRound.ts). */
export interface SliceRemovals {
  /**
   * п. 9: every removal in force — the journal and the active records of
   * the file and the cache — by its hash: an outgoing item with that hash
   * is left out of every upload.
   */
  exclude: ReadonlyArray<{ kind: ProjectItemKind; id: string; hash: string }>;
  /** п. 4, P2-K: never added by a pull, never carried from the file (this device's journal). */
  notPulled: CredentialIdLists;
  /** 3.6 п. 6: references to these offer only «Снять ссылку» (a removed key is never shared again). */
  removedIds: CredentialIdLists;
  /** п. 6 without an agreed base: removed in the project, another version here — one more N5 item. */
  questions: CredentialIdLists;
  /** A8 (gate4-1): `removed` records this device saw cancelled (4.5): never applied from a merge either. */
  cancelled?: readonly ClowderMetaRemoved[];
}

// ---------------------------------------------------------------------------
// 1.0.0: by references
// ---------------------------------------------------------------------------

/** The 1.0.0 team functions, unchanged (Freedom before `migration_v1`). */
export const LEGACY_TEAM_SLICE_RULES: TeamSliceRules = Object.freeze({
  byList: false,
  forRound() {
    return LEGACY_TEAM_SLICE_RULES;
  },
  slice: (data: TeamSyncLocalData, groupPath: string) => buildTeamPayload(data, groupPath),
  view: (payload: SyncPayload, groupPath: string) => projectTeamPayload(payload, groupPath),
  normalizeFile: (file: SyncPayload, local: SyncPayload, base: SyncPayload | null, groupPath: string) =>
    projectTeamPayload(stripSyncPayloadEncryptedCredentials(healPoisonedSecretsForMerge(file, local, base)), groupPath),
  pull: resolveTeamPull,
  apply: applyTeamPayload,
  guardPush: guardTeamPushDeletions,
  withItemsFrom: withTeamItemsFrom,
  ownItems: findTeamOwnItems,
  takeVersions: takeTeamVersions,
  unreadableBeforeNetwork: (data: TeamSyncLocalData, groupPath: string) =>
    listTeamUnreadableCredentials(buildTeamPayload(data, groupPath)),
  unreadable: listTeamUnreadableCredentials,
  resolveUnreadable: <T extends TeamSyncLocalData>(data: T) => data,
  checkFile: () => null,
  hasMissingMembers: () => false,
  commitMembers: () => undefined,
  crossSpace: () => null,
  resolveForeign: () => null,
  keepCollisionsAsPersonal: () => null,
  listNow: () => LEGACY_TEAM_SLICE_RULES,
  heldOutside: () => null,
  forUpload: (payload: TeamSyncPayload) => payload,
  project: () => null,
  spaces: () => [],
  scope: (groupPath: string) => ({ groupPath }),
  withRemovals: () => LEGACY_TEAM_SLICE_RULES,
  unlistNow: () => LEGACY_TEAM_SLICE_RULES,
  applyMergeRemovals: <T extends TeamSyncLocalData>(input: { latest: T; toApply: TeamSyncPayload }) =>
    ({ latest: input.latest, toApply: input.toApply }),
  otherProjectItems: () => ({ hosts: [], snippets: [] }),
  planSplit: () => null,
  withSplit: () => LEGACY_TEAM_SLICE_RULES,
  splits: [],
});

/**
 * A4 (3.16, 3.4): the 1.0.0 rules of Freedom before `migration_v1` on a
 * device where other projects exist — exactly the 1.0.0 functions, except
 * that another project's items are never Freedom's: its hosts and package
 * snippets are never taken into the Freedom group (P4c) and never asked
 * about, and the keys, identities and proxy profiles another project lists
 * are never pulled, overwritten or uploaded by reference. With no other
 * project this is `LEGACY_TEAM_SLICE_RULES` itself (byte for byte 1.0.0).
 */
export function legacyTeamSliceRulesAmong(
  projectId: string,
  projects: readonly ProjectSpace[],
  syncCategories?: ProjectSyncCategories | ProjectSyncCategoriesInput | null,
): TeamSliceRules {
  const others = projects.filter((project) => project.id !== projectId);
  const categories = normalizeProjectSyncCategories(syncCategories, 'legacy');
  const legacyFormat = usesLegacyBucketPayloadFormat(projectId, categories);
  if (others.length === 0 && legacyFormat) return LEGACY_TEAM_SLICE_RULES;
  const otherListed = otherProjectsMembers(projectId, projects);
  const otherGroupPaths = others.map((project) => project.groupPath).filter(Boolean);
  const buildWithCategories = (file: SyncPayload | null, base: SyncPayload | null): TeamSliceRules => {
    const catOpts = legacyFormat ? {} : { syncCategories: categories, projectId, otherGroupPaths };
    const rules: TeamSliceRules = {
      ...LEGACY_TEAM_SLICE_RULES,
      forRound: (nextFile, nextBase) => (legacyFormat ? rules : buildWithCategories(nextFile, nextBase)),
      slice: (data, groupPath) =>
        withoutCredentialIds(buildTeamPayload(data, groupPath, catOpts), otherListed),
      view: (payload, groupPath) => projectTeamPayload(payload, groupPath, catOpts),
      normalizeFile: (remoteFile, local, remoteBase, groupPath) =>
        projectTeamPayload(stripSyncPayloadEncryptedCredentials(healPoisonedSecretsForMerge(remoteFile, local, remoteBase)), groupPath, catOpts),
      pull: (input) => {
        const basePull = withoutCredentialIds(resolveTeamPull(input), otherListed);
        if (legacyFormat) return basePull;
        const mergedCats = mergeProjectCategoryPayloads(
          input.local as ProjectCategoryPayload,
          input.remote as ProjectCategoryPayload,
          { groupPath: String(input.teamPath), projectId, otherGroupPaths, projectHosts: basePull.hosts },
          { base: (input.agreedBase ?? input.storedBase ?? null) as ProjectCategoryPayload | null, syncCategories: categories },
        );
        return {
          ...basePull,
          ...(categories.credentials ? {} : { keys: [], identities: [], proxyProfiles: [] }),
          ...(categories.snippets ? {} : { snippets: [], snippetPackages: [] }),
          ...(categories.notes && (mergedCats.notes || mergedCats.noteGroups)
            ? { notes: mergedCats.notes ?? [], noteGroups: mergedCats.noteGroups ?? [] }
            : {}),
          ...(categories.portForwarding && mergedCats.portForwardingRules
            ? { portForwardingRules: mergedCats.portForwardingRules }
            : {}),
          ...(categories.knownHosts && mergedCats.knownHosts ? { knownHosts: mergedCats.knownHosts } : {}),
          ...(categories.sftpBookmarks && mergedCats.sftpBookmarks ? { sftpBookmarks: mergedCats.sftpBookmarks } : {}),
          ...(categories.aiRules && mergedCats.aiRules ? { aiRules: mergedCats.aiRules } : {}),
        };
      },
      apply: (local, remote, groupPath, options) => {
        const team = applyTeamPayload(
          local,
          withoutCredentialIds(remote, otherListed),
          groupPath,
          legacyFormat ? options : { ...options, ...catOpts },
        );
        if (legacyFormat) return team;
        return applyExtendedCategoriesToResult(
          local,
          remote,
          team,
          { groupPath, projectId, otherGroupPaths, projectHosts: team.hosts },
          categories,
        );
      },
      guardPush: (input) => {
        const guarded = guardTeamPushDeletions(input);
        if (legacyFormat) return guarded;
        return {
          payload: preserveDisabledCategoriesForBucketUpload(guarded.payload, file ?? input.remote, categories),
          kept: {
            hosts: guarded.kept.hosts,
            snippets: categories.snippets ? guarded.kept.snippets : [],
          },
        };
      },
      forUpload: (payload) =>
        (legacyFormat ? payload : preserveDisabledCategoriesForBucketUpload(payload, file ?? base, categories)),
      unreadableBeforeNetwork: (data, groupPath) =>
        (categories.credentials ? listTeamUnreadableCredentials(buildTeamPayload(data, groupPath, catOpts)) : []),
      unreadable: (local) => (categories.credentials ? listTeamUnreadableCredentials(local) : []),
      otherProjectItems: (data) => findOtherProjectItems(data, projectId, projects),
      withSplit: () => rules,
    };
    return rules;
  };
  return buildWithCategories(null, null);
}

// ---------------------------------------------------------------------------
// By the project's list (3.19 P5-K)
// ---------------------------------------------------------------------------

export interface ProjectSliceRulesContext {
  /** The project's space when the round started (its list as stored then). */
  snapshot: ProjectSpaceSnapshot;
  /** The stored list now (compare-and-set of P4-K). */
  readMembers(): StoredSpaceMembers;
  /** Write the list; false: not written. */
  writeMembers(next: SpaceMembers): boolean;
  /** A2d: `copies_v1` of the project (absent: none). */
  readCopies?(): CopiesMap;
  /** A2d: add entries to `copies_v1`; false: not written (absent: not recorded). */
  addCopies?(added: CopiesMap): boolean;
  /** Fork (clowder v2): user-selectable sync categories from `clowder_projects_v1`. */
  syncCategories?: ProjectSyncCategories | ProjectSyncCategoriesInput | null;
}

/**
 * Project enabled v2 category fields from `source` onto a projected `TeamSyncPayload`,
 * stripping disabled categories and disabled-category deletion records.
 */
function projectCategoryView(
  baseView: TeamSyncPayload,
  source: Partial<SyncPayload> & ProjectCategoryPayload,
  scope: ProjectCategoryScope,
  categories: ProjectSyncCategories,
): TeamSyncPayload {
  const sliced = attachProjectCategoriesToTeamPayload(
    baseView,
    {
      hosts: baseView.hosts ?? [],
      snippets: baseView.snippets ?? [],
      snippetPackages: baseView.snippetPackages ?? [],
      notes: source.notes,
      noteGroups: source.noteGroups,
      portForwardingRules: source.portForwardingRules,
      knownHosts: source.knownHosts,
      sftpBookmarks: source.sftpBookmarks,
      aiRules: source.aiRules,
      settings: source.settings,
    },
    scope,
    categories,
  );
  const next: TeamSyncPayload = { ...sliced };
  // Do not fabricate empty arrays for v2 categories absent on the source payload.
  if (!Array.isArray(source.notes) && !Array.isArray(source.noteGroups)) {
    delete next.notes;
    delete next.noteGroups;
  }
  if (!Array.isArray(source.portForwardingRules)) {
    delete next.portForwardingRules;
  }
  if (!Array.isArray(source.knownHosts)) {
    delete next.knownHosts;
  }
  if (!Array.isArray(source.sftpBookmarks)) {
    delete next.sftpBookmarks;
  }
  if (source.aiRules === undefined && source.settings?.ai === undefined) {
    delete next.aiRules;
  }
  if (next.syncMeta?.deletions && next.syncMeta.deletions.length > 0) {
    const filtered = filterDeletionsForEnabledCategories(next.syncMeta.deletions, categories);
    if (filtered.length !== next.syncMeta.deletions.length) {
      next.syncMeta = { ...next.syncMeta, deletions: filtered };
    }
  }
  return next;
}

/**
 * Apply enabled extended v2 categories from `incoming` into `local` via
 * `applyProjectCategoriesToLocal`, attaching ONLY updated enabled fields onto
 * `result` and leaving disabled categories completely untouched.
 */
function applyExtendedCategoriesToResult(
  local: TeamSyncLocalData,
  incoming: Partial<SyncPayload> & ProjectCategoryPayload,
  result: TeamSyncApplyResult,
  scope: ProjectCategoryScope,
  categories: ProjectSyncCategories,
): TeamSyncApplyResult {
  const catApplied = applyProjectCategoriesToLocal(
    local as ProjectCategoryLocalVault,
    incoming,
    scope,
    {
      syncCategories: categories,
      mode: 'replace-scoped',
      projectHostsAfterApply: result.hosts,
    },
  );
  const next: TeamSyncApplyResult = { ...result };
  if (categories.notes && (Array.isArray(incoming.notes) || Array.isArray(incoming.noteGroups))) {
    if (catApplied.local.notes !== undefined) next.notes = catApplied.local.notes;
    if (catApplied.local.noteGroups !== undefined) next.noteGroups = catApplied.local.noteGroups;
  }
  if (categories.portForwarding && Array.isArray(incoming.portForwardingRules)) {
    if (catApplied.local.portForwardingRules !== undefined) {
      next.portForwardingRules = catApplied.local.portForwardingRules;
    }
  }
  if (categories.knownHosts && Array.isArray(incoming.knownHosts)) {
    if (catApplied.local.knownHosts !== undefined) {
      next.knownHosts = catApplied.local.knownHosts;
    }
  }
  if (categories.sftpBookmarks && Array.isArray(incoming.sftpBookmarks)) {
    if (catApplied.local.sftpBookmarks !== undefined) {
      next.sftpBookmarks = catApplied.local.sftpBookmarks;
    }
  }
  if (categories.aiRules && (incoming.aiRules !== undefined || incoming.settings?.ai !== undefined)) {
    if (catApplied.local.aiRules !== undefined) {
      next.aiRules = catApplied.local.aiRules;
    }
    if (catApplied.local.settings?.ai !== undefined) {
      const sanitizedAi = sanitizeProjectAiRules(catApplied.local.settings.ai);
      if (Object.keys(sanitizedAi).length > 0) {
        next.settings = { ai: sanitizedAi };
      }
    }
  }
  return next;
}

const withoutCredentials = <T extends TeamSyncLocalData>(data: T): T => ({
  ...data,
  keys: [],
  identities: [],
  proxyProfiles: [],
});

/** `payload` without the keys, identities and proxy profiles whose ids `drop` has (itself when none). */
function withoutCredentialIds<P extends Partial<SyncPayload>>(payload: P, drop: CredentialIdLists): P {
  if (!hasCredentialIds(drop)) return payload;
  const keep = <I extends { id?: string }>(kind: keyof CredentialIdLists, items: I[] | undefined): I[] | undefined =>
    (Array.isArray(items) ? items.filter((item) => !drop[kind].includes(item?.id as string)) : items);
  return {
    ...payload,
    keys: keep('keys', payload.keys),
    identities: keep('identities', payload.identities),
    proxyProfiles: keep('proxyProfiles', payload.proxyProfiles),
  };
}

/** The rules by the list of `context.snapshot.project`. */
/** What one round's rules are bound to. */
interface ProjectSliceRulesBinding {
  file: SyncPayload | null;
  base: SyncPayload | null;
  /** A3b: the removals of the round (`withRemovals`). */
  removals?: SliceRemovals;
  /** A3b (3.13 п. 8): ids that stopped being the project's in this round (`unlistNow`). */
  unlisted?: CredentialIdLists;
  /** A4 (3.4): the splits «Отделить копию для «B»» in force in this round (`withSplit`). */
  split?: readonly ProjectSplitItem[];
}

export function createProjectSliceRules(
  context: ProjectSliceRulesContext,
  binding: ProjectSliceRulesBinding = { file: null, base: null },
): TeamSliceRules {
  const { snapshot } = context;
  const list = snapshot.project.members;
  const removals = binding.removals ?? null;
  const unlisted = binding.unlisted ?? null;
  // Fork (clowder projects, 3.4 / 3.4a): an id Freedom's M1 left out (a
  // personal item here with other content) is the project's only once the
  // list holds it (the answer «Взять версию проекта, мой — личной копией»),
  // never through the file or the stored base: the round skips
  // (`idCollision`) instead of sending this device's item.
  const notListed = minusCredentialIds(snapshot.notListed, list);
  const projectBaseIds = minusCredentialIds(credentialIdsOf(binding.base), notListed);
  // A4 (3.4, 3.16): what another project here lists is never this project's —
  // never listed for the round, pulled, overwritten, carried or committed.
  const otherListed = otherProjectsMembers(snapshot.project.id, snapshot.projects);
  const splits = binding.split ?? [];
  const splitIdMap: Record<ProjectCredentialKind, Record<string, string>> = { keys: {}, identities: {}, proxyProfiles: {} };
  for (const item of splits) splitIdMap[item.kind][item.id] = item.copyId;
  const splitCopyIds = emptySpaceMembers();
  for (const item of splits) if (!splitCopyIds[item.kind].includes(item.copyId)) splitCopyIds[item.kind].push(item.copyId);
  const roundMembers = {
    v: 1 as const,
    ...minusCredentialIds(effectiveMembers(list, binding.file, binding.base), unionCredentialIds(notListed, unlisted, otherListed)),
  };
  /** A4 (3.4): the project's references to a split id go to its copy (`payload` itself when none). */
  const retargetSplit = <P extends Partial<SyncPayload>>(payload: P, groupPath: string): P => (splits.length > 0
    ? retargetProjectReferences(
      payload as unknown as TeamSyncLocalData,
      scopeOf(groupPath),
      unionCredentialIds(roundMembers, splitCopyIds),
      splitIdMap,
    ) as unknown as P
    : payload);
  /** A4 (3.4): a split in force whose file version is still the one the split recorded. */
  const fileHashOf = (kind: ProjectCredentialKind, id: string): string | null => {
    const item = ((binding.file?.[kind] ?? []) as Array<{ id?: unknown }>).find((entry) => entry?.id === id);
    if (!item || typeof item !== 'object') return null;
    try {
      return (projectItemHash as (kind: ProjectItemKind, item: object) => string)(kind, item);
    } catch {
      return null;
    }
  };
  const isSplitInForce = (kind: ProjectCredentialKind, id: string): boolean =>
    splits.some((item) => item.kind === kind && item.id === id && fileHashOf(kind, id) === item.hash);
  const projectNames = (): Record<string, string> => {
    try {
      return readProjectNames();
    } catch {
      return {};
    }
  };
  /** The ids M1 left out that `data` holds (personal items here): an apply never overwrites them. */
  const notListedHere = (data: TeamSyncLocalData): CredentialIdLists => {
    const elsewhere = minusCredentialIds(notListed, credentialIdsOf(data as unknown as SyncPayload));
    return minusCredentialIds(notListed, elsewhere);
  };
  const scopeOf = (groupPath: string): ProjectGroupScope => projectScopeFor(snapshot, groupPath);
  const categories = normalizeProjectSyncCategories(context.syncCategories, 'legacy');
  const legacyFormat = usesLegacyBucketPayloadFormat(snapshot.project.id, categories);
  const categoryScopeOf = (groupPath: string, hosts?: readonly Host[]): ProjectCategoryScope => {
    const scope = scopeOf(groupPath);
    return {
      groupPath: scope.groupPath,
      otherGroupPaths: scope.otherGroupPaths,
      projectId: snapshot.project.uid,
      ...(hosts ? { projectHosts: hosts } : {}),
    };
  };
  const hashScopeOf = (groupPath: string, hosts: ReadonlyArray<{ id: string; group?: string }> | undefined): ProjectItemHashScope => {
    const scope = scopeOf(groupPath);
    return { ...scope, hostIds: (hosts ?? []).filter((host) => isPathInTeamScope(host?.group, scope.groupPath)).map((host) => host.id) };
  };

  const rules: TeamSliceRules = {
    byList: true,
    forRound: (file, base) => createProjectSliceRules(context, { file, base }),
    slice: (data, groupPath) => {
      const base = retargetSplit(projectOutgoingSlice(
        data, scopeOf(groupPath), roundMembers, { file: binding.file, base: binding.base }, teamSyncStamp(),
      ), groupPath);
      if (legacyFormat) return base;
      return attachProjectCategoriesToTeamPayload(
        base,
        data as ProjectCategoryLocalVault,
        categoryScopeOf(groupPath, data.hosts),
        categories,
      );
    },
    forUpload: (payload, data, groupPath) => {
      const base = withFileSnippetTargets(payload, data, scopeOf(groupPath), binding.file);
      if (legacyFormat) return base;
      return preserveDisabledCategoriesForBucketUpload(
        base,
        (binding.file ?? binding.base) as (Partial<SyncPayload> & ProjectCategoryPayload) | null,
        categories,
      );
    },
    view: (payload, groupPath) => {
      const baseView = projectFileView(payload, scopeOf(groupPath));
      if (legacyFormat) return baseView;
      return projectCategoryView(
        baseView,
        payload as Partial<SyncPayload> & ProjectCategoryPayload,
        categoryScopeOf(groupPath, baseView.hosts),
        categories,
      );
    },
    normalizeFile: (file, local, base, groupPath) => {
      const baseView = projectFileView(
        file, scopeOf(groupPath), { heal: { preferred: local, fallback: base } },
      );
      if (legacyFormat) return baseView;
      return projectCategoryView(
        baseView,
        file as Partial<SyncPayload> & ProjectCategoryPayload,
        categoryScopeOf(groupPath, baseView.hosts),
        categories,
      );
    },
    pull: (input) => {
      const team = resolveTeamPull(input);
      // Fork (clowder server, B4): rule K for a server project's credentials too.
      const credentials = categories.credentials
        ? resolveProjectPullCredentials(input.local, input.remote, input.agreedBase ?? input.storedBase ?? null, input.itemMerge)
        : { keys: [], identities: [], proxyProfiles: [] };
      // A3b (3.13 п. 4): an item this device removed is never brought back by a pull.
      const notPulled = removals ? minusCredentialIds(removals.notPulled, credentialIdsOf(input.local)) : null;
      // A4 (3.16): another project's item is never pulled into this one.
      const drop = unionCredentialIds(notPulled, otherListed);
      const pulled = {
        ...team,
        ...(hasCredentialIds(drop) ? withoutCredentialIds(credentials, drop) : credentials),
        ...(categories.snippets ? {} : { snippets: [], snippetPackages: [] }),
      };
      // A3b (3.13 п. 2, п. 13, № 69): a reference the file brings to an item
      // this device removed and does not hold (a teammate's concurrent host
      // edit; Clowder 1.0.0 would send the item again by it) is unlinked, as
      // the cascade did. Not another project's id: «Отделить копию» (3.4)
      // retargets those.
      const unlink = notPulled ? minusCredentialIds(notPulled, otherListed) : null;
      const unlinked = !unlink || !hasCredentialIds(unlink)
        ? pulled
        : unlinkProjectReferences(
            pulled,
            scopeOf(String(input.teamPath)),
            roundMembers,
            PROJECT_CREDENTIAL_KINDS.flatMap((kind) => unlink[kind].map((id) => ({ kind, id }))),
          );
      if (legacyFormat) return unlinked;
      const catScope = categoryScopeOf(String(input.teamPath), unlinked.hosts);
      const localExt = input.local as ProjectCategoryPayload;
      const remoteExt = input.remote as ProjectCategoryPayload;
      const baseExt = (input.agreedBase ?? input.storedBase ?? null) as ProjectCategoryPayload | null;
      const mergedCats = mergeProjectCategoryPayloads(localExt, remoteExt, catScope, {
        base: baseExt,
        syncCategories: categories,
      });
      const out: TeamSyncPayload = { ...unlinked };
      if (categories.notes && (Array.isArray(localExt.notes) || Array.isArray(remoteExt.notes) || Array.isArray(localExt.noteGroups) || Array.isArray(remoteExt.noteGroups))) {
        out.notes = mergedCats.notes ?? [];
        out.noteGroups = mergedCats.noteGroups ?? [];
      }
      if (categories.portForwarding && (Array.isArray(localExt.portForwardingRules) || Array.isArray(remoteExt.portForwardingRules))) {
        out.portForwardingRules = mergedCats.portForwardingRules ?? [];
      }
      if (categories.knownHosts && (Array.isArray(localExt.knownHosts) || Array.isArray(remoteExt.knownHosts))) {
        out.knownHosts = mergedCats.knownHosts ?? [];
      }
      if (categories.sftpBookmarks && (Array.isArray(localExt.sftpBookmarks) || Array.isArray(remoteExt.sftpBookmarks))) {
        out.sftpBookmarks = mergedCats.sftpBookmarks ?? [];
      }
      if (categories.aiRules && mergedCats.aiRules) {
        out.aiRules = mergedCats.aiRules;
      }
      return out;
    },
    apply: (local, remote, groupPath, options = {}) => {
      // A4 (3.4): the project's references to a split id go to its copy.
      const incoming = retargetSplit(remote, groupPath);
      const prepared = withLocalProjectSnippetFields(incoming, local, hashScopeOf(groupPath, incoming.hosts));
      if (legacyFormat) {
        const team = applyTeamPayload(local, prepared, groupPath, options);
        // A4 (3.16): another project's item is never overwritten by this project's file.
        return { ...team, ...upsertProjectCredentials(local, withoutCredentialIds(incoming, unionCredentialIds(notListedHere(local), otherListed))) };
      }
      const scope = scopeOf(groupPath);
      const team = applyTeamPayload(local, prepared, groupPath, {
        ...options,
        syncCategories: categories,
        projectId: snapshot.project.uid,
        otherGroupPaths: scope.otherGroupPaths,
      });
      const creds = categories.credentials
        ? upsertProjectCredentials(local, withoutCredentialIds(incoming, unionCredentialIds(notListedHere(local), otherListed)))
        : {
            keys: [...(local.keys ?? [])],
            identities: [...(local.identities ?? [])],
            proxyProfiles: [...(local.proxyProfiles ?? [])],
          };
      return applyExtendedCategoriesToResult(
        local,
        incoming as Partial<SyncPayload> & ProjectCategoryPayload,
        { ...team, ...creds },
        categoryScopeOf(groupPath, team.hosts),
        categories,
      );
    },
    guardPush: (input) => {
      const guarded = guardTeamPushDeletions(input);
      const scope = scopeOf(String(input.teamPath));
      const file = teamPayloadForGroup(input.remote, scope.groupPath, input.renamedFrom);
      // A3b (3.13 п. 3, п. 9, P2-K): a removed item is never carried from the
      // file, and no upload carries the removed version of an item.
      // A4 (3.16): an id another project lists here is never carried from this project's file.
      const carried = {
        ...guarded.payload,
        ...(categories.credentials
          ? carryProjectFileCredentials(input.outgoing, file, removals
              ? unionCredentialIds(removals.notPulled, removals.removedIds, otherListed)
              : otherListed)
          : {}),
      };
      const cleaned = removals ? withoutRemovedItems(carried, removals.exclude, scope) : carried;
      if (legacyFormat) {
        return { payload: cleaned, kept: guarded.kept };
      }
      const preserved = preserveDisabledCategoriesForBucketUpload(
        cleaned,
        (binding.file ?? input.remote) as (Partial<SyncPayload> & ProjectCategoryPayload) | null,
        categories,
      );
      return {
        payload: preserved,
        kept: {
          hosts: guarded.kept.hosts,
          snippets: categories.snippets ? guarded.kept.snippets : [],
        },
      };
    },
    withItemsFrom: (target, source, ids, groupPath) => {
      const next = withTeamItemsFrom(target, source, ids, groupPath);
      // P2-K: the kept items' credentials are not added here.
      if (next === target) return target;
      return {
        ...next,
        keys: target.keys ?? [],
        identities: target.identities ?? [],
        proxyProfiles: target.proxyProfiles ?? [],
      };
    },
    ownItems: (local, file, groupPath, base, options) => {
      const maskedLocal = categories.snippets
        ? withoutCredentials(local)
        : { ...withoutCredentials(local), snippets: [], snippetPackages: [] };
      const own = findTeamOwnItems(maskedLocal, file, groupPath, base, options);
      if (!categories.credentials) return own;
      const found = findProjectChangedCredentials(rules.slice(local, groupPath), file, base);
      // A3b (3.13 п. 6, N5-K): «удалён в проекте, у вас другая версия» — one more changed item.
      const questions = removals
        ? minusCredentialIds(removals.questions, minusCredentialIds(removals.questions, credentialIdsOf(local as unknown as SyncPayload)))
        : null;
      const credentials = questions && hasCredentialIds(questions)
        ? { ...found, changed: unionCredentialIds(found.changed, questions) }
        : found;
      if (!hasCredentialIds(credentials.changed)) return own;
      const changed = { ...own.changed };
      for (const kind of ['keys', 'identities', 'proxyProfiles'] as const) {
        if (credentials.changed[kind].length > 0) changed[kind] = credentials.changed[kind];
      }
      return { ...own, changed, changedNotInBase: own.changedNotInBase + credentials.notInBase };
    },
    takeVersions: (data, own, file, base, groupPath) => {
      const next = takeTeamVersions(data, own, file, base, groupPath);
      return next === data ? data : restoreProjectDeviceFields(next, data, hashScopeOf(groupPath, data.hosts));
    },
    unreadableBeforeNetwork: () => [],
    unreadable: (local) => (categories.credentials ? listProjectUnreadableItems(local, binding.file) : []),
    resolveUnreadable: (data, groupPath, answer) => (categories.credentials
      ? resolveProjectUnreadable(data, listProjectUnreadableItems(rules.slice(data, groupPath), binding.file), answer, binding.file)
      : data),
    checkFile: (data) => {
      if (!binding.file || !categories.credentials) return null;
      // What the stored base holds is the project's too: a lost list never
      // turns a shared item into a collision (P4-K) — but not an id M1 left out.
      const project = { id: snapshot.project.id, members: unionCredentialIds(list, projectBaseIds) };
      const result = classifyFileCredentials(binding.file, data, project, snapshot.projects);
      // A4 (3.4): an id «Отделить копию» took out of this project is no conflict while the file has that version.
      const inOtherProject = result.inOtherProject.filter((item) => !isSplitInForce(item.kind, item.id));
      if (inOtherProject.length > 0) {
        const names = projectNames();
        return {
          reason: 'idInOtherProject',
          items: inOtherProject.map((item) => (names[item.projectId] ? { ...item, projectName: names[item.projectId] } : item)),
          ...(names[snapshot.project.id] ? { projectName: names[snapshot.project.id] } : {}),
        };
      }
      if (result.collisions.length > 0) return { reason: 'idCollision', items: result.collisions };
      return null;
    },
    hasMissingMembers: (data, file) => (categories.credentials
      ? hasCredentialIds(findMissingProjectMembers(
          data,
          removals ? minusCredentialIds(roundMembers, removals.notPulled) : roundMembers, // A3b (3.13 п. 4)
          file,
        ))
      : false),
    crossSpace: (outgoing, data) => {
      const project = { ...snapshot.project, members: roundMembers };
      return findCrossSpaceReferences(outgoing, data, project, {
        projects: snapshot.projects.map((entry) => (entry.id === project.id ? project : entry)),
        members: roundMembers,
        // A3b (3.13, 3.6 п. 6): an id removed in the project offers only «Снять ссылку».
        removedIds: removals?.removedIds ?? {},
      });
    },
    resolveForeign: (data, groupPath, answer) => {
      const project = { ...snapshot.project, groupPath, members: roundMembers };
      const references = rules.crossSpace(rules.slice(data, groupPath), data);
      if (!references) return null;
      return resolveForeignReferences(data, project, references, answer, {
        projects: snapshot.projects.map((entry) => (entry.id === project.id ? project : entry)),
        copies: context.readCopies?.() ?? {},
        // A3b fix r3 (3.13): no plan that would share a removed item is taken, whatever the references say.
        removedIds: removals?.removedIds ?? {},
      });
    },
    keepCollisionsAsPersonal: (data, groupPath) => {
      const check = rules.checkFile(data);
      if (!check || check.reason !== 'idCollision' || !binding.file) return null;
      // The colliding items here are personal: never a source for a secret
      // the file's version cannot read (that falls back to the base, else
      // is dropped), so no personal secret becomes the project's version.
      const collisionIds = emptySpaceMembers();
      for (const item of check.items) collisionIds[item.kind].push(item.id);
      const file = projectFileView(binding.file, scopeOf(groupPath), {
        heal: { preferred: withoutCredentialIds(data as unknown as SyncPayload, collisionIds), fallback: binding.base },
      });
      const collisions = check.items.map((item) => ({ kind: item.kind, id: item.id }));
      return keepLocalAsPersonalCopy(data, collisions, file, snapshot.projects);
    },
    listNow: (add, copies, options = {}) => {
      const extra = PROJECT_CREDENTIAL_KINDS.some((kind) => add[kind].length > 0);
      if (extra && options.persist !== false) {
        const now = context.readMembers();
        if (!snapshot.membersWritable || !now.writable) throw new ProjectStateWriteError('list');
        const next = { v: 1 as const, ...unionCredentialIds(now.members, add) };
        if (!sameCredentialIds(next, now.members) && !context.writeMembers(next)) throw new ProjectStateWriteError('list');
      }
      if (copies && Object.keys(copies).length > 0 && context.addCopies && !context.addCopies(copies)) {
        // The copies map only feeds the question «В проекте уже есть копия…» (3.5): not a reason to stop.
        console.warn('[Clowder projects] Could not record the copies made into the project');
      }
      if (!extra) return rules;
      const members = { v: 1 as const, ...unionCredentialIds(snapshot.project.members, add) };
      const project = { ...snapshot.project, members };
      return createProjectSliceRules({
        ...context,
        snapshot: {
          ...snapshot,
          project,
          projects: snapshot.projects.map((entry) => (entry.id === project.id ? project : entry)),
        },
      }, binding);
    },
    commitMembers: (data, shared) => {
      if (!snapshot.membersWritable || !categories.credentials) return;
      const now = context.readMembers();
      if (!now.writable) return;
      const next = nextProjectSpaceMembers({
        finalData: data,
        roundMembers,
        // What the file or the upload carries never lists an id M1 left out,
        // nor (A4, 3.4 / 3.16) an id another project lists here.
        shared: shared ? withoutCredentialIds(shared, unionCredentialIds(notListed, otherListed)) : shared,
        listAtStart: list,
        listNow: now.members,
      });
      if (sameCredentialIds(next, now.members)) return;
      if (!context.writeMembers(next)) throw new ProjectStateWriteError('list');
    },
    project: (groupPath) => ({ ...snapshot.project, groupPath, members: roundMembers }),
    spaces: (groupPath) => {
      const project = { ...snapshot.project, groupPath, members: roundMembers };
      return snapshot.projects.map((entry) => (entry.id === project.id ? project : entry));
    },
    scope: (groupPath) => scopeOf(groupPath),
    withRemovals: (next) => createProjectSliceRules(context, { ...binding, removals: next }),
    unlistNow: (ids) => {
      if (!hasCredentialIds(ids)) return rules;
      const now = context.readMembers();
      if (!snapshot.membersWritable || !now.writable) throw new ProjectStateWriteError('list');
      const next = { v: 1 as const, ...minusCredentialIds(now.members, ids) };
      if (!sameCredentialIds(next, now.members) && !context.writeMembers(next)) throw new ProjectStateWriteError('list');
      const members = { v: 1 as const, ...minusCredentialIds(snapshot.project.members, ids) };
      const project = { ...snapshot.project, members };
      return createProjectSliceRules({
        ...context,
        snapshot: {
          ...snapshot,
          project,
          projects: snapshot.projects.map((entry) => (entry.id === project.id ? project : entry)),
        },
      }, { ...binding, unlisted: unionCredentialIds(unlisted, ids) });
    },
    applyMergeRemovals: (input) => {
      const scope = scopeOf(input.groupPath);
      const meta = readClowderMetaFor(input.merged, snapshot.project.uid);
      const records = activeRemovalRecords({
        file: projectFileView(input.merged, scope),
        fileRemoved: meta?.removed ?? [],
        cancelled: removals?.cancelled ?? [],
      });
      if (records.length === 0) return { latest: input.latest, toApply: input.toApply };
      const uploaded = new Map<string, object>();
      const known = new Map<string, object>();
      for (const kind of PROJECT_CREDENTIAL_KINDS) {
        for (const item of (input.uploaded[kind] ?? []) as Array<{ id: string }>) uploaded.set(`${kind}:${item.id}`, item);
        for (const item of (input.base?.[kind] ?? []) as Array<{ id: string }>) known.set(`${kind}:${item.id}`, item);
      }
      const hashOf = (kind: ProjectItemKind, item: object) => (projectItemHash as (kind: ProjectItemKind, item: object) => string)(kind, item);
      const targets: ProjectItemRemoval[] = records.filter((record) => {
        if (!roundMembers[record.kind].includes(record.id)) return false;
        const mine = uploaded.get(`${record.kind}:${record.id}`);
        if (!mine) return false;
        const hash = hashOf(record.kind, mine);
        const before = known.get(`${record.kind}:${record.id}`);
        return hash === record.hash || (before !== undefined && hashOf(record.kind, before) === hash);
      }).map((record) => ({ kind: record.kind, id: record.id }));
      if (targets.length === 0) return { latest: input.latest, toApply: input.toApply };
      const project = { ...snapshot.project, groupPath: input.groupPath, members: roundMembers };
      const projects = snapshot.projects.map((entry) => (entry.id === project.id ? project : entry));
      const latest = removeProjectItems(input.latest, project, projects, targets);
      const removedHere = latest.removed.map((item) => ({ kind: item.kind, id: item.id }));
      if (removedHere.length === 0) return { latest: input.latest, toApply: input.toApply };
      const applied = removeProjectItems(input.toApply as unknown as TeamSyncLocalData, project, projects, removedHere);
      return { latest: latest.data, toApply: { ...input.toApply, ...applied.data } as TeamSyncPayload };
    },
    heldOutside: (data, outgoing) => {
      const held = credentialIdsOf(data as unknown as SyncPayload);
      const sent = credentialIdsOf(outgoing);
      // A4 (3.4 / 3.16): another project's item held here is never taken from a merged file, base or not.
      const otherHeld = minusCredentialIds(otherListed, minusCredentialIds(otherListed, held));
      return unionCredentialIds(
        minusCredentialIds(held, unionCredentialIds(list, projectBaseIds, sent)),
        minusCredentialIds(otherHeld, sent),
      );
    },
    otherProjectItems: (data) => findOtherProjectItems(data, snapshot.project.id, snapshot.projects),
    planSplit: (data) => {
      if (!binding.file) return null;
      const project = { id: snapshot.project.id, members: unionCredentialIds(list, projectBaseIds) };
      const pending = classifyFileCredentials(binding.file, data, project, snapshot.projects).inOtherProject;
      return pending.length > 0 ? planProjectSplit(binding.file, snapshot.project.uid, pending) : null;
    },
    withSplit: (items) => {
      if (items.length === 0) return rules;
      const known = new Map(splits.map((item) => [`${item.kind}:${item.id}`, item]));
      for (const item of items) known.set(`${item.kind}:${item.id}`, item);
      return createProjectSliceRules(context, { ...binding, split: [...known.values()] });
    },
    splits,
  };
  return rules;
}

/**
 * The rules of a round of `channel`, read now: by the project's list once it
 * is in force (a `p…` project; Freedom after `migration_v1`), else the 1.0.0
 * rules by references.
 */
export function teamSliceRulesForChannel(channel: SyncVaultChannel): TeamSliceRules {
  const syncCategories = readProjectSyncCategories(channel.id);
  const snapshot = readProjectSpaceSnapshot(channel);
  // A4 (3.16): Freedom before migration_v1 keeps the 1.0.0 rules — and never takes another project's items.
  if (!snapshot) {
    return channel.kind === 'project'
      ? legacyTeamSliceRulesAmong(channel.id, readProjectSpaces(), syncCategories)
      : LEGACY_TEAM_SLICE_RULES;
  }
  const id = snapshot.project.id;
  return createProjectSliceRules({
    snapshot,
    readMembers: () => readProjectSpaceMembers(id),
    writeMembers: (next) => writeProjectSpaceMembers(id, next),
    readCopies: () => readProjectCopies(id), // Fork (clowder projects, A2d)
    addCopies: (added) => addProjectCopies(id, added),
    syncCategories,
  });
}

// ---------------------------------------------------------------------------
// The runner's hash (3.19 P5-K: `useTeamSync.ts` ~229, now useProjectsAutoSync)
// ---------------------------------------------------------------------------

/**
 * The hash of a project's slice the runner watches (a round 3 s after it
 * changes, 5.2): 1.0.0 — the slice by references; by the list — every
 * listed key, identity and proxy profile (also one no host uses) and every
 * script a project host or group runs (a superset of what 3.12 lets the
 * round send: a change detector only).
 */
export function projectSliceHash(
  data: TeamSyncLocalData,
  groupPath: string,
  space: Pick<ProjectSpaceSnapshot, 'project' | 'projects'> | null,
  syncCategories?: ProjectSyncCategories | ProjectSyncCategoriesInput | null,
): string {
  const projectId = space?.project.id ?? FREEDOM_PROJECT_ID;
  const categories = syncCategories !== undefined
    ? normalizeProjectSyncCategories(syncCategories, 'legacy')
    : readProjectSyncCategories(projectId);
  const legacyFormat = usesLegacyBucketPayloadFormat(projectId, categories);
  if (!space) {
    return legacyFormat
      ? getTeamPayloadHash(buildTeamPayload(data, groupPath))
      : getTeamPayloadHash(buildTeamPayload(data, groupPath, { syncCategories: categories, projectId }), categories);
  }
  const scope = projectScopeFor(space, groupPath);
  const base = projectOutgoingSlice(data, scope, space.project.members, { file: data as SyncPayload }, 0);
  if (legacyFormat) return getTeamPayloadHash(base);
  const withCategories = attachProjectCategoriesToTeamPayload(
    base,
    data as ProjectCategoryLocalVault,
    {
      groupPath: scope.groupPath,
      otherGroupPaths: scope.otherGroupPaths,
      projectId: space.project.uid,
      projectHosts: data.hosts,
    },
    categories,
  );
  // Ensure `sliceProjectCategories` matches enabled scope cleanly for change detection.
  const sliced = sliceProjectCategories(
    data as ProjectCategoryLocalVault,
    { groupPath: scope.groupPath, otherGroupPaths: scope.otherGroupPaths, projectId: space.project.uid, projectHosts: data.hosts },
    categories,
  );
  return getTeamPayloadHash({ ...withCategories, ...sliced.payload }, categories);
}

/**
 * 3.13 п. 11 / 5.2 «сразу»: the listed ids this device does not hold, as a
 * key (null: none). The runner asks for a round right away when it changes.
 */
export function missingProjectMembersKey(
  data: Pick<TeamSyncLocalData, 'keys' | 'identities' | 'proxyProfiles'>,
  space: Pick<ProjectSpaceSnapshot, 'project'> | null,
): string | null {
  if (!space) return null;
  const missing = PROJECT_CREDENTIAL_KINDS.map((kind) => {
    const here = new Set(((data[kind] ?? []) as Array<{ id?: string }>).map((item) => item?.id));
    return (space.project.members[kind] ?? []).filter((id) => !here.has(id));
  });
  return missing.some((ids) => ids.length > 0) ? JSON.stringify(missing) : null;
}

/**
 * The slice of a project outside a round (the Team tab's dialogs): by the
 * project's list once it is in force, else by references (1.0.0). The
 * manager's last line checks it again before anything leaves.
 */
export function buildProjectSlicePayload(channel: SyncVaultChannel, data: TeamSyncLocalData, groupPath: string): TeamSyncPayload {
  return teamSliceRulesForChannel(channel).slice(data, groupPath);
}
