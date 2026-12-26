/**
 * Incremental E2E Sync Round for GitHub Private Repos (Clowder v2).
 *
 * Pure, dependency-injected sync engine supporting both team project repos
 * and the 1-click personal vault repo (`clowder-personal-vault`).
 *
 * Key guarantees:
 * 1. Incremental Git Tree diffing: compares `.clowder/` blob SHAs against the
 *    local sync cache and downloads ONLY changed `.enc` items and tombstones.
 * 2. Explicit tombstone deletion: a missing `.clowder/items/<id>.enc` without
 *    a matching `.clowder/tombstones/<id>.enc` NEVER silently deletes local data.
 *    An explicit tombstone deletes across members unless the item was modified
 *    locally since the agreed base (or newer), which surfaces a structured
 *    conflict prompt instead of wiping the local edit.
 * 3. Rule K field-level merge on CAS 409 SHA conflicts (and pull-time concurrent
 *    edits): non-overlapping field edits auto-merge and retry; same-field
 *    conflicts merge non-conflicting fields and surface `GitHubSyncConflict`
 *    records compatible with Clowder's `ItemFieldConflict` conflict UI.
 * 4. Strict role handling: `role === 'read'` (viewer) or an HTTP 403 write
 *    failure enters clean read-only sync mode — pulls updates cleanly, never
 *    loops retries, preserves local view, and reports blocked local writes.
 * 5. Category-aware sync (`ProjectSyncCategories`): disabled categories are
 *    neither pushed nor tombstoned on remote and never overwrite local state.
 * 6. Anti-rollback & Shrink Guard (rule С5): verifies `meta.keyVersion` pins
 *    and revision monotonicity before applying, and guards bulk tombstones.
 */

import { type ClowderProjectId } from '../../../domain/clowderProjects';
import { mergeItemFields, type ItemFieldConflict } from '../../../domain/clowderServer/ruleK';
import {
  canGitHubRoleWrite,
  categoryForGitHubItemKind,
  encodeBase64Url,
  GITHUB_CRYPTO_VERSION,
  githubItemPath,
  githubTombstonePath,
  isValidGitHubItemId,
  type GitHubItemKind,
  type GitHubRole,
  type ItemPlaintext,
  type MetaPayload,
  type TombstonePlaintext,
} from '../../../domain/githubRepoContract';
import {
  preserveHostSftpBookmarks,
  stripHostSftpBookmarks,
  type ProjectAIRules,
} from '../../../domain/projectCategories';
import {
  canEmitDeletionForCategory,
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  isSyncCategoryEnabled,
  normalizeProjectSyncCategories,
  sanitizeProjectAiRules,
  type ProjectAiRulesSlice,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
  type ProjectSyncCategoryKey,
} from '../../../domain/projectSyncScope';
import {
  retainLocalHostLastConnectedAt,
  sanitizeHostsForSync,
  type SyncPayload,
} from '../../../domain/sync';
import type { ShrinkFinding } from '../../../domain/syncGuards';
import { normalizeTeamGroupPath } from '../../../domain/teamSync';
import {
  GitHubRepoAdapter,
  GitHubRepoClientError,
  isGitHubRepoClientError,
  type GitHubClowderTreeIndex,
  type GitHubRepoMode,
  type GitHubRepoTarget,
} from '../../../infrastructure/services/adapters/GitHubRepoAdapter';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Rule С5 shrink thresholds (mirrors serverProjectManager.ts). */
export const GITHUB_SHRINK_LIMIT = 10;
export const GITHUB_SHRINK_RATIO_FLOOR = 3;

/** Bounded retry attempts on CAS 409 SHA conflicts. */
export const GITHUB_MAX_CAS_RETRIES = 2;

export const GITHUB_SYNC_CACHE_VERSION = 1 as const;

export const SNIPPET_PACKAGES_ENTITY_ID = '__snippetPackages__' as const;
export const PERSONAL_SETTINGS_ENTITY_ID = '__personalSettings__' as const;
export const PATHS_ENTITY_ID = 'paths' as const;
export const NOTE_GROUPS_ENTITY_ID = 'noteGroups' as const;
export const AI_RULES_ENTITY_ID = 'aiRules' as const;

const CREDENTIAL_ITEM_KINDS = new Set<GitHubItemKind>(['keys', 'identities', 'proxyProfiles']);

function isSingletonLogicalItem(kind: GitHubItemKind, entityId: string): boolean {
  return (
    kind === 'paths'
    || kind === 'noteGroups'
    || kind === 'aiRules'
    || (kind === 'snippets' && entityId === SNIPPET_PACKAGES_ENTITY_ID)
  );
}

// ---------------------------------------------------------------------------
// Path-safe item ID encoding (strictly <= 128 chars, matches GITHUB_ITEM_ID_PATTERN)
// ---------------------------------------------------------------------------

const SIMPLE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
const utf8Encoder = new TextEncoder();

function shortDeterministicHash(text: string): string {
  // Deterministic 64-bit splitmix/FNV-style hex fingerprint (pure, zero Node crypto dep).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/**
 * Deterministic, cross-OS path-safe item id (`<= 128` chars) for
 * `.clowder/items/<itemId>.enc` and `.clowder/tombstones/<itemId>.enc`.
 */
export function encodeGitHubItemId(kind: GitHubItemKind, entityId: string): string {
  let candidate: string;
  if (SIMPLE_KEY_PATTERN.test(entityId) && !entityId.startsWith('b64_') && !entityId.startsWith('h64_')) {
    candidate = `${kind}__${entityId}`;
  } else {
    const encoded = encodeBase64Url(utf8Encoder.encode(entityId));
    candidate = `${kind}__b64_${encoded}`;
    if (candidate.length > 128) {
      candidate = `${kind}__h64_${shortDeterministicHash(`${kind}:${entityId}`)}`;
    }
  }
  if (!isValidGitHubItemId(candidate)) {
    candidate = `${kind}__h64_${shortDeterministicHash(`${kind}:${entityId}`)}`;
  }
  return candidate;
}

// ---------------------------------------------------------------------------
// Local sync cache (persisted mirror of remote blob SHAs & agreed base)
// ---------------------------------------------------------------------------

export interface CachedGitHubRemoteItem {
  itemId: string;
  kind: GitHubItemKind;
  entityId: string;
  category: ProjectSyncCategoryKey;
  blobSha: string;
  revision: number;
  keyVersion: number;
  updatedAt: number;
  updatedBy: string;
  data: unknown;
}

export interface CachedGitHubRemoteTombstone {
  itemId: string;
  kind: GitHubItemKind;
  entityId: string;
  category: ProjectSyncCategoryKey;
  blobSha: string;
  deletedRevision: number;
  deletedAt: number;
  deletedBy: string;
  deletedHash?: string;
}

export interface CachedGitHubAgreedItem {
  itemId: string;
  kind: GitHubItemKind;
  entityId: string;
  category: ProjectSyncCategoryKey;
  revision: number;
  updatedAt: number;
  data: unknown;
}

export interface GitHubRepoSyncCache {
  v: typeof GITHUB_SYNC_CACHE_VERSION;
  projectId: string;
  owner: string;
  repo: string;
  branch: string;
  commitSha: string;
  treeSha: string;
  keyVersion: number;
  metaSha: string | null;
  meta: MetaPayload | null;
  /** Last known remote blobs indexed by itemId (avoids re-downloading unchanged SHAs). */
  remoteItems: Record<string, CachedGitHubRemoteItem>;
  remoteTombstones: Record<string, CachedGitHubRemoteTombstone>;
  /** Last agreed state applied to this device for enabled categories (3-way merge base). */
  agreedItems: Record<string, CachedGitHubAgreedItem>;
  /** Tombstone revisions already applied to this device. */
  appliedTombstones: Record<string, number>;
}

export function emptyGitHubRepoSyncCache(target: GitHubRepoTarget): GitHubRepoSyncCache {
  return {
    v: GITHUB_SYNC_CACHE_VERSION,
    projectId: target.projectId,
    owner: target.owner,
    repo: target.repo,
    branch: target.branch,
    commitSha: '',
    treeSha: '',
    keyVersion: 0,
    metaSha: null,
    meta: null,
    remoteItems: {},
    remoteTombstones: {},
    agreedItems: {},
    appliedTombstones: {},
  };
}

export function normalizeGitHubRepoSyncCache(value: unknown, target: GitHubRepoTarget): GitHubRepoSyncCache | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<GitHubRepoSyncCache>;
  if (
    raw.v !== GITHUB_SYNC_CACHE_VERSION
    || typeof raw.projectId !== 'string'
    || !Number.isSafeInteger(raw.keyVersion)
    || !raw.remoteItems || typeof raw.remoteItems !== 'object'
    || !raw.remoteTombstones || typeof raw.remoteTombstones !== 'object'
    || !raw.agreedItems || typeof raw.agreedItems !== 'object'
    || !raw.appliedTombstones || typeof raw.appliedTombstones !== 'object'
  ) {
    return null;
  }
  return {
    v: GITHUB_SYNC_CACHE_VERSION,
    projectId: raw.projectId || target.projectId,
    owner: typeof raw.owner === 'string' ? raw.owner : target.owner,
    repo: typeof raw.repo === 'string' ? raw.repo : target.repo,
    branch: typeof raw.branch === 'string' ? raw.branch : target.branch,
    commitSha: typeof raw.commitSha === 'string' ? raw.commitSha : '',
    treeSha: typeof raw.treeSha === 'string' ? raw.treeSha : '',
    keyVersion: raw.keyVersion ?? 0,
    metaSha: typeof raw.metaSha === 'string' ? raw.metaSha : null,
    meta: raw.meta ?? null,
    remoteItems: raw.remoteItems,
    remoteTombstones: raw.remoteTombstones,
    agreedItems: raw.agreedItems,
    appliedTombstones: raw.appliedTombstones,
  };
}

export interface GitHubSyncCacheStore {
  read(): Promise<GitHubRepoSyncCache | null>;
  write(cache: GitHubRepoSyncCache): Promise<void>;
}

// ---------------------------------------------------------------------------
// Structured conflicts (compatible with Clowder's Rule K ItemFieldConflict UI)
// ---------------------------------------------------------------------------

export type GitHubSyncConflictType = 'field-conflict' | 'remote-delete-local-edit';

export interface GitHubSyncConflict extends ItemFieldConflict {
  itemId: string;
  category: ProjectSyncCategoryKey;
  conflictType: GitHubSyncConflictType;
  remoteSha?: string;
  remoteRevision?: number;
  remoteTombstone?: CachedGitHubRemoteTombstone;
  detectedAt: number;
}

// ---------------------------------------------------------------------------
// Extended payload shape
// ---------------------------------------------------------------------------

export interface GitHubSyncVaultPayload extends Partial<SyncPayload> {
  hosts?: SyncPayload['hosts'];
  keys?: SyncPayload['keys'];
  identities?: SyncPayload['identities'];
  proxyProfiles?: SyncPayload['proxyProfiles'];
  snippets?: SyncPayload['snippets'];
  customGroups?: string[];
  snippetPackages?: string[];
  groupConfigs?: SyncPayload['groupConfigs'];
  notes?: SyncPayload['notes'];
  noteGroups?: string[];
  portForwardingRules?: SyncPayload['portForwardingRules'];
  knownHosts?: SyncPayload['knownHosts'];
  sftpBookmarks?: NonNullable<NonNullable<SyncPayload['settings']>['sftpGlobalBookmarks']>;
  aiRules?: ProjectAIRules | ProjectAiRulesSlice;
  teamGroupPath?: string;
  settings?: SyncPayload['settings'];
}

export interface GitHubExplicitRemoval {
  kind: GitHubItemKind;
  entityId: string;
  hash?: string;
}

// ---------------------------------------------------------------------------
// Round options & result types
// ---------------------------------------------------------------------------

export interface GitHubSyncRoundStats {
  downloadedItems: number;
  downloadedTombstones: number;
  skippedUnchangedBlobs: number;
  pushedItems: number;
  pushedTombstones: number;
  casRetries: number;
  autoMergedItems: number;
  conflictsDetected: number;
  missingWithoutTombstone: number;
}

export type GitHubSyncRoundStatus =
  | 'pulled'
  | 'pushed'
  | 'merged'
  | 'unchanged'
  | 'read_only'
  | 'shrink_blocked';

export interface GitHubSyncRoundResult {
  status: GitHubSyncRoundStatus;
  readOnly: boolean;
  role: GitHubRole;
  roleDowngraded: boolean;
  keyVersion: number;
  blockedLocalChangesCount: number;
  mergedPayload: GitHubSyncVaultPayload;
  appliedLocally: boolean;
  conflicts: GitHubSyncConflict[];
  shrinkBlocked: boolean;
  finding?: Extract<ShrinkFinding, { suspicious: true }>;
  meta: MetaPayload | null;
  stats: GitHubSyncRoundStats;
}

export interface RunGitHubRepoSyncRoundOptions {
  adapter: GitHubRepoAdapter;
  target: GitHubRepoTarget;
  store: GitHubSyncCacheStore;
  /** Local vault / project slice before this round. */
  localPayload: GitHubSyncVaultPayload;
  /** User-selectable categories (disabled categories are never pushed or tombstoned). */
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  /** Role known locally before the round (refreshed from repo info when `fetchRole !== false`). */
  role?: GitHubRole;
  /** Whether to refresh role via `adapter.getRepoInfo` at round start (default: true). */
  fetchRole?: boolean;
  /** Current GitHub login for commit/item attribution. */
  actorLogin: string;
  /** Project name used when initializing `.clowder/meta.enc` on a brand new repo. */
  projectName?: string;
  /** Space id written to `.clowder/meta.enc` when initializing. */
  spaceId?: ClowderProjectId;
  /** Owner Ed25519 signPub when initializing `.clowder/meta.enc` on a brand new repo. */
  ownerSignPub?: string;
  /** Explicit removal journal (if provided, credentials only tombstone when listed here). */
  explicitRemovals?: readonly GitHubExplicitRemoval[];
  /** Optional per-item local modification timestamps (`itemId -> ms`) for delete-vs-edit checks. */
  localModifiedAt?: Readonly<Record<string, number>>;
  /** Persist Rule K conflicts BEFORE local apply (DL-5). */
  keepConflicts?: (conflicts: GitHubSyncConflict[]) => Promise<void> | void;
  /** Apply pulled / merged payload to local vault. */
  applyPayload?: (payload: GitHubSyncVaultPayload) => Promise<void> | void;
  /** Notify caller when GitHub reports a role change (e.g. downgraded to viewer). */
  noteRole?: (role: GitHubRole) => void;
  /** Notify caller when sync finishes cleanly. */
  noteSynced?: (at: number) => void;
  /** Override C5 shrink guard (explicit user confirmation). */
  overrideShrink?: boolean;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Canonical equality & AI rules sanitization
// ---------------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalize(v);
    }
    return out;
  }
  return value;
}

export function sameGitHubItemData(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

export function extractSanitizedAiRules(
  ai: unknown,
): ProjectAiRulesSlice | null {
  const clean = sanitizeProjectAiRules(ai);
  const commandBlocklist = clean.commandBlocklist ? [...new Set(clean.commandBlocklist)].sort() : [];
  const quickMessages = clean.quickMessages ?? [];
  const hostPermissions = clean.hostPermissions ?? [];
  if (commandBlocklist.length === 0 && quickMessages.length === 0 && hostPermissions.length === 0) {
    return null;
  }
  return { commandBlocklist, quickMessages, hostPermissions };
}

function sanitizePersonalSettingsForSync(settings: SyncPayload['settings'] | undefined): Record<string, unknown> | null {
  if (!settings || typeof settings !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (key === 'ai' || key === 'sftpGlobalBookmarks' || value === undefined) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

const sortedUniqueStrings = (list: readonly string[] | undefined): string[] =>
  [...new Set((list ?? []).filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))].sort();

const sortedUniqueNormalizedPaths = (list: readonly string[] | undefined): string[] =>
  [...new Set((list ?? []).map((entry) => normalizeTeamGroupPath(entry)).filter(Boolean))].sort();

// ---------------------------------------------------------------------------
// Payload <-> per-item conversion
// ---------------------------------------------------------------------------

export interface LogicalGitHubItem {
  itemId: string;
  kind: GitHubItemKind;
  entityId: string;
  category: ProjectSyncCategoryKey;
  data: unknown;
}

export function extractGitHubSyncItems(
  payload: GitHubSyncVaultPayload,
  mode: GitHubRepoMode,
  categories?: ProjectSyncCategories,
): Map<string, LogicalGitHubItem> {
  const out = new Map<string, LogicalGitHubItem>();
  const add = (kind: GitHubItemKind, entityId: string, data: unknown) => {
    const itemId = encodeGitHubItemId(kind, entityId);
    out.set(itemId, {
      itemId,
      kind,
      entityId,
      category: categoryForGitHubItemKind(kind),
      data,
    });
  };

  const stripInlineSftpBookmarks = Boolean(categories && !isSyncCategoryEnabled(categories, 'sftpBookmarks'));
  for (const host of sanitizeHostsForSync(payload.hosts) ?? []) {
    if (typeof host?.id === 'string' && host.id) {
      add('hosts', host.id, stripInlineSftpBookmarks ? stripHostSftpBookmarks(host) : host);
    }
  }
  for (const config of payload.groupConfigs ?? []) {
    const path = normalizeTeamGroupPath(config?.path);
    if (path) add('groupConfigs', path, { ...config, path });
  }
  const teamGroupPath = normalizeTeamGroupPath(payload.teamGroupPath);
  const customGroups = sortedUniqueNormalizedPaths(payload.customGroups);
  if (teamGroupPath || customGroups.length > 0) {
    add('paths', PATHS_ENTITY_ID, { teamGroupPath, customGroups });
  }

  for (const keyItem of payload.keys ?? []) {
    if (typeof keyItem?.id === 'string' && keyItem.id) add('keys', keyItem.id, keyItem);
  }
  for (const identity of payload.identities ?? []) {
    if (typeof identity?.id === 'string' && identity.id) add('identities', identity.id, identity);
  }
  for (const proxy of payload.proxyProfiles ?? []) {
    if (typeof proxy?.id === 'string' && proxy.id) add('proxyProfiles', proxy.id, proxy);
  }

  for (const snippet of payload.snippets ?? []) {
    if (typeof snippet?.id === 'string' && snippet.id) add('snippets', snippet.id, snippet);
  }
  const snippetPackages = sortedUniqueNormalizedPaths(payload.snippetPackages);
  if (snippetPackages.length > 0) {
    add('snippets', SNIPPET_PACKAGES_ENTITY_ID, { packages: snippetPackages });
  }

  for (const note of payload.notes ?? []) {
    if (typeof note?.id === 'string' && note.id) add('notes', note.id, note);
  }
  const noteGroups = sortedUniqueStrings(payload.noteGroups);
  if (noteGroups.length > 0) {
    add('noteGroups', NOTE_GROUPS_ENTITY_ID, { groups: noteGroups });
  }

  for (const rule of payload.portForwardingRules ?? []) {
    if (typeof rule?.id === 'string' && rule.id) add('portForwardingRules', rule.id, rule);
  }

  for (const kh of payload.knownHosts ?? []) {
    if (typeof kh?.id === 'string' && kh.id) add('knownHosts', kh.id, kh);
  }

  const bookmarks = payload.sftpBookmarks ?? payload.settings?.sftpGlobalBookmarks ?? [];
  for (const bm of bookmarks) {
    if (typeof bm?.id === 'string' && bm.id) add('sftpBookmarks', bm.id, bm);
  }

  const aiRules = extractSanitizedAiRules(payload.aiRules ?? payload.settings?.ai);
  if (aiRules) {
    add('aiRules', AI_RULES_ENTITY_ID, aiRules);
  }

  if (mode === 'personal') {
    const personalSettings = sanitizePersonalSettingsForSync(payload.settings);
    if (personalSettings) {
      add('paths', PERSONAL_SETTINGS_ENTITY_ID, personalSettings);
    }
  }

  return out;
}

/**
 * Reconstruct the local vault payload after merging ONLY enabled categories.
 * Any disabled category stays untouched from `localPayload`.
 */
export function buildMergedGitHubPayload(
  localPayload: GitHubSyncVaultPayload,
  effectiveItems: ReadonlyMap<string, LogicalGitHubItem>,
  categories: ProjectSyncCategories,
  mode: GitHubRepoMode,
  syncedAt: number,
): GitHubSyncVaultPayload {
  const byKind = <T>(kind: GitHubItemKind, excludeEntityId?: string): T[] => {
    const res: T[] = [];
    for (const item of effectiveItems.values()) {
      if (item.kind === kind && item.entityId !== excludeEntityId && item.data !== undefined) {
        res.push(item.data as T);
      }
    }
    return res;
  };
  const byKindAndEntity = <T>(kind: GitHubItemKind, entityId: string): T | undefined => {
    for (const item of effectiveItems.values()) {
      if (item.kind === kind && item.entityId === entityId) return item.data as T;
    }
    return undefined;
  };

  const next: GitHubSyncVaultPayload = {
    ...localPayload,
    syncedAt,
  };

  // Hosts category (always enabled)
  const mergedHosts = byKind<NonNullable<SyncPayload['hosts']>[number]>('hosts');
  const hostsWithLastConnected = retainLocalHostLastConnectedAt(mergedHosts, localPayload.hosts) ?? mergedHosts;
  next.hosts = isSyncCategoryEnabled(categories, 'sftpBookmarks')
    ? hostsWithLastConnected
    : preserveHostSftpBookmarks(hostsWithLastConnected, localPayload.hosts);
  next.groupConfigs = byKind<NonNullable<SyncPayload['groupConfigs']>[number]>('groupConfigs');
  const paths = byKindAndEntity<{ teamGroupPath?: string; customGroups?: string[] }>('paths', PATHS_ENTITY_ID);
  if (paths) {
    if (typeof paths.teamGroupPath === 'string' && paths.teamGroupPath) {
      next.teamGroupPath = paths.teamGroupPath;
    }
    next.customGroups = Array.isArray(paths.customGroups) ? [...paths.customGroups] : [];
  } else {
    next.customGroups = localPayload.customGroups ? [...localPayload.customGroups] : [];
  }

  if (isSyncCategoryEnabled(categories, 'credentials')) {
    next.keys = byKind<NonNullable<SyncPayload['keys']>[number]>('keys');
    next.identities = byKind<NonNullable<SyncPayload['identities']>[number]>('identities');
    next.proxyProfiles = byKind<NonNullable<SyncPayload['proxyProfiles']>[number]>('proxyProfiles');
  }

  if (isSyncCategoryEnabled(categories, 'snippets')) {
    next.snippets = byKind<NonNullable<SyncPayload['snippets']>[number]>('snippets', SNIPPET_PACKAGES_ENTITY_ID);
    const pkgItem = byKindAndEntity<{ packages?: string[] }>('snippets', SNIPPET_PACKAGES_ENTITY_ID);
    next.snippetPackages = pkgItem?.packages ? [...pkgItem.packages] : [];
  }

  if (isSyncCategoryEnabled(categories, 'notes')) {
    next.notes = byKind<NonNullable<SyncPayload['notes']>[number]>('notes');
    const groupItem = byKindAndEntity<{ groups?: string[] }>('noteGroups', NOTE_GROUPS_ENTITY_ID);
    next.noteGroups = groupItem?.groups ? [...groupItem.groups] : [];
  }

  if (isSyncCategoryEnabled(categories, 'portForwarding')) {
    next.portForwardingRules = byKind<NonNullable<SyncPayload['portForwardingRules']>[number]>('portForwardingRules');
  }

  if (isSyncCategoryEnabled(categories, 'knownHosts')) {
    next.knownHosts = byKind<NonNullable<SyncPayload['knownHosts']>[number]>('knownHosts');
  }

  if (isSyncCategoryEnabled(categories, 'sftpBookmarks')) {
    const bookmarks = byKind<NonNullable<NonNullable<SyncPayload['settings']>['sftpGlobalBookmarks']>[number]>('sftpBookmarks');
    if (localPayload.sftpBookmarks !== undefined || mode === 'team') {
      next.sftpBookmarks = bookmarks;
    }
    if (localPayload.settings?.sftpGlobalBookmarks !== undefined || mode === 'personal') {
      next.settings = {
        ...(next.settings ?? localPayload.settings ?? {}),
        sftpGlobalBookmarks: bookmarks,
      };
    }
  }

  if (isSyncCategoryEnabled(categories, 'aiRules')) {
    const aiRules = byKindAndEntity<ProjectAiRulesSlice>('aiRules', AI_RULES_ENTITY_ID);
    if (aiRules || localPayload.aiRules !== undefined || localPayload.settings?.ai) {
      const cleanRules: ProjectAiRulesSlice = {
        commandBlocklist: aiRules?.commandBlocklist ? [...aiRules.commandBlocklist] : [],
        quickMessages: aiRules?.quickMessages ? [...aiRules.quickMessages] : [],
        hostPermissions: aiRules?.hostPermissions ? [...aiRules.hostPermissions] : [],
      };
      next.aiRules = cleanRules;
      // Preserve device-local AI providers & API keys untouched; merge ONLY safety rules!
      next.settings = {
        ...(next.settings ?? localPayload.settings ?? {}),
        ai: {
          ...(localPayload.settings?.ai ?? {}),
          commandBlocklist: [...(cleanRules.commandBlocklist ?? [])],
          quickMessages: [...(cleanRules.quickMessages ?? [])],
          hostPermissions: [...(cleanRules.hostPermissions ?? [])],
        },
      };
    }
  }

  if (mode === 'personal') {
    const personalSettings = byKindAndEntity<Record<string, unknown>>('paths', PERSONAL_SETTINGS_ENTITY_ID);
    if (personalSettings) {
      const mergedAi = (next.settings ?? localPayload.settings)?.ai;
      const mergedBookmarks = (next.settings ?? localPayload.settings)?.sftpGlobalBookmarks;
      next.settings = {
        ...(next.settings ?? localPayload.settings ?? {}),
        ...personalSettings,
        ...(mergedAi ? { ai: mergedAi } : {}),
        ...(mergedBookmarks ? { sftpGlobalBookmarks: mergedBookmarks } : {}),
      };
    }
  }

  return next;
}

// ---------------------------------------------------------------------------
// Shrink Guard (Rule С5)
// ---------------------------------------------------------------------------

export function githubShrinkFinding(
  tombstoneOps: ReadonlyArray<{ kind: GitHubItemKind }>,
  liveEnabledCount: number,
): Extract<ShrinkFinding, { suspicious: true }> | null {
  const removes = tombstoneOps.length;
  if (removes <= GITHUB_SHRINK_LIMIT && !(removes >= GITHUB_SHRINK_RATIO_FLOOR && removes * 2 > liveEnabledCount)) {
    return null;
  }
  const byKind = new Map<string, number>();
  for (const op of tombstoneOps) {
    byKind.set(op.kind, (byKind.get(op.kind) ?? 0) + 1);
  }
  const [entityType] = [...byKind].sort((a, b) => b[1] - a[1])[0] ?? ['hosts'];
  return {
    suspicious: true,
    reason: removes > GITHUB_SHRINK_LIMIT ? 'large-shrink' : 'bulk-shrink',
    entityType: entityType as Extract<ShrinkFinding, { suspicious: true }>['entityType'],
    baseCount: liveEnabledCount,
    outgoingCount: Math.max(0, liveEnabledCount - removes),
    lost: removes,
  };
}

// ---------------------------------------------------------------------------
// Three-way merge helpers
// ---------------------------------------------------------------------------

function mergeStringArrayThreeWay(base: readonly string[], local: readonly string[], remote: readonly string[]): string[] {
  const b = new Set(base);
  const l = new Set(local);
  const r = new Set(remote);
  const out = new Set<string>();
  for (const item of [...l, ...r]) {
    const removedLocal = b.has(item) && !l.has(item);
    const removedRemote = b.has(item) && !r.has(item);
    if (!removedLocal && !removedRemote) out.add(item);
  }
  return [...out].sort();
}

function mergeLogicalItemThreeWay(
  kind: GitHubItemKind,
  entityId: string,
  base: unknown,
  local: unknown,
  remote: unknown,
): { status: 'merged'; item: unknown } | { status: 'conflict'; fields: string[]; item: unknown } {
  if (kind === 'paths' && entityId === PATHS_ENTITY_ID) {
    const b = (base ?? {}) as { teamGroupPath?: string; customGroups?: string[] };
    const l = (local ?? {}) as { teamGroupPath?: string; customGroups?: string[] };
    const r = (remote ?? {}) as { teamGroupPath?: string; customGroups?: string[] };
    const customGroups = mergeStringArrayThreeWay(b.customGroups ?? [], l.customGroups ?? [], r.customGroups ?? []);
    const lGroup = l.teamGroupPath ?? '';
    const rGroup = r.teamGroupPath ?? '';
    const bGroup = b.teamGroupPath ?? '';
    if (lGroup !== rGroup && lGroup !== bGroup && rGroup !== bGroup) {
      return {
        status: 'conflict',
        fields: ['teamGroupPath'],
        item: { teamGroupPath: rGroup, customGroups },
      };
    }
    return {
      status: 'merged',
      item: { teamGroupPath: lGroup === bGroup ? rGroup : lGroup, customGroups },
    };
  }
  if (kind === 'snippets' && entityId === SNIPPET_PACKAGES_ENTITY_ID) {
    const b = (base ?? {}) as { packages?: string[] };
    const l = (local ?? {}) as { packages?: string[] };
    const r = (remote ?? {}) as { packages?: string[] };
    return { status: 'merged', item: { packages: mergeStringArrayThreeWay(b.packages ?? [], l.packages ?? [], r.packages ?? []) } };
  }
  if (kind === 'noteGroups' && entityId === NOTE_GROUPS_ENTITY_ID) {
    const b = (base ?? {}) as { groups?: string[] };
    const l = (local ?? {}) as { groups?: string[] };
    const r = (remote ?? {}) as { groups?: string[] };
    return { status: 'merged', item: { groups: mergeStringArrayThreeWay(b.groups ?? [], l.groups ?? [], r.groups ?? []) } };
  }
  if (
    local && typeof local === 'object' && !Array.isArray(local)
    && remote && typeof remote === 'object' && !Array.isArray(remote)
  ) {
    const bObj = (base && typeof base === 'object' && !Array.isArray(base)) ? base as object : {};
    return mergeItemFields(bObj, local as object, remote as object);
  }
  if (sameGitHubItemData(local, remote)) return { status: 'merged', item: local };
  return { status: 'conflict', fields: ['value'], item: remote };
}

function effectiveRemoteState(
  remoteItems: Readonly<Record<string, CachedGitHubRemoteItem>>,
  remoteTombstones: Readonly<Record<string, CachedGitHubRemoteTombstone>>,
  tree: GitHubClowderTreeIndex,
  itemId: string,
):
  | { state: 'live'; item: CachedGitHubRemoteItem }
  | { state: 'tombstoned'; tombstone: CachedGitHubRemoteTombstone }
  | { state: 'missing_without_tombstone' }
  | { state: 'absent' } {
  const hasItemBlob = tree.items.has(itemId);
  const hasTombstoneBlob = tree.tombstones.has(itemId);
  const live = hasItemBlob ? remoteItems[itemId] : undefined;
  const tomb = hasTombstoneBlob ? remoteTombstones[itemId] : undefined;

  if (tomb && (!live || tomb.deletedRevision >= live.revision)) {
    return { state: 'tombstoned', tombstone: tomb };
  }
  if (live) {
    return { state: 'live', item: live };
  }
  if (!hasItemBlob && !hasTombstoneBlob && remoteItems[itemId]) {
    return { state: 'missing_without_tombstone' };
  }
  return { state: 'absent' };
}

// ---------------------------------------------------------------------------
// Main Sync Round
// ---------------------------------------------------------------------------

export async function runGitHubRepoSyncRound(
  options: RunGitHubRepoSyncRoundOptions,
): Promise<GitHubSyncRoundResult> {
  const now = options.now ?? (() => Date.now());
  const { adapter, target, store } = options;
  const categories = normalizeProjectSyncCategories(options.syncCategories, DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);

  const stats: GitHubSyncRoundStats = {
    downloadedItems: 0,
    downloadedTombstones: 0,
    skippedUnchangedBlobs: 0,
    pushedItems: 0,
    pushedTombstones: 0,
    casRetries: 0,
    autoMergedItems: 0,
    conflictsDetected: 0,
    missingWithoutTombstone: 0,
  };

  // Phase 0: Load cache & refresh role from GitHub
  const existingCache = await store.read();
  const cache: GitHubRepoSyncCache = existingCache
    ? structuredClone(existingCache)
    : emptyGitHubRepoSyncCache(target);

  let role: GitHubRole = options.role ?? (target.mode === 'personal' ? 'admin' : 'write');
  let roleDowngraded = false;

  if (options.fetchRole !== false) {
    const repoInfo = await adapter.getRepoInfo(target.owner, target.repo);
    if (repoInfo.role !== role) {
      if (canGitHubRoleWrite(role) && !canGitHubRoleWrite(repoInfo.role)) {
        roleDowngraded = true;
      }
      role = repoInfo.role;
      options.noteRole?.(role);
    }
  }
  let readOnly = !canGitHubRoleWrite(role);

  // Phase 1: Fetch Git Tree of `.clowder/` & check `.clowder/meta.enc` pin
  const tree = await adapter.getClowderTree(target);
  let activeKeyVersion = Math.max(1, cache.keyVersion || 1);
  let meta: MetaPayload | null = cache.meta;

  if (tree.meta) {
    if (tree.meta.sha !== cache.metaSha || !cache.meta) {
      const readMetaResult = await adapter.readMeta(target, { verifyPin: true });
      if (readMetaResult) {
        if (cache.keyVersion > 0 && readMetaResult.keyVersion < cache.keyVersion) {
          throw new GitHubRepoClientError(
            'project_key_rollback',
            `Refusing keyVersion rollback from ${cache.keyVersion} to ${readMetaResult.keyVersion}`,
          );
        }
        meta = readMetaResult.meta;
        cache.meta = readMetaResult.meta;
        cache.metaSha = readMetaResult.sha;
        cache.keyVersion = readMetaResult.keyVersion;
        activeKeyVersion = readMetaResult.keyVersion;
      }
    } else {
      stats.skippedUnchangedBlobs += 1;
      activeKeyVersion = Math.max(1, cache.keyVersion);
    }
  }

  // Phase 2: Incremental Download — fetch ONLY changed item & tombstone blob SHAs
  const prevRemoteItems = { ...cache.remoteItems };
  const nextRemoteItems: Record<string, CachedGitHubRemoteItem> = { ...cache.remoteItems };
  const nextRemoteTombstones: Record<string, CachedGitHubRemoteTombstone> = { ...cache.remoteTombstones };

  for (const [itemId, entry] of tree.items) {
    const cached = cache.remoteItems[itemId];
    if (cached && cached.blobSha === entry.sha) {
      stats.skippedUnchangedBlobs += 1;
      continue;
    }
    const downloaded = await adapter.readEncryptedItem(target, itemId);
    if (!downloaded) continue;
    stats.downloadedItems += 1;
    const { plaintext, envelope } = downloaded;
    if (
      cached
      && downloaded.keyVersion <= cached.keyVersion
      && envelope.revision < cached.revision
    ) {
      throw new GitHubRepoClientError(
        'project_key_rollback',
        `Revision rollback detected for item ${itemId}: had r${cached.revision}, got r${envelope.revision}`,
      );
    }
    nextRemoteItems[itemId] = {
      itemId,
      kind: plaintext.kind,
      entityId: plaintext.entityId,
      category: plaintext.category ?? categoryForGitHubItemKind(plaintext.kind),
      blobSha: downloaded.sha,
      revision: envelope.revision,
      keyVersion: downloaded.keyVersion,
      updatedAt: plaintext.updatedAt,
      updatedBy: plaintext.updatedBy,
      data: plaintext.data,
    };
  }

  for (const [itemId, entry] of tree.tombstones) {
    const cached = cache.remoteTombstones[itemId];
    if (cached && cached.blobSha === entry.sha) {
      stats.skippedUnchangedBlobs += 1;
      continue;
    }
    const downloaded = await adapter.readEncryptedTombstone(target, itemId);
    if (!downloaded) continue;
    stats.downloadedTombstones += 1;
    const { plaintext, envelope } = downloaded;
    nextRemoteTombstones[itemId] = {
      itemId,
      kind: plaintext.kind,
      entityId: plaintext.entityId,
      category: plaintext.category ?? categoryForGitHubItemKind(plaintext.kind),
      blobSha: downloaded.sha,
      deletedRevision: envelope.revision,
      deletedAt: plaintext.deletedAt,
      deletedBy: plaintext.deletedBy,
      ...(plaintext.deletedHash ? { deletedHash: plaintext.deletedHash } : {}),
    };
  }

  // Phase 3 & 4: Merge remote items & explicit tombstones into local view (category-aware)
  const localItems = extractGitHubSyncItems(options.localPayload, target.mode, categories);
  const effectiveItems = new Map<string, LogicalGitHubItem>(localItems);
  const nextAgreedItems: Record<string, CachedGitHubAgreedItem> = { ...cache.agreedItems };
  const nextAppliedTombstones: Record<string, number> = { ...cache.appliedTombstones };
  const conflicts: GitHubSyncConflict[] = [];
  const conflictedDeleteVsEditIds = new Set<string>();
  let pulledChanged = false;

  const allItemIds = new Set<string>([
    ...localItems.keys(),
    ...Object.keys(cache.agreedItems),
    ...tree.items.keys(),
    ...tree.tombstones.keys(),
    ...Object.keys(prevRemoteItems),
  ]);

  for (const itemId of allItemIds) {
    const local = localItems.get(itemId);
    const agreed = cache.agreedItems[itemId];
    const remoteStatus = effectiveRemoteState(nextRemoteItems, nextRemoteTombstones, tree, itemId);

    const category: ProjectSyncCategoryKey | null =
      local?.category
      ?? (remoteStatus.state === 'live' ? remoteStatus.item.category : null)
      ?? (remoteStatus.state === 'tombstoned' ? remoteStatus.tombstone.category : null)
      ?? agreed?.category
      ?? prevRemoteItems[itemId]?.category
      ?? null;

    if (!category) continue;

    // CATEGORY SAFETY INVARIANT: disabled categories are neither applied nor pushed nor tombstoned!
    // Clear prior agreed base for disabled categories so re-enabling performs a safe union merge.
    if (!isSyncCategoryEnabled(categories, category)) {
      delete nextAgreedItems[itemId];
      delete nextAppliedTombstones[itemId];
      continue;
    }

    if (remoteStatus.state === 'missing_without_tombstone') {
      // Missing item file WITHOUT explicit tombstone NEVER wipes local item!
      stats.missingWithoutTombstone += 1;
      delete nextRemoteItems[itemId];
      continue;
    }

    if (remoteStatus.state === 'tombstoned') {
      const tomb = remoteStatus.tombstone;
      const alreadyAppliedRev = nextAppliedTombstones[itemId] ?? 0;
      if (tomb.deletedRevision <= alreadyAppliedRev && !agreed) {
        continue;
      }

      if (!local) {
        delete nextAgreedItems[itemId];
        nextAppliedTombstones[itemId] = Math.max(alreadyAppliedRev, tomb.deletedRevision);
        continue;
      }

      const localModTime = options.localModifiedAt?.[itemId];
      const localChangedSinceBase = agreed ? !sameGitHubItemData(local.data, agreed.data) : true;
      const localModifiedNewer = typeof localModTime === 'number' && localModTime > tomb.deletedAt;

      if (localChangedSinceBase || localModifiedNewer) {
        conflictedDeleteVsEditIds.add(itemId);
        conflicts.push({
          itemId,
          category,
          conflictType: 'remote-delete-local-edit',
          collection: local.kind,
          key: local.entityId,
          base: agreed?.data,
          local: local.data,
          remote: null,
          fields: ['*'],
          remoteSha: tomb.blobSha,
          remoteRevision: tomb.deletedRevision,
          remoteTombstone: tomb,
          detectedAt: now(),
        });
        stats.conflictsDetected += 1;
      } else {
        effectiveItems.delete(itemId);
        delete nextAgreedItems[itemId];
        nextAppliedTombstones[itemId] = tomb.deletedRevision;
        pulledChanged = true;
      }
      continue;
    }

    if (remoteStatus.state === 'live') {
      const remote = remoteStatus.item;
      const remoteChangedVsAgreed = !agreed || remote.revision > agreed.revision || !sameGitHubItemData(remote.data, agreed.data);
      if (!remoteChangedVsAgreed) {
        continue;
      }

      if (!local) {
        effectiveItems.set(itemId, {
          itemId,
          kind: remote.kind,
          entityId: remote.entityId,
          category,
          data: remote.data,
        });
        nextAgreedItems[itemId] = {
          itemId,
          kind: remote.kind,
          entityId: remote.entityId,
          category,
          revision: remote.revision,
          updatedAt: remote.updatedAt,
          data: remote.data,
        };
        pulledChanged = true;
        continue;
      }

      const localChangedVsAgreed = !agreed || !sameGitHubItemData(local.data, agreed.data);
      if (!localChangedVsAgreed || sameGitHubItemData(local.data, remote.data)) {
        if (!sameGitHubItemData(local.data, remote.data)) {
          effectiveItems.set(itemId, {
            itemId,
            kind: remote.kind,
            entityId: remote.entityId,
            category,
            data: remote.data,
          });
          pulledChanged = true;
        }
        nextAgreedItems[itemId] = {
          itemId,
          kind: remote.kind,
          entityId: remote.entityId,
          category,
          revision: remote.revision,
          updatedAt: remote.updatedAt,
          data: remote.data,
        };
        continue;
      }

      // Both sides modified since base -> Rule K field-level merge!
      const merged = mergeLogicalItemThreeWay(remote.kind, remote.entityId, agreed?.data, local.data, remote.data);
      if (merged.status === 'merged') {
        stats.autoMergedItems += 1;
        effectiveItems.set(itemId, {
          itemId,
          kind: remote.kind,
          entityId: remote.entityId,
          category,
          data: merged.item,
        });
        if (!sameGitHubItemData(local.data, merged.item)) {
          pulledChanged = true;
        }
        nextAgreedItems[itemId] = {
          itemId,
          kind: remote.kind,
          entityId: remote.entityId,
          category,
          revision: remote.revision,
          updatedAt: remote.updatedAt,
          data: remote.data,
        };
      } else {
        conflicts.push({
          itemId,
          category,
          conflictType: 'field-conflict',
          collection: remote.kind,
          key: remote.entityId,
          base: agreed?.data,
          local: local.data,
          remote: remote.data,
          fields: merged.fields,
          remoteSha: remote.blobSha,
          remoteRevision: remote.revision,
          detectedAt: now(),
        });
        stats.conflictsDetected += 1;
        effectiveItems.set(itemId, {
          itemId,
          kind: remote.kind,
          entityId: remote.entityId,
          category,
          data: merged.item,
        });
        pulledChanged = true;
        nextAgreedItems[itemId] = {
          itemId,
          kind: remote.kind,
          entityId: remote.entityId,
          category,
          revision: remote.revision,
          updatedAt: remote.updatedAt,
          data: remote.data,
        };
      }
    }
  }

  // Persist pull conflicts BEFORE applying local vault update (DL-5)
  if (conflicts.length > 0 && options.keepConflicts) {
    await options.keepConflicts(conflicts);
  }

  let mergedPayload = buildMergedGitHubPayload(options.localPayload, effectiveItems, categories, target.mode, now());
  let appliedLocally = false;

  if (pulledChanged && options.applyPayload) {
    await options.applyPayload(mergedPayload);
    appliedLocally = true;
  }

  cache.commitSha = tree.commitSha;
  cache.treeSha = tree.treeSha;
  cache.remoteItems = nextRemoteItems;
  cache.remoteTombstones = nextRemoteTombstones;
  cache.agreedItems = nextAgreedItems;
  cache.appliedTombstones = nextAppliedTombstones;

  // Phase 5: Plan outgoing puts & explicit tombstones (strictly for ENABLED categories!)
  interface PlannedPut {
    item: LogicalGitHubItem;
    baseSha?: string;
    baseRevision: number;
    baseData?: unknown;
  }
  interface PlannedTombstone {
    itemId: string;
    kind: GitHubItemKind;
    entityId: string;
    category: ProjectSyncCategoryKey;
    itemSha?: string;
    tombstoneSha?: string;
    baseRevision: number;
    hash?: string;
  }

  const plannedPuts: PlannedPut[] = [];
  const plannedTombstones: PlannedTombstone[] = [];

  for (const [itemId, item] of effectiveItems) {
    if (!isSyncCategoryEnabled(categories, item.category)) continue;
    if (conflictedDeleteVsEditIds.has(itemId)) continue;

    const remoteLive = tree.items.has(itemId) ? nextRemoteItems[itemId] : undefined;
    const remoteTomb = tree.tombstones.has(itemId) ? nextRemoteTombstones[itemId] : undefined;
    const remoteIsLive = remoteLive && (!remoteTomb || remoteLive.revision > remoteTomb.deletedRevision);

    if (remoteIsLive && sameGitHubItemData(remoteLive.data, item.data)) {
      if (!cache.agreedItems[itemId]) {
        cache.agreedItems[itemId] = {
          itemId,
          kind: item.kind,
          entityId: item.entityId,
          category: item.category,
          revision: remoteLive.revision,
          updatedAt: remoteLive.updatedAt,
          data: remoteLive.data,
        };
      }
      continue;
    }

    const baseRevision = Math.max(
      remoteLive?.revision ?? 0,
      remoteTomb?.deletedRevision ?? 0,
      cache.agreedItems[itemId]?.revision ?? 0,
    );
    plannedPuts.push({
      item,
      baseSha: tree.items.get(itemId)?.sha,
      baseRevision,
      baseData: cache.agreedItems[itemId]?.data,
    });
  }

  const explicitRemovalMap = options.explicitRemovals !== undefined
    ? new Map(options.explicitRemovals.map((r) => [encodeGitHubItemId(r.kind, r.entityId), r]))
    : null;

  for (const [itemId, agreed] of Object.entries(cache.agreedItems)) {
    // CATEGORY SAFETY INVARIANT: disabled category NEVER emits a tombstone!
    if (!canEmitDeletionForCategory(categories, agreed.category)) continue;
    if (effectiveItems.has(itemId)) continue;
    if (isSingletonLogicalItem(agreed.kind, agreed.entityId)) continue;

    if (CREDENTIAL_ITEM_KINDS.has(agreed.kind) && explicitRemovalMap && !explicitRemovalMap.has(itemId)) {
      continue;
    }

    const remoteLive = tree.items.has(itemId) ? nextRemoteItems[itemId] : undefined;
    const remoteTomb = tree.tombstones.has(itemId) ? nextRemoteTombstones[itemId] : undefined;
    if (remoteTomb && (!remoteLive || remoteTomb.deletedRevision >= remoteLive.revision)) {
      delete cache.agreedItems[itemId];
      continue;
    }

    const baseRevision = Math.max(remoteLive?.revision ?? 0, remoteTomb?.deletedRevision ?? 0, agreed.revision);
    plannedTombstones.push({
      itemId,
      kind: agreed.kind,
      entityId: agreed.entityId,
      category: agreed.category,
      itemSha: tree.items.get(itemId)?.sha,
      tombstoneSha: tree.tombstones.get(itemId)?.sha,
      baseRevision,
      hash: explicitRemovalMap?.get(itemId)?.hash,
    });
  }

  const blockedLocalChangesCount = plannedPuts.length + plannedTombstones.length;

  // Phase 6: Strict Read-Only Gate (Viewer never pushes or loops!)
  if (readOnly) {
    await store.write(cache);
    if (pulledChanged || cache.treeSha) options.noteSynced?.(now());
    return {
      status: pulledChanged ? 'pulled' : (blockedLocalChangesCount > 0 ? 'read_only' : 'unchanged'),
      readOnly: true,
      role,
      roleDowngraded,
      keyVersion: activeKeyVersion,
      blockedLocalChangesCount,
      mergedPayload,
      appliedLocally,
      conflicts,
      shrinkBlocked: false,
      meta,
      stats,
    };
  }

  // Phase 6b: Shrink Guard (Rule С5)
  const liveEnabledCount = Object.values(cache.agreedItems)
    .filter((item) => isSyncCategoryEnabled(categories, item.category) && !isSingletonLogicalItem(item.kind, item.entityId))
    .length;
  const finding = githubShrinkFinding(plannedTombstones, liveEnabledCount);
  if (finding && !options.overrideShrink) {
    await store.write(cache);
    return {
      status: 'shrink_blocked',
      readOnly: false,
      role,
      roleDowngraded,
      keyVersion: activeKeyVersion,
      blockedLocalChangesCount,
      mergedPayload,
      appliedLocally,
      conflicts,
      shrinkBlocked: true,
      finding,
      meta,
      stats,
    };
  }

  if (plannedPuts.length === 0 && plannedTombstones.length === 0 && meta) {
    await store.write(cache);
    options.noteSynced?.(now());
    return {
      status: pulledChanged ? 'pulled' : 'unchanged',
      readOnly: false,
      role,
      roleDowngraded,
      keyVersion: activeKeyVersion,
      blockedLocalChangesCount: 0,
      mergedPayload,
      appliedLocally,
      conflicts,
      shrinkBlocked: false,
      meta,
      stats,
    };
  }

  // Phase 7: Execute pushes with CAS 409 Rule K field-level merge & 403 read-only fallback
  let needsPostPushLocalApply = false;
  let remainingBlocked = 0;

  if (!meta && (plannedPuts.length > 0 || plannedTombstones.length > 0)) {
    const ts = now();
    const resolvedOwnerSignPub = options.ownerSignPub
      || (await adapter.getDevicePublicKeys().catch(() => null))?.signPub
      || '';
    const newMeta: MetaPayload = {
      v: GITHUB_CRYPTO_VERSION,
      projectId: target.projectId,
      spaceId: (options.spaceId ?? target.projectId) as ClowderProjectId,
      projectName: options.projectName ?? (target.mode === 'personal' ? 'Personal Vault' : target.repo),
      ...(options.localPayload.teamGroupPath ? { groupPath: options.localPayload.teamGroupPath } : {}),
      keyVersion: activeKeyVersion,
      syncCategories: categories,
      owners: [{ githubLogin: options.actorLogin, signPub: resolvedOwnerSignPub }],
      createdAt: ts,
      updatedAt: ts,
      updatedBy: options.actorLogin,
      mode: target.mode,
    };
    try {
      const putMeta = await adapter.writeMeta(target, newMeta, {
        updatedBy: options.actorLogin,
        updatedAt: ts,
      });
      meta = newMeta;
      cache.meta = newMeta;
      cache.metaSha = putMeta.sha;
      cache.keyVersion = activeKeyVersion;
    } catch (error) {
      if (isGitHubRepoClientError(error) && error.code === 'read_only_forbidden') {
        readOnly = true;
        role = 'read';
        roleDowngraded = true;
        options.noteRole?.('read');
        await store.write(cache);
        return {
          status: 'read_only',
          readOnly: true,
          role,
          roleDowngraded: true,
          keyVersion: activeKeyVersion,
          blockedLocalChangesCount,
          mergedPayload,
          appliedLocally,
          conflicts,
          shrinkBlocked: false,
          meta,
          stats,
        };
      }
      throw error;
    }
  }

  const postPushConflicts: GitHubSyncConflict[] = [];

  for (let i = 0; i < plannedPuts.length; i += 1) {
    if (readOnly) {
      remainingBlocked += plannedPuts.length - i;
      break;
    }
    const plan = plannedPuts[i];
    let currentData = plan.item.data;
    let currentBaseData = plan.baseData;
    let currentSha = plan.baseSha;
    let nextRevision = plan.baseRevision + 1;

    for (let attempt = 0; attempt <= GITHUB_MAX_CAS_RETRIES; attempt += 1) {
      const ts = now();
      const plaintext: ItemPlaintext = {
        v: GITHUB_CRYPTO_VERSION,
        kind: plan.item.kind,
        entityId: plan.item.entityId,
        category: plan.item.category,
        data: currentData,
        updatedBy: options.actorLogin,
        updatedAt: ts,
      };
      try {
        const res = await adapter.writeEncryptedItem(target, {
          itemId: plan.item.itemId,
          revision: nextRevision,
          keyVersion: activeKeyVersion,
          plaintext,
          updatedBy: options.actorLogin,
          updatedAt: ts,
          ...(currentSha ? { sha: currentSha } : {}),
        });
        stats.pushedItems += 1;
        cache.commitSha = res.commitSha;
        cache.remoteItems[plan.item.itemId] = {
          itemId: plan.item.itemId,
          kind: plan.item.kind,
          entityId: plan.item.entityId,
          category: plan.item.category,
          blobSha: res.sha,
          revision: nextRevision,
          keyVersion: res.keyVersion,
          updatedAt: ts,
          updatedBy: options.actorLogin,
          data: currentData,
        };
        cache.agreedItems[plan.item.itemId] = {
          itemId: plan.item.itemId,
          kind: plan.item.kind,
          entityId: plan.item.entityId,
          category: plan.item.category,
          revision: nextRevision,
          updatedAt: ts,
          data: currentData,
        };
        const staleTombSha = tree.tombstones.get(plan.item.itemId)?.sha ?? cache.remoteTombstones[plan.item.itemId]?.blobSha;
        if (staleTombSha) {
          try {
            await adapter.deleteFile(target, {
              path: githubTombstonePath(plan.item.itemId),
              message: `clowder: clear tombstone for restored ${plan.item.itemId}`,
              sha: staleTombSha,
            });
            delete cache.remoteTombstones[plan.item.itemId];
          } catch (cleanupErr) {
            if (!isGitHubRepoClientError(cleanupErr) || (cleanupErr.code !== 'not_found' && cleanupErr.code !== 'conflict')) {
              throw cleanupErr;
            }
          }
        }
        break;
      } catch (error) {
        if (isGitHubRepoClientError(error) && error.code === 'read_only_forbidden') {
          readOnly = true;
          role = 'read';
          roleDowngraded = true;
          options.noteRole?.('read');
          remainingBlocked += plannedPuts.length - i;
          break;
        }
        if (isGitHubRepoClientError(error) && error.code === 'conflict' && attempt < GITHUB_MAX_CAS_RETRIES) {
          stats.casRetries += 1;
          const latestRemote = await adapter.readEncryptedItem(target, plan.item.itemId);
          const latestTomb = await adapter.readEncryptedTombstone(target, plan.item.itemId);

          if (latestTomb && (!latestRemote || latestTomb.envelope.revision >= latestRemote.envelope.revision)) {
            const tombRecord: CachedGitHubRemoteTombstone = {
              itemId: plan.item.itemId,
              kind: latestTomb.plaintext.kind,
              entityId: latestTomb.plaintext.entityId,
              category: latestTomb.plaintext.category,
              blobSha: latestTomb.sha,
              deletedRevision: latestTomb.envelope.revision,
              deletedAt: latestTomb.plaintext.deletedAt,
              deletedBy: latestTomb.plaintext.deletedBy,
              ...(latestTomb.plaintext.deletedHash ? { deletedHash: latestTomb.plaintext.deletedHash } : {}),
            };
            cache.remoteTombstones[plan.item.itemId] = tombRecord;
            const conflict: GitHubSyncConflict = {
              itemId: plan.item.itemId,
              category: plan.item.category,
              conflictType: 'remote-delete-local-edit',
              collection: plan.item.kind,
              key: plan.item.entityId,
              base: currentBaseData,
              local: currentData,
              remote: null,
              fields: ['*'],
              remoteSha: latestTomb.sha,
              remoteRevision: latestTomb.envelope.revision,
              remoteTombstone: tombRecord,
              detectedAt: now(),
            };
            postPushConflicts.push(conflict);
            conflicts.push(conflict);
            stats.conflictsDetected += 1;
            break;
          }

          if (!latestRemote) {
            currentSha = undefined;
            nextRevision += 1;
            continue;
          }

          const merged = mergeLogicalItemThreeWay(
            plan.item.kind,
            plan.item.entityId,
            currentBaseData,
            currentData,
            latestRemote.plaintext.data,
          );

          if (merged.status === 'merged') {
            stats.autoMergedItems += 1;
            currentData = merged.item;
            currentBaseData = latestRemote.plaintext.data;
            currentSha = latestRemote.sha;
            nextRevision = latestRemote.envelope.revision + 1;
            effectiveItems.set(plan.item.itemId, { ...plan.item, data: merged.item });
            needsPostPushLocalApply = true;
            continue;
          }

          const conflict: GitHubSyncConflict = {
            itemId: plan.item.itemId,
            category: plan.item.category,
            conflictType: 'field-conflict',
            collection: plan.item.kind,
            key: plan.item.entityId,
            base: currentBaseData,
            local: currentData,
            remote: latestRemote.plaintext.data,
            fields: merged.fields,
            remoteSha: latestRemote.sha,
            remoteRevision: latestRemote.envelope.revision,
            detectedAt: now(),
          };
          postPushConflicts.push(conflict);
          conflicts.push(conflict);
          stats.conflictsDetected += 1;

          // DL-5: persist conflict BEFORE pushing merged non-conflicting fields or applying locally
          if (options.keepConflicts) {
            await options.keepConflicts([conflict]);
          }

          effectiveItems.set(plan.item.itemId, { ...plan.item, data: merged.item });
          needsPostPushLocalApply = true;

          if (!sameGitHubItemData(merged.item, latestRemote.plaintext.data)) {
            currentData = merged.item;
            currentBaseData = latestRemote.plaintext.data;
            currentSha = latestRemote.sha;
            nextRevision = latestRemote.envelope.revision + 1;
            continue;
          }

          cache.remoteItems[plan.item.itemId] = {
            itemId: plan.item.itemId,
            kind: latestRemote.plaintext.kind,
            entityId: latestRemote.plaintext.entityId,
            category: latestRemote.plaintext.category,
            blobSha: latestRemote.sha,
            revision: latestRemote.envelope.revision,
            keyVersion: latestRemote.keyVersion,
            updatedAt: latestRemote.plaintext.updatedAt,
            updatedBy: latestRemote.plaintext.updatedBy,
            data: latestRemote.plaintext.data,
          };
          cache.agreedItems[plan.item.itemId] = {
            itemId: plan.item.itemId,
            kind: latestRemote.plaintext.kind,
            entityId: latestRemote.plaintext.entityId,
            category: latestRemote.plaintext.category,
            revision: latestRemote.envelope.revision,
            updatedAt: latestRemote.plaintext.updatedAt,
            data: latestRemote.plaintext.data,
          };
          break;
        }
        throw error;
      }
    }
  }

  for (let i = 0; i < plannedTombstones.length; i += 1) {
    if (readOnly) {
      remainingBlocked += plannedTombstones.length - i;
      break;
    }
    const plan = plannedTombstones[i];
    const deletedRevision = plan.baseRevision + 1;
    const deletedAt = now();
    const tombPlaintext: TombstonePlaintext = {
      v: GITHUB_CRYPTO_VERSION,
      kind: plan.kind,
      entityId: plan.entityId,
      category: plan.category,
      deletedBy: options.actorLogin,
      deletedAt,
      ...(plan.hash ? { deletedHash: plan.hash } : {}),
    };

    try {
      if (plan.itemSha) {
        try {
          await adapter.deleteFile(target, {
            path: githubItemPath(plan.itemId),
            message: `clowder: remove item ${plan.itemId}`,
            sha: plan.itemSha,
          });
        } catch (delErr) {
          if (isGitHubRepoClientError(delErr) && delErr.code === 'read_only_forbidden') {
            readOnly = true;
            role = 'read';
            roleDowngraded = true;
            options.noteRole?.('read');
            remainingBlocked += plannedTombstones.length - i;
            break;
          }
          if (isGitHubRepoClientError(delErr) && delErr.code === 'conflict') {
            stats.casRetries += 1;
            const latestRemote = await adapter.readEncryptedItem(target, plan.itemId);
            if (latestRemote) {
              effectiveItems.set(plan.itemId, {
                itemId: plan.itemId,
                kind: latestRemote.plaintext.kind,
                entityId: latestRemote.plaintext.entityId,
                category: latestRemote.plaintext.category,
                data: latestRemote.plaintext.data,
              });
              cache.remoteItems[plan.itemId] = {
                itemId: plan.itemId,
                kind: latestRemote.plaintext.kind,
                entityId: latestRemote.plaintext.entityId,
                category: latestRemote.plaintext.category,
                blobSha: latestRemote.sha,
                revision: latestRemote.envelope.revision,
                keyVersion: latestRemote.keyVersion,
                updatedAt: latestRemote.plaintext.updatedAt,
                updatedBy: latestRemote.plaintext.updatedBy,
                data: latestRemote.plaintext.data,
              };
              cache.agreedItems[plan.itemId] = {
                itemId: plan.itemId,
                kind: latestRemote.plaintext.kind,
                entityId: latestRemote.plaintext.entityId,
                category: latestRemote.plaintext.category,
                revision: latestRemote.envelope.revision,
                updatedAt: latestRemote.plaintext.updatedAt,
                data: latestRemote.plaintext.data,
              };
              needsPostPushLocalApply = true;
            }
            continue;
          }
          if (!isGitHubRepoClientError(delErr) || delErr.code !== 'not_found') {
            throw delErr;
          }
        }
      }

      let putTomb: { sha: string; commitSha: string } | null = null;
      let effectiveDeletedRevision = deletedRevision;
      let effectiveDeletedAt = deletedAt;
      let effectiveDeletedBy = options.actorLogin;
      let effectiveDeletedHash = plan.hash;
      try {
        putTomb = await adapter.writeEncryptedTombstone(target, {
          itemId: plan.itemId,
          revision: deletedRevision,
          keyVersion: activeKeyVersion,
          plaintext: tombPlaintext,
          deletedBy: options.actorLogin,
          deletedAt,
          ...(plan.tombstoneSha ? { sha: plan.tombstoneSha } : {}),
        });
        stats.pushedTombstones += 1;
      } catch (tombErr) {
        if (isGitHubRepoClientError(tombErr) && tombErr.code === 'conflict') {
          stats.casRetries += 1;
          const existingTomb = await adapter.readEncryptedTombstone(target, plan.itemId);
          if (existingTomb && existingTomb.envelope.revision >= deletedRevision) {
            putTomb = { sha: existingTomb.sha, commitSha: cache.commitSha };
            effectiveDeletedRevision = existingTomb.envelope.revision;
            effectiveDeletedAt = existingTomb.plaintext.deletedAt;
            effectiveDeletedBy = existingTomb.plaintext.deletedBy;
            effectiveDeletedHash = existingTomb.plaintext.deletedHash;
          } else {
            effectiveDeletedRevision = Math.max(deletedRevision, (existingTomb?.envelope.revision ?? 0) + 1);
            putTomb = await adapter.writeEncryptedTombstone(target, {
              itemId: plan.itemId,
              revision: effectiveDeletedRevision,
              keyVersion: activeKeyVersion,
              plaintext: tombPlaintext,
              deletedBy: options.actorLogin,
              deletedAt,
              ...(existingTomb?.sha ? { sha: existingTomb.sha } : {}),
            });
            stats.pushedTombstones += 1;
          }
        } else {
          throw tombErr;
        }
      }
      cache.commitSha = putTomb.commitSha;
      delete cache.remoteItems[plan.itemId];
      delete cache.agreedItems[plan.itemId];
      cache.remoteTombstones[plan.itemId] = {
        itemId: plan.itemId,
        kind: plan.kind,
        entityId: plan.entityId,
        category: plan.category,
        blobSha: putTomb.sha,
        deletedRevision: effectiveDeletedRevision,
        deletedAt: effectiveDeletedAt,
        deletedBy: effectiveDeletedBy,
        ...(effectiveDeletedHash ? { deletedHash: effectiveDeletedHash } : {}),
      };
      cache.appliedTombstones[plan.itemId] = effectiveDeletedRevision;
    } catch (error) {
      if (isGitHubRepoClientError(error) && error.code === 'read_only_forbidden') {
        readOnly = true;
        role = 'read';
        roleDowngraded = true;
        options.noteRole?.('read');
        remainingBlocked += plannedTombstones.length - i;
        break;
      }
      throw error;
    }
  }

  const unpersistedPostPush = postPushConflicts.filter((c) => c.conflictType === 'remote-delete-local-edit');
  if (unpersistedPostPush.length > 0 && options.keepConflicts) {
    await options.keepConflicts(unpersistedPostPush);
  }

  if (needsPostPushLocalApply) {
    mergedPayload = buildMergedGitHubPayload(options.localPayload, effectiveItems, categories, target.mode, now());
    if (options.applyPayload) {
      await options.applyPayload(mergedPayload);
      appliedLocally = true;
    }
  }

  await store.write(cache);
  options.noteSynced?.(now());

  const pushedAnything = stats.pushedItems > 0 || stats.pushedTombstones > 0;
  let status: GitHubSyncRoundStatus;
  if (readOnly) {
    status = 'read_only';
  } else if (pulledChanged && pushedAnything) {
    status = 'merged';
  } else if (needsPostPushLocalApply) {
    status = 'merged';
  } else if (pushedAnything) {
    status = 'pushed';
  } else if (pulledChanged) {
    status = 'pulled';
  } else {
    status = 'unchanged';
  }

  return {
    status,
    readOnly,
    role,
    roleDowngraded,
    keyVersion: activeKeyVersion,
    blockedLocalChangesCount: remainingBlocked,
    mergedPayload,
    appliedLocally,
    conflicts,
    shrinkBlocked: false,
    meta,
    stats,
  };
}
