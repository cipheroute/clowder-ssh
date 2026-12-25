/**
 * The page of a `p…` project (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.4, 10.2 A4): the state and actions of
 * `useTeamSync` (useTeamSync.ts, Freedom's 1.0.0 page) for any project
 * channel, on the project's own keys, manager and round.
 *
 * Freedom keeps its own `useTeamSync` (its 1.0.0 config cache, listeners
 * and `changeFreedomGroup`); this hook is for the projects created or
 * joined here. Mounted with `key={projectId}`: the project of a mounted
 * page never changes.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ClowderProjectId } from '../../../domain/clowderProjects';
import { isProviderReadyForSync } from '../../../domain/sync';
import {
  isTeamSyncAgreementConfirmed,
  listTeamOutOfScopeReferences,
  readTeamGroupPathFromPayload,
  teamSyncAgreementFor,
  type TeamSyncLocalData,
} from '../../../domain/teamSync';
import { getCloudSyncManager } from '../../../infrastructure/services/CloudSyncManager';
import { pickTeamProvider, TEAM_PROVIDER_ORDER, type TeamSyncRunResult } from '../teamSyncRound';
import { useCloudSync } from '../useCloudSync';
import type { TeamSyncHook } from '../useTeamSync';
import { runProjectKeyRotationPush, runProjectSync, resolveProjectSyncChannel } from './projectSyncEnvironment';
import { MANUAL_STALE_DATA_ATTEMPTS, PROJECT_STALE_DATA_RETRY_MS } from './projectSyncRunner';
import { projectTeamSyncStateFor } from './projectTeamSyncState';
import { useProjectConfig } from './useProjectsList';

const isStaleDataError = (error: unknown): boolean =>
  Boolean(error) && typeof error === 'object' && (error as { reason?: unknown }).reason === 'staleData';

/** A manual round whose apply found the vault changed meanwhile runs again after 3 s (3.23), as Freedom's. */
async function retryManualOnStaleData(run: () => Promise<TeamSyncRunResult>, onRetry?: () => void): Promise<TeamSyncRunResult> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!isStaleDataError(error) || attempt >= MANUAL_STALE_DATA_ATTEMPTS) throw error;
      onRetry?.();
      await new Promise((resolve) => setTimeout(resolve, PROJECT_STALE_DATA_RETRY_MS));
    }
  }
}

/**
 * Fork (clowder server, B4): what every project's page has besides its
 * transport — the config, the group, joining from the project, the manual
 * round (a server project's too: it has no cloud hook).
 */
function useProjectRoundBasics(
  projectId: ClowderProjectId,
  localData?: Pick<TeamSyncLocalData, 'hosts' | 'groupConfigs'>,
) {
  const channel = useMemo(() => resolveProjectSyncChannel(projectId), [projectId]);
  const state = useMemo(() => projectTeamSyncStateFor(channel), [channel]);
  const config = useProjectConfig(projectId);
  const outOfScopeReferences = useMemo(
    () => (localData && config.groupPath ? listTeamOutOfScopeReferences(localData, config.groupPath) : []),
    [config.groupPath, localData],
  );
  const setGroupPath = useCallback((groupPath: string | null) => state.setGroupPath(groupPath), [state]);
  const enableJoin = useCallback(() => (state.enableJoin ? state.enableJoin() : state.setGroupPath(null)), [state]);
  const switchToTeamFileGroup = useCallback(
    (groupPath: string) => (state.switchToFileGroup ? state.switchToFileGroup(groupPath) : state.setGroupPath(groupPath)),
    [state],
  );
  const syncNow = useCallback<TeamSyncHook['syncNow']>(
    (getLocalData, applyResult, options) => retryManualOnStaleData(() => runProjectSync(projectId, {
      trigger: 'manual',
      getLocalData,
      applyResult,
      ...(options?.overrideShrink ? { overrideShrink: true } : {}),
      ...(options?.teamCopies ? { teamCopies: options.teamCopies } : {}),
      ...(options?.teamMerge ? { teamMerge: options.teamMerge } : {}),
      ...(options?.teamReplace ? { teamReplace: options.teamReplace } : {}),
      ...(options?.teamTake ? { teamTake: options.teamTake } : {}),
      ...(options?.teamForeign ? { teamForeign: options.teamForeign } : {}),
      ...(options?.teamKeepCollisions ? { teamKeepCollisions: options.teamKeepCollisions } : {}),
      ...(options?.teamOtherDevice ? { teamOtherDevice: options.teamOtherDevice } : {}),
      ...(options?.teamSplitCopies ? { teamSplitCopies: options.teamSplitCopies } : {}),
      ...(options?.isLocalDataBehind ? { isLocalDataBehind: options.isLocalDataBehind } : {}),
    }), options?.onStaleDataRetry),
    [projectId],
  );
  return { state, config, outOfScopeReferences, setGroupPath, enableJoin, switchToTeamFileGroup, syncNow };
}

/** Fork (clowder server, B4): the page of a server project — the same, on its server (no cloud, no key). */
export function useServerProjectTeamSync(
  projectId: ClowderProjectId,
  localData?: Pick<TeamSyncLocalData, 'hosts' | 'groupConfigs'>,
): Pick<TeamSyncHook, 'config' | 'groupPath' | 'setGroupPath' | 'enableJoin' | 'switchToTeamFileGroup' | 'outOfScopeReferences' | 'syncNow'> {
  const { config, outOfScopeReferences, setGroupPath, enableJoin, switchToTeamFileGroup, syncNow } = useProjectRoundBasics(projectId, localData);
  return { config, groupPath: config.groupPath, setGroupPath, enableJoin, switchToTeamFileGroup, outOfScopeReferences, syncNow };
}

/** The state and actions of a `p…` project's page (the `TeamSyncHook` of useTeamSync.ts). */
export function useProjectTeamSync(
  projectId: ClowderProjectId,
  localData?: Pick<TeamSyncLocalData, 'hosts' | 'groupConfigs'>,
): TeamSyncHook {
  const { state, config, outOfScopeReferences, setGroupPath, enableJoin, switchToTeamFileGroup, syncNow } = useProjectRoundBasics(projectId, localData);
  const sync = useCloudSync(projectId);
  // The group of the project file as last seen here (its stored base).
  const [teamFileGroupPath, setTeamFileGroupPath] = useState<string | null>(null);
  const provider = TEAM_PROVIDER_ORDER.find((id) => isProviderReadyForSync(sync.providers[id] as never));
  const lastSync = provider ? sync.providers[provider]?.lastSync : undefined;
  useEffect(() => {
    let cancelled = false;
    const manager = getCloudSyncManager(projectId);
    const picked = pickTeamProvider(manager);
    if (!picked || sync.securityState !== 'UNLOCKED') {
      setTeamFileGroupPath(null);
      return undefined;
    }
    manager.loadSyncBase(picked)
      .then((base) => {
        if (!cancelled) setTeamFileGroupPath(readTeamGroupPathFromPayload(base));
      })
      .catch(() => {
        if (!cancelled) setTeamFileGroupPath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, sync.securityState, provider, lastSync]);
  const rotateKeyPush = useCallback<TeamSyncHook['rotateKeyPush']>(
    (getLocalData, applyResult, isLocalDataBehind) => runProjectKeyRotationPush(projectId, {
      getLocalData,
      applyResult,
      ...(isLocalDataBehind ? { isLocalDataBehind } : {}),
    }),
    [projectId],
  );
  const groupShared = isTeamSyncAgreementConfirmed(teamSyncAgreementFor(state.readAgreement(), config.groupPath));
  return {
    config,
    groupPath: config.groupPath,
    setGroupPath,
    enableJoin,
    switchToTeamFileGroup,
    sync,
    outOfScopeReferences,
    teamFileGroupPath,
    groupShared,
    syncNow,
    rotateKeyPush,
  };
}
