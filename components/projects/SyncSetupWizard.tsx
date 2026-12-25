import {
  ChevronDown,
  ChevronRight,
  Cloud,
  LogIn,
  Plus,
  Rocket,
  Server,
} from 'lucide-react';
import React, { useId, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { ClowderProjectId, GitHubProjectRecord } from '../../domain/clowderProjects';
import { PROJECT_SYNC_PROVIDER_PRIORITY, type ProjectSyncProviderKind } from '../../domain/projectSyncScope';
import type { NetcattyGitHubRepoBridge } from '../../types/global/netcatty-bridge-github-repo';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { GitHubQuickSetupCard } from './GitHubQuickSetupCard';

type TranslateValues = Record<string, string | number | boolean | null | undefined>;
type TranslateFn = (key: string, values?: TranslateValues) => string;

function tr(t: TranslateFn, key: string, fallback: string, values?: TranslateValues): string {
  const resolved = t(key, values);
  if (resolved !== key) return resolved;
  if (!values) return fallback;
  return fallback.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (_match, k1, k2) => {
    const val = values[k1 ?? k2];
    return val === null || val === undefined ? '' : String(val);
  });
}

const WRAP_BUTTON = 'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-center [overflow-wrap:anywhere]';

export interface SyncSetupWizardProps {
  /** Free top-level groups available for creating a new project. */
  groupPaths?: readonly string[];
  /** Callback when a GitHub Private Repo project is created or joined. */
  onGitHubProjectReady?: (projectId: ClowderProjectId, record: GitHubProjectRecord) => void;
  /** Optional callback when personal GitHub sync is enabled. */
  onGitHubPersonalSyncEnabled?: (projectId: ClowderProjectId, record: GitHubProjectRecord) => void;
  /** Tier 2 callback: opens the 1-click VPS SSH Auto-Deploy wizard (worker #11 VpsDeployWizard plugs in here). */
  onOpenVpsDeploy?: () => void;
  /** Tier 2 callback: opens existing Connect to Clowder Server / Paste clowder:srv:1:... invite dialog. */
  onConnectServer?: () => void;
  /** Optional custom slot inside Tier 2 (e.g. inline VpsDeployWizard trigger/panel). */
  vpsDeploySlot?: React.ReactNode;
  /** Tier 3 callback: opens existing bucket CreateProjectDialog. */
  onCreateBucketProject?: () => void;
  /** Tier 3 callback: opens existing bucket JoinProjectDialog (manual / legacy bucket). */
  onJoinBucketProject?: () => void;
  /** Optional extra content inside Tier 3 (e.g. legacy unconfigured Freedom bucket access). */
  otherCloudsExtra?: React.ReactNode;
  /** Whether Tier 3 ("Other Clouds") starts expanded; defaults to false (collapsed). */
  defaultOtherCloudsExpanded?: boolean;
  /** Adjusts the section heading when the user already has configured sync projects. */
  hasExistingProjects?: boolean;
  /** Optional GitHub bridge override (DI for tests). */
  githubBridge?: NetcattyGitHubRepoBridge | null;
  /** Optional external URL opener (DI for tests). */
  onOpenExternal?: (url: string) => void | Promise<void>;
  /** Optional polling delay override in ms (for deterministic tests). */
  pollIntervalOverrideMs?: number;
}

export const SyncSetupWizard: React.FC<SyncSetupWizardProps> = ({
  groupPaths = [],
  onGitHubProjectReady,
  onGitHubPersonalSyncEnabled,
  onOpenVpsDeploy,
  onConnectServer,
  vpsDeploySlot,
  onCreateBucketProject,
  onJoinBucketProject,
  otherCloudsExtra,
  defaultOtherCloudsExpanded = false,
  hasExistingProjects = false,
  githubBridge,
  onOpenExternal,
  pollIntervalOverrideMs,
}) => {
  const { t } = useI18n();
  const [otherCloudsOpen, setOtherCloudsOpen] = useState(defaultOtherCloudsExpanded);
  const otherCloudsPanelId = useId();

  const renderTier = (kind: ProjectSyncProviderKind): React.ReactNode => {
    if (kind === 'github_repo') {
      return (
        <div key="github_repo" data-sync-tier="github_repo" className="min-w-0">
          <GitHubQuickSetupCard
            groupPaths={groupPaths}
            onProjectCreated={onGitHubProjectReady}
            onPersonalSyncEnabled={onGitHubPersonalSyncEnabled}
            bridge={githubBridge}
            onOpenExternal={onOpenExternal}
            pollIntervalOverrideMs={pollIntervalOverrideMs}
          />
        </div>
      );
    }

    if (kind === 'server') {
      return (
        <div
          key="server"
          data-sync-tier="server"
          className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground">
              <Server size={18} aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">
                  {tr(t, 'syncWizard.server.title', 'Deploy your own Clowder Server')}
                </h4>
                <Badge variant="secondary" className="shrink-0">
                  {tr(t, 'syncWizard.badge.selfHosted', 'Self-hosted')}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {tr(
                  t,
                  'syncWizard.server.desc',
                  'Full team control on your own Linux VPS with automatic HTTPS and instant sync, or connect to an existing server.',
                )}
              </p>
            </div>
          </div>

          {vpsDeploySlot ? <div className="min-w-0">{vpsDeploySlot}</div> : null}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className={`gap-1.5 ${WRAP_BUTTON}`}
              data-sync-action="deploy-vps"
              disabled={!onOpenVpsDeploy}
              onClick={() => onOpenVpsDeploy?.()}
            >
              <Rocket size={14} className="shrink-0" aria-hidden="true" />
              {tr(
                t,
                'syncWizard.server.deployVps',
                'Deploy your own Clowder Server on a VPS (1-click SSH)',
              )}
            </Button>
            {onConnectServer ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`gap-1.5 ${WRAP_BUTTON}`}
                data-sync-action="connect-server"
                onClick={onConnectServer}
              >
                <LogIn size={14} className="shrink-0" aria-hidden="true" />
                {tr(t, 'syncWizard.server.connectExisting', 'Connect to server / Paste invite')}
              </Button>
            ) : null}
          </div>

          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {tr(
              t,
              'syncWizard.server.inviteHint',
              'Supports server setup codes and clowder:srv:1:... team invites.',
            )}
          </p>
        </div>
      );
    }

    return (
      <div
        key="bucket"
        data-sync-tier="bucket"
        className="min-w-0 rounded-lg border border-border bg-card/60"
      >
        <button
          type="button"
          aria-expanded={otherCloudsOpen}
          aria-controls={otherCloudsPanelId}
          data-sync-tier-toggle="bucket"
          onClick={() => setOtherCloudsOpen((current) => !current)}
          className="flex h-auto w-full min-w-0 items-center justify-between gap-3 whitespace-normal rounded-lg px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Cloud size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
              {tr(
                t,
                'syncWizard.otherClouds.title',
                'Other Clouds (S3 / Backblaze B2 / WebDAV / Google Drive / OneDrive)',
              )}
            </span>
          </div>
          <span className="shrink-0 text-muted-foreground" aria-hidden="true">
            {otherCloudsOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </span>
        </button>

        <div
          id={otherCloudsPanelId}
          hidden={!otherCloudsOpen}
          data-state={otherCloudsOpen ? 'open' : 'closed'}
          data-sync-tier-content="bucket"
          className="space-y-3 border-t border-border px-4 py-3"
        >
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {tr(
              t,
              'syncWizard.otherClouds.desc',
              'Create or join an encrypted cloud bucket project using S3, Backblaze B2, WebDAV, Google Drive, or OneDrive, including legacy 1.x team buckets.',
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            {onCreateBucketProject ? (
              <Button
                type="button"
                size="sm"
                className={`gap-1.5 ${WRAP_BUTTON}`}
                onClick={onCreateBucketProject}
              >
                <Plus size={14} className="shrink-0" aria-hidden="true" />
                {t('projects.list.create')}
              </Button>
            ) : null}
            {onJoinBucketProject ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`gap-1.5 ${WRAP_BUTTON}`}
                onClick={onJoinBucketProject}
              >
                <LogIn size={14} className="shrink-0" aria-hidden="true" />
                {t('projects.list.join')}
              </Button>
            ) : null}
          </div>
          {otherCloudsExtra ? <div className="min-w-0 space-y-2 pt-1">{otherCloudsExtra}</div> : null}
        </div>
      </div>
    );
  };

  return (
    <section data-sync-setup-wizard="true" className="min-w-0 space-y-3">
      <div className="min-w-0 space-y-0.5">
        <h3 className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
          {hasExistingProjects
            ? tr(t, 'syncWizard.titleAdd', 'Add a sync project')
            : tr(t, 'syncWizard.title', 'Set up Sync')}
        </h3>
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {tr(
            t,
            'syncWizard.subtitle',
            'Choose how to sync your hosts, keys, and project data. All sync options use end-to-end encryption.',
          )}
        </p>
      </div>
      <div className="space-y-3">
        {PROJECT_SYNC_PROVIDER_PRIORITY.map((kind) => renderTier(kind))}
      </div>
    </section>
  );
};

export default SyncSetupWizard;
