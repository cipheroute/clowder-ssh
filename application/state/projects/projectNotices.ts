/**
 * What the Freedom tab says around the move to projects and the project's
 * cloud (fork: Clowder projects, docs/clowder/projects-design.md 6.1, 6.2,
 * 3.24, 3.21; carry-overs of 10.2 A3a):
 *
 * - 6.1 M1: while Freedom has a group and no `migration_v1`, it works as in
 *   1.0.0 and its keys stay personal — «Ответьте на вопрос (разблокируйте
 *   проект) — тогда ключи Freedom разделятся»;
 * - 6.2: an interrupted apply whose protective backup is «Перед переходом на
 *   проекты» (and still no `migration_v1`) — «Переход на проекты прерван»,
 *   with «Восстановить копию «Перед переходом на проекты»»: the restore
 *   voids every agreement (P4f) and clears the interrupted mark, and the
 *   next round runs M1–M3 again;
 * - 3.24: after the move, Freedom's cloud key compared with the personal
 *   cloud (the settings, then the probe) — only a banner, never a refusal
 *   (its cloud was set up in 1.0.0);
 * - 3.21: the project file as last seen was written by a member on Clowder
 *   1.0.0.
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  checkProjectCloudIsolation,
  FREEDOM_PROJECT_FILE_NAME,
  FREEDOM_PROJECT_ID,
  type ClowderCloudIsolationRefusal,
  type ClowderCloudTarget,
  type ClowderProjectId,
} from '../../../domain/clowderProjects';
import {
  isProviderReadyForSync,
  SYNC_CONSTANTS,
  type ProviderConnection,
  type S3Config,
  type SyncPayload,
  type WebDAVConfig,
} from '../../../domain/sync';
import { LOCAL_STORAGE_ADAPTER_CHANGED_EVENT } from '../../../infrastructure/persistence/localStorageAdapter';
import { getCloudSyncManager } from '../../../infrastructure/services/CloudSyncManager';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';
import {
  listLocalVaultBackups,
  readInterruptedVaultApply,
  readLocalVaultBackup,
  withRestoreBarrier,
  type LocalVaultBackupPreview,
} from '../../localVaultBackups';
import { withTeamSyncRestoreGuard } from '../teamSyncRestore';
import { knownCloudOf, type PersonalBucketProbe } from './projectLifecycle';
import { isProjectFileFromOlderVersion } from './projectMeta';
import { hasStoredProjectMigrationMark } from './projectSpaceState';

/** Storage changes of this window or another one. */
function subscribeStorage(callback: () => void): () => void {
  const target = globalThis as typeof globalThis & {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  if (typeof target.addEventListener !== 'function') return () => {};
  target.addEventListener('storage', callback);
  target.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, callback);
  return () => {
    target.removeEventListener?.('storage', callback);
    target.removeEventListener?.(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, callback);
  };
}

// ---------------------------------------------------------------------------
// 6.1, 6.2: the move of Freedom to projects
// ---------------------------------------------------------------------------

export interface FreedomMigrationState {
  /** `migration_v1` is stored (M1–M3 done). */
  migrated: boolean;
  /** An interrupted apply's protective backup (still to be checked for its reason), or null. */
  interruptedBackupId: string | null;
}

export function readFreedomMigrationState(): FreedomMigrationState {
  const migrated = hasStoredProjectMigrationMark(FREEDOM_PROJECT_ID);
  const interrupted = migrated ? null : readInterruptedVaultApply();
  return { migrated, interruptedBackupId: interrupted?.protectiveBackupId ?? null };
}

/**
 * The protective backup of an interrupted apply when it is the one of the
 * move to projects («Перед переходом на проекты»), else null.
 */
export async function findInterruptedMigrationBackup(
  backupId: string | null,
  list: () => Promise<LocalVaultBackupPreview[]> = listLocalVaultBackups,
): Promise<LocalVaultBackupPreview | null> {
  if (!backupId) return null;
  try {
    const backups = await list();
    return backups.find((backup) => backup.id === backupId && backup.reason === 'before_project_migration') ?? null;
  } catch {
    return null;
  }
}

export interface FreedomMigrationNotice {
  /** `migration_v1` is stored. */
  migrated: boolean;
  /** «Ответьте на вопрос (разблокируйте проект) — тогда ключи … разделятся». */
  pending: boolean;
  /** «Переход на проекты прерван»: the backup to restore. */
  interrupted: LocalVaultBackupPreview | null;
}

const readStateKey = (): string => JSON.stringify(readFreedomMigrationState());

/** The tab's view of Freedom's move (live: storage of any window). */
export function useFreedomMigrationNotice(groupPath: string | null): FreedomMigrationNotice {
  const key = useSyncExternalStore(subscribeStorage, readStateKey, readStateKey);
  const state = JSON.parse(key) as FreedomMigrationState;
  const [interrupted, setInterrupted] = useState<LocalVaultBackupPreview | null>(null);
  useEffect(() => {
    let cancelled = false;
    if (!state.interruptedBackupId) {
      setInterrupted(null);
      return undefined;
    }
    void findInterruptedMigrationBackup(state.interruptedBackupId).then((backup) => {
      if (!cancelled) setInterrupted(backup);
    });
    return () => {
      cancelled = true;
    };
  }, [state.interruptedBackupId]);
  return {
    migrated: state.migrated,
    pending: Boolean(groupPath) && !state.migrated && !interrupted,
    interrupted: state.migrated ? null : interrupted,
  };
}

/**
 * «Восстановить копию «Перед переходом на проекты»» (6.2): the backup is
 * restored the way the backups panel restores one — under the restore
 * barrier, behind the restore guard (every project's agreement voided, P4f)
 * — through `apply` (the window's local-backup apply, which clears the
 * interrupted mark). Throws when the backup is gone.
 */
export async function restoreMigrationBackup(
  backupId: string,
  apply: (payload: SyncPayload) => void | Promise<void>,
  dependencies: {
    read?: typeof readLocalVaultBackup;
    barrier?: typeof withRestoreBarrier;
    guard?: typeof withTeamSyncRestoreGuard;
  } = {},
): Promise<void> {
  const read = dependencies.read ?? readLocalVaultBackup;
  const barrier = dependencies.barrier ?? withRestoreBarrier;
  const guard = dependencies.guard ?? withTeamSyncRestoreGuard;
  await barrier(async () => {
    let detail: Awaited<ReturnType<typeof readLocalVaultBackup>>;
    try {
      detail = await read(backupId);
    } catch (error) {
      throw new MigrationBackupMissingError(error);
    }
    if (!detail) throw new MigrationBackupMissingError();
    const { payload } = detail;
    await guard(() => Promise.resolve(apply(payload)));
  });
}

/** The backup «Перед переходом на проекты» could not be read (gone, or unreadable here); nothing was applied. */
export class MigrationBackupMissingError extends Error {
  constructor(cause?: unknown) {
    super('The backup «Перед переходом на проекты» was not found', cause === undefined ? undefined : { cause });
    this.name = 'MigrationBackupMissingError';
  }
}

// ---------------------------------------------------------------------------
// 3.24: Freedom's cloud and the personal one
// ---------------------------------------------------------------------------

/** A ready provider connection as `checkProjectCloudIsolation` compares it. */
export function cloudTargetOf(connection: ProviderConnection | null | undefined, fileName: string): ClowderCloudTarget | null {
  if (!connection || !isProviderReadyForSync(connection)) return null;
  const config = connection.config as Partial<S3Config & WebDAVConfig> | undefined;
  if (connection.provider === 's3' && config) {
    return {
      provider: 's3',
      endpoint: config.endpoint,
      bucket: config.bucket,
      prefix: config.prefix,
      accessKeyId: config.accessKeyId,
      fileName,
    };
  }
  if (connection.provider === 'webdav' && config) {
    return { provider: 'webdav', endpoint: config.endpoint, username: config.username, fileName };
  }
  return { provider: 'other', fileName };
}

const readyTargets = (providers: Record<string, ProviderConnection | undefined> | null | undefined, fileName: string) =>
  Object.values(providers ?? {}).flatMap((connection) => {
    const target = cloudTargetOf(connection, fileName);
    return target ? [target] : [];
  });

/**
 * A8 (gate4-2): the personal clouds as «Создать проект» counts them
 * (`knownCloudOf`): any status while the connection holds its config.
 */
const knownPersonalClouds = (providers: Record<string, ProviderConnection | undefined> | null | undefined) =>
  Object.values(providers ?? {}).flatMap((connection) => {
    const known = knownCloudOf(connection, SYNC_CONSTANTS.SYNC_FILE_NAME);
    return known ? [known] : [];
  });

/**
 * 3.24 for Freedom: what its ready cloud(s) could reach of the personal
 * file, by the connection settings (the probe: `freedomProbePairs`,
 * `useFreedomCloudRefusals`). The personal clouds count as for «Создать
 * проект»: any status while they hold their config. Empty: nothing.
 */
export function freedomCloudRefusals(
  teamProviders: Record<string, ProviderConnection | undefined> | null | undefined,
  personalProviders: Record<string, ProviderConnection | undefined> | null | undefined,
): ClowderCloudIsolationRefusal[] {
  const personal = knownPersonalClouds(personalProviders).map((known) => known.target);
  const refusals = new Set<ClowderCloudIsolationRefusal>();
  for (const team of readyTargets(teamProviders, FREEDOM_PROJECT_FILE_NAME)) {
    for (const own of personal) {
      for (const refusal of checkProjectCloudIsolation(team, own).refusals) refusals.add(refusal);
    }
  }
  return [...refusals];
}

/** What the Freedom banner of 3.24 names: the settings check, or the probe (row 38: «проба 200»). */
export type FreedomCloudBannerRefusal = ClowderCloudIsolationRefusal | 's3ProbeReadable';

type PersonalBucketProbeInput = Parameters<PersonalBucketProbe>[0];

const readyS3Configs = (providers: Record<string, ProviderConnection | undefined> | null | undefined): S3Config[] =>
  Object.values(providers ?? {}).flatMap((connection) => {
    const config = connection?.config as S3Config | undefined;
    return connection && connection.provider === 's3' && isProviderReadyForSync(connection) && config?.bucket ? [config] : [];
  });

/**
 * 3.24 probe for Freedom: every ready Freedom S3 against every personal S3
 * with a bucket that holds its config, any status (the probe runs only
 * when both are S3). The
 * personal side carries no secret: the probe asks with Freedom's key, on
 * the personal server (as `checkProjectCloud`).
 */
export function freedomProbePairs(
  teamProviders: Record<string, ProviderConnection | undefined> | null | undefined,
  personalProviders: Record<string, ProviderConnection | undefined> | null | undefined,
): PersonalBucketProbeInput[] {
  // A8 (gate4-2): every personal S3 that holds its config, as «Создать проект» probes it.
  const personal = knownPersonalClouds(personalProviders).flatMap((known) => (known.s3?.bucket ? [known.s3] : []));
  return readyS3Configs(teamProviders).flatMap((project) =>
    personal.map((own) => ({ project, personal: own, fileName: SYNC_CONSTANTS.SYNC_FILE_NAME })));
}

/** What a probe asks, without a secret (a key id reaches what it reaches). */
const probeKeyOf = (pairs: readonly PersonalBucketProbeInput[]): string => JSON.stringify(pairs.map(({ project, personal }) => [
  project.accessKeyId,
  project.allowInsecure ?? null,
  personal.endpoint,
  personal.region,
  personal.bucket,
  personal.prefix ?? '',
  personal.forcePathStyle ?? null,
  personal.allowInsecure ?? null,
]));

/**
 * 3.24 banner for Freedom (live): once it moved to projects, the refusals
 * of `checkProjectCloudIsolation` against the personal clouds of this
 * device; when those find nothing and both clouds are S3, the probe —
 * Freedom's key lists the personal bucket at the personal file (row 38:
 * «проба 200 … Для Freedom — баннер»). Only a banner, never a refusal: a
 * probe that is denied, fails or cannot run here shows nothing (no
 * «повторите»). `teamProviders`: Freedom's provider connections.
 */
export function useFreedomCloudRefusals(
  teamProviders: Record<string, ProviderConnection | undefined> | null | undefined,
  migrated: boolean,
): FreedomCloudBannerRefusal[] {
  const personal = getCloudSyncManager('personal');
  const personalProviders = useSyncExternalStore(
    (callback) => personal.subscribeToStateChanges(callback),
    () => personal.getState().providers,
    () => personal.getState().providers,
  );
  const settings = useMemo(
    () => (migrated ? freedomCloudRefusals(teamProviders, personalProviders as Record<string, ProviderConnection | undefined>) : []),
    [migrated, personalProviders, teamProviders],
  );
  const pairs = useMemo(
    () => (migrated && settings.length === 0
      ? freedomProbePairs(teamProviders, personalProviders as Record<string, ProviderConnection | undefined>)
      : []),
    [migrated, personalProviders, settings.length, teamProviders],
  );
  const probeKey = probeKeyOf(pairs);
  const [readableKey, setReadableKey] = useState<string | null>(null);
  useEffect(() => {
    if (pairs.length === 0) return undefined;
    const probe = netcattyBridge.get()?.clowderProbePersonalBucket;
    if (!probe) return undefined;
    let cancelled = false;
    void (async () => {
      for (const pair of pairs) {
        if (cancelled) return;
        try {
          if ((await probe(pair)).status === 'readable') {
            if (!cancelled) setReadableKey(probeKey);
            return;
          }
        } catch {
          // Not checked: no banner.
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // `pairs` holds the secrets; it is asked again only when what it asks changes (`probeKey`).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probeKey]);
  return pairs.length > 0 && readableKey === probeKey ? [...settings, 's3ProbeReadable'] : settings;
}

// ---------------------------------------------------------------------------
// 3.21: a member on Clowder 1.0.0
// ---------------------------------------------------------------------------

/** The project file as last seen here was written by a member on Clowder 1.0.0 (live). */
export function useProjectFileFromOlderVersion(projectId: ClowderProjectId): boolean {
  const read = () => isProjectFileFromOlderVersion(projectId);
  return useSyncExternalStore(subscribeStorage, read, read);
}
