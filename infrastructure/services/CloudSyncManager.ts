/**
 * CloudSyncManager - Central Orchestrator for Multi-Cloud Sync
 * 
 * Manages:
 * - Security state machine (NO_KEY → LOCKED → UNLOCKED)
 * - Sync state machine (IDLE → SYNCING → CONFLICT/ERROR)
 * - Provider adapters (GitHub, Google, OneDrive)
 * - Version conflict detection and resolution
 * - Auto-sync scheduling
 */

import {
  type CloudProvider,
  type SecurityState,
  type SyncState,
  type SyncPayload,
  type SyncResult,
  type ConflictInfo,
  type ConflictResolution,
  type MasterKeyConfig,
  type UnlockedMasterKey,
  type ProviderConnection,
  type RemoteSyncPayload,
  type ProviderAccount,
  type SyncEvent,
  type SyncHistoryEntry,
  type SyncSnapshotEntry,
  type WebDAVConfig,
  type S3Config,
  type SyncedFile,
  type ConvergentProviderBaselineV2,
  type ConvergentReplicaRecordV2,
  type ConvergentFieldConflict,
} from '../../domain/sync';
import type { CloudSyncConflictAction, CloudSyncStrategy } from '../../domain/syncStrategy';
import { materializeConvergentSyncState } from '../../domain/convergentSync';
import { type CloudAdapter } from './adapters';
import type { DeviceFlowState } from './adapters/GitHubAdapter';
import { clearConvergentSyncLocalConfigAfterDowngrade } from './convergentSyncConfig';
import {
  isSameSyncVaultChannel,
  isSyncVaultId,
  resolveSyncVault,
  SYNC_VAULT_ID_PATTERN,
  SyncVaultResolveError,
  type SyncRemoteTarget,
  type SyncVaultChannel,
  type SyncVaultChannelId,
  type SyncVaultId,
} from '../../domain/syncVault';
// Fork (clowder projects, A1c): channels by id and each project's own config.
import {
  readProjectTeamSyncConfig,
  resolveLocalSyncVaultChannel,
} from '../../application/state/projects/projectSyncChannels';
// Fork (clowder projects, A2b): the slice by the project's list and the last line (3.19 P5-K).
import {
  projectScopeFor,
  readProjectSpaceSnapshot,
  readProjectSpaces,
  readProjectSyncCategories,
} from '../../application/state/projects/projectSpaceState';
import {
  filterDeletionsForEnabledCategories,
  sliceProjectCategories,
  type ProjectCategoryLocalVault,
} from '../../application/state/projects/projectCategorySlice';
import {
  assertNoForbiddenAISecrets,
  resolveProjectCategoryScope,
  sanitizeHostSftpBookmarks,
  type ProjectCategoryPayload,
  type ProjectCategoryScope,
} from '../../domain/projectCategories';
import {
  usesLegacyBucketPayloadFormat,
  type ProjectSyncCategories,
} from '../../domain/projectSyncScope';
import {
  credentialIdsOf,
  isProjectForeignItemError,
  minusCredentialIds,
  otherProjectsMembers, // Fork (clowder projects, A4, 3.4 / 3.16)
  refuseOtherProjectItems,
  projectFileView,
  projectOutgoingPayload,
  unionCredentialIds,
  withMarkedRemovalDeletions,
  withoutRemovedItems,
  type CredentialIdLists,
  type ProjectCredentialKind,
  type ProjectItemKind,
} from '../../domain/projectSpaces';
// Fork (clowder projects, A3a): `clowderMeta` off before a merge, back before encryption (4.5, 3.21).
import {
  isProjectFileMetaError,
  ProjectFileMetaError,
  readClowderMetaField,
  withoutClowderMeta,
  type ClowderProjectMeta,
} from '../../domain/clowderProjects';
import {
  checkProjectFileMeta,
  composeProjectUploadMeta, // Fork (clowder projects, 1.2 A6): «кто что изменил» (section 8)
  holdProjectEdits, // Fork (clowder projects, 1.2 A6 r3, 7.7)
  noteInspectedProjectFile,
  noteUploadedProjectMeta,
  projectUploadRecordsInput, // Fork (clowder projects, 1.2 A6)
  releaseProjectEdits, // Fork (clowder projects, 1.2 A6 r3, 7.7)
} from '../../application/state/projects/projectMeta';
import type { ClowderEditConflict } from '../../domain/clowderMetaAuthors'; // Fork (clowder projects, 1.2 A6, 7.7)
// Fork (clowder projects, 6.4): the mark clowder_last_run_v1 follows Freedom's own anchors.
import { beginClowderLastRunFollow } from '../../application/state/projects/clowderLastRunMark';
import {
  assertTeamPayloadMatchesGroup,
  isTeamSyncGroupChangedError,
  prepareTeamMergeSides,
  projectTeamPayload,
  readTeamGroupPathFromPayload,
  TeamSyncGroupChangedError,
} from '../../domain/teamSync';


import { type ShrinkFinding } from '../../domain/syncGuards';
// Extracted into a plain ESM module so the signature logic is covered by
// the node --test harness (see syncSignature.test.mjs). The previous
// inline implementation only hashed a handful of meta fields and was
// trivially forgeable by a misbehaving adapter; v2 hashes the full meta
// plus a prefix of the ciphertext.
import {
  startProviderAuthImpl,
  completeGitHubAuthImpl,
  completePKCEAuthImpl,
  connectConfigProviderImpl,
  connectPluginProviderImpl,
  resetProviderStatusImpl,
  setProviderErrorImpl,
  clearConnectingStatusImpl,
  clearProviderErrorImpl,
  cancelProviderAuthAttemptImpl,
  disconnectProviderImpl,
  updateProviderStatusImpl,
  isActiveAuthAttemptImpl,
  buildAccountFromConfigImpl,
  syncAnchorKeyImpl,
  createSyncedFileSignatureImpl as createSyncedFileSignatureMethodImpl,
  loadSyncAnchorImpl,
  saveSyncAnchorImpl,
  clearSyncAnchorImpl,
  inspectProviderRemoteStateImpl,
  checkProviderConflictImpl,
  inspectProviderRemoteImpl,
  commitRemoteInspectionImpl,
} from './cloudSync/authMethods';
import {
  uploadToProviderImpl,
  buildPayloadImpl,
  syncToProviderImpl,
  downloadFromProviderImpl,
  getGistRevisionHistoryImpl,
  downloadGistRevisionImpl,
  resolveConflictImpl,
  exitBlockedStateImpl,
  clearShrinkBlockedStateImpl,
  getShrinkBlockedFindingImpl,
} from './cloudSync/providerSyncMethods';
import {
  syncAllProvidersImpl,
  setDeviceNameImpl,
  setAutoSyncImpl,
  startAutoSyncImpl,
  stopAutoSyncImpl,
  saveSyncConfigImpl,
  syncBaseKeyImpl,
  syncSnapshotsKeyImpl,
  providerAccountIdKeyImpl,
  loadProviderAccountIdImpl,
  saveProviderAccountIdImpl,
  saveSyncBaseImpl,
  loadSyncBaseImpl,
  loadSyncSnapshotsImpl,
  clearSyncBaseImpl,
  reencryptProjectSyncStorageImpl,
  addSyncHistoryEntryImpl,
  resetLocalVersionImpl,
} from './cloudSync/syncAllStorageMethods';
import {
  loadInitialStateImpl,
  loadProviderConnectionImpl,
  initProviderDecryptionImpl,
  saveProviderConnectionImpl,
  loadFromStorageImpl,
  saveToStorageImpl,
  removeFromStorageImpl,
  setupCrossWindowSyncImpl,
  safeJsonParseImpl,
  handleStorageEventImpl,
  getConnectedAdapterImpl,
  setupMasterKeyImpl,
  unlockImpl,
  lockImpl,
  changeMasterKeyImpl,
  verifyPasswordImpl,
  handleProviderReauthRequiredImpl,
  setAvailablePluginSyncProviderIdsImpl,
} from './cloudSync/stateAndSecurityMethods';
import {
  clearConvergentSyncStorageImpl,
  convergentProviderBaselineKeyImpl,
  loadConvergentProviderBaselineImpl,
  loadConvergentReplicaImpl,
  reencryptSyncStorageImpl,
  saveConvergentProviderBaselineImpl,
  saveConvergentReplicaImpl,
} from './cloudSync/convergentSyncStorageMethods';
import {
  downgradeConvergentSyncImpl,
  previewConvergentRecoveryImpl,
  resolveConvergentConflictAndSyncImpl,
  syncConvergentProvidersUnlockedImpl,
  withConvergentSyncWebLock,
} from './cloudSync/convergentSyncRuntimeMethods';

// ============================================================================
// Types
// ============================================================================

export interface SyncManagerState {
  securityState: SecurityState;
  syncState: SyncState;
  masterKeyConfig: MasterKeyConfig | null;
  unlockedKey: UnlockedMasterKey | null;
  providers: Record<CloudProvider, ProviderConnection>;
  deviceId: string;
  deviceName: string;
  localVersion: number;
  localUpdatedAt: number;
  remoteVersion: number;
  remoteUpdatedAt: number;
  currentConflict: ConflictInfo | null;
  lastError: string | null;
  autoSyncEnabled: boolean;
  autoSyncInterval: number;
  syncStrategy: CloudSyncStrategy;
  syncHistory: SyncHistoryEntry[];
  /** True when local vault data differs from the last successful sync snapshot. */
  pendingLocalSync: boolean;
  /** Current field-level conflicts retained by convergent sync v2. */
  convergentConflicts: ConvergentFieldConflict[];
  /** Last shrink finding that put us into BLOCKED state, retained until
   * a sync actually succeeds (SYNC_COMPLETED with result.success) or
   * `clearShrinkBlockedState()` is called. Renderer hydrates the banner
   * from this on mount so a block that happened off-screen is still
   * visible to the user. */
  lastShrinkFinding?: Extract<ShrinkFinding, { suspicious: true }>;
}

export type SyncEventCallback = (event: SyncEvent) => void;

export interface ProviderSyncAnchor {
  signature: string | null;
  webdavEtag?: string;
  version: number;
  updatedAt: number;
  deviceId?: string;
  resourceId?: string | null;
  observedAt: number;
}

interface ProviderAuthRestoreState {
  attemptId: number;
  connection: ProviderConnection;
  adapter: CloudAdapter | null;
}

export type StartProviderAuthResult =
  | { type: 'device_code'; data: DeviceFlowState & { authAttemptId: number } }
  | { type: 'url'; data: { url: string; redirectUri: string; authAttemptId: number } };

// ============================================================================
// CloudSyncManager Class
// ============================================================================

export class CloudSyncManager {
  /**
   * Fork (Clowder team sync): which pipeline this manager runs. 'personal' is
   * the upstream singleton with upstream storage keys and remote file name;
   * a project ('team' = Freedom, or a `p…` project from the registry)
   * namespaces every persisted key, uses its own Web Lock, its own remote
   * file name, built-in providers only and the legacy v1 engine.
   */
  readonly vaultId: SyncVaultChannelId;
  /** Fork (clowder projects, A1c): everything that tells this channel apart (5.1). */
  readonly channel: SyncVaultChannel;
  readonly remoteTarget: SyncRemoteTarget;
  readonly convergentLockName: string;
  private state: SyncManagerState;
  private stateSnapshot: SyncManagerState; // Immutable snapshot for useSyncExternalStore
  private adapters: Map<CloudProvider, CloudAdapter> = new Map();
  private eventListeners: Set<SyncEventCallback> = new Set();
  private stateChangeListeners: Set<() => void> = new Set(); // For useSyncExternalStore
  private masterPassword: string | null = null; // In memory only!
  private syncSecurityGeneration = 0;
  private hasStorageListener = false;
  // Promise that resolves once startup provider secret decryption finishes.
  // Awaited by getConnectedAdapter() to prevent using still-encrypted tokens.
  private decryptionReady: Promise<void>;
  // Per-provider flag: true once that provider's secrets have been
  // successfully decrypted.  When false, getConnectedAdapter() will
  // retry decryption before using the tokens.
  private providerDecrypted: Record<CloudProvider, boolean> = {
    github: false, google: false, onedrive: false, webdav: false, s3: false,
  };
  // Per-provider sequence counters for async decrypt callbacks (startup,
  // cross-window storage events).  Bumped by any state mutation so stale
  // decrypt results are discarded.
  private providerDecryptSeq: Record<CloudProvider, number> = {
    github: 0, google: 0, onedrive: 0, webdav: 0, s3: 0,
  };
  private providerAuthAttemptSeq: Record<CloudProvider, number> = {
    github: 0, google: 0, onedrive: 0, webdav: 0, s3: 0,
  };
  private providerAuthRestoreState: Record<CloudProvider, ProviderAuthRestoreState | null> = {
    github: null, google: null, onedrive: null, webdav: null, s3: null,
  };
  // Per-provider write sequence counters for saveProviderConnection.
  // Only bumped when a new save is initiated, so status-only updates
  // (which don't persist) cannot discard an in-flight encrypted write.
  private providerWriteSeq: Record<CloudProvider, number> = {
    github: 0, google: 0, onedrive: 0, webdav: 0, s3: 0,
  };
  private providerWritePending: Partial<Record<CloudProvider, Promise<void>>> = {};
  /** Optional abort signal for the in-flight syncNow / convergent upload path. */
  activeSyncAbortSignal: AbortSignal | undefined;
  /**
   * Fork (Clowder team sync): the team group the payload of the in-flight
   * upload was sliced for. A merge inside the upload drops the tag; the
   * outgoing payload must still belong to this group.
   */
  private teamOutgoingGroupPath: string | null = null;
  /**
   * Fork (clowder projects, A2b, 3.19 P5-K): during one upload of a project
   * whose list is in force, the credential ids its last line also allows:
   * those of the stored base, and those of the file the upload merged with
   * (`prepareMergePayloads`). Fork (3.4 / 3.4a): `refuse` — ids the round
   * holds outside the project, never allowed by a merged file. Fork
   * (compat-1): `files` — the file the round inspected and the files the
   * upload merged with (their outside snippet targets may stay).
   */
  private projectUploadIds: {
    base: CredentialIdLists;
    file: CredentialIdLists;
    refuse?: CredentialIdLists;
    files: Array<Pick<SyncPayload, 'snippets'>>;
  } | null = null;
  /** Fork (clowder projects, compat-1): the snippets of this project's file as last inspected. */
  private projectInspectedFile: Pick<SyncPayload, 'snippets'> | null = null;
  /** Fork (clowder projects, A3a, 4.5): the raw `clowderMeta` of this project's file as last inspected. */
  private projectInspectedMeta: unknown = null;
  /**
   * Fork (clowder projects, 1.2 A6, section 8): this project's file as last
   * inspected or uploaded here (`payload` null: none in the cloud) — the
   * version the next upload's records compare with. Null: never read here.
   */
  private projectInspectedPayload: { payload: SyncPayload | null } | null = null;
  /**
   * Fork (clowder projects, A3a, 4.5): during one upload of a project, the
   * `clowderMeta` of every file it carries forward (the inspected one, then
   * the newer ones the manager merged in), and what the last decorate sent.
   * Fork (1.2 A6): the file version the upload replaces (the last merged,
   * else the inspected one), the round's edit base, and the
   * items both sides changed (7.7).
   */
  private projectUploadMeta: {
    files: unknown[];
    last: { meta: ClowderProjectMeta; payload: SyncPayload } | null;
    replaces: { payload: SyncPayload | null; meta: unknown; merged: boolean } | null;
    editBase: SyncPayload | null;
    /** The group renamed here (the round's record): a file still named so is this group's file. */
    renamedFrom: string | null;
    conflicts: ClowderEditConflict[];
  } | null = null;
  /**
   * Fork (clowder projects, 1.2 A6, 7.7): the stored base as it was when this
   * project's file was last inspected — the version the round's edits
   * started from (its pull records a new base before the upload).
   */
  private projectEditBase: SyncPayload | null = null;
  /** Fork (clowder projects, 1.2 A6, 7.7): the items the last upload changed while a teammate did too. */
  private lastProjectUploadConflicts: ClowderEditConflict[] = [];
  /**
   * Fork (clowder projects, A3b, 3.13 п. 3, п. 9): during one upload of a
   * project, the removals of the round's journal it carries (`removed`
   * records of this device) and every removal in force by hash (left out
   * by the last line too).
   */
  private projectUploadRemovals: {
    outgoing: ReadonlyArray<{ kind: ProjectCredentialKind; id: string; at: number; hash: string }>;
    exclude: ReadonlyArray<{ kind: ProjectItemKind; id: string; hash: string }>;
  } | null = null;

  constructor(vault: SyncVaultId | SyncVaultChannel = 'personal') {
    // Fork (clowder projects, A1c): a `p…` channel comes resolved from the
    // registry (getCloudSyncManager); a bare id is only personal or Freedom.
    let channel: SyncVaultChannel;
    if (typeof vault === 'string') {
      if (!isSyncVaultId(vault)) {
        throw new Error(`Unknown sync vault: ${String(vault)}`);
      }
      channel = resolveSyncVault(vault, null);
    } else if (vault && typeof vault === 'object' && SYNC_VAULT_ID_PATTERN.test(vault.id)) {
      channel = vault;
    } else {
      throw new Error('Unknown sync vault channel');
    }
    this.channel = channel;
    this.vaultId = channel.id;
    this.remoteTarget = channel.remoteTarget;
    this.convergentLockName = channel.convergentLockName;
    this.state = this.loadInitialState();
    this.stateSnapshot = { ...this.state };
    this.setupCrossWindowSync();
    // Decrypt provider secrets asynchronously after initial load
    this.decryptionReady = this.initProviderDecryption();
  }

  // ==========================================================================
  // State Management
  // ==========================================================================

  private loadInitialState(): SyncManagerState {
    return loadInitialStateImpl.call(this);
  }

  private loadProviderConnection(provider: CloudProvider): ProviderConnection {
    return loadProviderConnectionImpl.call(this, provider);
  }

  /**
   * Asynchronously decrypt provider connection secrets after initial load.
   * Runs once at construction; decrypted tokens replace the encrypted ones
   * in-memory so adapters can use them.
   */
  private async initProviderDecryption(): Promise<void> {
    return initProviderDecryptionImpl.call(this);
  }

  private async saveProviderConnection(
    provider: CloudProvider,
    connection: ProviderConnection,
    authAttemptId?: number,
    assertCanPersist?: () => void,
    preserveStoredSecrets = false,
  ): Promise<void> {
    return saveProviderConnectionImpl.call(
      this, provider, connection, authAttemptId, assertCanPersist, preserveStoredSecrets,
    );
  }

  private loadFromStorage<T>(key: string): T | null {
    return loadFromStorageImpl.call(this, key);
  }

  private saveToStorage(key: string, value: unknown): boolean {
    return saveToStorageImpl.call(this, key, value);
  }

  private removeFromStorage(key: string): void {
    return removeFromStorageImpl.call(this, key);
  }

  // ==========================================================================
  // Cross-window sync (Electron settings window, etc.)
  // ==========================================================================

  private setupCrossWindowSync(): void {
    return setupCrossWindowSyncImpl.call(this);
  }

  private safeJsonParse<T>(value: string | null): T | null {
    return safeJsonParseImpl.call(this, value);
  }

  private handleStorageEvent = (event: StorageEvent): void => {
    return handleStorageEventImpl.call(this, event);
  }

  private async getConnectedAdapter(provider: CloudProvider): Promise<CloudAdapter> {
    this.assertChannelProvider(provider);
    return getConnectedAdapterImpl.call(this, provider);
  }

  /**
   * If `error` indicates OneDrive's refresh token is dead, clear the stale
   * tokens so the provider drops to a reconnect state instead of retrying the
   * dead token. Returns true when handled. Safe no-op otherwise.
   */
  private handleProviderReauthRequired(provider: CloudProvider, error: unknown): boolean {
    return handleProviderReauthRequiredImpl.call(this, provider, error);
  }

  // ==========================================================================
  // Event System
  // ==========================================================================

  subscribe(callback: SyncEventCallback): () => void {
    this.eventListeners.add(callback);
    return () => this.eventListeners.delete(callback);
  }

  /**
   * Subscribe to state changes for useSyncExternalStore
   * This is a simpler subscription that just notifies when state changes
   */
  subscribeToStateChanges(callback: () => void): () => void {
    this.stateChangeListeners.add(callback);
    return () => this.stateChangeListeners.delete(callback);
  }

  private emit(event: SyncEvent): void {
    // Update snapshot and notify state change listeners first
    this.notifyStateChange();
    // Then notify event listeners
    this.eventListeners.forEach(cb => cb(event));
  }

  /**
   * Notify all state change listeners and update snapshot
   * Call this after any state mutation
   * Uses deep clone to ensure React detects changes in nested objects
   */
  private notifyStateChange(): void {
    // Deep clone the state to ensure all nested objects are new references
    const providers: Record<CloudProvider, ProviderConnection> = {};
    for (const [providerId, connection] of Object.entries(this.state.providers)) {
      providers[providerId] = { ...connection };
    }
    this.stateSnapshot = {
      ...this.state,
      providers,
      syncHistory: [...this.state.syncHistory],
      convergentConflicts: [...this.state.convergentConflicts],
      currentConflict: this.state.currentConflict ? { ...this.state.currentConflict } : null,
    };
    this.stateChangeListeners.forEach(cb => cb());
  }

  private bumpSyncSecurityGeneration(): void {
    this.syncSecurityGeneration += 1;
  }

  private getSyncSecurityGeneration(): number {
    return this.syncSecurityGeneration;
  }

  private assertSyncSecurityGeneration(expectedGeneration?: number): void {
    if (expectedGeneration === undefined) return;
    if (
      expectedGeneration !== this.syncSecurityGeneration
      || this.state.securityState !== 'UNLOCKED'
      || !this.masterPassword
    ) {
      throw new Error('Sync cancelled because master key changed');
    }
  }

  // ==========================================================================
  // Public API - State Accessors
  // ==========================================================================

  getState(): Readonly<SyncManagerState> {
    return this.stateSnapshot;
  }

  getAdapter(provider: CloudProvider): CloudAdapter | undefined {
    return this.adapters.get(provider);
  }

  getSecurityState(): SecurityState {
    return this.state.securityState;
  }

  getSyncState(): SyncState {
    return this.state.syncState;
  }

  getProviderConnection(provider: CloudProvider): ProviderConnection {
    return { ...this.state.providers[provider] };
  }

  getAllProviders(): Record<CloudProvider, ProviderConnection> {
    return { ...this.state.providers };
  }

  getCurrentConflict(): ConflictInfo | null {
    return this.state.currentConflict;
  }

  isUnlocked(): boolean {
    return this.state.securityState === 'UNLOCKED';
  }

  /** Fork (clowder projects, A1c): a project channel (Freedom or `p…`), not personal sync. */
  get isProjectVault(): boolean {
    return this.channel.kind === 'project';
  }

  /**
   * Fork (clowder projects, A1c): a `p…` project connects only its own
   * built-in providers (S3 and WebDAV, 5.1). Personal and Freedom: unchanged.
   */
  private assertChannelProvider(provider: CloudProvider): void {
    if (!this.isProjectVault || this.channel.isFreedom) return;
    if (this.channel.builtinProviders.some((id) => id === provider)) return;
    throw new Error(`Provider ${String(provider)} is not available for this project`);
  }

  // ==========================================================================
  // Master Key Management
  // ==========================================================================

  /**
   * Set up a new master key (first time setup)
   */
  async setupMasterKey(password: string): Promise<void> {
    return setupMasterKeyImpl.call(this, password);
  }

  /**
   * Unlock the vault with master password
   */
  async unlock(password: string): Promise<boolean> {
    return unlockImpl.call(this, password);
  }

  /**
   * Lock the vault
   */
  lock(): void {
    return lockImpl.call(this);
  }

  /**
   * Change master password
   */
  async changeMasterKey(oldPassword: string, newPassword: string): Promise<boolean> {
    return changeMasterKeyImpl.call(this, oldPassword, newPassword);
  }

  /**
   * Verify if a password is correct
   */
  async verifyPassword(password: string): Promise<boolean> {
    return verifyPasswordImpl.call(this, password);
  }

  // ==========================================================================
  // Provider Authentication
  // ==========================================================================

  /**
   * Start authentication flow for a provider
   * Returns data needed for the auth flow (device code for GitHub, URL for others).
   *
   * For PKCE providers (Google / OneDrive) the caller must supply the
   * redirect URI the loopback callback server bound to — the port is chosen
   * dynamically by the main process (#823) so it can't be hardcoded here.
   */
  async startProviderAuth(
    provider: CloudProvider,
    redirectUri?: string
  ): Promise<StartProviderAuthResult> {
    this.assertChannelProvider(provider);
    return startProviderAuthImpl.call(this, provider, redirectUri);
  }

  /**
   * Complete GitHub Device Flow authentication
   */
  async completeGitHubAuth(
    deviceCode: string,
    interval: number,
    expiresAt: number,
    onPending?: () => void,
    signal?: AbortSignal,
    authAttemptId?: number
  ): Promise<void> {
    return completeGitHubAuthImpl.call(this, deviceCode, interval, expiresAt, onPending, signal, authAttemptId);
  }

  /**
   * Complete PKCE OAuth flow (Google/OneDrive)
   */
  async completePKCEAuth(
    provider: 'google' | 'onedrive',
    code: string,
    redirectUri: string,
    authAttemptId?: number
  ): Promise<void> {
    return completePKCEAuthImpl.call(this, provider, code, redirectUri, authAttemptId);
  }

  /**
   * Connect config-based providers (WebDAV/S3)
   */
  async connectConfigProvider(
    provider: 'webdav' | 's3',
    config: WebDAVConfig | S3Config
  ): Promise<void> {
    return connectConfigProviderImpl.call(this, provider, config);
  }

  /**
   * Connect a namespaced plugin sync Provider (encrypted-object storage only).
   */
  async connectPluginProvider(
    providerId: string,
    configuration: unknown = {},
    credential?: unknown,
  ): Promise<void> {
    if (this.isProjectVault) {
      throw new Error('Team sync supports built-in providers only');
    }
    return connectPluginProviderImpl.call(this, providerId, configuration, credential);
  }

  /**
   * Replace the live set of contribution-available plugin sync provider IDs.
   * Call when plugin contributions change so disabled/uninstalled providers
   * leave the auto-sync ready set.
   */
  setAvailablePluginSyncProviders(providerIds: readonly string[]): void {
    // Team sync never uses plugin providers (their secrets are keyed by
    // provider id only and would collide with the personal pipeline).
    if (this.isProjectVault) return;
    setAvailablePluginSyncProviderIdsImpl.call(this, providerIds);
  }

  /**
   * Fork (team sync): called by the sync engine right before a payload is
   * encrypted for upload. The team manager re-projects it onto the team
   * group (so a merge with a foreign remote can never upload personal data)
   * and tags it with `teamGroupPath`. Fails closed when no team group is set.
   * Fork (clowder projects, A1c): the group of this project's own config;
   * the slice is still made by references until A2b.
   */
  decorateOutgoingPayload(payload: SyncPayload): SyncPayload {
    if (!this.isProjectVault) return payload;
    const groupPath = readProjectTeamSyncConfig(this.channel).groupPath;
    if (!groupPath) {
      throw new Error('Team group is not configured');
    }
    // A slice made for another group (the team group was renamed or switched
    // while the upload was in flight) is never re-projected: that would
    // upload an empty team file. Fail closed; the next round retries.
    const slicedFor = readTeamGroupPathFromPayload(payload) ?? this.teamOutgoingGroupPath;
    if (slicedFor && slicedFor !== groupPath) {
      throw new TeamSyncGroupChangedError(slicedFor, groupPath);
    }
    // Fork (clowder projects, A2b, 3.19 P5-K): once the project's list is in
    // force (always for `p…`, Freedom after migration_v1) the upload is the
    // project view, and every key, identity and proxy profile in it must be
    // listed in this project, in the file this upload merged with, or in the
    // stored base — else ProjectForeignItemError and nothing leaves.
    const categories = readProjectSyncCategories(this.channel.id);
    const legacyFormat = usesLegacyBucketPayloadFormat(this.channel.id, categories);
    const space = readProjectSpaceSnapshot(this.channel);
    if (space) {
      const uploadIds = this.projectUploadIds;
      const scope = projectScopeFor(space, groupPath);
      // Fork (clowder projects, A4, 3.4 / 3.16): another project's item is never
      // allowed, and what the round holds outside the project is never taken
      // from the stored base either.
      const otherListed = otherProjectsMembers(space.project.id, space.projects);
      const refuse = unionCredentialIds(uploadIds?.refuse, otherListed);
      const view = projectOutgoingPayload(payload, scope, [
        minusCredentialIds(space.project.members, otherListed),
        minusCredentialIds(uploadIds?.base, refuse),
        minusCredentialIds(uploadIds?.file, refuse),
      ], uploadIds?.files ?? []);
      const withCategories = legacyFormat
        ? view
        : this.preserveV2OutgoingCategories(view, payload, categories, {
          groupPath: scope.groupPath,
          otherGroupPaths: scope.otherGroupPaths,
          projectId: space.project.uid,
          projectHosts: view.hosts,
        });
      // Fork (clowder projects, A3b, 3.13 п. 9): never the removed version of an item.
      const removals = this.projectUploadRemovals;
      return this.withProjectMeta(
        removals?.exclude.length ? withoutRemovedItems(withCategories, removals.exclude, scope) : withCategories,
      );
    }
    // Fork (clowder projects, A4, 3.16): Freedom before migration_v1 (by references) never
    // carries another project's key, identity or proxy profile.
    const otherSpaces = readProjectSpaces();
    const otherGroupPaths = otherSpaces
      .filter((project) => project.id !== this.channel.id)
      .map((project) => project.groupPath)
      .filter(Boolean);
    const teamProjected = legacyFormat
      ? projectTeamPayload(payload, groupPath)
      : this.preserveV2OutgoingCategories(
        projectTeamPayload(payload, groupPath, {
          syncCategories: categories,
          projectId: this.channel.id,
          otherGroupPaths,
        }),
        payload,
        categories,
        { groupPath, otherGroupPaths, projectId: this.channel.id },
      );
    return this.withProjectMeta(refuseOtherProjectItems(
      teamProjected,
      otherProjectsMembers(this.channel.id, otherSpaces),
    ));
  }

  private preserveV2OutgoingCategories(
    view: SyncPayload,
    source: SyncPayload,
    categories: ProjectSyncCategories,
    scope: ProjectCategoryScope,
  ): SyncPayload {
    const ext = source as SyncPayload & ProjectCategoryPayload;
    const effectiveScope: ProjectCategoryScope = {
      ...scope,
      projectHosts: view.hosts,
    };
    const extractionCategories: ProjectSyncCategories = {
      hosts: true,
      credentials: true,
      snippets: true,
      notes: categories.notes || Array.isArray(ext.notes) || Array.isArray(ext.noteGroups),
      portForwarding: categories.portForwarding || Array.isArray(ext.portForwardingRules),
      knownHosts: categories.knownHosts || Array.isArray(ext.knownHosts),
      sftpBookmarks: categories.sftpBookmarks || Array.isArray(ext.sftpBookmarks),
      aiRules: categories.aiRules || ext.aiRules !== undefined || ext.settings?.ai !== undefined,
    };
    const sliced = sliceProjectCategories(
      {
        hosts: view.hosts ?? [],
        snippets: view.snippets ?? [],
        snippetPackages: view.snippetPackages ?? [],
        notes: ext.notes,
        noteGroups: ext.noteGroups,
        portForwardingRules: ext.portForwardingRules,
        knownHosts: ext.knownHosts,
        sftpBookmarks: ext.sftpBookmarks,
        aiRules: ext.aiRules,
        settings: ext.settings,
      } as ProjectCategoryLocalVault,
      effectiveScope,
      extractionCategories,
    );
    const ctx = resolveProjectCategoryScope(effectiveScope, view.hosts ?? []);
    const next: SyncPayload & ProjectCategoryPayload = {
      ...view,
      hosts: categories.sftpBookmarks
        ? (view.hosts ?? []).map((host) => sanitizeHostSftpBookmarks(host, ctx))
        : view.hosts,
    };
    if (extractionCategories.notes) {
      next.notes = sliced.payload.notes ?? [];
      next.noteGroups = sliced.payload.noteGroups ?? [];
    }
    if (extractionCategories.portForwarding) {
      next.portForwardingRules = sliced.payload.portForwardingRules ?? [];
    }
    if (extractionCategories.knownHosts) {
      next.knownHosts = sliced.payload.knownHosts ?? [];
    }
    if (extractionCategories.sftpBookmarks) {
      next.sftpBookmarks = sliced.payload.sftpBookmarks ?? [];
    }
    if (extractionCategories.aiRules && sliced.payload.aiRules) {
      assertNoForbiddenAISecrets(sliced.payload.aiRules);
      next.aiRules = sliced.payload.aiRules;
    }
    if (next.syncMeta?.deletions && next.syncMeta.deletions.length > 0) {
      const filtered = filterDeletionsForEnabledCategories(next.syncMeta.deletions, categories);
      if (filtered.length !== next.syncMeta.deletions.length) {
        next.syncMeta = { ...next.syncMeta, deletions: filtered };
      }
    }
    return next;
  }

  /**
   * Fork (clowder projects, A3b, 3.13 п. 3): called by the sync engine right
   * after it computed an upload's `syncMeta` (its deletions): every
   * `removed` record of the project file's metadata gets its marked
   * duplicate `clowder-r4:<hash>` in `syncMeta.deletions` for members on
   * Clowder 1.0.0 — replacing the engine's own record of that id. Personal:
   * the same payload.
   */
  finalizeOutgoingPayload(payload: SyncPayload): SyncPayload {
    if (!this.isProjectVault) return payload;
    const meta = (payload as { clowderMeta?: Partial<ClowderProjectMeta> }).clowderMeta;
    return Array.isArray(meta?.removed) ? withMarkedRemovalDeletions(payload, meta.removed) : payload;
  }

  /**
   * Fork (clowder projects, A3a, 4.5): the outgoing project payload with its
   * `clowderMeta` — the metadata of the files this upload carries forward,
   * this device as a member, and from the device cache what an upload by
   * Clowder 1.0.0 dropped. Added last, after every projection: it is never
   * part of the slice, the hash, the base or the shrink guard.
   */
  private withProjectMeta(projected: SyncPayload): SyncPayload {
    const files = this.projectUploadMeta?.files ?? [this.projectInspectedMeta];
    const upload = this.projectUploadMeta;
    const composed = composeProjectUploadMeta(this.channel, {
      deviceId: this.state.deviceId,
      files,
      payload: projected,
      removals: this.projectUploadRemovals?.outgoing ?? [], // Fork (clowder projects, A3b, 3.13 п. 3)
      // Fork (clowder projects, 1.2 A6, section 8): records against the version this upload replaces.
      ...(upload ? projectUploadRecordsInput(upload, projected) : {}),
    });
    if (!composed) return projected;
    const { meta } = composed;
    const decorated = { ...projected, clowderMeta: meta } as SyncPayload;
    if (upload) {
      upload.last = { meta, payload: projected };
      upload.conflicts = composed.conflicts;
    }
    return decorated;
  }

  /**
   * Fork (clowder projects, 1.2 A6, 7.7): the items the last upload of this
   * project changed while a teammate changed them too (this version stayed),
   * taken once.
   */
  takeProjectUploadConflicts(): ClowderEditConflict[] {
    const conflicts = this.lastProjectUploadConflicts;
    this.lastProjectUploadConflicts = [];
    return conflicts;
  }

  /**
   * Fork (clowder projects, 1.2 A6 r3, 7.7): the round's pull recorded the
   * inspected file as the stored base, and `outgoing` (what this device
   * holds now) still has to go up. What it sends against a teammate's
   * version keeps — in the device cache, until an upload goes — the version
   * its edit started from (the base as inspected): the retry of a failed
   * upload still names the conflict.
   */
  holdProjectEdits(outgoing: SyncPayload, renamedFrom?: string | null): void {
    if (!this.isProjectVault || !this.projectInspectedPayload) return;
    holdProjectEdits(this.channel, {
      ...projectUploadRecordsInput({
        replaces: { payload: this.projectInspectedPayload.payload, meta: this.projectInspectedMeta, merged: false },
        editBase: this.projectEditBase,
        renamedFrom: renamedFrom ?? null,
      }, outgoing),
      outgoing,
    });
  }

  /** Fork (clowder projects, 1.2 A6 r3, 7.7): this device holds the file's version: nothing waits to go against it. */
  releaseProjectEdits(): void {
    if (this.isProjectVault) releaseProjectEdits(this.channel);
  }

  /** Fork (clowder projects, A2b): the credential ids of this project's stored bases (every provider). */
  private async loadProjectBaseCredentialIds(): Promise<CredentialIdLists> {
    const providers: Array<CloudProvider | undefined> = [undefined, 'github', 'google', 'onedrive', 'webdav', 's3'];
    const bases = await Promise.all(providers.map((provider) => this.loadSyncBase(provider).catch(() => null)));
    return unionCredentialIds(...bases.map(credentialIdsOf));
  }

  /**
   * Fork (Clowder team sync): run one team upload, remembering the group its
   * payload was sliced for (see decorateOutgoingPayload). When the upload is
   * refused because the group changed, the manager is put back to idle so
   * the next round is not reported as busy.
   */
  private async runTeamUpload<T>(
    payload: SyncPayload | undefined,
    task: () => Promise<T>,
    refuse?: CredentialIdLists,
    removals?: CloudSyncManager['projectUploadRemovals'],
    renamedFrom?: string | null, // Fork (clowder projects, 1.2 A6)
  ): Promise<T> {
    if (!this.isProjectVault) return task();
    this.lastProjectUploadConflicts = []; // Fork (clowder projects, 1.2 A6, 7.7)
    const previous = this.teamOutgoingGroupPath;
    const previousUploadIds = this.projectUploadIds;
    const previousUploadMeta = this.projectUploadMeta;
    const previousUploadRemovals = this.projectUploadRemovals;
    this.projectUploadRemovals = removals ?? null; // Fork (clowder projects, A3b)
    this.teamOutgoingGroupPath = readTeamGroupPathFromPayload(payload);
    // Fork (clowder projects, A3a, 4.5): the metadata this upload carries forward.
    const uploadMeta: NonNullable<CloudSyncManager['projectUploadMeta']> = {
      files: [this.projectInspectedMeta],
      last: null,
      // Fork (clowder projects, 1.2 A6): the file as inspected, until a newer one is merged in.
      replaces: this.projectInspectedPayload
        ? { payload: this.projectInspectedPayload.payload, meta: this.projectInspectedMeta, merged: false }
        : null,
      editBase: this.projectEditBase,
      renamedFrom: renamedFrom ?? null,
      conflicts: [],
    };
    this.projectUploadMeta = uploadMeta;
    try {
      // Fork (clowder projects, A2b): what the last line allows besides the list.
      this.projectUploadIds = readProjectSpaceSnapshot(this.channel)
        ? {
            base: await this.loadProjectBaseCredentialIds(),
            file: unionCredentialIds(),
            ...(refuse ? { refuse } : {}),
            files: this.projectInspectedFile ? [this.projectInspectedFile] : [],
          }
        : null;
      const result = await task();
      // Fork (clowder projects, A3a, 4.5): what went out is what the device cache keeps.
      if (uploadMeta.last && hasSuccessfulUpload(result)) {
        // (1.2 A6 r3: this also drops what a pull held for the upload, 7.7.)
        noteUploadedProjectMeta(this.channel, uploadMeta.last.meta, uploadMeta.last.payload, Date.now(), this.state.deviceId);
        this.projectInspectedMeta = uploadMeta.last.meta;
        // Fork (clowder projects, 1.2 A6): the file is this upload now; the items both sides changed.
        this.projectInspectedPayload = { payload: uploadMeta.last.payload };
        this.lastProjectUploadConflicts = uploadMeta.conflicts;
      } else if (hasSuccessfulUpload(result)) {
        releaseProjectEdits(this.channel); // Fork (clowder projects, 1.2 A6 r3, 7.7): the upload went
      }
      return result;
    } catch (error) {
      // Fork (clowder projects, A2b): the last line refused the upload: nothing left, back to idle.
      if (isTeamSyncGroupChangedError(error) || isProjectForeignItemError(error) || isProjectFileMetaError(error)) {
        if (this.state.syncState === 'SYNCING') this.state.syncState = 'IDLE';
        for (const [provider, connection] of Object.entries(this.state.providers)) {
          if (connection?.status === 'syncing') this.updateProviderStatus(provider as CloudProvider, 'connected');
        }
        this.notifyStateChange();
      }
      throw error;
    } finally {
      this.teamOutgoingGroupPath = previous;
      this.projectUploadIds = previousUploadIds;
      this.projectUploadMeta = previousUploadMeta;
      this.projectUploadRemovals = previousUploadRemovals;
    }
  }

  /**
   * Fork (Clowder team sync): the two sides of an upload-time three-way merge.
   * The team drops deletion records that no longer describe the item (V1:
   * already applied here, or carried for an item the newer remote holds
   * again), so they never act as tombstones. Personal: unchanged.
   */
  prepareMergePayloads(
    base: SyncPayload | null,
    local: SyncPayload,
    remote: SyncPayload,
  ): { local: SyncPayload; remote: SyncPayload } {
    if (!this.isProjectVault) return { local, remote };
    // Fork (clowder projects, A2b, 3.19 P5-K): the file this upload merges with.
    if (this.projectUploadIds) {
      this.projectUploadIds = {
        ...this.projectUploadIds,
        file: unionCredentialIds(this.projectUploadIds.file, credentialIdsOf(remote)),
        files: [...this.projectUploadIds.files, { snippets: remote.snippets }],
      };
    }
    // Fork (clowder projects, A3a, 4.5): the merged file's metadata comes back in decorate.
    if (this.projectUploadMeta) {
      this.projectUploadMeta.files.push(readClowderMetaField(remote));
      // Fork (clowder projects, 1.2 A6): the upload replaces this newer version now.
      this.projectUploadMeta.replaces = { payload: withoutClowderMeta(remote), meta: readClowderMetaField(remote), merged: true };
    }
    return prepareTeamMergeSides(base, withoutClowderMeta(local), withoutClowderMeta(remote));
  }

  /**
   * Fork (team sync): reject a decrypted remote payload made for another
   * team group before it is merged. Personal: no-op.
   */
  assertIncomingPayload(payload: SyncPayload): void {
    if (!this.isProjectVault) return;
    // Fork (clowder projects, A1c): this project's own group.
    const groupPath = readProjectTeamSyncConfig(this.channel).groupPath;
    if (groupPath) assertTeamPayloadMatchesGroup(payload, groupPath);
    // Fork (clowder projects, A3a, 3.21): a file for a newer format or another project is never merged.
    const metaRefusal = checkProjectFileMeta(this.channel, payload);
    if (metaRefusal) {
      throw new ProjectFileMetaError(metaRefusal === 'projectFileNewerFormat' ? 'newerFormat' : 'otherProject');
    }
  }

  /**
   * Reset provider status to disconnected without tearing down existing connections.
   * Used when an auth attempt is cancelled/fails — avoids destroying a previously
   * working connection if the user was re-authenticating.
   */
  resetProviderStatus(provider: CloudProvider, authAttemptId?: number): void {
    return resetProviderStatusImpl.call(this, provider, authAttemptId);
  }

  setProviderError(provider: CloudProvider, error: string): void {
    return setProviderErrorImpl.call(this, provider, error);
  }

  /**
   * Release the transient 'connecting' UI state without disturbing the adapter
   * or the auth restore snapshot. Used by PKCE flows after the browser handoff
   * has succeeded, so the settings page isn't visually stuck at "connecting"
   * while we wait for the redirect callback in the background.
   */
  clearConnectingStatus(provider: CloudProvider): void {
    return clearConnectingStatusImpl.call(this, provider);
  }

  clearProviderError(provider: CloudProvider): void {
    return clearProviderErrorImpl.call(this, provider);
  }

  cancelProviderAuthAttempt(provider: CloudProvider, authAttemptId?: number): void {
    return cancelProviderAuthAttemptImpl.call(this, provider, authAttemptId);
  }

  /**
   * Disconnect a provider
   */
  async disconnectProvider(provider: CloudProvider): Promise<void> {
    return disconnectProviderImpl.call(this, provider);
  }

  private updateProviderStatus(
    provider: CloudProvider,
    status: ProviderConnection['status'],
    error?: string
  ): void {
    return updateProviderStatusImpl.call(this, provider, status, error);
  }

  private isActiveAuthAttempt(provider: CloudProvider, authAttemptId: number): boolean {
    return isActiveAuthAttemptImpl.call(this, provider, authAttemptId);
  }

  private buildAccountFromConfig(
    provider: 'webdav' | 's3',
    config: WebDAVConfig | S3Config
  ): ProviderAccount {
    return buildAccountFromConfigImpl.call(this, provider, config);
  }

  // ==========================================================================
  // Sync Operations
  // ==========================================================================

  private syncAnchorKey(provider: CloudProvider): string {
    return syncAnchorKeyImpl.call(this, provider);
  }

  private createSyncedFileSignature(syncedFile: SyncedFile | null): Promise<string | null> {
    return createSyncedFileSignatureMethodImpl.call(this, syncedFile);
  }

  private loadSyncAnchor(provider: CloudProvider): ProviderSyncAnchor | null {
    return loadSyncAnchorImpl.call(this, provider);
  }

  private async saveSyncAnchor(
    provider: CloudProvider,
    syncedFile: SyncedFile | null,
    resourceId?: string | null,
    assertCanPersist?: () => void,
  ): Promise<void> {
    // Fork (clowder projects, 6.4): Freedom's anchors are a sign of clowder_last_run_v1.
    const followLastRun = this.channel?.isFreedom ? beginClowderLastRunFollow() : null;
    await saveSyncAnchorImpl.call(this, provider, syncedFile, resourceId, assertCanPersist);
    followLastRun?.();
  }

  private clearSyncAnchor(provider?: CloudProvider): void {
    const followLastRun = this.channel?.isFreedom ? beginClowderLastRunFollow() : null; // Fork (clowder projects, 6.4)
    clearSyncAnchorImpl.call(this, provider);
    followLastRun?.(); // Fork (clowder projects, 6.4)
  }

  private async inspectProviderRemoteState(
    provider: CloudProvider,
    adapter: CloudAdapter,
    allowNotModified = false,
  ): Promise<{
    remoteChanged: boolean;
    remoteFile: SyncedFile | null;
    error?: string;
  }> {
    return inspectProviderRemoteStateImpl.call(this, provider, adapter, allowNotModified);
  }

  /**
   * Helper: Check for conflicts with a specific provider
   *
   * Fails closed on inspection error: throws rather than returning a
   * `{conflict: false, error}` tuple. The previous return-shape let
   * `syncAll`'s `validUploads` filter — which checks `!r.error` (the
   * outer per-provider try/catch error) and `!r.check?.conflict` but
   * NOT `r.check?.error` — admit this provider into the upload batch
   * with `conflict: false`, which then proceeded to upload stale local
   * data over the remote (the exact #711/#719 failure mode on a
   * transient download 5xx). Throwing surfaces the failure through the
   * same per-provider try/catch that already handles connection errors.
   */
  private async checkProviderConflict(
    provider: CloudProvider,
    adapter: CloudAdapter
  ): Promise<{
    conflict: boolean;
    remoteFile?: SyncedFile;
  }> {
    return checkProviderConflictImpl.call(this, provider, adapter);
  }

  async inspectProviderRemote(provider: CloudProvider): Promise<{
    remoteChanged: boolean;
    remoteFile: SyncedFile | null;
    payload: SyncPayload | null;
  }> {
    // Fork (clowder projects, 1.2 A6, 7.7): the base before the round's pull — where its edits started from.
    const editBase = this.isProjectVault ? await this.loadSyncBase(provider).catch(() => null) : null;
    const inspection = await inspectProviderRemoteImpl.call(this, provider);
    if (this.isProjectVault) this.projectEditBase = editBase;
    // Fork (clowder projects, compat-1): the file the next upload is checked against.
    if (this.isProjectVault) this.projectInspectedFile = inspection.payload ? { snippets: inspection.payload.snippets } : null;
    // Fork (clowder projects, A3a, 4.5): its metadata, for the next upload and the device cache.
    if (this.isProjectVault) {
      this.projectInspectedMeta = inspection.payload ? readClowderMetaField(inspection.payload) ?? null : null;
      // Fork (clowder projects, 1.2 A6): the version the next upload's records compare with.
      this.projectInspectedPayload = { payload: inspection.payload ? withoutClowderMeta(inspection.payload) : null };
      noteInspectedProjectFile(this.channel, inspection.payload, {
        writerDeviceId: inspection.remoteFile?.meta?.deviceId ?? null,
        ownDeviceId: this.state.deviceId,
      });
    }
    return inspection;
  }

  async commitRemoteInspection(
    provider: CloudProvider,
    remoteFile: SyncedFile,
    payload: SyncPayload,
    opts: { recordDownload?: boolean } = {},
  ): Promise<void> {
    return commitRemoteInspectionImpl.call(this, provider, remoteFile, payload, opts);
  }

  /**
   * Helper: Upload encrypted file to a provider
   *
   * `payloadForBase`, when supplied, is persisted as the new sync base
   * BEFORE the anchor is advanced. Ordering matters: if the renderer
   * crashes between the two writes, the next startup's inspect must
   * either (a) see no anchor advance and re-merge against the fresh
   * base, or (b) see both advanced consistently. The previous ordering
   * (anchor before base) allowed a crash window where the next run
   * saw "remote unchanged" (anchor matched) but silently kept a stale
   * base, so a subsequent 3-way merge could misclassify entries that
   * landed in this upload.
   */
  private async uploadToProvider(
    provider: CloudProvider,
    adapter: CloudAdapter,
    syncedFile: SyncedFile,
    payloadForBase?: SyncPayload,
    syncSecurityGeneration?: number,
  ): Promise<SyncResult> {
    return uploadToProviderImpl.call(this, provider, adapter, syncedFile, payloadForBase, syncSecurityGeneration);
  }

  /**
   * Build sync payload from current app state
   */
  buildPayload(data: {
    hosts: SyncPayload['hosts'];
    keys: SyncPayload['keys'];
    proxyProfiles?: SyncPayload['proxyProfiles'];
    snippets: SyncPayload['snippets'];
    customGroups: SyncPayload['customGroups'];
    snippetPackages?: SyncPayload['snippetPackages'];
    portForwardingRules?: SyncPayload['portForwardingRules'];
    settings?: SyncPayload['settings'];
  }): SyncPayload {
    return buildPayloadImpl.call(this, data);
  }

  /**
   * Sync to a specific provider
   */
  async syncToProvider(
    provider: CloudProvider,
    payload: SyncPayload,
    opts: {
      overrideShrink?: boolean;
      applyConvergentPayload?: (
        payload: SyncPayload,
        commitReplica: () => Promise<void>,
      ) => Promise<void>;
      signal?: AbortSignal;
      /** One-shot manual sync: skip the convergent fan-out to all providers. */
      forceSingleProvider?: boolean;
    } = {},
  ): Promise<SyncResult> {
    const previous = this.activeSyncAbortSignal;
    this.activeSyncAbortSignal = opts.signal;
    try {
      // Fork (Clowder team sync): team uploads remember their group.
      return await this.runTeamUpload(payload, () => syncToProviderImpl.call(this, provider, payload, opts));
    } finally {
      this.activeSyncAbortSignal = previous;
    }
  }

  /**
   * Download and apply data from a provider
   */
  async downloadFromProvider(provider: CloudProvider): Promise<RemoteSyncPayload | null> {
    return downloadFromProviderImpl.call(this, provider);
  }

  // ========================================================================
  // Gist Revision History (#679)
  // ========================================================================

  /**
   * Get the GitHub Gist revision history. Returns an array of
   * `{ version (SHA), date }` entries, newest first.
   */
  async getGistRevisionHistory(): Promise<Array<{ version: string; date: Date }>> {
    return getGistRevisionHistoryImpl.call(this);
  }

  /**
   * Download and decrypt a specific historical Gist revision.
   * Returns a structured preview (entity counts) plus the full
   * SyncPayload so the caller can offer a one-click restore.
   *
   * Throws if the revision cannot be decrypted (e.g. encrypted with a
   * different master password).
   */
  async downloadGistRevision(sha: string): Promise<{
    payload: SyncPayload;
    meta: import('../../domain/sync').SyncFileMeta;
    preview: {
      hostCount: number;
      keyCount: number;
      snippetCount: number;
      noteCount: number;
      identityCount: number;
      portForwardingRuleCount: number;
    };
  } | null> {
    return downloadGistRevisionImpl.call(this, sha);
  }

  /**
   * Resolve a sync conflict
   */
  async resolveConflict(resolution: ConflictResolution): Promise<RemoteSyncPayload | null> {
    return resolveConflictImpl.call(this, resolution);
  }

  /**
   * Side-effect helper: called BEFORE any syncState assignment that transitions
   * away from BLOCKED. Clears lastShrinkFinding and emits SYNC_BLOCKED_CLEARED
   * so the UI banner (and any other subscriber) gets a single, authoritative
   * "block resolved" signal. The guard on syncState === 'BLOCKED' makes it safe
   * to call unconditionally at every non-BLOCKED assignment site — it no-ops
   * when the state was already non-BLOCKED.
   */
  private exitBlockedState(): void {
    return exitBlockedStateImpl.call(this);
  }

  /**
   * Reset BLOCKED back to IDLE without going through a successful sync.
   * Used by post-merge round-trip to avoid wedging the manager in BLOCKED
   * when the merge already produced safe local state and the round-trip
   * push is just an optimization.
   */
  clearShrinkBlockedState(): void {
    return clearShrinkBlockedStateImpl.call(this);
  }

  /**
   * Returns the last shrink finding that triggered BLOCKED state, or
   * null if not currently blocked. Used by the renderer to hydrate the
   * SyncBlockedBanner when opening Settings after a block happened
   * off-screen.
   */
  getShrinkBlockedFinding(): Extract<ShrinkFinding, { suspicious: true }> | null {
    return getShrinkBlockedFindingImpl.call(this);
  }

  /**
   * Sync to all connected providers
   */
  async syncAllProviders(
    inputPayload?: SyncPayload,
    opts: {
      overrideShrink?: boolean;
      conflictActionOverride?: CloudSyncConflictAction;
      applyConvergentPayload?: (
        payload: SyncPayload,
        commitReplica: () => Promise<void>,
      ) => Promise<void>;
      signal?: AbortSignal;
      /** Fork (clowder projects, 3.4 / 3.4a): ids a newer file merged into this upload must not bring. */
      refuseMergedIds?: CredentialIdLists;
      /** Fork (clowder projects, A3b, 3.13): the removals this upload carries (the round's journal) and keeps out. */
      removals?: CloudSyncManager['projectUploadRemovals'];
      /** Fork (clowder projects, 1.2 A6, section 8): the group renamed here; the file may still carry that name. */
      renamedFrom?: string;
    } = {},
  ): Promise<Map<CloudProvider, SyncResult>> {
    const previous = this.activeSyncAbortSignal;
    this.activeSyncAbortSignal = opts.signal;
    try {
      // Fork (Clowder team sync): team uploads remember their group.
      return await this.runTeamUpload(
        inputPayload,
        () => syncAllProvidersImpl.call(this, inputPayload, opts),
        opts.refuseMergedIds,
        opts.removals ?? null,
        opts.renamedFrom ?? null, // Fork (clowder projects, 1.2 A6)
      );
    } finally {
      this.activeSyncAbortSignal = previous;
    }
  }

  // ==========================================================================
  // Auto-Sync
  // ==========================================================================

  setDeviceName(name: string): void {
    return setDeviceNameImpl.call(this, name);
  }

  setAutoSync(enabled: boolean, intervalMinutes?: number): void {
    return setAutoSyncImpl.call(this, enabled, intervalMinutes);
  }

  setSyncStrategy(strategy: CloudSyncStrategy): void {
    this.state.syncStrategy = strategy;
    this.saveSyncConfig({ preferencesFromMemory: true, memoryKeys: ['syncStrategy'] });
    this.notifyStateChange();
  }

  setPendingLocalSync(pending: boolean): void {
    if (this.state.pendingLocalSync === pending) {
      return;
    }
    this.state.pendingLocalSync = pending;
    this.notifyStateChange();
  }

  private startAutoSync(): void {
    return startAutoSyncImpl.call(this);
  }

  private stopAutoSync(): void {
    return stopAutoSyncImpl.call(this);
  }

  private saveSyncConfig(opts?: {
    preferencesFromMemory?: boolean;
    memoryKeys?: ReadonlyArray<'autoSync' | 'interval' | 'syncStrategy'>;
  }): void {
    return saveSyncConfigImpl.call(this, opts);
  }

  // ==========================================================================
  // Sync Base (three-way merge snapshot)
  // ==========================================================================

  private syncBaseKey(provider?: CloudProvider): string {
    return syncBaseKeyImpl.call(this, provider);
  }

  private syncSnapshotsKey(provider?: CloudProvider): string {
    return syncSnapshotsKeyImpl.call(this, provider);
  }

  private convergentProviderBaselineKey(provider: CloudProvider): string {
    return convergentProviderBaselineKeyImpl.call(this, provider);
  }

  private providerAccountIdKey(provider: CloudProvider): string {
    return providerAccountIdKeyImpl.call(this, provider);
  }

  private loadProviderAccountId(provider: CloudProvider): string | null {
    return loadProviderAccountIdImpl.call(this, provider);
  }

  private saveProviderAccountId(provider: CloudProvider, id: string): void {
    return saveProviderAccountIdImpl.call(this, provider, id);
  }

  async saveSyncBase(
    payload: SyncPayload,
    provider?: CloudProvider,
    assertCanPersist?: () => void,
  ): Promise<void> {
    return saveSyncBaseImpl.call(this, payload, provider, assertCanPersist);
  }

  async loadSyncBase(provider?: CloudProvider): Promise<SyncPayload | null> {
    const base = await loadSyncBaseImpl.call(this, provider);
    // Fork (Clowder team sync): the team base is seen like every team payload
    // (fix6, R7: no `order`, no group configs without settings), so a base
    // stored by an earlier build never makes the shrink guard or the merge
    // count what is no team data. Personal: unchanged. Fork (clowder
    // projects, A1c): every project; the base is this project's own
    // (stored under its prefix) and projected onto the group it was made for.
    if (!this.isProjectVault || !base) return base;
    // Fork (clowder projects, A3a, 4.5): `clowderMeta` is never part of the base.
    const groupPath = readTeamGroupPathFromPayload(base);
    if (!groupPath) return withoutClowderMeta(base);
    // Fork (clowder projects, A2b, 3.19 P5-K): by the project's list the base
    // is the project view — every key, identity and proxy profile kept.
    const space = readProjectSpaceSnapshot(this.channel);
    return space ? projectFileView(base, projectScopeFor(space, groupPath)) : projectTeamPayload(base, groupPath);
  }

  async loadSyncSnapshots(provider?: CloudProvider): Promise<SyncSnapshotEntry[]> {
    return loadSyncSnapshotsImpl.call(this, provider);
  }

  async saveConvergentReplica(record: ConvergentReplicaRecordV2): Promise<void> {
    await saveConvergentReplicaImpl.call(this, record);
    this.state.convergentConflicts = materializeConvergentSyncState(record.state).conflicts;
    this.notifyStateChange();
  }

  async loadConvergentReplica(): Promise<ConvergentReplicaRecordV2 | null> {
    return loadConvergentReplicaImpl.call(this);
  }

  async refreshConvergentConflicts(): Promise<void> {
    const replica = await this.loadConvergentReplica();
    this.state.convergentConflicts = replica
      ? materializeConvergentSyncState(replica.state).conflicts
      : [];
    this.notifyStateChange();
  }

  async saveConvergentProviderBaseline(
    baseline: ConvergentProviderBaselineV2,
    options?: { resourceId?: string | null },
  ): Promise<void> {
    return saveConvergentProviderBaselineImpl.call(this, baseline, options);
  }

  async loadConvergentProviderBaseline(
    provider: CloudProvider,
  ): Promise<ConvergentProviderBaselineV2 | null> {
    return loadConvergentProviderBaselineImpl.call(this, provider);
  }

  async resolveConvergentConflict(
    addressKey: string,
    candidateDot: string,
    applyPayload: (
      payload: SyncPayload,
      commitReplica: () => Promise<void>,
    ) => Promise<void>,
    options?: {
      pluginSidecars?: SyncPayload['pluginSidecars'];
      aiSessions?: SyncPayload['aiSessions'];
    },
  ): Promise<{ payload: SyncPayload; results: Map<CloudProvider, SyncResult> }> {
    return resolveConvergentConflictAndSyncImpl.call(
      this,
      addressKey,
      candidateDot,
      applyPayload,
      options,
    );
  }

  async previewConvergentRecovery(): Promise<SyncPayload | null> {
    return previewConvergentRecoveryImpl.call(this);
  }

  async downgradeConvergentSync(
    confirmed: boolean,
    buildLocalPayload: () => SyncPayload | Promise<SyncPayload>,
    applyPayload: (
      payload: SyncPayload,
      commitReplica: () => Promise<void>,
    ) => Promise<void>,
  ): Promise<Map<CloudProvider, SyncResult>> {
    return downgradeConvergentSyncImpl.call(this, confirmed, buildLocalPayload, applyPayload);
  }

  async withConvergentSyncLock<T>(task: () => Promise<T>): Promise<T> {
    return withConvergentSyncWebLock(task, this.convergentLockName);
  }

  /** Caller must already hold the convergent Web Lock. */
  async syncConvergentProvidersUnderLock(
    payload: SyncPayload,
    applyPayload: (
      payload: SyncPayload,
      commitReplica: () => Promise<void>,
    ) => Promise<void>,
  ): Promise<Map<CloudProvider, SyncResult>> {
    return syncConvergentProvidersUnlockedImpl.call(this, payload, { applyPayload });
  }

  clearConvergentSyncStorage(confirmed = false): Promise<void> {
    return clearConvergentSyncStorageImpl.call(this, confirmed);
  }

  private async completeConvergentSyncDowngrade(confirmed: boolean): Promise<void> {
    if (!confirmed) throw new Error('Explicit confirmation is required to complete downgrade');
    // This method is invoked by downgradeConvergentSyncImpl before it releases
    // the cross-window Web Lock. Clear the replica first so a configuration
    // persistence failure still cannot let another window re-upload v2 state.
    await this.clearConvergentSyncStorage(true);
    // The device-wide convergent config belongs to the personal pipeline.
    if (this.vaultId === 'personal') clearConvergentSyncLocalConfigAfterDowngrade(true);
  }

  private async reencryptSyncStorage(
    oldKey: CryptoKey,
    newKey: CryptoKey,
    newConfig: MasterKeyConfig,
  ): Promise<void> {
    if (this.isProjectVault) {
      return reencryptProjectSyncStorageImpl.call(this, oldKey, newKey, newConfig);
    }
    return reencryptSyncStorageImpl.call(this, oldKey, newKey, newConfig);
  }

  private clearSyncBase(): Promise<void> {
    return clearSyncBaseImpl.call(this);
  }

  private addSyncHistoryEntry(entry: Omit<SyncHistoryEntry, 'id'>): void {
    return addSyncHistoryEntryImpl.call(this, entry);
  }

  // ==========================================================================
  // Local Data Reset
  // ==========================================================================

  /**
   * Resets local version and timestamp to 0.
   * This allows the next sync to treat the remote data as newer
   * and download it, effectively resetting local vault data.
   */
  resetLocalVersion(): void {
    return resetLocalVersionImpl.call(this);
  }

  // ==========================================================================
  // Cleanup
  // ==========================================================================

  destroy(): void {
    this.stopAutoSync();
    this.lock();
    this.eventListeners.clear();
    this.adapters.clear();
    if (this.hasStorageListener && typeof window !== 'undefined') {
      window.removeEventListener('storage', this.handleStorageEvent);
      this.hasStorageListener = false;
    }
  }
}

/** Fork (clowder projects, A3a): an upload task's result reports at least one provider written. */
function hasSuccessfulUpload(result: unknown): boolean {
  const uploaded = (entry: unknown): boolean =>
    Boolean((entry as SyncResult | undefined)?.success) && (entry as SyncResult).action !== 'none';
  return result instanceof Map ? [...result.values()].some(uploaded) : uploaded(result);
}

// One instance per sync vault (fork: 'personal' is the upstream singleton).
const syncManagerInstances = new Map<string, CloudSyncManager>();

/**
 * The manager of a sync channel: 'personal', 'team' (Freedom) or — fork
 * (clowder projects, A1c) — a `p…` project of the registry. Any other id,
 * and a `p…` id without a usable bucket entry, throws
 * (`SyncVaultResolveError`); it is never treated as the personal vault.
 */
export const getCloudSyncManager = (vaultId: SyncVaultChannelId = 'personal'): CloudSyncManager => {
  const channel = resolveLocalSyncVaultChannel(vaultId);
  // Fork (clowder server, B4): a server project syncs through its server, never a cloud.
  if (channel.server) throw new SyncVaultResolveError('serverProject', vaultId);
  // Fork (clowder v2): a GitHub Private Repo project syncs through GitHubRepoManager, never CloudSyncManager.
  if (channel.githubRepo) throw new SyncVaultResolveError('githubRepoProject', vaultId);
  let instance = syncManagerInstances.get(channel.id);
  if (instance && !isSameSyncVaultChannel(instance.channel, channel)) {
    // The registry now describes this local id differently: never sync
    // through the stale description.
    instance.destroy();
    syncManagerInstances.delete(channel.id);
    instance = undefined;
  }
  if (!instance) {
    instance = new CloudSyncManager(channel);
    syncManagerInstances.set(channel.id, instance);
  }
  return instance;
};

/** Destroy one vault's manager, or every manager when no vault is given. */
export const resetCloudSyncManager = (vaultId?: SyncVaultChannelId): void => {
  const ids = vaultId ? [vaultId] : [...syncManagerInstances.keys()];
  for (const id of ids) {
    const instance = syncManagerInstances.get(id);
    if (!instance) continue;
    instance.destroy();
    syncManagerInstances.delete(id);
  }
};

export default CloudSyncManager;
