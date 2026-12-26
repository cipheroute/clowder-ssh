/**
 * The projects of the «Проекты» tab (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.4, 10.2 A4): the bucket projects of the
 * registry in its order, and the config of one project, both live (this
 * window's writes and the other windows').
 *
 * Freedom is listed when the registry has it, and also before M0 (no
 * `team` entry yet and not left): its 1.0.0 page is where it is set up.
 * After «Покинуть проект» (`left: ['team']`) it is not listed.
 * Fork (clowder server, B4): the server projects of the registry are listed
 * in its order too (type `server`, no file).
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  FREEDOM_DEFAULT_PROJECT_NAME,
  FREEDOM_PROJECT_FILE_NAME,
  FREEDOM_PROJECT_ID,
  hasClowderProjectEntry,
  isClowderProjectLeft,
  listClowderSyncProjects,
  type ClowderProjectId,
  type ClowderServerProject,
  type ClowderServerProjectLink,
  type ClowderProjectsRegistry,
} from '../../../domain/clowderProjects';
import { LOCAL_STORAGE_ADAPTER_CHANGED_EVENT } from '../../../infrastructure/persistence/localStorageAdapter';
import type { TeamSyncConfig } from '../../../infrastructure/services/teamSyncConfig';
import { readProjectNames } from './projectSpaceState';
import { readLocalClowderProjectsRegistry, readProjectTeamSyncConfig } from './projectSyncChannels';
import { resolveProjectSyncChannel } from './projectSyncEnvironment';

/** One card of the list. */
export interface ProjectListEntry {
  id: ClowderProjectId;
  name: string;
  /** '' for server and GitHub repo projects. */
  fileName: string;
  /** «Облако (бакет)», «Сервер Clowder» (fork B4), or «GitHub Private Repo» (fork v2). */
  type: 'bucket' | 'server' | 'github_repo';
  /** Fork (clowder server, B4): where a server project lives. */
  server?: ClowderServerProjectLink;
  /** Fork (clowder v2): true when this GitHub entry is 1-click personal vault sync. */
  isPersonal?: boolean;
  isFreedom: boolean;
  /** False: Freedom before M0 (no registry entry yet). */
  inRegistry: boolean;
}

/** The cards of the tab for `registry` (null: missing or unreadable — Freedom alone, as 1.0.0). */
export function listProjectsForTab(registry: ClowderProjectsRegistry | null): ProjectListEntry[] {
  let names: Record<string, string> = {};
  try {
    names = readProjectNames(registry);
  } catch {
    names = {};
  }
  const entries: ProjectListEntry[] = listClowderSyncProjects(registry).map((project) => {
    if (project.type === 'server') {
      return {
        id: project.id,
        name: names[project.id] ?? project.name ?? project.id,
        fileName: '',
        type: 'server' as const,
        server: { ...(project as ClowderServerProject).server },
        isFreedom: false,
        inRegistry: true,
      };
    }
    if (project.type === 'github_repo') {
      return {
        id: project.id,
        name: names[project.id] ?? project.name ?? project.id,
        fileName: '',
        type: 'github_repo' as const,
        ...(project.isPersonal ? { isPersonal: true } : {}),
        isFreedom: false,
        inRegistry: true,
      };
    }
    return {
      id: project.id,
      name: names[project.id] ?? project.name ?? project.id,
      fileName: String(project.fileName),
      type: 'bucket' as const,
      isFreedom: project.id === FREEDOM_PROJECT_ID,
      inRegistry: true,
    };
  });
  if (!hasClowderProjectEntry(registry, FREEDOM_PROJECT_ID) && !isClowderProjectLeft(registry, FREEDOM_PROJECT_ID)) {
    const name = names[FREEDOM_PROJECT_ID];
    entries.unshift({
      id: FREEDOM_PROJECT_ID,
      name: name && name !== FREEDOM_PROJECT_ID ? name : FREEDOM_DEFAULT_PROJECT_NAME,
      fileName: FREEDOM_PROJECT_FILE_NAME,
      type: 'bucket',
      isFreedom: true,
      inRegistry: false,
    });
  }
  return entries;
}

/** One card, read now (a project just created here, before the list's next change event). */
export function findProjectForTab(projectId: string): ProjectListEntry | null {
  return listProjectsForTab(readLocalClowderProjectsRegistry()).find((entry) => entry.id === projectId) ?? null;
}

const subscribeStorage = (listener: () => void) => {
  window.addEventListener('storage', listener);
  window.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener('storage', listener);
    window.removeEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, listener);
  };
};

const readListSnapshot = (): string => JSON.stringify(listProjectsForTab(readLocalClowderProjectsRegistry()));

/** The cards of the tab, live. */
export function useProjectsList(): ProjectListEntry[] {
  const raw = useSyncExternalStore(subscribeStorage, readListSnapshot, readListSnapshot);
  return useMemo(() => JSON.parse(raw) as ProjectListEntry[], [raw]);
}

const NO_CONFIG: TeamSyncConfig = { groupPath: null, joinDisabled: false };

/** The config of `projectId` (its own key; Freedom's 1.0.0 key), live. Unknown here: no group. */
export function useProjectConfig(projectId: ClowderProjectId): TeamSyncConfig {
  const read = useCallback(() => {
    try {
      return JSON.stringify(readProjectTeamSyncConfig(resolveProjectSyncChannel(projectId)));
    } catch {
      return JSON.stringify(NO_CONFIG);
    }
  }, [projectId]);
  const raw = useSyncExternalStore(subscribeStorage, read, read);
  return useMemo(() => JSON.parse(raw) as TeamSyncConfig, [raw]);
}

/** A project the restore window names (A8): it has a group, so a restore resets its agreement. */
export interface ProjectRestoreNoteEntry {
  id: ClowderProjectId;
  name: string;
  groupPath: string;
}

/**
 * A8 (5.2, P4f): every project here with a group, in the order of the list. A
 * restore voids the agreement of each of them (`voidAllProjectAgreementsForRestore`),
 * so the restore window names them all, not only Freedom.
 */
export function listProjectsForRestoreNote(registry: ClowderProjectsRegistry | null): ProjectRestoreNoteEntry[] {
  return listProjectsForTab(registry).flatMap((entry) => {
    if (entry.isPersonal) return [];
    let groupPath: string | null = null;
    try {
      groupPath = readProjectTeamSyncConfig(resolveProjectSyncChannel(entry.id)).groupPath;
    } catch {
      groupPath = null;
    }
    return groupPath ? [{ id: entry.id, name: entry.name, groupPath }] : [];
  });
}

const readRestoreNoteSnapshot = (): string => JSON.stringify(listProjectsForRestoreNote(readLocalClowderProjectsRegistry()));

/** The projects the restore window names, live. */
export function useProjectsForRestoreNote(): ProjectRestoreNoteEntry[] {
  const raw = useSyncExternalStore(subscribeStorage, readRestoreNoteSnapshot, readRestoreNoteSnapshot);
  return useMemo(() => JSON.parse(raw) as ProjectRestoreNoteEntry[], [raw]);
}
