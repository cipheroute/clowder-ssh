/**
 * «Кто что изменил» as the windows show it (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.6, 7.7, 7.4, section 8; 10.2 A6 —
 * Clowder 1.2).
 *
 * - The texts: a card's mark and an editor's line («Добавил: Иван, 14.10
 *   12:03. Изменил: Владелец, 15.10 09:12»; a record for another content —
 *   «Автор последней правки неизвестен (участник на старой версии)»), the
 *   round's notices of 7.7, the rows of «Последние изменения» and of
 *   «Участники».
 * - A member is named by the name they entered; with a device label — «Иван
 *   (ноутбук)»; two devices of one name without one — «Иван (устройство
 *   …a1f3)». Never the computer name.
 * - The notices of a round (7.7) go to the window that ran it as an event
 *   (the toasts listen, as for the removals of 3.13).
 *
 * The source is the device cache of each project (`meta_cache_v1`,
 * projectMeta.ts); nothing here writes the project file.
 */

import {
  clowderAuthorshipView,
  clowderMemberView,
  formatClowderMetaTime,
  type ClowderEditConflict,
  type ClowderReplacedOwnEdit,
} from '../../../domain/clowderMetaAuthors';
import type { ClowderMetaChange, ClowderMetaMember } from '../../../domain/clowderProjects';
import { SYNC_STORAGE_KEYS } from '../../../domain/sync';
import { LOCAL_STORAGE_ADAPTER_CHANGED_EVENT } from '../../../infrastructure/persistence/localStorageAdapter';
import type { TeamSyncRunResult } from '../teamSyncRound';
import type { ProjectWhoChanged } from './projectMeta';

export type WhoTranslate = (key: string, values?: Record<string, string | number>) => string;

/** «Последние изменения» shows the newest 50 (7.6). */
export const PROJECT_RECENT_CHANGES_SHOWN = 50;

/** The kinds the texts name (the item kinds of a project). */
const KNOWN_KINDS = new Set(['hosts', 'keys', 'identities', 'proxyProfiles', 'snippets', 'groupConfigs']);
const kindKey = (kind: string): string => (KNOWN_KINDS.has(kind) ? kind : 'other');

/**
 * A member's name in the texts. `self`: how this device is named — «вы»
 * (7.7) or its entered name (7.6; «вы» while it has none).
 */
export function describeProjectMember(
  t: WhoTranslate,
  members: Readonly<Record<string, ClowderMetaMember>> | null | undefined,
  deviceId: string | null | undefined,
  ownDeviceId: string | null | undefined,
  self: 'you' | 'name' = 'name',
): string {
  if (!deviceId) return t('projects.who.someone');
  const view = clowderMemberView(members, deviceId, ownDeviceId);
  if (view.self && (self === 'you' || !view.name)) return t('projects.who.you');
  const name = view.name || t('projects.who.member');
  if (view.deviceLabel) return t('projects.who.withLabel', { name, label: view.deviceLabel });
  if (view.showTail) return t('projects.who.withDevice', { name, tail: view.deviceTail });
  return name;
}

/**
 * A member's name in two parts, for a narrow row: the name and what tells
 * the device — «(устройство …a1f3)» (`device`: short, kept whole) or the
 * label the member typed (`label`: any length, cut before the name). The
 * same member as `describeProjectMember` names.
 */
export interface ProjectMemberParts {
  name: string;
  suffix: string;
  suffixKind: 'label' | 'device' | null;
}

export function describeProjectMemberParts(
  t: WhoTranslate,
  members: Readonly<Record<string, ClowderMetaMember>> | null | undefined,
  deviceId: string | null | undefined,
  ownDeviceId: string | null | undefined,
): ProjectMemberParts {
  if (!deviceId) return { name: t('projects.who.someone'), suffix: '', suffixKind: null };
  const view = clowderMemberView(members, deviceId, ownDeviceId);
  if (view.self && !view.name) return { name: t('projects.who.you'), suffix: '', suffixKind: null };
  const name = view.name || t('projects.who.member');
  if (view.deviceLabel) return { name, suffix: t('projects.who.labelSuffix', { label: view.deviceLabel }), suffixKind: 'label' };
  if (view.showTail) return { name, suffix: t('projects.who.deviceSuffix', { tail: view.deviceTail }), suffixKind: 'device' };
  return { name, suffix: '', suffixKind: null };
}

/**
 * 7.6: the text of a card's mark and of an editor's line about an item of a
 * project, or null (no record: nothing is shown).
 */
export function describeProjectItemAuthors(
  t: WhoTranslate,
  who: ProjectWhoChanged,
  key: string,
  ownDeviceId: string | null | undefined,
): string | null {
  const view = clowderAuthorshipView(who.authors[key], !who.stale.has(key));
  if (!view) return null;
  const parts: string[] = [];
  const at = (time: number | undefined) => formatClowderMetaTime(time);
  if (view.added) {
    parts.push(t(view.added.at !== undefined ? 'projects.who.added' : 'projects.who.addedNoTime', {
      name: describeProjectMember(t, who.members, view.added.by, ownDeviceId), time: at(view.added.at),
    }));
  }
  if (view.changed) {
    parts.push(t(view.changed.at !== undefined ? 'projects.who.changed' : 'projects.who.changedNoTime', {
      name: describeProjectMember(t, who.members, view.changed.by, ownDeviceId), time: at(view.changed.at),
    }));
  }
  if (view.lastEditUnknown) parts.push(t('projects.who.unknownLastEdit'));
  return parts.length > 0 ? parts.join(' ') : null;
}

/**
 * 7.7, the round that sent: «Хост «db-1» меняли вы и Иван. Оставлена ваша
 * версия, правка участника от 15.10 14:02 заменена.» — the time in a clause of
 * its own: a name may carry parentheses («Иван (устройство …a1f3)»).
 */
export function describeEditConflict(
  t: WhoTranslate,
  conflict: ClowderEditConflict,
  members: Readonly<Record<string, ClowderMetaMember>> | null | undefined,
  ownDeviceId: string | null | undefined,
): string {
  const kind = t(`projects.who.kindTitle.${kindKey(conflict.kind)}`);
  if (!conflict.theirs.by) return t('projects.who.conflictUnknown', { kind, item: conflict.label });
  const name = describeProjectMember(t, members, conflict.theirs.by, ownDeviceId);
  return conflict.theirs.at !== undefined
    ? t('projects.who.conflict', { kind, item: conflict.label, name, time: formatClowderMetaTime(conflict.theirs.at) })
    : t('projects.who.conflictNoTime', { kind, item: conflict.label, name });
}

/** 7.7, the member whose edit was replaced, at the next pull: «Ваша правка «db-1» от 14:02 заменена …». */
export function describeReplacedEdit(
  t: WhoTranslate,
  edit: ClowderReplacedOwnEdit,
  members: Readonly<Record<string, ClowderMetaMember>> | null | undefined,
  ownDeviceId: string | null | undefined,
): string {
  const yours = edit.ownAt !== undefined
    ? t('projects.who.yourEditAt', { item: edit.label, time: formatClowderMetaTime(edit.ownAt) })
    : t('projects.who.yourEdit', { item: edit.label });
  if (!edit.by) return t('projects.who.replacedUnknown', { yours });
  const name = describeProjectMember(t, members, edit.by, ownDeviceId);
  return edit.at !== undefined
    ? t('projects.who.replaced', { yours, name, time: formatClowderMetaTime(edit.at) })
    : t('projects.who.replacedNoTime', { yours, name });
}

/** One row of «Последние изменения»: кто, что, действие, когда. */
export interface ProjectChangeRow {
  key: string;
  who: string;
  /** `who` in two parts: the name and what tells the device. */
  whoParts: ProjectMemberParts;
  what: string;
  action: string;
  when: string;
}

/** 7.6: the newest 50 changes, newest first. */
export function describeRecentChanges(
  t: WhoTranslate,
  who: Pick<ProjectWhoChanged, 'members' | 'changes'>,
  ownDeviceId: string | null | undefined,
  limit: number = PROJECT_RECENT_CHANGES_SHOWN,
): ProjectChangeRow[] {
  return [...who.changes].reverse().slice(0, limit).map((change: ClowderMetaChange, index) => ({
    key: `${change.at}:${change.by}:${change.kind}:${change.id}:${change.action}:${index}`,
    who: describeProjectMember(t, who.members, change.by, ownDeviceId),
    whoParts: describeProjectMemberParts(t, who.members, change.by, ownDeviceId),
    what: t('projects.who.what', { kind: t(`projects.who.kind.${kindKey(change.kind)}`), item: change.label || change.id }),
    action: t(`projects.who.action.${change.action}`),
    when: formatClowderMetaTime(change.at),
  }));
}

/** One row of «Участники»: the name, this device or not, when it was last seen. */
export interface ProjectMemberRow {
  deviceId: string;
  name: string;
  /** `name` in two parts: the name and what tells the device. */
  nameParts: ProjectMemberParts;
  self: boolean;
  seen: string;
}

/** 7.4: the members the file names, the most recently seen first. */
export function describeProjectMembers(
  t: WhoTranslate,
  members: Readonly<Record<string, ClowderMetaMember>>,
  ownDeviceId: string | null | undefined,
): ProjectMemberRow[] {
  return Object.entries(members)
    .sort((a, b) => b[1].seenAt - a[1].seenAt || (a[0] < b[0] ? -1 : 1))
    .map(([deviceId, member]) => ({
      deviceId,
      name: describeProjectMember(t, members, deviceId, null),
      nameParts: describeProjectMemberParts(t, members, deviceId, null),
      self: Boolean(ownDeviceId) && deviceId === ownDeviceId,
      seen: formatClowderMetaTime(member.seenAt),
    }));
}

// ---------------------------------------------------------------------------
// The notices of a round (7.7)
// ---------------------------------------------------------------------------

/** Dispatched in the window that ran the round: `detail` = `{ projectId, conflicts, replaced }`. */
export const PROJECT_WHO_NOTICES_EVENT = 'clowder-project-who-notices';

export interface ProjectWhoNotices {
  projectId: string;
  conflicts: ClowderEditConflict[];
  replaced: ClowderReplacedOwnEdit[];
}

export function dispatchProjectWhoNotices(projectId: string, result: Pick<TeamSyncRunResult, 'editConflicts' | 'replacedEdits'>): void {
  const conflicts = result.editConflicts ?? [];
  const replaced = result.replacedEdits ?? [];
  if (conflicts.length === 0 && replaced.length === 0) return;
  const target = globalThis as typeof globalThis & { dispatchEvent?: (event: Event) => boolean };
  if (typeof target.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  const detail: ProjectWhoNotices = { projectId, conflicts: [...conflicts], replaced: [...replaced] };
  target.dispatchEvent(new CustomEvent(PROJECT_WHO_NOTICES_EVENT, { detail }));
}

// ---------------------------------------------------------------------------
// What the windows follow
// ---------------------------------------------------------------------------

/** The storage keys «кто что изменил» is read from: the caches, the device id, the registry. */
export const isProjectWhoStorageKey = (key: unknown): boolean =>
  typeof key === 'string'
  && (key.endsWith('::meta_cache_v1') || key === SYNC_STORAGE_KEYS.DEVICE_ID || key === 'clowder_projects_v1');

/** Calls `listener` when a project's cache, the device id or the registry changed (this window or another). */
export function subscribeProjectWhoStorage(listener: () => void): () => void {
  const target = globalThis as typeof globalThis & {
    addEventListener?: (type: string, handler: (event: Event) => void) => void;
    removeEventListener?: (type: string, handler: (event: Event) => void) => void;
  };
  if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') return () => {};
  const onStorage = (event: Event) => {
    const key = (event as StorageEvent).key;
    if (key === null || key === undefined || isProjectWhoStorageKey(key)) listener();
  };
  const onWrite = (event: Event) => {
    if (isProjectWhoStorageKey((event as CustomEvent<{ key?: unknown }>).detail?.key)) listener();
  };
  target.addEventListener('storage', onStorage);
  target.addEventListener(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, onWrite);
  return () => {
    target.removeEventListener?.('storage', onStorage);
    target.removeEventListener?.(LOCAL_STORAGE_ADAPTER_CHANGED_EVENT, onWrite);
  };
}
