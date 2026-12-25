/**
 * Notices of the Freedom tab around the move to projects and the project's
 * cloud (fork: Clowder projects, docs/clowder/projects-design.md 6.1, 6.2,
 * 3.24, 3.21; carry-overs of 10.2 A3a):
 *
 * - «Переход на проекты прерван» + «Восстановить копию «Перед переходом на
 *   проекты»» (6.2);
 * - «Ответьте на вопрос (разблокируйте проект) — тогда ключи Freedom
 *   разделятся» while M1 waits (6.1);
 * - «Ключ Freedom открывает ваш личный файл. Сделайте для команды отдельный
 *   ключ B2» — a banner, never a refusal (3.24);
 * - «Кто-то из участников на старой версии Clowder…» (3.21).
 *
 * `ProjectNoticesView` (ProjectNoticesView.tsx) is presentational;
 * `FreedomProjectNotices` reads the live state
 * (application/state/projects/projectNotices.ts).
 */

import React, { useCallback, useState } from 'react';

import type { ProviderConnection, SyncPayload } from '../../domain/sync';
import {
  MigrationBackupMissingError,
  restoreMigrationBackup,
  useFreedomCloudRefusals,
  useFreedomMigrationNotice,
  useProjectFileFromOlderVersion,
} from '../../application/state/projects/projectNotices';
import { toast } from '../ui/toast';
import { ProjectNoticesView, type Translate } from './ProjectNoticesView';

/** The live notices of Freedom (the Team tab). */
export const FreedomProjectNotices: React.FC<{
  t: Translate;
  projectName: string;
  groupPath: string | null;
  /** Freedom's provider connections (3.24). */
  providers: Record<string, ProviderConnection | undefined>;
  /** The window's local-backup apply (the same as the backups panel's); absent: no restore here. */
  onRestoreBackupPayload?: (payload: SyncPayload) => void | Promise<void>;
  disabled?: boolean;
}> = ({ t, projectName, groupPath, providers, onRestoreBackupPayload, disabled = false }) => {
  const migration = useFreedomMigrationNotice(groupPath);
  const isolation = useFreedomCloudRefusals(providers, migration.migrated);
  const olderVersionMember = useProjectFileFromOlderVersion('team');
  const [restoring, setRestoring] = useState(false);
  const backupId = migration.interrupted?.id ?? null;
  const restore = useCallback(async () => {
    if (!backupId || !onRestoreBackupPayload) return;
    setRestoring(true);
    try {
      await restoreMigrationBackup(backupId, onRestoreBackupPayload);
      toast.success(t('teamSync.migration.restoreDone'));
    } catch (error) {
      toast.error(
        error instanceof MigrationBackupMissingError
          ? t('teamSync.migration.restoreMissing')
          : error instanceof Error ? error.message : String(error),
        t('cloudSync.localBackups.restoreFailedTitle'),
      );
    } finally {
      setRestoring(false);
    }
  }, [backupId, onRestoreBackupPayload, t]);
  return (
    <ProjectNoticesView
      t={t}
      projectName={projectName}
      migrationPending={migration.pending}
      migrationInterrupted={Boolean(migration.interrupted)}
      restoring={restoring}
      restoreDisabled={disabled || !onRestoreBackupPayload}
      onRestore={() => void restore()}
      isolation={isolation}
      olderVersionMember={olderVersionMember}
    />
  );
};

export default FreedomProjectNotices;
