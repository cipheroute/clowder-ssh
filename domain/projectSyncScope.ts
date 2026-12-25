/**
 * Unified Clowder project sync scope contracts (Wave 0).
 *
 * Defines:
 * - Provider priority order (`github_repo` > `server` > `bucket`);
 * - Per-project user-selectable sync categories (`ProjectSyncCategories`);
 * - Backward-compatible normalization preserving byte-identical Freedom (`id='team'`)
 *   and legacy 1.0/1.1.x bucket payloads (G1);
 * - Safety invariant helpers guaranteeing that disabling a category locally
 *   never emits remote deletions/tombstones for that category;
 * - AI safety rules allowlist sanitizer guaranteeing provider API keys never enter
 *   project sync payloads.
 */

// ---------------------------------------------------------------------------
// Provider kinds & UI priority order
// ---------------------------------------------------------------------------

/** Sync providers ordered by UI priority: #1 github_repo, #2 server, #3 bucket. */
export const PROJECT_SYNC_PROVIDER_PRIORITY = ['github_repo', 'server', 'bucket'] as const;

export type ProjectSyncProviderKind = (typeof PROJECT_SYNC_PROVIDER_PRIORITY)[number];

export const isProjectSyncProviderKind = (value: unknown): value is ProjectSyncProviderKind =>
  typeof value === 'string' && (PROJECT_SYNC_PROVIDER_PRIORITY as readonly string[]).includes(value);

export const projectSyncProviderPriorityIndex = (kind: ProjectSyncProviderKind): number =>
  PROJECT_SYNC_PROVIDER_PRIORITY.indexOf(kind);

export const compareProjectSyncProviderPriority = (
  a: ProjectSyncProviderKind,
  b: ProjectSyncProviderKind,
): number => projectSyncProviderPriorityIndex(a) - projectSyncProviderPriorityIndex(b);

// ---------------------------------------------------------------------------
// Sync categories
// ---------------------------------------------------------------------------

export const PROJECT_SYNC_CATEGORY_KEYS = [
  'hosts',
  'credentials',
  'snippets',
  'notes',
  'portForwarding',
  'knownHosts',
  'sftpBookmarks',
  'aiRules',
] as const;

export type ProjectSyncCategoryKey = (typeof PROJECT_SYNC_CATEGORY_KEYS)[number];

/** Categories that users may toggle on/off per project (`hosts` is always enabled). */
export const PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS = [
  'credentials',
  'snippets',
  'notes',
  'portForwarding',
  'knownHosts',
  'sftpBookmarks',
  'aiRules',
] as const;

export type ProjectSyncOptionalCategoryKey = (typeof PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS)[number];

/**
 * Categories introduced in v2 beyond legacy 1.0/1.1.x team sync.
 * Default `false` on legacy migrated projects (G1) and `true` on new projects.
 */
export const PROJECT_SYNC_EXTENDED_CATEGORY_KEYS = [
  'notes',
  'portForwarding',
  'knownHosts',
  'sftpBookmarks',
  'aiRules',
] as const;

export type ProjectSyncExtendedCategoryKey = (typeof PROJECT_SYNC_EXTENDED_CATEGORY_KEYS)[number];

export interface ProjectSyncCategories {
  /** Base category (hosts, customGroups, groupConfigs): always enabled. */
  hosts: true;
  /** Keys, identities, and proxyProfiles referenced by / belonging to the project. */
  credentials: boolean;
  /** Project snippet packages and scripts. */
  snippets: boolean;
  /** Project notes and noteGroups. */
  notes: boolean;
  /** Port forwarding rules tied to project hosts. */
  portForwarding: boolean;
  /** Known host fingerprints filtered to project host addresses. */
  knownHosts: boolean;
  /** Project-scoped SFTP bookmarks. */
  sftpBookmarks: boolean;
  /** Project AI safety rules (commandBlocklist, quickMessages, hostPermissions — NEVER API keys). */
  aiRules: boolean;
}

export type ProjectSyncCategoriesInput = Partial<Record<ProjectSyncOptionalCategoryKey, boolean>> & {
  hosts?: boolean;
};

/**
 * Legacy 1.0/1.1.x & Freedom (`id='team'`) defaults: keeps existing bucket
 * payloads byte-for-byte compatible (G1).
 */
export const LEGACY_PROJECT_SYNC_CATEGORIES: Readonly<ProjectSyncCategories> = Object.freeze({
  hosts: true,
  credentials: true,
  snippets: true,
  notes: false,
  portForwarding: false,
  knownHosts: false,
  sftpBookmarks: false,
  aiRules: false,
});

/** Defaults for newly created v2 projects (GitHub repo, new VPS server, new bucket). */
export const DEFAULT_NEW_PROJECT_SYNC_CATEGORIES: Readonly<ProjectSyncCategories> = Object.freeze({
  hosts: true,
  credentials: true,
  snippets: true,
  notes: true,
  portForwarding: true,
  knownHosts: true,
  sftpBookmarks: true,
  aiRules: true,
});

/** Explicit alias documenting Freedom's legacy category set (G1). */
export const FREEDOM_LEGACY_SYNC_CATEGORIES: Readonly<ProjectSyncCategories> = LEGACY_PROJECT_SYNC_CATEGORIES;

export const isProjectSyncCategoryKey = (value: unknown): value is ProjectSyncCategoryKey =>
  typeof value === 'string' && (PROJECT_SYNC_CATEGORY_KEYS as readonly string[]).includes(value);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Validate a stored `syncCategories` record on a registry entry.
 * Forward-compatible: unknown future category keys are permitted and preserved;
 * every known key present must be a boolean, and `hosts` (if present) must be `true`.
 */
export function isValidProjectSyncCategoriesRecord(value: unknown): value is ProjectSyncCategoriesInput {
  if (!isPlainRecord(value)) return false;
  if (Object.prototype.hasOwnProperty.call(value, 'hosts') && value.hosts !== true) {
    return false;
  }
  for (const key of PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key) && typeof value[key] !== 'boolean') {
      return false;
    }
  }
  return true;
}

export function defaultProjectSyncCategories(mode: 'legacy' | 'new'): ProjectSyncCategories {
  return mode === 'new'
    ? { ...DEFAULT_NEW_PROJECT_SYNC_CATEGORIES }
    : { ...LEGACY_PROJECT_SYNC_CATEGORIES };
}

/** Create normalized categories for a newly created project (all categories enabled by default). */
export function createNewProjectSyncCategories(
  overrides?: ProjectSyncCategoriesInput | null,
): ProjectSyncCategories {
  return normalizeProjectSyncCategories(overrides, 'new');
}

/**
 * Normalize an untrusted/partial category map into a complete `ProjectSyncCategories`.
 * Defaults to `'legacy'` fallback so migrated 1.0/1.1.x configs never unexpectedly
 * start syncing extended categories. `hosts` is always forced to `true`.
 */
export function normalizeProjectSyncCategories(
  input: unknown,
  fallback: 'legacy' | 'new' | Readonly<ProjectSyncCategories> = 'legacy',
): ProjectSyncCategories {
  const base: Readonly<ProjectSyncCategories> =
    typeof fallback === 'string'
      ? (fallback === 'new' ? DEFAULT_NEW_PROJECT_SYNC_CATEGORIES : LEGACY_PROJECT_SYNC_CATEGORIES)
      : fallback;

  if (!isPlainRecord(input)) {
    return {
      hosts: true,
      credentials: base.credentials,
      snippets: base.snippets,
      notes: base.notes,
      portForwarding: base.portForwarding,
      knownHosts: base.knownHosts,
      sftpBookmarks: base.sftpBookmarks,
      aiRules: base.aiRules,
    };
  }

  return {
    hosts: true,
    credentials: typeof input.credentials === 'boolean' ? input.credentials : base.credentials,
    snippets: typeof input.snippets === 'boolean' ? input.snippets : base.snippets,
    notes: typeof input.notes === 'boolean' ? input.notes : base.notes,
    portForwarding: typeof input.portForwarding === 'boolean' ? input.portForwarding : base.portForwarding,
    knownHosts: typeof input.knownHosts === 'boolean' ? input.knownHosts : base.knownHosts,
    sftpBookmarks: typeof input.sftpBookmarks === 'boolean' ? input.sftpBookmarks : base.sftpBookmarks,
    aiRules: typeof input.aiRules === 'boolean' ? input.aiRules : base.aiRules,
  };
}

/**
 * Resolve effective sync categories for a project record.
 * - Freedom (`id='team'`) and legacy `'bucket'`/`'server'` records without stored
 *   `syncCategories` resolve to `LEGACY_PROJECT_SYNC_CATEGORIES` (G1).
 * - `'github_repo'` records (v2-only) without stored `syncCategories` resolve to
 *   `DEFAULT_NEW_PROJECT_SYNC_CATEGORIES`.
 */
export function resolveProjectSyncCategories(
  project: { id?: string; type?: string; kind?: string; syncCategories?: unknown } | null | undefined,
): ProjectSyncCategories {
  if (!project) return { ...LEGACY_PROJECT_SYNC_CATEGORIES };
  const providerKind = project.kind ?? project.type;
  const fallback: 'legacy' | 'new' =
    project.id !== 'team' && providerKind === 'github_repo' ? 'new' : 'legacy';
  return normalizeProjectSyncCategories(project.syncCategories, fallback);
}

/** Return a copy with one category toggled (`hosts` can never be disabled). */
export function setProjectSyncCategory(
  categories: ProjectSyncCategories,
  key: ProjectSyncCategoryKey,
  enabled: boolean,
): ProjectSyncCategories {
  if (key === 'hosts') return { ...categories, hosts: true };
  return { ...categories, hosts: true, [key]: Boolean(enabled) };
}

export function areProjectSyncCategoriesEqual(
  a: ProjectSyncCategories,
  b: ProjectSyncCategories,
): boolean {
  return PROJECT_SYNC_CATEGORY_KEYS.every((key) => a[key] === b[key]);
}

export function hasAnyExtendedCategoryEnabled(categories: ProjectSyncCategories): boolean {
  return PROJECT_SYNC_EXTENDED_CATEGORY_KEYS.some((key) => categories[key]);
}

/**
 * True when `categories` matches the exact legacy 1.0/1.1.x team sync scope
 * (hosts + credentials + snippets only, all 5 extended categories off).
 */
export function isLegacyCompatCategories(categories: ProjectSyncCategories): boolean {
  return (
    categories.hosts === true
    && categories.credentials === true
    && categories.snippets === true
    && !hasAnyExtendedCategoryEnabled(categories)
  );
}

/**
 * True when a bucket upload must emit the byte-identical 1.0/1.1.x team payload
 * format without any v2 extended fields (G1).
 * - Always true for Freedom (`id='team'`) when no extended categories are enabled.
 * - Always true for any bucket project whose effective categories match legacy defaults.
 */
export function usesLegacyBucketPayloadFormat(
  projectId: string,
  categories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): boolean {
  const normalized = normalizeProjectSyncCategories(categories, 'legacy');
  if (projectId === 'team') {
    return !hasAnyExtendedCategoryEnabled(normalized) && normalized.credentials && normalized.snippets;
  }
  return isLegacyCompatCategories(normalized);
}

export function enabledSyncCategories(categories: ProjectSyncCategories): ProjectSyncCategoryKey[] {
  return PROJECT_SYNC_CATEGORY_KEYS.filter((key) => key === 'hosts' || categories[key]);
}

export function disabledSyncCategories(categories: ProjectSyncCategories): ProjectSyncOptionalCategoryKey[] {
  return PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS.filter((key) => !categories[key]);
}

// ---------------------------------------------------------------------------
// Category <-> entity mapping & no-deletion safety guard
// ---------------------------------------------------------------------------

export type ProjectSyncEntityKey =
  | 'hosts'
  | 'customGroups'
  | 'groupConfigs'
  | 'keys'
  | 'identities'
  | 'proxyProfiles'
  | 'snippets'
  | 'snippetPackages'
  | 'notes'
  | 'noteGroups'
  | 'portForwardingRules'
  | 'knownHosts'
  | 'sftpBookmarks'
  | 'aiRules';

export const PROJECT_SYNC_CATEGORY_ENTITY_KEYS: Readonly<Record<ProjectSyncCategoryKey, readonly ProjectSyncEntityKey[]>> =
  Object.freeze({
    hosts: Object.freeze(['hosts', 'customGroups', 'groupConfigs'] as const),
    credentials: Object.freeze(['keys', 'identities', 'proxyProfiles'] as const),
    snippets: Object.freeze(['snippets', 'snippetPackages'] as const),
    notes: Object.freeze(['notes', 'noteGroups'] as const),
    portForwarding: Object.freeze(['portForwardingRules'] as const),
    knownHosts: Object.freeze(['knownHosts'] as const),
    sftpBookmarks: Object.freeze(['sftpBookmarks'] as const),
    aiRules: Object.freeze(['aiRules'] as const),
  });

const ENTITY_TO_CATEGORY: Readonly<Record<string, ProjectSyncCategoryKey>> = Object.freeze({
  hosts: 'hosts',
  customGroups: 'hosts',
  groupConfigs: 'hosts',
  paths: 'hosts',
  keys: 'credentials',
  identities: 'credentials',
  proxyProfiles: 'credentials',
  snippets: 'snippets',
  snippetPackages: 'snippets',
  notes: 'notes',
  noteGroups: 'notes',
  portForwardingRules: 'portForwarding',
  portForwarding: 'portForwarding',
  knownHosts: 'knownHosts',
  sftpBookmarks: 'sftpBookmarks',
  aiRules: 'aiRules',
});

export function categoryForSyncEntityKey(entityKey: string): ProjectSyncCategoryKey | null {
  return Object.prototype.hasOwnProperty.call(ENTITY_TO_CATEGORY, entityKey)
    ? ENTITY_TO_CATEGORY[entityKey]
    : null;
}

export function isSyncCategoryEnabled(
  categories: ProjectSyncCategories,
  category: ProjectSyncCategoryKey,
): boolean {
  return category === 'hosts' ? true : categories[category] === true;
}

export function isSyncEntityEnabled(
  categories: ProjectSyncCategories,
  entityKey: string,
): boolean {
  const category = categoryForSyncEntityKey(entityKey);
  return category !== null && isSyncCategoryEnabled(categories, category);
}

/**
 * Safety invariant: disabling a category locally stops exchanging that category
 * and MUST NEVER emit deletions/tombstones for it.
 */
export function canEmitDeletionForCategory(
  categories: ProjectSyncCategories,
  category: ProjectSyncCategoryKey,
): boolean {
  return isSyncCategoryEnabled(categories, category);
}

/**
 * Safety invariant at the entity/collection level. Fail-closed: unknown entity
 * keys are never permitted to emit deletions.
 */
export function canEmitDeletionForEntity(
  categories: ProjectSyncCategories,
  entityKey: string,
): boolean {
  const category = categoryForSyncEntityKey(entityKey);
  if (category === null) return false;
  return canEmitDeletionForCategory(categories, category);
}

export interface CategorizedDeletionCandidate {
  category?: ProjectSyncCategoryKey;
  entityType?: string;
  kind?: string;
}

/**
 * Filter outgoing deletion records / tombstones / push delete ops so that any
 * deletion belonging to a locally disabled category is dropped (fail-closed).
 */
export function filterDeletionsByEnabledCategories<T extends CategorizedDeletionCandidate>(
  deletions: readonly T[],
  categories: ProjectSyncCategories,
): T[] {
  return deletions.filter((entry) => {
    if (entry.category !== undefined) {
      return isProjectSyncCategoryKey(entry.category) && canEmitDeletionForCategory(categories, entry.category);
    }
    const entityKey = entry.entityType ?? entry.kind;
    if (typeof entityKey !== 'string' || !entityKey) return false;
    return canEmitDeletionForEntity(categories, entityKey);
  });
}

// ---------------------------------------------------------------------------
// AI safety rules contract (strict zero-secret allowlist)
// ---------------------------------------------------------------------------

/** Only these AI settings fields may ever be synced inside a project. */
export const PROJECT_AI_RULES_ALLOWED_FIELDS = [
  'commandBlocklist',
  'quickMessages',
  'hostPermissions',
] as const;

export type ProjectAiRulesField = (typeof PROJECT_AI_RULES_ALLOWED_FIELDS)[number];

/** Provider/credential fields that MUST NEVER enter project AI rules payloads. */
export const PROJECT_AI_RULES_FORBIDDEN_FIELDS = [
  'providers',
  'apiKey',
  'apiKeys',
  'token',
  'tokens',
  'secret',
  'secrets',
  'webSearchConfig',
  'activeProviderId',
  'activeModelId',
  'agentModelMap',
  'agentProviderMap',
  'agentThinkingMap',
  'externalAgents',
  'defaultAgentId',
] as const;

export interface ProjectAiRulesSlice {
  commandBlocklist?: string[];
  quickMessages?: Array<Record<string, unknown>>;
  hostPermissions?: Array<Record<string, unknown>>;
}

const SECRET_FIELD_PATTERN = /(api[-_]?key|secret|token|password|credential|authorization|bearer)/i;

function stripSecretKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretKeysDeep);
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (SECRET_FIELD_PATTERN.test(key)) continue;
    out[key] = stripSecretKeysDeep(entry);
  }
  return out;
}

/**
 * Pure allowlist sanitizer for project AI rules: keeps only `commandBlocklist`,
 * `quickMessages`, and `hostPermissions`, and recursively strips any key matching
 * secret/API-key patterns.
 */
export function sanitizeProjectAiRules(raw: unknown): ProjectAiRulesSlice {
  if (!isPlainRecord(raw)) return {};
  const out: ProjectAiRulesSlice = {};
  if (Array.isArray(raw.commandBlocklist)) {
    out.commandBlocklist = raw.commandBlocklist.filter((item): item is string => typeof item === 'string');
  }
  if (Array.isArray(raw.quickMessages)) {
    out.quickMessages = raw.quickMessages
      .filter(isPlainRecord)
      .map((item) => stripSecretKeysDeep(item) as Record<string, unknown>);
  }
  if (Array.isArray(raw.hostPermissions)) {
    out.hostPermissions = raw.hostPermissions
      .filter(isPlainRecord)
      .map((item) => stripSecretKeysDeep(item) as Record<string, unknown>);
  }
  return out;
}
