/**
 * Outgoing slice extraction, push diffing, deletion guards, and bucket
 * compatibility helpers for user-selectable project sync categories.
 *
 * Critical invariants:
 * 1. Disabled categories are OMITTED from outgoing slices and push diffs, and
 *    NEVER generate tombstones or deletions in the shared project.
 * 2. Legacy compatibility (G1): when `syncCategories` is undefined or matches
 *    legacy Freedom defaults (all 5 optional v2 categories false), no extra
 *    keys are attached so legacy bucket payloads remain byte-for-byte identical.
 * 3. Personal items and AI provider credentials/API keys NEVER leave the device.
 */

import {
  assertNoForbiddenAISecrets,
  canonicalCategoryJson,
  compareCategoryText,
  extractProjectAIRules,
  extractProjectKnownHosts,
  extractProjectNotes,
  extractProjectPortForwardingRules,
  extractProjectSftpBookmarks,
  extractProjectSnippets,
  isLegacyProjectSyncCategories,
  knownHostSelectorKey,
  preserveHostSftpBookmarks,
  resolveProjectCategoryScope,
  sanitizeHostSftpBookmarks,
  stripHostSftpBookmarks,
  type ProjectAIRules,
  type ProjectCategoryPayload,
  type ProjectCategoryScope,
  type ProjectSftpBookmark,
} from '../../../domain/projectCategories';
import {
  canEmitDeletionForCategory,
  categoryForSyncEntityKey,
  disabledSyncCategories,
  enabledSyncCategories,
  filterDeletionsByEnabledCategories,
  isSyncCategoryEnabled,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  normalizeProjectSyncCategories,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
  type ProjectSyncCategoryKey,
} from '../../../domain/projectSyncScope';
import type {
  GroupConfig,
  Host,
  Identity,
  KnownHost,
  PortForwardingRule,
  ProxyProfile,
  SftpBookmark,
  Snippet,
  SSHKey,
  VaultNote,
} from '../../../domain/models';
import type { SyncDeletionRecord, SyncPayload } from '../../../domain/sync';
import type { TeamSyncPayload } from '../../../domain/teamSync';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Local vault state consumed by category slice & apply pipelines. */
export interface ProjectCategoryLocalVault {
  hosts: Host[];
  keys?: SSHKey[];
  identities?: Identity[];
  proxyProfiles?: ProxyProfile[];
  snippets?: Snippet[];
  snippetPackages?: string[];
  customGroups?: string[];
  groupConfigs?: GroupConfig[];
  notes?: VaultNote[];
  noteGroups?: string[];
  portForwardingRules?: PortForwardingRule[];
  knownHosts?: KnownHost[];
  sftpBookmarks?: ProjectSftpBookmark[];
  /** Explicit project-scoped AI rules (commandBlocklist, quickMessages, hostPermissions). */
  aiRules?: ProjectAIRules;
  /** Optional explicit IDs of quickMessages belonging to this project inside `settings.ai`. */
  projectQuickMessageIds?: readonly string[];
  /** Full local settings (personal fields like `settings.ai.providers` are NEVER leaked). */
  settings?: SyncPayload['settings'] & {
    ai?: NonNullable<SyncPayload['settings']>['ai'] & Record<string, unknown>;
    sftpGlobalBookmarks?: SftpBookmark[];
  };
}

export interface SliceProjectCategoriesOptions {
  /** Also extract per-host `Host.sftpBookmarks` into `payload.sftpBookmarks`. */
  includeHostSftpBookmarks?: boolean;
}

export interface ProjectCategorySliceResult {
  categories: ProjectSyncCategories;
  isLegacyMode: boolean;
  /** Contains ONLY enabled categories; disabled categories are omitted completely. */
  payload: ProjectCategoryPayload;
  enabledCategories: ProjectSyncCategoryKey[];
  disabledCategories: ProjectSyncCategoryKey[];
}

export type ProjectCategoryItemKind =
  | 'notes'
  | 'noteGroups'
  | 'portForwardingRules'
  | 'knownHosts'
  | 'sftpBookmarks'
  | 'snippets'
  | 'snippetPackages'
  | 'aiRules';

export interface ProjectCategoryPushOp {
  op: 'put' | 'delete';
  category: ProjectSyncCategoryKey;
  kind: ProjectCategoryItemKind;
  key: string;
  data?: unknown;
}

export interface ProjectCategoryPushDiff {
  ops: ProjectCategoryPushOp[];
  skippedDisabledCategories: ProjectSyncCategoryKey[];
}

// ---------------------------------------------------------------------------
// Category <-> entity mapping (delegates to domain/projectSyncScope.ts)
// ---------------------------------------------------------------------------

export function categoryKeyForEntityType(entityType: string): ProjectSyncCategoryKey | null {
  return categoryForSyncEntityKey(entityType);
}

export function isCategoryEnabled(
  categories: ProjectSyncCategories,
  category: ProjectSyncCategoryKey,
): boolean {
  return isSyncCategoryEnabled(categories, category);
}

// ---------------------------------------------------------------------------
// Slice extraction
// ---------------------------------------------------------------------------

/**
 * Extract ONLY the enabled categories for `scope` from full local vault state.
 *
 * - Disabled categories are completely omitted (never present as keys).
 * - Legacy mode (`syncCategories` undefined or Freedom defaults) emits NO v2
 *   optional keys (`notes`, `noteGroups`, `portForwardingRules`, `knownHosts`,
 *   `sftpBookmarks`, `aiRules`).
 * - Personal data and AI provider API keys/tokens NEVER appear in the output.
 */
export function sliceProjectCategories(
  local: ProjectCategoryLocalVault,
  scope: ProjectCategoryScope,
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
  options: SliceProjectCategoriesOptions = {},
): ProjectCategorySliceResult {
  const isLegacyMode = isLegacyProjectSyncCategories(syncCategories);
  const categories = syncCategories == null
    ? { ...LEGACY_PROJECT_SYNC_CATEGORIES }
    : normalizeProjectSyncCategories(syncCategories, 'legacy');
  const ctx = resolveProjectCategoryScope(scope, local.hosts);

  const enabledCategories = enabledSyncCategories(categories);
  const disabledCategories: ProjectSyncCategoryKey[] = disabledSyncCategories(categories);

  const payload: ProjectCategoryPayload = {};

  if (categories.snippets) {
    const extracted = extractProjectSnippets(local.snippets, local.snippetPackages, ctx);
    payload.snippets = extracted.snippets;
    payload.snippetPackages = extracted.snippetPackages;
  }

  if (categories.notes) {
    const extracted = extractProjectNotes(local.notes, local.noteGroups, ctx);
    payload.notes = extracted.notes;
    payload.noteGroups = extracted.noteGroups;
  }

  if (categories.portForwarding) {
    payload.portForwardingRules = extractProjectPortForwardingRules(local.portForwardingRules, ctx);
  }

  if (categories.knownHosts) {
    payload.knownHosts = extractProjectKnownHosts(local.knownHosts, ctx);
  }

  if (categories.sftpBookmarks) {
    payload.sftpBookmarks = extractProjectSftpBookmarks(local.sftpBookmarks, ctx, {
      includeHostBookmarks: options.includeHostSftpBookmarks === true,
    });
  }

  if (categories.aiRules) {
    const aiRules = extractProjectAIRules(
      {
        aiRules: local.aiRules,
        settingsAi: local.settings?.ai,
        projectQuickMessageIds: local.projectQuickMessageIds,
      },
      ctx,
    );
    if (aiRules) {
      assertNoForbiddenAISecrets(aiRules);
      payload.aiRules = aiRules;
    }
  }

  return {
    categories,
    isLegacyMode,
    payload,
    enabledCategories,
    disabledCategories,
  };
}

/**
 * Attach enabled v2 project categories onto an outgoing `TeamSyncPayload`.
 *
 * Legacy G1 guarantee: when `syncCategories` is undefined or matches legacy
 * Freedom defaults, returns `basePayload` unchanged (same reference, zero extra
 * keys) so legacy 1.0/1.1 bucket payloads stay byte-for-byte identical.
 */
export function attachProjectCategoriesToTeamPayload<T extends TeamSyncPayload>(
  basePayload: T,
  local: ProjectCategoryLocalVault,
  scope: ProjectCategoryScope,
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
  options: SliceProjectCategoriesOptions = {},
): T & ProjectCategoryPayload {
  if (isLegacyProjectSyncCategories(syncCategories)) {
    return basePayload;
  }

  const slice = sliceProjectCategories(local, scope, syncCategories, options);
  const ctx = resolveProjectCategoryScope(scope, local.hosts);
  const { categories } = slice;

  const hosts = (basePayload.hosts ?? []).map((host) =>
    categories.sftpBookmarks ? sanitizeHostSftpBookmarks(host, ctx) : stripHostSftpBookmarks(host),
  );

  const next: T & ProjectCategoryPayload = {
    ...basePayload,
    hosts,
    ...(categories.credentials
      ? {}
      : { keys: [], identities: [], proxyProfiles: [] }),
    ...(categories.snippets
      ? {
          snippets: slice.payload.snippets ?? [],
          snippetPackages: slice.payload.snippetPackages ?? [],
        }
      : { snippets: [], snippetPackages: [] }),
  };

  if (categories.notes) {
    next.notes = slice.payload.notes ?? [];
    next.noteGroups = slice.payload.noteGroups ?? [];
  }
  if (categories.portForwarding) {
    next.portForwardingRules = slice.payload.portForwardingRules ?? [];
  }
  if (categories.knownHosts) {
    next.knownHosts = slice.payload.knownHosts ?? [];
  }
  if (categories.sftpBookmarks) {
    next.sftpBookmarks = slice.payload.sftpBookmarks ?? [];
  }
  if (categories.aiRules && slice.payload.aiRules) {
    assertNoForbiddenAISecrets(slice.payload.aiRules);
    next.aiRules = slice.payload.aiRules;
  }

  return next;
}

// ---------------------------------------------------------------------------
// Push diffing & disabled-category no-deletion guard
// ---------------------------------------------------------------------------

function diffRecordMap(
  category: ProjectSyncCategoryKey,
  kind: ProjectCategoryItemKind,
  localItems: ReadonlyMap<string, unknown>,
  remoteItems: ReadonlyMap<string, unknown>,
  ops: ProjectCategoryPushOp[],
): void {
  const localKeys = [...localItems.keys()].sort(compareCategoryText);
  for (const key of localKeys) {
    const mine = localItems.get(key);
    const theirs = remoteItems.get(key);
    if (theirs !== undefined && canonicalCategoryJson(mine) === canonicalCategoryJson(theirs)) {
      continue;
    }
    ops.push({ op: 'put', category, kind, key, data: mine });
  }
  const remoteKeys = [...remoteItems.keys()].sort(compareCategoryText);
  for (const key of remoteKeys) {
    if (!localItems.has(key)) {
      ops.push({ op: 'delete', category, kind, key });
    }
  }
}

function toIdMap<T extends { id: string }>(items: readonly T[] | undefined): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items ?? []) {
    if (item && typeof item.id === 'string' && item.id && !map.has(item.id)) {
      map.set(item.id, item);
    }
  }
  return map;
}

function toStringSetMap(items: readonly string[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const value of items ?? []) {
    if (typeof value === 'string' && value && !map.has(value)) {
      map.set(value, value);
    }
  }
  return map;
}

function toKnownHostMap(items: readonly KnownHost[] | undefined): Map<string, KnownHost> {
  const map = new Map<string, KnownHost>();
  for (const item of items ?? []) {
    if (!item) continue;
    const key = knownHostSelectorKey(item);
    if (key && !map.has(key)) map.set(key, item);
  }
  return map;
}

/**
 * Compute per-item push operations (put / delete) for enabled categories only.
 *
 * CRITICAL SAFETY INVARIANT: Any category disabled locally in `syncCategories`
 * is completely skipped — it produces ZERO `put` ops and ZERO `delete` /
 * tombstone ops, even when `remoteBaseline` holds items in that category.
 */
export function planProjectCategoryPushDiff(
  localSlice: ProjectCategoryPayload,
  remoteBaseline: ProjectCategoryPayload | null | undefined,
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): ProjectCategoryPushDiff {
  const categories = syncCategories == null
    ? { ...LEGACY_PROJECT_SYNC_CATEGORIES }
    : normalizeProjectSyncCategories(syncCategories, 'legacy');
  const baseline = remoteBaseline ?? {};
  const ops: ProjectCategoryPushOp[] = [];
  const skippedDisabledCategories: ProjectSyncCategoryKey[] = [];

  if (!canEmitDeletionForCategory(categories, 'credentials')) {
    skippedDisabledCategories.push('credentials');
  }

  if (canEmitDeletionForCategory(categories, 'notes')) {
    diffRecordMap('notes', 'notes', toIdMap(localSlice.notes), toIdMap(baseline.notes), ops);
    diffRecordMap('notes', 'noteGroups', toStringSetMap(localSlice.noteGroups), toStringSetMap(baseline.noteGroups), ops);
  } else {
    skippedDisabledCategories.push('notes');
  }

  if (canEmitDeletionForCategory(categories, 'portForwarding')) {
    diffRecordMap(
      'portForwarding',
      'portForwardingRules',
      toIdMap(localSlice.portForwardingRules),
      toIdMap(baseline.portForwardingRules),
      ops,
    );
  } else {
    skippedDisabledCategories.push('portForwarding');
  }

  if (canEmitDeletionForCategory(categories, 'knownHosts')) {
    diffRecordMap(
      'knownHosts',
      'knownHosts',
      toKnownHostMap(localSlice.knownHosts),
      toKnownHostMap(baseline.knownHosts),
      ops,
    );
  } else {
    skippedDisabledCategories.push('knownHosts');
  }

  if (canEmitDeletionForCategory(categories, 'sftpBookmarks')) {
    diffRecordMap(
      'sftpBookmarks',
      'sftpBookmarks',
      toIdMap(localSlice.sftpBookmarks),
      toIdMap(baseline.sftpBookmarks),
      ops,
    );
  } else {
    skippedDisabledCategories.push('sftpBookmarks');
  }

  if (canEmitDeletionForCategory(categories, 'snippets')) {
    diffRecordMap('snippets', 'snippets', toIdMap(localSlice.snippets), toIdMap(baseline.snippets), ops);
    diffRecordMap(
      'snippets',
      'snippetPackages',
      toStringSetMap(localSlice.snippetPackages),
      toStringSetMap(baseline.snippetPackages),
      ops,
    );
  } else {
    skippedDisabledCategories.push('snippets');
  }

  if (canEmitDeletionForCategory(categories, 'aiRules')) {
    const localAi = localSlice.aiRules ? new Map<string, unknown>([['rules', localSlice.aiRules]]) : new Map();
    const remoteAi = baseline.aiRules ? new Map<string, unknown>([['rules', baseline.aiRules]]) : new Map();
    diffRecordMap('aiRules', 'aiRules', localAi, remoteAi, ops);
  } else {
    skippedDisabledCategories.push('aiRules');
  }

  return { ops, skippedDisabledCategories };
}

export type CategoryDeletionRecord =
  | SyncDeletionRecord
  | { entityType: string; id: string; deletedAt: number; deviceId: string };

/**
 * Strip any deletion/tombstone records belonging to locally disabled categories.
 */
export function filterDeletionsForEnabledCategories<T extends CategoryDeletionRecord>(
  deletions: readonly T[] | undefined,
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): T[] {
  if (!Array.isArray(deletions) || deletions.length === 0) return [];
  const categories = syncCategories == null
    ? { ...LEGACY_PROJECT_SYNC_CATEGORIES }
    : normalizeProjectSyncCategories(syncCategories, 'legacy');
  return filterDeletionsByEnabledCategories(deletions, categories);
}

/**
 * Whole-file bucket safety helper: when uploading a single encrypted bucket
 * file, any category disabled locally carries forward whatever `remote` already
 * holds (if anything) and strips deletions for disabled categories so a member
 * who unchecked e.g. `notes` or `aiRules` NEVER deletes teammates' data.
 *
 * When both `outgoing` and `remote` are legacy payloads (no v2 keys), no extra
 * keys are added (preserves G1 byte-compatibility).
 */
export function preserveDisabledCategoriesForBucketUpload<
  T extends Partial<SyncPayload> & ProjectCategoryPayload,
>(
  outgoing: T,
  remote: (Partial<SyncPayload> & ProjectCategoryPayload) | null | undefined,
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): T & ProjectCategoryPayload {
  const categories = syncCategories == null
    ? { ...LEGACY_PROJECT_SYNC_CATEGORIES }
    : normalizeProjectSyncCategories(syncCategories, 'legacy');

  let next: Record<string, unknown> | null = null;
  const ensureCopy = (): Record<string, unknown> => {
    if (!next) next = { ...(outgoing as Record<string, unknown>) };
    return next;
  };

  if (remote) {
    const carryField = (category: ProjectSyncCategoryKey, field: string) => {
      if (isCategoryEnabled(categories, category)) return;
      if (Object.prototype.hasOwnProperty.call(remote, field) && (remote as Record<string, unknown>)[field] !== undefined) {
        ensureCopy()[field] = (remote as Record<string, unknown>)[field];
      }
    };

    carryField('credentials', 'keys');
    carryField('credentials', 'identities');
    carryField('credentials', 'proxyProfiles');
    carryField('snippets', 'snippets');
    carryField('snippets', 'snippetPackages');
    carryField('notes', 'notes');
    carryField('notes', 'noteGroups');
    carryField('portForwarding', 'portForwardingRules');
    carryField('knownHosts', 'knownHosts');
    carryField('sftpBookmarks', 'sftpBookmarks');
    carryField('aiRules', 'aiRules');

    if (!isCategoryEnabled(categories, 'sftpBookmarks') && Array.isArray(outgoing.hosts) && Array.isArray(remote.hosts)) {
      const remoteHasHostBms = remote.hosts.some((h) => Array.isArray(h.sftpBookmarks) && h.sftpBookmarks.length > 0);
      if (remoteHasHostBms) {
        ensureCopy().hosts = preserveHostSftpBookmarks(outgoing.hosts, remote.hosts);
      }
    }
  }

  const deletions = outgoing.syncMeta?.deletions;
  if (Array.isArray(deletions) && deletions.length > 0) {
    const filtered = filterDeletionsForEnabledCategories(deletions, categories);
    if (filtered.length !== deletions.length && outgoing.syncMeta) {
      ensureCopy().syncMeta = { ...outgoing.syncMeta, deletions: filtered };
    }
  }

  return (next ?? outgoing) as T & ProjectCategoryPayload;
}
