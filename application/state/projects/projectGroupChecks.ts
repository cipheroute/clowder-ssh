/**
 * The group checks of 3.2 on this device (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.2, 3.15, 7.4, 10.2 A4; carry-over of
 * A2d: a group that holds a project root).
 *
 * One function in the domain (`checkProjectGroups`, `checkProjectGroupMove`,
 * `checkProjectFileGroup`, domain/projectSpaces.ts); here it is bound to the
 * projects of this device (`readProjectSpaces`) and to their names for the
 * texts:
 * - the round of every project — the group of its file (after
 *   `renamedFrom`) and its own group (`checkRoundProjectGroups`);
 * - choosing or creating a project's group, «Переключиться на группу X»,
 *   joining (`checkGroupForProject`);
 * - renaming or moving any group, its subtree with it
 *   (`checkGroupPathChange`): the tree, the rename dialog, the drag, the
 *   group editor, the AI agent.
 * A refusal changes nothing; the text names both projects.
 */

import {
  checkProjectFileGroup,
  checkProjectGroupMove,
  checkProjectGroups,
  isProjectGroupConflict,
  type ProjectGroupCheck,
  type ProjectGroupMoveCheck,
  type ProjectSpace,
} from '../../../domain/projectSpaces';
import type { SyncPayload } from '../../../domain/sync';
import { normalizeTeamGroupPath } from '../../../domain/teamSync';
import type { ProjectRoundGroupConflict } from '../teamSyncRound';
import { listTeamGroupPaths } from '../teamSyncView';
import { readProjectNames, readProjectSpaces } from './projectSpaceState';

const namesHere = (): Record<string, string> => {
  try {
    return readProjectNames();
  } catch {
    return {};
  }
};

/**
 * 3.2 in every round of `projectId`: its own group, then the group of its
 * file (after `renamedFrom`), against the other projects here. Null: fine.
 */
export function checkRoundProjectGroups(
  projectId: string,
  file: SyncPayload | null,
  groupPath: string | null,
  renamedFrom: string | null,
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): ProjectRoundGroupConflict | null {
  const others = projects.filter((project) => project.id !== projectId && normalizeTeamGroupPath(project.groupPath));
  if (others.length === 0) return null;
  const all = [...others, { id: projectId as ProjectSpace['id'], groupPath: normalizeTeamGroupPath(groupPath) }];
  const conflictOf = (check: { reason: ProjectRoundGroupConflict['reason']; groupPath: string; otherProjectId: string; otherGroupPath: string }) => {
    const names = namesHere();
    return {
      groupPath: check.groupPath,
      reason: check.reason,
      otherProjectId: check.otherProjectId,
      otherGroupPath: check.otherGroupPath,
      ...(names[projectId] ? { projectName: names[projectId] } : {}),
      ...(names[check.otherProjectId] ? { otherProjectName: names[check.otherProjectId] } : {}),
    };
  };
  const own = normalizeTeamGroupPath(groupPath);
  if (own) {
    const check = checkProjectGroups(own, all, { projectId });
    if (isProjectGroupConflict(check)) return conflictOf(check);
  }
  if (!file) return null;
  const fileCheck = checkProjectFileGroup(file, { id: projectId as ProjectSpace['id'], groupPath: own }, all, renamedFrom);
  return fileCheck.ok === false ? conflictOf(fileCheck) : null;
}

/** A refused group with the names for its text (3.2). */
export type ProjectGroupRefusal =
  | { reason: 'noGroup' | 'notTopLevel'; groupPath: string }
  | {
      reason: 'sameGroup' | 'insideOtherProject' | 'containsOtherProject';
      groupPath: string;
      otherProjectId: string;
      otherProjectName: string;
      otherGroupPath: string;
    };

const refusalOf = (check: ProjectGroupCheck): ProjectGroupRefusal | null => {
  if (check.ok === true) return null;
  if (!isProjectGroupConflict(check)) {
    const missing = check as Extract<ProjectGroupCheck, { reason: 'noGroup' | 'notTopLevel' }>;
    return { reason: missing.reason, groupPath: missing.groupPath };
  }
  return {
    reason: check.reason,
    groupPath: check.groupPath,
    otherProjectId: check.otherProjectId,
    otherProjectName: namesHere()[check.otherProjectId] ?? check.otherProjectId,
    otherGroupPath: check.otherGroupPath,
  };
};

/**
 * 3.2 for the group a project takes — choosing or creating its group,
 * «Переключиться на группу X», joining: not another project's group, not
 * under it, not holding it. `requireTopLevel` for a new project (a path
 * without `/`, № 10). `projectId`: the project (absent: one not on this
 * device yet). Null: fine.
 */
export function checkGroupForProject(
  groupPath: unknown,
  options: { projectId?: string; requireTopLevel?: boolean } = {},
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): ProjectGroupRefusal | null {
  return refusalOf(checkProjectGroups(groupPath, projects, options));
}

/** A refused rename or move of a group (3.2, 3.15 «Группа целиком»), with the names for its text. */
export type ProjectGroupMoveRefusal = Exclude<ProjectGroupMoveCheck, { ok: true }> & {
  projectName: string;
  otherProjectName?: string;
};

/**
 * 3.2 / 3.15 for a rename or move of any group `fromPath` → `toPath` (its
 * subtree along): a project group at or under it must not end up as, under
 * or holding another project's group, and a group that holds a project
 * group keeps its parent. Null: fine (the project follows, P4a).
 */
export function checkGroupPathChange(
  fromPath: unknown,
  toPath: unknown,
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): ProjectGroupMoveRefusal | null {
  const result = checkProjectGroupMove(fromPath, toPath, projects);
  if (result.ok === true) return null;
  const check = result as Exclude<ProjectGroupMoveCheck, { ok: true }>;
  const names = namesHere();
  return {
    ...check,
    projectName: names[check.projectId] ?? check.projectId,
    ...('otherProjectId' in check ? { otherProjectName: names[check.otherProjectId] ?? check.otherProjectId } : {}),
  };
}

/**
 * 7.4: the groups a project's group picker offers — without the groups of
 * the other projects, their parents and their subgroups (3.2). A `p…`
 * project: only top-level groups (№ 10). The project's own group stays.
 */
export function listGroupsForProject(
  groupPaths: readonly string[],
  projectId: string,
  currentGroupPath: string | null,
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): string[] {
  const own = normalizeTeamGroupPath(currentGroupPath);
  const requireTopLevel = projectId !== 'team';
  return groupPaths.filter((path) => (own && normalizeTeamGroupPath(path) === own)
    || !checkGroupForProject(path, { projectId, requireTopLevel }, projects));
}

/** 7.5: the groups «Создать проект» offers — top-level, no project's group, under it or around it (3.2, № 10). */
export function listGroupsForNewProject(
  groupPaths: readonly string[],
  projects: readonly ProjectSpace[] = readProjectSpaces(),
): string[] {
  return groupPaths.filter((path) => !checkGroupForProject(path, { requireTopLevel: true }, projects));
}

/** 1.2 «Новая группа…»: the name of a new project group, checked. */
export type NewProjectGroupNameCheck =
  | { ok: true; groupPath: string }
  | { ok: false; reason: 'empty' | 'slash' | 'exists' | 'scripts'; groupPath: string };

/**
 * 1.2 «Новая группа…»: every snippet package path of the vault, the parents
 * included («Ops/Deploy» also yields «Ops»). A project's group takes the
 * snippets of the packages at or under its path (3.1), so a new group must
 * not be named as one of these.
 */
export function listSnippetPackagePaths(source: {
  snippets?: ReadonlyArray<{ package?: unknown }>;
  snippetPackages?: readonly unknown[];
}): string[] {
  const paths = [...(source.snippetPackages ?? []), ...(source.snippets ?? []).map((snippet) => snippet.package)]
    .filter((path): path is string => typeof path === 'string');
  return listTeamGroupPaths({ hosts: [], customGroups: paths });
}

/**
 * 1.2 «Новая группа…» in «Создать проект» (7.4, 7.5 step 2, 3.2): the name of
 * the group the new project creates — trimmed, not empty, top level (no
 * «/», and no «\», which the vault reads as «/»), no group of that path
 * here yet (`existingPaths`: every group path of the vault; an existing free
 * group is picked from the list instead), and no snippet package of that
 * path (`scriptPaths`, `listSnippetPackagePaths`: its personal snippets
 * would go to the members unasked). The 3.2 checks against the other
 * projects run again in `createProject`.
 */
export function checkNewProjectGroupName(
  name: unknown,
  existingPaths: readonly string[],
  scriptPaths: readonly string[] = [],
): NewProjectGroupNameCheck {
  const groupPath = typeof name === 'string' ? name.trim() : '';
  if (!groupPath) return { ok: false, reason: 'empty', groupPath };
  if (/[/\\]/.test(groupPath)) return { ok: false, reason: 'slash', groupPath };
  const taken = (paths: readonly string[]) => paths.some((path) => normalizeTeamGroupPath(path) === groupPath);
  if (taken(existingPaths)) return { ok: false, reason: 'exists', groupPath };
  if (taken(scriptPaths)) return { ok: false, reason: 'scripts', groupPath };
  return { ok: true, groupPath };
}
