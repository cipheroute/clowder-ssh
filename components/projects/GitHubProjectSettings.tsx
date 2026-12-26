/**
 * GitHub Private Repo E2E sync — project settings page.
 *
 * Renders:
 * - Project header with clickable GitHub repo link (owner/repo), plain-language
 *   role badge ("Lead / Admin", "Editor", "View Only"), sync status dot, and
 *   encryption key version badge.
 * - Clear "View Only" banner when `role === 'read'`.
 * - Sync status card with "Sync Now" button.
 * - Clean mount slot `categoriesSection?: React.ReactNode` for
 *   `ProjectSyncCategoriesPanel` (worker #12).
 * - Members & access (`GitHubProjectMembers`).
 * - Sync history & snapshot restore (`GitHubProjectHistory`).
 * - Safe "Leave / Disconnect Project" flow (keeps local items as personal,
 *   never deletes anything on GitHub).
 */
import {
  AlertTriangle,
  ExternalLink,
  Eye,
  Github,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
} from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';

import { useI18n } from '../../application/i18n/I18nProvider';
import { clearGitHubProjectMemoryState } from '../../application/state/projects/githubRepoManager';
import { leaveProject } from '../../application/state/projects/projectLifecycle';
import { createWindowProjectLifecycleEnvironment } from '../../application/state/projects/projectLifecycleEnvironment';
import { useApplicationBackend } from '../../application/state/useApplicationBackend';
import type { SyncableVaultData } from '../../application/syncPayload';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import type { SecretItem } from '../../domain/clowderServer/members';
import type { GitHubProjectRecord, GitHubRole } from '../../domain/githubRepoContract';
import type { NetcattyGitHubRepoBridge } from '../../types/global/netcatty-bridge-github-repo';
import { cn } from '../../lib/utils';
import { StatusDot } from '../cloud-sync/CloudSyncControls';
import { formatLastSyncLabel, type Translate } from '../cloud-sync/TeamSyncSections';
import { SettingCard, SettingsSection } from '../settings/settings-ui';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { toast } from '../ui/toast';
import {
  GitHubProjectHistory,
  type GitHubCommitSnapshotData,
} from './GitHubProjectHistory';
import {
  formatGitHubRoleLabel,
  GitHubProjectMembers,
  GitHubRoleBadge,
  type GitHubKeyRotationResult,
} from './GitHubProjectMembers';

const WRAP_SM_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1 text-center [overflow-wrap:anywhere]';

function getDefaultGitHubRepoBridge(): NetcattyGitHubRepoBridge | undefined {
  const scope = (typeof window !== 'undefined' ? window : globalThis) as {
    netcatty?: NetcattyBridge;
  };
  return scope.netcatty?.githubRepo;
}

function interpolate(template: string, values?: Record<string, string | number>): string {
  if (!values) return template;
  return template
    .replace(/\{\{(\w+)\}\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])))
    .replace(/\{(\w+)\}/g, (_match, key) => (values[key] === undefined ? '' : String(values[key])));
}

function tx(
  t: Translate,
  key: string,
  fallback: string,
  values?: Record<string, string | number>,
): string {
  const translated = t(key, values);
  return translated !== key ? translated : interpolate(fallback, values);
}

export type GitHubProjectSyncStatus = 'connected' | 'syncing' | 'error' | 'disconnected';

export interface GitHubProjectSettingsProps {
  project: GitHubProjectRecord;
  /** Optional role override (defaults to `project.role`). */
  role?: GitHubRole;
  /** Optional keyVersion override (defaults to `project.keyVersion`). */
  keyVersion?: number;
  /** Vault data used to compute the post-removal "Secrets to rotate" checklist. */
  vault?: SyncableVaultData;
  /** Shared group path associated with this project (optional). */
  groupPath?: string | null;
  /** Optional explicit secret items for the post-removal rotation checklist. */
  secretItems?: readonly SecretItem[];
  /** Sync status overrides driven by the sync manager / parent tab. */
  syncStatus?: GitHubProjectSyncStatus;
  syncing?: boolean;
  lastSyncAt?: number | null;
  syncError?: string | null;
  disabledReason?: string | null;
  vaultReady?: boolean;
  /** Called when the user clicks "Sync Now". */
  onSyncNow?: () => void | Promise<void>;
  /** Mount slot for `ProjectSyncCategoriesPanel` (worker #12). */
  categoriesSection?: React.ReactNode;
  /** Called when the user confirms restoring a historical commit snapshot. */
  onRestoreSnapshot?: (snapshot: GitHubCommitSnapshotData) => void | Promise<void>;
  /** Called when removing a member rotates the project encryption key. */
  onKeyRotated?: (result: GitHubKeyRotationResult) => void;
  /** Optional custom disconnect/leave handler; defaults to safe local disconnect via `leaveProject`. */
  onLeave?: (projectId: ClowderProjectId) => void | Promise<void>;
  /** Called after the project has been disconnected from this device. */
  onLeft?: () => void;
  /** Optional visibility toggles for embedded sub-sections. */
  hideMembers?: boolean;
  hideHistory?: boolean;
  /** Optional explicit GitHub bridge override (defaults to `window.netcatty?.githubRepo`). */
  bridge?: NetcattyGitHubRepoBridge;
  /** Optional external URL opener (defaults to `window.netcatty?.openExternal` / `window.open`). */
  onOpenExternal?: (url: string) => void | Promise<void>;
}

/** Clear plain-language banner shown to View Only (`role === 'read'`) members. */
export const GitHubViewOnlyBanner: React.FC<{ className?: string }> = ({ className }) => {
  const { t: rawT } = useI18n();
  const t = rawT as Translate;
  return (
    <div
      role="status"
      data-github-viewer-banner
      className={cn(
        'flex min-w-0 items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm',
        className,
      )}
    >
      <Eye size={16} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium [overflow-wrap:anywhere]">
          {tx(t, 'githubProject.viewer.title', 'View Only access')}
        </div>
        <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {tx(
            t,
            'githubProject.viewer.desc',
            'You can connect to shared hosts and use synced project items on this device, but you cannot modify shared project items or push changes to GitHub.',
          )}
        </p>
      </div>
    </div>
  );
};

function buildGitHubRepoUrl(owner: string, repo: string): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function statusTextLabel(t: Translate, status: GitHubProjectSyncStatus): string {
  switch (status) {
    case 'syncing':
      return tx(t, 'githubProject.status.state.syncing', 'Syncing...');
    case 'connected':
      return tx(t, 'githubProject.status.state.connected', 'Connected');
    case 'error':
      return tx(t, 'githubProject.status.state.error', 'Sync issue');
    case 'disconnected':
      return tx(t, 'githubProject.status.state.disconnected', 'Not synced yet');
  }
}

export const GitHubProjectSettings: React.FC<GitHubProjectSettingsProps> = ({
  project,
  role: roleOverride,
  keyVersion: keyVersionOverride,
  vault,
  groupPath,
  secretItems,
  syncStatus,
  syncing = false,
  lastSyncAt,
  syncError = null,
  disabledReason = null,
  vaultReady = true,
  onSyncNow,
  categoriesSection,
  onRestoreSnapshot,
  onKeyRotated,
  onLeave,
  onLeft,
  hideMembers = false,
  hideHistory = false,
  bridge: bridgeProp,
  onOpenExternal,
}) => {
  const { t: rawT } = useI18n();
  const t = rawT as Translate;
  const { openExternal } = useApplicationBackend();
  const bridge = bridgeProp ?? getDefaultGitHubRepoBridge();

  const effectiveRole: GitHubRole = roleOverride ?? project.role;
  const baseKeyVersion = keyVersionOverride ?? project.keyVersion;
  const [rotatedKeyVersion, setRotatedKeyVersion] = useState<number | null>(null);
  const [localSyncing, setLocalSyncing] = useState(false);
  const [localLastSyncAt, setLocalLastSyncAt] = useState<number | null>(null);
  const [localSyncError, setLocalSyncError] = useState<string | null>(null);
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    setRotatedKeyVersion(null);
    setLocalSyncError(null);
    setLocalLastSyncAt(null);
  }, [project.id]);

  const effectiveKeyVersion = Math.max(baseKeyVersion, rotatedKeyVersion ?? 0);
  const effectiveSyncing = syncing || localSyncing;
  const effectiveSyncError = syncError ?? localSyncError;
  const effectiveLastSyncAt = lastSyncAt ?? localLastSyncAt ?? undefined;
  const effectiveDisabledReason = !vaultReady
    ? tx(t, 'teamSync.status.vaultLoading', 'The vault is still loading in this window. Wait a moment.')
    : disabledReason;
  const effectiveStatus: GitHubProjectSyncStatus = effectiveSyncing
    ? 'syncing'
    : effectiveSyncError
      ? 'error'
      : syncStatus ?? 'connected';

  const remoteProjectId = project.projectId ?? project.uid;
  const repoSlug = `${project.owner}/${project.repo}`;
  const repoUrl = buildGitHubRepoUrl(project.owner, project.repo);
  const roleLabel = formatGitHubRoleLabel(t, effectiveRole);

  const handleOpenRepo = useCallback(async () => {
    try {
      if (onOpenExternal) {
        await onOpenExternal(repoUrl);
        return;
      }
      await openExternal(repoUrl);
    } catch {
      toast.error(tx(t, 'githubProject.header.openRepoFailed', 'Could not open the GitHub repository link.'));
    }
  }, [onOpenExternal, openExternal, repoUrl, t]);

  const handleSyncNow = useCallback(async () => {
    if (effectiveSyncing || effectiveDisabledReason !== null) return;
    setLocalSyncing(true);
    setLocalSyncError(null);
    try {
      if (onSyncNow) {
        await onSyncNow();
      } else if (bridge) {
        const res = await bridge.getRepoInfo({ owner: project.owner, repo: project.repo });
        if (res.ok === false) {
          throw new Error(res.error.message || tx(t, 'githubProject.error.unknown', 'GitHub sync failed.'));
        }
      }
      setLocalLastSyncAt(Date.now());
    } catch (err) {
      const msg = err instanceof Error
        ? err.message
        : tx(t, 'githubProject.error.unknown', 'Something went wrong while syncing with GitHub.');
      setLocalSyncError(msg);
      toast.error(msg, tx(t, 'githubProject.status.syncFailedTitle', 'GitHub sync failed'));
    } finally {
      setLocalSyncing(false);
    }
  }, [bridge, effectiveDisabledReason, effectiveSyncing, onSyncNow, project.owner, project.repo, t]);

  const handleKeyRotated = useCallback((result: GitHubKeyRotationResult) => {
    setRotatedKeyVersion(result.keyVersion);
    onKeyRotated?.(result);
  }, [onKeyRotated]);

  const handleConfirmLeave = useCallback(async () => {
    if (leaving) return;
    setLeaving(true);
    try {
      if (onLeave) {
        await onLeave(project.id);
      } else {
        const result = await leaveProject(
          {
            ...createWindowProjectLifecycleEnvironment(),
            ...(onLeft ? { onRegistryLeft: () => flushSync(onLeft) } : {}),
          },
          project.id,
        );
        if (result.status === 'refused') {
          toast.error(
            tx(t, 'githubProject.leave.failed', 'Could not disconnect the project right now. Try again in a moment.'),
            tx(t, 'githubProject.leave.failedTitle', 'Disconnect failed'),
          );
          return;
        }
      }
      clearGitHubProjectMemoryState(project.id, project.projectId);
      setLeaveConfirmOpen(false);
      toast.success(
        tx(t, 'githubProject.leave.doneToast', 'Disconnected "{project}" from this device. Your local items stayed personal.', {
          project: project.name,
        }),
      );
      onLeft?.();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : tx(t, 'githubProject.leave.failed', 'Could not disconnect the project.'),
        tx(t, 'githubProject.leave.failedTitle', 'Disconnect failed'),
      );
    } finally {
      setLeaving(false);
    }
  }, [leaving, onLeave, onLeft, project.id, project.name, project.projectId, t]);

  return (
    <div className="min-w-0 space-y-6" data-github-project-settings={project.id}>
      <div className="flex min-w-0 flex-wrap items-start gap-3" data-github-project-header>
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-card">
          <Github size={20} />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 font-medium [overflow-wrap:anywhere]" data-github-project-name>
              {project.name}
            </span>
            <StatusDot status={effectiveStatus} className="shrink-0" />
            <GitHubRoleBadge
              role={effectiveRole}
              label={roleLabel}
              data-github-role-badge={effectiveRole}
            />
            <Badge
              variant="outline"
              className="shrink-0 gap-1 font-mono"
              data-github-key-version={effectiveKeyVersion}
            >
              <KeyRound size={11} className="shrink-0" />
              {tx(t, 'githubProject.header.keyVersion', 'Key v{version}', { version: effectiveKeyVersion })}
            </Badge>
            {project.isPersonal ? (
              <Badge variant="secondary" className="shrink-0" data-github-personal-badge>
                {tx(t, 'githubProject.header.personalBadge', 'Personal vault')}
              </Badge>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <a
              href={repoUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-github-repo-link
              onClick={(event) => {
                event.preventDefault();
                void handleOpenRepo();
              }}
              className="inline-flex min-w-0 max-w-full items-center gap-1 text-foreground underline-offset-2 hover:underline [overflow-wrap:anywhere]"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">{repoSlug}</span>
              <ExternalLink size={12} className="shrink-0 text-muted-foreground" />
            </a>
            <span aria-hidden>·</span>
            <span className="min-w-0 font-mono [overflow-wrap:anywhere]" data-github-branch>
              {project.branch}
            </span>
            <span aria-hidden>·</span>
            <span className="min-w-0 [overflow-wrap:anywhere]" data-github-account-login>
              @{project.githubLogin}
            </span>
          </div>
        </div>
      </div>

      {effectiveRole === 'read' ? <GitHubViewOnlyBanner /> : null}

      <SettingsSection title={tx(t, 'githubProject.status.title', 'Sync status')}>
        <SettingCard padded className="min-w-0 space-y-3" data-github-sync-card>
          <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">{tx(t, 'githubProject.status.stateLabel', 'Status')}</dt>
            <dd className="flex min-w-0 items-center gap-1.5 font-medium" data-github-sync-status={effectiveStatus}>
              <StatusDot status={effectiveStatus} className="shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{statusTextLabel(t, effectiveStatus)}</span>
            </dd>

            <dt className="text-muted-foreground">{tx(t, 'githubProject.status.repoLabel', 'Repository')}</dt>
            <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">
              {repoSlug} ({project.branch})
            </dd>

            <dt className="text-muted-foreground">{tx(t, 'githubProject.status.roleLabel', 'Your role')}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]">{roleLabel}</dd>

            <dt className="text-muted-foreground">{tx(t, 'githubProject.status.keyLabel', 'Encryption key')}</dt>
            <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">
              {tx(t, 'githubProject.header.keyVersion', 'Key v{version}', { version: effectiveKeyVersion })}
            </dd>

            <dt className="text-muted-foreground">{tx(t, 'teamSync.status.lastSync', 'Last sync')}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere]" data-github-last-sync>
              {formatLastSyncLabel(t, effectiveLastSyncAt)}
            </dd>
          </dl>

          {effectiveSyncError ? (
            <div
              role="alert"
              data-github-sync-error
              className="flex min-w-0 items-start gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-2.5 text-xs text-red-700 dark:text-red-300"
            >
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{effectiveSyncError}</span>
            </div>
          ) : null}

          {effectiveDisabledReason ? (
            <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {effectiveDisabledReason}
            </p>
          ) : null}

          <div className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              className={`gap-1.5 ${WRAP_SM_BUTTON}`}
              disabled={effectiveSyncing || effectiveDisabledReason !== null}
              data-github-sync-now
              onClick={() => void handleSyncNow()}
            >
              {effectiveSyncing
                ? <Loader2 size={14} className="shrink-0 animate-spin" />
                : <RefreshCw size={14} className="shrink-0" />}
              {effectiveSyncing
                ? tx(t, 'githubProject.status.syncingButton', 'Syncing...')
                : tx(t, 'githubProject.status.syncNow', 'Sync Now')}
            </Button>
            {effectiveRole === 'read' ? (
              <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tx(t, 'githubProject.status.viewerSyncHint', 'Pulls the latest team updates to this device.')}
              </span>
            ) : null}
          </div>
        </SettingCard>
      </SettingsSection>

      {categoriesSection ? (
        <div className="min-w-0" data-github-categories-slot>
          {categoriesSection}
        </div>
      ) : null}

      {!hideMembers ? (
        <GitHubProjectMembers
          localProjectId={project.id}
          remoteProjectId={remoteProjectId}
          projectName={project.name}
          owner={project.owner}
          repo={project.repo}
          branch={project.branch}
          currentUserLogin={project.githubLogin}
          role={effectiveRole}
          keyVersion={effectiveKeyVersion}
          vault={vault}
          groupPath={groupPath}
          secretItems={secretItems}
          disabled={effectiveSyncing || !vaultReady}
          onKeyRotated={handleKeyRotated}
          bridge={bridge}
        />
      ) : null}

      {!hideHistory ? (
        <GitHubProjectHistory
          owner={project.owner}
          repo={project.repo}
          branch={project.branch}
          role={effectiveRole}
          projectName={project.name}
          disabled={effectiveSyncing}
          onRestoreSnapshot={onRestoreSnapshot}
          bridge={bridge}
        />
      ) : null}

      <SettingsSection title={tx(t, 'githubProject.leave.title', 'Leave or disconnect project')}>
        <SettingCard padded className="min-w-0" data-github-leave-section>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="text-sm font-medium [overflow-wrap:anywhere]">
                {tx(t, 'githubProject.leave.label', 'Leave / Disconnect Project')}
              </div>
              <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tx(
                  t,
                  'githubProject.leave.desc',
                  'Disconnect {owner}/{repo} from this device. Your local hosts and credentials stay as personal copies, and nothing is deleted on GitHub.',
                  { owner: project.owner, repo: project.repo },
                )}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`${WRAP_SM_BUTTON} gap-1.5 text-red-600 dark:text-red-400`}
              disabled={effectiveSyncing || leaving}
              data-github-leave-trigger
              onClick={() => setLeaveConfirmOpen(true)}
            >
              <LogOut size={14} className="shrink-0" />
              {tx(t, 'githubProject.leave.button', 'Leave / Disconnect Project')}
            </Button>
          </div>
        </SettingCard>
      </SettingsSection>

      <ConfirmDialog
        open={leaveConfirmOpen}
        title={tx(t, 'githubProject.leave.confirmTitle', 'Leave "{project}" on this device?', {
          project: project.name,
        })}
        message={tx(
          t,
          'githubProject.leave.confirmDesc',
          'This disconnects {owner}/{repo} from Clowder on this device.\n\n• Your local hosts, keys, and items remain on this device as personal items.\n• Nothing is deleted in the GitHub repository for your teammates.\n• Your other devices keep syncing until you disconnect them too.',
          { owner: project.owner, repo: project.repo },
        )}
        confirmLabel={tx(t, 'githubProject.leave.confirmButton', 'Leave / Disconnect')}
        destructive
        busy={leaving}
        onOpenChange={(open) => {
          if (!open && !leaving) setLeaveConfirmOpen(false);
        }}
        onConfirm={() => void handleConfirmLeave()}
      />
    </div>
  );
};

export default GitHubProjectSettings;
