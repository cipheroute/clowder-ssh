/**
 * Presentational pieces of the Team tab (fork: Clowder team sync).
 * State and actions live in TeamSyncSettings; these only render.
 */
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Key,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';

import type { TeamSyncErrorView, TeamSyncMessage } from '../../application/state/teamSyncView';
import type { TeamOutOfScopeReference } from '../../domain/teamSync';
import {
  clowderProjectFileNameForUid,
  FREEDOM_PROJECT_ID,
} from '../../domain/clowderProjects'; // Fork (clowder projects, 7.2)
import { useProjectSpaces } from '../projects/useProjectSpaceGuard'; // Fork (clowder projects, 7.2)
import {
  describeTeamJoinChoices,
  describeTeamOutOfScopeReference,
  isTeamChangedOnlyConflict,
  isTeamOtherGroupConflict,
  isTeamSameNameConflict,
} from '../../application/state/teamSyncView';
import { formatLastSync, type SecurityState } from '../../domain/sync';
import { cn } from '../../lib/utils';
import { Select, SettingCard, SettingRow, SettingsSection } from '../settings/settings-ui';
import { Button } from '../ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';

export type Translate = (key: string, values?: Record<string, string | number>) => string;

export const formatTeamMessage = (t: Translate, message: TeamSyncMessage): string => {
  if (!message.valueKeys && !message.valueLists) return t(message.key, message.values);
  const translated: Record<string, string> = {};
  for (const [name, key] of Object.entries(message.valueKeys ?? {})) translated[name] = t(key);
  for (const [name, items] of Object.entries(message.valueLists ?? {})) {
    translated[name] = items.map((item) => formatTeamMessage(t, item)).join(', ');
  }
  return t(message.key, { ...message.values, ...translated });
};

const NOT_SELECTED_VALUE = '__team_group_not_selected__';
const MAX_VISIBLE_REFERENCES = 8;
/** Fork (clowder projects, 1.1.1 k4): a sm button whose label carries a project or group name wraps instead of widening the settings column. */
const WRAP_SM_BUTTON = 'h-auto min-h-9 max-w-full whitespace-normal py-1.5 text-center [overflow-wrap:anywhere]';
/** Fork (clowder projects, 1.1.1 k4): a status value (cloud account, group path) wraps within a cap, so its label keeps its room. */
const STATUS_VALUE = 'block max-w-[22rem] text-right [overflow-wrap:anywhere]';

// ---------------------------------------------------------------------------
// About
// ---------------------------------------------------------------------------

export const TeamSyncAboutCard: React.FC<{ t: Translate }> = ({ t }) => (
  <SettingCard padded className="space-y-2 bg-muted/20">
    <div className="text-sm font-medium">{t('teamSync.about.title')}</div>
    <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
      <li>{t('teamSync.about.shared')}</li>
      <li>{t('teamSync.about.notShared')}</li>
      <li>{t('teamSync.about.dragDrop')}</li>
      <li>{t('teamSync.about.separate')}</li>
    </ul>
  </SettingCard>
);

// ---------------------------------------------------------------------------
// Status + Sync now
// ---------------------------------------------------------------------------

// Fork (clowder projects, A4): also the cards of the «Проекты» list.
export const formatLastSyncLabel = (t: Translate, timestamp?: number): string => {
  if (!timestamp) return t('cloudSync.lastSync.never');
  const diff = Date.now() - timestamp;
  if (diff < 60_000) return t('cloudSync.lastSync.justNow');
  if (diff < 3_600_000) return t('cloudSync.lastSync.minutesAgo', { minutes: Math.floor(diff / 60_000) });
  return formatLastSync(timestamp);
};

export interface TeamSyncStatusCardProps {
  t: Translate;
  providerName: string | null;
  providerAccount?: string;
  groupPath: string | null;
  groupMissing: boolean;
  lastSync?: number;
  /** Why "Sync now" is disabled, or null when it can run. */
  disabledReason: string | null;
  running: boolean;
  onSyncNow: () => void;
  runError: TeamSyncErrorView | null;
  lastResult: TeamSyncMessage | null;
  /** Error recorded by the team manager in this window (raw text). */
  managerError: string | null;
  onSwitchGroup: (groupPath: string) => void;
  /** Join confirmation: share the existing local group with the team. */
  onMergeIntoTeam?: (groupPath: string) => void;
  /** Copies of team items outside the group: take them into it, or keep them private. */
  onResolveCopies?: (groupPath: string, choice: 'take' | 'keepPrivate') => void;
  /** Join confirmation: do not join (the same as choosing "Not selected"). */
  onDeclineJoin?: () => void;
  /** Copies changed here: the team versions replace them, then join (fix6, R2). */
  onTakeTeamVersion?: (groupPath: string) => void;
  /** The picked group is not the team file's: keep the team file's group shared (fix6, R6). */
  onKeepTeamGroup?: (teamGroupPath: string) => void;
  /**
   * The picked group is not the team file's: share it, replacing the team
   * file of the group the question named (R6; fix8 V7-A1: never "merge").
   */
  onShareGroup?: (groupPath: string, replacesGroupPath: string) => void;
  /** Shrink guard: send the blocked upload anyway. */
  onConfirmShrink?: () => void;
  /**
   * Fork (clowder projects, A2d, 3.6 п. 6): the answer to `foreignCredentials`
   * — «Добавить в проект» (`confirmOtherProjects`: the second confirmation;
   * `olderCopy`: the answer about an older copy; `unlinkRemoved`: the
   * references to items removed in the project go too, A3b) or «Снять ссылку».
   */
  onResolveForeign?: (answer: {
    action: 'addToProject' | 'unlink';
    confirmOtherProjects?: boolean;
    olderCopy?: 'use' | 'new';
    unlinkRemoved?: boolean;
  }) => void;
  /** Fork (clowder projects, A2d, 3.4a): «Взять версию проекта, мой — личной копией». */
  onKeepCollisions?: () => void;
  /** Fork (clowder projects, A4, 3.4): «Отделить копию для «B»» — this project gets its own copies of the other project's items. */
  onSplitCopies?: () => void;
  /** Fork (clowder projects, A4): the project of the card (Freedom: 'team'). */
  projectId?: string;
  /** Fork (clowder projects): remote uid shown on the page ('team' or 'p…'). */
  projectUid?: string;
  /** Fork (clowder projects): remote file name ('netcatty-team-vault.json' or 'clowder-project-<uid>.json'). */
  projectFileName?: string | null;
  /** Actions that read this window's vault are unavailable (still loading...). */
  actionsDisabled?: boolean;
}

const CopyableProjectValue: React.FC<{
  t: Translate;
  value: string;
  field: 'projectId' | 'projectFile';
}> = ({ t, value, field }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; the value remains selectable.
    }
  };

  const label = copied ? t('teamSync.status.copied') : t('teamSync.status.copy');

  return (
    <div className="flex min-w-0 max-w-[22rem] flex-wrap items-center justify-end gap-2">
      <code
        data-project-copy-value={field}
        className="min-w-0 max-w-full font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]"
      >
        {value}
      </code>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-auto min-h-7 shrink-0 gap-1 px-2 py-1 text-xs whitespace-normal"
        data-project-copy-button={field}
        aria-label={label}
        title={label}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        {label}
      </Button>
    </div>
  );
};

export const TeamSyncStatusCard: React.FC<TeamSyncStatusCardProps> = ({
  t,
  providerName,
  providerAccount,
  groupPath,
  groupMissing,
  lastSync,
  disabledReason,
  running,
  onSyncNow,
  runError,
  lastResult,
  managerError,
  onSwitchGroup,
  onMergeIntoTeam,
  onResolveCopies,
  onDeclineJoin,
  onTakeTeamVersion,
  onKeepTeamGroup,
  onShareGroup,
  onConfirmShrink,
  onResolveForeign,
  onKeepCollisions,
  onSplitCopies,
  projectId = FREEDOM_PROJECT_ID,
  projectUid,
  projectFileName,
  actionsDisabled = false,
}) => {
  const resolvedProjectId = projectUid ?? projectId;
  const resolvedFileName = projectFileName === undefined ? clowderProjectFileNameForUid(resolvedProjectId) : projectFileName;
  return (
  <SettingsSection title={t('teamSync.status.title')}>
    <SettingCard divided>
      <SettingRow label={t('teamSync.status.cloud')}>
        <span className={cn(STATUS_VALUE, 'text-sm text-muted-foreground')}>
          {providerName
            ? providerAccount ? `${providerName} · ${providerAccount}` : providerName
            : t('cloudSync.provider.notConnected')}
        </span>
      </SettingRow>
      <SettingRow label={t('teamSync.status.group')}>
        <span className={cn(STATUS_VALUE, 'text-sm', groupMissing ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground')}>
          {groupPath ?? t('teamSync.group.none')}
        </span>
      </SettingRow>
      <SettingRow label={t('teamSync.status.lastSync')}>
        <span className="text-sm text-muted-foreground">{formatLastSyncLabel(t, lastSync)}</span>
      </SettingRow>
      <SettingRow label={t('teamSync.status.projectId')}>
        <CopyableProjectValue t={t} value={resolvedProjectId} field="projectId" />
      </SettingRow>
      {resolvedFileName ? (
        <SettingRow label={t('teamSync.status.projectFile')}>
          <CopyableProjectValue t={t} value={resolvedFileName} field="projectFile" />
        </SettingRow>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3 py-3">
        <div className="min-w-0 flex-1 text-xs text-muted-foreground">
          {disabledReason ?? t('teamSync.status.autoHint')}
        </div>
        <Button
          size="sm"
          className="gap-1.5"
          onClick={onSyncNow}
          disabled={running || disabledReason !== null}
        >
          {running ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          {running ? t('teamSync.status.syncing') : t('teamSync.status.syncNow')}
        </Button>
      </div>
    </SettingCard>

    {runError ? (
      <div
        role="alert"
        className={cn(
          'flex flex-col gap-2 rounded-lg border p-3 text-sm',
          runError.kind === 'mismatch'
            || runError.kind === 'skipped'
            || runError.kind === 'joinConfirm'
            || runError.kind === 'shrinkBlocked'
            || runError.kind === 'foreign' // Fork (clowder projects, A2d)
            || runError.kind === 'collision'
            ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
            : 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400',
        )}
      >
        <div className="flex items-start gap-2">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{formatTeamMessage(t, runError.message)}</span>
        </div>
        {runError.kind === 'mismatch' && runError.remoteGroupPath ? (
          <div>
            <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} onClick={() => onSwitchGroup(runError.remoteGroupPath)}>
              {t('teamSync.status.switchGroup', { group: runError.remoteGroupPath })}
            </Button>
          </div>
        ) : null}
        {runError.kind === 'joinConfirm' ? (
          <TeamJoinChoices
            t={t}
            view={runError}
            disabled={running || actionsDisabled}
            onMergeIntoTeam={onMergeIntoTeam}
            onResolveCopies={onResolveCopies}
            onDeclineJoin={onDeclineJoin}
            onTakeTeamVersion={onTakeTeamVersion}
            onKeepTeamGroup={onKeepTeamGroup}
            onShareGroup={onShareGroup}
          />
        ) : null}
        {/* Fork (clowder projects, A2d, 3.6 п. 6 / 3.4a) */}
        {runError.kind === 'foreign' && onResolveForeign ? (
          <ProjectForeignChoices t={t} view={runError} disabled={running || actionsDisabled} onResolve={onResolveForeign} projectId={projectId} />
        ) : null}
        {runError.kind === 'collision' && onKeepCollisions ? (
          <div>
            <Button size="sm" variant="outline" disabled={running || actionsDisabled} onClick={onKeepCollisions}>
              {t('teamSync.collision.keepPersonal')}
            </Button>
          </div>
        ) : null}
        {/* Fork (clowder projects, A4, 3.4): the other project's items get this project's own copies. */}
        {runError.kind === 'skipped' && runError.reason === 'idInOtherProject' && runError.split && !runError.split.needs && onSplitCopies ? (
          <div>
            <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} disabled={running || actionsDisabled} onClick={onSplitCopies}>
              {t('teamSync.split.action', { project: runError.split.projectName || '?' })}
            </Button>
          </div>
        ) : null}
        {runError.kind === 'shrinkBlocked' && onConfirmShrink ? (
          <div>
            <Button
              size="sm"
              variant="outline"
              disabled={running || actionsDisabled}
              onClick={onConfirmShrink}
            >
              {t('teamSync.error.shrinkConfirm')}
            </Button>
          </div>
        ) : null}
        {!(
          (runError.kind === 'mismatch' && runError.remoteGroupPath)
          || runError.kind === 'joinConfirm'
          || (runError.kind === 'foreign' && onResolveForeign)
          || (runError.kind === 'collision' && onKeepCollisions)
          || (runError.kind === 'skipped' && runError.reason === 'idInOtherProject' && runError.split && !runError.split.needs && onSplitCopies)
          || (runError.kind === 'shrinkBlocked' && onConfirmShrink)
        ) ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className={cn(WRAP_SM_BUTTON, 'gap-1.5')}
              disabled={running || disabledReason !== null}
              onClick={onSyncNow}
            >
              {running ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              {t('teamSync.status.retry')}
            </Button>
          </div>
        ) : null}
      </div>
    ) : lastResult ? (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <ShieldCheck size={14} className="shrink-0 text-green-500" />
        {formatTeamMessage(t, lastResult)}
      </p>
    ) : managerError ? (
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-red-500">
        <p className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
          {t('teamSync.status.lastError', { message: managerError })}
        </p>
        <Button
          size="sm"
          variant="outline"
          className={cn(WRAP_SM_BUTTON, 'gap-1.5')}
          disabled={running || disabledReason !== null}
          onClick={onSyncNow}
        >
          {running ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          {t('teamSync.status.retry')}
        </Button>
      </div>
    ) : null}
  </SettingsSection>
  );
};

/**
 * Fork (clowder projects, A2d, 3.6 п. 6): the answers to `foreignCredentials`.
 * «Добавить в проект» (for removed ids only «Снять ссылку»); a copy from
 * another project asks the second confirmation, an older copy «Использовать
 * её / Сделать новую».
 */
const ProjectForeignChoices: React.FC<{
  t: Translate;
  view: Extract<TeamSyncErrorView, { kind: 'foreign' }>;
  disabled: boolean;
  onResolve: NonNullable<TeamSyncStatusCardProps['onResolveForeign']>;
  /** The project of the card (Freedom: 'team'). */
  projectId: string;
}> = ({ t, view, disabled, onResolve, projectId }) => {
  // 7.2: «Добавить в проект» first names what the members will see, with the secrets (here: the settings
  // window has no window of the spaces).
  const [confirming, setConfirming] = useState(false);
  useEffect(() => setConfirming(false), [view]);
  const projectName = useProjectSpaces().names[projectId] ?? projectId;
  // Fork (clowder projects, A3b, 3.13, 7.2): a mixed question — «Добавить в проект» names the removed items and removes their references too
  // (the only action they have), so one answer settles the question.
  const removedNote = view.removedLabels?.length
    ? <p className="text-xs">{t('teamSync.foreign.addRemovedUnlink', { items: view.removedLabels.join(', '), project: projectName })}</p>
    : null;
  const withRemoved = view.removedLabels?.length ? { unlinkRemoved: true } : {};
  if (confirming) {
    return (
      <>
        <p className="text-xs">{t('teamSync.foreign.addConfirm', { items: (view.addLabels ?? []).join(', '), project: projectName })}</p>
        {removedNote}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={disabled} data-answer="confirm" onClick={() => {
            setConfirming(false);
            onResolve({ action: 'addToProject', ...withRemoved });
          }}>
            {t('projects.space.addAll.confirm')}
          </Button>
          <Button size="sm" variant="outline" disabled={disabled} data-answer="cancel" onClick={() => setConfirming(false)}>
            {t('common.cancel')}
          </Button>
        </div>
      </>
    );
  }
  return (
    <>
      {view.needs === 'confirmOtherProjects' ? <p className="text-xs">{t('teamSync.foreign.otherProject')}</p> : null}
      {view.needs === 'olderCopy' && view.olderCopy ? (
        <p className="text-xs">{t('teamSync.foreign.olderCopy', { item: view.olderCopy.label, copies: view.olderCopy.copies.join(', ') })}</p>
      ) : null}
      {view.canAdd && (view.needs === 'confirmOtherProjects' || view.needs === 'olderCopy') ? removedNote : null}
      <div className="flex flex-wrap gap-2">
        {view.canAdd && view.needs === 'confirmOtherProjects' ? (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => onResolve({ action: 'addToProject', confirmOtherProjects: true, ...withRemoved })}>
            {t('teamSync.foreign.confirmOtherProject')}
          </Button>
        ) : view.canAdd && view.needs === 'olderCopy' ? (
          <>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => onResolve({ action: 'addToProject', olderCopy: 'use', ...withRemoved })}>
              {t('projects.space.olderCopy.use')}
            </Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => onResolve({ action: 'addToProject', olderCopy: 'new', ...withRemoved })}>
              {t('projects.space.olderCopy.new')}
            </Button>
          </>
        ) : view.canAdd && view.needs !== 'unreadableSecret' ? (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => setConfirming(true)}>
            {t('teamSync.foreign.addToProject')}
          </Button>
        ) : null}
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onResolve({ action: 'unlink' })}>
          {t('teamSync.foreign.unlink')}
        </Button>
      </div>
    </>
  );
};

/**
 * The choices of a join / copies confirmation:
 * - a same-named local group: rename it first, or "Merge into team";
 * - only copies or settings changed here: "Merge into team", "Take the team
 *   version" (fix6, R2) or "Don't join";
 * - a group the team file is not for: "Share X" or "Keep Y shared" (R6);
 * - local copies of team items outside the group: "Take team copies" or
 *   "Keep mine private";
 * - while joining: "Don't join" (the same as "Not selected").
 */
const TeamJoinChoices: React.FC<{
  t: Translate;
  view: Extract<TeamSyncErrorView, { kind: 'joinConfirm' }>;
  disabled: boolean;
  onMergeIntoTeam?: (groupPath: string) => void;
  onResolveCopies?: (groupPath: string, choice: 'take' | 'keepPrivate') => void;
  onDeclineJoin?: () => void;
  onTakeTeamVersion?: (groupPath: string) => void;
  onKeepTeamGroup?: (teamGroupPath: string) => void;
  onShareGroup?: (groupPath: string, replacesGroupPath: string) => void;
}> = ({ t, view, disabled, onMergeIntoTeam, onResolveCopies, onDeclineJoin, onTakeTeamVersion, onKeepTeamGroup, onShareGroup }) => {
  const group = view.conflict.groupPath;
  const sameName = isTeamSameNameConflict(view.conflict);
  const teamGroup = isTeamOtherGroupConflict(view.conflict) ? view.conflict.teamFileGroupPath ?? null : null;
  if (teamGroup) {
    return (
      <>
        <p className="text-xs">{formatTeamMessage(t, describeTeamJoinChoices(view.conflict))}</p>
        <div className="flex flex-wrap gap-2">
          {onShareGroup ? (
            <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} disabled={disabled} onClick={() => onShareGroup(group, teamGroup)}>
              {t('teamSync.join.shareGroup', { group })}
            </Button>
          ) : null}
          {onKeepTeamGroup ? (
            <Button size="sm" variant="outline" className={WRAP_SM_BUTTON} disabled={disabled} onClick={() => onKeepTeamGroup(teamGroup)}>
              {t('teamSync.join.keepTeamGroup', { teamGroup })}
            </Button>
          ) : null}
        </div>
      </>
    );
  }
  return (
    <>
      {view.note ? <p className="text-xs">{formatTeamMessage(t, view.note)}</p> : null}
      {/* Fork (clowder projects, A3b, 3.13 п. 6): removed in the project, another version here. */}
      {view.removedNote ? <p className="text-xs">{formatTeamMessage(t, view.removedNote)}</p> : null}
      <p className="text-xs">
        {sameName
          ? formatTeamMessage(t, describeTeamJoinChoices(view.conflict))
          : t('teamSync.join.copiesChoices', { group })}
      </p>
      <div className="flex flex-wrap gap-2">
        {sameName && onMergeIntoTeam ? (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => onMergeIntoTeam(group)}>
            {t('teamSync.join.merge')}
          </Button>
        ) : null}
        {isTeamChangedOnlyConflict(view.conflict) && onTakeTeamVersion ? (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => onTakeTeamVersion(group)}>
            {t('teamSync.join.takeTeam')}
          </Button>
        ) : null}
        {!sameName && onResolveCopies ? (
          <>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => onResolveCopies(group, 'take')}>
              {t('teamSync.join.takeCopies')}
            </Button>
            <Button size="sm" variant="outline" disabled={disabled} onClick={() => onResolveCopies(group, 'keepPrivate')}>
              {t('teamSync.join.keepPrivate')}
            </Button>
          </>
        ) : null}
        {view.joining && onDeclineJoin ? (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={onDeclineJoin}>
            {t('teamSync.join.decline')}
          </Button>
        ) : null}
      </div>
    </>
  );
};

// ---------------------------------------------------------------------------
// Group picker
// ---------------------------------------------------------------------------

export const TeamGroupPicker: React.FC<{
  t: Translate;
  groupPath: string | null;
  groupPaths: readonly string[];
  groupMissing: boolean;
  references: readonly TeamOutOfScopeReference[];
  onChange: (groupPath: string | null) => void;
  /** "Not selected" was chosen: joining from the team file is off. */
  joinDisabled?: boolean;
  /** Turn joining back on and sync (shown while joining is off). */
  onJoin?: () => void;
  /** Join is unavailable right now (no key, no cloud, vault loading, running). */
  joinUnavailable?: boolean;
}> = ({
  t,
  groupPath,
  groupPaths,
  groupMissing,
  references,
  onChange,
  joinDisabled = false,
  onJoin,
  joinUnavailable = false,
}) => {
  const options = [
    { value: NOT_SELECTED_VALUE, label: t('teamSync.group.none') },
    ...(groupPath && groupMissing
      ? [{ value: groupPath, label: t('teamSync.group.missingOption', { group: groupPath }) }]
      : []),
    ...groupPaths.map((path) => ({ value: path, label: path })),
  ];
  return (
    <SettingsSection title={t('teamSync.group.title')}>
      <SettingCard>
        <SettingRow label={t('teamSync.group.label')} description={t('teamSync.group.desc')}>
          <Select
            className="w-full max-w-[22rem]" // Fork (clowder projects, 1.1.1 k4): w-full drops min-w-max, so a long path truncates at the cap instead of leaving the card
            value={groupPath ?? NOT_SELECTED_VALUE}
            options={options}
            onChange={(value) => onChange(value === NOT_SELECTED_VALUE ? null : value)}
          />
        </SettingRow>
      </SettingCard>
      {groupMissing && groupPath ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{t('teamSync.group.missing', { group: groupPath })}</span>
        </div>
      ) : null}
      {!groupPath && joinDisabled ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">{t('teamSync.group.optedOut')}</p>
          {onJoin ? (
            <Button size="sm" variant="outline" disabled={joinUnavailable} onClick={onJoin}>
              {t('teamSync.group.joinButton')}
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {groupPath ? t('teamSync.group.stopHint') : t('teamSync.group.joinHint')}
        </p>
      )}
      {references.length > 0 ? <TeamOutOfScopeList t={t} references={references} /> : null}
    </SettingsSection>
  );
};

export const TeamOutOfScopeList: React.FC<{
  t: Translate;
  references: readonly TeamOutOfScopeReference[];
}> = ({ t, references }) => {
  const visible = references.slice(0, MAX_VISIBLE_REFERENCES);
  const hidden = references.length - visible.length;
  return (
    <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300">
      <div className="flex items-center gap-2 text-sm font-medium">
        <AlertTriangle size={16} className="shrink-0" />
        {t('teamSync.outOfScope.title')}
      </div>
      <ul className="list-disc space-y-1 pl-6 text-xs">
        {visible.map((reference, index) => (
          <li key={`${reference.kind}:${index}`} className="break-words">
            {formatTeamMessage(t, describeTeamOutOfScopeReference(reference))}
          </li>
        ))}
        {hidden > 0 ? <li>{t('teamSync.outOfScope.more', { count: hidden })}</li> : null}
      </ul>
      <p className="text-xs opacity-90">{t('teamSync.outOfScope.hint')}</p>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Master key (when a key exists; NO_KEY renders GatekeeperScreen)
// ---------------------------------------------------------------------------

export const TeamKeyCard: React.FC<{
  t: Translate;
  securityState: SecurityState;
  onUnlock: () => void;
  onChangeKey: () => void;
  /** The key change syncs this window's vault: off while it is loading. */
  changeDisabled?: boolean;
}> = ({ t, securityState, onUnlock, onChangeKey, changeDisabled = false }) => {
  const locked = securityState === 'LOCKED';
  return (
    <SettingCard>
      <SettingRow
        label={locked ? t('teamSync.key.locked') : t('teamSync.key.ready')}
        description={t('teamSync.key.readyDesc')}
      >
        {locked ? (
          <Button size="sm" variant="outline" className="gap-1.5" onClick={onUnlock}>
            <Lock size={14} />
            {t('cloudSync.unlock.unlockButton')}
          </Button>
        ) : (
          <Button size="sm" variant="ghost" className="gap-1.5" onClick={onChangeKey} disabled={changeDisabled}>
            <Key size={14} />
            {t('cloudSync.changeKey')}
          </Button>
        )}
      </SettingRow>
    </SettingCard>
  );
};

// ---------------------------------------------------------------------------
// Backblaze B2 setup hint
// ---------------------------------------------------------------------------

export const TeamB2SetupHint: React.FC<{ t: Translate }> = ({ t }) => {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-lg border bg-muted/20">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium"
        >
          <ChevronRight size={14} className={cn('shrink-0 transition-transform', open && 'rotate-90')} />
          {t('teamSync.b2.title')}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 px-4 pb-4 text-xs text-muted-foreground">
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>{t('teamSync.b2.step1')}</li>
          <li>{t('teamSync.b2.step2')}</li>
          <li>{t('teamSync.b2.step3')}</li>
          <li>{t('teamSync.b2.step4')}</li>
        </ol>
        <p>{t('teamSync.b2.note')}</p>
      </CollapsibleContent>
    </Collapsible>
  );
};
