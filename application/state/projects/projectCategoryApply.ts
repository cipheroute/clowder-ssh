/**
 * Safe, pure, order-independent (commutative) merge & apply of incoming
 * project sync categories into local vault state.
 *
 * Critical invariants:
 * 1. Personal isolation: items outside the project's scope are NEVER modified,
 *    overwritten, or deleted — even on ID collision with a remote item.
 * 2. Disabled categories: if a category is unchecked locally, incoming items in
 *    that category are cleanly ignored locally while remote state stays intact.
 * 3. Rule ВС-1: incoming project snippets NEVER run on personal hosts
 *    (`targetsAllHosts` is converted to project-scoped `targetGroups`).
 * 4. Hard AI security strip: personal `settings.ai` credentials (`providers`,
 *    API keys, `webSearchConfig`, `activeProviderId`, `externalAgents`, etc.)
 *    are NEVER overwritten and any smuggled secret fields in incoming payloads
 *    are stripped unconditionally.
 * 5. Commutativity & associativity: under default merge semantics,
 *    `merge(A, B) === merge(B, A)` and `apply(apply(L, R1), R2) === apply(apply(L, R2), R1)`.
 */

import {
  assertNoForbiddenAISecrets,
  canonicalCategoryJson,
  compareCategoryText,
  enforceProjectSnippetRunAllScope,
  extractProjectAIRules,
  extractProjectKnownHosts,
  extractProjectNotes,
  extractProjectPortForwardingRules,
  extractProjectSftpBookmarks,
  extractProjectSnippets,
  findForbiddenAISecretPaths,
  isKnownHostInProjectScope,
  isNoteInProjectScope,
  isPathInProjectCategoryScope,
  isPortForwardingRuleInProjectScope,
  isSftpBookmarkInProjectScope,
  isSnippetInProjectScope,
  knownHostSelectorKey,
  resolveProjectCategoryScope,
  sanitizeProjectAIRules,
  sanitizeProjectKnownHost,
  sanitizeProjectNote,
  sanitizeProjectPortForwardingRule,
  sanitizeProjectSftpBookmark,
  sanitizeProjectSnippet,
  type ProjectAIHostPermission,
  type ProjectAIQuickMessage,
  type ProjectAIRules,
  type ProjectCategoryPayload,
  type ProjectCategoryScope,
  type ProjectCategoryScopeContext,
  type ProjectSftpBookmark,
} from '../../../domain/projectCategories';
import {
  LEGACY_PROJECT_SYNC_CATEGORIES,
  normalizeProjectSyncCategories,
  PROJECT_SYNC_CATEGORY_KEYS,
  type ProjectSyncCategories,
  type ProjectSyncCategoriesInput,
  type ProjectSyncCategoryKey,
} from '../../../domain/projectSyncScope';
import type {
  Host,
  KnownHost,
  PortForwardingRule,
  Snippet,
  VaultNote,
} from '../../../domain/models';
import type { SyncPayload } from '../../../domain/sync';
import { normalizeTeamGroupPath } from '../../../domain/teamSync';
import { QUICK_MESSAGE_LIMITS } from '../../../infrastructure/ai/quickMessages';
import { isCategoryEnabled, type ProjectCategoryLocalVault } from './projectCategorySlice';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ProjectCategoryApplyMode = 'merge' | 'replace-scoped';

export interface MergeProjectCategoryOptions {
  base?: ProjectCategoryPayload | null;
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
}

export interface ApplyProjectCategoriesOptions {
  syncCategories?: ProjectSyncCategoriesInput | ProjectSyncCategories | null;
  base?: ProjectCategoryPayload | null;
  mode?: ProjectCategoryApplyMode;
  /** Optional post-apply host list when hosts were updated in the same sync round. */
  projectHostsAfterApply?: readonly Host[];
}

export interface ApplyProjectCategoriesResult {
  local: ProjectCategoryLocalVault;
  appliedCategories: ProjectSyncCategoryKey[];
  ignoredDisabledCategories: ProjectSyncCategoryKey[];
  rejectedOutOfScopeCount: number;
  strippedForbiddenAiKeys: string[];
}

type IncomingCategorySource = ProjectCategoryPayload & Partial<Pick<SyncPayload, 'settings'>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Pure commutative / symmetric join primitives
// ---------------------------------------------------------------------------

type ItemComparator<T> = (a: T, b: T) => number;

const compareByCanonical = <T>(a: T, b: T): number =>
  compareCategoryText(canonicalCategoryJson(a), canonicalCategoryJson(b));

const compareVaultNotes: ItemComparator<VaultNote> = (a, b) => {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
  return compareByCanonical(a, b);
};

const compareKnownHosts: ItemComparator<KnownHost> = (a, b) => {
  if (a.discoveredAt !== b.discoveredAt) return a.discoveredAt - b.discoveredAt;
  return compareByCanonical(a, b);
};

/**
 * Pure, strictly commutative, associative, and idempotent join over keyed
 * collections. When `baseItems` is supplied, performs a symmetric three-way
 * merge (`join(base, A, B) === join(base, B, A)`).
 */
function joinKeyedItems<T>(
  aItems: readonly T[],
  bItems: readonly T[],
  keyOf: (item: T) => string,
  compare: ItemComparator<T>,
  baseItems?: readonly T[] | null,
): T[] {
  const toMap = (list: readonly T[] | null | undefined): Map<string, T> => {
    const map = new Map<string, T>();
    for (const item of list ?? []) {
      const key = keyOf(item);
      if (!key) continue;
      const existing = map.get(key);
      if (!existing || compare(item, existing) > 0) {
        map.set(key, item);
      }
    }
    return map;
  };

  const aMap = toMap(aItems);
  const bMap = toMap(bItems);
  const baseMap = baseItems ? toMap(baseItems) : null;

  const allKeys = [...new Set([
    ...aMap.keys(),
    ...bMap.keys(),
    ...(baseMap ? baseMap.keys() : []),
  ])].sort(compareCategoryText);

  const merged: T[] = [];
  for (const key of allKeys) {
    const a = aMap.get(key);
    const b = bMap.get(key);
    const base = baseMap?.get(key);

    if (a !== undefined && b !== undefined) {
      const ca = canonicalCategoryJson(a);
      const cb = canonicalCategoryJson(b);
      if (ca === cb) {
        merged.push(a);
      } else if (base !== undefined) {
        const cBase = canonicalCategoryJson(base);
        if (ca === cBase) merged.push(b);
        else if (cb === cBase) merged.push(a);
        else merged.push(compare(a, b) >= 0 ? a : b);
      } else {
        merged.push(compare(a, b) >= 0 ? a : b);
      }
    } else if (a !== undefined) {
      if (base !== undefined && canonicalCategoryJson(a) === canonicalCategoryJson(base)) {
        // Side B deleted an unchanged item.
        continue;
      }
      merged.push(a);
    } else if (b !== undefined) {
      if (base !== undefined && canonicalCategoryJson(b) === canonicalCategoryJson(base)) {
        // Side A deleted an unchanged item.
        continue;
      }
      merged.push(b);
    }
  }
  return merged;
}

/** Symmetric string-set merge (2-way union or 3-way symmetric merge). */
function joinStringSets(
  aList: readonly string[],
  bList: readonly string[],
  baseList?: readonly string[] | null,
): string[] {
  const aSet = new Set(aList);
  const bSet = new Set(bList);
  const baseSet = baseList ? new Set(baseList) : null;

  if (!baseSet) {
    return [...new Set([...aSet, ...bSet])].sort(compareCategoryText);
  }
  const all = [...new Set([...aSet, ...bSet, ...baseSet])].sort(compareCategoryText);
  return all.filter((item) => {
    const inA = aSet.has(item);
    const inB = bSet.has(item);
    const inBase = baseSet.has(item);
    if (inA && inB) return true;
    if (inA && !inB) return !inBase;
    if (!inA && inB) return !inBase;
    return false;
  });
}

function mergeProjectAIRulesPure(
  a: ProjectAIRules | undefined,
  b: ProjectAIRules | undefined,
  base: ProjectAIRules | undefined,
  ctx: ProjectCategoryScopeContext,
): ProjectAIRules | undefined {
  const cleanA = sanitizeProjectAIRules(a, ctx, { stampQuickMessageGroup: true });
  const cleanB = sanitizeProjectAIRules(b, ctx, { stampQuickMessageGroup: true });
  const cleanBase = sanitizeProjectAIRules(base, ctx, { stampQuickMessageGroup: true });
  if (!cleanA && !cleanB) return undefined;

  // Command blocklist is always safety-monotonic union when no base, or symmetric 3-way with base.
  const commandBlocklist = joinStringSets(
    cleanA?.commandBlocklist ?? [],
    cleanB?.commandBlocklist ?? [],
    cleanBase?.commandBlocklist ?? null,
  );

  // Keyed strictly by `slug` (matching Netcatty's unique slash-command key) and
  // capped in the same ascending-slug order as `sanitizeProjectAIRules` so
  // merge forms a true top-K join-semilattice (associative even when |A ∪ B| > 200).
  const quickMessages = joinKeyedItems<ProjectAIQuickMessage>(
    cleanA?.quickMessages ?? [],
    cleanB?.quickMessages ?? [],
    (msg) => msg.slug,
    compareByCanonical,
    cleanBase?.quickMessages ?? null,
  ).slice(0, QUICK_MESSAGE_LIMITS.maxItems);

  const hostPermissions = joinKeyedItems<ProjectAIHostPermission>(
    cleanA?.hostPermissions ?? [],
    cleanB?.hostPermissions ?? [],
    (perm) => perm.hostId,
    compareByCanonical,
    cleanBase?.hostPermissions ?? null,
  );

  const out: ProjectAIRules = {};
  if (commandBlocklist.length > 0) out.commandBlocklist = commandBlocklist;
  if (quickMessages.length > 0) out.quickMessages = quickMessages;
  if (hostPermissions.length > 0) out.hostPermissions = hostPermissions;

  if (Object.keys(out).length === 0) return undefined;
  assertNoForbiddenAISecrets(out);
  return out;
}

// ---------------------------------------------------------------------------
// Symmetric payload merge (for tests, GitHub Repo & multi-peer convergence)
// ---------------------------------------------------------------------------

/**
 * Pure, strictly commutative, associative, and idempotent merge of two
 * project category payloads for `scope`.
 *
 * Guarantees:
 * - `merge(A, B) deepEqual merge(B, A)`
 * - `merge(merge(A, B), C) deepEqual merge(A, merge(B, C))`
 * - `merge(A, A) deepEqual sanitize(A)`
 * - Disabled categories are omitted completely.
 */
export function mergeProjectCategoryPayloads(
  a: ProjectCategoryPayload | null | undefined,
  b: ProjectCategoryPayload | null | undefined,
  scope: ProjectCategoryScope,
  options: MergeProjectCategoryOptions = {},
): ProjectCategoryPayload {
  const categories = options.syncCategories == null
    ? normalizeProjectSyncCategories(undefined, 'new')
    : normalizeProjectSyncCategories(options.syncCategories, 'new');
  const ctx = resolveProjectCategoryScope(scope);
  const base = options.base ?? null;
  const out: ProjectCategoryPayload = {};

  if (categories.notes) {
    const aNotes = extractProjectNotes(a?.notes, a?.noteGroups, ctx);
    const bNotes = extractProjectNotes(b?.notes, b?.noteGroups, ctx);
    const baseNotes = base ? extractProjectNotes(base.notes, base.noteGroups, ctx) : null;
    const notes = joinKeyedItems(aNotes.notes, bNotes.notes, (n) => n.id, compareVaultNotes, baseNotes?.notes);
    const noteGroupSet = new Set(joinStringSets(aNotes.noteGroups, bNotes.noteGroups, baseNotes?.noteGroups));
    for (const note of notes) if (note.group) noteGroupSet.add(note.group);
    out.notes = notes;
    out.noteGroups = [...noteGroupSet].sort(compareCategoryText);
  }

  if (categories.portForwarding) {
    const aRules = extractProjectPortForwardingRules(a?.portForwardingRules, ctx);
    const bRules = extractProjectPortForwardingRules(b?.portForwardingRules, ctx);
    const baseRules = base ? extractProjectPortForwardingRules(base.portForwardingRules, ctx) : null;
    out.portForwardingRules = joinKeyedItems(aRules, bRules, (r) => r.id, compareByCanonical, baseRules);
  }

  if (categories.knownHosts) {
    const aKh = extractProjectKnownHosts(a?.knownHosts, ctx);
    const bKh = extractProjectKnownHosts(b?.knownHosts, ctx);
    const baseKh = base ? extractProjectKnownHosts(base.knownHosts, ctx) : null;
    out.knownHosts = joinKeyedItems<KnownHost>(aKh, bKh, knownHostSelectorKey, compareKnownHosts, baseKh);
  }

  if (categories.sftpBookmarks) {
    const aBm = extractProjectSftpBookmarks(a?.sftpBookmarks, ctx);
    const bBm = extractProjectSftpBookmarks(b?.sftpBookmarks, ctx);
    const baseBm = base ? extractProjectSftpBookmarks(base.sftpBookmarks, ctx) : null;
    out.sftpBookmarks = joinKeyedItems(aBm, bBm, (bm) => bm.id, compareByCanonical, baseBm);
  }

  if (categories.snippets) {
    const aSnip = extractProjectSnippets(a?.snippets, a?.snippetPackages, ctx);
    const bSnip = extractProjectSnippets(b?.snippets, b?.snippetPackages, ctx);
    const baseSnip = base ? extractProjectSnippets(base.snippets, base.snippetPackages, ctx) : null;
    const snippets = joinKeyedItems(aSnip.snippets, bSnip.snippets, (s) => s.id, compareByCanonical, baseSnip?.snippets);
    const pkgSet = new Set(joinStringSets(aSnip.snippetPackages, bSnip.snippetPackages, baseSnip?.snippetPackages));
    for (const snippet of snippets) if (snippet.package) pkgSet.add(snippet.package);
    out.snippets = snippets;
    out.snippetPackages = [...pkgSet].sort(compareCategoryText);
  }

  if (categories.aiRules) {
    const mergedAi = mergeProjectAIRulesPure(a?.aiRules, b?.aiRules, base?.aiRules, ctx);
    if (mergedAi) out.aiRules = mergedAi;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Device-local field restoration helpers
// ---------------------------------------------------------------------------

function restoreNoteDeviceFields(merged: VaultNote, local: VaultNote | undefined, ctx: ProjectCategoryScopeContext): VaultNote {
  if (!local) return merged;
  const personalLinkedHostIds = (local.linkedHostIds ?? []).filter((id) => !ctx.projectHostIds.has(id));
  const next: VaultNote = { ...merged };
  if (local.order !== undefined) next.order = local.order;
  if (personalLinkedHostIds.length > 0) {
    next.linkedHostIds = [...new Set([...(merged.linkedHostIds ?? []), ...personalLinkedHostIds])].sort(compareCategoryText);
  }
  return next;
}

function restorePortForwardingDeviceFields(
  merged: PortForwardingRule,
  local: PortForwardingRule | undefined,
): PortForwardingRule {
  if (!local) return merged;
  const next: PortForwardingRule = {
    ...merged,
    status: local.status,
  };
  if (local.order !== undefined) next.order = local.order;
  if (local.error !== undefined) next.error = local.error;
  if (local.lastUsedAt !== undefined) next.lastUsedAt = local.lastUsedAt;
  return next;
}

function restoreKnownHostDeviceFields(
  merged: KnownHost,
  local: KnownHost | undefined,
): KnownHost {
  if (!local) return merged;
  const next: KnownHost = { ...merged };
  if (local.order !== undefined) next.order = local.order;
  if (local.lastSeen !== undefined) next.lastSeen = local.lastSeen;
  return next;
}

function restoreSnippetDeviceFields(
  merged: Snippet,
  local: Snippet | undefined,
  ctx: ProjectCategoryScopeContext,
): Snippet {
  const scoped = enforceProjectSnippetRunAllScope(merged, ctx);
  if (!local) return scoped;
  const outsideTargets = (local.targets ?? []).filter((id) => !ctx.projectHostIds.has(id));
  const outsideGroups = (local.targetGroups ?? []).filter((path) => !isPathInProjectCategoryScope(path, ctx));
  const next: Snippet = { ...scoped };
  if (local.order !== undefined) next.order = local.order;
  if (outsideTargets.length > 0) {
    next.targets = [...new Set([...(scoped.targets ?? []), ...outsideTargets])].sort(compareCategoryText);
  }
  if (outsideGroups.length > 0) {
    next.targetGroups = [...new Set([...(scoped.targetGroups ?? []), ...outsideGroups])].sort(compareCategoryText);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Apply incoming project categories into full local vault state
// ---------------------------------------------------------------------------

/**
 * Safely apply incoming project categories into full local vault state.
 *
 * - Never touches personal items outside `scope`.
 * - Never overwrites a local personal item even if a remote item reuses its ID.
 * - Ignores any category disabled locally (preserving both local state and remote).
 * - Enforces ВС-1 on incoming project snippets and strips all AI provider secrets.
 * - Under default `mode: 'merge'`, applying multiple remote updates is order-independent:
 *   `apply(apply(L, R1), R2)` deeply equals `apply(apply(L, R2), R1)`.
 */
export function applyProjectCategoriesToLocal(
  local: ProjectCategoryLocalVault,
  incoming: IncomingCategorySource | null | undefined,
  scope: ProjectCategoryScope,
  options: ApplyProjectCategoriesOptions = {},
): ApplyProjectCategoriesResult {
  const categories = options.syncCategories == null
    ? { ...LEGACY_PROJECT_SYNC_CATEGORIES }
    : normalizeProjectSyncCategories(options.syncCategories, 'legacy');
  const mode: ProjectCategoryApplyMode = options.mode ?? 'merge';
  const ctx = resolveProjectCategoryScope(
    scope,
    options.projectHostsAfterApply ?? local.hosts,
  );
  const base = options.base ?? null;

  const appliedCategories: ProjectSyncCategoryKey[] = [];
  const ignoredDisabledCategories: ProjectSyncCategoryKey[] = [];
  for (const key of PROJECT_SYNC_CATEGORY_KEYS) {
    if (key === 'hosts' || key === 'credentials') continue;
    if (isCategoryEnabled(categories, key)) appliedCategories.push(key);
    else ignoredDisabledCategories.push(key);
  }

  let rejectedOutOfScopeCount = 0;
  const strippedForbiddenAiKeys: string[] = [];

  if (!incoming) {
    return {
      local,
      appliedCategories,
      ignoredDisabledCategories,
      rejectedOutOfScopeCount,
      strippedForbiddenAiKeys,
    };
  }

  const nextLocal: ProjectCategoryLocalVault = { ...local };

  // 1. Notes + noteGroups
  if (categories.notes && (Array.isArray(incoming.notes) || Array.isArray(incoming.noteGroups))) {
    const localNotes = local.notes ?? [];
    const personalNotes: VaultNote[] = [];
    const localProjectNotesRaw: VaultNote[] = [];
    const localProjectNoteById = new Map<string, VaultNote>();
    const personalNoteIds = new Set<string>();

    for (const note of localNotes) {
      if (isNoteInProjectScope(note, ctx)) {
        localProjectNotesRaw.push(note);
        if (!localProjectNoteById.has(note.id)) localProjectNoteById.set(note.id, note);
      } else {
        personalNotes.push(note);
        personalNoteIds.add(note.id);
      }
    }

    const sanitizedIncomingNotes: VaultNote[] = [];
    for (const raw of incoming.notes ?? []) {
      const clean = sanitizeProjectNote(raw, ctx);
      if (!clean || personalNoteIds.has(clean.id)) {
        rejectedOutOfScopeCount += 1;
        continue;
      }
      sanitizedIncomingNotes.push(clean);
    }

    const sanitizedLocalProjectNotes = extractProjectNotes(localProjectNotesRaw, [], ctx).notes;
    const baseNotes = base ? extractProjectNotes(base.notes, [], ctx).notes : null;

    const mergedProjectNotes = mode === 'replace-scoped'
      ? (Array.isArray(incoming.notes)
          ? sanitizedIncomingNotes.sort((a, b) => compareCategoryText(a.id, b.id))
          : sanitizedLocalProjectNotes)
      : joinKeyedItems(sanitizedLocalProjectNotes, sanitizedIncomingNotes, (n) => n.id, compareVaultNotes, baseNotes);

    nextLocal.notes = [
      ...personalNotes,
      ...mergedProjectNotes.map((note) => restoreNoteDeviceFields(note, localProjectNoteById.get(note.id), ctx)),
    ];

    const localNoteGroups = local.noteGroups ?? [];
    const personalNoteGroups = localNoteGroups.filter((path) => !isPathInProjectCategoryScope(path, ctx));
    const localProjectNoteGroups = localNoteGroups
      .map((path) => normalizeTeamGroupPath(path))
      .filter((path) => path && isPathInProjectCategoryScope(path, ctx));

    const incomingProjectNoteGroups: string[] = [];
    for (const path of incoming.noteGroups ?? []) {
      const normalized = normalizeTeamGroupPath(path);
      if (normalized && isPathInProjectCategoryScope(normalized, ctx)) {
        incomingProjectNoteGroups.push(normalized);
      } else if (typeof path === 'string' && path.trim()) {
        rejectedOutOfScopeCount += 1;
      }
    }
    const baseNoteGroups = base ? extractProjectNotes([], base.noteGroups, ctx).noteGroups : null;

    const mergedGroups = mode === 'replace-scoped'
      ? (Array.isArray(incoming.noteGroups) ? [...new Set(incomingProjectNoteGroups)] : localProjectNoteGroups)
      : joinStringSets(localProjectNoteGroups, incomingProjectNoteGroups, baseNoteGroups);
    const groupSet = new Set(mergedGroups);
    for (const note of mergedProjectNotes) if (note.group) groupSet.add(note.group);

    nextLocal.noteGroups = [
      ...personalNoteGroups,
      ...[...groupSet].sort(compareCategoryText),
    ];
  }

  // 2. Port Forwarding Rules
  if (categories.portForwarding && Array.isArray(incoming.portForwardingRules)) {
    const localRules = local.portForwardingRules ?? [];
    const personalRules: PortForwardingRule[] = [];
    const localProjectRulesRaw: PortForwardingRule[] = [];
    const localProjectRuleById = new Map<string, PortForwardingRule>();
    const personalRuleIds = new Set<string>();

    for (const rule of localRules) {
      if (isPortForwardingRuleInProjectScope(rule, ctx)) {
        localProjectRulesRaw.push(rule);
        if (!localProjectRuleById.has(rule.id)) localProjectRuleById.set(rule.id, rule);
      } else {
        personalRules.push(rule);
        personalRuleIds.add(rule.id);
      }
    }

    const sanitizedIncomingRules: PortForwardingRule[] = [];
    for (const raw of incoming.portForwardingRules) {
      const clean = sanitizeProjectPortForwardingRule(raw, ctx);
      if (!clean || personalRuleIds.has(clean.id)) {
        rejectedOutOfScopeCount += 1;
        continue;
      }
      sanitizedIncomingRules.push(clean);
    }

    const sanitizedLocalRules = extractProjectPortForwardingRules(localProjectRulesRaw, ctx);
    const baseRules = base ? extractProjectPortForwardingRules(base.portForwardingRules, ctx) : null;

    const mergedProjectRules = mode === 'replace-scoped'
      ? sanitizedIncomingRules.sort((a, b) => compareCategoryText(a.id, b.id))
      : joinKeyedItems(sanitizedLocalRules, sanitizedIncomingRules, (r) => r.id, compareByCanonical, baseRules);

    nextLocal.portForwardingRules = [
      ...personalRules,
      ...mergedProjectRules.map((rule) => restorePortForwardingDeviceFields(rule, localProjectRuleById.get(rule.id))),
    ];
  }

  // 3. Known Hosts
  if (categories.knownHosts && Array.isArray(incoming.knownHosts)) {
    const localKh = local.knownHosts ?? [];
    const personalKh: KnownHost[] = [];
    const localProjectKhRaw: KnownHost[] = [];
    const localProjectKhBySelector = new Map<string, KnownHost>();
    const personalKhIds = new Set<string>();

    for (const entry of localKh) {
      if (isKnownHostInProjectScope(entry, ctx)) {
        localProjectKhRaw.push(entry);
        const sel = knownHostSelectorKey(entry);
        if (!localProjectKhBySelector.has(sel)) localProjectKhBySelector.set(sel, entry);
      } else {
        personalKh.push(entry);
        personalKhIds.add(entry.id);
      }
    }

    const sanitizedIncomingKh: KnownHost[] = [];
    for (const raw of incoming.knownHosts) {
      const clean = sanitizeProjectKnownHost(raw, ctx);
      if (!clean || personalKhIds.has(clean.id)) {
        rejectedOutOfScopeCount += 1;
        continue;
      }
      sanitizedIncomingKh.push(clean);
    }

    const sanitizedLocalKh = extractProjectKnownHosts(localProjectKhRaw, ctx);
    const baseKh = base ? extractProjectKnownHosts(base.knownHosts, ctx) : null;

    const mergedProjectKh = mode === 'replace-scoped'
      ? sanitizedIncomingKh.sort((a, b) => compareCategoryText(knownHostSelectorKey(a), knownHostSelectorKey(b)))
      : joinKeyedItems<KnownHost>(sanitizedLocalKh, sanitizedIncomingKh, knownHostSelectorKey, compareKnownHosts, baseKh);

    nextLocal.knownHosts = [
      ...personalKh,
      ...mergedProjectKh.map((entry) => restoreKnownHostDeviceFields(entry, localProjectKhBySelector.get(knownHostSelectorKey(entry)))),
    ];
  }

  // 4. SFTP Bookmarks
  if (categories.sftpBookmarks && Array.isArray(incoming.sftpBookmarks)) {
    const localBms = local.sftpBookmarks ?? [];
    const personalBms: ProjectSftpBookmark[] = [];
    const localProjectBmsRaw: ProjectSftpBookmark[] = [];
    const personalBmIds = new Set<string>();

    for (const bm of localBms) {
      if (isSftpBookmarkInProjectScope(bm, ctx)) {
        localProjectBmsRaw.push(bm);
      } else {
        personalBms.push(bm);
        personalBmIds.add(bm.id);
      }
    }

    const sanitizedIncomingBms: ProjectSftpBookmark[] = [];
    for (const raw of incoming.sftpBookmarks) {
      const clean = sanitizeProjectSftpBookmark(raw, ctx);
      if (!clean || personalBmIds.has(clean.id)) {
        rejectedOutOfScopeCount += 1;
        continue;
      }
      sanitizedIncomingBms.push(clean);
    }

    const sanitizedLocalBms = extractProjectSftpBookmarks(localProjectBmsRaw, ctx);
    const baseBms = base ? extractProjectSftpBookmarks(base.sftpBookmarks, ctx) : null;

    const mergedProjectBms = mode === 'replace-scoped'
      ? sanitizedIncomingBms.sort((a, b) => compareCategoryText(a.id, b.id))
      : joinKeyedItems(sanitizedLocalBms, sanitizedIncomingBms, (bm) => bm.id, compareByCanonical, baseBms);

    nextLocal.sftpBookmarks = [
      ...personalBms,
      ...mergedProjectBms,
    ];
  }

  // 5. Snippets + snippetPackages (with Rule ВС-1 enforcement)
  if (categories.snippets && (Array.isArray(incoming.snippets) || Array.isArray(incoming.snippetPackages))) {
    const localSnippets = local.snippets ?? [];
    const personalSnippets: Snippet[] = [];
    const localProjectSnippetsRaw: Snippet[] = [];
    const localProjectSnippetById = new Map<string, Snippet>();
    const personalSnippetIds = new Set<string>();

    for (const snippet of localSnippets) {
      if (isSnippetInProjectScope(snippet, ctx)) {
        localProjectSnippetsRaw.push(snippet);
        if (!localProjectSnippetById.has(snippet.id)) localProjectSnippetById.set(snippet.id, snippet);
      } else {
        personalSnippets.push(snippet);
        personalSnippetIds.add(snippet.id);
      }
    }

    const sanitizedIncomingSnippets: Snippet[] = [];
    for (const raw of incoming.snippets ?? []) {
      const clean = sanitizeProjectSnippet(raw, ctx);
      if (!clean || personalSnippetIds.has(clean.id)) {
        rejectedOutOfScopeCount += 1;
        continue;
      }
      sanitizedIncomingSnippets.push(clean);
    }

    const sanitizedLocalSnippets = extractProjectSnippets(localProjectSnippetsRaw, [], ctx).snippets;
    const baseSnippets = base ? extractProjectSnippets(base.snippets, [], ctx).snippets : null;

    const mergedProjectSnippets = mode === 'replace-scoped'
      ? (Array.isArray(incoming.snippets)
          ? sanitizedIncomingSnippets.sort((a, b) => compareCategoryText(a.id, b.id))
          : sanitizedLocalSnippets)
      : joinKeyedItems(sanitizedLocalSnippets, sanitizedIncomingSnippets, (s) => s.id, compareByCanonical, baseSnippets);

    nextLocal.snippets = [
      ...personalSnippets,
      ...mergedProjectSnippets.map((snippet) =>
        restoreSnippetDeviceFields(snippet, localProjectSnippetById.get(snippet.id), ctx),
      ),
    ];

    const localPkgs = local.snippetPackages ?? [];
    const personalPkgs = localPkgs.filter((path) => !isPathInProjectCategoryScope(path, ctx));
    const localProjectPkgs = localPkgs
      .map((path) => normalizeTeamGroupPath(path))
      .filter((path) => path && isPathInProjectCategoryScope(path, ctx));

    const incomingProjectPkgs: string[] = [];
    for (const path of incoming.snippetPackages ?? []) {
      const normalized = normalizeTeamGroupPath(path);
      if (normalized && isPathInProjectCategoryScope(normalized, ctx)) {
        incomingProjectPkgs.push(normalized);
      } else if (typeof path === 'string' && path.trim()) {
        rejectedOutOfScopeCount += 1;
      }
    }
    const basePkgs = base ? extractProjectSnippets([], base.snippetPackages, ctx).snippetPackages : null;
    const mergedPkgs = mode === 'replace-scoped'
      ? (Array.isArray(incoming.snippetPackages) ? [...new Set(incomingProjectPkgs)] : localProjectPkgs)
      : joinStringSets(localProjectPkgs, incomingProjectPkgs, basePkgs);
    const pkgSet = new Set(mergedPkgs);
    for (const snippet of mergedProjectSnippets) if (snippet.package) pkgSet.add(snippet.package);

    nextLocal.snippetPackages = [
      ...personalPkgs,
      ...[...pkgSet].sort(compareCategoryText),
    ];
  }

  // 6. AI Rules (HARD SECURITY STRIP + personal settings.ai preservation)
  const rawIncomingAi = incoming.aiRules ?? (isRecord(incoming.settings?.ai) ? incoming.settings.ai : undefined);
  if (categories.aiRules && rawIncomingAi !== undefined) {
    const forbiddenHits = findForbiddenAISecretPaths(rawIncomingAi);
    if (forbiddenHits.length > 0) {
      strippedForbiddenAiKeys.push(...forbiddenHits);
    }

    // Count out-of-scope hostPermissions rejected from remote payload.
    if (isRecord(rawIncomingAi) && Array.isArray(rawIncomingAi.hostPermissions)) {
      for (const perm of rawIncomingAi.hostPermissions) {
        if (!isRecord(perm) || typeof perm.hostId !== 'string' || !ctx.projectHostIds.has(perm.hostId)) {
          rejectedOutOfScopeCount += 1;
        }
      }
    }

    const sanitizedIncomingAi = sanitizeProjectAIRules(rawIncomingAi, ctx, {
      requireExplicitQuickMessageScope: false,
      stampQuickMessageGroup: true,
    });
    const localProjectAi = extractProjectAIRules(
      {
        aiRules: local.aiRules,
        settingsAi: local.settings?.ai,
        projectQuickMessageIds: local.projectQuickMessageIds,
      },
      ctx,
    );

    const mergedAi = mode === 'replace-scoped'
      ? sanitizedIncomingAi
      : mergeProjectAIRulesPure(localProjectAi, sanitizedIncomingAi, base?.aiRules, ctx);

    if (mergedAi) {
      assertNoForbiddenAISecrets(mergedAi);
      nextLocal.aiRules = mergedAi;
    } else if (mode === 'replace-scoped') {
      delete nextLocal.aiRules;
    }

    // Safely project merged project AI rules into local.settings.ai (if present)
    // WITHOUT touching providers, API keys, webSearchConfig, activeProviderId,
    // externalAgents, personal hostPermissions, personal quickMessages, or
    // personal commandBlocklist entries.
    if (local.settings?.ai && isRecord(local.settings.ai)) {
      const localAi = local.settings.ai;
      const nextSettingsAi: Record<string, unknown> = { ...localAi };

      // commandBlocklist: safety-monotonic union with local personal blocklist.
      if (mergedAi?.commandBlocklist && mergedAi.commandBlocklist.length > 0) {
        const localBlocklist = Array.isArray(localAi.commandBlocklist)
          ? localAi.commandBlocklist.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
          : [];
        nextSettingsAi.commandBlocklist = joinStringSets(localBlocklist, mergedAi.commandBlocklist);
      }

      // hostPermissions: keep all personal hostPermissions untouched; replace/merge only project hosts.
      if (mergedAi?.hostPermissions !== undefined || Array.isArray(localAi.hostPermissions)) {
        const existingPerms = Array.isArray(localAi.hostPermissions) ? localAi.hostPermissions : [];
        const personalPerms = existingPerms.filter(
          (entry) => !isRecord(entry) || typeof entry.hostId !== 'string' || !ctx.projectHostIds.has(entry.hostId),
        );
        const projectPerms = (mergedAi?.hostPermissions ?? []).map((perm) => ({ ...perm }));
        nextSettingsAi.hostPermissions = [...personalPerms, ...projectPerms];
      }

      // quickMessages: keep all personal/other-project quickMessages untouched (never overwrite by slug or id).
      if (mergedAi?.quickMessages !== undefined || Array.isArray(localAi.quickMessages)) {
        const existingQms = Array.isArray(localAi.quickMessages) ? localAi.quickMessages : [];
        const personalQms: Array<Record<string, unknown>> = [];
        const personalQmIds = new Set<string>();
        const personalQmSlugs = new Set<string>();

        for (const entry of existingQms) {
          if (!isRecord(entry)) continue;
          const inThisProject =
            (typeof entry.group === 'string' && isPathInProjectCategoryScope(entry.group, ctx))
            || (ctx.projectId && entry.projectId === ctx.projectId);
          if (!inThisProject) {
            personalQms.push(entry);
            if (typeof entry.id === 'string') personalQmIds.add(entry.id);
            if (typeof entry.slug === 'string') personalQmSlugs.add(entry.slug);
          }
        }

        const safeProjectQms = (mergedAi?.quickMessages ?? []).filter(
          (msg) => !personalQmIds.has(msg.id) && !personalQmSlugs.has(msg.slug),
        );
        nextSettingsAi.quickMessages = [...personalQms, ...safeProjectQms];
      }

      nextLocal.settings = {
        ...local.settings,
        ai: nextSettingsAi as NonNullable<SyncPayload['settings']>['ai'] & Record<string, unknown>,
      };
    }
  }

  return {
    local: nextLocal,
    appliedCategories,
    ignoredDisabledCategories,
    rejectedOutOfScopeCount,
    strippedForbiddenAiKeys,
  };
}
