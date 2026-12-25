/**
 * The host sections by space (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.1 R5, 10.2 A5): pure helpers.
 *
 * - The sections: «Личные», then each project in registry order.
 * - A host belongs to the space of its group (`spaceOfGroupPath`); a group
 *   card or a tree part to the space of its path. A project group nested
 *   under a personal group by an older setup (Freedom keeps its path, 3.2)
 *   is lifted into its project's part, and the personal group it came from
 *   no longer counts its hosts.
 * - Every section is listed, an empty one with 0.
 *
 * The views call these only while some project list is in force; without
 * one they render exactly as upstream.
 */

import { PERSONAL_SPACE_ID, type SpaceId } from '../../domain/projectSpaces';
import type { GroupNode, Host } from '../../domain/models';

export interface HostSpaceSection {
  space: SpaceId;
  label: string;
  /** The project's group ('' for «Личные» and for a project without one yet). */
  groupPath: string;
}

/** A section with its items. */
export interface HostSpacePart<T> {
  section: HostSpaceSection;
  items: T[];
}

/** The header row a tree or the terminal side panel puts before each part. */
export interface HostSpaceHeaderRow {
  kind: 'space';
  key: string;
  space: SpaceId;
  label: string;
  count: number;
  depth: 0;
}

export const isHostSpaceHeaderRow = (row: { kind: string }): row is HostSpaceHeaderRow => row.kind === 'space';

/** `items` by section, in the order of `sections`; an item of a space with no section goes to the first (personal). */
export function splitBySpace<T>(
  items: readonly T[],
  spaceOf: (item: T) => SpaceId,
  sections: readonly HostSpaceSection[],
): Array<HostSpacePart<T>> {
  const parts = sections.map((section) => ({ section, items: [] as T[] }));
  const index = new Map(sections.map((section, at) => [section.space as string, at]));
  for (const item of items) {
    const at = index.get(spaceOf(item)) ?? 0;
    parts[at]?.items.push(item);
  }
  return parts;
}

/** The hosts under a group node (its total when the tree builder counted it). */
export function countGroupNodeHosts(node: GroupNode): number {
  let count = node.hosts.length;
  for (const child of Object.values(node.children ?? {}) as GroupNode[]) count += countGroupNodeHosts(child);
  return count;
}

/**
 * The root group nodes by section. A node of a project goes to it whole; a
 * personal node that holds a project group (nested by mistake or by an old
 * setup) is split: the project group is lifted into its part, the personal
 * node is cloned without it (and recounted). Untouched nodes stay the same
 * objects.
 */
export function splitGroupNodesBySpace(
  nodes: readonly GroupNode[],
  spaceOfPath: (path: string) => SpaceId,
  sections: readonly HostSpaceSection[],
): Array<HostSpacePart<GroupNode>> {
  const parts = sections.map((section) => ({ section, items: [] as GroupNode[] }));
  const index = new Map(sections.map((section, at) => [section.space as string, at]));
  const put = (space: SpaceId, node: GroupNode) => parts[index.get(space) ?? 0]?.items.push(node);
  const holdsForeign = (node: GroupNode): boolean => (Object.values(node.children ?? {}) as GroupNode[])
    .some((child) => spaceOfPath(child.path) !== PERSONAL_SPACE_ID || holdsForeign(child));
  const prune = (node: GroupNode): GroupNode => {
    if (!holdsForeign(node)) return node;
    const children: Record<string, GroupNode> = {};
    for (const [name, child] of Object.entries(node.children ?? {}) as Array<[string, GroupNode]>) {
      const space = spaceOfPath(child.path);
      if (space !== PERSONAL_SPACE_ID) put(space, child);
      else children[name] = prune(child);
    }
    const clone: GroupNode = { ...node, children };
    clone.totalHostCount = countGroupNodeHosts(clone);
    return clone;
  };
  for (const node of nodes) {
    const space = spaceOfPath(node.path);
    if (space !== PERSONAL_SPACE_ID) put(space, node);
    else parts[0]?.items.push(prune(node));
  }
  return parts;
}

/**
 * The «по группам» headers sorted by space (7.1): «Личные» groups first
 * (ungrouped included), then each project's in registry order, each keeping
 * its order. A project with no header gets one for its group, with 0 hosts
 * (unless nothing is shown at all: then the upstream empty state).
 */
export function orderHostGroupsBySpace<G extends { name: string; hosts: Host[] }>(
  groups: readonly G[],
  spaceOfPath: (path: string) => SpaceId,
  sections: readonly HostSpaceSection[],
  emptyGroup: (groupPath: string) => G,
): G[] {
  // Nothing shown at all: the upstream empty state, no headers.
  if (groups.length === 0) return [];
  const parts = splitBySpace(groups, (group) => spaceOfPath(group.name), sections);
  return parts.flatMap((part) => {
    if (part.items.length > 0 || part.section.space === PERSONAL_SPACE_ID || !part.section.groupPath) return part.items;
    return [emptyGroup(part.section.groupPath)];
  });
}

/**
 * A tree's rows by part: a header row, then the rows `build` gives for the
 * part's root groups (and, for «Личные», the hosts without a group). The
 * header counts the hosts of the part as given (search and tags applied).
 */
export function withSpaceHeaderRows<R>(
  groupTree: readonly GroupNode[],
  ungroupedHosts: readonly Host[],
  spaceOfPath: (path: string) => SpaceId,
  sections: readonly HostSpaceSection[],
  build: (nodes: GroupNode[], ungrouped: Host[]) => R[],
): Array<R | HostSpaceHeaderRow> {
  // Nothing at all (no groups, no hosts): the upstream empty tree, no headers.
  if (groupTree.length === 0 && ungroupedHosts.length === 0) return [];
  return splitGroupNodesBySpace(groupTree, spaceOfPath, sections).flatMap((part) => {
    const personal = part.section.space === PERSONAL_SPACE_ID;
    const ungrouped = personal ? [...ungroupedHosts] : [];
    const count = part.items.reduce((sum, node) => sum + countGroupNodeHosts(node), ungrouped.length);
    const header: HostSpaceHeaderRow = {
      kind: 'space',
      key: `space:${part.section.space}`,
      space: part.section.space,
      label: part.section.label,
      count,
      depth: 0,
    };
    return [header, ...build(part.items, ungrouped)];
  });
}

/**
 * The row keyboard focus goes to when it would go to `target` (SEC-3): the
 * row itself, or — a header row — the nearest row past it in `step`'s
 * direction; `current` when there is none. Without header rows: `target`.
 */
export function focusableRowIndex(
  rows: ReadonlyArray<{ kind: string }>,
  target: number,
  step: 1 | -1,
  current: number,
): number {
  for (let index = target; index >= 0 && index < rows.length; index += step) {
    if (!isHostSpaceHeaderRow(rows[index])) return index;
  }
  return current;
}
