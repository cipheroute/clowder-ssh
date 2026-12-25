/**
 * Team tab of Settings → Sync & Cloud (fork: Clowder team sync).
 *
 * Bound to the TEAM sync manager only (useTeamSync / useCloudSync('team')):
 * team group picker, team master key, team cloud provider, status and a manual
 * "Sync now" that runs one team round in this (settings) window with its own
 * vault data and importers. The personal CloudSyncSettings is not involved,
 * and this tab works whether or not a personal master key is set.
 */
import { Database, Github, Server } from 'lucide-react';

import { AppLogo } from '../AppLogo';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { formatProtectiveBackupFailureMessage } from '../../application/localVaultBackups';
import type { SyncableVaultData } from '../../application/syncPayload';
import { applyTeamSyncResult } from '../../application/state/teamSyncApply';
// Fork (clowder projects, 3.22, 3.23): rounds and applies wait until this window shows the last vault writes.
import { createWindowVaultLag, subscribeWindowVaultLag, withWindowVaultLagCheck } from '../../application/state/projects/vaultReplace';
// Fork (clowder projects, A8 live4-2): the N5 and 3.4а answers compose into one round.
import {
  nextProjectRoundAnswerChain,
  withChainedRoundAnswers,
  type ProjectRoundAnswerChain,
} from '../../application/state/projects/projectRoundAnswers';
import {
  finishTeamKeyChange,
  prepareTeamKeyChange,
  type TeamKeyChangeMode,
  type TeamSyncApplyContext, // Fork (clowder projects)
  type TeamSyncRunOptions, // Fork (clowder projects, A2d)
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
import { useTeamSync } from '../../application/state/useTeamSync';
import { findSyncPayloadEncryptedCredentialPaths } from '../../domain/credentials';
import {
  cleanOneDriveErrorMessage,
  isProviderReadyForSync,
  type SyncPayload,
} from '../../domain/sync';
import {
  listTeamUnreadableCredentials,
  normalizeTeamGroupPath,
  type TeamSyncApplyResult,
} from '../../domain/teamSync';
// Fork (clowder projects, A2b): Freedom's slice by its list after migration_v1 (3.19 P5-K).
import { FREEDOM_PROJECT_FILE_NAME, FREEDOM_PROJECT_ID } from '../../domain/clowderProjects';
import { resolveProjectSyncChannel } from '../../application/state/projects/projectSyncEnvironment';
import { buildProjectSlicePayload } from '../../application/state/projects/teamSliceRules';
// Fork (clowder projects, A2e, 3.22, 7.9): changes from another device of yours.
import {
  shownOtherDeviceMarks,
  useOtherDeviceSummary,
  type OtherDeviceProjectSummary,
} from '../../application/state/projects/projectOtherDevice';
import type { OtherDeviceAnswerAction } from '../../application/state/projects/projectOtherDeviceMarks';
// Fork fix (live-2, 3.6 п. 6, 7.4): the question an automatic round (or another window) stopped at.
import { isProjectRoundQuestionView, useProjectRoundQuestion } from '../../application/state/projects/projectRoundQuestion';
import { OtherDeviceChangesCard } from '../projects/OtherDeviceChanges';
// Fork (clowder projects, A3a): the move to projects (6.1, 6.2), Freedom's cloud (3.24), older members (3.21).
import { FreedomProjectNotices } from '../projects/ProjectNotices';
// Fork (clowder projects, A3b, 3.13): a round run here (the settings window) tells about removals too.
import { useProjectRemovalNoticeToasts } from '../projects/ProjectSpaceDialogs';
import { readProjectNames } from '../../application/state/projects/projectSpaceState';
// Fork (clowder projects, A4, 3.2, 7.4): the groups of the other projects are not Freedom's to choose.
import { checkGroupForProject, listGroupsForProject } from '../../application/state/projects/projectGroupChecks';
import { describeProjectGroupRefusal } from '../../application/state/projects/projectLifecycleView';
import { SettingsAnchor, SettingsSection } from '../settings/settings-ui';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { toast } from '../ui/toast';
import {
  GatekeeperScreen,
  GoogleDriveIcon,
  OneDriveIcon,
  ProviderCard,
  StatusDot,
} from './CloudSyncControls';
import { CloudSyncDialogs } from './CloudSyncDialogs';
import {
  formatTeamMessage,
  TeamB2SetupHint,
  TeamGroupPicker,
  TeamKeyCard,
  TeamSyncAboutCard,
  TeamSyncStatusCard,
} from './TeamSyncSections';
import { useCloudSyncConnectFlows } from './useCloudSyncConnectFlows';

/** Built-in providers only: the team pipeline never uses plugin providers. */
const TEAM_PROVIDER_IDS = ['github', 'google', 'onedrive', 'webdav', 's3'] as const;
type TeamProviderId = (typeof TEAM_PROVIDER_IDS)[number];

const noop = () => {};
const rejectFullPayloadApply = async () => {
  throw new Error('Full vault payloads are never applied from the team channel');
};

/**
 * Personal-only parts of CloudSyncDialogs (conflict, Gist history, clear
 * local data, forced push) stay closed for the team channel.
 */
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

export interface TeamSyncSettingsProps {
  vault: SyncableVaultData;
  importDataFromString: (data: string) => void | Promise<void>;
  /** Full local payload for the protective backup taken before an apply. */
  onBuildLocalPayload: () => SyncPayload | Promise<SyncPayload>;
  /**
   * This (settings) window's vault finished loading. Until then nothing that
   * reads or applies the vault runs: an empty snapshot would be applied as
   * the whole vault.
   */
  vaultReady: boolean;
  /** Fork (clowder projects, A3a, 6.2): the window's local-backup apply (restore «Перед переходом на проекты»). */
  onRestoreBackupPayload?: (payload: SyncPayload) => void | Promise<void>;
  /** Fork (clowder projects, A4, 7.4): the blocks of the project page below (your name, «Покинуть проект»). */
  footer?: React.ReactNode;
  /** Fork (clowder projects, A4, 7.4): opened by «Синхронизировать» on the project's card — one round once it can run. */
  syncOnOpen?: boolean;
}

export const TeamSyncSettings: React.FC<TeamSyncSettingsProps> = ({
  vault,
  importDataFromString,
  onBuildLocalPayload,
  vaultReady,
  onRestoreBackupPayload,
  footer, // Fork (clowder projects, A4)
  syncOnOpen = false, // Fork (clowder projects, A4)
}) => {
  const { t } = useI18n();
  const team = useTeamSync(vault);
  useProjectRemovalNoticeToasts(); // Fork (clowder projects, A3b)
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
  } = team;
  const joinDisabled = config.joinDisabled;
  const flows = useCloudSyncConnectFlows(sync, t, { vaultId: 'team' });

  // Fork (clowder projects, A4, 7.4): without the groups of other projects, their parents and subgroups (3.2).
  const groupPaths = useMemo(() => listGroupsForProject(listTeamGroupPaths(vault), 'team', null), [vault]);
  const groupMissing = Boolean(groupPath) && !isTeamGroupPathPresent(groupPath, groupPaths);
  const providerNames: Record<TeamProviderId, string> = {
    github: 'GitHub Gist',
    google: 'Google Drive',
    onedrive: 'Microsoft OneDrive',
    webdav: t('cloudSync.provider.webdav'),
    s3: t('cloudSync.provider.s3'),
  };
  const connectedProvider = TEAM_PROVIDER_IDS.find((id) => {
    const connection = sync.providers[id];
    return Boolean(connection) && isProviderReadyForSync(connection);
  });
  const connection = connectedProvider ? sync.providers[connectedProvider] : undefined;
  const teamFileExists = Boolean(connection)
    && (sync.remoteVersion > 0 || Boolean(connection?.lastSync));
  const hasKey = sync.securityState !== 'NO_KEY';

  // Latest settings-window vault data, read at each step of a round.
  const localDataRef = useRef(vault);
  // Fork (clowder projects, 3.22, 3.23): this window behind a vault write (fix concurrency-0/-2).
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
        context: withWindowVaultLagCheck(context, windowLag), // Fork (clowder projects): compare-and-set (3.23)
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
  // fix8 V7-A4: the "Share X" answer (R6) of the last run, so "Send anyway"
  // after the shrink guard stopped it re-runs that answer.
  const lastTeamReplaceRef = useRef<{ groupPath: string; replacesGroupPath: string } | null>(null);
  // Fork (clowder projects, A8 live4-2): the N5 and 3.4а answers of the last round that stopped at one of them.
  const answerChainRef = useRef<ProjectRoundAnswerChain | null>(null);

  const handleSyncNow = useCallback(async (options?: {
    overrideShrink?: boolean;
    teamCopies?: { groupPath: string; choice: 'take' | 'keepPrivate' };
    teamMerge?: { groupPath: string };
    teamReplace?: { groupPath: string; replacesGroupPath: string };
    teamTake?: { groupPath: string };
    // Fork (clowder projects, A2d): the answers to 3.6 п. 6 and 3.4a.
    teamForeign?: TeamSyncRunOptions['teamForeign'];
    teamKeepCollisions?: { groupPath: string };
    teamOtherDevice?: TeamSyncRunOptions['teamOtherDevice']; // Fork (clowder projects, A2e)
    teamSplitCopies?: TeamSyncRunOptions['teamSplitCopies']; // Fork (clowder projects, A4, 3.4)
  }) => {
    if (runningRef.current || !vaultReady) return;
    lastTeamReplaceRef.current = options?.teamReplace ?? null;
    // Fork (clowder projects, A8 live4-2): an N5 answer carries the 3.4а answer of the same group, and back.
    // Fork (clowder projects, g8-3): only while this device's vault is the one the round that asked saw.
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
        isLocalDataBehind, // Fork (clowder projects, 3.22)
        // Fork (clowder projects, 3.23): the vault changed under the apply.
        onStaleDataRetry: () => toast.info(t('teamSync.toast.staleDataRetry'), t('teamSync.toast.title')),
      });
      const message = describeTeamSyncRunResult(result);
      setLastResult(message);
      toast.success(formatTeamMessage(t, message), t('teamSync.toast.title'));
    } catch (error) {
      answerChainRef.current = nextProjectRoundAnswerChain(answers, error, askedOn); // Fork (clowder projects, A8 live4-2, g8-3)
      const view = describeTeamSyncError(error);
      setRunError(view);
      toast.error(formatTeamMessage(t, view.message), t('teamSync.toast.errorTitle'));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, [applyResult, isLocalDataBehind, syncNow, t, vaultReady]);

  const disabledMessage = getTeamSyncDisabledReason({
    hasKey,
    providerConnected: Boolean(connectedProvider),
    vaultReady,
  });
  const syncDisabledReason = disabledMessage ? formatTeamMessage(t, disabledMessage) : null;
  // Fork (clowder projects, A4, 7.4): «Синхронизировать» on the card — one round as soon as it can run, once.
  const openedSyncRef = useRef(!syncOnOpen);
  useEffect(() => {
    if (openedSyncRef.current || syncDisabledReason !== null || !sync.isUnlocked) return;
    openedSyncRef.current = true;
    void handleSyncNow();
  }, [handleSyncNow, sync.isUnlocked, syncDisabledReason]);

  // Errors that a later change made stale (wrong key fixed, group changed,
  // a successful round in another window) disappear on their own.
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

  // Fork fix (live-2, 3.6 п. 6, 7.4): what the last round of Freedom (also an automatic one, also in
  // another window) stopped at, with the same answers; this tab's own question goes first.
  const roundQuestion = useProjectRoundQuestion('team');
  const storedQuestion = running ? null : roundQuestion?.view ?? null;
  const shownError = runError && (!storedQuestion || isProjectRoundQuestionView(runError)) ? runError : storedQuestion;

  // ---------------------------------------------------------------------------
  // Team group
  // ---------------------------------------------------------------------------

  const [pendingGroupChange, setPendingGroupChange] = useState<{ next: string } | null>(null);

  const commitGroupChange = useCallback((
    next: string | null,
    successMessage?: string,
    save: (groupPath: string | null) => { groupPath: string | null } = setGroupPath,
  ): boolean => {
    // Fork (clowder projects, A4, 3.2): never another project's group, under it or around it.
    const refusal = next ? checkGroupForProject(next, { projectId: 'team' }) : null;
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
      toast.error(
        formatTeamMessage(t, describeTeamSyncError(error).message),
        t('teamSync.toast.errorTitle'),
      );
      return false;
    }
  }, [setGroupPath, t]);

  /**
   * A group picked in the picker: check it against the team file right away
   * (when the team tab can sync), so a group with items the team file does
   * not know shows the "merge / rename first / don't join" choice here
   * instead of being skipped silently by the background runner.
   */
  const pickGroup = useCallback((next: string) => {
    if (commitGroupChange(next) && syncDisabledReason === null) void handleSyncNow();
  }, [commitGroupChange, handleSyncNow, syncDisabledReason]);

  // F2: the group the team file is for, when known (a mismatch or the R6
  // question names the newer one): picking it needs no "change the shared
  // group?" question; picking another one always does (fix7 R6-DEADEND).
  const knownTeamFileGroupPath = shownError?.kind === 'mismatch'
    ? shownError.remoteGroupPath
    : (shownError?.kind === 'joinConfirm' && shownError.conflict.teamFileGroupPath) || teamFileGroupPath;
  const requestGroupChange = useCallback((next: string | null) => {
    const normalized = normalizeTeamGroupPath(next) || null;
    // "Not selected" while joining is a real change: it opts out of joining.
    const plan = planTeamGroupChange({
      current: groupPath,
      next: normalized,
      joinDisabled,
      teamFileExists,
      teamFileGroupPath: knownTeamFileGroupPath,
    });
    if (plan === 'none') return;
    if (plan === 'confirm' && normalized) {
      setPendingGroupChange({ next: normalized });
      return;
    }
    if (normalized) pickGroup(normalized);
    else commitGroupChange(null);
  }, [commitGroupChange, groupPath, joinDisabled, knownTeamFileGroupPath, pickGroup, teamFileExists]);

  /**
   * "Switch to group X" after a mismatch, then one round right here (as for
   * a picked group, S6): the N5 question and what stayed in the previous
   * group (G2) are shown in this tab instead of being skipped silently by
   * the background runner.
   */
  const switchToRemoteGroup = useCallback((remote: string) => {
    if (commitGroupChange(remote, t('teamSync.status.switchedToast', { group: remote }), switchToTeamFileGroup)
      && syncDisabledReason === null) {
      void handleSyncNow();
    }
  }, [commitGroupChange, handleSyncNow, switchToTeamFileGroup, syncDisabledReason, t]);

  /**
   * Join confirmation: share the existing local group with the team. The
   * round is told the merge was confirmed: picking the group alone asks.
   */
  const mergeIntoTeam = useCallback((group: string) => {
    if (normalizeTeamGroupPath(groupPath) !== normalizeTeamGroupPath(group) && !commitGroupChange(group)) return;
    void handleSyncNow({ teamMerge: { groupPath: group } });
  }, [commitGroupChange, groupPath, handleSyncNow]);

  /**
   * "Take the team version" (fix6, R2): the team versions replace the copies
   * changed here (behind the protective backup), then the round joins. The
   * answer is remembered for a follow-up question about copies outside the
   * group, which the same round may still ask.
   */
  const takenTeamVersionRef = useRef<string | null>(null);
  const takeTeamVersion = useCallback((group: string) => {
    takenTeamVersionRef.current = normalizeTeamGroupPath(group);
    void handleSyncNow({ teamTake: { groupPath: group } });
  }, [handleSyncNow]);

  /** Copies of team items outside the group: the user's answer, then sync. */
  const resolveTeamCopies = useCallback((group: string, choice: 'take' | 'keepPrivate') => {
    const taken = takenTeamVersionRef.current === normalizeTeamGroupPath(group);
    void handleSyncNow({
      teamCopies: { groupPath: group, choice },
      ...(taken ? { teamTake: { groupPath: group } } : {}),
    });
  }, [handleSyncNow]);

  /**
   * "Share X" (R6): the team file of the group the question named is
   * replaced by this group — only while the team file is still for that
   * group (fix8 V7-A1; "Merge into team" never replaces it).
   */
  const shareGroup = useCallback((group: string, replacesGroupPath: string) => {
    void handleSyncNow({ teamReplace: { groupPath: group, replacesGroupPath } });
  }, [handleSyncNow]);

  // Fork (clowder projects, A2d, 3.6 п. 6): «Добавить в проект» / «Снять ссылку» for the foreign references.
  const resolveForeign = useCallback((answer: Omit<NonNullable<TeamSyncRunOptions['teamForeign']>, 'groupPath'>) => {
    if (groupPath) void handleSyncNow({ teamForeign: { groupPath, ...answer } });
  }, [groupPath, handleSyncNow]);
  // Fork (clowder projects, A2d, 3.4a): «Взять версию проекта, мой — личной копией».
  const keepCollisions = useCallback(() => {
    if (groupPath) void handleSyncNow({ teamKeepCollisions: { groupPath } });
  }, [groupPath, handleSyncNow]);
  // Fork (clowder projects, A4, 3.4): «Отделить копию для «B»».
  const splitCopies = useCallback(() => {
    if (groupPath) void handleSyncNow({ teamSplitCopies: { groupPath } });
  }, [groupPath, handleSyncNow]);
  // Fork (clowder projects, A2e, 3.22, 7.9): the marks of Freedom and the answer to them.
  const otherDevice = useOtherDeviceSummary().find((entry) => entry.projectId === 'team') ?? null;
  const answerOtherDevice = useCallback((action: OtherDeviceAnswerAction, shown: OtherDeviceProjectSummary) => {
    // Fix (concurrency-1): only the marks the block showed; one written since stays held and is asked about.
    if (groupPath) void handleSyncNow({ teamOtherDevice: { groupPath, action, marks: shownOtherDeviceMarks(shown) } });
  }, [groupPath, handleSyncNow]);

  /** Shrink guard: send anyway, with the run's "Share X" answer (fix8 V7-A4). */
  const confirmShrink = useCallback(() => {
    const teamReplace = lastTeamReplaceRef.current;
    void handleSyncNow({ overrideShrink: true, ...(teamReplace ? { teamReplace } : {}) });
  }, [handleSyncNow]);

  /** The picked group is not the team file's: keep the team file's group (fix6, R6). */
  const keepTeamFileGroup = useCallback((teamGroup: string) => {
    pickGroup(teamGroup);
  }, [pickGroup]);

  /** Join confirmation: "Don't join" (the same as choosing "Not selected"). */
  const declineJoin = useCallback(() => {
    commitGroupChange(null);
  }, [commitGroupChange]);

  /** "Not selected" was chosen earlier: join from the team file again. */
  const joinFromTeamFile = useCallback(() => {
    try {
      enableJoin();
    } catch (error) {
      toast.error(
        formatTeamMessage(t, describeTeamSyncError(error).message),
        t('teamSync.toast.errorTitle'),
      );
      return;
    }
    void handleSyncNow();
  }, [enableJoin, handleSyncNow, t]);

  // ---------------------------------------------------------------------------
  // Team master key
  // ---------------------------------------------------------------------------

  /**
   * Before the team key changes: one round with the old key.
   * - It succeeds: this device rotates the key and re-uploads afterwards.
   * - The file is already encrypted with another key (a teammate rotated
   *   it): after the change a normal round pulls it; the stale local slice
   *   is never force-uploaded.
   * - Unsafe states (restore, unreadable credentials, missing group...) keep
   *   the old key: the dialog shows the error.
   */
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

  /** After the team key changed: re-upload (rotate) or catch up (pull). */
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

  const buildTeamPayloadForDialogs = useCallback(() => {
    if (!groupPath) throw new Error('Team group is not configured');
    return buildProjectSlicePayload(resolveProjectSyncChannel('team'), localDataRef.current, groupPath);
  }, [groupPath]);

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

  // R6: "Group X is shared" only once something is agreed or confirmed for X.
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

  const providerIcons: Record<TeamProviderId, React.ReactNode> = {
    github: <Github size={24} />,
    google: <GoogleDriveIcon className="w-6 h-6" />,
    onedrive: <OneDriveIcon className="w-6 h-6" />,
    webdav: <Server size={24} />,
    s3: <Database size={24} />,
  };
  const providerConnect: Record<TeamProviderId, () => void> = {
    github: () => void flows.handleConnectGitHub(),
    google: () => void flows.handleConnectGoogle(),
    onedrive: () => void flows.handleConnectOneDrive(),
    webdav: flows.openWebdavDialog,
    s3: flows.openS3Dialog,
  };

  return (
    <div className="space-y-6">
      {/* Header (settings search target) */}
      <SettingsAnchor anchorId="sync-team" className="flex items-center gap-3 rounded-md">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card">
          <AppLogo className="mt-0.5 h-7 w-7" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-medium">{t('teamSync.header.title')}</span>
            <StatusDot status={headerStatus} />
          </div>
          <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{headerSubtitle}</span>
        </div>
      </SettingsAnchor>

      <TeamSyncAboutCard t={t} />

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
        onMergeIntoTeam={mergeIntoTeam}
        onResolveCopies={resolveTeamCopies}
        onDeclineJoin={declineJoin}
        onTakeTeamVersion={takeTeamVersion}
        onKeepTeamGroup={keepTeamFileGroup}
        onShareGroup={shareGroup}
        onConfirmShrink={confirmShrink}
        onResolveForeign={resolveForeign}
        onKeepCollisions={keepCollisions}
        onSplitCopies={splitCopies} // Fork (clowder projects, A4)
        projectId={FREEDOM_PROJECT_ID}
        projectUid={FREEDOM_PROJECT_ID}
        projectFileName={FREEDOM_PROJECT_FILE_NAME}
        actionsDisabled={syncDisabledReason !== null}
      />

      {/* Fork (clowder projects, A3a: 6.1, 6.2, 3.24, 3.21) */}
      <FreedomProjectNotices
        t={t}
        projectName={readProjectNames().team ?? groupPath ?? 'Freedom'}
        groupPath={groupPath}
        providers={sync.providers}
        onRestoreBackupPayload={onRestoreBackupPayload}
        disabled={!vaultReady || running}
      />

      {/* Fork (clowder projects, A2e, 7.9) */}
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
        onJoin={joinFromTeamFile}
        joinUnavailable={syncDisabledReason !== null || running}
      />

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
              vaultId="team"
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
        <p className="text-xs text-muted-foreground">{t('teamSync.providers.desc')}</p>
        {hasKey ? (
          <div className="space-y-3">
            {TEAM_PROVIDER_IDS.map((id) => {
              const provider = sync.providers[id];
              const isBrowserAuth = id === 'google' || id === 'onedrive';
              const isConfigProvider = id === 'webdav' || id === 's3';
              return (
                <ProviderCard
                  key={id}
                  provider={id}
                  name={providerNames[id]}
                  icon={providerIcons[id]}
                  isConnected={isProviderReadyForSync(provider)}
                  isSyncing={provider.status === 'syncing' || (running && connectedProvider === id)}
                  isConnecting={
                    provider.status === 'connecting'
                    || (isBrowserAuth && sync.pendingBrowserAuthProvider === id)
                  }
                  account={provider.account}
                  lastSync={provider.lastSync}
                  error={
                    id === 'onedrive' && provider.error
                      ? cleanOneDriveErrorMessage(provider.error)
                      : provider.error
                  }
                  disabled={flows.isConnectDisabled(id)}
                  onEdit={isConfigProvider ? providerConnect[id] : undefined}
                  onConnect={providerConnect[id]}
                  onCancelConnect={isBrowserAuth ? sync.cancelOAuthConnect : undefined}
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

      <CloudSyncDialogs
        t={t}
        sync={sync}
        {...CLOSED_PERSONAL_DIALOGS}
        {...flows}
        onBuildPayload={buildTeamPayloadForDialogs}
        ensureSyncablePayload={ensureSyncablePayload}
        copy={{
          changeKeyTitle: t('teamSync.key.change.title'),
          changeKeyDesc: t('teamSync.key.change.desc'),
          unlockTitle: t('teamSync.key.unlock.title'),
          unlockDesc: t('teamSync.key.unlock.desc'),
        }}
        prepareKeyChange={prepareKeyChange}
        reencryptAfterKeyChange={reencryptAfterKeyChange}
      />

      {footer /* Fork (clowder projects, A4, 7.4) */}

      <ConfirmDialog
        open={pendingGroupChange !== null}
        title={t('teamSync.group.changeConfirm.title')}
        message={pendingGroupChange
          ? formatTeamMessage(t, describeTeamGroupChangeConfirm({
            next: pendingGroupChange.next,
            teamFileGroupPath: knownTeamFileGroupPath,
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

export default TeamSyncSettings;
