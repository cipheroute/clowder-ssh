/**
 * The Freedom tab's notices, presentational (fork: Clowder projects,
 * docs/clowder/projects-design.md 6.1, 6.2, 3.24, 3.21; A3a). The live
 * state comes from `FreedomProjectNotices` (ProjectNotices.tsx).
 */

import { AlertTriangle, History, Info, KeyRound } from 'lucide-react';
import React from 'react';

import type { FreedomCloudBannerRefusal } from '../../application/state/projects/projectNotices';
import { Button } from '../ui/button';

export type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface ProjectNoticesViewProps {
  t: Translate;
  /** The project's name in the texts. */
  projectName: string;
  /** 6.1: M1 waits for an answer (no `migration_v1`). */
  migrationPending: boolean;
  /** 6.2: the move was interrupted; its backup can be restored. */
  migrationInterrupted: boolean;
  restoring?: boolean;
  /** Restoring is not possible here (no apply in this window, vault not loaded). */
  restoreDisabled?: boolean;
  onRestore: () => void;
  /** 3.24: what Freedom's cloud key could reach of the personal file (the settings, or the probe). */
  isolation: readonly FreedomCloudBannerRefusal[];
  /** 3.21: the file was last written by a member on Clowder 1.0.0. */
  olderVersionMember: boolean;
}

export const ProjectNoticesView: React.FC<ProjectNoticesViewProps> = ({
  t,
  projectName,
  migrationPending,
  migrationInterrupted,
  restoring = false,
  restoreDisabled = false,
  onRestore,
  isolation,
  olderVersionMember,
}) => {
  const webdavOnly = isolation.length > 0 && isolation.every((refusal) => refusal === 'webdavSameLogin');
  if (!migrationInterrupted && !migrationPending && isolation.length === 0 && !olderVersionMember) return null;
  return (
    <div className="space-y-3">
      {migrationInterrupted ? (
        <div
          role="alert"
          data-clowder-migration="interrupted"
          className="flex flex-col gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-400"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <div className="min-w-0 space-y-1 break-words">
              <p className="font-medium">{t('teamSync.migration.interruptedTitle')}</p>
              <p className="text-xs">{t('teamSync.migration.interruptedDesc')}</p>
            </div>
          </div>
          <div>
            <Button size="sm" variant="outline" disabled={restoring || restoreDisabled} onClick={onRestore}>
              <History size={14} className="mr-1.5" />
              {t('teamSync.migration.restoreAction')}
            </Button>
          </div>
        </div>
      ) : null}
      {migrationPending && !migrationInterrupted ? (
        <div
          role="status"
          data-clowder-migration="pending"
          className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
        >
          <Info size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{t('teamSync.migration.pendingHint', { project: projectName })}</span>
        </div>
      ) : null}
      {isolation.length > 0 ? (
        <div
          role="alert"
          data-clowder-isolation={isolation.join(' ')}
          className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300"
        >
          <KeyRound size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">
            {t(webdavOnly ? 'teamSync.isolation.freedomBannerWebdav' : 'teamSync.isolation.freedomBanner', { project: projectName })}
          </span>
        </div>
      ) : null}
      {olderVersionMember ? (
        <div
          role="status"
          data-clowder-older-version="true"
          className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
        >
          <Info size={14} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{t('teamSync.meta.olderVersionMember')}</span>
        </div>
      ) : null}
    </div>
  );
};

export default ProjectNoticesView;
