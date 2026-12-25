/**
 * Passphrases of keys by space (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.8, 10.2 A2d).
 *
 * The passphrase of a key by path (`source: 'reference'`) is a device field
 * of a project key: every member has their own file at that path. So
 * «Запомнить пароль», the auto-answer of a passphrase request and the AI
 * agent's passphrase work in the space of the host that asked only:
 * - the host is found by `sessionId` → session → host (the request carries
 *   only `keyPath`, `keyName`, `hostname` and `sessionId`);
 * - a project host: the keys the project lists; a personal host: the keys
 *   no project lists (`keySpaceFilter`);
 * - a request without a host writes only the device's passphrase store by
 *   path (`saveDefaultKeyPassphrase`), never into keys.
 * Until a project list is in force on this device (Freedom before
 * `migration_v1`, no other project) everything stays as in 1.0.0: every key
 * with the path. Reading is the same rule for the auto-answer; a request
 * without a host reads as 1.0.0 did (every passphrase of a key by path is
 * this device's own, 3.8).
 */

import {
  keySpaceFilter,
  PERSONAL_SPACE_ID,
  spaceOfGroupPath,
  type ProjectSpace,
  type SpaceId,
} from '../../../domain/projectSpaces';
import type { Host, SSHKey } from '../../../domain/models';
import {
  rememberKeyPassphrase,
  saveDefaultKeyPassphrase,
} from '../../defaultKeyPassphrases';
import { readProjectSpaces } from './projectSpaceState';

/** Where a passphrase may be written / read from (3.8). */
export type PassphraseTarget =
  /** Every key with the path: 1.0.0 (no project list in force, or a project not migrated yet). */
  | { kind: 'all' }
  /** No host: only the device's passphrase store by path. */
  | { kind: 'deviceOnly' }
  /** The keys of one space. */
  | { kind: 'space'; space: SpaceId; accepts: (key: Pick<SSHKey, 'id'>) => boolean };

const hasListInForce = (projects: readonly ProjectSpace[]): boolean =>
  projects.some((project) => project.listInForce !== false);

/** The space of a host here (3.14: by its group). */
export function passphraseTargetForHost(
  host: Pick<Host, 'group'> | null | undefined,
  projects: readonly ProjectSpace[],
): PassphraseTarget {
  if (!hasListInForce(projects)) return { kind: 'all' };
  if (!host) return { kind: 'deviceOnly' };
  const space = spaceOfGroupPath(host.group, projects);
  const accepts = keySpaceFilter(space, projects);
  return accepts ? { kind: 'space', space, accepts } : { kind: 'all' };
}

/** The host a passphrase request came from: `sessionId` → session → host; null: none. */
export function hostOfPassphraseRequest(
  sessionId: unknown,
  sessions: ReadonlyArray<{ id: string; hostId?: string }>,
  hosts: ReadonlyArray<Pick<Host, 'id' | 'group'>>,
): Pick<Host, 'id' | 'group'> | null {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const session = sessions.find((entry) => entry.id === sessionId);
  if (!session?.hostId) return null;
  return hosts.find((entry) => entry.id === session.hostId) ?? null;
}

/** 3.8 for a passphrase request (the passphrase modal, the auto-answer). */
export function passphraseTargetForRequest(
  sessionId: unknown,
  sessions: ReadonlyArray<{ id: string; hostId?: string }>,
  hosts: ReadonlyArray<Pick<Host, 'id' | 'group'>>,
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): PassphraseTarget {
  return passphraseTargetForHost(hostOfPassphraseRequest(sessionId, sessions, hosts), projects);
}

/**
 * The auto-answer (`AppSideEffects.tsx`): the key by path whose saved
 * passphrase answers a request — only among the keys of the asking host's
 * space; a request without a host looks at every key (1.0.0: each such
 * passphrase is this device's own).
 */
export function findAutoAnswerKey(keys: readonly SSHKey[], keyPath: string, target: PassphraseTarget): SSHKey | undefined {
  return keys.find((key) => key.source === 'reference' && key.filePath === keyPath
    && (target.kind !== 'space' || target.accepts(key)));
}

export interface RememberPassphraseArgs {
  keyPath: string;
  passphrase: string;
  keys: SSHKey[];
  getKeys?: () => SSHKey[];
  updateKeys: (keys: SSHKey[]) => Promise<unknown> | unknown;
  setCurrentKeys?: (keys: SSHKey[]) => void;
}

/** What the writes go through (injectable for tests). */
export interface PassphraseWriters {
  rememberKeyPassphrase: typeof rememberKeyPassphrase;
  saveDefaultKeyPassphrase: typeof saveDefaultKeyPassphrase;
}

const DEFAULT_WRITERS: PassphraseWriters = { rememberKeyPassphrase, saveDefaultKeyPassphrase };

/**
 * «Запомнить пароль» by 3.8: into the keys of the target's space (and the
 * device's store by path, as `rememberKeyPassphrase` does); without a host
 * only into the device's store.
 */
export function rememberKeyPassphraseFor(
  target: PassphraseTarget,
  args: RememberPassphraseArgs,
  writers: PassphraseWriters = DEFAULT_WRITERS,
): Promise<void> {
  if (target.kind === 'deviceOnly') return writers.saveDefaultKeyPassphrase(args.keyPath, args.passphrase);
  if (target.kind === 'all') return writers.rememberKeyPassphrase(args);
  return writers.rememberKeyPassphrase({ ...args, keyFilter: (key) => target.accepts(key) });
}

/**
 * 3.8 / 3.9 for an imported passphrase (the CSV / vault import, the AI
 * agent's import): an import creates personal hosts, so the passphrase goes
 * into personal keys by path only (and the device's store by path, as
 * `rememberImportedKeyPassphrase` always does); undefined: every key (1.0.0,
 * no project list in force here).
 */
export function importedKeyPassphraseFilter(
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): ((key: SSHKey) => boolean) | undefined {
  return keySpaceFilter(PERSONAL_SPACE_ID, projects) ?? undefined;
}

/**
 * The `rememberKeyPassphrase` of the passphrase modal's submit
 * (`handlePassphraseSubmitImpl` passes the request's `sessionId`): by the
 * space of the session's host, read when it is called.
 */
export function createRequestPassphraseRemember(lookup: {
  sessions: () => ReadonlyArray<{ id: string; hostId?: string }>;
  hosts: () => ReadonlyArray<Pick<Host, 'id' | 'group'>>;
  projects?: () => readonly ProjectSpace[];
  writers?: PassphraseWriters;
}): (args: RememberPassphraseArgs & { sessionId?: string }) => Promise<void> {
  return ({ sessionId, ...args }) => rememberKeyPassphraseFor(
    passphraseTargetForRequest(sessionId, lookup.sessions(), lookup.hosts(), lookup.projects?.() ?? readProjectSpaces()),
    args,
    lookup.writers,
  );
}
