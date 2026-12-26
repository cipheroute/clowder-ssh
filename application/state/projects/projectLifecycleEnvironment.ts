/**
 * The project lifecycle bound to this window (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.17, 3.24, 7.5, 10.2 A4): the storage,
 * the registry, the personal and project clouds of this device, the probe
 * of the main process, the managers and the master key files.
 * See projectLifecycle.ts for the rules.
 */

import { FREEDOM_PROJECT_ID, listClowderBucketProjects, type ClowderProjectId } from '../../../domain/clowderProjects';
import { SYNC_CONSTANTS, type ProviderConnection, type SyncedFile } from '../../../domain/sync';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import { createAdapter } from '../../../infrastructure/services/adapters';
import { getCloudSyncManager, resetCloudSyncManager } from '../../../infrastructure/services/CloudSyncManager';
import { decryptPayload } from '../../../infrastructure/services/EncryptionService';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';
import { enableTeamSyncJoin, setTeamSyncGroupPath } from '../../../infrastructure/services/teamSyncConfig';
import { forgetProjectCloudSyncHook } from '../useCloudSync';
import { localClowderProjectsStorage } from './clowderProjectsStartup';
import { beginClowderLastRunFollow } from './clowderLastRunMark';
import { checkGroupForProject } from './projectGroupChecks';
import {
  checkProjectCloud,
  clearProjectIdbBlobs,
  knownCloudOf,
  PROJECT_MEMBER_NAME_MAX,
  projectMemberNameKey,
  type KnownCloud,
  type ProjectCloudCheck,
  type ProjectCloudInput,
  type ProjectLifecycleEnvironment,
  withProjectRoundLock,
} from './projectLifecycle';
import { readProjectNames } from './projectSpaceState';
import { readLocalClowderProjectsRegistry, resolveLocalSyncVaultChannel } from './projectSyncChannels';
import { projectTeamSyncStateFor } from './projectTeamSyncState';
import { resetServerProjectManager } from './serverProjectManager';
import { clearGitHubProjectMemoryState } from './githubRepoManager';

/** The ready clouds of a manager (by its providers), with the channel's file name. */
function cloudsOf(projectId: 'personal' | ClowderProjectId, fileName: string, name?: string): KnownCloud[] {
  try {
    const providers = getCloudSyncManager(projectId).getState().providers ?? {};
    return (Object.values(providers) as ProviderConnection[]).flatMap((connection) => {
      const known = knownCloudOf(connection, fileName);
      return known ? [{ ...known, ...(projectId !== 'personal' ? { projectId, ...(name ? { projectName: name } : {}) } : {}) }] : [];
    });
  } catch {
    return [];
  }
}

/** The ids of the projects whose clouds count here: the bucket projects of the registry and Freedom. */
function projectIdsHere(): ClowderProjectId[] {
  const ids = listClowderBucketProjects(readLocalClowderProjectsRegistry()).map((project) => project.id);
  if (!ids.includes(FREEDOM_PROJECT_ID)) ids.unshift(FREEDOM_PROJECT_ID);
  return ids;
}

/** The environment of this window. */
export function createWindowProjectLifecycleEnvironment(): ProjectLifecycleEnvironment {
  return {
    storage: globalThis.localStorage,
    registry: localClowderProjectsStorage,
    personalClouds: () => cloudsOf('personal', SYNC_CONSTANTS.SYNC_FILE_NAME),
    projectClouds: () => {
      const names = readProjectNames();
      return projectIdsHere().flatMap((id) => {
        try {
          return cloudsOf(id, resolveLocalSyncVaultChannel(id).remoteTarget.fileName, names[id]);
        } catch {
          return [];
        }
      });
    },
    checkGroup: (groupPath, options) => checkGroupForProject(groupPath, options),
    probe: async (input) => {
      const probe = netcattyBridge.get()?.clowderProbePersonalBucket;
      if (!probe) return { status: 'error', message: 'The probe is not available' };
      return probe(input);
    },
    fetchProjectFile: async (cloud: ProjectCloudInput, fileName: string): Promise<SyncedFile | null> => {
      const adapter = await createAdapter(cloud.provider, undefined, undefined, cloud.config, {
        remoteTarget: { fileName, gistDescription: '' },
      });
      return (await adapter.download()) as SyncedFile | null;
    },
    decryptProjectFile: (file, masterKey) => decryptPayload(file, masterKey),
    manager: (projectId) => getCloudSyncManager(projectId),
    resetManager: (projectId) => {
      resetCloudSyncManager(projectId);
      resetServerProjectManager(projectId); // Fork (clowder server, B4)
      forgetProjectCloudSyncHook(projectId);
      clearGitHubProjectMemoryState(projectId);
    },
    clearProjectIdbBlobs: (projectId) => clearProjectIdbBlobs(projectId),
    writeConfig: (projectId, groupPath) => {
      if (projectId === FREEDOM_PROJECT_ID) {
        if (groupPath) setTeamSyncGroupPath(groupPath);
        else enableTeamSyncJoin();
        return;
      }
      const channel = resolveLocalSyncVaultChannel(projectId);
      if (groupPath) {
        projectTeamSyncStateFor(channel).setGroupPath(groupPath);
        return;
      }
      // None yet, and not «Не выбрана»: the first round takes the group from the project file.
      if (!localStorageAdapter.write(channel.teamSyncConfigStorageKey as string, { groupPath: null, joinDisabled: false })) {
        throw new Error('Unable to persist the project sync configuration');
      }
    },
    resetFreedomAfterLeave: () => {
      setTeamSyncGroupPath(null);
    },
    // 3.17: leaving waits for a round that runs (any window); none starts meanwhile.
    withRoundLock: (task, onBusy) => withProjectRoundLock(task, onBusy),
    followLastRun: (task) => {
      const follow = beginClowderLastRunFollow();
      try {
        return task();
      } finally {
        follow();
      }
    },
    setSessionPassword: async (projectId, password) => {
      await netcattyBridge.get()?.cloudSyncSetSessionPassword?.(password, projectId);
    },
    clearSessionPassword: async (projectId) => {
      await netcattyBridge.get()?.cloudSyncClearSessionPassword?.(projectId);
    },
    now: () => Date.now(),
  };
}

/**
 * 3.24 for a cloud connected later on the page of a `p…` project (its
 * provider card): against the personal clouds and the other projects' clouds
 * here, with the probe — the same check as «Создать проект».
 */
export async function checkWindowProjectCloud(projectId: ClowderProjectId, cloud: ProjectCloudInput): Promise<ProjectCloudCheck> {
  const env = createWindowProjectLifecycleEnvironment();
  const fileName = resolveLocalSyncVaultChannel(projectId).remoteTarget.fileName;
  return checkProjectCloud({
    cloud,
    fileName,
    personal: env.personalClouds(),
    others: env.projectClouds().filter((other) => other.projectId !== projectId),
    probe: env.probe,
  });
}

/** «Ваше имя в проекте» as stored here ('' when none). */
export function readWindowProjectMemberName(projectId: ClowderProjectId): string {
  const value = localStorageAdapter.read<unknown>(projectMemberNameKey(projectId));
  return typeof value === 'string' ? value : '';
}

/**
 * Store «Ваше имя в проекте». False: not stored. Fork (clowder projects, 1.2
 * A6, WHO-4): an empty name is stored as such (not removed) — the next
 * upload then takes the name out of the project file; a missing key means
 * none was ever entered here (the file's name stays).
 */
export function writeWindowProjectMemberName(projectId: ClowderProjectId, name: string): boolean {
  const trimmed = name.trim().slice(0, PROJECT_MEMBER_NAME_MAX);
  return localStorageAdapter.write(projectMemberNameKey(projectId), trimmed);
}
