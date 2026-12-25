/**
 * Every project's group inside one vault group mutation (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.2, P4a, 10.2 A4, 10.3
 * «проверка 3.2 в commitVaultGroupMutation»).
 *
 * `useVaultState.commitVaultGroupMutation` (the group editor, the tree, the
 * rename dialog, the drag, the AI agent) runs every group rename or move
 * through it, next to Freedom's 1.0.0 follow (`createTeamGroupFollow`):
 * - the last line of 3.2: where a project's group would go is never another
 *   project's group, under it or around it, and a new project's group stays
 *   at the top level (№ 10) — the mutation is refused with the text, nothing
 *   is written (the interface asked first, `guardGroupPathChange`);
 * - P4a for the `p…` projects: their package snippets move in the same
 *   mutation, their config and agreement record follow after the commit,
 *   with the snippet package list.
 */

import { FREEDOM_PROJECT_ID } from '../../../domain/clowderProjects';
import { checkProjectGroups, isProjectGroupConflict, type ProjectSpace } from '../../../domain/projectSpaces';
import {
  followTeamSnippetPackagePaths,
  followTeamSnippetPackages,
  planTeamGroupFollow,
  type TeamGroupFollowPlan,
  type TeamGroupMutationSnapshot,
} from '../../../domain/teamSync';
import type { Snippet } from '../../../domain/models';
import { readProjectNames, readProjectSpaces } from './projectSpaceState';
import { resolveLocalSyncVaultChannel } from './projectSyncChannels';
import { projectTeamSyncStateFor } from './projectTeamSyncState';

type FollowState = TeamGroupMutationSnapshot & { snippets: Snippet[] };

const parentOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** The text of a refused group mutation (3.2), for the AI agent and the last line (Russian and English). */
export function describeProjectGroupMutationRefusal(input: {
  projectName: string;
  to: string;
  otherProjectName?: string;
  reason: 'sameGroup' | 'insideOtherProject' | 'containsOtherProject' | 'projectGroupMoved';
}): string {
  if (input.reason === 'projectGroupMoved') {
    return `Группа проекта «${input.projectName}» остаётся на верхнем уровне: «${input.to}» нельзя. Ничего не изменено. `
      + `(A project group stays at the top level: nothing was changed.)`;
  }
  return `Группа проекта «${input.projectName}» не может стать «${input.to}»: это группа проекта «${input.otherProjectName ?? '?'}», `
    + `лежит в ней или содержит её. Ничего не изменено. `
    + `(A project group cannot become, lie under or hold another project's group: nothing was changed.)`;
}

/**
 * Where the project groups go in one mutation (`before` → `after`): the
 * follows, or the refusal of 3.2. `projects`: every project here.
 */
export function planProjectGroupsAfterMutation(
  before: TeamGroupMutationSnapshot,
  after: TeamGroupMutationSnapshot,
  projects: readonly ProjectSpace[],
  names: Record<string, string> = {},
): { follows: Array<TeamGroupFollowPlan & { projectId: string }>; refusal: string | null } {
  const follows = projects.flatMap((project) => {
    if (!project.groupPath) return [];
    const plan = planTeamGroupFollow(project.groupPath, before, after);
    return plan ? [{ projectId: project.id, ...plan }] : [];
  });
  if (follows.length === 0) return { follows, refusal: null };
  const moved = projects.map((project) => ({
    id: project.id,
    groupPath: follows.find((entry) => entry.projectId === project.id)?.to ?? project.groupPath,
  }));
  for (const follow of follows) {
    const name = names[follow.projectId] ?? follow.projectId;
    const check = checkProjectGroups(follow.to, moved, { projectId: follow.projectId });
    if (isProjectGroupConflict(check)) {
      return {
        follows,
        refusal: describeProjectGroupMutationRefusal({
          projectName: name, to: follow.to, reason: check.reason, otherProjectName: names[check.otherProjectId] ?? check.otherProjectId,
        }),
      };
    }
    if (follow.projectId !== FREEDOM_PROJECT_ID && parentOf(follow.from) !== parentOf(follow.to)) {
      return { follows, refusal: describeProjectGroupMutationRefusal({ projectName: name, to: follow.to, reason: 'projectGroupMoved' }) };
    }
  }
  return { follows, refusal: null };
}

/** One group mutation (see the module comment); `observe` before it is written, `afterCommit` after. */
export function createProjectGroupsFollow<S extends FollowState>() {
  let pending: Array<TeamGroupFollowPlan & { projectId: string }> = [];
  return {
    observe<R extends { ok: true; state: S } | { ok: false; error: string }>(current: S, result: R): R {
      pending = [];
      if (!result.ok) return result;
      const okResult = result as Extract<R, { ok: true }>;
      let projects: ProjectSpace[];
      let names: Record<string, string>;
      try {
        projects = readProjectSpaces();
        names = readProjectNames();
      } catch {
        return result;
      }
      const plan = planProjectGroupsAfterMutation(current, okResult.state, projects, names);
      if (plan.refusal) return { ok: false, error: plan.refusal } as R;
      // Freedom follows by its 1.0.0 functions (createTeamGroupFollow); the `p…` projects here.
      pending = plan.follows.filter((follow) => follow.projectId !== FREEDOM_PROJECT_ID);
      if (pending.length === 0) return result;
      let snippets = okResult.state.snippets;
      for (const follow of pending) snippets = followTeamSnippetPackages(snippets, follow);
      return { ...okResult, state: { ...okResult.state, snippets } } as R;
    },
    afterCommit(packages: { read: () => readonly string[]; write: (paths: string[]) => void }): void {
      const followed = pending;
      pending = [];
      if (followed.length === 0) return;
      let paths = [...packages.read()];
      for (const follow of followed) {
        try {
          projectTeamSyncStateFor(resolveLocalSyncVaultChannel(follow.projectId)).followRename?.(follow.from, follow.to);
        } catch (error) {
          console.warn('[Clowder projects] Could not follow the project group rename:', error);
        }
        paths = followTeamSnippetPackagePaths(paths, follow);
      }
      packages.write(paths);
    },
  };
}
