/**
 * The interface side of the key spaces (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.5, 3.6 п. 1–3, 3.7, 3.15, 7.2, 10.2
 * A2d, 10.3 «один хук useProjectSpaceGuard()»).
 *
 * Without React: what the editors, the keychain and the move handler ask
 * before they assign, save or move — and what «Добавить в проект» then
 * writes. The React hook (`components/projects/useProjectSpaceGuard.tsx`)
 * binds it to the vault store, the project lists and the dialogs.
 *
 * - A project item picks a key, identity, proxy profile or script of
 *   another space: the window 7.2 («Ключ не из этого проекта»), «Добавить в
 *   проект и назначить» makes the copy (3.5) and assigns it; from another
 *   project a second confirmation (3.5, No. 53).
 * - A personal item picks a project's item: no window, its personal copy
 *   (3.7) is made and assigned, with a notice.
 * - Saving with foreign references: one window listing them, «Добавить всё
 *   в проект».
 * - Moving hosts into a project: always a window (3.15, No. 22); their
 *   personal references are copied into the project with «Добавить в
 *   проект и переместить». Out of a project: the project's items they use
 *   are replaced by personal copies (3.7).
 * Nothing is blocked in the vault mutators (10.3): the round (3.6 п. 6) and
 * the project manager (3.19) are the last lines.
 * - A3b: «Удалить» of a key, identity or proxy profile of a project — the
 *   window 7.3, then the removal with its cascade (3.13 п. 1–2): the vault
 *   first; once it landed, the journal entry. An item removed in a project
 *   is never assigned or added to it again: the window «Ключ удалён в
 *   проекте» (7.2) offers only «Снять ссылку».
 * - 1.1.1 (k5): «Экспорт ключа на хост» asks its questions before the
 *   upload and writes only after it (`preparePick`); what comes up only
 *   during the upload is asked after it.
 */

import {
  cascadeUndoOf,
  checkProjectGroupMove, // Fork (clowder projects, A4, 3.2)
  findAssignedForeignReferences,
  findProjectItemUses,
  groupMoveCrossesSpace,
  removalEntryOf,
  removedCopiesOfAdd,
  removedIdResolver,
  removedItemsOfPlan,
  removeProjectItems,
  unlinkItemReferences,
  type RemovalEntry,
  PERSONAL_SPACE_ID,
  personalSourceOfProjectCopy,
  planAddToProject,
  planPersonalCopy,
  PROJECT_CREDENTIAL_KINDS,
  projectGroupScope,
  retargetItemReferences,
  spaceOfCredentialHere,
  spaceOfGroupPath,
  type AddToProjectCreated,
  type AddToProjectPlan,
  type AssignedForeignReference,
  type CopiesMap,
  type CredentialIdLists,
  type ProjectCredentialKind,
  type ProjectSpace,
  type ReferenceSourceKind,
  type RemovedPlanItem,
  type SpaceCopyKind,
  type SpaceId,
  type SpaceIdMap,
} from '../../../domain/projectSpaces';
import type { GroupConfig, Host, Identity, ProxyProfile, Snippet, SSHKey } from '../../../domain/models';
import { isPathInTeamScope, normalizeTeamGroupPath, teamGroupConfigHasSettings, type TeamSyncLocalData } from '../../../domain/teamSync';
import { FREEDOM_PROJECT_ID } from '../../../domain/clowderProjects';
import { syncHostsForSnippetTargetChange } from '../../../domain/hostConnectScripts';
import { isScriptSnippet } from '../../../domain/snippetScript';

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

/** One item a dialog names. */
export interface SpaceDialogItem {
  kind: SpaceCopyKind;
  id: string;
  label: string;
  /** Where it lives now. */
  sourceSpace: SpaceId;
  /** The name of that project (another project's item). */
  sourceProjectName?: string;
  /** A key by path: its path (the window shows it, 7.2). */
  path?: string;
}

/** What a window of the spaces asks (rendered by components/projects/ProjectSpaceDialogs.tsx). */
export type SpaceDialogModel =
  /** 7.2: one item of another space for an item of the project. */
  | {
      kind: 'addOne';
      projectId: string;
      projectName: string;
      item: SpaceDialogItem;
      /** The host, group or identity it is for. */
      forLabel?: string;
      /** 'otherProject': the second confirmation (3.5, No. 53). */
      step: 'first' | 'otherProject';
      /**
       * A connection form (3.6 п. 4): «Отмена» connects without saving.
       * 1.1.1 (k2, k5): «Экспорт ключа на хост», asked before the upload — «Отмена» does nothing,
       * the extra answer 'exportOnly' exports and assigns nothing.
       */
      cancelAs?: SpacePickCancelAs;
      /** 1.1.1 (k5): asked only after the upload of a key — the key is on the host, «Отмена» reads «Не назначать». */
      exported?: boolean;
    }
  /** 3.6 п. 2: saving with several foreign references. */
  | {
      kind: 'addAll';
      projectId: string;
      projectName: string;
      items: SpaceDialogItem[];
      forLabel?: string;
      step: 'first' | 'otherProject';
    }
  /** 3.15: hosts moved into a project. */
  | {
      kind: 'move';
      projectId: string;
      projectName: string;
      /** The project they leave (project → project). */
      fromProjectName?: string;
      hosts: string[];
      /** Groups whose settings (login, password, variables…) move with them (3.1, 3.15 «Группа целиком»). */
      groups?: string[];
      items: SpaceDialogItem[];
      step: 'first' | 'otherProject';
    }
  /** 3.5, No. 52: «В проекте уже есть копия…». */
  | {
      kind: 'olderCopy';
      projectName: string;
      label: string;
      copies: Array<{ id: string; label: string }>;
      /** 1.1.1 (k5): asked only after the upload of a key — «Отмена» reads «Не назначать». */
      exported?: boolean;
    }
  /**
   * A3b, 7.3: «Удалить ключ «X» из проекта «P»?» — it goes for every member
   * unless someone changed it; the project's hosts that use it lose it.
   */
  | {
      kind: 'deleteInProject';
      projectName: string;
      itemKind: ProjectCredentialKind;
      label: string;
      /** The project's hosts that use it (their names; at most a few are shown). */
      hosts: string[];
    }
  /**
   * A3b, 7.2: «Ключ «X» удалён в проекте «P» (Иван, 15.10)» — a removed
   * item is never shared again: «Снять ссылку» or «Отмена».
   */
  | {
      kind: 'removedInProject';
      projectName: string;
      /** `via`: the removed item it would bring along (the key of an identity), when it is not the item itself. */
      items: Array<{ kind: SpaceCopyKind; label: string; at: number; byName?: string; via?: string }>;
      /** 1.1.1 (k5): «Экспорт ключа на хост» before the upload — the confirm only exports, nothing is assigned. */
      exportOnly?: boolean;
      /** 1.1.1 (k5): the same, found only after the upload — the key is on the host, nothing is assigned: only «Понятно». */
      exported?: boolean;
    }
  /**
   * A4 (3.2, 3.15 «Группа целиком»): a rename or move of a group that would
   * put a project's group onto, into or around another project's group, or
   * move a group holding a project's group under another one: refused,
   * nothing changed.
   */
  | {
      kind: 'groupRefused';
      reason: 'sameGroup' | 'insideOtherProject' | 'containsOtherProject' | 'projectGroupMoved';
      projectName: string;
      groupPath: string;
      newGroupPath: string;
      otherProjectName?: string;
      otherGroupPath?: string;
    }
  /** A notice: nothing was changed. */
  | {
      kind: 'notice';
      reason: 'unreadableSecret' | 'copyIdTaken' | 'storageFull' | 'notFound' | 'personalCopyUnreadable' | 'journalFailed';
      label?: string;
    };

export type SpaceDialogAnswer = 'confirm' | 'cancel' | 'useOlder' | 'newCopy' | 'exportOnly';

/**
 * Where the pick of the window 7.2 is not an editor's: a connection form (3.6 п. 4, «Отмена» connects
 * without saving) or «Экспорт ключа на хост» (1.1.1 k2, k5: asked before the upload, the extra answer exports only).
 */
export type SpacePickCancelAs = 'connectWithoutSave' | 'exportWithoutAssign';

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/** What the guard reads and writes (the hook binds it to this window). */
export interface ProjectSpaceGuardEnvironment {
  /** The vault of this window now. */
  data(): TeamSyncLocalData;
  /** Every project here (`readProjectSpaces`). */
  projects(): ProjectSpace[];
  projectName(projectId: string): string;
  ask(model: SpaceDialogModel): Promise<SpaceDialogAnswer>;
  write: {
    keys(next: SSHKey[]): void;
    identities(next: Identity[]): void;
    proxyProfiles(next: ProxyProfile[]): void;
    snippets(next: Snippet[]): void;
    snippetPackages?(next: string[]): void;
  };
  /** Add ids to a project's list now (P4-K); false: not written. */
  addMembers(projectId: string, add: Partial<CredentialIdLists>): boolean;
  addCopies(projectId: string, copies: CopiesMap): boolean;
  readCopies(projectId: string): CopiesMap;
  /** A notice: «Создана личная копия ключа «X»». */
  notifyPersonalCopy(label: string): void;
  /**
   * A3b (3.13, 7.2): the keys, identities and proxy profiles removed in a
   * project as this device knows them (its journal and the cached
   * `removed` records), by `"<kind>:<id>"`. Absent: none known.
   */
  knownRemovals?(projectId: string): ReadonlyMap<string, { at: number; byName?: string }>;
  /**
   * A3b (3.13 п. 1): write a removal — the collections of `next` that are
   * not `before`'s — and resolve true once `removed` is gone from the
   * stored vault (false: the write did not land, e.g. the storage is full).
   */
  writeRemoval?(before: TeamSyncLocalData, next: TeamSyncLocalData, removed: { kind: ProjectCredentialKind; id: string }): Promise<boolean>;
  /** A3b: add entries to a project's removal journal; false: not written. */
  addRemovals?(projectId: string, entries: RemovalEntry[]): boolean;
  /** A3b: runs a removal while rounds of this window wait (`trackProjectRemoval`). */
  trackRemoval?<T>(task: () => Promise<T>): Promise<T>;
  now?(): number;
}

const hasListInForce = (projects: readonly ProjectSpace[]): boolean =>
  projects.some((project) => project.listInForce !== false);

const projectById = (projects: readonly ProjectSpace[], id: SpaceId): ProjectSpace | null =>
  (id === PERSONAL_SPACE_ID ? null : projects.find((project) => project.id === id) ?? null);

/** An item an editor made for a project item and lists only once the save is confirmed (3.3.1). */
export interface PendingProjectItem {
  kind: ProjectCredentialKind;
  id: string;
}

/**
 * `env` with `pending` counted as listed in `projectId` — the key the host
 * editor just made for a project host (3.3.1) is the project's own while the
 * windows of the save are open, but is written to the list only after they
 * were confirmed (a cancelled save leaves it personal: nothing goes out).
 */
function withPendingMember(env: ProjectSpaceGuardEnvironment, projectId: SpaceId, pending: PendingProjectItem | null | undefined): ProjectSpaceGuardEnvironment {
  if (!pending || projectId === PERSONAL_SPACE_ID) return env;
  return {
    ...env,
    projects: () => env.projects().map((project) => (project.id === projectId && project.listInForce !== false
      ? { ...project, members: { ...project.members, [pending.kind]: [...(project.members[pending.kind] ?? []), pending.id] } }
      : project)),
  };
}

const labelOfItem = (data: TeamSyncLocalData, kind: SpaceCopyKind, id: string): { label: string; path?: string } => {
  const items = (kind === 'keys' ? data.keys : kind === 'identities' ? data.identities : kind === 'proxyProfiles'
    ? data.proxyProfiles : data.snippets) as Array<{ id: string; label?: string; username?: string; source?: string; filePath?: string }> | undefined;
  const item = (items ?? []).find((entry) => entry?.id === id);
  const label = item?.label || item?.username || id;
  return kind === 'keys' && item?.source === 'reference' && item.filePath ? { label, path: item.filePath } : { label };
};

/** The space of a key, identity, proxy profile (by the lists) or script (by its package). */
function spaceOfItem(data: TeamSyncLocalData, projects: readonly ProjectSpace[], kind: SpaceCopyKind, id: string): SpaceId {
  if (kind === 'snippets') {
    const snippet = (data.snippets ?? []).find((entry) => entry.id === id);
    return spaceOfGroupPath(snippet?.package, projects);
  }
  return spaceOfCredentialHere(kind, id, projects);
}

function dialogItem(env: ProjectSpaceGuardEnvironment, data: TeamSyncLocalData, kind: SpaceCopyKind, id: string): SpaceDialogItem {
  const projects = env.projects();
  const sourceSpace = spaceOfItem(data, projects, kind, id);
  const { label, path } = labelOfItem(data, kind, id);
  return {
    kind,
    id,
    label,
    sourceSpace,
    ...(sourceSpace !== PERSONAL_SPACE_ID ? { sourceProjectName: env.projectName(sourceSpace) } : {}),
    ...(path ? { path } : {}),
  };
}

const fromOtherProject = (items: readonly SpaceDialogItem[], projectId: string): boolean =>
  items.some((item) => item.sourceSpace !== PERSONAL_SPACE_ID && item.sourceSpace !== projectId);

// ---------------------------------------------------------------------------
// «Добавить в проект» (3.5) for a set of items
// ---------------------------------------------------------------------------

type OkPlan = Extract<AddToProjectPlan, { status: 'ok' }>;

/**
 * 1.1.1 (k5): the answers of a pick, kept between the questions and the
 * write when something runs in between (the export of a key): a question
 * answered once is not asked again.
 */
interface PickAnswers {
  /** The first window 7.2 was confirmed. */
  first?: boolean;
  /** The second confirmation for another project's item (3.5, No. 53). */
  other?: boolean;
  /** «В проекте уже есть копия…» by `"<kind>:<id>"` of the target. */
  olderCopy: Record<string, 'use' | 'new'>;
}

/**
 * 1.1.1 (k5): «Экспорт ключа на хост» — the window «Удалён в проекте» before the upload, or after it
 * ('exported' also marks «Копия уже есть» asked after it).
 */
type RemovedAs = 'exportOnly' | 'exported';

/** What `planItemsIntoProject` found, for `writeItemsIntoProject`. */
interface ProjectItemsPlan {
  created: AddToProjectCreated;
  addMembers: CredentialIdLists;
  copiesAdded: CopiesMap;
  idMap: SpaceIdMap;
  /** The project's group: the package of script copies. */
  groupPath: string;
}

/**
 * Plans every target into `projectId` by 3.5, asking «Использовать её /
 * Сделать новую» for an older copy and showing why nothing can be done (a
 * notice, the window «Удалён в проекте»). Writes nothing. Returns the plan,
 * or null when the user cancelled or nothing can be done; 'exportOnly': the
 * window «Удалён в проекте» of an export said so (1.1.1, k5). The second
 * confirmation for another project's items was given by the caller
 * (`confirmedOther`). `answers`: older-copy answers given before are used,
 * new ones are kept there; 'askAgain': «Использовать её» given before no
 * longer fits (the older copy is gone, a new one would be listed).
 */
async function planItemsIntoProject(
  env: ProjectSpaceGuardEnvironment,
  projectId: string,
  targets: ReadonlyArray<{ kind: SpaceCopyKind; id: string }>,
  confirmedOther: boolean,
  run: { answers?: PickAnswers; removedAs?: RemovedAs } = {},
): Promise<ProjectItemsPlan | 'exportOnly' | 'askAgain' | null> {
  const projects = env.projects();
  const stored = projectById(projects, projectId as SpaceId);
  if (!stored) return null;
  let data = env.data();
  let target: ProjectSpace = stored;
  const others = projects.filter((project) => project.id !== projectId);
  const created: AddToProjectCreated = { keys: [], identities: [], proxyProfiles: [], snippets: [] };
  const addMembers: CredentialIdLists = { keys: [], identities: [], proxyProfiles: [] };
  const copiesAdded: CopiesMap = {};
  const idMap: Record<SpaceCopyKind, Record<string, string>> = { keys: {}, identities: {}, proxyProfiles: {}, snippets: {} };
  const copies = env.readCopies(projectId);
  for (const request of targets) {
    const answerKey = `${request.kind}:${request.id}`;
    const given = run.answers?.olderCopy[answerKey];
    let olderCopy: 'use' | 'new' | undefined = given;
    let plan: AddToProjectPlan;
    for (;;) {
      plan = planAddToProject(data, target, request, {
        projects: [target, ...others],
        copies: { ...copies, ...copiesAdded },
        ...(olderCopy ? { olderCopy } : {}),
        ...(confirmedOther ? { confirmOtherProjects: true } : {}),
      });
      if (plan.status !== 'olderCopy') break;
      const answer = await env.ask({
        kind: 'olderCopy',
        projectName: env.projectName(projectId),
        label: plan.label,
        copies: plan.copies,
        ...(run.removedAs === 'exported' ? { exported: true } : {}),
      });
      if (answer === 'useOlder') olderCopy = 'use';
      else if (answer === 'newCopy') olderCopy = 'new';
      else return null;
      if (run.answers) run.answers.olderCopy[answerKey] = olderCopy;
    }
    if (plan.status !== 'ok') {
      if (plan.status === 'confirmOtherProjects') return null;
      const label = 'label' in plan ? plan.label : labelOfItem(data, request.kind, request.id).label;
      await env.ask({
        kind: 'notice',
        reason: plan.status === 'unreadableSecret' ? 'unreadableSecret'
          : plan.status === 'copyIdTaken' ? 'copyIdTaken' : 'notFound',
        label,
      });
      return null;
    }
    const ok = plan as OkPlan;
    // 1.1.1 (k5): «Использовать её» given before the upload lists nothing new. Now it would (the older copy
    // went meanwhile): that answer does not fit — never a new copy on it.
    if (given === 'use' && PROJECT_CREDENTIAL_KINDS.some((kind) => ok.addMembers[kind].length > 0)) return 'askAgain';
    // A3b (7.2, 3.13): what this plan would list stands for an item removed in the project — never shared again
    // (its copy, the key or identity it brings along, the item a copy is of; fix r3).
    const removals = removalLookup(env, projectId as SpaceId);
    const [hit] = removals ? removedItemsOfPlan(data, target, [target, ...others], ok, removals.isRemoved) : [];
    const removal = hit ? removals?.knownOf(hit.kind, hit.removedId ?? hit.id) : undefined;
    if (hit && removal) {
      const answer = await askRemovedInProject(env, projectId as SpaceId, [{
        kind: request.kind,
        id: request.id,
        label: labelOfItem(data, request.kind, request.id).label,
        at: removal.at,
        ...(removal.byName ? { byName: removal.byName } : {}),
        ...viaOf(data, request, hit),
      }], run.removedAs);
      return run.removedAs === 'exportOnly' && answer === 'confirm' ? 'exportOnly' : null;
    }
    for (const kind of Object.keys(created) as SpaceCopyKind[]) {
      (created[kind] as object[]).push(...(ok.created[kind] as object[]));
    }
    data = {
      ...data,
      keys: [...data.keys, ...ok.created.keys],
      identities: [...(data.identities ?? []), ...ok.created.identities],
      proxyProfiles: [...(data.proxyProfiles ?? []), ...ok.created.proxyProfiles],
      snippets: [...data.snippets, ...ok.created.snippets],
    };
    for (const kind of PROJECT_CREDENTIAL_KINDS) {
      for (const id of ok.addMembers[kind]) if (!addMembers[kind].includes(id)) addMembers[kind].push(id);
    }
    target = {
      ...target,
      members: Object.fromEntries(PROJECT_CREDENTIAL_KINDS.map((kind) => [
        kind, [...new Set([...(target.members[kind] ?? []), ...ok.addMembers[kind]])],
      ])) as Partial<CredentialIdLists>,
    };
    for (const kind of Object.keys(ok.idMap) as SpaceCopyKind[]) Object.assign(idMap[kind], ok.idMap[kind]);
    for (const [source, ids] of Object.entries(ok.copiesAdded)) copiesAdded[source] = [...new Set([...(copiesAdded[source] ?? []), ...ids])];
  }
  return { created, addMembers, copiesAdded, idMap, groupPath: projectGroupScope(stored, projects).groupPath };
}

/**
 * Writes a plan of `planItemsIntoProject`: the list first (P4-K), then the
 * new items, then `copies_v1`. Returns the id map, or null: not written (a
 * notice was shown).
 */
async function writeItemsIntoProject(
  env: ProjectSpaceGuardEnvironment,
  projectId: string,
  plan: ProjectItemsPlan,
): Promise<SpaceIdMap | null> {
  const { created, addMembers, copiesAdded } = plan;
  // The list first: a copy is never in the vault without being listed (it would look personal).
  if (PROJECT_CREDENTIAL_KINDS.some((kind) => addMembers[kind].length > 0) && !env.addMembers(projectId, addMembers)) {
    await env.ask({ kind: 'notice', reason: 'storageFull' });
    return null;
  }
  const now = env.data();
  if (created.keys.length > 0) env.write.keys([...now.keys, ...created.keys]);
  if (created.identities.length > 0) env.write.identities([...(now.identities ?? []), ...created.identities]);
  if (created.proxyProfiles.length > 0) env.write.proxyProfiles([...(now.proxyProfiles ?? []), ...created.proxyProfiles]);
  if (created.snippets.length > 0) {
    env.write.snippets([...now.snippets, ...created.snippets]);
    const { groupPath } = plan;
    if (groupPath && !(now.snippetPackages ?? []).includes(groupPath)) {
      env.write.snippetPackages?.([...(now.snippetPackages ?? []), groupPath]);
    }
  }
  if (Object.keys(copiesAdded).length > 0) env.addCopies(projectId, copiesAdded);
  return plan.idMap;
}

/**
 * «Добавить в проект» (3.5) for a set of items: `planItemsIntoProject`, then
 * `writeItemsIntoProject`. Returns the id map, or null when the user
 * cancelled or nothing could be done (a notice was shown).
 */
async function addItemsToProject(
  env: ProjectSpaceGuardEnvironment,
  projectId: string,
  targets: ReadonlyArray<{ kind: SpaceCopyKind; id: string }>,
  confirmedOther: boolean,
): Promise<SpaceIdMap | null> {
  const plan = await planItemsIntoProject(env, projectId, targets, confirmedOther);
  return plan && typeof plan === 'object' ? writeItemsIntoProject(env, projectId, plan) : null;
}

/**
 * Ask the first window, and for another project's items the second
 * confirmation (3.5, No. 53). `answer`: the answer that stopped it.
 * `answers` (1.1.1, k5): what was confirmed before is not asked again.
 */
async function confirmTwice(
  env: ProjectSpaceGuardEnvironment,
  model: Extract<SpaceDialogModel, { step: 'first' | 'otherProject' }>,
  items: readonly SpaceDialogItem[],
  answers?: PickAnswers,
): Promise<{ confirmed: boolean; other: boolean; answer: SpaceDialogAnswer }> {
  if (!answers?.first) {
    const first = await env.ask(model);
    if (first !== 'confirm') return { confirmed: false, other: false, answer: first };
    if (answers) answers.first = true;
  }
  const other = fromOtherProject(items, model.projectId);
  if (!other || answers?.other) return { confirmed: true, other, answer: 'confirm' };
  const second = await env.ask({ ...model, step: 'otherProject' });
  if (second === 'confirm' && answers) answers.other = true;
  return { confirmed: second === 'confirm', other: true, answer: second };
}

// ---------------------------------------------------------------------------
// Personal copies (3.7)
// ---------------------------------------------------------------------------

/** 3.7: the personal copy of a project's item for a personal item (silent, with a notice). */
function takePersonalCopy(env: ProjectSpaceGuardEnvironment, kind: ProjectCredentialKind, id: string): string | null {
  const data = env.data();
  // The project's unchanged copy of a personal item of mine: that item itself (no copy of the copy).
  const source = personalSourceOfProjectCopy(data, env.projects(), kind, id);
  if (source) return source;
  const plan = planPersonalCopy(data, env.projects(), kind, id);
  if (plan.status !== 'ok') return null;
  if (plan.created.keys.length > 0) env.write.keys([...data.keys, ...plan.created.keys]);
  if (plan.created.identities.length > 0) env.write.identities([...(data.identities ?? []), ...plan.created.identities]);
  if (plan.created.proxyProfiles.length > 0) {
    env.write.proxyProfiles([...(data.proxyProfiles ?? []), ...plan.created.proxyProfiles]);
  }
  if (plan.id !== id) env.notifyPersonalCopy(labelOfItem(data, kind, id).label);
  return plan.id;
}

// ---------------------------------------------------------------------------
// Pick, save, move, menu
// ---------------------------------------------------------------------------

/** The space of an item an editor edits: a host or group config by its path, an identity / proxy by the lists. */
export function spaceOfEditedItem(
  sourceKind: ReferenceSourceKind,
  item: { id?: string; group?: string; path?: string } | null | undefined,
  projects: readonly ProjectSpace[],
): SpaceId {
  if (sourceKind === 'hosts') return spaceOfGroupPath(item?.group, projects);
  if (sourceKind === 'groupConfigs') return spaceOfGroupPath(item?.path, projects);
  return item?.id ? spaceOfCredentialHere(sourceKind, item.id, projects) : PERSONAL_SPACE_ID;
}

/** True when the item is usable in `space` as it is (no window, no copy). */
export function isItemOfSpace(
  data: TeamSyncLocalData,
  projects: readonly ProjectSpace[],
  space: SpaceId,
  kind: SpaceCopyKind,
  id: string,
): boolean {
  if (!hasListInForce(projects)) return true;
  const project = projectById(projects, space);
  if (space !== PERSONAL_SPACE_ID && (!project || project.listInForce === false)) return true;
  if (space === PERSONAL_SPACE_ID && kind === 'snippets') return true;
  return spaceOfItem(data, projects, kind, id) === space;
}

/** A pick of the window 7.2 (the request of `guardPick`). */
type PickRequest = { space: SpaceId; kind: SpaceCopyKind; id: string; forLabel?: string; cancelAs?: SpacePickCancelAs };

/** Where a pick ended: `assign` (written), `ready` (asked only, 1.1.1 k5), or no assignment. */
type PickStep = { status: 'assign'; id: string } | { status: 'ready' } | { status: 'exportOnly' } | { status: 'cancel' };

/**
 * The steps of a pick (7.2), shared by `guardPick` and, 1.1.1 (k5), by
 * `preparePick`. `write: false` asks every question and writes nothing
 * ('ready': the pick can go on); `write: true` asks only what `answers`
 * does not hold yet, then makes the copy. With `cancelAs:
 * 'exportWithoutAssign'` the answers that only export stop it as
 * 'exportOnly'; `exported`: after the upload of a key (the window «Удалён в
 * проекте» only tells, «Отмена» of the others reads «Не назначать»).
 */
async function runPick(
  env: ProjectSpaceGuardEnvironment,
  request: PickRequest,
  run: { write: boolean; answers?: PickAnswers; exported?: boolean },
): Promise<PickStep> {
  const done = (id: string): PickStep => (run.write ? { status: 'assign', id } : { status: 'ready' });
  const data = env.data();
  const projects = env.projects();
  if (isItemOfSpace(data, projects, request.space, request.kind, request.id)) return done(request.id);
  if (request.space === PERSONAL_SPACE_ID) {
    if (request.kind === 'snippets' || !run.write) return done(request.id);
    const id = takePersonalCopy(env, request.kind, request.id);
    return id ? done(id) : { status: 'cancel' };
  }
  const exportOnly = request.cancelAs === 'exportWithoutAssign';
  const removedAs: RemovedAs | undefined = exportOnly ? 'exportOnly' : run.exported ? 'exported' : undefined;
  // A3b (7.2, 3.13): an item removed in this project (or its copy) is never shared again — «Снять ссылку» or «Отмена».
  const removed = removedInProject(env, data, request.space, [{ kind: request.kind, id: request.id }]);
  if (removed.length > 0) {
    const answer = await askRemovedInProject(env, request.space, removed, removedAs);
    return exportOnly && answer === 'confirm' ? { status: 'exportOnly' } : { status: 'cancel' };
  }
  const item = dialogItem(env, data, request.kind, request.id);
  const { confirmed, other, answer } = await confirmTwice(env, {
    kind: 'addOne',
    projectId: request.space,
    projectName: env.projectName(request.space),
    item,
    ...(request.forLabel ? { forLabel: request.forLabel } : {}),
    ...(request.cancelAs ? { cancelAs: request.cancelAs } : {}),
    ...(run.exported ? { exported: true } : {}),
    step: 'first',
  }, [item], run.answers);
  if (!confirmed) return exportOnly && answer === 'exportOnly' ? { status: 'exportOnly' } : { status: 'cancel' };
  const plan = await planItemsIntoProject(env, request.space, [{ kind: request.kind, id: request.id }], other, {
    ...(run.answers ? { answers: run.answers } : {}),
    ...(removedAs ? { removedAs } : {}),
  });
  if (plan === 'exportOnly') return { status: 'exportOnly' };
  // 1.1.1 (k5): an answer given before the upload no longer fits — every question again, on the vault as it is now.
  if (plan === 'askAgain') return runPick(env, request, { ...run, answers: { olderCopy: {} } });
  if (!plan) return { status: 'cancel' };
  if (!run.write) return { status: 'ready' };
  const idMap = await writeItemsIntoProject(env, request.space, plan);
  if (!idMap) return { status: 'cancel' };
  return { status: 'assign', id: idMap[request.kind]?.[request.id] ?? request.id };
}

/**
 * Picking an item in an editor of an item of `space` (7.2): the id to
 * assign, or null (cancelled, or nothing could be done). A project item
 * picking another space's item: the window, then the copy. A personal item
 * picking a project's item: its personal copy, silently (3.7).
 */
export async function guardPick(env: ProjectSpaceGuardEnvironment, request: PickRequest): Promise<string | null> {
  const step = await runPick(env, request, { write: true });
  return step.status === 'assign' ? step.id : null;
}

/** 1.1.1 (k5): a pick asked before what it waits for. `apply`: the id to assign, or null. */
export type PreparedPick =
  | { outcome: 'cancel' }
  | { outcome: 'exportOnly' }
  | { outcome: 'assign'; apply(): Promise<string | null> };

/**
 * 1.1.1 (k5, 3.6 / 7.2): `guardPick` in two steps, for «Экспорт ключа на
 * хост» — every question before the upload, nothing written until it
 * succeeded. 'cancel': nothing is to happen; 'exportOnly': export, assign
 * nothing; 'assign': export, then `apply()` — it plans again on the vault as
 * it is then (a round may have changed it meanwhile) with the answers given,
 * makes the copy (or the personal copy, 3.7) and returns the id to assign. A
 * question that did not come up before, or one whose answer no longer fits
 * (`planItemsIntoProject` 'askAgain'), is asked then, as any pick asks it.
 */
export async function preparePick(env: ProjectSpaceGuardEnvironment, request: PickRequest): Promise<PreparedPick> {
  const answers: PickAnswers = { olderCopy: {} };
  const asked = await runPick(env, request, { write: false, answers });
  if (asked.status === 'cancel' || asked.status === 'exportOnly') return { outcome: asked.status };
  return { outcome: 'assign', apply: () => runAfterUpload(env, request, answers) };
}

/**
 * 1.1.1 (k5): the pick after the upload, nothing asked before it (no project
 * list was in force then; a round brought one meanwhile): every question
 * now, as `preparePick`'s `apply` asks a new one.
 */
export const pickAfterUpload = (env: ProjectSpaceGuardEnvironment, request: PickRequest): Promise<string | null> =>
  runAfterUpload(env, request, { olderCopy: {} });

/**
 * After the upload only adding is left: a new question has no «Только
 * экспортировать», its «Отмена» reads «Не назначать»; «Удалён в проекте» only tells.
 */
async function runAfterUpload(env: ProjectSpaceGuardEnvironment, request: PickRequest, answers: PickAnswers): Promise<string | null> {
  const after: PickRequest = { space: request.space, kind: request.kind, id: request.id, ...(request.forLabel ? { forLabel: request.forLabel } : {}) };
  const step = await runPick(env, after, { write: true, answers, exported: true });
  return step.status === 'assign' ? step.id : null;
}

/**
 * Saving an item of `space` in its editor (3.6 п. 2, 3.7): the item to
 * save — itself, its references switched to the copies after «Добавить всё
 * в проект», or (a personal item) to personal copies — or null: not saved.
 */
export async function guardSave<I extends object>(
  env: ProjectSpaceGuardEnvironment,
  request: { space: SpaceId; sourceKind: ReferenceSourceKind; item: I; before?: I | null; forLabel?: string; pending?: PendingProjectItem | null },
): Promise<I | null> {
  env = withPendingMember(env, request.space, request.pending);
  const data = env.data();
  const projects = env.projects();
  let item = request.item;
  let references = findAssignedForeignReferences(item, request.sourceKind, request.space, data, projects, request.before);
  if (references.length === 0) return item;
  // A3b (7.2, 3.13): references to items removed in this project offer only «Снять ссылку».
  if (request.space !== PERSONAL_SPACE_ID) {
    const removedTargets = references.filter((reference) =>
      removedInProject(env, data, request.space, [{ kind: reference.targetKind, id: reference.targetId }]).length > 0);
    if (removedTargets.length > 0) {
      const removed = removedInProject(env, data, request.space, uniqueReferences(removedTargets)
        .map((reference) => ({ kind: reference.targetKind, id: reference.targetId })));
      const answer = await askRemovedInProject(env, request.space, removed);
      if (answer !== 'confirm') return null;
      item = unlinkItemReferences(item, request.sourceKind, removedTargets.map((reference) => ({
        kind: reference.targetKind, id: reference.targetId,
      })));
      references = findAssignedForeignReferences(item, request.sourceKind, request.space, data, projects, request.before);
      if (references.length === 0) return item;
    }
  }
  if (request.space === PERSONAL_SPACE_ID) {
    const idMap: SpaceIdMap = { keys: {}, identities: {}, proxyProfiles: {} };
    for (const reference of references) {
      if (reference.targetKind === 'snippets') continue;
      const id = takePersonalCopy(env, reference.targetKind, reference.targetId);
      if (id && id !== reference.targetId) (idMap[reference.targetKind] as Record<string, string>)[reference.targetId] = id;
    }
    return retargetItemReferences(item, request.sourceKind, idMap);
  }
  const items = uniqueReferences(references).map((reference) => dialogItem(env, data, reference.targetKind, reference.targetId));
  const { confirmed, other } = await confirmTwice(env, {
    kind: 'addAll',
    projectId: request.space,
    projectName: env.projectName(request.space),
    items,
    ...(request.forLabel ? { forLabel: request.forLabel } : {}),
    step: 'first',
  }, items);
  if (!confirmed) return null;
  const idMap = await addItemsToProject(env, request.space, items.map((entry) => ({ kind: entry.kind, id: entry.id })), other);
  if (!idMap) return null;
  return retargetItemReferences(item, request.sourceKind, idMap);
}

const uniqueReferences = (references: readonly AssignedForeignReference[]): AssignedForeignReference[] => {
  const seen = new Set<string>();
  return references.filter((reference) => {
    const key = `${reference.targetKind}:${reference.targetId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** What a confirmed move does to the moved hosts and (a group move) to the moved group settings. */
export type MoveInTargetSpace = ((host: Host) => Host) & { config: (config: GroupConfig) => GroupConfig };

const moveMapper = (
  idMap: SpaceIdMap | null,
  /** A3b (7.2): references «Снять ссылку» removes (items removed in the target project). */
  unlink: ReadonlyArray<{ kind: SpaceCopyKind; id: string }> = [],
): MoveInTargetSpace => {
  const unlinked = <I extends object>(item: I, sourceKind: 'hosts' | 'groupConfigs'): I =>
    (unlink.length > 0 ? unlinkItemReferences(item, sourceKind, unlink) : item);
  return Object.assign(
    (host: Host) => (idMap ? retargetItemReferences(unlinked(host, 'hosts'), 'hosts', idMap) : unlinked(host, 'hosts')),
    {
      config: (config: GroupConfig) => (idMap
        ? retargetItemReferences(unlinked(config, 'groupConfigs'), 'groupConfigs', idMap)
        : unlinked(config, 'groupConfigs')),
    },
  );
};

/**
 * Hosts moved to `targetGroupPath` (3.15): a function that gives each moved
 * host its references in the target space, or null: not moved. A group
 * move also passes the settings of its subtree (`groupConfigs`, paths before
 * the move): a group with settings crosses even without hosts (3.1).
 * - Into a project (from personal or another project): always the window;
 *   their items of other spaces are copied into the project («Добавить в
 *   проект и переместить»).
 * - Out of a project into personal: the project's items they use are
 *   replaced by personal copies (3.7), no window.
 * - Within one space: as it is.
 */
export async function guardMove(
  env: ProjectSpaceGuardEnvironment,
  request: {
    hosts: readonly Host[];
    /** A group move: the settings of the moved subtree (paths before the move). */
    groupConfigs?: readonly GroupConfig[];
    targetGroupPath: string | null;
    pending?: PendingProjectItem | null;
  },
): Promise<MoveInTargetSpace | null> {
  env = withPendingMember(env, spaceOfGroupPath(request.targetGroupPath ?? '', env.projects()), request.pending);
  const projects = env.projects();
  const target = spaceOfGroupPath(request.targetGroupPath ?? '', projects);
  const moving = request.hosts.filter((host) => spaceOfGroupPath(host.group, projects) !== target);
  // Group settings are the project's too (3.1): a group with settings and no hosts still crosses.
  const movingConfigs = (request.groupConfigs ?? []).filter((config) =>
    teamGroupConfigHasSettings(config) && spaceOfGroupPath(config.path, projects) !== target);
  if (moving.length === 0 && movingConfigs.length === 0) return moveMapper(null);
  const data = env.data();
  if (target === PERSONAL_SPACE_ID) {
    const idMap: SpaceIdMap = { keys: {}, identities: {}, proxyProfiles: {} };
    const references = [
      ...moving.flatMap((host) => findAssignedForeignReferences({ ...host, group: request.targetGroupPath ?? '' }, 'hosts', PERSONAL_SPACE_ID, data, projects)),
      ...movingConfigs.flatMap((config) => findAssignedForeignReferences(config, 'groupConfigs', PERSONAL_SPACE_ID, data, projects)),
    ];
    for (const reference of references) {
      if (reference.targetKind === 'snippets') continue;
      const id = takePersonalCopy(env, reference.targetKind, reference.targetId);
      if (id && id !== reference.targetId) (idMap[reference.targetKind] as Record<string, string>)[reference.targetId] = id;
    }
    return moveMapper(idMap);
  }
  const found = uniqueReferences([
    ...moving.flatMap((host) =>
      findAssignedForeignReferences({ ...host, group: request.targetGroupPath ?? '' }, 'hosts', target, data, projects)),
    ...movingConfigs.flatMap((config) => findAssignedForeignReferences(config, 'groupConfigs', target, data, projects)),
  ]);
  // A3b (7.2, 3.13): an item removed in the target project (or its copy) is never shared again — «Снять ссылку» or no move.
  const removed = removedInProject(env, data, target, found.map((reference) => ({ kind: reference.targetKind, id: reference.targetId })));
  if (removed.length > 0 && (await askRemovedInProject(env, target, removed)) !== 'confirm') return null;
  const unlink = removed.map((item) => ({ kind: item.kind, id: item.id }));
  const references = found.filter((reference) =>
    !removed.some((item) => item.kind === reference.targetKind && item.id === reference.targetId));
  const items = references.map((reference) => dialogItem(env, data, reference.targetKind, reference.targetId));
  // A8 (live4-1): a host at the vault root has no group — it comes from the personal space.
  const from = spaceOfGroupPath(moving.length > 0 ? moving[0].group ?? '' : movingConfigs[0]?.path ?? '', projects);
  const { confirmed, other } = await confirmTwice(env, {
    kind: 'move',
    projectId: target,
    projectName: env.projectName(target),
    ...(from !== PERSONAL_SPACE_ID ? { fromProjectName: env.projectName(from) } : {}),
    hosts: moving.map((host) => host.label || host.hostname || host.id),
    ...(movingConfigs.length > 0 ? { groups: movingConfigs.map((config) => config.path) } : {}),
    items,
    step: 'first',
  }, items);
  if (!confirmed) return null;
  if (items.length === 0) return moveMapper(null, unlink);
  const idMap = await addItemsToProject(env, target, items.map((item) => ({ kind: item.kind, id: item.id })), other);
  if (!idMap) return null;
  return moveMapper(idMap, unlink);
}

/** `path` after its group `fromPath` became `toPath` (its subtree along), as VaultView commits it. */
const renamedGroupPath = (path: string | undefined, fromPath: string, toPath: string): string | undefined => {
  if (path === fromPath) return toPath;
  if (path?.startsWith(`${fromPath}/`)) return toPath + path.slice(fromPath.length);
  return path;
};

/** A mapper that changes only the hosts and settings whose (new) group lies in `space`. */
const onlyInSpace = (inTarget: MoveInTargetSpace, space: SpaceId, projects: readonly ProjectSpace[]): MoveInTargetSpace => Object.assign(
  (host: Host) => (spaceOfGroupPath(host.group ?? '', projects) === space ? inTarget(host) : host),
  { config: (config: GroupConfig) => (spaceOfGroupPath(config.path, projects) === space ? inTarget.config(config) : config) },
);

/**
 * A4 (3.2, 3.15 «Группа целиком»): why a rename or move of a group is
 * refused, or null. `checkProjectGroupMove` read for this device: a 3.2
 * conflict with another project's group always refuses; a group holding a
 * project's group may change its parent only when that project is Freedom
 * (its path stays as it is, 3.2; P4a: the project follows) — a new
 * project's group stays at the top level (№ 10).
 */
export function projectGroupMoveRefusal(
  fromPath: unknown,
  toPath: unknown,
  projects: readonly ProjectSpace[],
): Exclude<ReturnType<typeof checkProjectGroupMove>, { ok: true }> | null {
  const check = checkProjectGroupMove(fromPath, toPath, projects);
  if (check.ok === true) return null;
  if (check.reason !== 'projectGroupMoved') return check;
  const from = normalizeTeamGroupPath(fromPath);
  const moved = projects.filter((project) => isPathInTeamScope(normalizeTeamGroupPath(project.groupPath), from));
  return moved.some((project) => project.id !== FREEDOM_PROJECT_ID) ? check : null;
}

/**
 * 3.15 for a group renamed or re-parented (`fromPath` → `toPath`, its
 * subtree along; `groupConfigs`: the subtree's settings, paths before) — the
 * group editor, the tree's inline rename, the rename dialog and the sidebar
 * drag of VaultView:
 * - the group lands in another space (`groupMoveCrossesSpace`): `guardMove`
 *   for its whole subtree;
 * - it does not, but part of its subtree does — Freedom's group can be nested
 *   (its path stays as it is, 3.2), so «Lab» → «Infra» puts «Lab/Freedom»
 *   into «Infra/Freedom»: the window of that project for the hosts and
 *   settings landing there ("группа целиком", 3.15); the rest moves as it is;
 * - else as it is. A project's group, or a group that holds it, keeps the
 *   project's items: the project follows (P4a).
 */
export async function guardGroupPathChange(
  env: ProjectSpaceGuardEnvironment,
  request: { fromPath: string; toPath: string; hosts: readonly Host[]; groupConfigs?: readonly GroupConfig[] },
): Promise<MoveInTargetSpace | null> {
  const projects = env.projects();
  // A4 (3.2, carry-over of A2d): every project group at or under the moved group moves with it —
  // never onto, into or around another project's group; a new project's group (top level, № 10)
  // never under another group. Freedom's group keeps following its group anywhere personal (P4a).
  const groups = projectGroupMoveRefusal(request.fromPath, request.toPath, projects);
  if (groups) {
    await env.ask({
      kind: 'groupRefused',
      reason: groups.reason,
      projectName: env.projectName(groups.projectId),
      groupPath: groups.groupPath,
      newGroupPath: groups.newGroupPath,
      ...('otherProjectId' in groups ? { otherProjectName: env.projectName(groups.otherProjectId), otherGroupPath: groups.otherGroupPath } : {}),
    });
    return null;
  }
  if (groupMoveCrossesSpace(request.fromPath, request.toPath, projects)) {
    return guardMove(env, { hosts: request.hosts, groupConfigs: request.groupConfigs, targetGroupPath: request.toPath });
  }
  // The project a host or setting of the subtree lands in from another space (none: it stays in its space).
  const landsIn = (path: string | undefined): { space: SpaceId; path: string } | null => {
    const next = renamedGroupPath(path, request.fromPath, request.toPath) ?? '';
    const space = spaceOfGroupPath(next, projects);
    return space !== PERSONAL_SPACE_ID && space !== spaceOfGroupPath(path ?? '', projects) ? { space, path: next } : null;
  };
  const landing = new Map<SpaceId, { path: string; hosts: Host[]; groupConfigs: GroupConfig[] }>();
  const entry = (target: { space: SpaceId; path: string }) => {
    const found = landing.get(target.space) ?? { path: target.path, hosts: [], groupConfigs: [] };
    landing.set(target.space, found);
    return found;
  };
  for (const host of request.hosts) {
    const target = landsIn(host.group);
    if (target) entry(target).hosts.push(host);
  }
  for (const config of request.groupConfigs ?? []) {
    const target = teamGroupConfigHasSettings(config) ? landsIn(config.path) : null;
    if (target) entry(target).groupConfigs.push(config);
  }
  let mapper = moveMapper(null);
  for (const [space, items] of landing) {
    const inTarget = await guardMove(env, { hosts: items.hosts, groupConfigs: items.groupConfigs, targetGroupPath: items.path });
    if (!inTarget) return null;
    const previous = mapper;
    const inSpace = onlyInSpace(inTarget, space, projects);
    mapper = Object.assign((host: Host) => inSpace(previous(host)), { config: (config: GroupConfig) => inSpace.config(previous.config(config)) });
  }
  return mapper;
}

/**
 * 3.12 for the snippet editor: the project hosts that saving `saved` (an
 * on-connect script; `data.snippets` as they will be saved) would newly make
 * run a script of another space through its targets. The editor refuses
 * such a save; `previous`: the script as it is in the vault (its old
 * targets), absent for a new one.
 */
export function findForeignScriptTargets(
  data: TeamSyncLocalData,
  projects: readonly ProjectSpace[],
  saved: Snippet,
  previous: Snippet | undefined,
): Array<{ host: Host; space: SpaceId }> {
  if (!saved.id || !isScriptSnippet(saved) || saved.trigger !== 'onConnect' || saved.targetsAllHosts) return [];
  const before = new Map(data.hosts.map((host) => [host.id, host]));
  const prevTargetIds = previous?.targetsAllHosts ? [] : (previous?.targets ?? []);
  const out: Array<{ host: Host; space: SpaceId }> = [];
  for (const host of syncHostsForSnippetTargetChange(data.hosts, saved, prevTargetIds, data.snippets)) {
    const old = before.get(host.id);
    if (old === host) continue;
    const space = spaceOfGroupPath(host.group, projects);
    if (space === PERSONAL_SPACE_ID) continue;
    const references = findAssignedForeignReferences(host, 'hosts', space, data, projects, old ?? null);
    if (references.some((reference) => reference.targetKind === 'snippets' && reference.targetId === saved.id)) out.push({ host, space });
  }
  return out;
}

/** «Добавить в проект…» from the menu of a keychain card (7.1): the id in the project, or null. */
export async function guardAddFromMenu(
  env: ProjectSpaceGuardEnvironment,
  request: { projectId: string; kind: SpaceCopyKind; id: string },
): Promise<string | null> {
  return guardPick(env, { space: request.projectId as SpaceId, kind: request.kind, id: request.id });
}

/** The «+» of a project's section (7.1, 3.3.1): an item created in the project is listed at once. */
export async function listCreatedInProject(
  env: ProjectSpaceGuardEnvironment,
  request: { projectId: string; kind: ProjectCredentialKind; id: string },
): Promise<boolean> {
  // A project whose list is not in force yet (Freedom before migration_v1) shares by reference (1.0.0): nothing to list.
  const project = projectById(env.projects(), request.projectId as SpaceId);
  if (!project || project.listInForce === false) return true;
  if (env.addMembers(request.projectId, { [request.kind]: [request.id] })) return true;
  await env.ask({ kind: 'notice', reason: 'storageFull' });
  return false;
}

/**
 * The order of a picker for an item of `space` (7.2): the space's items
 * first, then the others grouped by their own space (in the order the
 * spaces first appear, each group in its given order); `foreignFrom`: the
 * index of the first other one, -1 when there is none or nothing is checked
 * (1.0.0). `spaces[i]`: the space of `items[i]` when it is another space's
 * (its divider «Личные — добавить в проект» / «Проект «X» — скопировать
 * сюда» names that space), null for the space's own items. 1.1.1 (k4): each
 * other item has its own space, not the first other item's.
 */
export function orderForSpace<T extends { id: string }>(
  data: TeamSyncLocalData,
  projects: readonly ProjectSpace[],
  space: SpaceId,
  kind: SpaceCopyKind,
  items: readonly T[],
): { items: T[]; foreignFrom: number; spaces: Array<SpaceId | null> } {
  const own = items.filter((item) => isItemOfSpace(data, projects, space, kind, item.id));
  if (own.length === items.length) return { items: [...items], foreignFrom: -1, spaces: items.map(() => null) };
  const groups = new Map<SpaceId, T[]>();
  for (const item of items) {
    if (own.includes(item)) continue;
    const itemSpace = spaceOfItem(data, projects, kind, item.id);
    const group = groups.get(itemSpace);
    if (group) group.push(item);
    else groups.set(itemSpace, [item]);
  }
  const ordered = [...own];
  const spaces: Array<SpaceId | null> = own.map(() => null);
  for (const [itemSpace, group] of groups) {
    ordered.push(...group);
    spaces.push(...group.map(() => itemSpace));
  }
  return { items: ordered, foreignFrom: own.length, spaces };
}

// ---------------------------------------------------------------------------
// A3b: removal in the project (3.13, 7.2, 7.3)
// ---------------------------------------------------------------------------

/**
 * One item of the window «Ключ удалён в проекте» (7.2), with the id it
 * stands for; `via`: the removed item it would bring along, when it is not
 * the item itself (the key of an identity, A3b fix r3).
 */
type RemovedTarget = { kind: SpaceCopyKind; id: string; label: string; at: number; byName?: string; via?: string };

type KnownRemoval = { at: number; byName?: string };

/**
 * The removals of the project `projectId` this device knows (`knownRemovals`):
 * `isRemoved` — the id, or the personal copy of one, has a removal
 * (`removedIdResolver`); `knownOf` — that removal. null: none known.
 */
function removalLookup(env: ProjectSpaceGuardEnvironment, projectId: SpaceId): {
  isRemoved: (kind: ProjectCredentialKind, id: string) => boolean;
  knownOf: (kind: ProjectCredentialKind, id: string) => KnownRemoval | undefined;
} | null {
  if (projectId === PERSONAL_SPACE_ID || !env.knownRemovals) return null;
  const known = env.knownRemovals(projectId);
  if (known.size === 0) return null;
  const ids: Record<ProjectCredentialKind, string[]> = { keys: [], identities: [], proxyProfiles: [] };
  for (const key of known.keys()) {
    const at = key.indexOf(':');
    const kind = key.slice(0, at) as ProjectCredentialKind;
    if (ids[kind]) ids[kind].push(key.slice(at + 1));
  }
  const origin = removedIdResolver(ids);
  return {
    isRemoved: (kind, id) => origin(kind, id) !== null,
    knownOf: (kind, id) => {
      const removed = origin(kind, id);
      return removed === null ? undefined : known.get(`${kind}:${removed}`);
    },
  };
}

/** The label of the removed item `hit` brings along, when it is not `target` itself (or its own copy). */
const viaOf = (
  data: TeamSyncLocalData,
  target: { kind: SpaceCopyKind; id: string },
  hit: RemovedPlanItem,
): { via?: string } => {
  if (hit.kind === target.kind && (hit.sourceId === target.id || hit.id === target.id)) return {};
  // The removed item when it is here (a personal one with its id), else the source that stands for it.
  const removedHere = hit.removedId !== undefined && ((data[hit.kind] ?? []) as Array<{ id?: string }>).some((item) => item?.id === hit.removedId);
  return { via: labelOfItem(data, hit.kind, removedHere ? hit.removedId as string : hit.sourceId).label };
};

/**
 * The items of `targets` removed in the project `projectId`, as the window
 * «Ключ удалён в проекте» names them: the item itself (or its personal
 * copy), or — a personal item or another project's — what «Добавить в
 * проект» would make or list for it that stands for a removed item: its
 * copy (the same id every time for the same version), the key or identity it
 * brings along, a personal item with a removed id it brings along (A3b fix
 * r3), the item a copy is of (`removedCopiesOfAdd`). Such a copy would be
 * removed again by the next round, its cascade along, without a word, or
 * share the removed secret under a new id (3.13 п. 5–7).
 */
function removedInProject(
  env: ProjectSpaceGuardEnvironment,
  data: TeamSyncLocalData,
  projectId: SpaceId,
  targets: ReadonlyArray<{ kind: SpaceCopyKind; id: string }>,
): RemovedTarget[] {
  const removals = removalLookup(env, projectId);
  if (!removals) return [];
  const projects = env.projects();
  const project = projectById(projects, projectId);
  const out: RemovedTarget[] = [];
  for (const target of targets) {
    if (target.kind === 'snippets') continue;
    let removal = removals.knownOf(target.kind, target.id);
    let via: { via?: string } = {};
    if (!removal && project) {
      const [hit] = removedCopiesOfAdd(data, project, { kind: target.kind, id: target.id }, projects, removals.isRemoved);
      if (hit) {
        removal = removals.knownOf(hit.kind, hit.removedId ?? hit.id);
        via = viaOf(data, target, hit);
      }
    }
    if (!removal) continue;
    out.push({
      kind: target.kind,
      id: target.id,
      label: labelOfItem(data, target.kind, target.id).label,
      at: removal.at,
      ...(removal.byName ? { byName: removal.byName } : {}),
      ...via,
    });
  }
  return out;
}

/**
 * The window «Ключ удалён в проекте» (7.2) for `items`: «Снять ссылку» → 'confirm'.
 * 1.1.1 (k5) `as`: «Экспорт ключа на хост» — 'exportOnly' before the upload ('confirm' only
 * exports), 'exported' after it (only «Понятно»).
 */
const askRemovedInProject = (env: ProjectSpaceGuardEnvironment, projectId: SpaceId, items: readonly RemovedTarget[], as?: RemovedAs) =>
  env.ask({
    kind: 'removedInProject',
    projectName: env.projectName(projectId),
    items: items.map(({ kind, label, at, byName, via }) => ({ kind, label, at, ...(byName ? { byName } : {}), ...(via ? { via } : {}) })),
    ...(as === 'exportOnly' ? { exportOnly: true } : as === 'exported' ? { exported: true } : {}),
  });

/** What «Удалить» of a key, identity or proxy profile ended with. */
export type ProjectDeletionOutcome =
  /** Not a project's item (or no list in force): the upstream deletion goes on. */
  | 'notProject'
  | 'deleted'
  | 'cancelled'
  /** Nothing was removed (a notice said why). */
  | 'failed';

/**
 * 3.13 п. 1–2, 7.3: «Удалить» of a key, identity or proxy profile the
 * project lists here. The window says what happens («Удалить у всех»);
 * then, in one change, personal items that use it switch to its personal
 * copy (3.7) and the project's items that use it lose the reference (the
 * cascade), and it leaves the vault. Only once that write landed is the
 * journal entry written (the hash of the removed version): a failed write
 * removes nothing for anyone. Its personal copy cannot be made here (an
 * unreadable secret): nothing is changed, with a notice.
 */
export async function guardDeleteFromProject(
  env: ProjectSpaceGuardEnvironment,
  request: { kind: ProjectCredentialKind; id: string },
): Promise<ProjectDeletionOutcome> {
  const projects = env.projects();
  if (!hasListInForce(projects) || !env.writeRemoval || !env.addRemovals) return 'notProject';
  const space = spaceOfCredentialHere(request.kind, request.id, projects);
  const project = projectById(projects, space);
  if (!project || project.listInForce === false) return 'notProject';
  const data = env.data();
  const { label } = labelOfItem(data, request.kind, request.id);
  const uses = findProjectItemUses(data, project, projects, request.kind, request.id);
  const answer = await env.ask({
    kind: 'deleteInProject',
    projectName: env.projectName(project.id),
    itemKind: request.kind,
    label,
    hosts: uses.hosts.map((host) => host.label),
  });
  if (answer !== 'confirm') return 'cancelled';
  const run = env.trackRemoval ?? (<T>(task: () => Promise<T>) => task());
  return run(async () => {
    const before = env.data();
    const item = ((before[request.kind] ?? []) as Array<{ id: string }>).find((entry) => entry.id === request.id);
    if (!item) {
      await env.ask({ kind: 'notice', reason: 'notFound', label });
      return 'failed' as const;
    }
    const result = removeProjectItems(before, project, projects, [request]);
    if (result.kept.length > 0 || result.removed.length === 0) {
      await env.ask({ kind: 'notice', reason: 'personalCopyUnreadable', label });
      return 'failed' as const;
    }
    // 3.13 п. 3: the undo of the cascade goes with the entry — an edit of a teammate that cancels the removal takes it back.
    const undo = cascadeUndoOf(before, result.data, result.unlinked);
    const entry = { ...removalEntryOf(request.kind, item, env.now?.() ?? Date.now()), ...(undo.length > 0 ? { unlinked: undo } : {}) };
    // The vault first (with its cascade); the journal only once it landed (п. 1).
    if (!(await env.writeRemoval!(before, result.data, request))) {
      await env.ask({ kind: 'notice', reason: 'storageFull', label });
      return 'failed' as const;
    }
    if (result.copies.length > 0) env.notifyPersonalCopy(label);
    if (!env.addRemovals!(project.id, [entry])) {
      // Removed here only: without the entry it comes back from the project file (P1-K), nobody loses it.
      await env.ask({ kind: 'notice', reason: 'journalFailed', label });
      return 'failed' as const;
    }
    return 'deleted' as const;
  });
}
