/**
 * Device-local team sync configuration hook (fork: Clowder team sync).
 *
 * Kept apart from useTeamSync so cheap consumers (the team group badge in the
 * host lists and trees) do not pull in the sync engine. The snapshot follows
 * `storage` events, so a group picked in the settings window shows up in the
 * main window without a reload.
 */
import { useSyncExternalStore } from 'react';
import {
  getTeamSyncConfigSnapshot,
  subscribeTeamSyncConfig,
  type TeamSyncConfig,
} from '../../infrastructure/services/teamSyncConfig';

/** Device-local team configuration ({ groupPath, joinDisabled }). */
export function useTeamSyncConfig(): TeamSyncConfig {
  return useSyncExternalStore(
    subscribeTeamSyncConfig,
    getTeamSyncConfigSnapshot,
    getTeamSyncConfigSnapshot,
  );
}

/** The configured team group path, or null when nothing is shared. */
export function useTeamGroupPath(): string | null {
  return useTeamSyncConfig().groupPath;
}
