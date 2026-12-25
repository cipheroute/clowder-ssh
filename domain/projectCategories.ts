/**
 * Project-scoped sync categories: pure domain extraction, validation,
 * sanitization, space isolation, and snippet sharing rules (ВС-1..ВС-5).
 *
 * Covers the 6 user-selectable categories beyond base hosts & credentials:
 * - notes (VaultNote[] + noteGroups)
 * - portForwarding (PortForwardingRule[] bound to project hosts)
 * - knownHosts (KnownHost[] matching project host endpoints)
 * - sftpBookmarks (project-scoped SftpBookmark[] bound to project hosts/space)
 * - snippets (project snippet packages + rules ВС-1..ВС-5)
 * - aiRules (sanitized AI safety rules ONLY — hard strip of providers/API keys)
 *
 * Pure: zero I/O, zero storage, zero clock/randomness, never mutates inputs.
 */

import { normalizeGroupTargetPath } from './hostGroupPathMutations';
import { normalizeKnownHost } from './knownHosts';
import type {
  Host,
  KnownHost,
  PortForwardingRule,
  PortForwardingType,
  SftpBookmark,
  Snippet,
  VaultNote,
} from './models';
import {
  canEmitDeletionForCategory,
  canEmitDeletionForEntity,
  categoryForSyncEntityKey,
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  disabledSyncCategories,
  enabledSyncCategories,
  filterDeletionsByEnabledCategories,
  FREEDOM_LEGACY_SYNC_CATEGORIES,
  hasAnyExtendedCategoryEnabled,
  isLegacyCompatCategories,
  isSyncCategoryEnabled,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  normalizeProjectSyncCategories,
  PROJECT_AI_RULES_ALLOWED_FIELDS,
  PROJECT_AI_RULES_FORBIDDEN_FIELDS,
  PROJECT_SYNC_CATEGORY_KEYS,
  PROJECT_SYNC_EXTENDED_CATEGORY_KEYS,
  PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS,
  sanitizeProjectAiRules,
  usesLegacyBucketPayloadFormat,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
  type ProjectSyncCategoryKey,
  type ProjectSyncExtendedCategoryKey,
  type ProjectSyncOptionalCategoryKey,
  type ProjectSyncProviderKind,
} from './projectSyncScope';
import type { AIPermissionMode } from '../infrastructure/ai/types';
import {
  isValidQuickMessageSlug,
  normalizeQuickMessageSlug,
  QUICK_MESSAGE_LIMITS,
} from '../infrastructure/ai/quickMessages';

// ---------------------------------------------------------------------------
// Re-exported category contracts from domain/projectSyncScope.ts
// ---------------------------------------------------------------------------

export {
  canEmitDeletionForCategory,
  canEmitDeletionForEntity,
  categoryForSyncEntityKey,
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  disabledSyncCategories,
  enabledSyncCategories,
  filterDeletionsByEnabledCategories,
  FREEDOM_LEGACY_SYNC_CATEGORIES,
  hasAnyExtendedCategoryEnabled,
  isLegacyCompatCategories,
  isSyncCategoryEnabled,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  normalizeProjectSyncCategories,
  PROJECT_AI_RULES_ALLOWED_FIELDS,
  PROJECT_AI_RULES_FORBIDDEN_FIELDS,
  PROJECT_SYNC_CATEGORY_KEYS,
  PROJECT_SYNC_EXTENDED_CATEGORY_KEYS,
  PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS,
  sanitizeProjectAiRules,
  usesLegacyBucketPayloadFormat,
};

export type {
  ProjectSyncCategories,
  ProjectSyncCategoriesInput,
  ProjectSyncCategoryKey,
  ProjectSyncExtendedCategoryKey,
  ProjectSyncOptionalCategoryKey,
  ProjectSyncProviderKind,
};

/** Alias preserved for callers referencing extended v2 optional categories. */
export type ProjectOptionalCategoryKey = ProjectSyncExtendedCategoryKey;
export const PROJECT_OPTIONAL_CATEGORY_KEYS = PROJECT_SYNC_EXTENDED_CATEGORY_KEYS;

/**
 * True when category config matches 1.0/1.1 legacy Freedom behavior (no v2
 * extra category keys should be added to bucket payloads — invariant G1).
 */
export function isLegacyProjectSyncCategories(
  input?: ProjectSyncCategoriesInput | ProjectSyncCategories | null,
): boolean {
  if (input == null) return true;
  return isLegacyCompatCategories(normalizeProjectSyncCategories(input, 'legacy'));
}

const normalizeScopeGroupPath = (value: unknown): string =>
  typeof value === 'string' ? normalizeGroupTargetPath(value) : '';

const isPathAtOrUnder = (path: unknown, root: unknown): boolean => {
  const scope = normalizeScopeGroupPath(root);
  if (!scope) return false;
  const normalized = normalizeScopeGroupPath(path);
  if (!normalized) return false;
  return normalized === scope || normalized.startsWith(`${scope}/`);
};

// ---------------------------------------------------------------------------
// Domain models for project categories
// ---------------------------------------------------------------------------

export interface ProjectSftpBookmark extends SftpBookmark {
  /** Project host id this bookmark belongs to (host-bound bookmark). */
  hostId?: string;
  /** Project group/space path this bookmark belongs to (space-scoped bookmark). */
  group?: string;
  /** Optional project uid/id tag for space-scoped bookmarks. */
  projectId?: string;
}

export interface ProjectAIHostPermission {
  hostId: string;
  mode: AIPermissionMode;
  allowedCommands?: string[];
  blockedCommands?: string[];
  allowFileWrite?: boolean;
  maxConcurrentCommands?: number;
}

export interface ProjectAIQuickMessage {
  id: string;
  name: string;
  slug: string;
  content: string;
  description?: string;
  group?: string;
  projectId?: string;
}

export interface ProjectAIRules {
  commandBlocklist?: string[];
  quickMessages?: ProjectAIQuickMessage[];
  hostPermissions?: ProjectAIHostPermission[];
}

export interface ProjectCategoryPayload {
  notes?: VaultNote[];
  noteGroups?: string[];
  portForwardingRules?: PortForwardingRule[];
  knownHosts?: KnownHost[];
  sftpBookmarks?: ProjectSftpBookmark[];
  snippets?: Snippet[];
  snippetPackages?: string[];
  aiRules?: ProjectAIRules;
}

export interface ProjectCategoryScope {
  groupPath: string;
  otherGroupPaths?: readonly string[];
  projectId?: string;
  projectHosts?: readonly Host[];
}

export interface ProjectCategoryScopeContext {
  readonly groupPath: string;
  readonly otherGroupPaths: readonly string[];
  readonly projectId?: string;
  readonly projectHosts: readonly Host[];
  readonly projectHostIds: ReadonlySet<string>;
  /** Exact normalized "hostname:port" keys for connectable SSH project hosts. */
  readonly projectEndpoints: ReadonlySet<string>;
  readonly windowsHostIds: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// Shared utilities (canonical ordering & scope matching)
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

export const compareCategoryText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Deep copy with object keys sorted and undefined fields omitted. */
export function canonicalizeCategoryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeCategoryValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareCategoryText)) {
      if (record[key] !== undefined) out[key] = canonicalizeCategoryValue(record[key]);
    }
    return out;
  }
  return value;
}

export function canonicalCategoryJson(value: unknown): string {
  return JSON.stringify(canonicalizeCategoryValue(value));
}

function cleanUniqueStrings(values: unknown, options: { sort?: boolean } = {}): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const set = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) set.add(trimmed);
  }
  if (set.size === 0) return undefined;
  const arr = [...set];
  if (options.sort) arr.sort(compareCategoryText);
  return arr;
}

/**
 * True when `path` is the project's group or a descendant, excluding any
 * nested subtree owned by another project (`otherGroupPaths`, rule 3.2).
 */
export function isPathInProjectCategoryScope(
  path: unknown,
  scope: Pick<ProjectCategoryScope, 'groupPath' | 'otherGroupPaths'>,
): boolean {
  const own = normalizeScopeGroupPath(scope.groupPath);
  if (!own) return false;
  if (!isPathAtOrUnder(path, own)) return false;
  for (const other of scope.otherGroupPaths ?? []) {
    const otherPath = normalizeScopeGroupPath(other);
    if (otherPath && otherPath !== own && isPathAtOrUnder(otherPath, own) && isPathAtOrUnder(path, otherPath)) {
      return false;
    }
  }
  return true;
}

const isValidPort = (port: unknown): port is number =>
  typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;

/**
 * Normalize a known_hosts / SSH hostname pattern. Rejects hashed (`|1|...`)
 * and wildcard (`*`, `?`) entries so personal hosts can never match by accident.
 */
export function normalizeKnownHostPattern(
  hostname: unknown,
): { hostname: string; embeddedPort?: number } | null {
  if (typeof hostname !== 'string') return null;
  let raw = hostname.trim().toLowerCase();
  if (!raw) return null;
  // Reject hashed known_hosts entries, wildcards, negations, or comma-lists.
  if (raw.startsWith('|') || /[*?!,\s]/.test(raw)) return null;

  let embeddedPort: number | undefined;
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close === -1) return null;
    const inner = raw.slice(1, close).trim();
    const rest = raw.slice(close + 1).trim();
    if (!inner) return null;
    if (rest) {
      if (!rest.startsWith(':')) return null;
      const parsed = Number(rest.slice(1));
      if (!isValidPort(parsed)) return null;
      embeddedPort = parsed;
    }
    raw = inner;
  }

  return raw ? { hostname: raw, embeddedPort } : null;
}

export function knownHostEndpointKey(hostname: string, port: number): string {
  return `${hostname.trim().toLowerCase()}:${port}`;
}

export function knownHostSelectorKey(
  knownHost: Pick<KnownHost, 'hostname' | 'port' | 'keyType'>,
): string {
  const parsed = normalizeKnownHostPattern(knownHost.hostname);
  const host = parsed ? parsed.hostname : String(knownHost.hostname ?? '').trim().toLowerCase();
  const port = parsed?.embeddedPort ?? (isValidPort(knownHost.port) ? knownHost.port : 22);
  const keyType = typeof knownHost.keyType === 'string' ? knownHost.keyType.trim() : '';
  return `${host}:${port}:${keyType}`;
}

function isSshCompatibleHost(host: Host): boolean {
  if (!host || typeof host.hostname !== 'string' || !host.hostname.trim()) return false;
  if (host.protocol === 'local' || host.protocol === 'serial' || host.protocol === 'telnet') return false;
  return true;
}

/**
 * Resolve a `ProjectCategoryScope` into validated project host IDs and
 * normalized SSH endpoints. Always re-filters hosts against `scope` so a
 * personal host can never expand the project's trust boundary.
 */
export function resolveProjectCategoryScope(
  scope: ProjectCategoryScope,
  allHosts?: readonly Host[],
): ProjectCategoryScopeContext {
  const groupPath = normalizeScopeGroupPath(scope.groupPath);
  const otherGroupPaths = (scope.otherGroupPaths ?? [])
    .map((path) => normalizeScopeGroupPath(path))
    .filter(Boolean);
  const projectId = isNonEmptyString(scope.projectId) ? scope.projectId.trim() : undefined;

  const candidateHosts = scope.projectHosts ?? allHosts ?? [];
  const projectHosts: Host[] = [];
  const projectHostIds = new Set<string>();
  const projectEndpoints = new Set<string>();
  const windowsHostIds = new Set<string>();

  const checkScope = { groupPath, otherGroupPaths };
  for (const host of candidateHosts) {
    if (!isRecord(host) || !isNonEmptyString(host.id)) continue;
    if (!isPathInProjectCategoryScope(host.group, checkScope)) continue;
    if (projectHostIds.has(host.id)) continue;
    projectHosts.push(host);
    projectHostIds.add(host.id);
    if (host.os === 'windows' || host.osOverride === 'windows') {
      windowsHostIds.add(host.id);
    }
    if (isSshCompatibleHost(host)) {
      const parsed = normalizeKnownHostPattern(host.hostname);
      if (parsed) {
        const port = parsed.embeddedPort ?? (isValidPort(host.port) ? host.port : 22);
        projectEndpoints.add(knownHostEndpointKey(parsed.hostname, port));
      }
    }
  }

  return {
    groupPath,
    otherGroupPaths,
    ...(projectId ? { projectId } : {}),
    projectHosts,
    projectHostIds,
    projectEndpoints,
    windowsHostIds,
  };
}

// ---------------------------------------------------------------------------
// 1. Notes (VaultNote[] + noteGroups)
// ---------------------------------------------------------------------------

export function isNoteInProjectScope(
  note: Pick<VaultNote, 'group'> | null | undefined,
  scope: Pick<ProjectCategoryScope, 'groupPath' | 'otherGroupPaths'>,
): boolean {
  if (!note || !isNonEmptyString(note.group)) return false;
  return isPathInProjectCategoryScope(note.group, scope);
}

/**
 * Validate and sanitize a single VaultNote for project sync:
 * - Requires `group` inside the project's space.
 * - Strips device-local `order`.
 * - Filters `linkedHostIds` strictly to project hosts (never leaks personal host ids).
 */
export function sanitizeProjectNote(
  raw: unknown,
  ctx: ProjectCategoryScopeContext,
): VaultNote | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.id)) return null;
  const group = normalizeScopeGroupPath(raw.group);
  if (!group || !isPathInProjectCategoryScope(group, ctx)) return null;

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const content = typeof raw.content === 'string' ? raw.content : '';
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt;

  const tags = cleanUniqueStrings(raw.tags, { sort: true });
  const linkedHostIds = Array.isArray(raw.linkedHostIds)
    ? [...new Set(
        raw.linkedHostIds
          .filter((id): id is string => typeof id === 'string' && ctx.projectHostIds.has(id)),
      )].sort(compareCategoryText)
    : [];

  const sanitized: VaultNote = {
    id: raw.id.trim(),
    title,
    content,
    group,
    createdAt,
    updatedAt,
  };
  if (tags && tags.length > 0) sanitized.tags = tags;
  if (linkedHostIds.length > 0) sanitized.linkedHostIds = linkedHostIds;
  if (raw.isPinned === true) sanitized.isPinned = true;
  return sanitized;
}

export function extractProjectNotes(
  notes: readonly VaultNote[] | undefined,
  noteGroups: readonly string[] | undefined,
  ctx: ProjectCategoryScopeContext,
): { notes: VaultNote[]; noteGroups: string[] } {
  const byId = new Map<string, VaultNote>();
  for (const raw of notes ?? []) {
    const clean = sanitizeProjectNote(raw, ctx);
    if (clean && !byId.has(clean.id)) byId.set(clean.id, clean);
  }
  const groupSet = new Set<string>();
  for (const path of noteGroups ?? []) {
    const normalized = normalizeScopeGroupPath(path);
    if (normalized && isPathInProjectCategoryScope(normalized, ctx)) {
      groupSet.add(normalized);
    }
  }
  for (const note of byId.values()) {
    if (note.group) groupSet.add(note.group);
  }

  return {
    notes: [...byId.values()].sort((a, b) => compareCategoryText(a.id, b.id)),
    noteGroups: [...groupSet].sort(compareCategoryText),
  };
}

// ---------------------------------------------------------------------------
// 2. Port Forwarding (PortForwardingRule[])
// ---------------------------------------------------------------------------

const VALID_PORT_FORWARDING_TYPES = new Set<PortForwardingType>(['local', 'remote', 'dynamic']);

export function isPortForwardingRuleInProjectScope(
  rule: Pick<PortForwardingRule, 'hostId'> | null | undefined,
  ctx: Pick<ProjectCategoryScopeContext, 'projectHostIds'>,
): boolean {
  return Boolean(rule && typeof rule.hostId === 'string' && ctx.projectHostIds.has(rule.hostId));
}

/**
 * Validate and sanitize a PortForwardingRule for project sync:
 * - Strictly requires `hostId` in `ctx.projectHostIds`.
 * - Strips runtime/device-local fields (`order`, `lastUsedAt`, `error`) and
 *   resets `status` to `'inactive'`.
 */
export function sanitizeProjectPortForwardingRule(
  raw: unknown,
  ctx: ProjectCategoryScopeContext,
): PortForwardingRule | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.id)) return null;
  if (typeof raw.hostId !== 'string' || !ctx.projectHostIds.has(raw.hostId)) return null;
  if (typeof raw.type !== 'string' || !VALID_PORT_FORWARDING_TYPES.has(raw.type as PortForwardingType)) return null;
  if (!isValidPort(raw.localPort)) return null;
  const bindAddress = typeof raw.bindAddress === 'string' && raw.bindAddress.trim()
    ? raw.bindAddress.trim()
    : '127.0.0.1';
  let remotePort: number | undefined;
  if (raw.remotePort !== undefined) {
    if (!isValidPort(raw.remotePort)) return null;
    remotePort = raw.remotePort;
  }

  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
  const sanitized: PortForwardingRule = {
    id: raw.id.trim(),
    label: typeof raw.label === 'string' ? raw.label.trim() : '',
    type: raw.type as PortForwardingType,
    localPort: raw.localPort,
    bindAddress,
    hostId: raw.hostId,
    status: 'inactive',
    createdAt,
  };
  if (typeof raw.remoteHost === 'string' && raw.remoteHost.trim()) {
    sanitized.remoteHost = raw.remoteHost.trim();
  }
  if (remotePort !== undefined) {
    sanitized.remotePort = remotePort;
  }
  if (typeof raw.autoStart === 'boolean') {
    sanitized.autoStart = raw.autoStart;
  }
  return sanitized;
}

export function extractProjectPortForwardingRules(
  rules: readonly PortForwardingRule[] | undefined,
  ctx: ProjectCategoryScopeContext,
): PortForwardingRule[] {
  const byId = new Map<string, PortForwardingRule>();
  for (const raw of rules ?? []) {
    const clean = sanitizeProjectPortForwardingRule(raw, ctx);
    if (clean && !byId.has(clean.id)) byId.set(clean.id, clean);
  }
  return [...byId.values()].sort((a, b) => compareCategoryText(a.id, b.id));
}

// ---------------------------------------------------------------------------
// 3. Known Hosts (KnownHost[])
// ---------------------------------------------------------------------------

export function isKnownHostInProjectScope(
  knownHost: Pick<KnownHost, 'hostname' | 'port'> | null | undefined,
  ctx: Pick<ProjectCategoryScopeContext, 'projectEndpoints'>,
): boolean {
  if (!knownHost) return false;
  const parsed = normalizeKnownHostPattern(knownHost.hostname);
  if (!parsed) return false;
  const port = parsed.embeddedPort ?? (isValidPort(knownHost.port) ? knownHost.port : null);
  if (port === null) return false;
  return ctx.projectEndpoints.has(knownHostEndpointKey(parsed.hostname, port));
}

/**
 * Validate and sanitize a KnownHost for project sync:
 * - Exact normalized `(hostname, port)` match against a project SSH host.
 * - Rejects hashed/wildcard host patterns.
 * - Normalizes `fingerprint` / `keyType`.
 * - Strips device-local `order`, `lastSeen`, and out-of-project `convertedToHostId`.
 */
export function sanitizeProjectKnownHost(
  raw: unknown,
  ctx: ProjectCategoryScopeContext,
): KnownHost | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.id)) return null;
  const parsed = normalizeKnownHostPattern(raw.hostname);
  if (!parsed) return null;
  const port = parsed.embeddedPort ?? (isValidPort(raw.port) ? raw.port : null);
  if (port === null) return null;
  if (!ctx.projectEndpoints.has(knownHostEndpointKey(parsed.hostname, port))) return null;
  if (!isNonEmptyString(raw.publicKey)) return null;

  const discoveredAt = typeof raw.discoveredAt === 'number' && Number.isFinite(raw.discoveredAt)
    ? raw.discoveredAt
    : 0;
  const baseRecord: KnownHost = {
    id: raw.id.trim(),
    hostname: parsed.hostname,
    port,
    keyType: typeof raw.keyType === 'string' ? raw.keyType.trim() : '',
    publicKey: raw.publicKey.trim(),
    ...(isNonEmptyString(raw.fingerprint) ? { fingerprint: raw.fingerprint.trim() } : {}),
    discoveredAt,
  };
  const normalized = normalizeKnownHost(baseRecord);
  if (!isNonEmptyString(normalized.keyType)) return null;

  const sanitized: KnownHost = {
    id: normalized.id,
    hostname: parsed.hostname,
    port,
    keyType: normalized.keyType.trim(),
    publicKey: normalized.publicKey,
    discoveredAt,
  };
  if (isNonEmptyString(normalized.fingerprint)) {
    sanitized.fingerprint = normalized.fingerprint.trim();
  }
  if (typeof raw.convertedToHostId === 'string' && ctx.projectHostIds.has(raw.convertedToHostId)) {
    sanitized.convertedToHostId = raw.convertedToHostId;
  }
  return sanitized;
}

export function extractProjectKnownHosts(
  knownHosts: readonly KnownHost[] | undefined,
  ctx: ProjectCategoryScopeContext,
): KnownHost[] {
  const bySelector = new Map<string, KnownHost>();
  for (const raw of knownHosts ?? []) {
    const clean = sanitizeProjectKnownHost(raw, ctx);
    if (!clean) continue;
    const selector = knownHostSelectorKey(clean);
    if (!bySelector.has(selector)) bySelector.set(selector, clean);
  }
  return [...bySelector.values()].sort((a, b) =>
    compareCategoryText(knownHostSelectorKey(a), knownHostSelectorKey(b)),
  );
}

// ---------------------------------------------------------------------------
// 4. SFTP Bookmarks (ProjectSftpBookmark[])
// ---------------------------------------------------------------------------

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH_RE = /^\\\\/;
const FILE_URI_RE = /^file:\/\//i;
const LOCAL_MAC_USER_PATH_RE = /^\/Users\/[^/]+(?:\/|$)/;

/**
 * True when a path looks like a device-local filesystem path rather than a
 * shared project server SFTP path. Windows drive paths are allowed ONLY when
 * explicitly bound to a Windows project host (`allowWindowsPath: true`).
 */
export function isPersonalLocalSftpPath(
  path: unknown,
  options: { allowWindowsPath?: boolean } = {},
): boolean {
  if (typeof path !== 'string') return true;
  const trimmed = path.trim();
  if (!trimmed) return true;
  if (trimmed.includes('\0')) return true;
  if (FILE_URI_RE.test(trimmed)) return true;
  if (WINDOWS_UNC_PATH_RE.test(trimmed)) return true;
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) {
    return options.allowWindowsPath !== true;
  }
  if (LOCAL_MAC_USER_PATH_RE.test(trimmed)) return true;
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return true;
  return false;
}

export function isSftpBookmarkInProjectScope(
  raw: unknown,
  ctx: ProjectCategoryScopeContext,
): boolean {
  if (!isRecord(raw)) return false;
  if (raw.isLocal === true || raw.scope === 'local' || raw.hostId === 'local') return false;
  // Unscoped global bookmarks are personal (syncPayload.settings.sftpGlobalBookmarks).
  if (raw.global === true && !raw.hostId && !raw.group && !raw.projectId) return false;

  const hasHostId = isNonEmptyString(raw.hostId);
  const hasGroup = isNonEmptyString(raw.group);
  const hasProjectId = isNonEmptyString(raw.projectId);

  if (!hasHostId && !hasGroup && !hasProjectId) return false;

  // Reject any foreign hostId, foreign group, or foreign projectId even if another tag matches.
  if (hasHostId && !ctx.projectHostIds.has((raw.hostId as string).trim())) return false;
  if (hasGroup && !isPathInProjectCategoryScope(raw.group, ctx)) return false;
  if (hasProjectId && (!ctx.projectId || (raw.projectId as string).trim() !== ctx.projectId)) return false;

  const allowWindowsPath = hasHostId && ctx.windowsHostIds.has((raw.hostId as string).trim());
  if (isPersonalLocalSftpPath(raw.path, { allowWindowsPath })) return false;

  return true;
}

/**
 * Validate and sanitize a project SFTP bookmark via strict allowlist.
 * Never leaks personal local paths, unscoped global bookmarks, or personal host bookmarks.
 */
export function sanitizeProjectSftpBookmark(
  raw: unknown,
  ctx: ProjectCategoryScopeContext,
): ProjectSftpBookmark | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.id)) return null;
  if (!isSftpBookmarkInProjectScope(raw, ctx)) return null;

  const path = (raw.path as string).trim();
  const label = isNonEmptyString(raw.label) ? (raw.label as string).trim() : path;
  const sanitized: ProjectSftpBookmark = {
    id: (raw.id as string).trim(),
    path,
    label,
  };
  if (isNonEmptyString(raw.hostId)) {
    sanitized.hostId = (raw.hostId as string).trim();
  }
  if (isNonEmptyString(raw.group)) {
    sanitized.group = normalizeScopeGroupPath(raw.group);
  }
  if (isNonEmptyString(raw.projectId) && ctx.projectId) {
    sanitized.projectId = ctx.projectId;
  }
  return sanitized;
}

/** Extract sanitized SFTP bookmarks attached directly to project Host records. */
export function extractProjectHostSftpBookmarks(
  hosts: readonly Host[] | undefined,
  ctx: ProjectCategoryScopeContext,
): ProjectSftpBookmark[] {
  const byId = new Map<string, ProjectSftpBookmark>();
  for (const host of hosts ?? []) {
    if (!host || !ctx.projectHostIds.has(host.id)) continue;
    for (const bm of host.sftpBookmarks ?? []) {
      const clean = sanitizeProjectSftpBookmark({ ...bm, hostId: host.id, global: undefined }, ctx);
      if (clean && !byId.has(clean.id)) byId.set(clean.id, clean);
    }
  }
  return [...byId.values()].sort((a, b) => compareCategoryText(a.id, b.id));
}

export function extractProjectSftpBookmarks(
  bookmarks: readonly ProjectSftpBookmark[] | undefined,
  ctx: ProjectCategoryScopeContext,
  options: { includeHostBookmarks?: boolean } = {},
): ProjectSftpBookmark[] {
  const byId = new Map<string, ProjectSftpBookmark>();
  for (const raw of bookmarks ?? []) {
    const clean = sanitizeProjectSftpBookmark(raw, ctx);
    if (clean && !byId.has(clean.id)) byId.set(clean.id, clean);
  }
  if (options.includeHostBookmarks) {
    for (const bm of extractProjectHostSftpBookmarks(ctx.projectHosts, ctx)) {
      if (!byId.has(bm.id)) byId.set(bm.id, bm);
    }
  }
  return [...byId.values()].sort((a, b) => compareCategoryText(a.id, b.id));
}

/** Remove `sftpBookmarks` from a Host when the sftpBookmarks category is disabled. */
export function stripHostSftpBookmarks(host: Host): Host {
  if (!Object.prototype.hasOwnProperty.call(host, 'sftpBookmarks')) return host;
  const { sftpBookmarks: _sftpBookmarks, ...rest } = host;
  return rest as Host;
}

/**
 * Sanitize per-host `Host.sftpBookmarks` against project scope and personal
 * local-path rules (strips `~/...`, `file://`, `/Users/...`, `isLocal`, etc.).
 */
export function sanitizeHostSftpBookmarks(host: Host, ctx: ProjectCategoryScopeContext): Host {
  if (!Array.isArray(host.sftpBookmarks) || host.sftpBookmarks.length === 0) return host;
  const clean = host.sftpBookmarks
    .map((bm) => sanitizeProjectSftpBookmark({ ...bm, hostId: host.id, global: undefined }, ctx))
    .filter((bm): bm is ProjectSftpBookmark => bm !== null)
    .map(({ id, path, label }) => ({ id, path, label }));
  return clean.length > 0 ? { ...host, sftpBookmarks: clean } : stripHostSftpBookmarks(host);
}

/**
 * Keep each host's existing `sftpBookmarks` from `sourceHosts` (by host id)
 * onto `targetHosts` — used when the `sftpBookmarks` category is disabled so
 * neither push nor pull overwrites bookmarks on either side.
 */
export function preserveHostSftpBookmarks(
  targetHosts: readonly Host[],
  sourceHosts: readonly Host[] | undefined,
): Host[] {
  if (!sourceHosts || sourceHosts.length === 0) return [...targetHosts];
  const byId = new Map<string, SftpBookmark[]>();
  for (const host of sourceHosts) {
    if (host && typeof host.id === 'string' && Array.isArray(host.sftpBookmarks) && host.sftpBookmarks.length > 0 && !byId.has(host.id)) {
      byId.set(host.id, host.sftpBookmarks);
    }
  }
  if (byId.size === 0) return [...targetHosts];
  return targetHosts.map((host) => {
    const saved = byId.get(host.id);
    if (!saved) return host;
    return { ...host, sftpBookmarks: saved };
  });
}

// ---------------------------------------------------------------------------
// 5. Snippets + Rules ВС-1..ВС-5
// ---------------------------------------------------------------------------

export function isSnippetInProjectScope(
  snippet: Pick<Snippet, 'package'> | null | undefined,
  scope: Pick<ProjectCategoryScope, 'groupPath' | 'otherGroupPaths'>,
): boolean {
  if (!snippet || !isNonEmptyString(snippet.package)) return false;
  return isPathInProjectCategoryScope(snippet.package, scope);
}

/**
 * Rule ВС-1: A project snippet with "run on all hosts" (`targetsAllHosts: true`)
 * MUST NEVER run on personal hosts or other projects' hosts. On extract and on
 * receive, `targetsAllHosts` is cleared and materialized into `targetGroups`
 * containing strictly this project's `groupPath`. Unscoped `onOutput` project
 * triggers are similarly bound to `[ctx.groupPath]` so they cannot fire on
 * personal terminal sessions.
 */
export function enforceProjectSnippetRunAllScope(
  snippet: Snippet,
  ctx: Pick<ProjectCategoryScopeContext, 'groupPath' | 'otherGroupPaths' | 'projectHostIds'>,
): Snippet {
  const inScopeTargets = Array.isArray(snippet.targets)
    ? [...new Set(snippet.targets.filter((id) => typeof id === 'string' && ctx.projectHostIds.has(id)))].sort(compareCategoryText)
    : [];
  const inScopeGroups = Array.isArray(snippet.targetGroups)
    ? [...new Set(
        snippet.targetGroups
          .map((path) => normalizeScopeGroupPath(path))
          .filter((path) => path && isPathInProjectCategoryScope(path, ctx)),
      )].sort(compareCategoryText)
    : [];

  const needsProjectGroupScope =
    snippet.targetsAllHosts === true
    || (snippet.trigger === 'onOutput' && inScopeTargets.length === 0 && inScopeGroups.length === 0);

  const finalGroups = needsProjectGroupScope && ctx.groupPath
    ? [...new Set([ctx.groupPath, ...inScopeGroups])].sort(compareCategoryText)
    : inScopeGroups;

  const {
    targetsAllHosts: _removedAllHosts,
    targets: _oldTargets,
    targetGroups: _oldTargetGroups,
    ...rest
  } = snippet;

  const next: Snippet = { ...rest };
  if (inScopeTargets.length > 0) next.targets = inScopeTargets;
  if (finalGroups.length > 0) next.targetGroups = finalGroups;
  return next;
}

/**
 * Rule ВС-1 runtime resolver: resolves the connectable hosts a project snippet
 * is allowed to run on — strictly limited to hosts inside THIS project's space
 * (even if a raw snippet still carries `targetsAllHosts: true`).
 */
export function resolveProjectSnippetTargetHosts(
  snippet: Snippet,
  allHosts: readonly Host[],
  ctx: ProjectCategoryScopeContext,
): Host[] {
  const scoped = enforceProjectSnippetRunAllScope(snippet, ctx);
  const targetIdSet = new Set(scoped.targets ?? []);
  const targetGroups = scoped.targetGroups ?? [];

  return allHosts.filter((host) => {
    if (!host || host.protocol === 'serial') return false;
    if (!ctx.projectHostIds.has(host.id)) return false;
    if (!isPathInProjectCategoryScope(host.group, ctx)) return false;
    if (targetIdSet.has(host.id)) return true;
    return targetGroups.some((groupPath) => isPathAtOrUnder(host.group, groupPath));
  });
}

/**
 * Validate and sanitize a Snippet for project sync:
 * - Requires `package` in project scope.
 * - Strips device-local `order`, personal `targets`, personal `targetGroups`.
 * - Enforces Rule ВС-1 (`targetsAllHosts` -> project-scoped `targetGroups`).
 */
export function sanitizeProjectSnippet(
  raw: unknown,
  ctx: ProjectCategoryScopeContext,
): Snippet | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.id)) return null;
  const pkg = normalizeScopeGroupPath(raw.package);
  if (!pkg || !isPathInProjectCategoryScope(pkg, ctx)) return null;
  if (typeof raw.command !== 'string') return null;

  const { order: _order, ...copy } = raw as unknown as Snippet;
  const base: Snippet = {
    ...copy,
    id: (raw.id as string).trim(),
    label: typeof raw.label === 'string' ? raw.label : '',
    command: raw.command,
    package: pkg,
  };
  const tags = cleanUniqueStrings(raw.tags, { sort: true });
  if (tags) base.tags = tags;
  else delete base.tags;

  return enforceProjectSnippetRunAllScope(base, ctx);
}

export function extractProjectSnippets(
  snippets: readonly Snippet[] | undefined,
  snippetPackages: readonly string[] | undefined,
  ctx: ProjectCategoryScopeContext,
): { snippets: Snippet[]; snippetPackages: string[] } {
  const byId = new Map<string, Snippet>();
  for (const raw of snippets ?? []) {
    const clean = sanitizeProjectSnippet(raw, ctx);
    if (clean && !byId.has(clean.id)) byId.set(clean.id, clean);
  }
  const pkgSet = new Set<string>();
  for (const path of snippetPackages ?? []) {
    const normalized = normalizeScopeGroupPath(path);
    if (normalized && isPathInProjectCategoryScope(normalized, ctx)) {
      pkgSet.add(normalized);
    }
  }
  for (const snippet of byId.values()) {
    if (snippet.package) pkgSet.add(snippet.package);
  }
  return {
    snippets: [...byId.values()].sort((a, b) => compareCategoryText(a.id, b.id)),
    snippetPackages: [...pkgSet].sort(compareCategoryText),
  };
}

export interface ProjectSnippetDescriptor {
  id: string;
  name: string;
  groupPath: string;
  otherGroupPaths?: readonly string[];
}

export interface ProjectSnippetPersonalAssignmentDecision {
  allowed: boolean;
  directReferenceWithoutCopy: boolean;
  requiresSharedEditWarning: boolean;
  requiresRoleWarning: boolean;
  canEditOrMove: boolean;
}

/**
 * Rule ВС-2 (and 12.x.11 for role-based providers):
 * - On bucket projects, assigning a project snippet directly to a personal host
 *   is allowed without copying, with a warning that teammate edits propagate.
 * - On role-based providers (`server` / `github_repo`), viewers cannot edit or
 *   move project snippets and cross-space assignment carries a role warning.
 */
export function evaluateProjectSnippetOnPersonalHost(options: {
  providerKind: ProjectSyncProviderKind;
  role?: 'owner' | 'editor' | 'viewer';
}): ProjectSnippetPersonalAssignmentDecision {
  const isRoleBased = options.providerKind === 'server' || options.providerKind === 'github_repo';
  const isViewer = isRoleBased && options.role === 'viewer';
  return {
    allowed: true,
    directReferenceWithoutCopy: true,
    requiresSharedEditWarning: true,
    requiresRoleWarning: isRoleBased,
    canEditOrMove: !isViewer,
  };
}

/**
 * Rule ВС-2 host picker ordering:
 * - For a project host: that project's snippets first (`primary`), others after (`secondary`).
 * - For a personal host: personal snippets first (`primary`), project snippets after (`secondary`).
 */
export function orderSnippetsForHostPicker(
  snippets: readonly Snippet[],
  host: Pick<Host, 'group'>,
  projects: readonly ProjectSnippetDescriptor[],
): { primary: Snippet[]; secondary: Snippet[] } {
  const hostProject = projects.find((project) =>
    isPathInProjectCategoryScope(host.group, {
      groupPath: project.groupPath,
      otherGroupPaths: project.otherGroupPaths,
    }),
  );

  const primary: Snippet[] = [];
  const secondary: Snippet[] = [];

  for (const snippet of snippets) {
    if (hostProject) {
      const inHostProject = isSnippetInProjectScope(snippet, {
        groupPath: hostProject.groupPath,
        otherGroupPaths: hostProject.otherGroupPaths,
      });
      (inHostProject ? primary : secondary).push(snippet);
    } else {
      const inAnyProject = projects.some((project) =>
        isSnippetInProjectScope(snippet, {
          groupPath: project.groupPath,
          otherGroupPaths: project.otherGroupPaths,
        }),
      );
      (inAnyProject ? secondary : primary).push(snippet);
    }
  }
  return { primary, secondary };
}

export interface AiSnippetCreationEvaluation {
  allowed: boolean;
  inProject: boolean;
  projectId?: string;
  projectName?: string;
  requiresVisibilityNotice: boolean;
}

/**
 * Rule ВС-3: AI agent may create a snippet inside a project package ONLY when
 * the package path is explicitly specified; when it lands in a project, a
 * visibility notice is required ("visible to all members").
 */
export function evaluateAiSnippetCreationTarget(
  packagePath: string | undefined,
  projects: readonly ProjectSnippetDescriptor[],
  options: { explicitPackageRequested?: boolean } = {},
): AiSnippetCreationEvaluation {
  const normalized = normalizeScopeGroupPath(packagePath);
  if (!normalized) {
    return { allowed: true, inProject: false, requiresVisibilityNotice: false };
  }
  const matched = projects.find((project) =>
    isPathInProjectCategoryScope(normalized, {
      groupPath: project.groupPath,
      otherGroupPaths: project.otherGroupPaths,
    }),
  );
  if (!matched) {
    return { allowed: true, inProject: false, requiresVisibilityNotice: false };
  }
  const explicit = options.explicitPackageRequested !== false;
  return {
    allowed: explicit,
    inProject: true,
    projectId: matched.id,
    projectName: matched.name,
    requiresVisibilityNotice: explicit,
  };
}

const LIKELY_INLINE_SECRET_RE =
  /(?:api[_-]?key|secret|token|password|passwd|bearer\s+[a-z0-9._-]{8,}|ghp_[a-zA-Z0-9]{20,}|sk-[a-zA-Z0-9_-]{16,}|-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----)/i;

export interface SnippetShareSecurityNotice {
  warnsSharedWithMembers: boolean;
  warnsAiProviderAccess: boolean;
  possibleSecretDetected: boolean;
}

/**
 * Rule ВС-4: Creating or moving a snippet into a project always warns that
 * members and AI agents (sending snippet text to external AI providers) can
 * read it, and flags obvious inline secrets/tokens.
 */
export function evaluateSnippetShareSecurityNotice(
  action: 'createInProject' | 'moveToProject' | 'makePersonal',
  snippet: Pick<Snippet, 'command' | 'description' | 'label'>,
): SnippetShareSecurityNotice {
  const sharing = action === 'createInProject' || action === 'moveToProject';
  const body = `${snippet.label ?? ''}\n${snippet.description ?? ''}\n${snippet.command ?? ''}`;
  return {
    warnsSharedWithMembers: sharing,
    warnsAiProviderAccess: sharing,
    possibleSecretDetected: sharing && LIKELY_INLINE_SECRET_RE.test(body),
  };
}

export interface SnippetSpaceTransferValidation {
  allowed: boolean;
  reason?: 'direct_project_to_project_forbidden';
  requiredSteps?: readonly ['makePersonal', 'moveToProject'];
}

/**
 * Rule ВС-5: Direct transfer of a snippet from one project to another is
 * disallowed; transfer must happen in two explicit steps:
 * "Make personal" -> "Move to project...".
 */
export function validateSnippetSpaceTransfer(
  fromSpace: 'personal' | string,
  toSpace: 'personal' | string,
): SnippetSpaceTransferValidation {
  if (fromSpace === toSpace) return { allowed: true };
  if (fromSpace !== 'personal' && toSpace !== 'personal') {
    return {
      allowed: false,
      reason: 'direct_project_to_project_forbidden',
      requiredSteps: ['makePersonal', 'moveToProject'],
    };
  }
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// 6. AI Rules (ProjectAIRules — STRICT ALLOWLIST + HARD SECURITY STRIP)
// ---------------------------------------------------------------------------

const VALID_AI_PERMISSION_MODES = new Set<AIPermissionMode>(['observer', 'confirm', 'auto']);

/**
 * Keys that MUST NEVER appear in synced project AI rules. Sanitization uses a
 * strict allowlist (not just this denylist), and `findForbiddenAISecretPaths`
 * audits payloads as an extra fail-closed defense.
 */
export const FORBIDDEN_AI_SECRET_KEYS: ReadonlySet<string> = new Set([
  'providers',
  'apiKey',
  'apiKeys',
  'api_key',
  'token',
  'tokens',
  'authToken',
  'bearerToken',
  'accessToken',
  'refreshToken',
  'secret',
  'secrets',
  'clientSecret',
  'password',
  'passphrase',
  'privateKey',
  'customHeaders',
  'headers',
  'authorization',
  'webSearchConfig',
  'activeProviderId',
  'activeModelId',
  'externalAgents',
  'defaultAgentId',
  'globalPermissionMode',
  'toolIntegrationMode',
  'commandTimeout',
  'responseIdleTimeout',
  'maxIterations',
  'agentModelMap',
  'agentProviderMap',
  'agentThinkingMap',
  'showTerminalSelectionAction',
  'env',
  'mcpServers',
  'credentials',
]);

const FORBIDDEN_AI_KEY_LOWER = new Set([...FORBIDDEN_AI_SECRET_KEYS].map((k) => k.toLowerCase()));

/** Recursively audit an AI rules value for any forbidden provider/credential key. */
export function findForbiddenAISecretPaths(value: unknown, prefix = ''): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      hits.push(...findForbiddenAISecretPaths(value[i], `${prefix}[${i}]`));
    }
    return hits;
  }
  if (!isRecord(value)) return hits;
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_AI_KEY_LOWER.has(key.toLowerCase())) {
      hits.push(path);
      continue;
    }
    hits.push(...findForbiddenAISecretPaths(child, path));
  }
  return hits;
}

export function assertNoForbiddenAISecrets(value: unknown): void {
  if (value == null) return;
  const hits = findForbiddenAISecretPaths(value);
  if (hits.length > 0) {
    throw new Error(`Forbidden AI credential/provider fields found in project AI rules: ${hits.join(', ')}`);
  }
}

/** Strict allowlist sanitization of a single project HostAIPermission. */
export function sanitizeProjectAIHostPermission(
  raw: unknown,
  ctx: Pick<ProjectCategoryScopeContext, 'projectHostIds'>,
): ProjectAIHostPermission | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.hostId !== 'string' || !ctx.projectHostIds.has(raw.hostId)) return null;
  if (typeof raw.mode !== 'string' || !VALID_AI_PERMISSION_MODES.has(raw.mode as AIPermissionMode)) return null;

  const allowedCommands = cleanUniqueStrings(raw.allowedCommands, { sort: true });
  const blockedCommands = cleanUniqueStrings(raw.blockedCommands, { sort: true });

  const sanitized: ProjectAIHostPermission = {
    hostId: raw.hostId,
    mode: raw.mode as AIPermissionMode,
  };
  if (allowedCommands) sanitized.allowedCommands = allowedCommands;
  if (blockedCommands) sanitized.blockedCommands = blockedCommands;
  if (typeof raw.allowFileWrite === 'boolean') sanitized.allowFileWrite = raw.allowFileWrite;
  if (typeof raw.maxConcurrentCommands === 'number'
    && Number.isInteger(raw.maxConcurrentCommands)
    && raw.maxConcurrentCommands > 0) {
    sanitized.maxConcurrentCommands = raw.maxConcurrentCommands;
  }
  return sanitized;
}

/**
 * Strict allowlist sanitization of a single project AI quick message.
 * Rejects any entry tagged to a foreign group or foreign projectId.
 */
export function sanitizeProjectAIQuickMessage(
  raw: unknown,
  ctx: Pick<ProjectCategoryScopeContext, 'groupPath' | 'otherGroupPaths' | 'projectId'>,
  options: { requireExplicitScope?: boolean; stampGroup?: boolean } = {},
): ProjectAIQuickMessage | null {
  if (!isRecord(raw)) return null;
  if (!isNonEmptyString(raw.id)) return null;

  const hasGroup = isNonEmptyString(raw.group);
  const hasProjectId = isNonEmptyString(raw.projectId);

  if (hasGroup && !isPathInProjectCategoryScope(raw.group, ctx)) return null;
  if (hasProjectId && (!ctx.projectId || (raw.projectId as string).trim() !== ctx.projectId)) return null;
  if (options.requireExplicitScope && !hasGroup && !hasProjectId) return null;

  const id = (raw.id as string).trim().slice(0, 64);
  const name = typeof raw.name === 'string' ? raw.name.slice(0, QUICK_MESSAGE_LIMITS.name).trim() : '';
  const slug = typeof raw.slug === 'string'
    ? normalizeQuickMessageSlug(raw.slug.slice(0, QUICK_MESSAGE_LIMITS.slug))
    : '';
  const content = typeof raw.content === 'string' ? raw.content.slice(0, QUICK_MESSAGE_LIMITS.content).trim() : '';
  const description = typeof raw.description === 'string'
    ? raw.description.slice(0, QUICK_MESSAGE_LIMITS.description).trim()
    : '';

  if (!id || !name || !isValidQuickMessageSlug(slug) || !content) return null;

  const sanitized: ProjectAIQuickMessage = {
    id,
    name,
    slug,
    content,
  };
  if (description) sanitized.description = description;
  if (hasGroup) {
    sanitized.group = normalizeScopeGroupPath(raw.group);
  } else if (options.stampGroup && ctx.groupPath) {
    sanitized.group = ctx.groupPath;
  }
  if (hasProjectId && ctx.projectId) {
    sanitized.projectId = ctx.projectId;
  }
  return sanitized;
}

/**
 * HARD SECURITY STRIP for project AI safety rules.
 *
 * Uses a strict 3-field allowlist:
 *   1. `commandBlocklist` (deduplicated sorted strings)
 *   2. `quickMessages` (strictly allowlisted fields, scoped to project)
 *   3. `hostPermissions` (strictly filtered to `ctx.projectHostIds` + allowlisted fields)
 *
 * Unconditionally strips `providers`, API keys, tokens, `webSearchConfig`,
 * `activeProviderId`, `externalAgents`, and every other sensitive or unknown field.
 */
export function sanitizeProjectAIRules(
  raw: unknown,
  ctx: ProjectCategoryScopeContext,
  options: { requireExplicitQuickMessageScope?: boolean; stampQuickMessageGroup?: boolean } = {},
): ProjectAIRules | undefined {
  if (!isRecord(raw)) return undefined;
  // Layer 1: Wave 0 contract allowlist + deep secret-key strip (`domain/projectSyncScope.ts`).
  const preSanitized = sanitizeProjectAiRules(raw);

  const commandBlocklist = cleanUniqueStrings(preSanitized.commandBlocklist, { sort: true });

  const quickMessagesBySlug = new Map<string, ProjectAIQuickMessage>();
  if (Array.isArray(preSanitized.quickMessages)) {
    for (const entry of preSanitized.quickMessages) {
      const clean = sanitizeProjectAIQuickMessage(entry, ctx, {
        requireExplicitScope: options.requireExplicitQuickMessageScope,
        stampGroup: options.stampQuickMessageGroup,
      });
      if (!clean) continue;
      const existing = quickMessagesBySlug.get(clean.slug);
      if (!existing || compareCategoryText(canonicalCategoryJson(clean), canonicalCategoryJson(existing)) > 0) {
        quickMessagesBySlug.set(clean.slug, clean);
      }
    }
  }
  const quickMessages = [...quickMessagesBySlug.values()]
    .sort((a, b) => compareCategoryText(a.slug, b.slug))
    .slice(0, QUICK_MESSAGE_LIMITS.maxItems);

  const hostPermsByHostId = new Map<string, ProjectAIHostPermission>();
  if (Array.isArray(preSanitized.hostPermissions)) {
    for (const entry of preSanitized.hostPermissions) {
      const clean = sanitizeProjectAIHostPermission(entry, ctx);
      if (clean && !hostPermsByHostId.has(clean.hostId)) {
        hostPermsByHostId.set(clean.hostId, clean);
      }
    }
  }
  const hostPermissions = [...hostPermsByHostId.values()].sort((a, b) =>
    compareCategoryText(a.hostId, b.hostId),
  );

  const out: ProjectAIRules = {};
  if (commandBlocklist && commandBlocklist.length > 0) out.commandBlocklist = commandBlocklist;
  if (quickMessages.length > 0) out.quickMessages = quickMessages;
  if (hostPermissions.length > 0) out.hostPermissions = hostPermissions;

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Extract project-scoped AI rules from local state (`projectAiRules` and/or
 * full `settings.ai`). Personal providers, API keys, tokens, webSearchConfig,
 * activeProviderId, externalAgents, personal hostPermissions, and unscoped
 * personal `settings.ai.quickMessages` are NEVER leaked.
 */
export function extractProjectAIRules(
  source: {
    aiRules?: unknown;
    settingsAi?: unknown;
    projectQuickMessageIds?: ReadonlySet<string> | readonly string[];
  },
  ctx: ProjectCategoryScopeContext,
): ProjectAIRules | undefined {
  const fromProject = sanitizeProjectAIRules(source.aiRules, ctx, {
    requireExplicitQuickMessageScope: false,
    stampQuickMessageGroup: true,
  });

  const allowedQmIds = source.projectQuickMessageIds
    ? new Set(source.projectQuickMessageIds)
    : null;

  let settingsAiAdjusted: Record<string, unknown> | undefined;
  if (isRecord(source.settingsAi)) {
    const rawSettings = source.settingsAi;
    const rawQms = Array.isArray(rawSettings.quickMessages)
      ? rawSettings.quickMessages.filter((entry) => {
          if (!isRecord(entry)) return false;
          if (isNonEmptyString(entry.group) && isPathInProjectCategoryScope(entry.group, ctx)) return true;
          if (isNonEmptyString(entry.projectId) && ctx.projectId && (entry.projectId as string).trim() === ctx.projectId) {
            return true;
          }
          if (allowedQmIds && isNonEmptyString(entry.id) && allowedQmIds.has((entry.id as string).trim())) {
            return true;
          }
          return false;
        })
      : undefined;

    settingsAiAdjusted = {
      ...(Array.isArray(rawSettings.commandBlocklist) ? { commandBlocklist: rawSettings.commandBlocklist } : {}),
      ...(rawQms && rawQms.length > 0 ? { quickMessages: rawQms } : {}),
      ...(Array.isArray(rawSettings.hostPermissions) ? { hostPermissions: rawSettings.hostPermissions } : {}),
    };
  }

  const fromSettings = sanitizeProjectAIRules(settingsAiAdjusted, ctx, {
    requireExplicitQuickMessageScope: false,
    stampQuickMessageGroup: true,
  });

  if (!fromProject && !fromSettings) return undefined;
  if (!fromSettings) return fromProject;
  if (!fromProject) return fromSettings;

  // Combine explicitly declared project rules with project-scoped settings rules.
  const combined: Record<string, unknown> = {
    commandBlocklist: fromProject.commandBlocklist ?? fromSettings.commandBlocklist,
    quickMessages: [...(fromProject.quickMessages ?? []), ...(fromSettings.quickMessages ?? [])],
    hostPermissions: [...(fromProject.hostPermissions ?? []), ...(fromSettings.hostPermissions ?? [])],
  };
  return sanitizeProjectAIRules(combined, ctx, {
    requireExplicitQuickMessageScope: false,
    stampQuickMessageGroup: true,
  });
}
