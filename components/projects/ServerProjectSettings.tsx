/**
 * Fork (clowder server, B4): the page of a server project in Settings →
 * Sync & Cloud → «Проекты» (docs/clowder/projects-design.md 5.4;
 * server-design.md 6.2, 11). Mounted with `key={projectId}`.
 *
 * The same round and questions as a bucket project's page (the status with
 * N5, R6, 3.4, 3.4a, 3.6 п. 6, С5 «Всё равно отправить», the group, 3.22),
 * on the project's server instead of a cloud and a master key. Its own:
 * - С1 «Сервер не помнит проект»: «Взять версию сервера» / «Загрузить мою копию»;
 * - rule K: the items left at the server's version, each with «Оставить мою» /
 *   «Взять версию сервера»;
 * - the change of the last pull that did not open (the cursor waits before it),
 *   or a project key this device cannot trust (B4 review CRY-1).
 * B5: the members, roles, invites, the key change and «Покинуть проект»
 * (`ServerProjectMembers`); «Только просмотр» with «Вернуть версию сервера»;
 * removed from the project — it goes here as «Покинуть проект» does, or the
 * person lets it go when this device keeps rule K versions of it.
 * History comes with B6.
 */
import { AlertTriangle, Rocket, Server } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { formatProtectiveBackupFailureMessage } from '../../application/localVaultBackups';
import type { SyncableVaultData } from '../../application/syncPayload';
import { applyTeamSyncResult } from '../../application/state/teamSyncApply';
import { createWindowVaultLag, subscribeWindowVaultLag, withWindowVaultLagCheck } from '../../application/state/projects/vaultReplace';
import type { TeamSyncApplyContext, TeamSyncRunOptions } from '../../application/state/teamSyncRound';
import {
  describeTeamSyncError,
  describeTeamSyncRunResult,
  isTeamGroupPathPresent,
  listTeamGroupPaths,
  type TeamSyncErrorView,
  type TeamSyncMessage,
} from '../../application/state/teamSyncView';
import { checkGroupForProject, listGroupsForProject } from '../../application/state/projects/projectGroupChecks';
import { describeProjectGroupRefusal } from '../../application/state/projects/projectLifecycleView';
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
import { answerServerConflict, answerServerForgotProject, letServerVersionStandHere } from '../../application/state/projects/serverProjectAnswers';
import { forgetServerProjectKeyHere, leaveServerProjectHere } from '../../application/state/clowderServer/serverMembers';
import type { ServerProjectConflict, ServerProjectProblem } from '../../application/state/projects/serverProjectConflicts';
import { useServerProjectTeamSync } from '../../application/state/projects/useProjectTeamSync';
import { useServerProjectState } from '../../application/state/projects/useServerProjectState';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import { serverErrorMessageKey, serverHost } from '../../domain/clowderServer/accounts';
import type { SyncPayload } from '../../domain/sync';
import { normalizeTeamGroupPath, type TeamSyncApplyResult } from '../../domain/teamSync';
import { SettingsSection } from '../settings/settings-ui';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { toast } from '../ui/toast';
import { StatusDot } from '../cloud-sync/CloudSyncControls';
import { formatTeamMessage, TeamGroupPicker, TeamSyncStatusCard, type Translate } from '../cloud-sync/TeamSyncSections';
import { OtherDeviceChangesCard } from './OtherDeviceChanges';
import { useProjectRemovalNoticeToasts } from './ProjectSpaceDialogs';
import { ServerProjectMembers } from './ServerProjectMembers';
import { VPS_DEPLOY_I18N_FALLBACKS, VpsDeployWizard, type VpsDeployCompletedPayload } from './VpsDeployWizard';
import { withProjectWording } from './projectWording';

export interface ServerProjectSettingsProps {
  projectId: ClowderProjectId;
  projectName: string;
  vault: SyncableVaultData;
  importDataFromString: (data: string) => void | Promise<void>;
  onBuildLocalPayload: () => SyncPayload | Promise<SyncPayload>;
  vaultReady: boolean;
  /** Just connected or created here: one round as soon as it can run. */
  syncOnOpen?: boolean;
  /** B5: the project left this device (left, or removed and let go). */
  onLeft?: () => void;
  /** Optional external hook to open the VPS auto-deploy wizard; opens built-in modal when omitted. */
  onOpenVpsDeploy?: () => void;
  /** Optional callback when a newly deployed VPS server finishes setup. */
  onVpsDeployComplete?: (result: VpsDeployCompletedPayload) => void;
  /** Optional mount slot for `ProjectSyncCategoriesPanel` (Clowder v2 selectable sync categories). */
  categoriesSection?: React.ReactNode;
}

/** The label of a kept item: its name when it has one, else its key. */
const conflictLabel = (conflict: ServerProjectConflict): string => {
  const data = (conflict.local ?? conflict.remote) as { label?: unknown; name?: unknown; path?: unknown } | null;
  const label = typeof data?.label === 'string' ? data.label : typeof data?.name === 'string' ? data.name : typeof data?.path === 'string' ? data.path : '';
  return label || conflict.key;
};

/** Rule K: the items left at the server's version until the answer. */
export const ServerConflictsSection: React.FC<{
  t: Translate;
  conflicts: readonly ServerProjectConflict[];
  disabled: boolean;
  /** B5: «Только просмотр» — nothing of this device goes to the server. */
  readOnly?: boolean;
  onAnswer: (conflict: ServerProjectConflict, choice: 'keepMine' | 'takeServer') => void;
}> = ({ t, conflicts, disabled, readOnly = false, onAnswer }) => (
  <SettingsSection title={t('clowderServer.conflicts.title')}>
    <p className="text-xs text-muted-foreground">{t('clowderServer.conflicts.desc')}</p>
    <div className="space-y-2">
      {conflicts.map((conflict) => (
        <div
          key={`${conflict.collection}:${conflict.key}${conflict.held ? ':held' : ''}`}
          data-held={conflict.held ? '' : undefined}
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          data-server-conflict={`${conflict.collection}:${conflict.key}`}
        >
          <div className="min-w-0">
            <div className="truncate font-medium">{conflictLabel(conflict)}</div>
            <div className="text-xs text-muted-foreground">
              {t(`clowderServer.conflicts.kind.${conflict.collection}`)}
              {' · '}
              {t('clowderServer.conflicts.fields', { fields: conflict.fields.join(', ') })}
              {conflict.held ? ` · ${t('clowderServer.conflicts.fromOtherDevice')}` : ''}
              {conflict.removedInProject ? ` · ${t('clowderServer.conflicts.removedInProject')}` : ''}
            </div>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button size="sm" variant="outline" disabled={disabled || readOnly || conflict.collection === 'paths'} onClick={() => onAnswer(conflict, 'keepMine')}>
              {t('clowderServer.conflicts.keepMine')}
            </Button>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => onAnswer(conflict, 'takeServer')}>
              {t('clowderServer.conflicts.takeServer')}
            </Button>
          </div>
        </div>
      ))}
    </div>
  </SettingsSection>
);

/** The problem of the last pull: a change that did not open, or the project key (B4 review CRY-1). */
export const ServerProblemNotice: React.FC<{ t: Translate; problem: ServerProjectProblem; onLetGo?: () => void; onForgetKey?: () => void }> = ({
  t, problem, onLetGo, onForgetKey,
}) => (
  <div role="alert" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
    <div className="flex items-start gap-2">
      <AlertTriangle size={16} className="mt-0.5 shrink-0" />
      <span data-server-problem>
        {problem.reason === 'project_key_unverified'
          ? t('clowderServer.problem.keyUnverified')
          : problem.reason === 'project_key_owner_unknown'
            ? t('clowderServer.problem.keyOwnerUnknown')
            : problem.reason === 'project_key_changed'
              ? t('clowderServer.problem.keyChanged')
              : t('clowderServer.problem.desc', { item: problem.itemId, revision: problem.revision })}
      </span>
    </div>
    {problem.reason === 'project_key_unverified' && onLetGo ? (
      <Button size="sm" variant="outline" onClick={onLetGo}>{t('clowderServer.problem.letGo')}</Button>
    ) : null}
    {problem.reason === 'project_key_owner_unknown' && onForgetKey ? (
      <Button size="sm" variant="outline" onClick={onForgetKey}>{t('clowderServer.problem.forgetKey')}</Button>
    ) : null}
  </div>
);

/** B5: «Только просмотр» — what it means here, and «Вернуть версию сервера» when edits wait. */
export const ServerViewerNotice: React.FC<{ t: Translate; editsWait: boolean; disabled: boolean; onTakeServer: () => void }> = ({
  t, editsWait, disabled, onTakeServer,
}) => (
  <div role="status" className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-server-viewer>
    <p>{t('clowderServer.viewer.desc')}</p>
    {editsWait ? (
      <>
        <p className="text-xs text-muted-foreground">{t('clowderServer.viewer.editsWait')}</p>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onTakeServer}>{t('clowderServer.viewer.takeServer')}</Button>
      </>
    ) : null}
  </div>
);

/** B5: removed from the project, and this device keeps rule K versions of it: the person lets it go. */
export const ServerRemovedNotice: React.FC<{ t: Translate; disabled: boolean; onLetGo: () => void }> = ({ t, disabled, onLetGo }) => (
  <div role="alert" className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-server-removed>
    <p>{t('clowderServer.removed.keptVersions')}</p>
    <Button size="sm" variant="outline" disabled={disabled} onClick={onLetGo}>{t('clowderServer.removed.letGo')}</Button>
  </div>
);

/** С1: the server forgot the project — the two answers, each explained. */
export const ServerForgotAnswers: React.FC<{
  t: Translate;
  disabled: boolean;
  onAnswer: (choice: 'takeServer' | 'uploadMine') => void;
}> = ({ t, disabled, onAnswer }) => (
  <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-server-forgot>
    <p>{t('clowderServer.forgot.desc')}</p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAnswer('takeServer')}>
        {t('clowderServer.forgot.takeServer')}
      </Button>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAnswer('uploadMine')}>
        {t('clowderServer.forgot.uploadMine')}
      </Button>
    </div>
  </div>
);

export const ServerProjectSettings: React.FC<ServerProjectSettingsProps> = ({
  projectId,
  projectName,
  vault,
  importDataFromString,
  onBuildLocalPayload,
  vaultReady,
  syncOnOpen = false,
  onLeft,
  onOpenVpsDeploy,
  onVpsDeployComplete,
  categoriesSection,
}) => {
  const { t: translate } = useI18n();
  const t = useMemo(() => withProjectWording(translate), [translate]);
  const [vpsDeployOpen, setVpsDeployOpen] = useState(false);
  const project = useServerProjectTeamSync(projectId, vault);
  const server = useServerProjectState(projectId);
  useProjectRemovalNoticeToasts();
  const { config, groupPath, setGroupPath, enableJoin, switchToTeamFileGroup, outOfScopeReferences, syncNow } = project;
  const joinDisabled = config.joinDisabled;

  const groupPaths = useMemo(() => listGroupsForProject(listTeamGroupPaths(vault), projectId, groupPath), [groupPath, projectId, vault]);
  const groupMissing = Boolean(groupPath) && !isTeamGroupPathPresent(groupPath, groupPaths);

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

  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [runError, setRunError] = useState<TeamSyncErrorView | null>(null);
  const [lastResult, setLastResult] = useState<TeamSyncMessage | null>(null);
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

  const syncDisabledReason = !vaultReady
    ? t('teamSync.status.vaultLoading')
    : !server.account || server.account.needsLogin
      ? t('teamSync.error.serverNeedsLogin')
      : null;

  const openedSyncRef = useRef(!syncOnOpen);
  useEffect(() => {
    if (openedSyncRef.current || syncDisabledReason !== null) return;
    openedSyncRef.current = true;
    void handleSyncNow();
  }, [handleSyncNow, syncDisabledReason]);

  const roundQuestion = useProjectRoundQuestion(projectId);
  const storedQuestion = running ? null : roundQuestion?.view ?? null;
  const shownError = runError && (!storedQuestion || isProjectRoundQuestionView(runError)) ? runError : storedQuestion;
  const forgot = shownError?.kind === 'skipped' && (shownError as { reason?: string }).reason === 'serverForgotProject';

  // The group (3.2, № 10): a top-level group no other project takes.
  const commitGroupChange = useCallback((
    next: string | null,
    save: (path: string | null) => { groupPath: string | null } = setGroupPath,
  ): boolean => {
    const refusal = next ? checkGroupForProject(next, { projectId, requireTopLevel: true }) : null;
    if (refusal) {
      toast.error(formatTeamMessage(t, describeProjectGroupRefusal(refusal)), t('teamSync.toast.errorTitle'));
      return false;
    }
    try {
      const saved = save(next).groupPath;
      setRunError(null);
      setLastResult(null);
      toast.success(saved ? t('teamSync.group.selectedToast', { group: saved }) : t('teamSync.group.stoppedToast'));
      return true;
    } catch (error) {
      toast.error(formatTeamMessage(t, describeTeamSyncError(error).message), t('teamSync.toast.errorTitle'));
      return false;
    }
  }, [projectId, setGroupPath, t]);
  const pickGroup = useCallback((next: string | null) => {
    if (commitGroupChange(normalizeTeamGroupPath(next) || null) && next && syncDisabledReason === null) void handleSyncNow();
  }, [commitGroupChange, handleSyncNow, syncDisabledReason]);
  const switchToRemoteGroup = useCallback((remote: string) => {
    if (commitGroupChange(remote, switchToTeamFileGroup) && syncDisabledReason === null) void handleSyncNow();
  }, [commitGroupChange, handleSyncNow, switchToTeamFileGroup, syncDisabledReason]);
  const joinFromProject = useCallback(() => {
    try {
      enableJoin();
    } catch (error) {
      toast.error(formatTeamMessage(t, describeTeamSyncError(error).message), t('teamSync.toast.errorTitle'));
      return;
    }
    void handleSyncNow();
  }, [enableJoin, handleSyncNow, t]);

  const viewer = server.server?.role === 'viewer';
  const otherDevice = useOtherDeviceSummary().find((entry) => entry.projectId === projectId) ?? null;
  const answerOtherDevice = useCallback((action: OtherDeviceAnswerAction, shown: OtherDeviceProjectSummary) => {
    // B5: a viewer's edits never reach the server.
    if (viewer && action === 'send') {
      toast.warning(t('clowderServer.viewer.cannotSend'));
      return;
    }
    if (groupPath) void handleSyncNow({ teamOtherDevice: { groupPath, action, marks: shownOtherDeviceMarks(shown) } });
  }, [groupPath, handleSyncNow, t, viewer]);
  const shownReason = shownError?.kind === 'skipped' ? (shownError as { reason?: string }).reason : undefined;
  const [takingServer, setTakingServer] = useState(false);
  const takeServerVersion = useCallback(async () => {
    try {
      await letServerVersionStandHere(projectId);
    } catch (error) {
      toast.error(formatTeamMessage(t, describeTeamSyncError(error).message), t('teamSync.toast.errorTitle'));
      return;
    }
    if (groupPath) void handleSyncNow({ teamTake: { groupPath } });
  }, [groupPath, handleSyncNow, projectId, t]);
  const [lettingGo, setLettingGo] = useState(false);
  const letRemovedGo = useCallback(async () => {
    const result = await leaveServerProjectHere(projectId, {
      force: true,
      vault: { getLocalData: () => localDataRef.current, applyResult },
    });
    if (result.ok === false) {
      toast.error(t(result.reason === 'busy' ? 'clowderServer.removed.busy' : 'clowderServer.removed.failed'), t('teamSync.toast.errorTitle'));
      return;
    }
    toast.success(t('clowderServer.removed.goneHere', { project: projectName }));
    onLeft?.();
  }, [applyResult, onLeft, projectId, projectName, t]);
  // B5 review (recheck 3, P2): the key an owner this device never knew confirmed — taken on the person's word.
  const [forgettingKey, setForgettingKey] = useState(false);
  const forgetKey = useCallback(async () => {
    const result = await forgetServerProjectKeyHere(projectId);
    if (result.ok === false) {
      toast.error(t(serverErrorMessageKey(result.error.code)), t('teamSync.toast.errorTitle'));
      return;
    }
    void handleSyncNow();
  }, [handleSyncNow, projectId, t]);

  const [answering, setAnswering] = useState(false);
  const answerForgot = useCallback(async (choice: 'takeServer' | 'uploadMine') => {
    setAnswering(true);
    try {
      await answerServerForgotProject(projectId, choice);
    } catch (error) {
      toast.error(formatTeamMessage(t, describeTeamSyncError(error).message), t('teamSync.toast.errorTitle'));
      return;
    } finally {
      setAnswering(false);
    }
    void handleSyncNow();
  }, [handleSyncNow, projectId, t]);
  const answerConflict = useCallback(async (conflict: ServerProjectConflict, choice: 'keepMine' | 'takeServer') => {
    setAnswering(true);
    try {
      const outcome = await answerServerConflict(projectId, conflict, choice, () => localDataRef.current);
      if (outcome === 'changed') toast.warning(t('clowderServer.conflicts.changedAgain'));
      if (outcome === 'held') toast.warning(t('clowderServer.conflicts.held'));
      if (outcome === 'heldClosed') toast.warning(t('clowderServer.conflicts.heldClosed'));
      if (outcome === 'refused') toast.warning(t('clowderServer.conflicts.refused'));
    } catch (error) {
      toast.error(formatTeamMessage(t, describeTeamSyncError(error).message), t('teamSync.toast.errorTitle'));
      return;
    } finally {
      setAnswering(false);
      server.reloadConflicts();
    }
    if (choice === 'keepMine') void handleSyncNow();
  }, [handleSyncNow, projectId, server, t]);

  const host = server.account ? serverHost(server.account.url) : null;
  const role = server.server ? t(`clowderServer.role.${server.server.role}`) : null;
  const status = running || server.syncing
    ? 'syncing'
    : shownError || groupMissing || server.conflicts.length > 0 || server.problem
      ? 'error'
      : groupPath && server.account && !server.account.needsLogin
        ? 'connected'
        : 'disconnected';
  const busy = running || answering;

  const vpsDeployTriggerText = translate('vpsDeploy.trigger');
  const vpsDeployTriggerLabel = vpsDeployTriggerText !== 'vpsDeploy.trigger'
    ? vpsDeployTriggerText
    : VPS_DEPLOY_I18N_FALLBACKS['vpsDeploy.trigger'];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card">
            <Server size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-medium [overflow-wrap:anywhere]">{projectName}</span>
              <StatusDot status={status} />
            </div>
            <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {host ? t('clowderServer.projectPage.subtitle', { host, role: role ?? '' }) : t('clowderServer.projectPage.noAccount')}
            </span>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-auto min-h-8 max-w-full shrink-0 gap-1.5 whitespace-normal py-1 text-center [overflow-wrap:anywhere]"
          data-vps-deploy-trigger
          onClick={() => (onOpenVpsDeploy ? onOpenVpsDeploy() : setVpsDeployOpen(true))}
        >
          <Rocket size={14} className="shrink-0" />
          {vpsDeployTriggerLabel}
        </Button>
      </div>

      <TeamSyncStatusCard
        t={t}
        providerName={host ? t('clowderServer.projects.type') : null}
        providerAccount={host ? `${host} · ${server.account?.username ?? ''}` : undefined}
        groupPath={groupPath}
        groupMissing={groupMissing}
        lastSync={server.lastSyncAt ?? undefined}
        disabledReason={syncDisabledReason}
        running={running || server.syncing}
        onSyncNow={() => void handleSyncNow()}
        runError={shownError}
        lastResult={lastResult}
        managerError={null}
        onSwitchGroup={switchToRemoteGroup}
        onMergeIntoTeam={(group) => {
          if (normalizeTeamGroupPath(groupPath) !== normalizeTeamGroupPath(group) && !commitGroupChange(group)) return;
          void handleSyncNow({ teamMerge: { groupPath: group } });
        }}
        onResolveCopies={(group, choice) => void handleSyncNow({ teamCopies: { groupPath: group, choice } })}
        onDeclineJoin={() => commitGroupChange(null)}
        onTakeTeamVersion={(group) => void handleSyncNow({ teamTake: { groupPath: group } })}
        onKeepTeamGroup={(group) => pickGroup(group)}
        onShareGroup={(group, replacesGroupPath) => void handleSyncNow({ teamReplace: { groupPath: group, replacesGroupPath } })}
        onConfirmShrink={() => void handleSyncNow({ overrideShrink: true })}
        onResolveForeign={(answer) => {
          if (groupPath) void handleSyncNow({ teamForeign: { groupPath, ...answer } });
        }}
        onKeepCollisions={() => {
          if (groupPath) void handleSyncNow({ teamKeepCollisions: { groupPath } });
        }}
        onSplitCopies={() => {
          if (groupPath) void handleSyncNow({ teamSplitCopies: { groupPath } });
        }}
        projectId={projectId}
        projectFileName={null}
        actionsDisabled={syncDisabledReason !== null}
      />

      {viewer ? (
        <ServerViewerNotice t={t} editsWait={shownReason === 'serverReadOnly'} disabled={busy || syncDisabledReason !== null} onTakeServer={() => setTakingServer(true)} />
      ) : null}
      <ConfirmDialog
        open={takingServer}
        title={t('clowderServer.viewer.takeServerTitle')}
        message={t('clowderServer.viewer.takeServerDesc')}
        confirmLabel={t('clowderServer.viewer.takeServer')}
        destructive
        busy={busy}
        onOpenChange={setTakingServer}
        onConfirm={() => {
          setTakingServer(false);
          void takeServerVersion();
        }}
      />

      {shownReason === 'serverProjectRemoved' ? <ServerRemovedNotice t={t} disabled={busy} onLetGo={() => void letRemovedGo()} /> : null}

      {forgot ? <ServerForgotAnswers t={t} disabled={busy} onAnswer={(choice) => void answerForgot(choice)} /> : null}

      {server.problem ? (
        <ServerProblemNotice
          t={t}
          problem={server.problem}
          onLetGo={busy ? undefined : () => setLettingGo(true)}
          onForgetKey={busy ? undefined : () => setForgettingKey(true)}
        />
      ) : null}
      <ConfirmDialog
        open={forgettingKey}
        title={t('clowderServer.problem.forgetKeyTitle', { project: projectName })}
        message={t('clowderServer.problem.forgetKeyDesc')}
        confirmLabel={t('clowderServer.problem.forgetKey')}
        destructive
        onOpenChange={setForgettingKey}
        onConfirm={() => {
          setForgettingKey(false);
          void forgetKey();
        }}
      />
      <ConfirmDialog
        open={lettingGo}
        title={t('clowderServer.problem.letGoTitle', { project: projectName })}
        message={server.conflicts.length > 0
          ? `${t('clowderServer.problem.letGoDesc')}\n${t('clowderServer.leave.keptVersions', { count: server.conflicts.length })}`
          : t('clowderServer.problem.letGoDesc')}
        confirmLabel={t('clowderServer.problem.letGo')}
        destructive
        onOpenChange={setLettingGo}
        onConfirm={() => {
          setLettingGo(false);
          void letRemovedGo();
        }}
      />

      {server.conflicts.length > 0 ? (
        <ServerConflictsSection t={t} conflicts={server.conflicts} disabled={busy} readOnly={viewer} onAnswer={(conflict, choice) => void answerConflict(conflict, choice)} />
      ) : null}

      {otherDevice && groupPath ? (
        <OtherDeviceChangesCard t={t} summary={otherDevice} disabled={running || syncDisabledReason !== null} onAnswer={answerOtherDevice} />
      ) : null}

      <TeamGroupPicker
        t={t}
        groupPath={groupPath}
        groupPaths={groupPaths}
        groupMissing={groupMissing}
        references={outOfScopeReferences}
        onChange={pickGroup}
        joinDisabled={joinDisabled}
        onJoin={joinFromProject}
        joinUnavailable={syncDisabledReason !== null || running}
      />

      {categoriesSection ? (
        <div className="min-w-0" data-server-categories-slot>
          {categoriesSection}
        </div>
      ) : null}

      {shownReason !== 'serverProjectRemoved' ? (
        <ServerProjectMembers
          t={t}
          projectId={projectId}
          projectName={projectName}
          vault={vault}
          disabled={running || syncDisabledReason !== null}
          keptCount={server.conflicts.length}
          vaultAccess={{ getLocalData: () => localDataRef.current, applyResult }}
          onLeft={() => onLeft?.()}
        />
      ) : null}

      {!onOpenVpsDeploy ? (
        <VpsDeployWizard
          open={vpsDeployOpen}
          onOpenChange={setVpsDeployOpen}
          vault={vault}
          onComplete={onVpsDeployComplete}
        />
      ) : null}
    </div>
  );
};

export default ServerProjectSettings;
