/**
 * Pure view helpers for the Team sync settings tab (fork: Clowder team sync).
 *
 * They turn team sync state, results and errors into i18n keys plus values so
 * the component stays presentation-only and the mapping is unit-tested. Only
 * domain types are imported (no sync engine), so node tests stay cheap.
 */
import { CLOWDER_SERVER_ERROR_CODES, serverErrorMessageKey } from '../../domain/clowderServer/accounts';
import type { GroupConfig, Host } from '../../domain/models';
import { SNIPPET_PACKAGE_NAME_PATTERN } from '../../domain/snippetPackage';
import {
  normalizeTeamGroupPath,
  type TeamOutOfScopeReference,
  type TeamUnreadableCredential,
} from '../../domain/teamSync';
// Type-only: erased at runtime, so the sync engine is not loaded.
import type { TeamChangedCounts, TeamJoinConflict, TeamSyncRunResult, TeamSyncSkipReason } from './teamSyncRound';

export interface TeamSyncMessage {
  key: string;
  values?: Record<string, string>;
  /** Values that are i18n keys themselves (translated before formatting). */
  valueKeys?: Record<string, string>;
  /** Values that are lists of messages (each translated, joined with ", "). */
  valueLists?: Record<string, TeamSyncMessage[]>;
}

// ---------------------------------------------------------------------------
// Group picker
// ---------------------------------------------------------------------------

export interface TeamGroupPathSource {
  hosts: ReadonlyArray<Pick<Host, 'group'>>;
  customGroups?: readonly string[];
  groupConfigs?: ReadonlyArray<Pick<GroupConfig, 'path'>>;
}

/**
 * Every host group path that exists locally: host groups, empty custom groups
 * and group configs, plus all their ancestors ("A/B" also yields "A").
 * Normalized, unique and sorted.
 */
export function listTeamGroupPaths(source: TeamGroupPathSource): string[] {
  const paths = new Set<string>();
  const add = (value: unknown) => {
    const normalized = normalizeTeamGroupPath(value);
    if (!normalized) return;
    const parts = normalized.split('/');
    for (let index = 1; index <= parts.length; index += 1) {
      paths.add(parts.slice(0, index).join('/'));
    }
  };
  for (const host of source.hosts ?? []) add(host.group);
  for (const path of source.customGroups ?? []) add(path);
  for (const config of source.groupConfigs ?? []) add(config.path);
  return [...paths].sort((a, b) => a.localeCompare(b));
}

/** True when the configured team group still exists on this device. */
export function isTeamGroupPathPresent(
  groupPath: string | null | undefined,
  paths: readonly string[],
): boolean {
  const normalized = normalizeTeamGroupPath(groupPath);
  return Boolean(normalized) && paths.includes(normalized);
}

/**
 * Picking another group while a team file already exists makes teammates'
 * apps report a group mismatch until they pick the same group, so ask first.
 * Stopping sharing (null) never needs a confirmation: nothing is deleted.
 */
export function shouldConfirmTeamGroupChange(input: {
  current: string | null;
  next: string | null;
  teamFileExists: boolean;
}): boolean {
  const next = normalizeTeamGroupPath(input.next);
  if (!next || !input.teamFileExists) return false;
  return next !== normalizeTeamGroupPath(input.current);
}

/**
 * What picking `next` in the group picker does:
 * - 'none': nothing changes (the same group; "Not selected" while already
 *   opted out);
 * - 'confirm': ask first (another group while a team file exists);
 * - 'commit': save it. "Not selected" while joining (no group, joining from
 *   the team file allowed) is a real change: it opts out of joining.
 */
export function planTeamGroupChange(input: {
  current: string | null;
  next: string | null;
  joinDisabled: boolean;
  teamFileExists: boolean;
  /**
   * The group the team file is for, when known (F2): picking it again
   * (after "Not selected" or another pick) replaces nothing and makes no
   * mismatch, so it needs no confirmation. Known means a team file was seen
   * here: picking another group asks (fix7 R6-DEADEND), also when this
   * device never synced.
   */
  teamFileGroupPath?: string | null;
}): 'none' | 'confirm' | 'commit' {
  const next = normalizeTeamGroupPath(input.next) || null;
  const current = normalizeTeamGroupPath(input.current) || null;
  const teamFileGroupPath = normalizeTeamGroupPath(input.teamFileGroupPath) || null;
  if (next === current) return !next && !input.joinDisabled ? 'commit' : 'none';
  if (next && next === teamFileGroupPath) return 'commit';
  const teamFileExists = input.teamFileExists || Boolean(teamFileGroupPath);
  if (next && shouldConfirmTeamGroupChange({ current, next, teamFileExists })) {
    return 'confirm';
  }
  return 'commit';
}

/**
 * The text of "Change the team group?" (fix7 R6-DEADEND): what happens after
 * picking `next` while a team file exists — the sync sends nothing and asks
 * first (R6: share `next`, replacing the team file, or keep the file's
 * group); only "Share" replaces the file.
 */
export function describeTeamGroupChangeConfirm(input: {
  next: string;
  teamFileGroupPath?: string | null;
}): TeamSyncMessage {
  const next = normalizeTeamGroupPath(input.next);
  const teamGroup = normalizeTeamGroupPath(input.teamFileGroupPath);
  return teamGroup && teamGroup !== next
    ? { key: 'teamSync.group.changeConfirm.messageGroup', values: { next, teamGroup } }
    : { key: 'teamSync.group.changeConfirm.message', values: { next } };
}

// ---------------------------------------------------------------------------
// Results and errors
// ---------------------------------------------------------------------------

export type { TeamSyncSkipReason };

const SKIP_REASON_KEYS: Record<TeamSyncSkipReason, string> = {
  noProvider: 'teamSync.error.noProvider',
  noGroup: 'teamSync.error.noGroup',
  joinDisabled: 'teamSync.error.joinDisabled',
  busy: 'teamSync.error.busy',
  locked: 'teamSync.error.locked',
  // Same situations and wording as the personal auto-sync guards.
  restoreInProgress: 'sync.autoSync.restoreInProgress',
  interruptedApply: 'sync.autoSync.interruptedApplyMessage',
  vaultNotReady: 'teamSync.error.vaultNotReady',
  credentialsUnavailable: 'teamSync.error.credentialsUnavailable',
  groupMissing: 'teamSync.error.groupMissing',
  joinNeedsConfirmation: 'teamSync.error.joinNeedsConfirmation',
  copiesNeedConfirmation: 'teamSync.error.copiesNeedConfirmation',
  groupChanged: 'teamSync.error.groupChanged',
  staleData: 'teamSync.error.staleData', // Fork (clowder projects, 3.23)
  // Fork (clowder projects, A2b)
  idInOtherProject: 'teamSync.error.idInOtherProject',
  idCollision: 'teamSync.error.idCollision',
  projectStateWriteFailed: 'teamSync.error.projectStateWriteFailed',
  foreignCredentials: 'teamSync.error.foreignCredentials', // Fork (clowder projects, A2d, 3.6 п. 6)
  // Fork (clowder projects, A3a, 3.21)
  projectFileNewerFormat: 'teamSync.error.projectFileNewerFormat',
  projectFileOtherProject: 'teamSync.error.projectFileOtherProject',
  projectGroupConflict: 'teamSync.error.projectGroupConflict', // Fork (clowder projects, A4, 3.2)
  // Fork (clowder server, B4): С1, С2, roles and sessions of a server project
  serverForgotProject: 'teamSync.error.serverForgotProject',
  serverProjectGone: 'teamSync.error.serverProjectGone',
  serverWentBack: 'teamSync.error.serverWentBack',
  serverProjectKeyChanged: 'teamSync.error.serverProjectKeyChanged', // B4 review CRY-1
  serverProjectKeyUnverified: 'teamSync.error.serverProjectKeyUnverified', // fix F3
  serverProjectKeyOwnerUnknown: 'teamSync.error.serverProjectKeyOwnerUnknown', // B5 recheck 3
  serverReadOnly: 'teamSync.error.serverReadOnly',
  serverRotationNeeded: 'teamSync.error.serverRotationNeeded',
  serverProjectRemoved: 'teamSync.error.serverProjectRemoved',
  serverNeedsLogin: 'teamSync.error.serverNeedsLogin',
};

export function describeTeamSyncSkipReason(reason: TeamSyncSkipReason): TeamSyncMessage {
  return { key: SKIP_REASON_KEYS[reason] ?? 'teamSync.error.generic' };
}

export function describeTeamSyncRunResult(result: TeamSyncRunResult): TeamSyncMessage {
  // Fork (clowder projects, A2d, 3.6 п. 6): references to items that are nowhere here — a warning, the round went on.
  const dangling = result.danglingReferences ?? [];
  if (dangling.length > 0) {
    const base = describeTeamSyncRunResult({ ...result, danglingReferences: undefined });
    const shown = dangling.slice(0, TEAM_CREDENTIALS_SHOWN).map((item): TeamSyncMessage => ({
      key: 'teamSync.foreign.item', values: { source: item.sourceLabel, target: item.targetId },
    }));
    const hidden = dangling.length - shown.length;
    return {
      key: 'teamSync.result.withDangling',
      valueLists: {
        result: [base],
        items: hidden > 0 ? [...shown, { key: 'teamSync.credentials.more', values: { count: String(hidden) } }] : shown,
      },
    };
  }
  // Fork (clowder projects, A8 f1): the project's version replaced what differed here (no base): kept as personal copies.
  const kept = result.keptAsPersonal?.items ?? [];
  if (kept.length > 0) {
    const base = describeTeamSyncRunResult({ ...result, keptAsPersonal: undefined });
    const shown = kept.slice(0, TEAM_CREDENTIALS_SHOWN).map((item): TeamSyncMessage => ({
      key: 'teamSync.result.keptPersonalItem', values: { label: item.label },
    }));
    const hidden = kept.length - shown.length;
    return {
      key: 'teamSync.result.withKeptPersonal',
      values: { group: result.keptAsPersonal?.group ?? '' },
      valueLists: {
        result: [base],
        items: hidden > 0 ? [...shown, { key: 'teamSync.credentials.more', values: { count: String(hidden) } }] : shown,
      },
    };
  }
  // G2: "Switch to group" left something in the previous group: say what.
  const left = result.leftInPreviousGroup;
  if (left && normalizeTeamGroupPath(left.groupPath)) {
    const base = describeTeamSyncRunResult({ ...result, leftInPreviousGroup: undefined });
    return {
      key: 'teamSync.result.leftInPreviousGroup',
      values: {
        previous: normalizeTeamGroupPath(left.groupPath),
        hosts: String(left.hosts ?? 0),
        snippets: String(left.snippets ?? 0),
        groups: String(left.groups ?? 0),
      },
      valueLists: { result: [base] },
    };
  }
  if (result.adoptedGroupPath) {
    return { key: 'teamSync.result.joined', values: { group: result.adoptedGroupPath } };
  }
  switch (result.status) {
    case 'pulled':
      return { key: result.pushedAfterPull ? 'teamSync.result.pulledAndPushed' : 'teamSync.result.pulled' };
    case 'pushed':
      // S6: a teammate's upload landed meanwhile and was merged in (and
      // applied here): say both directions.
      return { key: result.mergedTeamChanges ? 'teamSync.result.pulledAndPushed' : 'teamSync.result.pushed' };
    case 'unchanged':
      return { key: 'teamSync.result.unchanged' };
    default:
      return result.reason
        ? describeTeamSyncSkipReason(result.reason)
        : { key: 'teamSync.result.unchanged' };
  }
}

export type TeamSyncErrorView =
  | { kind: 'mismatch'; message: TeamSyncMessage; localGroupPath: string; remoteGroupPath: string }
  | {
      kind: 'skipped';
      message: TeamSyncMessage;
      reason: TeamSyncSkipReason;
      /**
       * Fork (clowder projects, A4, 3.4): `idInOtherProject` — «Отделить копию
       * для «B»» (`projectName`: B); `needs`: it could not be carried out
       * (nothing was changed).
       */
      split?: { projectName?: string; needs?: 'unreadableSecret' | 'other' };
    }
  /**
   * Joining would merge a same-named local group, or take over local copies
   * of team items outside the group (`joining`: no group selected yet): ask.
   */
  | {
      kind: 'joinConfirm';
      message: TeamSyncMessage;
      conflict: TeamJoinConflict;
      joining: boolean;
      /** Extra line about copies outside the group (with a same-named group). */
      note?: TeamSyncMessage;
      /**
       * Fork (clowder projects, A3b, 3.13 п. 6): «Ключ «X» удалён в проекте
       * (Иван, 15.10), а у вас другая версия» — «Взять версию проекта»
       * removes it here, «Объединить» sends yours back.
       */
      removedNote?: TeamSyncMessage;
    }
  /** The shrink guard stopped the upload: show what and offer to send anyway. */
  | { kind: 'shrinkBlocked'; message: TeamSyncMessage }
  | { kind: 'wrongKey'; message: TeamSyncMessage }
  | { kind: 'other'; message: TeamSyncMessage }
  /**
   * Fork (clowder projects, A2d, 3.6 п. 6): project items use items of
   * another space: «Добавить в проект» (not for removed ids) and «Снять
   * ссылку»; `needs`: «Добавить в проект» waits for another answer.
   */
  | {
      kind: 'foreign';
      message: TeamSyncMessage;
      canAdd: boolean;
      needs?: 'confirmOtherProjects' | 'olderCopy' | 'unreadableSecret' | 'other';
      /** The names an older-copy question shows. */
      olderCopy?: { label: string; copies: string[] };
      /** What «Добавить в проект» copies or lists: the confirmation names them first (7.2). */
      addLabels?: string[];
      /**
       * Fork (clowder projects, A3b, 3.13, 7.2): the items removed in the
       * project the question names (only «Снять ссылку»): «Добавить в
       * проект» names them too and removes their references in the same answer.
       */
      removedLabels?: string[];
    }
  /** Fork (clowder projects, A2d, 3.4a): «Взять версию проекта, мой — личной копией». */
  | { kind: 'collision'; message: TeamSyncMessage };

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error ?? '');
};

const errorNameOf = (error: unknown): string =>
  error && typeof error === 'object' && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : '';

/**
 * True for AES-GCM authentication failures: the team file was encrypted with
 * another team master key (WebCrypto throws a bare OperationError).
 */
export function isTeamDecryptFailure(error: unknown): boolean {
  if (errorNameOf(error) === 'OperationError') return true;
  const message = errorMessageOf(error);
  return /Decryption failed|operation-specific reason|unable to authenticate data/i.test(message);
}

const isLinuxEnvironment = (): boolean => {
  if (typeof navigator !== 'undefined') {
    const platform = navigator.platform || '';
    const ua = navigator.userAgent || '';
    if (/Linux/i.test(platform) || /Linux/i.test(ua)) return true;
    if (platform || ua) return false;
  }
  if (typeof process !== 'undefined' && typeof process.platform === 'string') {
    return process.platform === 'linux';
  }
  return false;
};

const isRawSafeStorageUnavailableError = (name: string, message: string): boolean => {
  if (/gnome-keyring|kwallet6|--password-store=/i.test(message)) {
    return false;
  }
  return (
    name === 'VaultBackupEncryptionUnavailableError'
    || ((name === 'ProtectiveBackupUnavailableError' || /VaultBackupEncryptionUnavailableError|VAULT_BACKUP_ENCRYPTION_UNAVAILABLE|Secure storage is unavailable/i.test(message))
      && /VaultBackupEncryptionUnavailableError|VAULT_BACKUP_ENCRYPTION_UNAVAILABLE|Secure storage is unavailable/i.test(message))
  );
};

/**
 * Map an error thrown by a manual team sync round (or a team key / provider
 * action) to a localized message. Errors are matched by name and fields so
 * this module does not import the sync engine.
 */
export function describeTeamSyncError(
  error: unknown,
  options?: { isLinux?: boolean },
): TeamSyncErrorView {
  const name = errorNameOf(error);
  if (name === 'TeamSyncScopeMismatchError') {
    const { localGroupPath, remoteGroupPath } = error as {
      localGroupPath?: unknown;
      remoteGroupPath?: unknown;
    };
    const local = normalizeTeamGroupPath(localGroupPath);
    const remote = normalizeTeamGroupPath(remoteGroupPath);
    return {
      kind: 'mismatch',
      localGroupPath: local,
      remoteGroupPath: remote,
      message: { key: 'teamSync.error.mismatch', values: { local, remote } },
    };
  }
  if (name === 'TeamSyncGroupChangedError') {
    return { kind: 'skipped', reason: 'groupChanged', message: describeTeamSyncSkipReason('groupChanged') };
  }
  if (name === 'TeamSyncSkippedError') {
    const reason = (error as { reason?: unknown }).reason;
    const conflict = readJoinConflict((error as { joinConflict?: unknown }).joinConflict);
    if ((reason === 'joinNeedsConfirmation' || reason === 'copiesNeedConfirmation') && conflict) {
      const note = describeTeamJoinCopiesNote(conflict);
      const removedNote = describeTeamRemovedInProject(conflict); // Fork (clowder projects, A3b)
      return {
        kind: 'joinConfirm',
        conflict,
        joining: reason === 'joinNeedsConfirmation',
        message: describeTeamJoinConflict(conflict),
        ...(note ? { note } : {}),
        ...(removedNote ? { removedNote } : {}),
      };
    }
    // Fork (clowder projects, A2d, 3.6 п. 6 / 3.4a): the questions of the spaces.
    if (reason === 'foreignCredentials') return describeTeamForeignReferences(error);
    // Fork (clowder projects, A4, 3.4 / 3.2): the questions of several projects.
    if (reason === 'idInOtherProject') return describeTeamOtherProjectItems(error);
    if (reason === 'projectGroupConflict') {
      return { kind: 'skipped', reason, message: describeTeamProjectGroupConflict((error as { groupConflict?: unknown }).groupConflict) };
    }
    if (reason === 'idCollision') {
      const plan = (error as { collisionPlan?: { status?: unknown; label?: unknown; id?: unknown } }).collisionPlan;
      if (plan && (plan.status === 'unreadableSecret' || plan.status === 'copyIdTaken')) {
        const item = typeof plan.label === 'string' && plan.label ? plan.label : String(plan.id ?? '?');
        return {
          kind: 'collision',
          message: {
            key: 'teamSync.error.idCollisionCannotKeep',
            valueLists: { reason: [{ key: `projects.space.notice.${plan.status}`, values: { item } }] },
          },
        };
      }
      return { kind: 'collision', message: describeTeamSyncSkipReason('idCollision') };
    }
    const credentials = readCredentials((error as { credentials?: unknown }).credentials);
    if (reason === 'credentialsUnavailable' && credentials.length > 0) {
      return { kind: 'skipped', reason, message: describeTeamUnreadableCredentials(credentials) };
    }
    if (typeof reason === 'string' && reason in SKIP_REASON_KEYS) {
      const skipReason = reason as TeamSyncSkipReason;
      return { kind: 'skipped', reason: skipReason, message: describeTeamSyncSkipReason(skipReason) };
    }
  }
  // Fork (clowder projects, A2b, 3.19 P5-K): the project manager's last line refused the upload.
  if (name === 'ProjectForeignItemError') {
    return { kind: 'other', message: { key: 'teamSync.error.projectForeignItem' } };
  }
  if (name === 'TeamSyncShrinkBlockedError') {
    return {
      kind: 'shrinkBlocked',
      message: describeTeamShrinkFinding((error as { finding?: unknown }).finding),
    };
  }
  if (isTeamDecryptFailure(error)) {
    return { kind: 'wrongKey', message: { key: 'teamSync.error.wrongKey' } };
  }
  const message = errorMessageOf(error);
  const isLinux = options?.isLinux ?? isLinuxEnvironment();
  if (isLinux && isRawSafeStorageUnavailableError(name, message)) {
    return {
      kind: 'other',
      message: { key: 'cloudSync.localBackups.protectiveBackupFailedLinux', values: { message } },
    };
  }
  if (/Team group (path )?is not configured/i.test(message)) {
    return { kind: 'skipped', reason: 'noGroup', message: { key: 'teamSync.error.groupNotSelected' } };
  }
  if (/Vault is locked|No master key configured/i.test(message)) {
    return { kind: 'skipped', reason: 'locked', message: describeTeamSyncSkipReason('locked') };
  }
  if (message === 'Team sync failed' || !message) {
    return { kind: 'other', message: { key: 'teamSync.error.pushFailed' } };
  }
  // UI-8: known server error codes (e.g. project_key_missing, busy) turn into their localized texts.
  const serverMatch = /^Clowder server: ([a-z][a-z0-9_]*)$/.exec(message);
  if (serverMatch && CLOWDER_SERVER_ERROR_CODES.includes(serverMatch[1])) {
    return { kind: 'other', message: { key: serverErrorMessageKey(serverMatch[1]) } };
  }
  return { kind: 'other', message: { key: 'teamSync.error.generic', values: { message } } };
}

/** Fork (clowder projects, A4): the text of a name that may be missing. */
const textOr = (value: unknown, fallback: string): string => (typeof value === 'string' && value ? value : fallback);

/**
 * Fork (clowder projects, A4, 3.2): «Файл «Проекта 2» теперь для группы
 * «Freedom», а на этом устройстве это группа проекта «Freedom». Ничего не
 * изменено. Попросите участников «Проекта 2» переименовать группу.»
 */
export function describeTeamProjectGroupConflict(value: unknown): TeamSyncMessage {
  const conflict = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const group = normalizeTeamGroupPath(conflict.groupPath);
  if (!group) return describeTeamSyncSkipReason('projectGroupConflict');
  const other = textOr(conflict.otherProjectName, textOr(conflict.otherProjectId, '?'));
  const project = textOr(conflict.projectName, '?');
  const otherGroup = normalizeTeamGroupPath(conflict.otherGroupPath) || group;
  const reason = conflict.reason === 'insideOtherProject' || conflict.reason === 'containsOtherProject' ? conflict.reason : 'sameGroup';
  return {
    key: `teamSync.error.projectGroupConflict.${reason}`,
    values: { project, group, other, otherGroup },
  };
}

const OTHER_PROJECT_KINDS = new Set(['keys', 'identities', 'proxyProfiles']);

/**
 * Fork (clowder projects, A4, 3.4): «Ключ «X» из файла «B» уже есть в
 * проекте «A»» for each id (at most five, then a count), and the answer
 * «Отделить копию для «B»».
 */
function describeTeamOtherProjectItems(error: unknown): TeamSyncErrorView {
  const raw = (error as { projectItems?: unknown }).projectItems;
  const projectName = textOr((error as { projectName?: unknown }).projectName, '');
  const items = (Array.isArray(raw) ? raw : []).filter((item): item is { kind: string; id: string; label?: unknown; projectName?: unknown; projectId?: unknown } =>
    Boolean(item) && typeof item === 'object' && OTHER_PROJECT_KINDS.has((item as { kind?: unknown }).kind as string)
    && typeof (item as { id?: unknown }).id === 'string');
  const plan = (error as { splitPlan?: { status?: unknown; label?: unknown; id?: unknown } }).splitPlan;
  const needs: 'unreadableSecret' | 'other' | undefined = plan && typeof plan.status === 'string' ? (plan.status === 'unreadableSecret' ? 'unreadableSecret' : 'other') : undefined;
  const split = { ...(projectName ? { projectName } : {}), ...(needs ? { needs } : {}) };
  if (items.length === 0) {
    return { kind: 'skipped', reason: 'idInOtherProject', message: describeTeamSyncSkipReason('idInOtherProject'), split };
  }
  const shown = items.slice(0, TEAM_CREDENTIALS_SHOWN).map((item): TeamSyncMessage => ({
    key: `teamSync.otherProject.${item.kind}`,
    values: {
      label: textOr(item.label, item.id),
      file: projectName || '?',
      project: textOr(item.projectName, textOr(item.projectId, '?')),
    },
  }));
  const hidden = items.length - shown.length;
  const list = hidden > 0 ? [...shown, { key: 'teamSync.credentials.more', values: { count: String(hidden) } }] : shown;
  const message: TeamSyncMessage = needs === 'unreadableSecret'
    ? {
        key: 'teamSync.error.idInOtherProjectCannotSplit',
        values: { item: textOr(plan?.label, textOr(plan?.id, '?')) },
        valueLists: { items: list },
      }
    : { key: 'teamSync.error.idInOtherProjectItems', valueLists: { items: list } };
  return { kind: 'skipped', reason: 'idInOtherProject', message, split };
}

const readCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** The collections a conflict counts changes in, in the order they are named. */
const TEAM_CHANGED_KINDS = ['hosts', 'snippets', 'scripts', 'identities', 'keys', 'proxyProfiles', 'groupSettings'] as const;

const readChangedCounts = (value: unknown): TeamChangedCounts | null => {
  if (!value || typeof value !== 'object') return null;
  const counts: TeamChangedCounts = {};
  for (const kind of TEAM_CHANGED_KINDS) {
    const count = readCount((value as Record<string, unknown>)[kind]);
    if (count > 0) counts[kind] = count;
  }
  return Object.keys(counts).length > 0 ? counts : null;
};

const readJoinConflict = (value: unknown): TeamJoinConflict | null => {
  if (!value || typeof value !== 'object') return null;
  const {
    groupPath, hosts, snippets, groupSettings, changed, changedItems, changedNotInBase, copyHosts, copySnippets, packages,
    teamFileGroupPath,
  } = value as Partial<TeamJoinConflict>;
  const group = normalizeTeamGroupPath(groupPath);
  if (!group) return null;
  const packagePaths = Array.isArray(packages)
    ? [...new Set(packages.map((path) => normalizeTeamGroupPath(path)).filter(Boolean))]
    : [];
  const counts = readChangedCounts(changedItems);
  const fileGroup = normalizeTeamGroupPath(teamFileGroupPath);
  const removed = readRemovedInProject((value as { removedInProject?: unknown }).removedInProject); // Fork (clowder projects, A3b)
  return {
    groupPath: group,
    hosts: readCount(hosts),
    snippets: readCount(snippets),
    ...(readCount(groupSettings) > 0 ? { groupSettings: readCount(groupSettings) } : {}),
    ...(readCount(changed) > 0 ? { changed: readCount(changed) } : {}),
    ...(readCount(changed) > 0 && counts ? { changedItems: counts } : {}),
    ...(readCount(changed) > 0 && readCount(changedNotInBase) > 0 ? { changedNotInBase: readCount(changedNotInBase) } : {}),
    ...(readCount(copyHosts) > 0 ? { copyHosts: readCount(copyHosts) } : {}),
    ...(readCount(copySnippets) > 0 ? { copySnippets: readCount(copySnippets) } : {}),
    ...(packagePaths.length > 0 ? { packages: packagePaths } : {}),
    ...(fileGroup && fileGroup !== group ? { teamFileGroupPath: fileGroup } : {}),
    ...(removed.length > 0 ? { removedInProject: removed } : {}),
  };
};

const REMOVED_KINDS = new Set(['keys', 'identities', 'proxyProfiles']);

/** Fork (clowder projects, A3b, 3.13 п. 6): the items «удалён в проекте, у вас другая версия» of a question. */
const readRemovedInProject = (value: unknown): NonNullable<TeamJoinConflict['removedInProject']> =>
  (Array.isArray(value)
    ? value.filter((item): item is NonNullable<TeamJoinConflict['removedInProject']>[number] =>
      Boolean(item) && typeof item === 'object'
      && REMOVED_KINDS.has((item as { kind?: unknown }).kind as string)
      && typeof (item as { id?: unknown }).id === 'string'
      && typeof (item as { label?: unknown }).label === 'string'
      && typeof (item as { at?: unknown }).at === 'number')
    : []);

/** «15.10» of a removal (the texts of 3.13 п. 6). */
const shortRemovalDate = (at: number): string => {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  const two = (part: number) => String(part).padStart(2, '0');
  return `${two(date.getDate())}.${two(date.getMonth() + 1)}`;
};

/**
 * Fork (clowder projects, A3b, 3.13 п. 6, N5): «Ключ «X» удалён в проекте
 * (Иван, 15.10), а у вас другая версия» (at most five, then a count), or
 * null when the question has none.
 */
function describeTeamRemovedInProject(conflict: TeamJoinConflict): TeamSyncMessage | null {
  const removed = conflict.removedInProject ?? [];
  if (removed.length === 0) return null;
  const shown = removed.slice(0, TEAM_CREDENTIALS_SHOWN).map((item): TeamSyncMessage => ({
    key: item.byName ? `teamSync.removed.${item.kind}By` : `teamSync.removed.${item.kind}`,
    values: { label: item.label, date: shortRemovalDate(item.at), ...(item.byName ? { by: item.byName } : {}) },
  }));
  const hidden = removed.length - shown.length;
  return {
    key: 'teamSync.join.removedInProject',
    valueLists: {
      items: hidden > 0 ? [...shown, { key: 'teamSync.credentials.more', values: { count: String(hidden) } }] : shown,
    },
  };
}

const CREDENTIAL_KINDS = new Set<TeamUnreadableCredential['kind']>(['host', 'key', 'identity', 'proxyProfile', 'groupSettings']);

const readCredentials = (value: unknown): TeamUnreadableCredential[] =>
  Array.isArray(value)
    ? value.filter((item): item is TeamUnreadableCredential =>
      Boolean(item) && typeof item === 'object'
      && CREDENTIAL_KINDS.has((item as TeamUnreadableCredential).kind)
      && typeof (item as TeamUnreadableCredential).label === 'string')
    : [];

/** How many unreadable team items the message names before "...and N more". */
export const TEAM_CREDENTIALS_SHOWN = 5;

/**
 * credentialsUnavailable for the team: which team hosts / keys / identities
 * this device cannot read, and that team updates are paused until they are
 * entered again.
 */
/** Fork (clowder projects, A2d, 3.6 п. 6): the foreign references of a skipped round (at most five, then a count). */
function describeTeamForeignReferences(error: unknown): TeamSyncErrorView {
  const raw = (error as { foreignReferences?: unknown }).foreignReferences;
  const references = Array.isArray(raw)
    ? raw.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    : [];
  const text = (value: unknown, fallback = '?') => (typeof value === 'string' && value ? value : fallback);
  const shown = references.slice(0, TEAM_CREDENTIALS_SHOWN).map((item): TeamSyncMessage => {
    const values = { source: text(item.sourceLabel), target: text(item.targetLabel, text(item.targetId)) };
    // Fork (clowder projects, A3b fix r3): the removed item it brings along (the key of an identity) is named.
    if (item.removed === true && typeof item.removedVia === 'string' && item.removedVia) {
      return { key: 'teamSync.foreign.itemRemovedVia', values: { ...values, via: item.removedVia } };
    }
    return { key: item.removed === true ? 'teamSync.foreign.itemRemoved' : 'teamSync.foreign.item', values };
  });
  const hidden = references.length - shown.length;
  const addable = (item: Record<string, unknown>) => Array.isArray(item.actions)
    && item.actions.some((action) => action === 'addToProject' || action === 'copyScriptToProject');
  const canAdd = references.some(addable);
  const addLabels = [...new Set(references.filter(addable).map((item) => `«${text(item.targetLabel, text(item.targetId))}»`))];
  // Fork (clowder projects, A3b, 3.13): a mixed question — the removed ones go with «Добавить в проект» (named).
  const removedLabels = [...new Set(references.filter((item) => item.removed === true)
    .map((item) => `«${text(item.targetLabel, text(item.targetId))}»`))];
  const plan = (error as { foreignPlan?: { status?: unknown; label?: unknown; copies?: unknown } }).foreignPlan;
  const needs = !plan ? undefined
    : plan.status === 'confirmOtherProjects' || plan.status === 'olderCopy' || plan.status === 'unreadableSecret'
      ? plan.status
      : 'other';
  return {
    kind: 'foreign',
    canAdd,
    ...(addLabels.length > 0 ? { addLabels } : {}),
    ...(canAdd && removedLabels.length > 0 ? { removedLabels } : {}),
    message: {
      key: needs === 'unreadableSecret' ? 'teamSync.error.foreignUnreadable' : 'teamSync.error.foreignCredentials',
      valueLists: {
        items: hidden > 0 ? [...shown, { key: 'teamSync.credentials.more', values: { count: String(hidden) } }] : shown,
      },
    },
    ...(needs ? { needs } : {}),
    ...(needs === 'olderCopy' ? {
      olderCopy: {
        label: text(plan?.label),
        copies: Array.isArray(plan?.copies) ? (plan?.copies as Array<{ label?: unknown }>).map((copy) => text(copy?.label)) : [],
      },
    } : {}),
  };
}

export function describeTeamUnreadableCredentials(
  credentials: readonly TeamUnreadableCredential[],
): TeamSyncMessage {
  const shown = credentials.slice(0, TEAM_CREDENTIALS_SHOWN).map((item): TeamSyncMessage => ({
    key: `teamSync.credentials.${item.kind}`,
    values: { label: item.label },
  }));
  const hidden = credentials.length - shown.length;
  return {
    key: 'teamSync.error.credentialsUnavailableList',
    valueLists: {
      items: hidden > 0 ? [...shown, { key: 'teamSync.credentials.more', values: { count: String(hidden) } }] : shown,
    },
  };
}

/**
 * A new name for the user's own group or snippet package that is valid for
 * both (snippet package names allow only letters, digits, "-" and "_").
 */
export function suggestTeamPrivateName(groupPath: string): string {
  const last = normalizeTeamGroupPath(groupPath).split('/').pop() ?? '';
  const base = Array.from(last).map((char) => (SNIPPET_PACKAGE_NAME_PATTERN.test(char) ? char : '_')).join('')
    .replace(/_+/g, '_').replace(/^_|_$/g, '');
  return `${base || 'group'}_mine`;
}

/**
 * True when the conflict is about this device's own items in the group (a
 * same-named local group with content, or team copies changed here).
 */
export const isTeamSameNameConflict = (conflict: TeamJoinConflict): boolean =>
  conflict.hosts > 0 || conflict.snippets > 0 || (conflict.groupSettings ?? 0) > 0 || (conflict.changed ?? 0) > 0;

/**
 * Only copies of team items and settings changed here (S5, fix6 R6): nothing
 * to rename; the answers are merge / take the team version / don't join.
 */
export const isTeamChangedOnlyConflict = (conflict: TeamJoinConflict): boolean =>
  (conflict.changed ?? 0) > 0 && !conflict.hosts && !conflict.snippets && !(conflict.groupSettings ?? 0)
  && !conflict.teamFileGroupPath;
const isOnlyChangedConflict = isTeamChangedOnlyConflict;

/**
 * The picked group is not the team file's group (fix6, R6): sharing it
 * replaces the team file. Nothing to rename; the answers are share it /
 * keep the team file's group — also for a group with nothing of its own
 * yet (fix7 R6-DEADEND: the round always asks).
 */
export const isTeamOtherGroupConflict = (conflict: TeamJoinConflict): boolean =>
  Boolean(conflict.teamFileGroupPath);

/** "1 host(s), 2 key(s)": the per-collection counts of what changed here. */
const describeChangedItems = (conflict: TeamJoinConflict): TeamSyncMessage[] =>
  TEAM_CHANGED_KINDS
    .filter((kind) => (conflict.changedItems?.[kind] ?? 0) > 0)
    .map((kind) => ({ key: `teamSync.kind.${kind}`, values: { count: String(conflict.changedItems?.[kind]) } }));

/** The same-named HOST group has items of this device (not only a snippet package). */
const hasHostGroupConflict = (conflict: TeamJoinConflict): boolean =>
  conflict.hosts > 0 || (conflict.groupSettings ?? 0) > 0;

const copyCount = (conflict: TeamJoinConflict): number =>
  (conflict.copyHosts ?? 0) + (conflict.copySnippets ?? 0);

/**
 * "This device already has N hosts in «X»" (same-named group), or "N items
 * outside «X» are copies of team items", for the join / copies confirmation.
 */
export function describeTeamJoinConflict(conflict: TeamJoinConflict): TeamSyncMessage {
  if (conflict.teamFileGroupPath && isTeamOtherGroupConflict(conflict)) {
    // R6: name the team file's real group, never "the team file shares X".
    return {
      key: 'teamSync.join.otherGroup',
      values: {
        group: conflict.groupPath,
        teamGroup: conflict.teamFileGroupPath,
        hosts: String(conflict.hosts + (conflict.changedItems?.hosts ?? 0)),
        snippets: String(conflict.snippets + (conflict.changedItems?.snippets ?? 0)),
        settings: String((conflict.groupSettings ?? 0) + (conflict.changedItems?.groupSettings ?? 0)),
      },
    };
  }
  if (!isTeamSameNameConflict(conflict) && copyCount(conflict) > 0) {
    return {
      key: 'teamSync.join.copies',
      values: { group: conflict.groupPath, count: String(copyCount(conflict)) },
    };
  }
  if (isOnlyChangedConflict(conflict)) {
    const items = describeChangedItems(conflict);
    return items.length > 0
      ? { key: 'teamSync.join.changedList', values: { group: conflict.groupPath }, valueLists: { items } }
      : { key: 'teamSync.join.changed', values: { group: conflict.groupPath, count: String(conflict.changed) } };
  }
  if (!conflict.hosts && !conflict.snippets && (conflict.groupSettings ?? 0) > 0) {
    return {
      key: 'teamSync.join.foundSettings',
      values: { group: conflict.groupPath, settings: String(conflict.groupSettings) },
    };
  }
  if (conflict.packages?.length) {
    return {
      key: conflict.hosts > 0 ? 'teamSync.join.foundWithPackage' : 'teamSync.join.foundPackage',
      values: {
        group: conflict.groupPath,
        hosts: String(conflict.hosts),
        snippets: String(conflict.snippets),
        packages: conflict.packages.join(', '),
      },
    };
  }
  return {
    key: conflict.snippets > 0 ? 'teamSync.join.foundWithSnippets' : 'teamSync.join.found',
    values: {
      group: conflict.groupPath,
      hosts: String(conflict.hosts),
      snippets: String(conflict.snippets),
    },
  };
}

/**
 * The way out of a same-named conflict: rename first (a name valid for a
 * host group and a snippet package alike), or merge into the team.
 */
export function describeTeamJoinChoices(conflict: TeamJoinConflict): TeamSyncMessage {
  if (conflict.teamFileGroupPath && isTeamOtherGroupConflict(conflict)) {
    return {
      key: 'teamSync.join.otherGroupChoices',
      values: { group: conflict.groupPath, teamGroup: conflict.teamFileGroupPath },
    };
  }
  if (isOnlyChangedConflict(conflict)) {
    // R5B: some of them were never in this device's base (only the team file
    // has them): perhaps a group of its own with the team's name — the rename
    // hint stays.
    return (conflict.changedNotInBase ?? 0) > 0
      ? {
          key: 'teamSync.join.changedChoicesRename',
          values: { group: conflict.groupPath, suggestion: suggestTeamPrivateName(conflict.groupPath) },
        }
      : { key: 'teamSync.join.changedChoices', values: { group: conflict.groupPath } };
  }
  if (conflict.packages?.length) {
    return {
      // N3T: name the host group only when it has items of this device too.
      key: hasHostGroupConflict(conflict) ? 'teamSync.join.choicesPackage' : 'teamSync.join.choicesPackageOnly',
      values: {
        group: conflict.groupPath,
        packages: conflict.packages.join(', '),
        suggestion: suggestTeamPrivateName(conflict.packages[0]),
      },
    };
  }
  // Host groups only: the message suggests "{group}_mine".
  return { key: 'teamSync.join.choices', values: { group: conflict.groupPath } };
}

/**
 * With a same-named group: what merging does to copies outside the group;
 * otherwise, with other own items, the team copies changed here.
 */
function describeTeamJoinCopiesNote(conflict: TeamJoinConflict): TeamSyncMessage | null {
  if (!isTeamSameNameConflict(conflict)) return null;
  if (copyCount(conflict) > 0) {
    return {
      key: 'teamSync.join.copiesAlso',
      values: { group: conflict.groupPath, count: String(copyCount(conflict)) },
    };
  }
  if ((conflict.changed ?? 0) > 0 && !isOnlyChangedConflict(conflict)) {
    const items = describeChangedItems(conflict);
    return items.length > 0
      ? { key: 'teamSync.join.changedAlsoList', values: { group: conflict.groupPath }, valueLists: { items } }
      : { key: 'teamSync.join.changedAlso', values: { group: conflict.groupPath, count: String(conflict.changed) } };
  }
  return null;
}

/** What the shrink guard would have removed from the team file. */
export function describeTeamShrinkFinding(finding: unknown): TeamSyncMessage {
  const value = finding && typeof finding === 'object'
    ? finding as { entityType?: unknown; lost?: unknown; baseCount?: unknown }
    : null;
  if (!value || typeof value.entityType !== 'string' || typeof value.lost !== 'number') {
    return { key: 'teamSync.error.shrinkBlockedUnknown' };
  }
  return {
    key: 'teamSync.error.shrinkBlocked',
    values: {
      lost: String(value.lost),
      baseCount: String(typeof value.baseCount === 'number' ? value.baseCount : value.lost),
    },
    valueKeys: { entity: `sync.entityType.${value.entityType}` },
  };
}

// ---------------------------------------------------------------------------
// Team tab header
// ---------------------------------------------------------------------------

/**
 * The Team tab header line. "Group X is shared" only once something is
 * agreed or confirmed with the team for X (fix6, R6): before that, a group
 * waiting for an answer, or not synced yet, is called so.
 */
export function describeTeamSyncHeader(input: {
  securityState: string;
  providerName: string | null;
  groupPath: string | null;
  groupMissing: boolean;
  /** The agreement record for the group is agreed or merge-confirmed. */
  shared: boolean;
  /** A join / own-items question is waiting for the user. */
  questionPending: boolean;
}): TeamSyncMessage {
  if (input.securityState === 'NO_KEY') return { key: 'teamSync.header.noKey' };
  if (input.securityState === 'LOCKED') return { key: 'teamSync.header.locked' };
  if (!input.providerName) return { key: 'teamSync.header.noProvider' };
  if (!input.groupPath) return { key: 'teamSync.header.noGroup' };
  const values = { group: input.groupPath, provider: input.providerName };
  if (input.groupMissing) return { key: 'teamSync.header.groupMissing', values: { group: input.groupPath } };
  if (input.questionPending) return { key: 'teamSync.header.needsAnswer', values };
  return { key: input.shared ? 'teamSync.header.sharing' : 'teamSync.header.notShared', values };
}

// ---------------------------------------------------------------------------
// Team tab gating
// ---------------------------------------------------------------------------

/**
 * Why "Sync now" (and the other team actions that read this window's vault)
 * cannot run, or null. A settings window whose vault is still loading must
 * never run a team round: its empty snapshot would be applied as the vault.
 */
export function getTeamSyncDisabledReason(input: {
  hasKey: boolean;
  providerConnected: boolean;
  vaultReady: boolean;
}): TeamSyncMessage | null {
  if (!input.hasKey) return { key: 'teamSync.status.needKey' };
  if (!input.providerConnected) return { key: 'teamSync.status.needProvider' };
  if (!input.vaultReady) return { key: 'teamSync.status.vaultLoading' };
  return null;
}

/**
 * Whether a shown error is stale after a change in this window:
 * - 'context': the key was unlocked/changed or the team group changed;
 * - 'lastSync': a team round (here or in the main window) succeeded since.
 * A pending confirmation (join, shrink) stays until the user acts on it.
 */
export function isTeamRunErrorStale(
  view: TeamSyncErrorView,
  change: 'context' | 'lastSync',
): boolean {
  if (view.kind === 'joinConfirm' || view.kind === 'shrinkBlocked') return change === 'context';
  if (change === 'context') return true;
  return view.kind === 'wrongKey' || view.kind === 'mismatch' || view.kind === 'skipped';
}

// ---------------------------------------------------------------------------
// Out-of-scope references
// ---------------------------------------------------------------------------

export function describeTeamOutOfScopeReference(reference: TeamOutOfScopeReference): TeamSyncMessage {
  if (reference.kind === 'ancestorGroupConfig') {
    return { key: 'teamSync.outOfScope.ancestorGroupConfig', values: { path: reference.path } };
  }
  const values = {
    source: reference.sourceLabel || reference.sourceId,
    target: reference.targetLabel || reference.targetHostId,
  };
  if (reference.sourceType === 'groupConfig') {
    return {
      key: reference.missing
        ? 'teamSync.outOfScope.groupJumpHostMissing'
        : 'teamSync.outOfScope.groupJumpHost',
      values,
    };
  }
  return {
    key: reference.missing ? 'teamSync.outOfScope.jumpHostMissing' : 'teamSync.outOfScope.jumpHost',
    values,
  };
}
