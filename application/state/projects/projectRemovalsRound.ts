/**
 * The round's part of the removal in the project (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.13, 10.2 A3b).
 *
 * A project round (teamSyncRound.ts) plans its removals right after the
 * answers of the spaces and before the marks «с другого устройства» (3.22):
 *
 * - this device's journal (`removals_v1`): a key, identity or proxy profile
 *   removed here that came back (personal sync, a backup, a pull before the
 *   upload) with the removed version is removed again (п. 5); with another
 *   version the entry goes (an edit wins) and the user is told. While the
 *   item is not here the entry is in force — the pull never brings it back
 *   (п. 4), the upload never carries it from the file (P2-K) and carries its
 *   `removed` record (п. 3) — unless the file has another version (it comes
 *   back, the user is told) or the file shows the removal delivered (no
 *   item, a record: the entry goes, п. 10). A host, package snippet or
 *   group settings an upload removed from the file (п. 16) is removed again
 *   when it comes back with the same hash while the file lacks it — group
 *   settings only when a personal apply brought them back (a 3.22 mark): a
 *   path also comes back by a rename or a move back here.
 * - the active removal records of this group's file (`clowderMeta.removed`,
 *   the marked `syncMeta.deletions`, the cache `meta_cache_v1`, п. 6): an
 *   item listed in this project for the round that this device holds with
 *   the removed version — or unchanged since the agreed base — is removed
 *   here with its cascade; changed here, it stays and goes back with an
 *   agreed (or confirmed) record, else it is one more N5 item («Взять версию
 *   проекта» removes it, «Объединить» keeps it). A personal item or another
 *   project's is never touched (п. 7). Personal uses get a personal copy
 *   first; when that cannot be made, the item stops being the project's
 *   (п. 8).
 * - every push path leaves out an item with an active removal of the same
 *   hash (п. 9) and the references to a removed id offer only «Снять
 *   ссылку» (3.6 п. 6) — through the round's rules (`withRemovals`).
 *
 * A removal a teammate's edit cancelled (п. 3, п. 5) takes its cascade back
 * as well: the entry is replaced, in the same write, by a notice not shown
 * yet that carries the undo of the cascade (`restoreCascade`: only items
 * still the version the cascade left). Every round applies the undo of the
 * notices not shown yet and reports them; a round that ended (not skipped)
 * takes them away (`settleNotices`), so a round that stops in between loses
 * neither. A notice that an item stayed as a personal one (п. 8) is
 * written before the list changes.
 *
 * After the upload went out the journal notes it (`afterUpload`): the
 * carried entries are pushed, and the hosts, package snippets and group
 * settings the upload removed from the file get their entries (п. 16). A
 * journal this version cannot read, or a write that fails, stops the round
 * (`projectStateWriteFailed`).
 */

import { readClowderMetaFor } from '../../../domain/clowderProjects';
import { findSyncPayloadEncryptedCredentialPaths, healPoisonedSecretsForMerge } from '../../../domain/credentials';
import {
  activeRemovalRecords,
  cascadeFollowingFile,
  otherProjectsMembers,
  PROJECT_CREDENTIAL_KINDS,
  projectItemHash,
  removeProjectItems,
  removeVaultItems,
  restoreCascade,
  type CredentialIdLists,
  type ProjectCredentialKind,
  type ProjectItemKind,
  type ProjectItemRemoval,
  type RemovalEntry,
} from '../../../domain/projectSpaces';
import type { SyncPayload } from '../../../domain/sync';
import { normalizeTeamGroupPath, type TeamSyncLocalData, type TeamSyncPayload } from '../../../domain/teamSync';
import type { TeamSyncRoundEnvironment } from '../teamSyncRound';
import { projectMarkItems, type OtherDeviceMark, type ProjectMarkItem } from './projectOtherDeviceMarks';
import { removalNoticeKey, type PendingRemovalNotice, type ProjectRemovalNotice } from './projectRemovals';
import { ProjectStateWriteError, type TeamSliceRules } from './teamSliceRules';

/** «Ключ «X» удалён в проекте (Иван, 15.10), а у вас другая версия» (3.13 п. 6, N5). */
export interface RemovedInProjectItem {
  kind: ProjectCredentialKind;
  id: string;
  label: string;
  at: number;
  /** The member who removed it, when the file names one. */
  byName?: string;
}

export interface RoundRemovalsInput {
  rules: TeamSliceRules;
  localData: TeamSyncLocalData;
  groupPath: string;
  /** This group's project file as decrypted (its `clowderMeta` and `syncMeta`), or null. */
  file: SyncPayload | null;
  /** The file as the round compares it (normalized: healed secrets, no device fields), or null. */
  fileView: TeamSyncPayload | null;
  /**
   * `file` stands for the project here: this group's file, or none in the
   * cloud. False for another group's file: nothing is decided on it (the
   * journal only keeps its items out).
   */
  fileKnown: boolean;
  /** The agreed base of the group (its view), or null. */
  agreedBase: Partial<SyncPayload> | null;
  /** The stored base of the group (its view), agreed or not: an unreadable secret here is healed from it. */
  storedBase?: Partial<SyncPayload> | null;
  /** The record is agreed or merge-confirmed («Объединить»): an item changed here stays (п. 6). */
  confirmed: boolean;
  /** «Взять версию проекта» was the answer (N5): an item removed in the project is removed here too. */
  takeProjectVersion: boolean;
  /** False: only the journal (the key-rotation upload never removes a teammate's removal here). */
  receive?: boolean;
}

export interface RoundRemovalsPlan {
  /** The vault the round goes on with (removed again, removed as a receiver). */
  data: TeamSyncLocalData;
  /** The round's rules with the removals in force (`withRemovals`, `unlistNow`). */
  rules: TeamSliceRules;
  /** The journal's removals the upload carries as `removed` records (п. 3). */
  outgoing: Array<{ kind: ProjectCredentialKind; id: string; at: number; hash: string }>;
  /** Every removal in force by hash: the manager's last line leaves such items out too (п. 9). */
  exclude: Array<{ kind: ProjectItemKind; id: string; hash: string }>;
  /** N5 items (п. 6 without an agreed base). */
  questions: RemovedInProjectItem[];
  /** Every notice not shown yet (earlier rounds' and this one's): the round reports them. */
  notices: ProjectRemovalNotice[];
  /**
   * After an upload went out: the carried entries are pushed; the hosts,
   * package snippets and group settings `uploaded` lacks that `file` (what
   * the upload was guarded against) has and `latest` does not hold at all
   * get their entries (п. 16). Throws `ProjectStateWriteError` when the
   * journal cannot be written.
   */
  afterUpload(uploaded: Partial<SyncPayload>, file: Partial<SyncPayload> | null, latest: TeamSyncLocalData): void;
}

const keyOf = (kind: string, id: string): string => `${kind}:${id}`;
const isCredentialKind = (kind: string): kind is ProjectCredentialKind =>
  (PROJECT_CREDENTIAL_KINDS as readonly string[]).includes(kind);
const emptyLists = (): CredentialIdLists => ({ keys: [], identities: [], proxyProfiles: [] });
const addId = (lists: CredentialIdLists, kind: ProjectCredentialKind, id: string) => {
  if (!lists[kind].includes(id)) lists[kind].push(id);
};
const credentialHash = (kind: ProjectCredentialKind, item: object): string =>
  (projectItemHash as (kind: ProjectItemKind, item: object) => string)(kind, item);

const onePayload = (kind: ProjectCredentialKind, item: object | undefined): SyncPayload => ({
  hosts: [],
  keys: kind === 'keys' && item ? [item as never] : [],
  identities: kind === 'identities' && item ? [item as never] : [],
  proxyProfiles: kind === 'proxyProfiles' && item ? [item as never] : [],
  snippets: [],
  customGroups: [],
  syncedAt: 0,
});

/**
 * The hash of this device's version of an item, compared with a removal's.
 * A secret this session cannot read (`enc:v1` of another device) is healed
 * from the versions the project had (the file, the base) first, as the
 * round's file view does: the same item saved by another computer's
 * keychain is the same item (3.13 п. 8 then decides whether it can go).
 */
function comparableHash(kind: ProjectCredentialKind, item: object, versions: ReadonlyArray<object | undefined>): string {
  const own = onePayload(kind, item);
  if (findSyncPayloadEncryptedCredentialPaths(own).length === 0) return credentialHash(kind, item);
  const [preferred, fallback] = versions.filter((version): version is object => Boolean(version));
  const healed = healPoisonedSecretsForMerge(own, onePayload(kind, preferred), fallback ? onePayload(kind, fallback) : null);
  const healedItem = (healed[kind] as object[] | undefined)?.[0] ?? item;
  return credentialHash(kind, healedItem);
}
const textOf = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const labelOf = (kind: ProjectCredentialKind, item: unknown, id: string): string => {
  const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
  return textOf(record.label) ?? (kind === 'identities' ? textOf(record.username) : null) ?? id;
};

/**
 * 3.13: what this round does with the removals of its project (null: none
 * apply — the 1.0.0 rules, or no journal access; the round is as before).
 */
export function planRoundRemovals(
  env: Pick<TeamSyncRoundEnvironment, 'removals' | 'otherDeviceMarks'>,
  input: RoundRemovalsInput,
): RoundRemovalsPlan | null {
  const access = env.removals?.();
  const project = input.rules.project(input.groupPath);
  if (!access || !project || !input.rules.byList) return null;
  const stored = access.read();
  if (!stored.writable) throw new ProjectStateWriteError('journal');
  const scope = input.rules.scope(input.groupPath);
  const projects = input.rules.spaces(input.groupPath);
  const data = input.localData;
  // A4 (3.13 п. 7, 3.4): an item another project lists here is never this
  // project's — an entry for its id (the removal «Отделить копию» records)
  // never removes it here and never counts it as come back.
  const otherListed = otherProjectsMembers(project.id, projects);
  const vault = new Map<string, object>();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const item of (data[kind] ?? []) as Array<{ id?: unknown }>) {
      if (item && typeof item.id === 'string' && !vault.has(keyOf(kind, item.id))) vault.set(keyOf(kind, item.id), item);
    }
  }
  const fileItems: Map<string, ProjectMarkItem> | null = input.fileKnown ? projectMarkItems(input.fileView, scope) : null;
  const sliceItems = projectMarkItems(input.rules.slice(data, input.groupPath), scope);
  const meta = input.fileKnown && input.file ? readClowderMetaFor(input.file, project.uid) : null;
  const memberName = (deviceId: string | undefined): string | undefined =>
    (deviceId ? textOf(meta?.members?.[deviceId]?.name) ?? undefined : undefined);
  // A8 (gate4-1): a record this device saw cancelled (4.5) — sent again by a device that missed the file with the item — is no removal.
  const cancelled = access.cancelledRemoved?.() ?? [];
  const fileRecords = input.fileKnown && input.file
    ? activeRemovalRecords({ file: input.fileView ?? input.file, fileRemoved: meta?.removed ?? [], cancelled })
    : [];
  const fileRecorded = new Set(fileRecords.map((record) => keyOf(record.kind, record.id)));

  const storedItems = new Map<string, object>();
  for (const kind of PROJECT_CREDENTIAL_KINDS) {
    for (const item of (input.storedBase?.[kind] ?? []) as Array<{ id?: unknown }>) {
      if (item && typeof item.id === 'string') storedItems.set(keyOf(kind, item.id), item);
    }
  }
  /** The notices not shown yet: the stored ones, then this round's (one per key, the later wins). */
  const pending = new Map<string, PendingRemovalNotice>(stored.notices.map((notice) => [removalNoticeKey(notice), notice]));
  let pendingChanged = false;
  const addPending = (notice: PendingRemovalNotice) => {
    pending.delete(removalNoticeKey(notice));
    pending.set(removalNoticeKey(notice), notice);
    pendingChanged = true;
  };
  const kept: RemovalEntry[] = [];
  let journalChanged = false;
  const exclude: RoundRemovalsPlan['exclude'] = [];
  const outgoing: RoundRemovalsPlan['outgoing'] = [];
  const notPulled = emptyLists();
  const removedIds = emptyLists();
  const removeAgain: ProjectItemRemoval[] = [];
  const removeAgainOthers: Array<{ kind: 'hosts' | 'snippets' | 'groupConfigs'; id: string }> = [];
  const journalKeys = new Set<string>();
  // п. 16 for group settings: a path is no identity — a subgroup renamed or
  // moved back, or settings set again, brings the same hash back by the
  // user's own act. Only a version a personal apply brought back (its 3.22
  // mark, that hash) is removed again.
  let personalMarks: readonly OtherDeviceMark[] | null = null;
  const broughtBackByPersonalSync = (key: string, hash: string): boolean => {
    if (personalMarks === null) {
      try {
        personalMarks = env.otherDeviceMarks?.().read().marks ?? [];
      } catch {
        personalMarks = [];
      }
    }
    return personalMarks.some((mark) => mark.what !== 'removed' && keyOf(mark.kind, mark.id) === key && mark.hash === hash);
  };
  // п. 3, п. 5: the edit wins — the entry goes, a notice takes its place with the undo of its cascade.
  const returned = (entry: RemovalEntry, byName?: string) => {
    if (!isCredentialKind(entry.kind)) return;
    addPending({
      what: 'returned',
      kind: entry.kind,
      id: entry.id,
      label: entry.label ?? entry.id,
      ...(byName ? { byName } : {}),
      ...(Array.isArray(entry.unlinked) && entry.unlinked.length > 0 ? { unlinked: entry.unlinked as PendingRemovalNotice['unlinked'] } : {}),
    });
  };

  for (const entry of stored.entries) {
    const key = keyOf(entry.kind, entry.id);
    if (isCredentialKind(entry.kind)) {
      journalKeys.add(key);
      const here = otherListed[entry.kind].includes(entry.id) ? undefined : vault.get(key);
      // The version this device last synced (the stored base): a version
      // equal to it is nobody's edit since — also when this device edited
      // the item and removed it before the edit went out (п. 3, п. 5).
      const base = storedItems.get(key);
      const baseHash = base ? credentialHash(entry.kind, base) : null;
      if (here) {
        // п. 5: back here — the removed version (or the synced one this device edited before removing it) is removed again; another one is an edit (it wins).
        const hereHash = comparableHash(entry.kind, here, [fileItems?.get(key)?.item as object | undefined, base]);
        if (hereHash !== entry.hash && hereHash !== baseHash) {
          journalChanged = true;
          returned(entry);
          continue;
        }
        removeAgain.push({ kind: entry.kind, id: entry.id });
      }
      addId(removedIds, entry.kind, entry.id);
      if (!fileItems) {
        // Another group's file: nothing is decided on it; the item stays out.
        kept.push(entry);
        exclude.push({ kind: entry.kind, id: entry.id, hash: entry.hash });
        addId(notPulled, entry.kind, entry.id);
        continue;
      }
      const inFile = fileItems.get(key);
      const unchangedInFile = Boolean(inFile && baseHash !== null && inFile.hash === baseHash);
      if (inFile && inFile.hash !== entry.hash && !unchangedInFile) {
        // п. 3: a teammate changed it after the removal: the edit wins, it comes back.
        journalChanged = true;
        const author = meta?.authors?.[key];
        returned(entry, memberName(author?.changedBy ?? author?.addedBy));
        continue;
      }
      if (!inFile && fileRecorded.has(key)) {
        if (here) {
          // п. 5: back here and removed again in this round — the entry stays until the item is gone (a round that stops after its plan keeps it).
          kept.push(entry);
          exclude.push({ kind: entry.kind, id: entry.id, hash: entry.hash });
          addId(notPulled, entry.kind, entry.id);
          continue;
        }
        // п. 10: the file shows the removal delivered (no item, a record): the file's record keeps it out from now on.
        journalChanged = true;
        continue;
      }
      kept.push(entry);
      exclude.push({ kind: entry.kind, id: entry.id, hash: entry.hash });
      // The file still has the synced version this device edited before removing it: it is not carried either.
      if (unchangedInFile && inFile && inFile.hash !== entry.hash) exclude.push({ kind: entry.kind, id: entry.id, hash: inFile.hash });
      addId(notPulled, entry.kind, entry.id);
      outgoing.push({ kind: entry.kind, id: entry.id, at: entry.at, hash: entry.hash });
      continue;
    }
    // п. 16: a host, package snippet or group settings an upload removed from the file.
    if (!fileItems) {
      kept.push(entry);
      continue;
    }
    if (fileItems.has(key)) {
      journalChanged = true; // back in the project
      continue;
    }
    const local = sliceItems.get(key);
    if (local && local.hash !== entry.hash) {
      journalChanged = true; // changed here since: the marks (3.22) or the user decide
      continue;
    }
    if (local && entry.kind === 'groupConfigs' && !broughtBackByPersonalSync(key, entry.hash)) {
      journalChanged = true; // back by the user's own act (a rename or move back): kept and sent
      continue;
    }
    if (local) removeAgainOthers.push({ kind: entry.kind as 'hosts' | 'snippets' | 'groupConfigs', id: entry.id });
    kept.push(entry);
    exclude.push({ kind: entry.kind, id: entry.id, hash: entry.hash });
  }

  // п. 6: the active records of the file and the cache (a receiver).
  const questions: RemovedInProjectItem[] = [];
  const receiverRemovals: ProjectItemRemoval[] = [];
  const questionIds = emptyLists();
  if (input.receive !== false && fileItems && input.file) {
    const records = activeRemovalRecords({
      file: input.fileView ?? input.file,
      fileRemoved: meta?.removed ?? [],
      cacheRemoved: access.cachedRemoved(),
      cancelled,
    });
    const baseItems = new Map<string, object>();
    for (const kind of PROJECT_CREDENTIAL_KINDS) {
      for (const item of (input.agreedBase?.[kind] ?? []) as Array<{ id?: unknown }>) {
        if (item && typeof item.id === 'string') baseItems.set(keyOf(kind, item.id), item);
      }
    }
    for (const record of records) {
      const key = keyOf(record.kind, record.id);
      addId(removedIds, record.kind, record.id);
      exclude.push({ kind: record.kind, id: record.id, hash: record.hash });
      if (journalKeys.has(key)) continue;
      const here = vault.get(key);
      // п. 7: only an item listed in this project for the round; a personal one is never touched.
      if (!here || !project.members[record.kind]?.includes(record.id)) continue;
      const before = baseItems.get(key);
      const hash = comparableHash(record.kind, here, [before, storedItems.get(key)]);
      if (hash === record.hash || (before !== undefined && credentialHash(record.kind, before) === hash)) {
        receiverRemovals.push({ kind: record.kind, id: record.id });
      } else if (input.confirmed) {
        // Changed here, with an agreed (or confirmed) record: the edit wins, it goes back.
      } else if (input.takeProjectVersion) {
        receiverRemovals.push({ kind: record.kind, id: record.id });
      } else {
        addId(questionIds, record.kind, record.id);
        questions.push({
          kind: record.kind,
          id: record.id,
          label: labelOf(record.kind, here, record.id),
          at: record.at,
          ...(memberName(record.by) ? { byName: memberName(record.by) } : {}),
        });
      }
    }
    // п. 13 (№ 69): a file Clowder 1.0.0 wrote (no `clowderMeta`) that holds
    // the removed version itself — a teammate's host kept its reference (a
    // concurrent edit his 1.0.0 merge kept) and 1.0.0 sends every key a host
    // uses — does not bring it back: the cached record stays in force (never
    // pulled, never sent, the reference unlinked by the pull). Another
    // version is an edit and wins (п. 3; the cache dropped its record, 4.5).
    if (!meta) {
      for (const record of access.cachedRemoved()) {
        if (!record || !isCredentialKind(record.kind) || typeof record.id !== 'string' || typeof record.hash !== 'string') continue;
        const key = keyOf(record.kind, record.id);
        if (journalKeys.has(key) || fileItems.get(key)?.hash !== record.hash) continue;
        if (!project.members[record.kind]?.includes(record.id)) continue;
        addId(removedIds, record.kind, record.id);
        addId(notPulled, record.kind, record.id);
        exclude.push({ kind: record.kind, id: record.id, hash: record.hash });
        const here = vault.get(key);
        if (here && comparableHash(record.kind, here, [storedItems.get(key)]) === record.hash) {
          receiverRemovals.push({ kind: record.kind, id: record.id });
        }
      }
    }
  }

  // п. 3: the cascade of every cancelled removal not shown yet is taken back (items still as the cascade left them).
  let next = restoreCascade(data, [...pending.values()].flatMap((notice) => notice.unlinked ?? []));
  let rules = input.rules;

  // The removals themselves: credentials with their cascade, the rest as they are.
  const credentialRemovals = [...removeAgain, ...receiverRemovals];
  const removal = credentialRemovals.length > 0
    ? removeProjectItems(next, { ...project, groupPath: input.groupPath }, projects, credentialRemovals)
    : null;
  // п. 8: personal items use it and no personal copy can be made here: it stays as a personal one (told).
  for (const item of removal?.kept ?? []) addPending({ what: 'keptPersonal', kind: item.kind, id: item.id, label: item.label });

  // One write: the entries and the notices not shown yet — before the list changes (п. 8).
  if ((journalChanged || pendingChanged) && !access.write(kept, [...pending.values()])) {
    throw new ProjectStateWriteError('journal');
  }
  if (removal) {
    // A4 (3.4, п. 6): where the member who removed it pointed a reference at
    // another item (the copy «Отделить копию» made), the cascade follows the file.
    next = cascadeFollowingFile(next, removal.data, removal.unlinked, input.fileView, removedIds);
    if (removal.kept.length > 0) {
      const unlist = emptyLists();
      for (const item of removal.kept) addId(unlist, item.kind, item.id);
      rules = rules.unlistNow(unlist);
    }
  }
  if (removeAgainOthers.length > 0) next = removeVaultItems(next, removeAgainOthers);
  const notices: ProjectRemovalNotice[] = [...pending.values()].map(({ unlinked: _undo, ...notice }) => notice);

  rules = rules.withRemovals({ exclude, notPulled, removedIds, questions: questionIds, ...(cancelled.length > 0 ? { cancelled } : {}) });
  const plannedRules = rules;
  return {
    data: next,
    rules,
    outgoing,
    exclude,
    questions,
    notices,
    afterUpload: (uploaded, file, latest) => {
      const now = access.now();
      const current = access.read();
      if (!current.writable) throw new ProjectStateWriteError('journal');
      const carried = new Set(outgoing.map((record) => keyOf(record.kind, record.id)));
      let changed = false;
      const entries: RemovalEntry[] = current.entries.map((entry) => {
        if (entry.pushed || !carried.has(keyOf(entry.kind, entry.id))) return entry;
        changed = true;
        return { ...entry, pushed: true };
      });
      // п. 16: what this upload removed from the file by P2 and this device does not hold at all.
      if (file) {
        const before = projectMarkItems(plannedRules.view(file as SyncPayload, input.groupPath), scope);
        const after = projectMarkItems(uploaded, scope);
        const held = (kind: string, id: string): boolean => {
          if (kind === 'groupConfigs') {
            return (latest.groupConfigs ?? []).some((config) => normalizeTeamGroupPath(config?.path) === id);
          }
          const items = (kind === 'hosts' ? latest.hosts : latest.snippets) as Array<{ id?: unknown }> | undefined;
          return (items ?? []).some((item) => item?.id === id);
        };
        for (const [key, item] of before) {
          if (item.kind !== 'hosts' && item.kind !== 'snippets' && item.kind !== 'groupConfigs') continue;
          if (after.has(key) || held(item.kind, item.id)) continue;
          changed = true;
          entries.push({ kind: item.kind, id: item.id, at: now, hash: item.hash, pushed: true, label: item.label });
        }
      }
      if (changed && !access.write(entries)) throw new ProjectStateWriteError('journal');
    },
  };
}
