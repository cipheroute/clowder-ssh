/**
 * «Отделить копию для «B»» in the round (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.4, 10.2 A4; carry-over of A2d).
 *
 * The file of project B brings a key, identity or proxy profile X that
 * another project A lists here: the round of B is skipped
 * (`idInOtherProject`, nothing applied or sent). The answer splits it:
 * - a copy `projectCopyId(B, X, hash of B's file version)` is made from the
 *   FILE's version (never from A's item here, whose secrets are A's);
 * - B's hosts, group settings, identities and proxy profiles here switch to
 *   the copy, and what B's round applies and uploads does too;
 * - B's removal journal gets an entry for X with the hash of the file
 *   version (`split`: the copy's id): the upload carries the `removed`
 *   record (3.13 п. 3), so B's members lose their X unless they changed it;
 * - X stays in A here, untouched (3.13 п. 7: an entry for an item another
 *   project lists never removes it here).
 *
 * The journal entry keeps the split in force for the next rounds (an upload
 * that did not go out is carried again; the file of B with the recorded
 * version of X is no conflict) until the removal is delivered (п. 10). A
 * split whose X is no longer another project's here (that project was left,
 * X removed there) is dropped: X is then an ordinary item of B's file.
 */

import {
  applyProjectSplit,
  otherProjectsMembers,
  PROJECT_CREDENTIAL_KINDS,
  planProjectSplit,
  unionCredentialIds,
  type ProjectCredentialKind,
  type ProjectSplitItem,
  type ProjectSplitPlan,
  type RemovalEntry,
} from '../../../domain/projectSpaces';
import type { TeamSyncLocalData } from '../../../domain/teamSync';
import type { TeamSyncRoundEnvironment } from '../teamSyncRound';
import { ProjectStateWriteError, type TeamSliceRules } from './teamSliceRules';

const isCredentialKind = (kind: string): kind is ProjectCredentialKind =>
  (PROJECT_CREDENTIAL_KINDS as readonly string[]).includes(kind);

/** A journal entry the split wrote (its `split` field is the copy's id). */
const splitCopyOf = (entry: RemovalEntry): string | null =>
  (isCredentialKind(entry.kind) && typeof entry.split === 'string' && entry.split ? entry.split : null);

export type RoundSplit =
  /** The splits in force: the vault and the rules the round goes on with. */
  | { status: 'ok'; data: TeamSyncLocalData; rules: TeamSliceRules; items: ProjectSplitItem[] }
  /** The answer could not be carried out (the file's secret is not readable here…): nothing changed. */
  | { status: 'refused'; plan: Exclude<ProjectSplitPlan, { status: 'ok' }> };

/**
 * 3.4: the splits of this round of B — the answer «Отделить копию для «B»»
 * (`answered`) and the ones in force from the journal. Null: none (the
 * 1.0.0 rules, no journal access, nothing to split). Throws
 * `ProjectStateWriteError` when the journal cannot be read or written.
 */
export function planRoundSplit(
  env: Pick<TeamSyncRoundEnvironment, 'removals'>,
  input: { rules: TeamSliceRules; localData: TeamSyncLocalData; groupPath: string; answered: boolean; file: Parameters<typeof planProjectSplit>[0] },
): RoundSplit | null {
  const access = env.removals?.();
  const project = input.rules.project(input.groupPath);
  if (!access || !project || !input.rules.byList) return null;
  const stored = access.read();
  const marked = stored.entries.filter((entry) => splitCopyOf(entry) !== null);
  if (!input.answered && marked.length === 0) return null;
  if (!stored.writable) throw new ProjectStateWriteError('journal');
  const projects = input.rules.spaces(input.groupPath);
  const otherListed = otherProjectsMembers(project.id, projects);
  const elsewhere = (kind: ProjectCredentialKind, id: string) => otherListed[kind].includes(id);

  let entries = stored.entries;
  let changed = false;
  // A split whose item is no longer another project's here: an ordinary item of the file again.
  const stale = marked.filter((entry) => !elsewhere(entry.kind as ProjectCredentialKind, entry.id));
  if (stale.length > 0) {
    entries = entries.filter((entry) => !stale.includes(entry));
    changed = true;
  }
  if (input.answered) {
    const plan = input.rules.planSplit(input.localData);
    if (plan !== null && plan.status !== 'ok') return { status: 'refused', plan };
    if (plan !== null && plan.status === 'ok') {
      const at = access.now();
      const added: RemovalEntry[] = plan.items.map((item) => ({
        kind: item.kind,
        id: item.id,
        at,
        hash: item.hash,
        pushed: false,
        label: item.label,
        split: item.copyId,
      }));
      const replaced = new Set(added.map((entry) => `${entry.kind}:${entry.id}`));
      entries = [...entries.filter((entry) => !replaced.has(`${entry.kind}:${entry.id}`)), ...added];
      changed = true;
    }
  }
  if (changed && !access.write(entries)) throw new ProjectStateWriteError('journal');

  const inForce: ProjectSplitItem[] = entries.flatMap((entry) => {
    const copyId = splitCopyOf(entry);
    if (!copyId || !elsewhere(entry.kind as ProjectCredentialKind, entry.id)) return [];
    return [{ kind: entry.kind as ProjectCredentialKind, id: entry.id, copyId, hash: entry.hash, label: entry.label ?? entry.id }];
  });
  if (inForce.length === 0) return null;
  // The copies from the file's versions it still has as recorded (an item the file
  // no longer has: its copy is in the file already, or the removal was delivered;
  // another version: a member of B changed it — the round asks again, 3.4).
  const created: Extract<ProjectSplitPlan, { status: 'ok' }>['created'] = { keys: [], identities: [], proxyProfiles: [] };
  const fromFile = planProjectSplit(input.file, project.uid, inForce.filter((split) =>
    (input.file?.[split.kind] as Array<{ id?: unknown }> | undefined ?? []).some((item) => item?.id === split.id)));
  if (fromFile.status === 'ok') {
    for (const item of fromFile.items) {
      const split = inForce.find((entry) => entry.kind === item.kind && entry.id === item.id);
      if (!split || split.hash !== item.hash || split.copyId !== item.copyId) continue;
      const copy = (fromFile.created[item.kind] as Array<{ id: string }>).find((entry) => entry.id === item.copyId);
      if (copy) (created[item.kind] as object[]).push(copy);
    }
  }
  const idMap: Record<ProjectCredentialKind, Record<string, string>> = { keys: {}, identities: {}, proxyProfiles: {} };
  for (const split of inForce) idMap[split.kind][split.id] = split.copyId;
  const scope = input.rules.scope(input.groupPath);
  const data = applyProjectSplit(input.localData, scope, project.members, { created, idMap });
  // P4-K: the answers to 3.4 list at once — the copies are the project's from now on.
  const copies = unionCredentialIds(...inForce.map((split) => ({ [split.kind]: [split.copyId] })));
  const rules = input.rules.withSplit(inForce).listNow(copies);
  return { status: 'ok', data, rules, items: inForce };
}
