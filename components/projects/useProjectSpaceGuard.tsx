/**
 * `useProjectSpaceGuard()` — the one interface hook of the key spaces (fork:
 * Clowder projects, docs/clowder/projects-design.md 7.1, 7.2, 3.15, 10.2
 * A2d, 10.3): the order of the pickers, the windows, the texts. The editors
 * call it instead of assigning or saving directly; the policy lives in
 * `application/state/projects/projectSpaceGuard.ts` and the domain.
 *
 * It reads this window's vault from the vault store and writes through the
 * store's actions, so upstream editors need no new props. Without any
 * project list in force it is a pass-through (1.0.0).
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import {
  getVaultSnapshot,
  getVaultSnapshotActions,
  subscribeVaultSnapshot,
  useVaultSnapshotField,
} from '../../application/state/vaultSnapshotStore';
import { keyReuseFilterFor } from '../../application/state/projects/projectKeyReuse';
import {
  guardAddFromMenu,
  guardDeleteFromProject,
  guardGroupPathChange,
  guardMove,
  guardPick,
  guardSave,
  pickAfterUpload, // Fork (clowder projects, 1.1.1 k5)
  preparePick, // Fork (clowder projects, 1.1.1 k5)
  findForeignScriptTargets,
  listCreatedInProject,
  orderForSpace,
  spaceOfEditedItem,
  type MoveInTargetSpace,
  type PendingProjectItem,
  type ProjectDeletionOutcome,
  type ProjectSpaceGuardEnvironment,
} from '../../application/state/projects/projectSpaceGuard';
// Fork (clowder projects, A3b, 3.13): the removal journal and the removals known here.
import {
  addProjectRemovals,
  isGoneFromStoredVault,
  readKnownProjectRemovals,
  trackProjectRemoval,
} from '../../application/state/projects/projectRemovals';
import { deleteVaultKey } from '../../application/defaultKeyPassphrases';
import {
  addProjectCopies,
  addProjectSpaceMembers,
  readProjectCopies,
  readProjectNames,
  readProjectSpaces,
  subscribeProjectSpaceWrites, // Fork (clowder projects, 1.1.1 k1)
} from '../../application/state/projects/projectSpaceState';
import {
  PERSONAL_SPACE_ID,
  spaceOfCredentialHere,
  spaceOfGroupPath,
  type ProjectCredentialKind,
  type ProjectSpace,
  type ReferenceSourceKind,
  type SpaceCopyKind,
  type SpaceId,
} from '../../domain/projectSpaces';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import type { GroupConfig, Host, Identity, Snippet, SSHKey } from '../../domain/models';
import type { TeamSyncLocalData } from '../../domain/teamSync';
import { toast } from '../ui/toast';
import { askProjectSpaceDialog } from './projectSpaceDialogStore';

/** Dispatched after this window changed a project's list (the hooks read the spaces again). */
export const PROJECT_SPACES_CHANGED_EVENT = 'clowder-project-spaces-changed';

const notifySpacesChanged = () => {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(PROJECT_SPACES_CHANGED_EVENT));
  }
};

/**
 * Calls `listener` when the spaces may have changed: this window's guard
 * listed items, another window wrote storage, or (1.1.1, k1) this window
 * wrote one of the keys the spaces are read from (`subscribeProjectSpaceWrites`).
 */
export function subscribeProjectSpaces(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  window.addEventListener(PROJECT_SPACES_CHANGED_EVENT, listener);
  window.addEventListener('storage', listener);
  const offWrites = subscribeProjectSpaceWrites(listener);
  return () => {
    window.removeEventListener?.(PROJECT_SPACES_CHANGED_EVENT, listener);
    window.removeEventListener?.('storage', listener);
    offWrites();
  };
}

/** Every project here, read again when a list changes (this window, another window). */
export function useProjectSpaces(): { projects: ProjectSpace[]; names: Record<string, string> } {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribeProjectSpaces(() => setVersion((value) => value + 1)), []);
  // The credentials or groups changing (a round listed items, a group was renamed) is a reason to read again too.
  const keys = useVaultSnapshotField('keys');
  const identities = useVaultSnapshotField('identities');
  const proxyProfiles = useVaultSnapshotField('proxyProfiles');
  const customGroups = useVaultSnapshotField('customGroups');
  return useMemo(() => {
    void [version, keys, identities, proxyProfiles, customGroups];
    return { projects: readProjectSpaces(), names: readProjectNames() };
  }, [version, keys, identities, proxyProfiles, customGroups]);
}

/** The vault of this window as the space functions read it. */
const vaultData = (): TeamSyncLocalData => {
  const snapshot = getVaultSnapshot();
  return {
    hosts: [...snapshot.hosts],
    keys: [...snapshot.keys],
    identities: [...snapshot.identities],
    proxyProfiles: [...snapshot.proxyProfiles],
    snippets: [...snapshot.snippets],
    customGroups: [...snapshot.customGroups],
    snippetPackages: [...snapshot.snippetPackages],
    groupConfigs: [...snapshot.groupConfigs],
  };
};

type Translate = (key: string, values?: Record<string, string | number>) => string;

/**
 * The guard's environment in this window. Writes go through the vault
 * store's actions; until the store publishes them, the written arrays are
 * read back from here (two copies made one after another never overwrite
 * each other).
 */
export function createWindowGuardEnvironment(t: Translate): ProjectSpaceGuardEnvironment {
  const overlay = new Map<keyof TeamSyncLocalData, { base: unknown; value: unknown }>();
  const snapshotField = (field: keyof TeamSyncLocalData): unknown => (getVaultSnapshot() as unknown as Record<string, unknown>)[field];
  const remember = (field: keyof TeamSyncLocalData, value: unknown) => overlay.set(field, { base: snapshotField(field), value });
  const data = (): TeamSyncLocalData => {
    const base = vaultData() as unknown as Record<string, unknown>;
    for (const [field, entry] of overlay) {
      if (snapshotField(field) === entry.base) base[field] = entry.value;
      else overlay.delete(field);
    }
    return base as unknown as TeamSyncLocalData;
  };
  const actions = () => getVaultSnapshotActions();
  return {
    data,
    projects: () => readProjectSpaces(),
    projectName: (projectId) => readProjectNames()[projectId] ?? projectId,
    ask: askProjectSpaceDialog,
    write: {
      keys: (next) => { remember('keys', next); void actions()?.updateKeys(next); },
      identities: (next) => { remember('identities', next); void actions()?.updateIdentities(next); },
      proxyProfiles: (next) => { remember('proxyProfiles', next); void actions()?.updateProxyProfiles(next); },
      snippets: (next) => { remember('snippets', next); void actions()?.updateSnippets(next); },
      snippetPackages: (next) => { remember('snippetPackages', next); void actions()?.updateSnippetPackages(next); },
    },
    addMembers: (projectId, add) => {
      const ok = addProjectSpaceMembers(projectId as ClowderProjectId, add);
      if (ok) notifySpacesChanged();
      return ok;
    },
    addCopies: (projectId, copies) => addProjectCopies(projectId as ClowderProjectId, copies),
    readCopies: (projectId) => readProjectCopies(projectId as ClowderProjectId),
    notifyPersonalCopy: (label) => toast.info(t('projects.space.personalCopy', { item: label })),
    // A3b (3.13, 7.2, 7.3).
    knownRemovals: (projectId) => {
      const uid = readProjectSpaces().find((project) => project.id === projectId)?.uid ?? projectId;
      return readKnownProjectRemovals(projectId as ClowderProjectId, uid as ClowderProjectId);
    },
    writeRemoval: (before, next, removed) => writeVaultRemoval(before, next, removed),
    addRemovals: (projectId, entries) => addProjectRemovals(projectId, entries),
    trackRemoval: (task) => trackProjectRemoval(task),
    now: () => Date.now(),
  };
}

/**
 * A3b (3.13 п. 1): the vault write of a removal in a project. The removed
 * item's collection (with the personal copies it gave) goes first, and only
 * once the stored vault no longer has the item do the collections of the
 * cascade follow (the project's hosts, group settings, identities and proxy
 * profiles that lose the reference). A write that does not land — the
 * removed item still stored, a cascade write that failed — puts back every
 * collection written from `before`: nothing is removed, and no cascade goes
 * out as an own change while the item comes back from the project file. A
 * key's remembered passphrase by path goes only after the removal landed
 * (as with any key removal, `deleteVaultKey`).
 */
export async function writeVaultRemoval(
  before: TeamSyncLocalData,
  next: TeamSyncLocalData,
  removed: { kind: ProjectCredentialKind; id: string },
): Promise<boolean> {
  const actions = getVaultSnapshotActions();
  if (!actions) return false;
  type Collection = 'keys' | 'identities' | 'proxyProfiles' | 'hosts' | 'groupConfigs';
  const writers: Record<Collection, (list: never[]) => unknown> = {
    keys: (list) => actions.updateKeys(list),
    identities: (list) => actions.updateIdentities(list),
    proxyProfiles: (list) => actions.updateProxyProfiles(list),
    hosts: (list) => actions.updateHosts(list),
    groupConfigs: (list) => actions.updateGroupConfigs(list),
  };
  const changed = (['keys', 'identities', 'proxyProfiles', 'hosts', 'groupConfigs'] as const)
    .filter((collection) => next[collection] !== before[collection] && Array.isArray(next[collection]));
  /** False: the write failed (an updater that says so: `'failed'`, or throws). */
  const write = async (collection: Collection): Promise<boolean> => {
    try {
      return (await Promise.resolve(writers[collection](next[collection] as never[]))) !== 'failed';
    } catch {
      return false;
    }
  };
  const putBack = async (collections: readonly Collection[]): Promise<false> => {
    for (const collection of collections) {
      try {
        await Promise.resolve(writers[collection]((before[collection] ?? []) as never[]));
      } catch {
        // The stored vault kept what it had: nothing more to do.
      }
    }
    return false;
  };
  const first: Collection = removed.kind;
  if (!changed.includes(first)) return false;
  if (!(await write(first)) || !isGoneFromStoredVault(removed.kind, removed.id)) return putBack([first]);
  const cascade = changed.filter((collection) => collection !== first);
  const results = await Promise.all(cascade.map(write));
  if (results.includes(false)) return putBack([first, ...cascade]);
  if (removed.kind === 'keys') {
    const removedKey = before.keys.find((key) => key.id === removed.id);
    if (removedKey) {
      // The key is gone: only its remembered passphrase by path is left to clear.
      let current: SSHKey[] = [...next.keys, removedKey];
      await deleteVaultKey({
        keyId: removed.id,
        getKeys: () => current,
        updateKeys: (keys) => {
          current = keys;
        },
      }).catch((error) => {
        console.error('[Clowder projects] Failed to clear a removed key\'s remembered passphrase.', error);
      });
    }
  }
  return true;
}

export interface ProjectSpaceGuard {
  /** Some project's list is in force here: the spaces apply. */
  enabled: boolean;
  projects: ProjectSpace[];
  projectName(id: string): string;
  /** The space of an edited host, group config, identity or proxy profile. */
  spaceOf(sourceKind: ReferenceSourceKind, item: { id?: string; group?: string; path?: string } | null | undefined): SpaceId;
  spaceOfPath(path: unknown): SpaceId;
  /** The space of a key, identity or proxy profile (by the lists in force). */
  spaceOfItem(kind: ProjectCredentialKind, id: string): SpaceId;
  /**
   * A picker's items in the order of 7.2: the space's own first, from
   * `foreignFrom` the others grouped by their space. `labels[i]`: the
   * divider text of `items[i]`, naming that item's own space (1.1.1 k4),
   * null for an own item; a heading goes where the label changes.
   */
  order<T extends { id: string }>(space: SpaceId, kind: SpaceCopyKind, items: readonly T[]): {
    items: T[];
    foreignFrom: number;
    labels: Array<string | null>;
  };
  /** 7.2: the id to assign for a picked item, or null (cancelled). */
  pick(request: { space: SpaceId; kind: SpaceCopyKind; id: string; forLabel?: string }): Promise<string | null>;
  /**
   * 3.6 п. 2: the item to save, or null: not saved. `pending`: an item the
   * editor made for it, counted as the project's (listed only after, 3.3.1).
   */
  save<I extends object>(request: {
    space: SpaceId; sourceKind: ReferenceSourceKind; item: I; before?: I | null; forLabel?: string; pending?: PendingProjectItem | null;
  }): Promise<I | null>;
  /** 3.15: the transform of the moved hosts (and group settings), or null: not moved (`pending` as for `save`). */
  move(request: {
    hosts: readonly Host[]; groupConfigs?: readonly GroupConfig[]; targetGroupPath: string | null; pending?: PendingProjectItem | null;
  }): Promise<MoveInTargetSpace | null>;
  /**
   * 3.15 / P4a for every path change of a group (the group editor's rename or new parent, the tree's inline
   * rename, the rename dialog, the sidebar drag): `move` only when the group lands in another space.
   */
  moveGroup(request: {
    fromPath: string; toPath: string; hosts: readonly Host[]; groupConfigs?: readonly GroupConfig[];
  }): Promise<MoveInTargetSpace | null>;
  /** «Добавить в проект…» of a keychain card. */
  addToProject(projectId: string, kind: SpaceCopyKind, id: string): Promise<string | null>;
  /** «+» of a project's section: the created item is listed. */
  listCreated(projectId: string, kind: ProjectCredentialKind, id: string): Promise<boolean>;
  /**
   * A3b (3.13, 7.3): «Удалить» of a key, identity or proxy profile. A
   * project's item: the window 7.3 and the removal for everyone;
   * `notProject`: the caller deletes it as upstream does.
   */
  deleteFromProject(kind: ProjectCredentialKind, id: string): Promise<ProjectDeletionOutcome>;
  /** 3.9: the keys a host of `space` may reuse. */
  reuseFilter(space: SpaceId): ((key: SSHKey) => boolean) | undefined;
  /**
   * 3.12, the snippet editor: true (and a notice) when saving `saved` would
   * make a project host run a script of another space through its targets.
   */
  refusesScriptTargets(saved: Snippet, nextSnippets: Snippet[]): boolean;
}

/** The guard of this window (see the module comment). */
export function useProjectSpaceGuard(): ProjectSpaceGuard {
  const { t } = useI18n();
  const { projects, names } = useProjectSpaces();
  const env = useMemo(() => createWindowGuardEnvironment(t as Translate), [t]);
  const enabled = projects.some((project) => project.listInForce !== false);
  const projectName = useCallback((id: string) => names[id] ?? id, [names]);
  return useMemo<ProjectSpaceGuard>(() => ({
    enabled,
    projects,
    projectName,
    spaceOf: (sourceKind, item) => spaceOfEditedItem(sourceKind, item, projects),
    spaceOfPath: (path) => spaceOfGroupPath(path, projects),
    spaceOfItem: (kind, id) => spaceOfCredentialHere(kind, id, projects),
    order: (space, kind, items) => {
      const ordered = orderForSpace(env.data(), projects, space, kind, items);
      // 1.1.1 (k4): each other item is labelled by its own space, not by the first other item's.
      const labelOf = (itemSpace: SpaceId | null) => itemSpace === null
        ? null
        : space === PERSONAL_SPACE_ID
          ? t('projects.space.divider.ofProject', { project: projectName(itemSpace) })
          : itemSpace !== PERSONAL_SPACE_ID
            ? t('projects.space.divider.project', { project: projectName(itemSpace) })
            : t('projects.space.divider.personal');
      return { items: ordered.items, foreignFrom: ordered.foreignFrom, labels: ordered.spaces.map(labelOf) };
    },
    pick: (request) => guardPick(env, request),
    save: (request) => guardSave(env, request),
    move: (request) => guardMove(env, request),
    moveGroup: (request) => guardGroupPathChange(env, request),
    addToProject: (projectId, kind, id) => guardAddFromMenu(env, { projectId, kind, id }),
    listCreated: (projectId, kind, id) => listCreatedInProject(env, { projectId, kind, id }),
    deleteFromProject: (kind, id) => guardDeleteFromProject(env, { kind, id }), // Fork (clowder projects, A3b)
    reuseFilter: (space) => keyReuseFilterFor(space, projects),
    refusesScriptTargets: (saved, nextSnippets) => {
      const data = env.data();
      const previous = data.snippets.find((snippet) => snippet.id === saved.id);
      const foreign = findForeignScriptTargets({ ...data, snippets: nextSnippets }, projects, saved, previous);
      if (foreign.length === 0) return false;
      toast.error(t('projects.space.scriptTargets.refused', {
        script: saved.label || saved.id,
        project: projectName(foreign[0].space),
        hosts: foreign.slice(0, 5).map(({ host }) => `«${host.label || host.hostname || host.id}»`).join(', '),
      }));
      return true;
    },
  }), [enabled, env, projectName, projects, t]);
}

/**
 * 3.6 п. 4 / 3.7: the key a connection form («Сохранить» of the re-login
 * form) saves into its host — the id to save, or null: connect without
 * saving. A project host and a key of another space: the window 7.2 with
 * «Добавить ключ в проект» or «Подключиться без сохранения»; a personal
 * host and a project's key: its personal copy, silently. Without a project
 * list in force: the key as it is (1.0.0).
 */
export async function guardConnectionSaveKey(
  t: Translate,
  host: Pick<Host, 'group' | 'label'>,
  keyId: string,
): Promise<string | null> {
  const env = createWindowGuardEnvironment(t);
  const projects = env.projects();
  if (!projects.some((project) => project.listInForce !== false)) return keyId;
  return guardPick(env, {
    space: spaceOfGroupPath(host.group, projects),
    kind: 'keys',
    id: keyId,
    forLabel: host.label,
    cancelAs: 'connectWithoutSave',
  });
}

/** 1.1.1 (k5): what «Экспорт ключа на хост» does, asked before the upload. */
export type ExportedKeyAssignment<I extends Host | Identity> =
  /** Nothing: no upload, nothing written. */
  | { outcome: 'cancel' }
  /** Upload the key, assign nothing. */
  | { outcome: 'exportOnly' }
  /** Upload the key, then `apply()`: the item to save with the key id to assign, or null: nothing assigned. */
  | { outcome: 'assign'; apply(): Promise<{ item: I; keyId: string } | null> };

/**
 * 1.1.1 (k2, k5; 3.6 / 7.2): «Экспорт ключа на хост» — the key it assigns to
 * the host (or to the identity the host logs in with) goes through the
 * guard, and its questions come before the public key is uploaded
 * (`preparePick`). A project host or identity and a key of another space:
 * the window 7.2 «Отмена» / «Только экспортировать, не назначать» /
 * «Добавить ключ в проект и назначить»; a personal one and a project's key:
 * its personal copy, silently (3.7). Nothing is written before the upload
 * succeeded: `apply()` runs after it, on the vault as it is then — the item
 * gone, or now in another space: nothing is assigned. Without a project list
 * in force: as upstream, unless a round brought one in force during the
 * upload (then asked after it).
 */
export async function prepareExportedKeyAssignment<I extends Host | Identity>(
  t: Translate,
  target: { kind: 'hosts' | 'identities'; item: I },
  keyId: string,
): Promise<ExportedKeyAssignment<I>> {
  const env = createWindowGuardEnvironment(t);
  const inForce = () => env.projects().some((project) => project.listInForce !== false);
  const spaceOfTarget = (item: I): SpaceId => (target.kind === 'hosts'
    ? spaceOfGroupPath((item as Host).group, env.projects())
    : spaceOfCredentialHere('identities', item.id, env.projects()));
  const pickIn = (space: SpaceId) => ({
    space,
    kind: 'keys' as const,
    id: keyId,
    forLabel: target.item.label || (target.item as Identity).username || (target.item as Host).hostname || target.item.id,
    cancelAs: 'exportWithoutAssign' as const,
  });
  /** After the upload: the key id `pick` gives, with the item as the vault has it then — while still in `space` (never brought back). */
  const assignAfter = async (space: SpaceId, pick: () => Promise<string | null>): Promise<{ item: I; keyId: string } | null> => {
    const latest = (): I | null => {
      const snapshot = getVaultSnapshot();
      const stored = (target.kind === 'hosts' ? snapshot.hosts : snapshot.identities) as readonly I[];
      const item = stored.find((entry) => entry.id === target.item.id);
      return item && spaceOfTarget(item) === space ? item : null;
    };
    if (!latest()) return null;
    const assigned = await pick();
    // Read again: a question asked after the upload may have been open while a round changed it.
    const item = latest();
    return assigned && item ? { item, keyId: assigned } : null;
  };
  if (!inForce()) {
    return {
      outcome: 'assign',
      apply: async () => {
        if (!inForce()) return { item: target.item, keyId };
        // A round brought a project list in force during the upload (Freedom's migration): asked now.
        const space = spaceOfTarget(target.item);
        return assignAfter(space, () => pickAfterUpload(env, pickIn(space)));
      },
    };
  }
  const space = spaceOfTarget(target.item);
  const prepared = await preparePick(env, pickIn(space));
  if (prepared.outcome !== 'assign') return prepared;
  return { outcome: 'assign', apply: () => assignAfter(space, prepared.apply) };
}

/**
 * The name of the project a host belongs to (by its group, also while the
 * project's list is not in force: its hosts are shared all the same), or
 * null: a personal host. For «Сохранить в хост проекта «X» — увидят
 * участники» (3.6 п. 4, No. 36).
 */
export function useProjectNameOfHost(hostId: string | null | undefined, active = true): string | null {
  // Subscribed only while asked (a terminal's re-login form, an open prompt): terminals do not re-render on vault changes.
  const live = active && Boolean(hostId);
  const subscribe = useCallback((listener: () => void) => {
    if (!live) return () => {};
    // 1.1.1 (k1): a project's group or list changing (a round, a project joined) is read too.
    const offVault = subscribeVaultSnapshot(listener);
    const offSpaces = subscribeProjectSpaces(listener);
    return () => {
      offVault();
      offSpaces();
    };
  }, [live]);
  const read = useCallback((): string | null => {
    if (!live) return null;
    const host = getVaultSnapshot().hosts.find((item) => item.id === hostId);
    if (!host) return null;
    const space = spaceOfGroupPath(host.group, readProjectSpaces());
    return space === PERSONAL_SPACE_ID ? null : readProjectNames()[space] ?? space;
  }, [hostId, live]);
  return useSyncExternalStore(subscribe, read, read);
}
