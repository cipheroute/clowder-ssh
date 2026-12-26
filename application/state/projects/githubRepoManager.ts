/**
 * High-Level Orchestrator for GitHub Private Repo E2E Sync (Clowder v2).
 *
 * Bridges UI components, `TeamSyncButton` (the cat button), and the
 * incremental sync round (`githubRepoSyncRound.ts`) for BOTH:
 * - Team project repos (`createGitHubProject`, `joinGitHubProjectByInvite`,
 *   `syncGitHubProject`, `manageMembers`, `listHistory`, `restoreRevision`,
 *   `resolveConflict`)
 * - 1-click personal vault repo (`clowder-personal-vault` via
 *   `setupPersonalGitHubVault` / `syncPersonalGitHubVault`).
 *
 * Aligned directly to Wave 0 contracts (`domain/githubRepoContract.ts`,
 * `domain/projectSyncScope.ts`, `domain/clowderProjects.ts`,
 * `types/global/netcatty-bridge-github-repo.d.ts`).
 */

import {
  clowderProjectLocalStorageKey,
  findClowderProjectEntry,
  generateClowderProjectId,
  isClowderProjectId,
  readClowderProjectsRegistry,
  withClowderGitHubProjectKeyVersion,
  withClowderGitHubProjectRole,
  withClowderProjectName,
  writeClowderProjectsRegistry,
  type ClowderProjectId,
  type ClowderProjectsStoragePort,
} from '../../../domain/clowderProjects';
import {
  canGitHubRoleManageMembers,
  canGitHubRoleWrite,
  decodeGitHubInviteCode,
  GITHUB_CRYPTO_VERSION,
  GITHUB_REPO_DEFAULT_BRANCH,
  GITHUB_REPO_PERSONAL_DEFAULT_NAME,
  githubItemPath,
  githubRoleToClowderRole,
  githubTombstonePath,
  normalizeGitHubLogin,
  parseGitHubRepoPath,
  type ClowderRole,
  type GitHubCompromisedSecretHint,
  type GitHubItemKind,
  type GitHubMembersFile,
  type GitHubProjectRecord,
  type GitHubRepoMemberRecord,
  type GitHubRole,
  type ItemEnvelope,
  type ItemPlaintext,
  type MetaEnvelope,
  type MetaPayload,
  type TombstonePlaintext,
} from '../../../domain/githubRepoContract';
import {
  preserveHostSftpBookmarks,
  stripHostSftpBookmarks,
  type ProjectAIRules,
} from '../../../domain/projectCategories';
import {
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  isSyncCategoryEnabled,
  normalizeProjectSyncCategories,
  sanitizeProjectAiRules,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
} from '../../../domain/projectSyncScope';
import type { SyncPayload } from '../../../domain/sync';
import {
  applyTeamPayload,
  buildTeamPayload,
  isPathInTeamScope,
  normalizeTeamGroupPath,
  type TeamSyncApplyResult,
  type TeamSyncLocalData,
} from '../../../domain/teamSync';
import { localStorageAdapter } from '../../../infrastructure/persistence/localStorageAdapter';
import {
  GitHubRepoAdapter,
  GitHubRepoClientError,
  isGitHubRepoClientError,
  type GitHubRepoAuthStatus,
  type GitHubRepoDeviceAuthPoll,
  type GitHubRepoDeviceAuthStart,
  type GitHubRepoInfo,
  type GitHubRepoTarget,
  type NetcattyGitHubRepoBridge,
} from '../../../infrastructure/services/adapters/GitHubRepoAdapter';
import { netcattyBridge } from '../../../infrastructure/services/netcattyBridge';
import { reportTeamSyncState, type TeamSyncButtonOutcome } from '../teamSyncButton';
import type {
  TeamSyncApplyContext,
  TeamSyncRunResult,
  TeamSyncSkipReason,
  TeamSyncTrigger,
} from '../teamSyncRound';
import {
  buildMergedGitHubPayload,
  emptyGitHubRepoSyncCache,
  extractGitHubSyncItems,
  normalizeGitHubRepoSyncCache,
  runGitHubRepoSyncRound,
  sameGitHubItemData,
  type CachedGitHubRemoteItem,
  type GitHubExplicitRemoval,
  type GitHubRepoSyncCache,
  type GitHubSyncCacheStore,
  type GitHubSyncConflict,
  type GitHubSyncRoundResult,
  type GitHubSyncRoundStats,
  type GitHubSyncVaultPayload,
} from './githubRepoSyncRound';
import { readProjectSpaces } from './projectSpaceState';
import { readLocalClowderProjectsRegistry, resolveLocalSyncVaultChannel } from './projectSyncChannels';
import { projectTeamSyncStateFor } from './projectTeamSyncState';
import { ProjectStateWriteError } from './teamSliceRules';

// ---------------------------------------------------------------------------
// Constants & Runtime State
// ---------------------------------------------------------------------------

export const GITHUB_REPO_PROVIDER_ID = 'github_repo' as const;
export const GITHUB_LAST_SYNC_STORAGE_PREFIX = 'clowder_github_last_sync_v1:';
const GITHUB_PERSONAL_MIRROR_KEY = 'clowder_github_personal_mirror_v1';
const GITHUB_PERSONAL_CONFLICTS_KEY = 'clowder_github_personal_conflicts_v1';

export type GitHubProjectConfig = GitHubProjectRecord;

export interface GitHubProjectRuntimeState {
  projectId: string;
  syncState: 'IDLE' | 'SYNCING' | 'READ_ONLY' | 'ERROR';
  role: GitHubRole;
  clowderRole: ClowderRole;
  readOnly: boolean;
  keyVersion: number;
  lastSyncedAt: number | null;
  blockedLocalChangesCount: number;
  pendingConflictsCount: number;
  lastError: { code: string; message: string } | null;
  lastStats: GitHubSyncRoundStats | null;
}

// ---------------------------------------------------------------------------
// Storage adapters (encrypted at rest via credentialsEncrypt in window)
// ---------------------------------------------------------------------------

export interface GitHubConflictStore {
  read(): Promise<GitHubSyncConflict[]>;
  write(conflicts: GitHubSyncConflict[]): Promise<void>;
}

export function createMemoryGitHubSyncCacheStore(initial: GitHubRepoSyncCache | null = null): GitHubSyncCacheStore {
  let current: GitHubRepoSyncCache | null = initial ? structuredClone(initial) : null;
  return {
    read: async () => (current ? structuredClone(current) : null),
    write: async (cache) => {
      current = structuredClone(cache);
    },
  };
}

export function createMemoryGitHubConflictStore(initial: GitHubSyncConflict[] = []): GitHubConflictStore {
  let current: GitHubSyncConflict[] = structuredClone(initial);
  return {
    read: async () => structuredClone(current),
    write: async (conflicts) => {
      current = structuredClone(conflicts);
    },
  };
}

function mirrorStorageKeyFor(target: GitHubRepoTarget): string {
  if (!isClowderProjectId(target.projectId)) {
    return `${GITHUB_PERSONAL_MIRROR_KEY}:${target.projectId}`;
  }
  return clowderProjectLocalStorageKey(target.projectId, 'github_mirror_v1');
}

function conflictsStorageKeyFor(projectId: string): string {
  if (!isClowderProjectId(projectId)) {
    return `${GITHUB_PERSONAL_CONFLICTS_KEY}:${projectId}`;
  }
  return clowderProjectLocalStorageKey(projectId, 'github_conflicts_v1');
}

export function createWindowGitHubSyncCacheStore(target: GitHubRepoTarget): GitHubSyncCacheStore {
  const storageKey = mirrorStorageKeyFor(target);
  return {
    read: async () => {
      const stored = localStorageAdapter.readString(storageKey);
      if (!stored) return null;
      const bridge = netcattyBridge.get();
      const text = stored.startsWith('enc:v1:') ? await bridge?.credentialsDecrypt?.(stored) : stored;
      if (!text || text.startsWith('enc:v1:')) {
        throw new Error('The GitHub sync mirror cannot be read on this device');
      }
      let parsed: GitHubRepoSyncCache | null = null;
      try {
        parsed = normalizeGitHubRepoSyncCache(JSON.parse(text), target);
      } catch {
        parsed = null;
      }
      if (!parsed) {
        throw new Error('The GitHub sync mirror is corrupted; refusing to overwrite');
      }
      return parsed;
    },
    write: async (cache) => {
      const text = JSON.stringify(cache);
      const sealed = (await netcattyBridge.get()?.credentialsEncrypt?.(text)) ?? text;
      if (!localStorageAdapter.writeString(storageKey, sealed)) {
        throw new ProjectStateWriteError('github sync mirror');
      }
    },
  };
}

export function createWindowGitHubConflictStore(projectId: string): GitHubConflictStore {
  const storageKey = conflictsStorageKeyFor(projectId);
  return {
    read: async () => {
      const stored = localStorageAdapter.readString(storageKey);
      if (!stored) return [];
      const bridge = netcattyBridge.get();
      const text = stored.startsWith('enc:v1:') ? await bridge?.credentialsDecrypt?.(stored) : stored;
      if (!text || text.startsWith('enc:v1:')) return [];
      try {
        const parsed = JSON.parse(text) as { v?: unknown; items?: unknown };
        return parsed?.v === 1 && Array.isArray(parsed.items) ? (parsed.items as GitHubSyncConflict[]) : [];
      } catch {
        return [];
      }
    },
    write: async (conflicts) => {
      if (conflicts.length === 0) {
        localStorageAdapter.remove(storageKey);
        return;
      }
      const text = JSON.stringify({ v: 1, items: conflicts });
      const sealed = (await netcattyBridge.get()?.credentialsEncrypt?.(text)) ?? text;
      if (!localStorageAdapter.writeString(storageKey, sealed)) {
        throw new ProjectStateWriteError('github sync conflicts');
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function slugifyGitHubRepoName(projectName: string, projectId: string): string {
  const ascii = projectName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii ? `clowder-${ascii}` : `clowder-${projectId}`;
}

export function toTeamSyncButtonOutcome(result: GitHubSyncRoundResult): TeamSyncButtonOutcome {
  if (result.shrinkBlocked) return { phase: 'error', reason: 'shrinkBlocked' };
  if (result.conflicts.length > 0) return { phase: 'error', reason: 'conflicts' };
  return { phase: 'ok' };
}

function secretItemLabel(data: unknown, fallbackKey: string): string {
  if (data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    if (typeof rec.label === 'string' && rec.label.trim()) return rec.label.trim();
    if (typeof rec.name === 'string' && rec.name.trim()) return rec.name.trim();
    if (typeof rec.title === 'string' && rec.title.trim()) return rec.title.trim();
    if (typeof rec.hostname === 'string' && rec.hostname.trim()) return rec.hostname.trim();
  }
  return fallbackKey;
}

function isSecretBearingItem(kind: string, data: unknown): boolean {
  if (kind === 'keys' || kind === 'identities' || kind === 'proxyProfiles') return true;
  if (kind === 'hosts' && data && typeof data === 'object') {
    const rec = data as Record<string, unknown>;
    return Boolean(rec.password || rec.privateKey || rec.passphrase || rec.identityId || rec.keyId);
  }
  return false;
}

function targetOfProject(project: Pick<GitHubProjectRecord, 'owner' | 'repo' | 'branch' | 'uid' | 'projectId' | 'isPersonal'>): GitHubRepoTarget {
  return {
    mode: project.isPersonal ? 'personal' : 'team',
    owner: project.owner,
    repo: project.repo,
    branch: project.branch || GITHUB_REPO_DEFAULT_BRANCH,
    projectId: project.projectId || project.uid,
  };
}

// ---------------------------------------------------------------------------
// Public operation inputs & results
// ---------------------------------------------------------------------------

export interface CreateGitHubProjectInput {
  name: string;
  repoName?: string;
  description?: string;
  projectId?: ClowderProjectId;
  groupPath?: string;
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  initialPayload?: GitHubSyncVaultPayload;
  applyPayload?: (payload: GitHubSyncVaultPayload) => Promise<void> | void;
}

export interface CreateGitHubProjectResult {
  project: GitHubProjectRecord;
  repo: GitHubRepoInfo;
  meta: MetaPayload;
  syncResult: GitHubSyncRoundResult | null;
}

export interface JoinGitHubProjectInput {
  inviteCode: string;
  localId?: ClowderProjectId;
  groupPath?: string;
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  localPayload?: GitHubSyncVaultPayload;
  applyPayload?: (payload: GitHubSyncVaultPayload) => Promise<void> | void;
  /** Whether to immediately pull initial items after joining (default: true). */
  pullImmediately?: boolean;
}

export interface JoinGitHubProjectResult {
  project: GitHubProjectRecord;
  repo: GitHubRepoInfo;
  role: GitHubRole;
  clowderRole: ClowderRole;
  meta: MetaPayload | null;
  syncResult: GitHubSyncRoundResult | null;
}

export interface SetupPersonalGitHubVaultInput {
  repoName?: string;
  localId?: ClowderProjectId;
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  localPayload?: GitHubSyncVaultPayload;
  applyPayload?: (payload: GitHubSyncVaultPayload) => Promise<void> | void;
  syncImmediately?: boolean;
}

export interface SetupPersonalGitHubVaultResult {
  project: GitHubProjectRecord;
  repo: GitHubRepoInfo;
  created: boolean;
  meta: MetaPayload | null;
  syncResult: GitHubSyncRoundResult | null;
}

export interface SyncGitHubProjectOptions {
  localPayload: GitHubSyncVaultPayload;
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  explicitRemovals?: readonly GitHubExplicitRemoval[];
  localModifiedAt?: Readonly<Record<string, number>>;
  applyPayload?: (payload: GitHubSyncVaultPayload) => Promise<void> | void;
  overrideShrink?: boolean;
  fetchRole?: boolean;
  /** Dispatch `TEAM_SYNC_STATE_EVENT` for the cat button (`TeamSyncButton`). */
  notifyCatButton?: boolean;
  catButtonTarget?: EventTarget;
  onProjectUpdated?: (updated: GitHubProjectRecord) => void;
}

export interface GitHubMemberView {
  login: string;
  role: GitHubRole;
  clowderRole: ClowderRole;
  pending: boolean;
  avatarUrl?: string;
  addedAt?: number;
  boxPub?: string;
  signPub?: string;
  fingerprint?: string;
}

export type ManageMembersAction =
  | { type: 'list' }
  | { type: 'add'; username: string; role: GitHubRole }
  | { type: 'changeRole'; username: string; role: GitHubRole }
  | { type: 'remove'; username: string };

export type ManageMembersResult =
  | { action: 'list'; members: GitHubMemberView[] }
  | { action: 'add'; username: string; role: GitHubRole; clowderRole: ClowderRole; pending: boolean; inviteCode: string; keyVersion: number }
  | {
    action: 'changeRole';
    username: string;
    role: GitHubRole;
    clowderRole: ClowderRole;
    newKeyVersion?: number;
    keyPin?: string;
    owners?: Array<{ githubLogin: string; signPub: string }>;
  }
  | {
    action: 'remove';
    username: string;
    newKeyVersion: number;
    keyPin: string;
    reencryptedItemsCount: number;
    secretsToChange: GitHubCompromisedSecretHint[];
  };

export interface GitHubProjectRotationResult {
  newKeyVersion: number;
  previousKeyVersion: number;
  keyPin: string;
  reencryptedItemsCount: number;
  secretsToChange: GitHubCompromisedSecretHint[];
  owners: Array<{ githubLogin: string; signPub: string }>;
}

export interface GitHubHistoryEntry {
  sha: string;
  shortSha: string;
  message: string;
  authorLogin?: string;
  authorName: string;
  committedAt: string;
  timestamp: number;
}

export interface GitHubSnapshotItem {
  itemId: string;
  revision: number;
  keyVersion: number;
  plaintext: ItemPlaintext;
}

export interface GitHubRevisionSnapshot {
  commitSha: string;
  committedAt?: string;
  meta: MetaPayload | null;
  items: GitHubSnapshotItem[];
}

export interface RestoreRevisionInput {
  commitSha: string;
  itemIds?: readonly string[];
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  localPayload?: GitHubSyncVaultPayload;
  applyPayload?: (payload: GitHubSyncVaultPayload) => Promise<void> | void;
}

export interface RestoreRevisionResult {
  commitSha: string;
  restoredCount: number;
  restoredItemIds: string[];
  mergedPayload?: GitHubSyncVaultPayload;
}

export type ResolveConflictOutcome =
  | { outcome: 'sent'; updatedItem: unknown; itemId: string }
  | { outcome: 'accepted_remote'; itemId: string }
  | { outcome: 'changed'; itemId: string; latestRemote: unknown }
  | { outcome: 'dropped'; itemId: string };

// ---------------------------------------------------------------------------
// Manager Dependencies
// ---------------------------------------------------------------------------

export interface GitHubRepoManagerDependencies {
  adapter?: GitHubRepoAdapter;
  bridge?: NetcattyGitHubRepoBridge;
  createCacheStore?: (target: GitHubRepoTarget) => GitHubSyncCacheStore;
  createConflictStore?: (projectId: string) => GitHubConflictStore;
  now?: () => number;
  generateProjectId?: () => ClowderProjectId;
  noteLastSync?: (projectId: string, at: number) => void;
}

// ---------------------------------------------------------------------------
// GitHubRepoManager
// ---------------------------------------------------------------------------

export class GitHubRepoManager {
  readonly adapter: GitHubRepoAdapter;
  private readonly createCacheStore: (target: GitHubRepoTarget) => GitHubSyncCacheStore;
  private readonly createConflictStore: (projectId: string) => GitHubConflictStore;
  private readonly now: () => number;
  private readonly generateProjectId: () => ClowderProjectId;
  private readonly noteLastSync?: (projectId: string, at: number) => void;

  private readonly cacheStores = new Map<string, GitHubSyncCacheStore>();
  private readonly conflictStores = new Map<string, GitHubConflictStore>();
  private readonly states = new Map<string, GitHubProjectRuntimeState>();
  private readonly projectLocks = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(state: GitHubProjectRuntimeState) => void>();

  constructor(deps: GitHubRepoManagerDependencies = {}) {
    this.adapter = deps.adapter ?? new GitHubRepoAdapter(deps.bridge);
    this.createCacheStore = deps.createCacheStore ?? createWindowGitHubSyncCacheStore;
    this.createConflictStore = deps.createConflictStore ?? createWindowGitHubConflictStore;
    this.now = deps.now ?? (() => Date.now());
    this.generateProjectId = deps.generateProjectId ?? (() => generateClowderProjectId());
    this.noteLastSync = deps.noteLastSync ?? ((projectId, at) => {
      try {
        localStorageAdapter.write(`${GITHUB_LAST_SYNC_STORAGE_PREFIX}${projectId}`, at);
      } catch {
        // Non-browser environment or storage full; ignore
      }
    });
  }

  // ---- Store & State Management ----

  private cacheStoreFor(target: GitHubRepoTarget): GitHubSyncCacheStore {
    const key = `${target.projectId}::${target.owner}/${target.repo}`;
    let store = this.cacheStores.get(key);
    if (!store) {
      store = this.createCacheStore(target);
      this.cacheStores.set(key, store);
    }
    return store;
  }

  private conflictStoreFor(projectId: string): GitHubConflictStore {
    let store = this.conflictStores.get(projectId);
    if (!store) {
      store = this.createConflictStore(projectId);
      this.conflictStores.set(projectId, store);
    }
    return store;
  }

  getProjectState(project: Pick<GitHubProjectRecord, 'uid' | 'projectId' | 'role' | 'keyVersion'> & { id?: string }): GitHubProjectRuntimeState {
    const key = project.projectId || project.uid;
    const existing = this.states.get(key) ?? (project.id ? this.states.get(project.id) : undefined);
    if (existing) return existing;
    const readOnly = !canGitHubRoleWrite(project.role);
    const lastSyncedAt = (project.id ? readGitHubLastSyncAt(project.id) : null) ?? readGitHubLastSyncAt(key);
    return {
      projectId: key,
      syncState: readOnly ? 'READ_ONLY' : 'IDLE',
      role: project.role,
      clowderRole: githubRoleToClowderRole(project.role),
      readOnly,
      keyVersion: project.keyVersion,
      lastSyncedAt,
      blockedLocalChangesCount: 0,
      pendingConflictsCount: 0,
      lastError: null,
      lastStats: null,
    };
  }

  subscribeToStateChanges(listener: (state: GitHubProjectRuntimeState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private updateState(
    projectId: string,
    patch: Partial<GitHubProjectRuntimeState>,
    baseRole: GitHubRole = 'write',
    baseKeyVersion = 1,
  ): void {
    const prev = this.states.get(projectId) ?? {
      projectId,
      syncState: !canGitHubRoleWrite(baseRole) ? 'READ_ONLY' : 'IDLE',
      role: baseRole,
      clowderRole: githubRoleToClowderRole(baseRole),
      readOnly: !canGitHubRoleWrite(baseRole),
      keyVersion: baseKeyVersion,
      lastSyncedAt: null,
      blockedLocalChangesCount: 0,
      pendingConflictsCount: 0,
      lastError: null,
      lastStats: null,
    };
    const role = patch.role ?? prev.role;
    const next: GitHubProjectRuntimeState = {
      ...prev,
      ...patch,
      role,
      clowderRole: githubRoleToClowderRole(role),
      readOnly: patch.readOnly ?? !canGitHubRoleWrite(role),
    };
    this.states.set(projectId, next);
    for (const listener of [...this.listeners]) {
      listener(next);
    }
  }

  private async withProjectLock<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.projectLocks.get(projectId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    this.projectLocks.set(projectId, run);
    try {
      return await run;
    } finally {
      if (this.projectLocks.get(projectId) === run) {
        this.projectLocks.delete(projectId);
      }
    }
  }

  clearProjectMemoryState(projectId: string): void {
    this.states.delete(projectId);
    this.conflictStores.delete(projectId);
    this.projectLocks.delete(projectId);
    const prefix = `${projectId}::`;
    for (const key of [...this.cacheStores.keys()]) {
      if (key.startsWith(prefix)) {
        this.cacheStores.delete(key);
      }
    }
  }

  private async requireAuthenticatedAccount(): Promise<{ login: string; displayName?: string }> {
    const auth = await this.adapter.getAuthStatus();
    if (!auth.authenticated || !auth.account?.login) {
      throw new GitHubRepoClientError('not_authenticated', 'GitHub account is not authenticated');
    }
    return { login: auth.account.login, displayName: auth.account.name };
  }

  private async appendConflicts(projectId: string, incoming: readonly GitHubSyncConflict[]): Promise<GitHubSyncConflict[]> {
    if (incoming.length === 0) return this.conflictStoreFor(projectId).read();
    const store = this.conflictStoreFor(projectId);
    const existing = await store.read();
    const byId = new Map(existing.map((c) => [c.itemId, c]));
    for (const conflict of incoming) {
      byId.set(conflict.itemId, conflict);
    }
    const merged = [...byId.values()];
    await store.write(merged);
    return merged;
  }

  async getPendingConflicts(projectId: string): Promise<GitHubSyncConflict[]> {
    return this.conflictStoreFor(projectId).read();
  }

  // ---- Auth ----

  startDeviceAuth(options?: { clientId?: string; scope?: string }): Promise<GitHubRepoDeviceAuthStart> {
    return this.adapter.startDeviceAuth(options);
  }

  pollDeviceAuth(input: { deviceCode: string; pollId?: string; clientId?: string }): Promise<GitHubRepoDeviceAuthPoll> {
    return this.adapter.pollDeviceAuth(input);
  }

  getAuthStatus(): Promise<GitHubRepoAuthStatus> {
    return this.adapter.getAuthStatus();
  }

  signOut(): Promise<boolean> {
    return this.adapter.signOut();
  }

  // ---- 1-Click Create Team Project ----

  async createGitHubProject(input: CreateGitHubProjectInput): Promise<CreateGitHubProjectResult> {
    const name = input.name.trim();
    if (!name) throw new GitHubRepoClientError('bad_input', 'Project name is required');
    const account = await this.requireAuthenticatedAccount();
    const projectId = input.projectId ?? this.generateProjectId();
    const repoName = input.repoName?.trim() || slugifyGitHubRepoName(name, projectId);
    const syncCategories = normalizeProjectSyncCategories(input.syncCategories, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);

    // 1. Auto-create private repository on GitHub
    const repo = await this.adapter.createPrivateRepo({
      name: repoName,
      description: input.description ?? `Clowder Encrypted Project: ${name} (DO NOT EDIT MANUALLY)`,
      autoInit: false,
    });

    const target = this.adapter.createTeamTarget({
      owner: repo.owner,
      repo: repo.repo,
      branch: repo.defaultBranch || GITHUB_REPO_DEFAULT_BRANCH,
      projectId,
    });

    // 2. Initialize project E2E key (v1) & verify/pin locally
    const keyInit = await this.adapter.initProjectKey({
      target,
      githubLogin: account.login,
      displayName: account.displayName,
    });
    const keyVersion = Math.max(1, keyInit.keyVersion || 1);
    await this.adapter.assertPinValid({
      projectId,
      owner: target.owner,
      repo: target.repo,
      keyVersion,
      ...(keyInit.keyPin ? { keyPin: keyInit.keyPin } : {}),
      signerLogin: account.login,
      ...(keyInit.memberRecord?.signPub ? { signerSignPub: keyInit.memberRecord.signPub } : {}),
    });

    // 3. Write `.clowder/meta.enc`, `.clowder/members.json`, and initial owner key wrap
    const createdAt = this.now();
    const ownerSignPub = keyInit.memberRecord?.signPub
      || (await this.adapter.getDevicePublicKeys().catch(() => null))?.signPub
      || '';
    const meta: MetaPayload = {
      v: GITHUB_CRYPTO_VERSION,
      projectId,
      spaceId: projectId,
      projectName: name,
      ...(input.groupPath ? { groupPath: input.groupPath } : {}),
      keyVersion,
      syncCategories,
      owners: [{ githubLogin: account.login, signPub: ownerSignPub }],
      ...(keyInit.memberRecord
        ? {
            memberBindings: {
              [normalizeGitHubLogin(account.login)]: {
                githubLogin: account.login,
                boxPub: keyInit.memberRecord.boxPub,
                signPub: keyInit.memberRecord.signPub,
                boundAt: createdAt,
              },
            },
          }
        : {}),
      createdAt,
      updatedAt: createdAt,
      updatedBy: account.login,
      mode: 'team',
    };

    const metaPut = await this.adapter.writeMeta(target, meta, {
      updatedBy: account.login,
      updatedAt: createdAt,
      message: `clowder: initialize project ${name}`,
    });

    const membersFile: GitHubMembersFile = {
      v: GITHUB_CRYPTO_VERSION,
      projectId,
      keyVersion,
      updatedAt: createdAt,
      updatedBy: account.login,
      members: keyInit.memberRecord ? [keyInit.memberRecord] : [],
    };
    await this.adapter.writeMembersFile(target, membersFile, {
      message: `clowder: add initial owner ${account.login}`,
    });

    if (keyInit.keyWrap) {
      await this.adapter.writeKeyWrap(target, account.login, keyInit.keyWrap, {
        message: `clowder: add owner key wrap for ${account.login}`,
      });
    }

    const cache = emptyGitHubRepoSyncCache(target);
    cache.keyVersion = keyVersion;
    cache.meta = meta;
    cache.metaSha = metaPut.sha;
    cache.commitSha = metaPut.commitSha;
    await this.cacheStoreFor(target).write(cache);

    const project: GitHubProjectRecord = {
      id: projectId,
      uid: projectId,
      type: GITHUB_REPO_PROVIDER_ID,
      kind: GITHUB_REPO_PROVIDER_ID,
      name,
      createdAt,
      owner: target.owner,
      repo: target.repo,
      branch: target.branch,
      githubLogin: account.login,
      role: 'admin',
      keyVersion,
      projectId,
      isPersonal: false,
      syncCategories,
    };

    // 4. Push initial items if provided
    let syncResult: GitHubSyncRoundResult | null = null;
    if (input.initialPayload) {
      syncResult = await this.syncGitHubProject(project, {
        localPayload: input.initialPayload,
        syncCategories,
        applyPayload: input.applyPayload,
        fetchRole: false,
      });
    } else {
      this.updateState(projectId, {
        syncState: 'IDLE',
        role: 'admin',
        keyVersion,
        lastSyncedAt: createdAt,
        lastError: null,
      }, 'admin', keyVersion);
    }

    return { project, repo, meta, syncResult };
  }

  // ---- Join Team Project by Invite Code (`clowder:gh:1:...`) ----

  async joinGitHubProjectByInvite(input: JoinGitHubProjectInput): Promise<JoinGitHubProjectResult> {
    const account = await this.requireAuthenticatedAccount();
    const decoded = decodeGitHubInviteCode(input.inviteCode);
    if (decoded.ok === false) {
      throw new GitHubRepoClientError('invalid_invite', decoded.message);
    }

    // 1. Accept invite via main-process crypto engine (unwraps projectKey via HKDF(inviteSecret))
    const accepted = await this.adapter.acceptInvite({
      inviteCode: input.inviteCode,
      githubLogin: account.login,
      expectedOwner: decoded.payload.owner,
      expectedRepo: decoded.payload.repo,
    });

    const owner = accepted.owner || decoded.payload.owner;
    const repoName = accepted.repo || decoded.payload.repo;
    const remoteProjectId = accepted.projectId || decoded.payload.projectId;
    const invitedKeyVersion = Math.max(1, accepted.keyVersion || decoded.payload.keyVersion);

    // 2. Verify actual GitHub repo permissions (GitHub enforces admin / write / read)
    const repo = await this.adapter.getRepoInfo(owner, repoName);
    const branch = repo.defaultBranch || GITHUB_REPO_DEFAULT_BRANCH;
    const role: GitHubRole = repo.role;

    const target = this.adapter.createTeamTarget({
      owner,
      repo: repoName,
      branch,
      projectId: remoteProjectId,
    });

    // 3. Verify & pin keyVersion + keyPin (anti-rollback!)
    await this.adapter.assertPinValid({
      projectId: remoteProjectId,
      owner,
      repo: repoName,
      keyVersion: invitedKeyVersion,
      keyPin: accepted.keyPin,
    });

    // 4. Read & verify `.clowder/meta.enc`
    const metaResult = await this.adapter.readMeta(target, { verifyPin: true });
    if (metaResult && metaResult.keyVersion < invitedKeyVersion) {
      throw new GitHubRepoClientError(
        'project_key_rollback',
        `Remote meta keyVersion (${metaResult.keyVersion}) is older than invite keyVersion (${invitedKeyVersion})`,
      );
    }

    const effectiveKeyVersion = metaResult?.keyVersion ?? invitedKeyVersion;
    const syncCategories = normalizeProjectSyncCategories(
      input.syncCategories ?? metaResult?.meta.syncCategories,
      DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    );

    const spaceUid: ClowderProjectId = metaResult?.meta.spaceId
      ?? (isClowderProjectId(remoteProjectId) ? remoteProjectId : this.generateProjectId());
    const localId: ClowderProjectId = input.localId ?? spaceUid;

    // Publish member public keys into `.clowder/members.json` if we have write access so future rotations can wrap for us!
    if (canGitHubRoleWrite(role) && accepted.memberRecord) {
      try {
        await this.upsertMemberRecord(target, account.login, {
          ...accepted.memberRecord,
          role,
          keyVersion: effectiveKeyVersion,
        });
      } catch (err) {
        // Non-fatal if concurrent writer raced on members.json; admin can still list collaborator
        if (!isGitHubRepoClientError(err) || (err.code !== 'conflict' && err.code !== 'read_only_forbidden')) {
          throw err;
        }
      }
    }

    const project: GitHubProjectRecord = {
      id: localId,
      uid: spaceUid,
      type: GITHUB_REPO_PROVIDER_ID,
      kind: GITHUB_REPO_PROVIDER_ID,
      name: metaResult?.meta.projectName || repoName,
      createdAt: this.now(),
      owner,
      repo: repoName,
      branch,
      githubLogin: account.login,
      role,
      keyVersion: effectiveKeyVersion,
      projectId: remoteProjectId,
      isPersonal: false,
      syncCategories,
    };

    // 5. Optional immediate initial pull
    let syncResult: GitHubSyncRoundResult | null = null;
    if (input.pullImmediately !== false && input.localPayload) {
      syncResult = await this.syncGitHubProject(project, {
        localPayload: input.localPayload,
        syncCategories,
        applyPayload: input.applyPayload,
        fetchRole: false,
      });
    } else {
      this.updateState(remoteProjectId, {
        syncState: !canGitHubRoleWrite(role) ? 'READ_ONLY' : 'IDLE',
        role,
        keyVersion: effectiveKeyVersion,
        lastError: null,
      }, role, effectiveKeyVersion);
    }

    return {
      project,
      repo,
      role,
      clowderRole: githubRoleToClowderRole(role),
      meta: metaResult?.meta ?? null,
      syncResult,
    };
  }

  // ---- 1-Click Personal Vault Repo (`clowder-personal-vault`) ----

  async setupPersonalGitHubVault(input: SetupPersonalGitHubVaultInput = {}): Promise<SetupPersonalGitHubVaultResult> {
    const account = await this.requireAuthenticatedAccount();
    const { repo, created } = await this.adapter.ensurePersonalRepo({
      repoName: input.repoName ?? GITHUB_REPO_PERSONAL_DEFAULT_NAME,
    });
    const branch = repo.defaultBranch || GITHUB_REPO_DEFAULT_BRANCH;
    const personalProjectId = 'personal';
    const target = this.adapter.createPersonalTarget(repo.owner, personalProjectId, repo.repo, branch);
    const syncCategories = normalizeProjectSyncCategories(input.syncCategories, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);

    // Check if `.clowder/meta.enc` already exists (second device joining personal vault!)
    let metaResult = await this.adapter.readMeta(target, { verifyPin: true });
    let keyVersion = metaResult?.keyVersion ?? 1;
    const spaceId: ClowderProjectId = metaResult?.meta.spaceId ?? input.localId ?? this.generateProjectId();

    if (!metaResult) {
      const keyInit = await this.adapter.initProjectKey({
        target,
        githubLogin: account.login,
        displayName: account.displayName,
      });
      keyVersion = Math.max(1, keyInit.keyVersion || 1);
      await this.adapter.assertPinValid({
        projectId: personalProjectId,
        owner: target.owner,
        repo: target.repo,
        keyVersion,
        ...(keyInit.keyPin ? { keyPin: keyInit.keyPin } : {}),
        signerLogin: account.login,
        ...(keyInit.memberRecord?.signPub ? { signerSignPub: keyInit.memberRecord.signPub } : {}),
      });
      const ts = this.now();
      const personalOwnerSignPub = keyInit.memberRecord?.signPub
        || (await this.adapter.getDevicePublicKeys().catch(() => null))?.signPub
        || '';
      const newMeta: MetaPayload = {
        v: GITHUB_CRYPTO_VERSION,
        projectId: personalProjectId,
        spaceId,
        projectName: 'Personal Vault',
        keyVersion,
        syncCategories,
        owners: [{ githubLogin: account.login, signPub: personalOwnerSignPub }],
        createdAt: ts,
        updatedAt: ts,
        updatedBy: account.login,
        mode: 'personal',
      };
      const putMeta = await this.adapter.writeMeta(target, newMeta, {
        updatedBy: account.login,
        updatedAt: ts,
        message: 'clowder: initialize personal vault',
      });
      if (keyInit.memberRecord) {
        const membersFile: GitHubMembersFile = {
          v: GITHUB_CRYPTO_VERSION,
          projectId: personalProjectId,
          keyVersion,
          updatedAt: ts,
          updatedBy: account.login,
          members: [keyInit.memberRecord],
        };
        await this.adapter.writeMembersFile(target, membersFile, {
          message: `clowder: add personal vault owner ${account.login}`,
        });
      }
      if (keyInit.keyWrap) {
        await this.adapter.writeKeyWrap(target, account.login, keyInit.keyWrap, {
          message: 'clowder: store personal vault key wrap',
        });
      }
      metaResult = { meta: newMeta, envelope: putMeta.envelope, sha: putMeta.sha, keyVersion };
      const cache = emptyGitHubRepoSyncCache(target);
      cache.keyVersion = keyVersion;
      cache.meta = newMeta;
      cache.metaSha = putMeta.sha;
      cache.commitSha = putMeta.commitSha;
      await this.cacheStoreFor(target).write(cache);
    }

    const project: GitHubProjectRecord = {
      id: spaceId,
      uid: spaceId,
      type: GITHUB_REPO_PROVIDER_ID,
      kind: GITHUB_REPO_PROVIDER_ID,
      name: 'Personal Vault',
      createdAt: metaResult.meta.createdAt,
      owner: target.owner,
      repo: target.repo,
      branch,
      githubLogin: account.login,
      role: 'admin',
      keyVersion,
      projectId: personalProjectId,
      isPersonal: true,
      syncCategories,
    };

    let syncResult: GitHubSyncRoundResult | null = null;
    if (input.syncImmediately !== false && input.localPayload) {
      syncResult = await this.syncPersonalGitHubVault(project, {
        localPayload: input.localPayload,
        syncCategories,
        applyPayload: input.applyPayload,
        fetchRole: false,
      });
    }

    return {
      project,
      repo,
      created,
      meta: metaResult.meta,
      syncResult,
    };
  }

  async syncPersonalGitHubVault(
    project: GitHubProjectRecord,
    options: SyncGitHubProjectOptions,
  ): Promise<GitHubSyncRoundResult> {
    return this.syncGitHubProject(
      { ...project, isPersonal: true, projectId: project.projectId || 'personal' },
      options,
    );
  }

  // ---- Sync Round Orchestration (+ Cat Button Integration) ----

  async syncGitHubProject(
    project: GitHubProjectRecord,
    options: SyncGitHubProjectOptions,
  ): Promise<GitHubSyncRoundResult> {
    const target = targetOfProject(project);
    const lockKey = target.projectId;

    return this.withProjectLock(lockKey, async () => {
      const emitCat = (state: { phase: 'syncing' } | TeamSyncButtonOutcome) => {
        if (!options.notifyCatButton) return;
        const eventTarget = options.catButtonTarget ?? (typeof window !== 'undefined' ? window : undefined);
        if (eventTarget) reportTeamSyncState(state, eventTarget);
      };

      this.updateState(lockKey, { syncState: 'SYNCING', lastError: null }, project.role, project.keyVersion);
      emitCat({ phase: 'syncing' });

      try {
        let currentRole = project.role;
        const deviceKeys = await this.adapter.getDevicePublicKeys().catch(() => null);
        const result = await runGitHubRepoSyncRound({
          adapter: this.adapter,
          target,
          store: this.cacheStoreFor(target),
          localPayload: options.localPayload,
          syncCategories: options.syncCategories ?? project.syncCategories,
          role: project.role,
          fetchRole: options.fetchRole,
          actorLogin: project.githubLogin,
          projectName: project.name,
          spaceId: project.uid,
          ...(deviceKeys?.signPub ? { ownerSignPub: deviceKeys.signPub } : {}),
          explicitRemovals: options.explicitRemovals,
          localModifiedAt: options.localModifiedAt,
          overrideShrink: options.overrideShrink,
          now: this.now,
          keepConflicts: async (incoming) => {
            await this.appendConflicts(lockKey, incoming);
            if (isClowderProjectId(project.id) && project.id !== lockKey) {
              await this.appendConflicts(project.id, incoming);
            }
          },
          applyPayload: options.applyPayload,
          noteRole: (nextRole) => {
            currentRole = nextRole;
          },
          noteSynced: (at) => {
            this.noteLastSync?.(lockKey, at);
            if (project.id && project.id !== lockKey) {
              this.noteLastSync?.(project.id, at);
            }
          },
        });

        const pending = await this.getPendingConflicts(lockKey);
        const syncedAt = this.now();

        if (
          currentRole !== project.role
          || result.role !== project.role
          || result.keyVersion !== project.keyVersion
          || (result.meta?.projectName && result.meta.projectName !== project.name)
        ) {
          options.onProjectUpdated?.({
            ...project,
            role: result.role,
            keyVersion: result.keyVersion,
            name: result.meta?.projectName || project.name,
          });
        }

        this.updateState(lockKey, {
          syncState: result.readOnly ? 'READ_ONLY' : 'IDLE',
          role: result.role,
          readOnly: result.readOnly,
          keyVersion: result.keyVersion,
          lastSyncedAt: syncedAt,
          blockedLocalChangesCount: result.blockedLocalChangesCount,
          pendingConflictsCount: pending.length,
          lastError: null,
          lastStats: result.stats,
        }, result.role, result.keyVersion);

        emitCat(toTeamSyncButtonOutcome(result));
        return result;
      } catch (error) {
        const code = isGitHubRepoClientError(error) ? error.code : 'unknown';
        const message = error instanceof Error ? error.message : String(error);
        this.updateState(lockKey, {
          syncState: 'ERROR',
          lastError: { code, message },
        }, project.role, project.keyVersion);
        emitCat({ phase: 'error', reason: code });
        throw error;
      }
    });
  }

  // ---- Member Management (+ Automatic Key Rotation on Remove) ----

  async manageMembers(
    project: GitHubProjectRecord,
    action: ManageMembersAction,
  ): Promise<ManageMembersResult> {
    if (project.isPersonal) {
      throw new GitHubRepoClientError('forbidden_role', 'Member management is only available for team projects');
    }
    const target = targetOfProject(project);

    if (action.type === 'list') {
      const [collabResult, membersRes] = await Promise.all([
        this.adapter.listCollaborators(target).catch((err) => {
          if (isGitHubRepoClientError(err) && (err.code === 'forbidden' || err.status === 403)) {
            return null;
          }
          throw err;
        }),
        this.adapter.readMembersFile(target),
      ]);
      if (!collabResult) {
        const fallbackMembers: GitHubMemberView[] = (membersRes?.file.members ?? []).map((rec) => ({
          login: rec.githubLogin,
          role: rec.role,
          clowderRole: githubRoleToClowderRole(rec.role),
          pending: false,
          ...(rec.addedAt ? { addedAt: rec.addedAt } : {}),
          ...(rec.boxPub ? { boxPub: rec.boxPub } : {}),
          ...(rec.signPub ? { signPub: rec.signPub } : {}),
          ...(rec.fingerprint ? { fingerprint: rec.fingerprint } : {}),
        }));
        return { action: 'list', members: fallbackMembers };
      }
      const { collaborators, pendingInvitations } = collabResult;
      const byFile = new Map(
        (membersRes?.file.members ?? []).map((m) => [normalizeGitHubLogin(m.githubLogin), m]),
      );
      const members: GitHubMemberView[] = collaborators.map((col) => {
        const rec = byFile.get(normalizeGitHubLogin(col.login));
        return {
          login: col.login,
          role: col.role,
          clowderRole: col.clowderRole ?? githubRoleToClowderRole(col.role),
          pending: false,
          ...(col.avatarUrl ? { avatarUrl: col.avatarUrl } : {}),
          ...(rec?.addedAt ? { addedAt: rec.addedAt } : {}),
          ...(rec?.boxPub ? { boxPub: rec.boxPub } : {}),
          ...(rec?.signPub ? { signPub: rec.signPub } : {}),
          ...(rec?.fingerprint ? { fingerprint: rec.fingerprint } : {}),
        };
      });
      for (const inv of pendingInvitations) {
        if (members.some((m) => normalizeGitHubLogin(m.login) === normalizeGitHubLogin(inv.inviteeLogin))) continue;
        members.push({
          login: inv.inviteeLogin,
          role: inv.role,
          clowderRole: inv.clowderRole ?? githubRoleToClowderRole(inv.role),
          pending: true,
          ...(inv.inviteeAvatarUrl ? { avatarUrl: inv.inviteeAvatarUrl } : {}),
        });
      }
      return { action: 'list', members };
    }

    // Mutating actions require GitHub admin (Clowder owner) permission
    const repoInfo = await this.adapter.getRepoInfo(target.owner, target.repo);
    if (!canGitHubRoleManageMembers(repoInfo.role)) {
      throw new GitHubRepoClientError('forbidden_role', 'Only project owners (GitHub repo admins) can manage members');
    }

    return this.withProjectLock(target.projectId, async () => {
      if (action.type === 'add') {
        const { invited } = await this.adapter.setCollaboratorRole(target, action.username, action.role);
        const invite = await this.adapter.createInvite({
          target,
          role: action.role,
          invitedLogin: action.username,
        });
        return {
          action: 'add',
          username: action.username,
          role: action.role,
          clowderRole: githubRoleToClowderRole(action.role),
          pending: Boolean(invited),
          inviteCode: invite.inviteCode,
          keyVersion: invite.keyVersion,
        };
      }

      if (action.type === 'changeRole') {
        const { collaborators } = await this.adapter.listCollaborators(target);
        const normalizedTarget = normalizeGitHubLogin(action.username);
        const targetCol = collaborators.find((c) => normalizeGitHubLogin(c.login) === normalizedTarget);
        const activeAdmins = collaborators.filter((c) => c.role === 'admin');
        if (targetCol?.role === 'admin' && action.role !== 'admin' && activeAdmins.length <= 1) {
          throw new GitHubRepoClientError('last_owner', 'Cannot demote the last project owner');
        }
        const adminMembershipChanged =
          (targetCol?.role === 'admin' && action.role !== 'admin')
          || (targetCol?.role !== 'admin' && action.role === 'admin');
        await this.adapter.setCollaboratorRole(target, action.username, action.role);
        const updatedCollaborators = collaborators.map((c) =>
          normalizeGitHubLogin(c.login) === normalizedTarget ? { ...c, role: action.role } : c,
        );

        if (adminMembershipChanged) {
          const rotated = await this.rotateProjectKeyLocked(project, target, {
            collaborators: updatedCollaborators,
            roleUpdates: new Map([[normalizedTarget, action.role]]),
            reasonMessage: `clowder: rotate project key and update owners after changing ${action.username} to ${action.role}`,
            membersCommitMessage: `clowder: update role for ${action.username} to ${action.role}`,
          });
          return {
            action: 'changeRole',
            username: action.username,
            role: action.role,
            clowderRole: githubRoleToClowderRole(action.role),
            newKeyVersion: rotated.newKeyVersion,
            keyPin: rotated.keyPin,
            owners: rotated.owners,
          };
        }

        const existingMembers = await this.adapter.readMembersFile(target);
        if (existingMembers) {
          const updated = existingMembers.file.members.map((m) =>
            normalizeGitHubLogin(m.githubLogin) === normalizedTarget ? { ...m, role: action.role } : m,
          );
          await this.adapter.writeMembersFile(target, {
            ...existingMembers.file,
            updatedAt: this.now(),
            updatedBy: project.githubLogin,
            members: updated,
          }, { sha: existingMembers.sha });
        }
        return {
          action: 'changeRole',
          username: action.username,
          role: action.role,
          clowderRole: githubRoleToClowderRole(action.role),
        };
      }

      // action.type === 'remove': revoke GitHub collaborator + delete key wrap + AUTOMATIC KEY ROTATION!
      const { collaborators } = await this.adapter.listCollaborators(target);
      const normalizedRemoved = normalizeGitHubLogin(action.username);
      const activeAdmins = collaborators.filter((c) => c.role === 'admin');
      const removingAdmin = activeAdmins.some((c) => normalizeGitHubLogin(c.login) === normalizedRemoved);
      if (removingAdmin && activeAdmins.length <= 1) {
        throw new GitHubRepoClientError('last_owner', 'Cannot remove the last project owner');
      }

      // 1. Immediately revoke GitHub repo access
      await this.adapter.removeCollaborator(target, action.username);

      try {
        const rotated = await this.rotateProjectKeyLocked(project, target, {
          collaborators,
          removedUsername: action.username,
          reasonMessage: `clowder: rotate project key after removing ${action.username}`,
          membersCommitMessage: `clowder: remove member ${action.username}`,
        });
        return {
          action: 'remove',
          username: action.username,
          newKeyVersion: rotated.newKeyVersion,
          keyPin: rotated.keyPin,
          reencryptedItemsCount: rotated.reencryptedItemsCount,
          secretsToChange: rotated.secretsToChange,
        };
      } catch (err) {
        if (err && typeof err === 'object') {
          (err as { collaboratorRemoved?: boolean }).collaboratorRemoved = true;
        }
        throw err;
      }
    });
  }

  /**
   * Perform a full E2E project key rotation (generate vN+1, upload wraps,
   * re-encrypt items/tombstones/meta, update members.json, and commit the vN+1 pin).
   * Used for retry after partial removal rotation failure as well as owner changes.
   */
  async rotateProjectKey(
    project: GitHubProjectRecord,
    opts?: { removedUsername?: string },
  ): Promise<GitHubProjectRotationResult> {
    if (project.isPersonal) {
      throw new GitHubRepoClientError('forbidden_role', 'Key rotation is only available for team projects');
    }
    const target = targetOfProject(project);
    const repoInfo = await this.adapter.getRepoInfo(target.owner, target.repo);
    if (!canGitHubRoleManageMembers(repoInfo.role)) {
      throw new GitHubRepoClientError('forbidden_role', 'Only project owners (GitHub repo admins) can rotate project keys');
    }
    return this.withProjectLock(target.projectId, async () => {
      const { collaborators } = await this.adapter.listCollaborators(target);
      return this.rotateProjectKeyLocked(project, target, {
        collaborators,
        removedUsername: opts?.removedUsername,
        reasonMessage: opts?.removedUsername
          ? `clowder: rotate project key after removing ${opts.removedUsername}`
          : 'clowder: rotate project key',
        membersCommitMessage: opts?.removedUsername
          ? `clowder: remove member ${opts.removedUsername}`
          : 'clowder: rotate project key members',
      });
    });
  }

  private async rotateProjectKeyLocked(
    project: GitHubProjectRecord,
    target: GitHubRepoTarget,
    opts: {
      collaborators: ReadonlyArray<{ login: string; role: GitHubRole }>;
      removedUsername?: string;
      roleUpdates?: ReadonlyMap<string, GitHubRole>;
      reasonMessage: string;
      membersCommitMessage: string;
    },
  ): Promise<GitHubProjectRotationResult> {
    const normalizedRemoved = opts.removedUsername ? normalizeGitHubLogin(opts.removedUsername) : '';
    const normalizedActor = normalizeGitHubLogin(project.githubLogin);

    // 1. Inspect full `.clowder/` tree (we MUST re-encrypt ALL active items across ALL categories!)
    const tree = await this.adapter.getClowderTree(target);
    const cacheStore = this.cacheStoreFor(target);
    const cache = (await cacheStore.read()) ?? emptyGitHubRepoSyncCache(target);

    if (normalizedRemoved && opts.removedUsername) {
      const removedWrapEntry = tree.keyWraps.get(normalizedRemoved);
      if (removedWrapEntry) {
        try {
          await this.adapter.deleteKeyWrap(target, opts.removedUsername, removedWrapEntry.sha);
        } catch (err) {
          if (!isGitHubRepoClientError(err) || err.code !== 'not_found') throw err;
        }
      }
    }

    // 2. Collect ALL live active items (decrypting uncached blobs BEFORE key rotation!)
    const activeItems: Array<{
      itemId: string;
      sha: string;
      revision: number;
      plaintext: ItemPlaintext;
    }> = [];

    for (const [itemId, blob] of tree.items) {
      const cached = cache.remoteItems[itemId];
      if (cached && cached.blobSha === blob.sha) {
        activeItems.push({
          itemId,
          sha: blob.sha,
          revision: cached.revision,
          plaintext: {
            v: GITHUB_CRYPTO_VERSION,
            kind: cached.kind,
            entityId: cached.entityId,
            category: cached.category,
            data: cached.data,
            updatedBy: cached.updatedBy,
            updatedAt: cached.updatedAt,
          },
        });
      } else {
        const fetched = await this.adapter.readEncryptedItem(target, itemId);
        if (!fetched) continue;
        activeItems.push({
          itemId,
          sha: fetched.sha,
          revision: fetched.envelope.revision,
          plaintext: fetched.plaintext,
        });
      }
    }

    const activeTombstones: Array<{
      itemId: string;
      sha: string;
      revision: number;
      plaintext: TombstonePlaintext;
    }> = [];
    for (const [itemId, tombBlob] of tree.tombstones) {
      const cachedTomb = cache.remoteTombstones[itemId];
      if (cachedTomb && cachedTomb.blobSha === tombBlob.sha) {
        activeTombstones.push({
          itemId,
          sha: tombBlob.sha,
          revision: cachedTomb.deletedRevision,
          plaintext: {
            v: GITHUB_CRYPTO_VERSION,
            kind: cachedTomb.kind,
            entityId: cachedTomb.entityId,
            category: cachedTomb.category,
            deletedBy: cachedTomb.deletedBy,
            deletedAt: cachedTomb.deletedAt,
            ...(cachedTomb.deletedHash ? { deletedHash: cachedTomb.deletedHash } : {}),
          },
        });
      } else {
        const fetchedTomb = await this.adapter.readEncryptedTombstone(target, itemId);
        if (!fetchedTomb) continue;
        activeTombstones.push({
          itemId,
          sha: fetchedTomb.sha,
          revision: fetchedTomb.envelope.revision,
          plaintext: fetchedTomb.plaintext,
        });
      }
    }

    // 3. Build remaining recipients list (STRICTLY excluding removed member!)
    const membersRes = await this.adapter.readMembersFile(target);
    const membersByLogin = new Map(
      (membersRes?.file.members ?? []).map((m) => [normalizeGitHubLogin(m.githubLogin), m]),
    );
    const actorDeviceKeys = await this.adapter.getDevicePublicKeys().catch(() => null);

    const recipients = opts.collaborators
      .filter((c) => !normalizedRemoved || normalizeGitHubLogin(c.login) !== normalizedRemoved)
      .map((c) => {
        const normLogin = normalizeGitHubLogin(c.login);
        const rec = membersByLogin.get(normLogin);
        const isActor = normLogin === normalizedActor;
        return {
          githubLogin: c.login,
          boxPub: rec?.boxPub || (isActor ? actorDeviceKeys?.boxPub ?? '' : ''),
          signPub: rec?.signPub || (isActor ? actorDeviceKeys?.signPub ?? '' : ''),
          role: opts.roleUpdates?.get(normLogin) ?? c.role,
        };
      });

    // 4. Stage project key rotation in main-process crypto engine (vN -> vN+1; pin stays at vN until commit!)
    const rotated = await this.adapter.rotateProjectKey({
      target,
      recipients,
      ...(opts.removedUsername ? { removedLogin: opts.removedUsername } : {}),
    });

    // 5. Upload key wraps ONLY for remaining members
    for (const [wrapLogin, wrapEnvelope] of Object.entries(rotated.keyWraps)) {
      if (normalizedRemoved && normalizeGitHubLogin(wrapLogin) === normalizedRemoved) continue;
      const existingWrapSha = tree.keyWraps.get(normalizeGitHubLogin(wrapLogin))?.sha;
      await this.adapter.writeKeyWrap(target, wrapLogin, wrapEnvelope, {
        ...(existingWrapSha ? { sha: existingWrapSha } : {}),
        message: `clowder: rotate key wrap kv${rotated.keyVersion} for ${wrapLogin}`,
      });
    }

    // 6. Re-encrypt ALL active items under rotated.keyVersion (resilient to concurrent 409)
    let lastCommitSha = cache.commitSha;
    let reencryptedCount = 0;
    const rotatedAt = this.now();

    for (const item of activeItems) {
      let targetRev = item.revision + 1;
      let targetSha = item.sha;
      let targetPlaintext: ItemPlaintext = {
        ...item.plaintext,
        updatedBy: project.githubLogin,
        updatedAt: rotatedAt,
      };
      let putSha: string;

      try {
        const putRes = await this.adapter.writeEncryptedItem(target, {
          itemId: item.itemId,
          revision: targetRev,
          keyVersion: rotated.keyVersion,
          plaintext: targetPlaintext,
          updatedBy: project.githubLogin,
          updatedAt: rotatedAt,
          sha: targetSha,
          message: `clowder: re-encrypt ${item.itemId} for kv${rotated.keyVersion}`,
        });
        putSha = putRes.sha;
        lastCommitSha = putRes.commitSha;
      } catch (err) {
        if (isGitHubRepoClientError(err) && err.code === 'conflict') {
          const fresh = await this.adapter.readEncryptedItem(target, item.itemId);
          if (!fresh) continue;
          targetRev = fresh.envelope.revision + 1;
          targetSha = fresh.sha;
          targetPlaintext = {
            ...fresh.plaintext,
            updatedBy: project.githubLogin,
            updatedAt: rotatedAt,
          };
          const retryRes = await this.adapter.writeEncryptedItem(target, {
            itemId: item.itemId,
            revision: targetRev,
            keyVersion: rotated.keyVersion,
            plaintext: targetPlaintext,
            updatedBy: project.githubLogin,
            updatedAt: rotatedAt,
            sha: targetSha,
            message: `clowder: re-encrypt ${item.itemId} for kv${rotated.keyVersion} (retry)`,
          });
          putSha = retryRes.sha;
          lastCommitSha = retryRes.commitSha;
        } else {
          throw err;
        }
      }

      reencryptedCount += 1;
      cache.remoteItems[item.itemId] = {
        itemId: item.itemId,
        kind: targetPlaintext.kind,
        entityId: targetPlaintext.entityId,
        category: targetPlaintext.category,
        blobSha: putSha,
        revision: targetRev,
        keyVersion: rotated.keyVersion,
        updatedAt: rotatedAt,
        updatedBy: project.githubLogin,
        data: targetPlaintext.data,
      };
      if (cache.agreedItems[item.itemId]) {
        cache.agreedItems[item.itemId] = {
          ...cache.agreedItems[item.itemId],
          revision: targetRev,
          updatedAt: rotatedAt,
          data: targetPlaintext.data,
        };
      }
    }

    // 7. Re-encrypt active tombstones under rotated.keyVersion
    for (const tomb of activeTombstones) {
      const putTomb = await this.adapter.writeEncryptedTombstone(target, {
        itemId: tomb.itemId,
        revision: tomb.revision,
        keyVersion: rotated.keyVersion,
        plaintext: tomb.plaintext,
        deletedBy: tomb.plaintext.deletedBy,
        deletedAt: tomb.plaintext.deletedAt,
        sha: tomb.sha,
        message: `clowder: re-encrypt tombstone ${tomb.itemId} for kv${rotated.keyVersion}`,
      });
      lastCommitSha = putTomb.commitSha;
      cache.remoteTombstones[tomb.itemId] = {
        itemId: tomb.itemId,
        kind: tomb.plaintext.kind,
        entityId: tomb.plaintext.entityId,
        category: tomb.plaintext.category,
        blobSha: putTomb.sha,
        deletedRevision: tomb.revision,
        deletedAt: tomb.plaintext.deletedAt,
        deletedBy: tomb.plaintext.deletedBy,
        ...(tomb.plaintext.deletedHash ? { deletedHash: tomb.plaintext.deletedHash } : {}),
      };
    }

    // 8. Build "change these secrets" checklist (names/kinds/ids only — NEVER plaintext secrets!)
    const secretsToChange: GitHubCompromisedSecretHint[] = opts.removedUsername
      ? activeItems
        .filter((item) => isSecretBearingItem(item.plaintext.kind, item.plaintext.data))
        .map((item) => ({
          kind: item.plaintext.kind,
          id: item.plaintext.entityId,
          label: secretItemLabel(item.plaintext.data, item.plaintext.entityId),
          removedMember: opts.removedUsername as string,
          rotatedAt,
          keyVersion: rotated.keyVersion,
        }))
      : [];

    const prevMetaRes = cache.meta ? null : await this.adapter.readMeta(target, { verifyPin: false });
    const prevMeta = cache.meta ?? prevMetaRes?.meta;
    const nextMeta: MetaPayload = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: target.projectId,
      spaceId: prevMeta?.spaceId ?? project.uid,
      projectName: prevMeta?.projectName ?? project.name,
      ...(prevMeta?.groupPath ? { groupPath: prevMeta.groupPath } : {}),
      keyVersion: rotated.keyVersion,
      syncCategories: prevMeta?.syncCategories ?? project.syncCategories,
      owners: rotated.owners.length > 0
        ? rotated.owners
        : (prevMeta?.owners ?? [{ githubLogin: project.githubLogin, signPub: actorDeviceKeys?.signPub ?? '' }]),
      ...(prevMeta?.memberBindings ? { memberBindings: prevMeta.memberBindings } : {}),
      rotatedAt,
      compromisedHints: [...(prevMeta?.compromisedHints ?? []), ...secretsToChange],
      createdAt: prevMeta?.createdAt ?? project.createdAt,
      updatedAt: rotatedAt,
      updatedBy: project.githubLogin,
      mode: 'team',
    };

    const metaSha = tree.meta?.sha ?? prevMetaRes?.sha;
    const metaPut = await this.adapter.writeMeta(target, nextMeta, {
      updatedBy: project.githubLogin,
      updatedAt: rotatedAt,
      ...(metaSha ? { sha: metaSha } : {}),
      message: `${opts.reasonMessage} (kv${rotated.keyVersion})`,
    });
    lastCommitSha = metaPut.commitSha;

    // 9. Update `.clowder/members.json` (removing excluded member / applying role updates / bumping keyVersion)
    const updatedMembersList: GitHubRepoMemberRecord[] = (membersRes?.file.members ?? [])
      .filter((m) => !normalizedRemoved || normalizeGitHubLogin(m.githubLogin) !== normalizedRemoved)
      .map((m) => {
        const norm = normalizeGitHubLogin(m.githubLogin);
        return {
          ...m,
          role: opts.roleUpdates?.get(norm) ?? m.role,
          keyVersion: rotated.keyVersion,
        };
      });
    if (
      actorDeviceKeys
      && !updatedMembersList.some((m) => normalizeGitHubLogin(m.githubLogin) === normalizedActor)
    ) {
      updatedMembersList.push({
        githubLogin: project.githubLogin,
        role: opts.roleUpdates?.get(normalizedActor) ?? project.role,
        boxPub: actorDeviceKeys.boxPub,
        signPub: actorDeviceKeys.signPub,
        fingerprint: actorDeviceKeys.fingerprint,
        addedAt: rotatedAt,
        keyVersion: rotated.keyVersion,
      });
    }
    const nextMembersFile: GitHubMembersFile = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: target.projectId,
      keyVersion: rotated.keyVersion,
      updatedAt: rotatedAt,
      updatedBy: project.githubLogin,
      members: updatedMembersList,
    };
    await this.adapter.writeMembersFile(target, nextMembersFile, {
      ...(membersRes?.sha ? { sha: membersRes.sha } : {}),
      message: opts.membersCommitMessage,
    });

    // 10. Commit v(N+1) pin now that meta.enc and all re-encrypted blobs are live on GitHub
    await this.adapter.assertPinValid({
      projectId: target.projectId,
      owner: target.owner,
      repo: target.repo,
      keyVersion: rotated.keyVersion,
      keyPin: rotated.keyPin,
      signerLogin: project.githubLogin,
    });

    cache.keyVersion = rotated.keyVersion;
    cache.meta = nextMeta;
    cache.metaSha = metaPut.sha;
    cache.commitSha = lastCommitSha;
    await cacheStore.write(cache);

    this.updateState(target.projectId, {
      keyVersion: rotated.keyVersion,
    }, project.role, rotated.keyVersion);

    return {
      newKeyVersion: rotated.keyVersion,
      previousKeyVersion: rotated.previousKeyVersion,
      keyPin: rotated.keyPin,
      reencryptedItemsCount: reencryptedCount,
      secretsToChange,
      owners: rotated.owners,
    };
  }

  private async upsertMemberRecord(
    target: GitHubRepoTarget,
    actorLogin: string,
    record: GitHubRepoMemberRecord,
  ): Promise<void> {
    const existing = await this.adapter.readMembersFile(target);
    const normalizedLogin = normalizeGitHubLogin(record.githubLogin);
    const remaining = (existing?.file.members ?? []).filter(
      (m) => normalizeGitHubLogin(m.githubLogin) !== normalizedLogin,
    );
    remaining.push(record);
    const nextFile: GitHubMembersFile = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: target.projectId,
      keyVersion: Math.max(record.keyVersion, existing?.file.keyVersion ?? 1),
      updatedAt: this.now(),
      updatedBy: actorLogin,
      members: remaining,
    };
    await this.adapter.writeMembersFile(target, nextFile, {
      ...(existing?.sha ? { sha: existing.sha } : {}),
      message: `clowder: register member keys for ${record.githubLogin}`,
    });
  }

  // ---- History & Revision Restore ----

  async listHistory(
    project: GitHubProjectRecord,
    opts?: { path?: string; itemId?: string; limit?: number },
  ): Promise<GitHubHistoryEntry[]> {
    const target = targetOfProject(project);
    const path = opts?.itemId ? githubItemPath(opts.itemId) : opts?.path;
    const { commits } = await this.adapter.listCommits(target, {
      ...(path ? { path } : {}),
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    });
    return commits.map((c) => ({
      sha: c.sha,
      shortSha: c.sha.slice(0, 7),
      message: c.message,
      ...(c.authorLogin ? { authorLogin: c.authorLogin } : {}),
      authorName: c.authorName,
      committedAt: c.committedAt,
      timestamp: Date.parse(c.committedAt) || 0,
    }));
  }

  async inspectRevision(
    project: GitHubProjectRecord,
    commitSha: string,
  ): Promise<GitHubRevisionSnapshot> {
    const target = targetOfProject(project);
    const snapshot = await this.adapter.getCommitSnapshot(target, commitSha);
    let meta: MetaPayload | null = null;
    const items: GitHubSnapshotItem[] = [];

    for (const file of snapshot.files) {
      const parsedPath = parseGitHubRepoPath(file.path);
      if (parsedPath.kind === 'meta') {
        try {
          const envelope = JSON.parse(file.content) as MetaEnvelope;
          if (envelope.projectId !== target.projectId) {
            meta = null;
            continue;
          }
          const decrypted = await this.adapter.decryptMetaEnvelope(target.projectId, envelope, target.branch);
          meta = decrypted.meta;
        } catch {
          meta = null;
        }
        continue;
      }
      if (parsedPath.kind === 'item') {
        const envelope = JSON.parse(file.content) as ItemEnvelope;
        if (envelope.projectId !== target.projectId || envelope.itemId !== parsedPath.itemId) {
          throw new GitHubRepoClientError(
            'decrypt_failed',
            `Snapshot item envelope binding mismatch for ${parsedPath.itemId} (got project=${envelope.projectId}, item=${envelope.itemId})`,
          );
        }
        const decrypted = await this.adapter.decryptItemEnvelope(target.projectId, envelope, target.branch);
        items.push({
          itemId: parsedPath.itemId,
          revision: envelope.revision,
          keyVersion: decrypted.keyVersion,
          plaintext: decrypted.plaintext,
        });
      }
    }

    return {
      commitSha: snapshot.sha,
      committedAt: snapshot.committedAt,
      meta,
      items,
    };
  }

  async restoreRevision(
    project: GitHubProjectRecord,
    input: RestoreRevisionInput,
  ): Promise<RestoreRevisionResult> {
    const target = targetOfProject(project);
    const categories = normalizeProjectSyncCategories(
      input.syncCategories ?? project.syncCategories,
      DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
    );

    return this.withProjectLock(target.projectId, async () => {
      const repoInfo = await this.adapter.getRepoInfo(target.owner, target.repo);
      if (!canGitHubRoleWrite(repoInfo.role)) {
        throw new GitHubRepoClientError('read_only_forbidden', 'Viewers cannot restore revisions');
      }

      const snapshot = await this.inspectRevision(project, input.commitSha);
      const tree = await this.adapter.getClowderTree(target);
      const cacheStore = this.cacheStoreFor(target);
      const cache = (await cacheStore.read()) ?? emptyGitHubRepoSyncCache(target);
      const activeKeyVersion = Math.max(1, cache.keyVersion || project.keyVersion || 1);

      const filterIds = input.itemIds ? new Set(input.itemIds) : null;
      const toRestore = snapshot.items.filter((item) => {
        if (!isSyncCategoryEnabled(categories, item.plaintext.category)) return false;
        if (filterIds && !filterIds.has(item.itemId)) return false;
        return true;
      });

      const restoredItemIds: string[] = [];

      for (const snapItem of toRestore) {
        const currentLiveSha = tree.items.get(snapItem.itemId)?.sha;
        const currentLive = cache.remoteItems[snapItem.itemId];
        const currentTomb = cache.remoteTombstones[snapItem.itemId];

        // Forward-only revision (NEVER rolls back revision or keyVersion!)
        const nextRevision = Math.max(
          currentLive?.revision ?? 0,
          currentTomb?.deletedRevision ?? 0,
          snapItem.revision,
        ) + 1;

        const restoredAt = this.now();
        const plaintext: ItemPlaintext = {
          v: GITHUB_CRYPTO_VERSION,
          kind: snapItem.plaintext.kind,
          entityId: snapItem.plaintext.entityId,
          category: snapItem.plaintext.category,
          data: snapItem.plaintext.data,
          updatedBy: project.githubLogin,
          updatedAt: restoredAt,
        };

        const putRes = await this.adapter.writeEncryptedItem(target, {
          itemId: snapItem.itemId,
          revision: nextRevision,
          keyVersion: activeKeyVersion,
          plaintext,
          updatedBy: project.githubLogin,
          updatedAt: restoredAt,
          ...(currentLiveSha ? { sha: currentLiveSha } : {}),
          message: `clowder: restore ${snapItem.itemId} from ${input.commitSha.slice(0, 7)} (r${nextRevision})`,
        });

        const tombSha = tree.tombstones.get(snapItem.itemId)?.sha;
        if (tombSha) {
          try {
            await this.adapter.deleteFile(target, {
              path: githubTombstonePath(snapItem.itemId),
              message: `clowder: remove tombstone for restored ${snapItem.itemId}`,
              sha: tombSha,
            });
            delete cache.remoteTombstones[snapItem.itemId];
          } catch (err) {
            if (!isGitHubRepoClientError(err) || err.code !== 'not_found') throw err;
          }
        }

        const nextCached: CachedGitHubRemoteItem = {
          itemId: snapItem.itemId,
          kind: plaintext.kind,
          entityId: plaintext.entityId,
          category: plaintext.category,
          blobSha: putRes.sha,
          revision: nextRevision,
          keyVersion: putRes.keyVersion,
          updatedAt: restoredAt,
          updatedBy: project.githubLogin,
          data: plaintext.data,
        };
        cache.remoteItems[snapItem.itemId] = nextCached;
        cache.agreedItems[snapItem.itemId] = {
          itemId: snapItem.itemId,
          kind: plaintext.kind,
          entityId: plaintext.entityId,
          category: plaintext.category,
          revision: nextRevision,
          updatedAt: restoredAt,
          data: plaintext.data,
        };
        cache.commitSha = putRes.commitSha;
        restoredItemIds.push(snapItem.itemId);
      }

      await cacheStore.write(cache);

      let mergedPayload: GitHubSyncVaultPayload | undefined;
      if (input.localPayload) {
        const effective = extractGitHubSyncItems(input.localPayload, target.mode);
        for (const item of toRestore) {
          effective.set(item.itemId, {
            itemId: item.itemId,
            kind: item.plaintext.kind,
            entityId: item.plaintext.entityId,
            category: item.plaintext.category,
            data: item.plaintext.data,
          });
        }
        mergedPayload = buildMergedGitHubPayload(input.localPayload, effective, categories, target.mode, this.now());
        if (input.applyPayload) {
          await input.applyPayload(mergedPayload);
        }
      }

      const restoredAt = this.now();
      this.noteLastSync?.(target.projectId, restoredAt);
      if (project.id && project.id !== target.projectId) {
        this.noteLastSync?.(project.id, restoredAt);
      }
      this.updateState(
        target.projectId,
        {
          syncState: 'IDLE',
          role: repoInfo.role,
          readOnly: false,
          keyVersion: activeKeyVersion,
          lastSyncedAt: restoredAt,
          lastError: null,
        },
        repoInfo.role,
        activeKeyVersion,
      );

      return {
        commitSha: input.commitSha,
        restoredCount: restoredItemIds.length,
        restoredItemIds,
        ...(mergedPayload ? { mergedPayload } : {}),
      };
    });
  }

  // ---- Rule K Conflict Resolution ----

  async resolveConflict(
    project: GitHubProjectRecord,
    conflict: GitHubSyncConflict,
    choice: 'keep-local' | 'keep-remote',
    opts?: {
      localPayload?: GitHubSyncVaultPayload;
      applyPayload?: (payload: GitHubSyncVaultPayload) => Promise<void> | void;
    },
  ): Promise<ResolveConflictOutcome> {
    const target = targetOfProject(project);
    const lockKey = target.projectId;
    const conflictStore = this.conflictStoreFor(lockKey);
    const categories = normalizeProjectSyncCategories(project.syncCategories, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);

    const dropConflictCard = async () => {
      const all = await conflictStore.read();
      const remaining = all.filter((c) => c.itemId !== conflict.itemId);
      await conflictStore.write(remaining);
      this.updateState(lockKey, { pendingConflictsCount: remaining.length }, project.role, project.keyVersion);
    };

    if (choice === 'keep-remote') {
      return this.withProjectLock(lockKey, async () => {
        if (conflict.conflictType === 'remote-delete-local-edit' && opts?.localPayload && opts.applyPayload) {
          const cacheStore = this.cacheStoreFor(target);
          const cache = (await cacheStore.read()) ?? emptyGitHubRepoSyncCache(target);
          const effective = extractGitHubSyncItems(opts.localPayload, target.mode);
          effective.delete(conflict.itemId);
          delete cache.agreedItems[conflict.itemId];
          if (conflict.remoteRevision) {
            cache.appliedTombstones[conflict.itemId] = conflict.remoteRevision;
          }
          await cacheStore.write(cache);
          const nextPayload = buildMergedGitHubPayload(
            opts.localPayload,
            effective,
            categories,
            target.mode,
            this.now(),
          );
          await opts.applyPayload(nextPayload);
        }
        await dropConflictCard();
        return { outcome: 'accepted_remote', itemId: conflict.itemId };
      });
    }

    // choice === 'keep-local'
    return this.withProjectLock(lockKey, async () => {
      const repoInfo = await this.adapter.getRepoInfo(target.owner, target.repo);
      if (!canGitHubRoleWrite(repoInfo.role)) {
        throw new GitHubRepoClientError('read_only_forbidden', 'Viewers cannot push local conflict resolutions');
      }

      const cacheStore = this.cacheStoreFor(target);
      const cache = (await cacheStore.read()) ?? emptyGitHubRepoSyncCache(target);
      const activeKeyVersion = Math.max(1, cache.keyVersion || project.keyVersion || 1);

      if (conflict.conflictType === 'remote-delete-local-edit') {
        if (!conflict.local) {
          await dropConflictCard();
          return { outcome: 'dropped', itemId: conflict.itemId };
        }
        const tree = await this.adapter.getClowderTree(target);
        const tombSha = tree.tombstones.get(conflict.itemId)?.sha;
        const itemSha = tree.items.get(conflict.itemId)?.sha;
        const nextRevision = Math.max(conflict.remoteRevision ?? 0, cache.remoteItems[conflict.itemId]?.revision ?? 0) + 1;
        const ts = this.now();
        const plaintext: ItemPlaintext = {
          v: GITHUB_CRYPTO_VERSION,
          kind: conflict.collection as GitHubItemKind,
          entityId: conflict.key,
          category: conflict.category,
          data: conflict.local,
          updatedBy: project.githubLogin,
          updatedAt: ts,
        };
        const putRes = await this.adapter.writeEncryptedItem(target, {
          itemId: conflict.itemId,
          revision: nextRevision,
          keyVersion: activeKeyVersion,
          plaintext,
          updatedBy: project.githubLogin,
          updatedAt: ts,
          ...(itemSha ? { sha: itemSha } : {}),
          message: `clowder: keep local item ${conflict.itemId} over deletion`,
        });
        if (tombSha) {
          try {
            await this.adapter.deleteFile(target, {
              path: githubTombstonePath(conflict.itemId),
              message: `clowder: remove tombstone for kept ${conflict.itemId}`,
              sha: tombSha,
            });
            delete cache.remoteTombstones[conflict.itemId];
          } catch (err) {
            if (!isGitHubRepoClientError(err) || err.code !== 'not_found') throw err;
          }
        }
        cache.remoteItems[conflict.itemId] = {
          itemId: conflict.itemId,
          kind: plaintext.kind,
          entityId: plaintext.entityId,
          category: plaintext.category,
          blobSha: putRes.sha,
          revision: nextRevision,
          keyVersion: putRes.keyVersion,
          updatedAt: ts,
          updatedBy: project.githubLogin,
          data: conflict.local,
        };
        cache.agreedItems[conflict.itemId] = {
          itemId: conflict.itemId,
          kind: plaintext.kind,
          entityId: plaintext.entityId,
          category: plaintext.category,
          revision: nextRevision,
          updatedAt: ts,
          data: conflict.local,
        };
        await cacheStore.write(cache);
        await dropConflictCard();
        return { outcome: 'sent', updatedItem: conflict.local, itemId: conflict.itemId };
      }

      // Field-conflict: check remote hasn't moved on the clashing fields since conflict detection (DL-4)
      const latestRemote = await this.adapter.readEncryptedItem(target, conflict.itemId);
      const remoteObj = (latestRemote?.plaintext.data && typeof latestRemote.plaintext.data === 'object')
        ? latestRemote.plaintext.data as Record<string, unknown>
        : null;
      const conflictRemoteObj = (conflict.remote && typeof conflict.remote === 'object')
        ? conflict.remote as Record<string, unknown>
        : null;

      if (remoteObj && conflictRemoteObj) {
        const remoteMoved = conflict.fields.some(
          (field) => !sameGitHubItemData(remoteObj[field], conflictRemoteObj[field]),
        );
        if (remoteMoved) {
          return { outcome: 'changed', itemId: conflict.itemId, latestRemote: latestRemote?.plaintext.data };
        }
      }

      const localObj = (conflict.local && typeof conflict.local === 'object')
        ? conflict.local as Record<string, unknown>
        : {};
      const nextData: Record<string, unknown> = { ...(remoteObj ?? localObj) };
      for (const field of conflict.fields) {
        if (field in localObj) nextData[field] = localObj[field];
        else delete nextData[field];
      }

      const nextRevision = (latestRemote?.envelope.revision ?? conflict.remoteRevision ?? 0) + 1;
      const ts = this.now();
      const plaintext: ItemPlaintext = {
        v: GITHUB_CRYPTO_VERSION,
        kind: conflict.collection as GitHubItemKind,
        entityId: conflict.key,
        category: conflict.category,
        data: nextData,
        updatedBy: project.githubLogin,
        updatedAt: ts,
      };

      try {
        const putRes = await this.adapter.writeEncryptedItem(target, {
          itemId: conflict.itemId,
          revision: nextRevision,
          keyVersion: activeKeyVersion,
          plaintext,
          updatedBy: project.githubLogin,
          updatedAt: ts,
          ...(latestRemote?.sha ? { sha: latestRemote.sha } : {}),
          message: `clowder: resolve conflict keep-local for ${conflict.itemId}`,
        });
        cache.remoteItems[conflict.itemId] = {
          itemId: conflict.itemId,
          kind: plaintext.kind,
          entityId: plaintext.entityId,
          category: plaintext.category,
          blobSha: putRes.sha,
          revision: nextRevision,
          keyVersion: putRes.keyVersion,
          updatedAt: ts,
          updatedBy: project.githubLogin,
          data: nextData,
        };
        cache.agreedItems[conflict.itemId] = {
          itemId: conflict.itemId,
          kind: plaintext.kind,
          entityId: plaintext.entityId,
          category: plaintext.category,
          revision: nextRevision,
          updatedAt: ts,
          data: nextData,
        };
        await cacheStore.write(cache);
      } catch (err) {
        if (isGitHubRepoClientError(err) && err.code === 'conflict') {
          const fresh = await this.adapter.readEncryptedItem(target, conflict.itemId);
          return { outcome: 'changed', itemId: conflict.itemId, latestRemote: fresh?.plaintext.data };
        }
        throw err;
      }

      if (opts?.localPayload && opts.applyPayload) {
        const effective = extractGitHubSyncItems(opts.localPayload, target.mode);
        effective.set(conflict.itemId, {
          itemId: conflict.itemId,
          kind: plaintext.kind,
          entityId: plaintext.entityId,
          category: plaintext.category,
          data: nextData,
        });
        const nextPayload = buildMergedGitHubPayload(
          opts.localPayload,
          effective,
          categories,
          target.mode,
          this.now(),
        );
        await opts.applyPayload(nextPayload);
      }

      await dropConflictCard();
      return { outcome: 'sent', updatedItem: nextData, itemId: conflict.itemId };
    });
  }
}

// ---------------------------------------------------------------------------
// Window-level storage & orchestration helpers (auto-sync, cat button, UI)
// ---------------------------------------------------------------------------

export interface GitHubProjectProblemRecord {
  reason: string;
  message: string;
  at: number;
  conflictCount?: number;
}

export function readGitHubLastSyncAt(projectId: string): number | null {
  try {
    const value = localStorageAdapter.readNumber(`${GITHUB_LAST_SYNC_STORAGE_PREFIX}${projectId}`);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function readGitHubProjectProblem(projectId: ClowderProjectId): GitHubProjectProblemRecord | null {
  try {
    const raw = localStorageAdapter.read<unknown>(clowderProjectLocalStorageKey(projectId, 'github_problem_v1'));
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    const reason = typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : 'unknown';
    const message = typeof rec.message === 'string' ? rec.message : '';
    const at = typeof rec.at === 'number' && Number.isFinite(rec.at) ? rec.at : 0;
    const conflictCount = typeof rec.conflictCount === 'number' && Number.isFinite(rec.conflictCount)
      ? rec.conflictCount
      : undefined;
    return {
      reason,
      message,
      at,
      ...(conflictCount !== undefined ? { conflictCount } : {}),
    };
  } catch {
    return null;
  }
}

export function noteGitHubProjectProblem(
  projectId: ClowderProjectId,
  problem: GitHubProjectProblemRecord | null,
): void {
  try {
    const key = clowderProjectLocalStorageKey(projectId, 'github_problem_v1');
    if (!problem) {
      localStorageAdapter.remove(key);
      return;
    }
    localStorageAdapter.write(key, problem);
  } catch {
    // Non-browser environment or storage full; ignore
  }
}

export function findLocalGitHubProjectRecord(projectId: string): GitHubProjectRecord | null {
  try {
    const registry = readLocalClowderProjectsRegistry();
    const entry = findClowderProjectEntry(registry, projectId);
    return entry?.status === 'github_repo' ? entry.project : null;
  } catch {
    return null;
  }
}

function persistGitHubProjectUpdate(updated: GitHubProjectRecord): void {
  try {
    const storagePort: ClowderProjectsStoragePort = {
      readString: (key) => localStorageAdapter.readString(key),
      writeString: (key, value) => localStorageAdapter.writeString(key, value),
    };
    const read = readClowderProjectsRegistry(storagePort);
    if (read.status !== 'ok') return;
    let next = read.registry;
    let changed = false;
    const withRole = withClowderGitHubProjectRole(next, updated.id, updated.role);
    if (withRole) {
      next = withRole;
      changed = true;
    }
    const withKv = withClowderGitHubProjectKeyVersion(next, updated.id, updated.keyVersion);
    if (withKv) {
      next = withKv;
      changed = true;
    }
    const withName = withClowderProjectName(next, updated.id, updated.name);
    if (withName) {
      next = withName;
      changed = true;
    }
    if (changed) {
      writeClowderProjectsRegistry(storagePort, next);
    }
  } catch {
    // Best-effort registry metadata sync
  }
}

function emptyScopedGitHubPayload(): GitHubSyncVaultPayload {
  return {
    hosts: [],
    keys: [],
    identities: [],
    proxyProfiles: [],
    snippets: [],
    customGroups: [],
    snippetPackages: [],
    groupConfigs: [],
  };
}

function localDataToPersonalGitHubPayload(
  localData: TeamSyncLocalData,
  categories: ProjectSyncCategories,
): GitHubSyncVaultPayload {
  const sftpEnabled = isSyncCategoryEnabled(categories, 'sftpBookmarks');
  const hosts = sftpEnabled
    ? (localData.hosts ?? [])
    : (localData.hosts ?? []).map(stripHostSftpBookmarks);
  let settings = localData.settings;
  if (!sftpEnabled && settings && 'sftpGlobalBookmarks' in settings) {
    const { sftpGlobalBookmarks: _dropped, ...restSettings } = settings;
    settings = restSettings;
  }
  return {
    hosts,
    keys: localData.keys ?? [],
    identities: localData.identities ?? [],
    proxyProfiles: localData.proxyProfiles ?? [],
    snippets: localData.snippets ?? [],
    customGroups: localData.customGroups ?? [],
    snippetPackages: localData.snippetPackages ?? [],
    groupConfigs: localData.groupConfigs ?? [],
    ...(localData.notes ? { notes: localData.notes } : {}),
    ...(localData.noteGroups ? { noteGroups: localData.noteGroups } : {}),
    ...(localData.portForwardingRules ? { portForwardingRules: localData.portForwardingRules } : {}),
    ...(localData.knownHosts ? { knownHosts: localData.knownHosts } : {}),
    ...(sftpEnabled && localData.sftpBookmarks ? { sftpBookmarks: localData.sftpBookmarks } : {}),
    ...(localData.aiRules ? { aiRules: localData.aiRules } : {}),
    ...(settings ? { settings } : {}),
  };
}

function personalGitHubPayloadToApplyResult(
  localData: TeamSyncLocalData,
  merged: GitHubSyncVaultPayload,
  categories: ProjectSyncCategories,
): TeamSyncApplyResult {
  const hosts = categories.hosts
    ? (categories.sftpBookmarks
      ? (merged.hosts ?? [])
      : preserveHostSftpBookmarks(merged.hosts ?? [], localData.hosts))
    : [...(localData.hosts ?? [])];
  let mergedAiRules: ProjectAIRules | undefined;
  if (categories.aiRules) {
    const rawAi = merged.aiRules ?? merged.settings?.ai;
    if (rawAi !== undefined) {
      const clean = sanitizeProjectAiRules(rawAi);
      mergedAiRules = {
        ...(clean.commandBlocklist !== undefined ? { commandBlocklist: clean.commandBlocklist } : {}),
        ...(clean.quickMessages !== undefined ? { quickMessages: clean.quickMessages as unknown as ProjectAIRules['quickMessages'] } : {}),
        ...(clean.hostPermissions !== undefined ? { hostPermissions: clean.hostPermissions as unknown as ProjectAIRules['hostPermissions'] } : {}),
      };
    }
  }
  return {
    hosts,
    keys: categories.credentials ? (merged.keys ?? []) : [...(localData.keys ?? [])],
    identities: categories.credentials ? (merged.identities ?? []) : [...(localData.identities ?? [])],
    proxyProfiles: categories.credentials ? (merged.proxyProfiles ?? []) : [...(localData.proxyProfiles ?? [])],
    snippets: categories.snippets ? (merged.snippets ?? []) : [...(localData.snippets ?? [])],
    customGroups: categories.hosts ? (merged.customGroups ?? []) : [...(localData.customGroups ?? [])],
    snippetPackages: categories.snippets ? (merged.snippetPackages ?? []) : [...(localData.snippetPackages ?? [])],
    groupConfigs: categories.hosts ? (merged.groupConfigs ?? []) : [...(localData.groupConfigs ?? [])],
    ...(categories.notes && merged.notes !== undefined ? { notes: merged.notes } : {}),
    ...(categories.notes && merged.noteGroups !== undefined ? { noteGroups: merged.noteGroups } : {}),
    ...(categories.portForwarding && merged.portForwardingRules !== undefined
      ? { portForwardingRules: merged.portForwardingRules }
      : {}),
    ...(categories.knownHosts && merged.knownHosts !== undefined ? { knownHosts: merged.knownHosts } : {}),
    ...(categories.sftpBookmarks && merged.sftpBookmarks !== undefined ? { sftpBookmarks: merged.sftpBookmarks } : {}),
    ...(categories.aiRules && mergedAiRules !== undefined ? { aiRules: mergedAiRules } : {}),
  };
}

function inferGitHubTeamGroupPath(merged: GitHubSyncVaultPayload, fallbackProjectName?: string): string | null {
  const explicit = normalizeTeamGroupPath(merged.teamGroupPath);
  if (explicit) return explicit;
  for (const host of merged.hosts ?? []) {
    const candidate = normalizeTeamGroupPath(host.group);
    if (candidate) return candidate.split('/')[0] || candidate;
  }
  for (const group of merged.customGroups ?? []) {
    const candidate = normalizeTeamGroupPath(group);
    if (candidate) return candidate.split('/')[0] || candidate;
  }
  for (const cfg of merged.groupConfigs ?? []) {
    const candidate = normalizeTeamGroupPath(cfg.path);
    if (candidate) return candidate.split('/')[0] || candidate;
  }
  const fromName = normalizeTeamGroupPath(fallbackProjectName);
  return fromName || null;
}

function upsertByIdPreservingLocal<T extends { id: string }>(local: readonly T[], incoming: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const item of incoming) {
    if (item?.id) byId.set(item.id, item);
  }
  const emitted = new Set<string>();
  const out: T[] = [];
  for (const item of local) {
    const replacement = byId.get(item.id);
    if (replacement) {
      if (!emitted.has(item.id)) {
        out.push(replacement);
        emitted.add(item.id);
      }
    } else {
      out.push(item);
    }
  }
  for (const [id, item] of byId) {
    if (!emitted.has(id)) out.push(item);
  }
  return out;
}

function mergeUnscopedGitHubFallback(
  localData: TeamSyncLocalData,
  merged: GitHubSyncVaultPayload,
  categories: ProjectSyncCategories,
): TeamSyncApplyResult {
  return {
    hosts: categories.hosts ? upsertByIdPreservingLocal(localData.hosts ?? [], merged.hosts ?? []) : [...(localData.hosts ?? [])],
    keys: categories.credentials ? upsertByIdPreservingLocal(localData.keys ?? [], merged.keys ?? []) : [...(localData.keys ?? [])],
    identities: categories.credentials
      ? upsertByIdPreservingLocal(localData.identities ?? [], merged.identities ?? [])
      : [...(localData.identities ?? [])],
    proxyProfiles: categories.credentials
      ? upsertByIdPreservingLocal(localData.proxyProfiles ?? [], merged.proxyProfiles ?? [])
      : [...(localData.proxyProfiles ?? [])],
    snippets: categories.snippets
      ? upsertByIdPreservingLocal(localData.snippets ?? [], merged.snippets ?? [])
      : [...(localData.snippets ?? [])],
    customGroups: categories.hosts
      ? [...new Set([...(localData.customGroups ?? []), ...(merged.customGroups ?? [])])]
      : [...(localData.customGroups ?? [])],
    snippetPackages: categories.snippets
      ? [...new Set([...(localData.snippetPackages ?? []), ...(merged.snippetPackages ?? [])])]
      : [...(localData.snippetPackages ?? [])],
    groupConfigs: [...(localData.groupConfigs ?? [])],
  };
}

function readOtherProjectGroupPaths(projectId: ClowderProjectId): string[] {
  try {
    return readProjectSpaces()
      .filter((space) => space.id !== projectId && Boolean(space.groupPath))
      .map((space) => space.groupPath);
  } catch {
    return [];
  }
}

function buildOutgoingGitHubWindowPayload(
  project: GitHubProjectRecord,
  localData: TeamSyncLocalData,
  categories: ProjectSyncCategories,
  localGroupPath: string | null,
  otherGroupPaths: readonly string[],
): GitHubSyncVaultPayload {
  if (project.isPersonal) {
    return localDataToPersonalGitHubPayload(localData, categories);
  }
  if (!localGroupPath) {
    return emptyScopedGitHubPayload();
  }
  return buildTeamPayload(localData, localGroupPath, {
    syncCategories: categories,
    projectId: project.id,
    otherGroupPaths,
  });
}

function convertMergedGitHubWindowPayload(input: {
  project: GitHubProjectRecord;
  latestLocalData: TeamSyncLocalData;
  merged: GitHubSyncVaultPayload;
  categories: ProjectSyncCategories;
  localGroupPath: string | null;
  otherGroupPaths: readonly string[];
  adoptGroupPath?: (groupPath: string) => void;
}): TeamSyncApplyResult {
  const { project, latestLocalData, merged, categories, localGroupPath, otherGroupPaths, adoptGroupPath } = input;
  if (project.isPersonal) {
    return personalGitHubPayloadToApplyResult(latestLocalData, merged, categories);
  }
  const effectiveGroupPath = localGroupPath || inferGitHubTeamGroupPath(merged, project.name);
  if (!localGroupPath && effectiveGroupPath && adoptGroupPath) {
    const collides = otherGroupPaths.some(
      (other) => isPathInTeamScope(effectiveGroupPath, other) || isPathInTeamScope(other, effectiveGroupPath),
    );
    if (!collides) {
      adoptGroupPath(effectiveGroupPath);
    }
  }
  if (!effectiveGroupPath) {
    return mergeUnscopedGitHubFallback(latestLocalData, merged, categories);
  }
  const remoteAsSyncPayload = {
    ...merged,
    syncedAt: merged.syncedAt ?? Date.now(),
    teamGroupPath: effectiveGroupPath,
  } as SyncPayload & { teamGroupPath: string };
  return applyTeamPayload(latestLocalData, remoteAsSyncPayload, effectiveGroupPath, {
    syncCategories: categories,
    otherGroupPaths,
  });
}

export interface WindowGitHubProjectSyncOptions {
  trigger: TeamSyncTrigger;
  getLocalData: () => TeamSyncLocalData;
  applyResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => Promise<void> | void;
  isLocalDataBehind?: () => boolean;
  overrideShrink?: boolean;
  manager?: GitHubRepoManager;
  project?: GitHubProjectRecord;
}

export interface WindowGitHubProjectSyncOutput {
  runResult: TeamSyncRunResult;
  syncResult?: GitHubSyncRoundResult;
}

/**
 * Run one GitHub Private Repo sync round in a renderer window (main window
 * auto-sync / cat button, or Settings -> Projects -> Sync Now), scoping team
 * payloads strictly to the project's group (or full personal vault when
 * `isPersonal === true`), applying merged changes safely, persisting metadata
 * updates, and updating `github_problem_v1`.
 */
export async function runWindowGitHubProjectSync(
  projectId: ClowderProjectId,
  options: WindowGitHubProjectSyncOptions,
): Promise<WindowGitHubProjectSyncOutput> {
  const project = options.project ?? findLocalGitHubProjectRecord(projectId);
  if (!project) {
    clearGitHubProjectMemoryState(projectId);
    throw new GitHubRepoClientError('not_found', `GitHub project ${projectId} was not found in the registry`);
  }
  if (options.isLocalDataBehind?.()) {
    return { runResult: { status: 'skipped', reason: 'staleData' } };
  }

  const manager = options.manager ?? getGitHubRepoManager();
  const categories = normalizeProjectSyncCategories(project.syncCategories, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);
  const baseLocalData = options.getLocalData();
  const otherGroupPaths = project.isPersonal ? [] : readOtherProjectGroupPaths(project.id);

  let localGroupPath: string | null = null;
  let adoptGroupPath: ((next: string) => void) | undefined;
  if (!project.isPersonal) {
    try {
      const channel = resolveLocalSyncVaultChannel(project.id);
      const teamState = projectTeamSyncStateFor(channel);
      localGroupPath = teamState.readConfig().groupPath;
      adoptGroupPath = (next: string) => {
        try {
          teamState.setGroupPath(next);
        } catch {
          // Best-effort group adoption
        }
      };
    } catch {
      localGroupPath = null;
    }
  }

  const localPayload = buildOutgoingGitHubWindowPayload(
    project,
    baseLocalData,
    categories,
    localGroupPath,
    otherGroupPaths,
  );

  const syncOpts: SyncGitHubProjectOptions = {
    localPayload,
    syncCategories: categories,
    ...(options.overrideShrink ? { overrideShrink: true } : {}),
    notifyCatButton: false,
    onProjectUpdated: (updated) => {
      persistGitHubProjectUpdate(updated);
    },
    applyPayload: async (merged) => {
      const latestLocalData = options.getLocalData();
      const applyValue = convertMergedGitHubWindowPayload({
        project,
        latestLocalData,
        merged,
        categories,
        localGroupPath,
        otherGroupPaths,
        adoptGroupPath,
      });
      await options.applyResult(applyValue, {
        backupScope: project.id,
        basedOn: baseLocalData,
      });
    },
  };

  try {
    const syncResult = project.isPersonal
      ? await manager.syncPersonalGitHubVault(project, syncOpts)
      : await manager.syncGitHubProject(project, syncOpts);

    const outcome = toTeamSyncButtonOutcome(syncResult);
    if (outcome.phase === 'error') {
      const reason = outcome.reason ?? 'sync_issue';
      const message = syncResult.shrinkBlocked
        ? 'Sync paused to protect against an unexpectedly large deletion.'
        : `${syncResult.conflicts.length} sync conflict(s) require attention.`;
      noteGitHubProjectProblem(project.id, {
        reason,
        message,
        at: Date.now(),
        ...(syncResult.conflicts.length > 0 ? { conflictCount: syncResult.conflicts.length } : {}),
      });
      return {
        runResult: { status: 'skipped', reason: reason as TeamSyncSkipReason },
        syncResult,
      };
    }

    noteGitHubProjectProblem(project.id, null);
    const pushedCount = syncResult.stats.pushedItems + syncResult.stats.pushedTombstones;
    const runResult: TeamSyncRunResult = syncResult.appliedLocally
      ? { status: 'pulled' }
      : pushedCount > 0
        ? { status: 'pushed' }
        : { status: 'unchanged' };
    return { runResult, syncResult };
  } catch (error) {
    const reason = isGitHubRepoClientError(error) ? error.code : 'unknown';
    const message = error instanceof Error ? error.message : String(error);
    noteGitHubProjectProblem(project.id, {
      reason,
      message,
      at: Date.now(),
    });
    throw error;
  }
}

export interface WindowGitHubProjectRestoreOptions {
  commitSha: string;
  itemIds?: readonly string[];
  getLocalData: () => TeamSyncLocalData;
  applyResult: (result: TeamSyncApplyResult, context?: TeamSyncApplyContext) => Promise<void> | void;
  manager?: GitHubRepoManager;
  project?: GitHubProjectRecord;
}

/**
 * Restore a historical GitHub commit snapshot through `GitHubRepoManager.restoreRevision`,
 * pushing forward-only revisions and applying restored items back into the window's vault.
 */
export async function runWindowGitHubProjectRestore(
  projectId: ClowderProjectId,
  options: WindowGitHubProjectRestoreOptions,
): Promise<RestoreRevisionResult> {
  const project = options.project ?? findLocalGitHubProjectRecord(projectId);
  if (!project) {
    clearGitHubProjectMemoryState(projectId);
    throw new GitHubRepoClientError('not_found', `GitHub project ${projectId} was not found in the registry`);
  }

  const manager = options.manager ?? getGitHubRepoManager();
  const categories = normalizeProjectSyncCategories(project.syncCategories, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);
  const baseLocalData = options.getLocalData();
  const otherGroupPaths = project.isPersonal ? [] : readOtherProjectGroupPaths(project.id);

  let localGroupPath: string | null = null;
  let adoptGroupPath: ((next: string) => void) | undefined;
  if (!project.isPersonal) {
    try {
      const channel = resolveLocalSyncVaultChannel(project.id);
      const teamState = projectTeamSyncStateFor(channel);
      localGroupPath = teamState.readConfig().groupPath;
      adoptGroupPath = (next: string) => {
        try {
          teamState.setGroupPath(next);
        } catch {
          // Best-effort group adoption
        }
      };
    } catch {
      localGroupPath = null;
    }
  }

  const localPayload = buildOutgoingGitHubWindowPayload(
    project,
    baseLocalData,
    categories,
    localGroupPath,
    otherGroupPaths,
  );

  const restored = await manager.restoreRevision(project, {
    commitSha: options.commitSha,
    ...(options.itemIds ? { itemIds: options.itemIds } : {}),
    syncCategories: categories,
    localPayload,
    applyPayload: async (merged) => {
      const latestLocalData = options.getLocalData();
      const applyValue = convertMergedGitHubWindowPayload({
        project,
        latestLocalData,
        merged,
        categories,
        localGroupPath,
        otherGroupPaths,
        adoptGroupPath,
      });
      await options.applyResult(applyValue, {
        backupScope: project.id,
        basedOn: baseLocalData,
      });
    },
  });

  noteGitHubProjectProblem(project.id, null);
  return restored;
}

let defaultManager: GitHubRepoManager | null = null;

export function getGitHubRepoManager(): GitHubRepoManager {
  if (!defaultManager) {
    defaultManager = new GitHubRepoManager();
  }
  return defaultManager;
}

export function setGitHubRepoManagerForTests(manager: GitHubRepoManager | null): void {
  defaultManager = manager;
}

export function clearGitHubProjectMemoryState(projectId: string, remoteProjectId?: string): void {
  const ids = new Set<string>([projectId]);
  if (remoteProjectId && remoteProjectId !== projectId) {
    ids.add(remoteProjectId);
  }
  for (const id of ids) {
    defaultManager?.clearProjectMemoryState(id);
    try {
      localStorageAdapter.remove(`${GITHUB_LAST_SYNC_STORAGE_PREFIX}${id}`);
      if (!isClowderProjectId(id)) {
        localStorageAdapter.remove(`${GITHUB_PERSONAL_MIRROR_KEY}:${id}`);
        localStorageAdapter.remove(`${GITHUB_PERSONAL_CONFLICTS_KEY}:${id}`);
      }
    } catch {
      // Non-browser environment; ignore storage cleanup errors
    }
  }
}

export { isGitHubRepoClientError };

export interface GitHubRepoBootstrapInput {
  bridge: NetcattyGitHubRepoBridge;
  target: GitHubRepoTarget;
  spaceId: ClowderProjectId;
  projectName: string;
  groupPath?: string | null;
  account: { login: string; name?: string };
  mode: 'team' | 'personal';
}

/**
 * Initialize project key and write initial `.clowder/meta.enc` (with valid `ownerSignPub`),
 * `.clowder/members.json`, and `.clowder/key_wraps/<login>.enc` to a freshly created or
 * uninitialized private GitHub repository.
 */
export async function bootstrapGitHubRepoVault(
  input: GitHubRepoBootstrapInput,
): Promise<{ keyVersion: number }> {
  if (typeof input.bridge.initProjectKey !== 'function') {
    return { keyVersion: 1 };
  }
  const adapter = new GitHubRepoAdapter(input.bridge);
  const now = Date.now();
  const login = normalizeGitHubLogin(input.account.login);
  const keyInit = await adapter.initProjectKey({
    target: input.target,
    githubLogin: input.account.login,
    displayName: input.account.name,
  });
  const deviceKeys = keyInit.memberRecord?.signPub && keyInit.memberRecord?.boxPub
    ? null
    : await adapter.getDevicePublicKeys().catch(() => null);
  const ownerSignPub = keyInit.memberRecord?.signPub || deviceKeys?.signPub || '';
  const ownerBoxPub = keyInit.memberRecord?.boxPub || deviceKeys?.boxPub || '';
  const syncCategories = { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES };
  const trimmedGroup = input.groupPath?.trim() || '';
  const meta: MetaPayload = {
    v: GITHUB_CRYPTO_VERSION,
    projectId: input.target.projectId,
    spaceId: input.spaceId,
    projectName: input.projectName,
    ...(trimmedGroup ? { groupPath: trimmedGroup } : {}),
    keyVersion: keyInit.keyVersion,
    syncCategories,
    owners: [{ githubLogin: login, signPub: ownerSignPub }],
    ...(ownerSignPub && ownerBoxPub
      ? {
          memberBindings: {
            [login]: {
              githubLogin: login,
              boxPub: ownerBoxPub,
              signPub: ownerSignPub,
              boundAt: now,
            },
          },
        }
      : {}),
    createdAt: now,
    updatedAt: now,
    updatedBy: login,
    mode: input.mode,
  };
  await adapter.writeMeta(input.target, meta, {
    updatedBy: login,
    updatedAt: now,
    message: input.mode === 'personal'
      ? 'clowder: initialize personal vault metadata'
      : `clowder: initialize project ${input.projectName}`,
  });
  const membersFile: GitHubMembersFile = {
    v: 1,
    projectId: input.target.projectId,
    keyVersion: keyInit.keyVersion,
    updatedAt: now,
    updatedBy: login,
    members: keyInit.memberRecord ? [keyInit.memberRecord] : [],
  };
  await adapter.writeMembersFile(input.target, membersFile, {
    message: input.mode === 'personal'
      ? 'clowder: initialize personal vault members'
      : 'clowder: initialize project members',
  });
  if (keyInit.keyWrap) {
    await adapter.writeKeyWrap(input.target, login, keyInit.keyWrap, {
      message: `clowder: initialize key wrap for ${login}`,
    });
  }
  return { keyVersion: keyInit.keyVersion };
}

export async function readGitHubRepoMetaForSetup(
  bridge: NetcattyGitHubRepoBridge,
  target: GitHubRepoTarget,
): Promise<{ meta: MetaPayload; keyVersion: number } | null> {
  const adapter = new GitHubRepoAdapter(bridge);
  const res = await adapter.readMeta(target, { verifyPin: true });
  if (!res) return null;
  return { meta: res.meta, keyVersion: res.keyVersion };
}

export async function upsertJoinedGitHubMemberRecord(
  bridge: NetcattyGitHubRepoBridge,
  target: GitHubRepoTarget,
  memberRecord: GitHubRepoMemberRecord,
  role: GitHubRole,
  keyVersion: number,
): Promise<void> {
  if (!canGitHubRoleWrite(role)) return;
  const adapter = new GitHubRepoAdapter(bridge);
  try {
    const existingMembers = await adapter.readMembersFile(target);
    const loginNorm = normalizeGitHubLogin(memberRecord.githubLogin);
    const nextMembers = (existingMembers?.file.members ?? []).filter(
      (entry) => normalizeGitHubLogin(entry.githubLogin) !== loginNorm,
    );
    nextMembers.push({ ...memberRecord, role });
    await adapter.writeMembersFile(
      target,
      {
        v: 1,
        projectId: target.projectId,
        keyVersion,
        updatedAt: Date.now(),
        updatedBy: loginNorm,
        members: nextMembers,
      },
      {
        ...(existingMembers?.sha ? { sha: existingMembers.sha } : {}),
        message: `clowder: register member ${loginNorm}`,
      },
    );
  } catch (memberErr) {
    if (
      !isGitHubRepoClientError(memberErr)
      || (memberErr.code !== 'conflict' && memberErr.code !== 'read_only_forbidden' && memberErr.code !== 'forbidden')
    ) {
      throw memberErr;
    }
  }
}

export function resetGitHubRepoManager(): void {
  defaultManager = null;
}

export default GitHubRepoManager;
