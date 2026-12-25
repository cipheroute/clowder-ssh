/**
 * Team group sync (fork: Clowder team sync).
 *
 * The team pipeline is a second CloudSyncManager ('team') that syncs one
 * host group (plus the keys, identities, proxy profiles and scripts its hosts
 * reference) to a separate cloud target with a separate master key. This
 * module wires the renderer side to the real environment:
 *
 * - `runTeamSync` — one team sync round (decision logic: teamSyncRound.ts).
 * - `useTeamAutoSync` — the background runner mounted by AppSideEffects.
 * - `useTeamSync` — state and actions for the settings UI.
 *
 * The personal pipeline (useAutoSync / useCloudSync()) is not involved.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FREEDOM_PROJECT_ID } from '../../domain/clowderProjects';
import { isProviderReadyForSync } from '../../domain/sync';
import {
  isTeamSyncAgreementConfirmed,
  listTeamOutOfScopeReferences,
  readTeamGroupPathFromPayload,
  teamSyncAgreementFor,
  type TeamOutOfScopeReference,
  type TeamSyncApplyResult,
  type TeamSyncLocalData,
} from '../../domain/teamSync';
import { getCloudSyncManager, type CloudSyncManager } from '../../infrastructure/services/CloudSyncManager';
import {
  enableTeamSyncJoin,
  readTeamSyncAgreement,
  setTeamSyncGroupPath,
  switchTeamSyncGroupToTeamFile,
  type TeamSyncConfig,
} from '../../infrastructure/services/teamSyncConfig';
import {
  pickTeamProvider,
  TEAM_PROVIDER_ORDER,
  type TeamCopiesResolution,
  type TeamSyncApplyContext,
  type TeamSyncRunOptions,
  type TeamSyncRunResult,
} from './teamSyncRound';
import { useCloudSync, type CloudSyncHook } from './useCloudSync';
import { useTeamSyncConfig } from './useTeamSyncConfig';
// Fork (clowder projects): one environment and runner for every project
// (projects-design.md 5.2); Freedom is the project `team`.
import { runProjectKeyRotationPush, runProjectSync } from './projects/projectSyncEnvironment';
import { MANUAL_STALE_DATA_ATTEMPTS, PROJECT_STALE_DATA_RETRY_MS } from './projects/projectSyncRunner';
// Fork (clowder projects, A2c, 6.1 № 50): «Не выбрана» erases Freedom's list and migration_v1.
import { changeFreedomGroup } from './projects/projectMigration';
import { useProjectsAutoSync } from './projects/useProjectsAutoSync';

export {
  getTeamPayloadHash,
  hasTeamPayloadData,
  TeamSyncShrinkBlockedError,
  TeamSyncSkippedError,
  type TeamCopiesResolution,
  type TeamJoinConflict,
  type TeamSyncRunOptions,
  type TeamSyncRunResult,
  type TeamSyncRunStatus,
  type TeamSyncSkipReason,
  type TeamSyncTrigger,
  type TeamUnreadableCredential,
} from './teamSyncRound';

const getTeamManager = (): CloudSyncManager => getCloudSyncManager('team');

/**
 * Run one team sync round. Rounds never overlap inside a window or across
 * windows (Web Lock); an auto round requested while one is running is
 * skipped, a manual one waits. Fork (clowder projects): the round of the
 * project `team` — the 1.0.0 environment, plus the vault replace check of
 * its applies (3.23).
 */
export function runTeamSync(options: TeamSyncRunOptions): Promise<TeamSyncRunResult> {
  return runProjectSync(FREEDOM_PROJECT_ID, options);
}

/** Re-upload the team slice with the new team key (see teamSyncRound.ts). */
export function runTeamKeyRotationPush(
  options: Omit<TeamSyncRunOptions, 'trigger'>,
): Promise<TeamSyncRunResult> {
  return runProjectKeyRotationPush(FREEDOM_PROJECT_ID, options);
}

const isStaleDataError = (error: unknown): boolean =>
  Boolean(error) && typeof error === 'object' && (error as { reason?: unknown }).reason === 'staleData';

/**
 * Fork (clowder projects, 3.23): a manual round whose apply found the vault
 * changed meanwhile ("Данные изменились во время синхронизации, повторяю")
 * runs again after 3 s, up to three attempts in all.
 */
async function retryManualOnStaleData(
  run: () => Promise<TeamSyncRunResult>,
  onRetry?: () => void,
): Promise<TeamSyncRunResult> {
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

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

export { useTeamSyncConfig };

/**
 * Background team auto-sync (mounted once, in the main window). Runs only
 * when the team provider is connected and either a team group is set or the
 * join flow may adopt one from the team file (not opted out). Fork (clowder
 * projects): one runner for every project, Freedom included, in registry
 * order (projects/useProjectsAutoSync.ts).
 */
export function useTeamAutoSync(input: {
  enabled: boolean;
  localData: TeamSyncLocalData;
  onApplyTeamResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => void | Promise<void>;
}): void {
  useProjectsAutoSync(input);
}

export interface TeamSyncHook {
  config: TeamSyncConfig;
  groupPath: string | null;
  /** Choose the team group; null is the explicit "Not selected" (opt-out). */
  setGroupPath: (groupPath: string | null) => TeamSyncConfig;
  /** Clear the opt-out so the next round joins from the team file. */
  enableJoin: () => TeamSyncConfig;
  /** "Switch to group X" after a group mismatch (the team file names X). */
  switchToTeamFileGroup: (groupPath: string) => TeamSyncConfig;
  /** Team manager state and actions (master key, providers, status). */
  sync: CloudSyncHook;
  /** References from team hosts to data that is not shared (UI warning). */
  outOfScopeReferences: TeamOutOfScopeReference[];
  /** The group the team file was for when this device last saw it (null: unknown). */
  teamFileGroupPath: string | null;
  /**
   * Something is agreed or confirmed with the team for the selected group
   * (read at render: a round that changes it also updates the last sync).
   */
  groupShared: boolean;
  /** Manual team sync with the caller's vault data and importers. */
  syncNow: (
    getLocalData: () => TeamSyncLocalData,
    applyResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => void | Promise<void>,
    options?: {
      overrideShrink?: boolean;
      teamCopies?: TeamCopiesResolution;
      /** "Merge into team" was confirmed for this group. */
      teamMerge?: { groupPath: string };
      /** "Share this group" (R6): replace the team file of the named group (fix8 V7-A1). */
      teamReplace?: { groupPath: string; replacesGroupPath: string };
      /** "Take the team version" was chosen for this group (fix6, R2). */
      teamTake?: { groupPath: string };
      /** Fork (clowder projects, A2d): «Добавить в проект» / «Снять ссылку» (3.6 п. 6). */
      teamForeign?: TeamSyncRunOptions['teamForeign'];
      /** Fork (clowder projects, A2d): «Взять версию проекта, мой — личной копией» (3.4a). */
      teamKeepCollisions?: { groupPath: string };
      /** Fork (clowder projects, A2e): the answer of the block 7.9 (3.22). */
      teamOtherDevice?: TeamSyncRunOptions['teamOtherDevice'];
      /** Fork (clowder projects, A4): «Отделить копию для «B»» (3.4). */
      teamSplitCopies?: TeamSyncRunOptions['teamSplitCopies'];
      /** Fork (clowder projects, 3.23): the vault changed under the apply; the round runs again. */
      onStaleDataRetry?: () => void;
      /** Fork (clowder projects, 3.22, 3.23): this window does not show the last vault write yet. */
      isLocalDataBehind?: () => boolean;
    },
  ) => Promise<TeamSyncRunResult>;
  /** Re-upload the team slice after this device rotated the team key. */
  rotateKeyPush: (
    getLocalData: () => TeamSyncLocalData,
    applyResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => void | Promise<void>,
    /** Fork (clowder projects, 3.22, 3.23): this window does not show the last vault write yet. */
    isLocalDataBehind?: () => boolean,
  ) => Promise<TeamSyncRunResult>;
}

/** Team sync state and actions for the settings UI. */
export function useTeamSync(
  localData?: Pick<TeamSyncLocalData, 'hosts' | 'groupConfigs'>,
): TeamSyncHook {
  const config = useTeamSyncConfig();
  const sync = useCloudSync('team');
  const outOfScopeReferences = useMemo(
    () => (localData && config.groupPath
      ? listTeamOutOfScopeReferences(localData, config.groupPath)
      : []),
    [config.groupPath, localData],
  );
  const setGroupPath = useCallback(
    (groupPath: string | null) => changeFreedomGroup(() => setTeamSyncGroupPath(groupPath)), // Fork (clowder projects, A2c)
    [],
  );
  // F2: the group of the team file as last seen here (the stored base), so
  // picking that group again is not mistaken for replacing the team file.
  const [teamFileGroupPath, setTeamFileGroupPath] = useState<string | null>(null);
  const teamProvider = TEAM_PROVIDER_ORDER.find((id) => isProviderReadyForSync(sync.providers[id] as never));
  const teamLastSync = teamProvider ? sync.providers[teamProvider]?.lastSync : undefined;
  useEffect(() => {
    let cancelled = false;
    const manager = getTeamManager();
    const provider = pickTeamProvider(manager);
    if (!provider || sync.securityState !== 'UNLOCKED') {
      setTeamFileGroupPath(null);
      return undefined;
    }
    manager.loadSyncBase(provider)
      .then((base) => {
        if (!cancelled) setTeamFileGroupPath(readTeamGroupPathFromPayload(base));
      })
      .catch(() => {
        if (!cancelled) setTeamFileGroupPath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sync.securityState, teamProvider, teamLastSync]);
  const enableJoin = useCallback(() => enableTeamSyncJoin(), []);
  const switchToTeamFileGroup = useCallback(
    (groupPath: string) => changeFreedomGroup(() => switchTeamSyncGroupToTeamFile(groupPath)), // Fork (clowder projects, A2c)
    [],
  );
  const syncNow = useCallback<TeamSyncHook['syncNow']>(
    (getLocalData, applyResult, options) => retryManualOnStaleData(() => runTeamSync({
      trigger: 'manual',
      getLocalData,
      applyResult,
      ...(options?.overrideShrink ? { overrideShrink: true } : {}),
      ...(options?.teamCopies ? { teamCopies: options.teamCopies } : {}),
      ...(options?.teamMerge ? { teamMerge: options.teamMerge } : {}),
      ...(options?.teamReplace ? { teamReplace: options.teamReplace } : {}),
      ...(options?.teamTake ? { teamTake: options.teamTake } : {}),
      ...(options?.teamForeign ? { teamForeign: options.teamForeign } : {}), // Fork (clowder projects, A2d)
      ...(options?.teamKeepCollisions ? { teamKeepCollisions: options.teamKeepCollisions } : {}),
      ...(options?.teamOtherDevice ? { teamOtherDevice: options.teamOtherDevice } : {}), // Fork (clowder projects, A2e)
      ...(options?.teamSplitCopies ? { teamSplitCopies: options.teamSplitCopies } : {}), // Fork (clowder projects, A4)
      ...(options?.isLocalDataBehind ? { isLocalDataBehind: options.isLocalDataBehind } : {}), // Fork (clowder projects, 3.22)
    }), options?.onStaleDataRetry),
    [],
  );
  const rotateKeyPush = useCallback<TeamSyncHook['rotateKeyPush']>(
    (getLocalData, applyResult, isLocalDataBehind) => runTeamKeyRotationPush({
      getLocalData,
      applyResult,
      ...(isLocalDataBehind ? { isLocalDataBehind } : {}), // Fork (clowder projects, 3.22)
    }),
    [],
  );
  const groupShared = isTeamSyncAgreementConfirmed(teamSyncAgreementFor(readTeamSyncAgreement(), config.groupPath));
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
