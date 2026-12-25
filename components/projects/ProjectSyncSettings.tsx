/**
 * The page of a `p…` project in Settings → Sync & Cloud → «Проекты» (fork:
 * Clowder projects, docs/clowder/projects-design.md 7.4, 10.2 A4).
 *
 * Freedom's page (components/cloud-sync/TeamSyncSettings.tsx, 1.0.0) for
 * one project created or joined here, on that project's own manager, keys,
 * config and round (`useProjectTeamSync`): the group, the master key, the
 * cloud (S3/B2 or WebDAV, stage A), the status, the questions N5/R6, 3.4
 * («Отделить копию»), 3.4a, 3.6 п. 6, 3.22, and at the bottom «Ваше имя в
 * проекте» and «Покинуть проект». Mounted with `key={projectId}`.
 *
 * Differences from Freedom's page, each a rule of the projects:
 * - the group list has only the top-level groups no other project takes,
 *   with its own group (3.2, № 10);
 * - a cloud connected on this page is checked as at «Создать проект»
 *   (3.24, with the probe) before it is stored;
 * - no notices of the move to projects (Freedom only, 6.1);
 * - its strings speak of the project, not of the team (A8, `withProjectWording`).
 */
import { Database, Server } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { formatProtectiveBackupFailureMessage } from '../../application/localVaultBackups';
import type { SyncableVaultData } from '../../application/syncPayload';
import { applyTeamSyncResult } from '../../application/state/teamSyncApply';
import { createWindowVaultLag, subscribeWindowVaultLag, withWindowVaultLagCheck } from '../../application/state/projects/vaultReplace';
import {
  finishTeamKeyChange,
  prepareTeamKeyChange,
  type TeamKeyChangeMode,
  type TeamSyncApplyContext,
  type TeamSyncRunOptions,
} from '../../application/state/teamSyncRound';
import {
  describeTeamGroupChangeConfirm,
  describeTeamSyncError,
  describeTeamSyncHeader,
  describeTeamSyncRunResult,
  describeTeamUnreadableCredentials,
  getTeamSyncDisabledReason,
  isTeamGroupPathPresent,
  isTeamRunErrorStale,
  listTeamGroupPaths,
  planTeamGroupChange,
  type TeamSyncErrorView,
  type TeamSyncMessage,
} from '../../application/state/teamSyncView';
import type { CloudSyncHook } from '../../application/state/useCloudSync';
import { useProjectTeamSync } from '../../application/state/projects/useProjectTeamSync';
import { checkGroupForProject, listGroupsForProject } from '../../application/state/projects/projectGroupChecks';
import type { ProjectCloudInput } from '../../application/state/projects/projectLifecycle';
import { checkWindowProjectCloud } from '../../application/state/projects/projectLifecycleEnvironment';
import { describeProjectCloudRefusal, describeProjectCloudWarnings, describeProjectGroupRefusal } from '../../application/state/projects/projectLifecycleView';
import { resolveProjectSyncChannel } from '../../application/state/projects/projectSyncEnvironment';
import { buildProjectSlicePayload } from '../../application/state/projects/teamSliceRules';
import {
  shownOtherDeviceMarks,
  useOtherDeviceSummary,
  type OtherDeviceProjectSummary,
} from '../../application/state/projects/projectOtherDevice';
import type { OtherDeviceAnswerAction } from '../../application/state/projects/projectOtherDeviceMarks';
import { isProjectRoundQuestionView, useProjectRoundQuestion } from '../../application/state/projects/projectRoundQuestion';
import {
  nextProjectRoundAnswerChain,
  withChainedRoundAnswers,
  type ProjectRoundAnswerChain,
} from '../../application/state/projects/projectRoundAnswers';
import { clowderProjectFileNameForUid, type ClowderProjectId } from '../../domain/clowderProjects';
import { findSyncPayloadEncryptedCredentialPaths } from '../../domain/credentials';
import { isProviderReadyForSync, type S3Config, type SyncPayload, type WebDAVConfig } from '../../domain/sync';
import { listTeamUnreadableCredentials, normalizeTeamGroupPath, type TeamSyncApplyResult } from '../../domain/teamSync';
import { SettingsSection } from '../settings/settings-ui';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { toast } from '../ui/toast';
import { GatekeeperScreen, ProviderCard, StatusDot } from '../cloud-sync/CloudSyncControls';
import { CloudSyncDialogs } from '../cloud-sync/CloudSyncDialogs';
import {
  formatTeamMessage,
  TeamB2SetupHint,
  TeamGroupPicker,
  TeamKeyCard,
  TeamSyncStatusCard,
} from '../cloud-sync/TeamSyncSections';
import { useCloudSyncConnectFlows } from '../cloud-sync/useCloudSyncConnectFlows';
import { OtherDeviceChangesCard } from './OtherDeviceChanges';
import { useProjectRemovalNoticeToasts } from './ProjectSpaceDialogs';
import { ProjectMembershipSection } from './ProjectMembershipSection';
import { ClowderTeamIcon } from '../icons/ClowderIcons';
import { withProjectWording } from './projectWording';

/** Stage A: a project's cloud is S3/B2 or WebDAV (№ 12). */
const PROJECT_PROVIDER_IDS = ['s3', 'webdav'] as const;
type ProjectProviderId = (typeof PROJECT_PROVIDER_IDS)[number];

const noop = () => {};
const rejectFullPayloadApply = async () => {
  throw new Error('Full vault payloads are never applied from a project channel');
};

/** The personal-only parts of CloudSyncDialogs stay closed for a project channel. */
const CLOSED_PERSONAL_DIALOGS = {
  showConflictModal: false,
  setShowConflictModal: noop,
  handleResolveConflict: async () => {},
  showHistoryModal: false,
  setShowHistoryModal: noop,
  historyError: null,
  historyLoading: false,
  historyPreview: null,
  setHistoryPreview: noop,
  historyPreviewLoading: false,
  historyRevisions: [],
  handlePreviewRevision: async () => {},
  handleRestoreRevision: async () => {},
  showClearLocalDialog: false,
  setShowClearLocalDialog: noop,
  showForcePushConfirm: false,
  setShowForcePushConfirm: noop,
  blockedFinding: null,
  setBlockedFinding: noop,
  onApplyPayload: rejectFullPayloadApply,
  onApplyConvergentPayload: rejectFullPayloadApply,
} satisfies Partial<React.ComponentProps<typeof CloudSyncDialogs>>;

export interface ProjectSyncSettingsProps {
  projectId: ClowderProjectId;
  projectName: string;
  vault: SyncableVaultData;
  importDataFromString: (data: string) => void | Promise<void>;
  onBuildLocalPayload: () => SyncPayload | Promise<SyncPayload>;
  vaultReady: boolean;
  /** Just created or joined here: one round as soon as it can run (the first upload, or the join). */
  syncOnOpen?: boolean;
  /** «Покинуть проект» done: back to the list. */
  onLeft: () => void;
  /** Optional mount slot for `ProjectSyncCategoriesPanel` (Clowder v2 selectable sync categories). */
  categoriesSection?: React.ReactNode;
}

export const ProjectSyncSettings: React.FC<ProjectSyncSettingsProps> = ({
  projectId,
  projectName,
  vault,
  importDataFromString,
  onBuildLocalPayload,
  vaultReady,
  syncOnOpen = false,
  onLeft,
  categoriesSection,
}) => {
  const { t: translate } = useI18n();
  // A8 (7.4): the page's team strings in project wording.
  const t = useMemo(() => withProjectWording(translate), [translate]);
  const project = useProjectTeamSync(projectId, vault);
  useProjectRemovalNoticeToasts();
  const {
    sync,
    config,
    groupPath,
    setGroupPath,
    enableJoin,
    switchToTeamFileGroup,
    outOfScopeReferences,
    teamFileGroupPath,
    groupShared,
    syncNow,
    rotateKeyPush,
  } = project;
  const joinDisabled = config.joinDisabled;

  // 3.24: a cloud connected on this page is checked as at «Создать проект», before it is stored.
  const guardedSync = useMemo<CloudSyncHook>(() => {
    const check = async (cloud: ProjectCloudInput) => {
      const result = await checkWindowProjectCloud(projectId, cloud);
      if (result.status !== 'ok') throw new Error(formatTeamMessage(t, describeProjectCloudRefusal(result)));
      for (const warning of describeProjectCloudWarnings(result.warnings)) toast.warning(formatTeamMessage(t, warning));
    };
    return {
      ...sync,
      connectS3: async (s3: S3Config) => {
        await check({ provider: 's3', config: s3 });
        await sync.connectS3(s3);
      },
      connectWebDAV: async (webdav: WebDAVConfig) => {
        await check({ provider: 'webdav', config: webdav });
        await sync.connectWebDAV(webdav);
      },
    };
  }, [projectId, sync, t]);
  const flows = useCloudSyncConnectFlows(guardedSync, t, { vaultId: projectId });

  // 3.2, № 10: the top-level groups no other project takes, and this project's own group.
  const groupPaths = useMemo(() => listGroupsForProject(listTeamGroupPaths(vault), projectId, groupPath), [groupPath, projectId, vault]);
  const groupMissing = Boolean(groupPath) && !isTeamGroupPathPresent(groupPath, groupPaths);
  const providerNames: Record<ProjectProviderId, string> = {
    webdav: t('cloudSync.provider.webdav'),
    s3: t('cloudSync.provider.s3'),
  };
  const connectedProvider = PROJECT_PROVIDER_IDS.find((id) => {
    const connection = sync.providers[id];
    return Boolean(connection) && isProviderReadyForSync(connection);
  });
  const connection = connectedProvider ? sync.providers[connectedProvider] : undefined;
  const projectFileExists = Boolean(connection) && (sync.remoteVersion > 0 || Boolean(connection?.lastSync));
  const hasKey = sync.securityState !== 'NO_KEY';
  const channelIdentity = useMemo(() => {
    try {
      const channel = resolveProjectSyncChannel(projectId);
      return {
        uid: channel.uid,
        fileName: channel.remoteTarget.fileName,
      };
    } catch {
      return {
        uid: projectId,
        fileName: clowderProjectFileNameForUid(projectId),
      };
    }
  }, [projectId]);

  const localDataRef = useRef(vault);
  const [windowLag] = useState(() => createWindowVaultLag());
  useEffect(() => {
    localDataRef.current = vault;
    windowLag.note(vault);
  }, [vault, windowLag]);
  useEffect(() => subscribeWindowVaultLag(windowLag), [windowLag]);
  const isLocalDataBehind = useCallback(() => windowLag.isBehind(), [windowLag]);

  const applyResult = useCallback(
    (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) =>
      applyTeamSyncResult(result, {
        buildPreApplyPayload: onBuildLocalPayload,
        importVaultData: importDataFromString,
        currentHosts: vault.hosts,
        translateProtectiveBackupFailure: (message) =>
          formatProtectiveBackupFailureMessage(t, message),
        context: withWindowVaultLagCheck(context, windowLag),
      }),
    [importDataFromString, onBuildLocalPayload, t, vault.hosts, windowLag],
  );

  // ---------------------------------------------------------------------------
  // Sync now
  // ---------------------------------------------------------------------------

  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [runError, setRunError] = useState<TeamSyncErrorView | null>(null);
  const [lastResult, setLastResult] = useState<TeamSyncMessage | null>(null);
  const lastReplaceRef = useRef<{ groupPath: string; replacesGroupPath: string } | null>(null);
  // A8 (live4-2): the N5 and 3.4а answers of the last round that stopped at one of them.
  const answerChainRef = useRef<ProjectRoundAnswerChain | null>(null);

  const handleSyncNow = useCallback(async (options?: {
    overrideShrink?: boolean;
    teamCopies?: { groupPath: string; choice: 'take' | 'keepPrivate' };
    teamMerge?: { groupPath: string };
    teamReplace?: { groupPath: string; replacesGroupPath: string };
    teamTake?: { groupPath: string };
    teamForeign?: TeamSyncRunOptions['teamForeign'];
    teamKeepCollisions?: { groupPath: string };
    teamOtherDevice?: TeamSyncRunOptions['teamOtherDevice'];
    teamSplitCopies?: TeamSyncRunOptions['teamSplitCopies'];
  }) => {
    if (runningRef.current || !vaultReady) return;
    lastReplaceRef.current = options?.teamReplace ?? null;
    // A8 (live4-2): an N5 answer carries the 3.4а answer of the same group, and back — one round applies both.
    // g8-3: only while this device's vault is the one the round that asked saw.
    const askedOn = localDataRef.current;
    const answers = withChainedRoundAnswers(answerChainRef.current, options, askedOn);
    answerChainRef.current = null;
    runningRef.current = true;
    setRunning(true);
    setRunError(null);
    setLastResult(null);
    try {
      const result = await syncNow(() => localDataRef.current, applyResult, {
        ...answers,
        isLocalDataBehind,
        onStaleDataRetry: () => toast.info(t('teamSync.toast.staleDataRetry'), projectName),
      });
      const message = describeTeamSyncRunResult(result);
      setLastResult(message);
      toast.success(formatTeamMessage(t, message), projectName);
    } catch (error) {
      answerChainRef.current = nextProjectRoundAnswerChain(answers, error, askedOn);
      const view = describeTeamSyncError(error);
      setRunError(view);
      toast.error(formatTeamMessage(t, view.message), t('teamSync.toast.errorTitle'));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, [applyResult, isLocalDataBehind, projectName, syncNow, t, vaultReady]);

  const disabledMessage = getTeamSyncDisabledReason({
    hasKey,
    providerConnected: Boolean(connectedProvider),
    vaultReady,
  });
  const syncDisabledReason = disabledMessage ? formatTeamMessage(t, disabledMessage) : null;

  // Just created or joined: the first round once it can run (once).
  const openedSyncRef = useRef(!syncOnOpen);
  useEffect(() => {
    if (openedSyncRef.current || syncDisabledReason !== null || !sync.isUnlocked) return;
    openedSyncRef.current = true;
    void handleSyncNow();
  }, [handleSyncNow, sync.isUnlocked, syncDisabledReason]);

  const errorContextKey = `${sync.securityState}|${groupPath ?? ''}|${joinDisabled ? 1 : 0}`;
  const errorContextKeyRef = useRef(errorContextKey);
  useEffect(() => {
    if (errorContextKeyRef.current === errorContextKey) return;
    errorContextKeyRef.current = errorContextKey;
    setRunError((current) => (current && isTeamRunErrorStale(current, 'context') ? null : current));
  }, [errorContextKey]);
  const lastSync = connection?.lastSync;
  const lastSyncRef = useRef(lastSync);
  useEffect(() => {
    if (lastSyncRef.current === lastSync) return;
    lastSyncRef.current = lastSync;
    setRunError((current) => (current && isTeamRunErrorStale(current, 'lastSync') ? null : current));
  }, [lastSync]);

  // The question an automatic round of this project (also in another window) stopped at.
  const roundQuestion = useProjectRoundQuestion(projectId);
  const storedQuestion = running ? null : roundQuestion?.view ?? null;
  const shownError = runError && (!storedQuestion || isProjectRoundQuestionView(runError)) ? runError : storedQuestion;

  // ---------------------------------------------------------------------------
  // The project's group
  // ---------------------------------------------------------------------------

  const [pendingGroupChange, setPendingGroupChange] = useState<{ next: string } | null>(null);

  const commitGroupChange = useCallback((
    next: string | null,
    successMessage?: string,
    save: (groupPath: string | null) => { groupPath: string | null } = setGroupPath,
  ): boolean => {
    // 3.2, № 10: never another project's group, under it or around it; a top-level group.
    const refusal = next ? checkGroupForProject(next, { projectId, requireTopLevel: true }) : null;
    if (refusal) {
      toast.error(formatTeamMessage(t, describeProjectGroupRefusal(refusal)), t('teamSync.toast.errorTitle'));
      return false;
    }
    try {
      const saved = save(next).groupPath;
      setRunError(null);
      setLastResult(null);
      toast.success(
        successMessage
          ?? (saved
            ? t('teamSync.group.selectedToast', { group: saved })
            : t('teamSync.group.stoppedToast')),
      );
      return true;
    } catch (error) {
      toast.error(formatTeamMessage(t, describeTeamSyncError(error).message), t('teamSync.toast.errorTitle'));
      return false;
    }
  }, [projectId, setGroupPath, t]);

  const pickGroup = useCallback((next: string) => {
    if (commitGroupChange(next) && syncDisabledReason === null) void handleSyncNow();
  }, [commitGroupChange, handleSyncNow, syncDisabledReason]);

  const knownFileGroupPath = shownError?.kind === 'mismatch'
    ? shownError.remoteGroupPath
    : (shownError?.kind === 'joinConfirm' && shownError.conflict.teamFileGroupPath) || teamFileGroupPath;
  const requestGroupChange = useCallback((next: string | null) => {
    const normalized = normalizeTeamGroupPath(next) || null;
    const plan = planTeamGroupChange({
      current: groupPath,
      next: normalized,
      joinDisabled,
      teamFileExists: projectFileExists,
      teamFileGroupPath: knownFileGroupPath,
    });
    if (plan === 'none') return;
    if (plan === 'confirm' && normalized) {
      setPendingGroupChange({ next: normalized });
      return;
    }
    if (normalized) pickGroup(normalized);
    else commitGroupChange(null);
  }, [commitGroupChange, groupPath, joinDisabled, knownFileGroupPath, pickGroup, projectFileExists]);

  const switchToRemoteGroup = useCallback((remote: string) => {
    if (commitGroupChange(remote, t('teamSync.status.switchedToast', { group: remote }), switchToTeamFileGroup)
      && syncDisabledReason === null) {
      void handleSyncNow();
    }
  }, [commitGroupChange, handleSyncNow, switchToTeamFileGroup, syncDisabledReason, t]);

  const mergeIntoProject = useCallback((group: string) => {
    if (normalizeTeamGroupPath(groupPath) !== normalizeTeamGroupPath(group) && !commitGroupChange(group)) return;
    void handleSyncNow({ teamMerge: { groupPath: group } });
  }, [commitGroupChange, groupPath, handleSyncNow]);

  const takenVersionRef = useRef<string | null>(null);
  const takeProjectVersion = useCallback((group: string) => {
    takenVersionRef.current = normalizeTeamGroupPath(group);
    void handleSyncNow({ teamTake: { groupPath: group } });
  }, [handleSyncNow]);

  const resolveCopies = useCallback((group: string, choice: 'take' | 'keepPrivate') => {
    const taken = takenVersionRef.current === normalizeTeamGroupPath(group);
    void handleSyncNow({
      teamCopies: { groupPath: group, choice },
      ...(taken ? { teamTake: { groupPath: group } } : {}),
    });
  }, [handleSyncNow]);

  const shareGroup = useCallback((group: string, replacesGroupPath: string) => {
    void handleSyncNow({ teamReplace: { groupPath: group, replacesGroupPath } });
  }, [handleSyncNow]);

  const resolveForeign = useCallback((answer: Omit<NonNullable<TeamSyncRunOptions['teamForeign']>, 'groupPath'>) => {
    if (groupPath) void handleSyncNow({ teamForeign: { groupPath, ...answer } });
  }, [groupPath, handleSyncNow]);
  const keepCollisions = useCallback(() => {
    if (groupPath) void handleSyncNow({ teamKeepCollisions: { groupPath } });
  }, [groupPath, handleSyncNow]);
  // 3.4: «Отделить копию для «B»».
  const splitCopies = useCallback(() => {
    if (groupPath) void handleSyncNow({ teamSplitCopies: { groupPath } });
  }, [groupPath, handleSyncNow]);
  const otherDevice = useOtherDeviceSummary().find((entry) => entry.projectId === projectId) ?? null;
  const answerOtherDevice = useCallback((action: OtherDeviceAnswerAction, shown: OtherDeviceProjectSummary) => {
    if (groupPath) void handleSyncNow({ teamOtherDevice: { groupPath, action, marks: shownOtherDeviceMarks(shown) } });
  }, [groupPath, handleSyncNow]);

  const confirmShrink = useCallback(() => {
    const teamReplace = lastReplaceRef.current;
    void handleSyncNow({ overrideShrink: true, ...(teamReplace ? { teamReplace } : {}) });
  }, [handleSyncNow]);

  const keepFileGroup = useCallback((fileGroup: string) => {
    pickGroup(fileGroup);
  }, [pickGroup]);

  const declineJoin = useCallback(() => {
    commitGroupChange(null);
  }, [commitGroupChange]);

  const joinFromFile = useCallback(() => {
    try {
      enableJoin();
    } catch (error) {
      toast.error(formatTeamMessage(t, describeTeamSyncError(error).message), t('teamSync.toast.errorTitle'));
      return;
    }
    void handleSyncNow();
  }, [enableJoin, handleSyncNow, t]);

  // ---------------------------------------------------------------------------
  // The project's master key (7.5: the key of this project only, MP-9)
  // ---------------------------------------------------------------------------

  const keyChangeModeRef = useRef<TeamKeyChangeMode>('none');
  const prepareKeyChange = useCallback(async () => {
    keyChangeModeRef.current = 'none';
    if (!vaultReady) throw new Error(t('teamSync.status.vaultLoading'));
    try {
      keyChangeModeRef.current = await prepareTeamKeyChange({
        groupPath,
        providerConnected: Boolean(connectedProvider),
        runManualRound: () => syncNow(() => localDataRef.current, applyResult, { isLocalDataBehind }),
      });
    } catch (error) {
      throw new Error(formatTeamMessage(t, describeTeamSyncError(error).message));
    }
  }, [applyResult, connectedProvider, groupPath, isLocalDataBehind, syncNow, t, vaultReady]);

  const reencryptAfterKeyChange = useCallback(async () => {
    const mode = keyChangeModeRef.current;
    keyChangeModeRef.current = 'none';
    setRunError(null);
    try {
      const result = await finishTeamKeyChange(mode, {
        runManualRound: () => syncNow(() => localDataRef.current, applyResult, { isLocalDataBehind }),
        runRotationPush: () => rotateKeyPush(() => localDataRef.current, applyResult, isLocalDataBehind),
      });
      if (result) setLastResult(describeTeamSyncRunResult(result));
    } catch (error) {
      const view = describeTeamSyncError(error);
      setRunError(view);
      toast.warning(t(
        mode === 'catchUp' ? 'teamSync.key.catchUpFailed' : 'teamSync.key.reencryptFailed',
        { message: formatTeamMessage(t, view.message) },
      ));
    }
  }, [applyResult, isLocalDataBehind, rotateKeyPush, syncNow, t]);

  const buildPayloadForDialogs = useCallback(() => {
    if (!groupPath) throw new Error('The project group is not configured');
    return buildProjectSlicePayload(resolveProjectSyncChannel(projectId), localDataRef.current, groupPath);
  }, [groupPath, projectId]);

  const ensureSyncablePayload = useCallback((payload: SyncPayload): boolean => {
    if (findSyncPayloadEncryptedCredentialPaths(payload).length === 0) return true;
    toast.error(
      formatTeamMessage(t, describeTeamUnreadableCredentials(listTeamUnreadableCredentials(payload))),
      t('teamSync.toast.errorTitle'),
    );
    return false;
  }, [t]);

  const openChangeKeyDialog = useCallback(() => {
    flows.setChangeKeyError(null);
    flows.setCurrentMasterKey('');
    flows.setNewMasterKey('');
    flows.setConfirmNewMasterKey('');
    flows.setShowMasterKey(false);
    flows.setShowChangeKeyDialog(true);
  }, [flows]);

  const openUnlockDialog = useCallback(() => {
    flows.setUnlockError(null);
    flows.setShowUnlockDialog(true);
  }, [flows]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const headerSubtitle = formatTeamMessage(t, describeTeamSyncHeader({
    securityState: sync.securityState,
    providerName: connectedProvider ? providerNames[connectedProvider] : null,
    groupPath,
    groupMissing,
    shared: groupShared,
    questionPending: shownError?.kind === 'joinConfirm',
  }));
  const headerStatus = running || sync.isSyncing
    ? 'syncing'
    : shownError || groupMissing
      ? 'error'
      : connectedProvider && groupPath && sync.isUnlocked
        ? 'connected'
        : 'disconnected';

  const providerIcons: Record<ProjectProviderId, React.ReactNode> = {
    webdav: <Server size={24} />,
    s3: <Database size={24} />,
  };
  const providerConnect: Record<ProjectProviderId, () => void> = {
    webdav: flows.openWebdavDialog,
    s3: flows.openS3Dialog,
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card">
          <ClowderTeamIcon size={22} />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-medium">{projectName}</span>
            <StatusDot status={headerStatus} />
          </div>
          <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{headerSubtitle}</span>
        </div>
      </div>

      <TeamSyncStatusCard
        t={t}
        providerName={connectedProvider ? providerNames[connectedProvider] : null}
        providerAccount={connection?.account?.name || connection?.account?.email}
        groupPath={groupPath}
        groupMissing={groupMissing}
        lastSync={connection?.lastSync}
        disabledReason={syncDisabledReason}
        running={running || sync.isSyncing}
        onSyncNow={() => void handleSyncNow()}
        runError={shownError}
        lastResult={lastResult}
        managerError={sync.lastError}
        onSwitchGroup={switchToRemoteGroup}
        onMergeIntoTeam={mergeIntoProject}
        onResolveCopies={resolveCopies}
        onDeclineJoin={declineJoin}
        onTakeTeamVersion={takeProjectVersion}
        onKeepTeamGroup={keepFileGroup}
        onShareGroup={shareGroup}
        onConfirmShrink={confirmShrink}
        onResolveForeign={resolveForeign}
        onKeepCollisions={keepCollisions}
        onSplitCopies={splitCopies}
        projectId={projectId}
        projectUid={channelIdentity.uid}
        projectFileName={channelIdentity.fileName}
        actionsDisabled={syncDisabledReason !== null}
      />

      {otherDevice && groupPath ? (
        <OtherDeviceChangesCard
          t={t}
          summary={otherDevice}
          disabled={running || syncDisabledReason !== null}
          onAnswer={answerOtherDevice}
        />
      ) : null}

      <TeamGroupPicker
        t={t}
        groupPath={groupPath}
        groupPaths={groupPaths}
        groupMissing={groupMissing}
        references={outOfScopeReferences}
        onChange={requestGroupChange}
        joinDisabled={joinDisabled}
        onJoin={joinFromFile}
        joinUnavailable={syncDisabledReason !== null || running}
      />

      {categoriesSection ? (
        <div className="min-w-0" data-bucket-categories-slot>
          {categoriesSection}
        </div>
      ) : null}

      <SettingsSection title={t('teamSync.key.title')}>
        {hasKey ? (
          <TeamKeyCard
            t={t}
            securityState={sync.securityState}
            onUnlock={openUnlockDialog}
            onChangeKey={openChangeKeyDialog}
            changeDisabled={!vaultReady || running}
          />
        ) : (
          <div className="rounded-lg border">
            <GatekeeperScreen
              vaultId={projectId}
              className="py-6"
              onSetupComplete={noop}
              copy={{
                title: t('teamSync.key.setup.title'),
                desc: t('teamSync.key.setup.desc'),
                warning: t('teamSync.key.setup.warning'),
                submit: t('teamSync.key.setup.submit'),
                enabledToast: t('teamSync.key.setup.done'),
              }}
            />
          </div>
        )}
      </SettingsSection>

      <SettingsSection title={t('teamSync.providers.title')}>
        <p className="text-xs text-muted-foreground">{t('projects.page.providersDesc')}</p>
        {hasKey ? (
          <div className="space-y-3">
            {PROJECT_PROVIDER_IDS.map((id) => {
              const provider = sync.providers[id];
              return (
                <ProviderCard
                  key={id}
                  provider={id}
                  name={providerNames[id]}
                  icon={providerIcons[id]}
                  isConnected={isProviderReadyForSync(provider)}
                  isSyncing={provider.status === 'syncing' || (running && connectedProvider === id)}
                  isConnecting={provider.status === 'connecting'}
                  account={provider.account}
                  lastSync={provider.lastSync}
                  error={provider.error}
                  disabled={flows.isConnectDisabled(id)}
                  onEdit={providerConnect[id]}
                  onConnect={providerConnect[id]}
                  onDisconnect={() => void sync.disconnectProvider(id)}
                  onSync={() => void handleSyncNow()}
                />
              );
            })}
            <p className="text-xs text-muted-foreground">{t('teamSync.providers.s3Hint')}</p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">{t('teamSync.providers.needKey')}</p>
        )}
        <TeamB2SetupHint t={t} />
      </SettingsSection>

      <ProjectMembershipSection
        projectId={projectId}
        projectName={projectName}
        disabled={running}
        onLeft={onLeft}
      />

      <CloudSyncDialogs
        t={t}
        sync={guardedSync}
        {...CLOSED_PERSONAL_DIALOGS}
        {...flows}
        onBuildPayload={buildPayloadForDialogs}
        ensureSyncablePayload={ensureSyncablePayload}
        copy={{
          changeKeyTitle: t('teamSync.key.change.title'),
          changeKeyDesc: t('projects.page.changeKeyDesc', { project: projectName }),
          unlockTitle: t('teamSync.key.unlock.title'),
          unlockDesc: t('teamSync.key.unlock.desc'),
        }}
        prepareKeyChange={prepareKeyChange}
        reencryptAfterKeyChange={reencryptAfterKeyChange}
      />

      <ConfirmDialog
        open={pendingGroupChange !== null}
        title={t('teamSync.group.changeConfirm.title')}
        message={pendingGroupChange
          ? formatTeamMessage(t, describeTeamGroupChangeConfirm({
            next: pendingGroupChange.next,
            teamFileGroupPath: knownFileGroupPath,
          }))
          : undefined}
        confirmLabel={t('teamSync.group.changeConfirm.action')}
        onOpenChange={(open) => {
          if (!open) setPendingGroupChange(null);
        }}
        onConfirm={() => {
          const next = pendingGroupChange?.next ?? null;
          setPendingGroupChange(null);
          if (next) pickGroup(next);
        }}
      />
    </div>
  );
};

export default ProjectSyncSettings;
