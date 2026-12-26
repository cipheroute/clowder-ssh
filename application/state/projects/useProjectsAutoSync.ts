/**
 * Background sync of every project in the main window (fork: Clowder
 * projects, docs/clowder/projects-design.md 5.2, 10.2 A1d).
 *
 * One runner (projectSyncRunner.ts) for all projects, in registry order;
 * Freedom keeps its 1.0.0 schedule (join check, 3 s after a change of its
 * slice, every 3 minutes). The cat button (`TEAM_SYNC_NOW_EVENT`) syncs one
 * project when the event names one, else every ready project in turn; its
 * flash shows the worst outcome, "not set up" only when no project is ready.
 * A2e (6.1 M5): the personal split runs in the runner's queue 3 s after a
 * change of this window's vault and after every round.
 * Fork (clowder server, B4): a server project goes by its own manager and is
 * checked every 60 s (no SSE yet).
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY, type ClowderProjectId } from '../../../domain/clowderProjects';
import type { TeamSyncApplyResult, TeamSyncLocalData } from '../../../domain/teamSync';
import {
  LOCAL_STORAGE_ADAPTER_CHANGED_EVENT,
  localStorageAdapter,
} from '../../../infrastructure/persistence/localStorageAdapter';
import {
  getTeamSyncConfigSnapshot,
  subscribeTeamSyncConfig,
} from '../../../infrastructure/services/teamSyncConfig';
import { reportTeamSyncState, TEAM_SYNC_NOW_EVENT } from '../teamSyncButton';
import { pickTeamProvider, type TeamSyncApplyContext } from '../teamSyncRound';
import { readProjectSpaceSnapshot, type ProjectSpaceSnapshot } from './projectSpaceState';
import { readProjectTeamSyncConfig } from './projectSyncChannels';
import { listProjectSyncIds, projectRoundManager, resolveProjectSyncChannel, runProjectSync } from './projectSyncEnvironment';
import {
  findLocalGitHubProjectRecord,
  getGitHubRepoManager,
  runWindowGitHubProjectSync,
} from './githubRepoManager';
import {
  createDataGenerationCounter,
  createProjectAutoSyncScheduler,
  createProjectSyncRunner,
  PROJECT_AUTO_SYNC_DEBOUNCE_MS,
  SERVER_PROJECT_CHECK_INTERVAL_MS,
  worstProjectSyncOutcome,
  type ProjectAutoSyncStatus,
} from './projectSyncRunner';
// Fork (clowder projects, A2b): the slice the runner watches is the project's list (3.19 P5-K).
import { missingProjectMembersKey, projectSliceHash } from './teamSliceRules';
// Fork (clowder projects, A2e, 6.1 M5): the personal split on every vault change and after every round.
import { runPersonalSplit } from './projectPersonalSplit';
// Fork (clowder projects, 3.22, 3.23; fix concurrency-0/-2): rounds and applies wait until this window shows the last vault writes.
import { createWindowVaultLag, subscribeWindowVaultLag, withWindowVaultLagCheck } from './vaultReplace';

/** Synthetic scheduler group marker for a personal GitHub vault (not tied to one host group). */
const GITHUB_PERSONAL_SCHEDULER_GROUP = '__clowder_github_personal__';

export function personalVaultLocalHash(localData: TeamSyncLocalData): string {
  return JSON.stringify({
    hosts: localData.hosts ?? [],
    keys: localData.keys ?? [],
    identities: localData.identities ?? [],
    proxyProfiles: localData.proxyProfiles ?? [],
    snippets: localData.snippets ?? [],
    customGroups: localData.customGroups ?? [],
    snippetPackages: localData.snippetPackages ?? [],
    groupConfigs: localData.groupConfigs ?? [],
    notes: localData.notes ?? [],
    noteGroups: localData.noteGroups ?? [],
    portForwardingRules: localData.portForwardingRules ?? [],
    knownHosts: localData.knownHosts ?? [],
    sftpBookmarks: localData.sftpBookmarks ?? [],
    aiRules: localData.aiRules ?? localData.settings?.ai ?? null,
  });
}

/** What the schedule reads of one project, without the window data. */
interface ProjectSyncInfo {
  id: string;
  providerReady: boolean;
  securityState: string;
  groupPath: string | null;
  joinDisabled: boolean;
  /** A2b: the project's space while its list is in force (null: Freedom before migration_v1). */
  space: Pick<ProjectSpaceSnapshot, 'project' | 'projects'> | null;
  /** Fork (clowder server, B4): a server project. */
  server?: true;
  /** Fork (clowder v2): a GitHub Private Repo project. */
  githubRepo?: true;
  /** Fork (clowder v2): personal GitHub vault mode (`clowder-personal-vault`). */
  isPersonal?: true;
}

function readProjectSyncInfo(id: string): ProjectSyncInfo | null {
  try {
    const channel = resolveProjectSyncChannel(id);
    if (channel.githubRepo) {
      const config = readProjectTeamSyncConfig(channel);
      return {
        id,
        providerReady: true,
        securityState: 'UNLOCKED',
        groupPath: config.groupPath,
        joinDisabled: config.joinDisabled,
        space: channel.githubRepo.isPersonal ? null : readProjectSpaceSnapshot(channel),
        githubRepo: true,
        ...(channel.githubRepo.isPersonal ? { isPersonal: true as const } : {}),
      };
    }
    const manager = projectRoundManager(channel); // Fork (clowder server, B4)
    const config = channel.isFreedom ? getTeamSyncConfigSnapshot() : readProjectTeamSyncConfig(channel);
    return {
      id,
      providerReady: Boolean(pickTeamProvider(manager)),
      securityState: manager.getState().securityState,
      groupPath: config.groupPath,
      joinDisabled: config.joinDisabled,
      space: readProjectSpaceSnapshot(channel),
      ...(channel.server ? { server: true as const } : {}),
    };
  } catch {
    // Not a usable project here (registry changed, unknown type).
    return null;
  }
}

/**
 * The projects in registry order, keyed with the stored registry: any change
 * of an entry (a manager may then be replaced) subscribes again.
 */
const readProjectIdsKey = (): string => JSON.stringify({
  ids: listProjectSyncIds(),
  registry: localStorageAdapter.readString(CLOWDER_PROJECTS_REGISTRY_STORAGE_KEY),
});

/** Registry or project config changed (this window or another one). */
function subscribeLocalStorageChanges(callback: () => void): () => void {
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

const readRequestedProjectId = (event: Event): string | null => {
  const projectId = (event as CustomEvent<{ projectId?: unknown } | null>).detail?.projectId;
  return typeof projectId === 'string' && projectId ? projectId : null;
};

export function useProjectsAutoSync(input: {
  enabled: boolean;
  localData: TeamSyncLocalData;
  onApplyTeamResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => void | Promise<void>;
}): void {
  const { enabled, localData, onApplyTeamResult } = input;

  // Projects in registry order (Freedom always).
  const idsKey = useSyncExternalStore(subscribeLocalStorageChanges, readProjectIdsKey, readProjectIdsKey);
  const projectIds = useMemo(() => (JSON.parse(idsKey) as { ids: string[] }).ids, [idsKey]);

  // What each project's schedule depends on: its manager and its config.
  const subscribeInfos = useMemo(() => (callback: () => void) => {
    const unsubscribers = [subscribeLocalStorageChanges(callback), subscribeTeamSyncConfig(callback)];
    let subscribedGitHub = false;
    for (const id of projectIds) {
      try {
        const channel = resolveProjectSyncChannel(id);
        if (channel.githubRepo) {
          if (!subscribedGitHub) {
            subscribedGitHub = true;
            unsubscribers.push(getGitHubRepoManager().subscribeToStateChanges(callback));
          }
          continue;
        }
        unsubscribers.push(projectRoundManager(channel).subscribeToStateChanges(callback));
      } catch {
        // Not a usable project here.
      }
    }
    return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
  }, [projectIds]);
  const readInfosKey = useMemo(
    () => () => JSON.stringify(projectIds.map(readProjectSyncInfo).filter(Boolean)),
    [projectIds],
  );
  const infosKey = useSyncExternalStore(subscribeInfos, readInfosKey, readInfosKey);

  const statuses = useMemo<ProjectAutoSyncStatus[]>(() => {
    const infos = JSON.parse(infosKey) as ProjectSyncInfo[];
    return infos.map((info) => {
      const schedulerGroupPath = info.isPersonal ? GITHUB_PERSONAL_SCHEDULER_GROUP : info.groupPath;
      const localHash = info.isPersonal
        ? personalVaultLocalHash(localData)
        : info.groupPath
          ? projectSliceHash(localData, info.groupPath, info.space)
          : null;
      return {
        id: info.id,
        active: enabled && info.providerReady && info.securityState !== 'NO_KEY',
        groupPath: schedulerGroupPath,
        joinDisabled: info.isPersonal ? false : info.joinDisabled,
        securityState: info.securityState,
        localHash,
        missingMembersKey: !info.isPersonal && info.groupPath ? missingProjectMembersKey(localData, info.space) : null,
        ...(info.server || info.githubRepo ? { periodMs: SERVER_PROJECT_CHECK_INTERVAL_MS } : {}),
      };
    });
  }, [enabled, infosKey, localData]);

  const localDataRef = useRef(localData);
  const applyRef = useRef(onApplyTeamResult);
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  useEffect(() => {
    applyRef.current = onApplyTeamResult;
  }, [onApplyTeamResult]);

  const [windowLag] = useState(() => createWindowVaultLag());
  const [machine] = useState(() => {
    const generation = createDataGenerationCounter();
    const runner = createProjectSyncRunner({
      listProjectIds: () => listProjectSyncIds(),
      generation,
      runRound: async (projectId, trigger, hooks) => {
        const githubProject = findLocalGitHubProjectRecord(projectId);
        if (githubProject) {
          const { runResult } = await runWindowGitHubProjectSync(projectId as ClowderProjectId, {
            trigger,
            project: githubProject,
            getLocalData: () => localDataRef.current,
            isLocalDataBehind: () => windowLag.isBehind(),
            applyResult: async (result, context) => {
              hooks.beforeApply();
              await applyRef.current(result, withWindowVaultLagCheck(context, windowLag));
              hooks.afterApply();
            },
          });
          return runResult;
        }
        return runProjectSync(projectId as ClowderProjectId, {
          trigger,
          getLocalData: () => localDataRef.current,
          isLocalDataBehind: () => windowLag.isBehind(),
          applyResult: async (result, context) => {
            hooks.beforeApply();
            await applyRef.current(result, withWindowVaultLagCheck(context, windowLag));
            hooks.afterApply();
          },
        });
      },
      onRoundError: (_projectId, trigger, error) => {
        console.error(trigger === 'auto' ? '[TeamSync] Auto sync failed:' : '[TeamSync] Toolbar sync failed:', error);
      },
      runPersonalSplit: (hooks) => runPersonalSplit({
        getLocalData: () => localDataRef.current,
        applyResult: async (result, context) => {
          hooks.beforeApply();
          await applyRef.current(result, withWindowVaultLagCheck(context, windowLag));
          hooks.afterApply();
        },
      }),
    });
    const scheduler = createProjectAutoSyncScheduler({
      request: (projectId) => {
        void runner.request([projectId], 'auto');
      },
    });
    return { generation, runner, scheduler };
  });

  // The window's data generation: every new vault data object of this window.
  useEffect(() => {
    localDataRef.current = localData;
    windowLag.note(localData);
    machine.generation.bump();
  }, [localData, machine, windowLag]);
  useEffect(() => subscribeWindowVaultLag(windowLag), [windowLag]);

  useEffect(() => {
    machine.scheduler.update(statuses);
  }, [machine, statuses]);

  // A2e (6.1 M5, 3.7): 3 s after the vault changed, the personal split (in the runner's queue).
  useEffect(() => {
    if (!enabled) return undefined;
    const timer = setTimeout(() => {
      void machine.runner.requestPersonalSplit();
    }, PROJECT_AUTO_SYNC_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [enabled, localData, machine]);

  useEffect(() => () => {
    machine.scheduler.dispose();
    machine.runner.dispose();
  }, [machine]);

  // Clowder (fork): the cat button asks for a manual round of one project
  // (the event names it) or of every ready project in turn.
  useEffect(() => {
    if (!enabled) return undefined;
    let running = false;
    const onSyncNow = async (event: Event) => {
      if (running) return;
      const requested = readRequestedProjectId(event);
      const ready = statusesRef.current.filter((status) =>
        (!requested || status.id === requested) && status.active && status.securityState !== 'LOCKED');
      if (ready.length === 0) {
        reportTeamSyncState({ phase: 'notReady' });
        return;
      }
      running = true;
      reportTeamSyncState({ phase: 'syncing' });
      try {
        const outcomes = await machine.runner.request(ready.map((status) => status.id), 'manual');
        reportTeamSyncState(worstProjectSyncOutcome(outcomes));
      } finally {
        running = false;
      }
    };
    window.addEventListener(TEAM_SYNC_NOW_EVENT, onSyncNow);
    return () => window.removeEventListener(TEAM_SYNC_NOW_EVENT, onSyncNow);
  }, [enabled, machine]);
}
