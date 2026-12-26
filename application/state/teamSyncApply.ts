/**
 * Apply a team sync result through the existing vault importer (fork: clowder
 * team sync).
 *
 * Shared by the main-window runner (AppSideEffects) and the manual "Sync now"
 * button in the settings window, so both apply the team slice the same way:
 * behind a protective local backup (reason 'before_team_sync': its own cap of
 * the newest five, outside the personal retention), through the regular full-replace vault
 * import, without settings, notes, known hosts, port forwarding or plugin
 * data (a TeamSyncApplyResult never carries them).
 *
 * Unlike a personal cloud apply, local items are NOT sanitized: the result
 * holds this device's own vault (personal entities included) and any secret
 * this session could not decrypt must stay enc:v1 ciphertext, exactly as the
 * vault keeps it. Remote team items were already stripped of device-bound
 * ciphertext by the team round before they reached this result.
 */
import type { Host, PortForwardingRule, SftpBookmark } from '../../domain/models';
import {
  assertNoForbiddenAISecrets,
  type ProjectAIRules,
  type ProjectSftpBookmark,
} from '../../domain/projectCategories';
import { sanitizeProjectAiRules } from '../../domain/projectSyncScope';
import { retainLocalHostLastConnectedAt, type SyncPayload } from '../../domain/sync';
import type { TeamSyncApplyResult, TeamSyncLocalData } from '../../domain/teamSync';
import {
  STORAGE_KEY_AI_COMMAND_BLOCKLIST,
  STORAGE_KEY_AI_HOST_PERMISSIONS,
  STORAGE_KEY_AI_QUICK_MESSAGES,
  STORAGE_KEY_PORT_FORWARDING,
  STORAGE_KEY_SFTP_GLOBAL_BOOKMARKS,
} from '../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../infrastructure/persistence/localStorageAdapter';
import { sanitizeQuickMessages } from '../../infrastructure/ai/quickMessages';
import { readCommandBlocklistSetting } from './commandBlocklistSettings';
import { applyProtectedSyncPayload } from '../localVaultBackups';
// Fork (clowder projects): one vault replace lock and compare-and-set (3.23).
import type { TeamSyncApplyContext } from './teamSyncRound';
import { noteVaultReplaceStarted, VaultDataChangedError, withVaultReplaceLock } from './projects/vaultReplace';

export interface TeamSyncApplyDependencies {
  /** Full local payload for the protective backup taken before applying. */
  buildPreApplyPayload: () => SyncPayload | Promise<SyncPayload>;
  importVaultData: (data: string) => void | Promise<void>;
  /** Optional port-forwarding importer (tears down removed/changed active tunnels). */
  importPortForwardingRules?: (rules: PortForwardingRule[]) => void;
  /** Optional callback after sanitized AI/SFTP settings have been applied. */
  onSettingsApplied?: () => void;
  /** Hosts currently loaded in this window (host import bookkeeping). */
  currentHosts: Host[];
  translateProtectiveBackupFailure: (message: string) => string;
  /**
   * Fork (clowder projects): what the round passed with the result (3.23):
   * the compare-and-set check, run under the vault replace lock after the
   * protective backup and right before the import, and the backup scope of a
   * `p…` project (5.2). Without it the result is applied as in 1.0.0.
   */
  context?: TeamSyncApplyContext;
}

/** Injectable implementation (tests). */
export interface TeamSyncApplyImplementation {
  applyProtectedSyncPayload: typeof applyProtectedSyncPayload;
  /** Fork (clowder projects): the `clowder-vault-replace` lock (default: Web Locks). */
  withVaultReplaceLock?: typeof withVaultReplaceLock;
}

const defaultImplementation: TeamSyncApplyImplementation = {
  applyProtectedSyncPayload,
};

/**
 * Read ONLY allowlisted AI safety rule fields (`commandBlocklist`,
 * `quickMessages`, `hostPermissions`) from localStorage. Never reads
 * `providers`, API keys, tokens, `webSearchConfig`, or `externalAgents`.
 */
export function readLocalSafeAiRulesSettings(): SyncPayload['settings'] | undefined {
  if (typeof globalThis.localStorage === 'undefined') return undefined;
  const ai: Record<string, unknown> = {};
  const storedBlocklist = localStorageAdapter.read<string[]>(STORAGE_KEY_AI_COMMAND_BLOCKLIST);
  if (Array.isArray(storedBlocklist)) {
    ai.commandBlocklist = readCommandBlocklistSetting();
  }
  const quickMessages = localStorageAdapter.read<unknown>(STORAGE_KEY_AI_QUICK_MESSAGES);
  if (Array.isArray(quickMessages)) {
    ai.quickMessages = sanitizeQuickMessages(quickMessages);
  }
  const hostPermissions = localStorageAdapter.read<unknown>(STORAGE_KEY_AI_HOST_PERMISSIONS);
  if (Array.isArray(hostPermissions)) {
    ai.hostPermissions = hostPermissions;
  }
  const sanitized = sanitizeProjectAiRules(ai);
  if (Object.keys(sanitized).length === 0) return undefined;
  assertNoForbiddenAISecrets(sanitized);
  return { ai: sanitized as NonNullable<SyncPayload['settings']>['ai'] };
}

/**
 * Shared builder for `TeamSyncLocalData` used by both `AppSideEffects` and
 * `SettingsSyncTab` / `ProjectsTab` so all 5 extended categories (`notes`,
 * `portForwardingRules`, `knownHosts`, `sftpBookmarks`, `aiRules` / sanitized
 * `settings.ai`) are wired consistently without ever reading AI API keys.
 */
export function buildTeamSyncLocalData<T extends TeamSyncLocalData>(
  base: T,
  extras?: {
    portForwardingRules?: PortForwardingRule[];
    sftpBookmarks?: ProjectSftpBookmark[];
    aiRules?: ProjectAIRules;
    settings?: SyncPayload['settings'];
  },
): T {
  const portForwardingRules = extras?.portForwardingRules
    ?? base.portForwardingRules
    ?? (typeof globalThis.localStorage !== 'undefined'
      ? (localStorageAdapter.read<PortForwardingRule[]>(STORAGE_KEY_PORT_FORWARDING) ?? undefined)
      : undefined);
  const sftpBookmarks = extras?.sftpBookmarks
    ?? base.sftpBookmarks
    ?? (typeof globalThis.localStorage !== 'undefined'
      ? ((localStorageAdapter.read<SftpBookmark[]>(STORAGE_KEY_SFTP_GLOBAL_BOOKMARKS) ?? undefined) as ProjectSftpBookmark[] | undefined)
      : undefined);
  const aiRules = extras?.aiRules ?? base.aiRules;
  const rawSettings = extras?.settings ?? base.settings;
  let settings: SyncPayload['settings'] | undefined;
  if (rawSettings?.ai) {
    const sanitizedAi = sanitizeProjectAiRules(rawSettings.ai);
    if (Object.keys(sanitizedAi).length > 0) {
      assertNoForbiddenAISecrets(sanitizedAi);
      settings = { ai: sanitizedAi as NonNullable<SyncPayload['settings']>['ai'] };
    }
  } else {
    settings = readLocalSafeAiRulesSettings();
  }
  return {
    ...base,
    ...(portForwardingRules !== undefined ? { portForwardingRules } : {}),
    ...(sftpBookmarks !== undefined ? { sftpBookmarks } : {}),
    ...(aiRules !== undefined ? { aiRules } : {}),
    ...(settings !== undefined ? { settings } : {}),
  };
}

/**
 * The vault import object for a team result: preserves legacy 8-field shape
 * when no extended categories are present (G1), and forwards enabled v2
 * categories (`notes`, `noteGroups`, `portForwardingRules`, `knownHosts`,
 * `sftpBookmarks`, `aiRules`, and allowlisted `settings.ai`) with hard
 * secret-stripping so AI API keys/providers can never enter the import.
 */
export function buildTeamVaultImport(
  result: TeamSyncApplyResult,
  currentHosts: Host[] | undefined,
): TeamSyncApplyResult {
  const payload: TeamSyncApplyResult = {
    hosts: retainLocalHostLastConnectedAt(result.hosts, currentHosts) ?? result.hosts,
    keys: result.keys,
    identities: result.identities,
    proxyProfiles: result.proxyProfiles,
    snippets: result.snippets,
    customGroups: result.customGroups,
    snippetPackages: result.snippetPackages,
    groupConfigs: result.groupConfigs,
  };
  if (result.notes !== undefined) payload.notes = result.notes;
  if (result.noteGroups !== undefined) payload.noteGroups = result.noteGroups;
  if (result.portForwardingRules !== undefined) payload.portForwardingRules = result.portForwardingRules;
  if (result.knownHosts !== undefined) payload.knownHosts = result.knownHosts;
  if (result.sftpBookmarks !== undefined) payload.sftpBookmarks = result.sftpBookmarks;
  if (result.aiRules !== undefined) {
    const sanitized = sanitizeProjectAiRules(result.aiRules);
    if (Object.keys(sanitized).length > 0) {
      assertNoForbiddenAISecrets(sanitized);
      payload.aiRules = sanitized as unknown as ProjectAIRules;
    }
  }
  if (result.settings?.ai !== undefined) {
    const sanitizedAi = sanitizeProjectAiRules(result.settings.ai);
    if (Object.keys(sanitizedAi).length > 0) {
      assertNoForbiddenAISecrets(sanitizedAi);
      payload.settings = { ai: sanitizedAi };
    }
  }
  return payload;
}

export function applyTeamSyncResult(
  result: TeamSyncApplyResult,
  dependencies: TeamSyncApplyDependencies,
  implementation: TeamSyncApplyImplementation = defaultImplementation,
): Promise<void> {
  // Fork (clowder projects, 3.23): under `clowder-vault-replace` (shared with
  // the personal sync applies); a vault that changed since the round read it
  // is not overwritten — the import is skipped (the backup stays, harmless)
  // and the round ends with 'staleData'.
  const { context } = dependencies;
  const withLock = implementation.withVaultReplaceLock ?? withVaultReplaceLock;
  return withLock(async () => {
    let stale = false;
    await implementation.applyProtectedSyncPayload({
      buildPreApplyPayload: dependencies.buildPreApplyPayload,
      // BK1: team pulls keep their own few backups; they never evict the
      // user's restore points from the personal retention. Fork (clowder
      // projects, A2c, 6.1 M3): the Freedom migration's backup
      // «Перед переходом на проекты» is in the personal queue instead.
      backupReason: context?.backupReason ?? 'before_team_sync',
      ...(context?.backupScope && !context.backupReason ? { backupScope: context.backupScope } : {}),
      applyPayload: async () => {
        if (context?.compareAndSet && !context.compareAndSet.isUnchanged()) {
          stale = true;
          return;
        }
        // Fork (clowder projects, A2e, 3.22): a personal apply after this one waits until the window shows it.
        noteVaultReplaceStarted();
        const built = buildTeamVaultImport(result, dependencies.currentHosts);
        if (built.portForwardingRules !== undefined && dependencies.importPortForwardingRules) {
          const { portForwardingRules, ...vaultOnly } = built;
          await Promise.resolve(dependencies.importVaultData(JSON.stringify(vaultOnly)));
          dependencies.importPortForwardingRules(portForwardingRules);
        } else {
          await Promise.resolve(dependencies.importVaultData(JSON.stringify(built)));
        }
        if (built.aiRules !== undefined || built.settings?.ai !== undefined || built.sftpBookmarks !== undefined) {
          dependencies.onSettingsApplied?.();
        }
      },
      translateProtectiveBackupFailure: dependencies.translateProtectiveBackupFailure,
    });
    if (stale) throw new VaultDataChangedError();
  });
}
