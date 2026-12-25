/**
 * The host sections by space in the Vault hosts view, the host tree and the
 * terminal side panel (fork: Clowder projects, docs/clowder/projects-design.md
 * 7.1 R5, 10.2 A5): «Личные · N», «Freedom · N», … with the counts of what is
 * shown (search and tag filter included), an empty project with 0.
 *
 * - `useHostSpaceView()` is null while no project list is in force (no
 *   projects, Freedom before its move to projects): the views then render
 *   exactly as upstream.
 * - The headers are not focusable, take no drop and do not collapse; a drop
 *   on one goes nowhere (not to the group or the root around it).
 * - `ProjectHostMark` / `ProjectGroupMark`: the project mark (the green cat of
 *   the shared group, the project's name in its tooltip) for pinned and
 *   recent hosts, the breadcrumbs and the «по группам» headers.
 *
 * The pure parts are in hostSpaceSections.ts.
 */

import React, { useEffect, useMemo, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { readProjectNames, readProjectSpaces } from '../../application/state/projects/projectSpaceState';
import { useVaultSnapshotField } from '../../application/state/vaultSnapshotStore';
import { FREEDOM_PROJECT_ID } from '../../domain/clowderProjects';
import { normalizeTeamGroupPath } from '../../domain/teamSync';
import { PERSONAL_SPACE_ID, spaceOfGroupPath, type ProjectSpace, type SpaceId } from '../../domain/projectSpaces';
import { hostTreeFlatRowKey, type HostTreeFlatRow } from '../../domain/hostGroupTreeFlat';
import type { GroupNode, Host } from '../../domain/models';
import { cn } from '../../lib/utils';
import { TeamGroupBadge, TeamGroupBadgeLabelContext } from '../vault/TeamGroupBadge';
import { VirtualizedGroupedHostCollection, VirtualizedHostCollection } from '../vault/VirtualizedHostCollection';
import {
  isHostSpaceHeaderRow,
  orderHostGroupsBySpace,
  splitBySpace,
  splitGroupNodesBySpace,
  type HostSpaceHeaderRow,
  type HostSpacePart,
  type HostSpaceSection,
} from './hostSpaceSections';
import { subscribeProjectSpaces } from './useProjectSpaceGuard';

export interface HostSpaceView {
  /** «Личные», then the projects in registry order. */
  sections: HostSpaceSection[];
  spaceOfPath(path: unknown): SpaceId;
  projectName(space: SpaceId): string;
  /** The project whose group is exactly `path`, or null. */
  projectOfRoot(path: unknown): SpaceId | null;
}

/**
 * The projects that get a section: every project with a group, and every
 * project whose list is in force (a project without a group yet shows 0).
 * Freedom never set up here (no group, list not in force) gets none.
 */
const sectionProjects = (projects: readonly ProjectSpace[]): ProjectSpace[] =>
  projects.filter((project) => Boolean(normalizeTeamGroupPath(project.groupPath)) || project.listInForce !== false);

/**
 * The projects and their names, read again when a project's group, list or
 * name changes (this window or another) or a group of the vault does. Hosts
 * need only the groups: unlike `useProjectSpaces`, no re-read on key or
 * identity changes (the terminal side panel does not re-render for them).
 */
function useHostProjectSpaces(): { projects: ProjectSpace[]; names: Record<string, string> } {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribeProjectSpaces(() => setVersion((value) => value + 1)), []);
  const customGroups = useVaultSnapshotField('customGroups');
  return useMemo(() => {
    void [version, customGroups];
    return { projects: readProjectSpaces(), names: readProjectNames() };
  }, [version, customGroups]);
}

/** The sections of this window, or null: no project list in force (render as upstream). */
export function useHostSpaceView(): HostSpaceView | null {
  const { t } = useI18n();
  const { projects, names } = useHostProjectSpaces();
  const enabled = projects.some((project) => project.listInForce !== false);
  const personalLabel = t('projects.space.section.personal');
  return useMemo<HostSpaceView | null>(() => {
    if (!enabled) return null;
    const projectName = (space: SpaceId) => names[space] ?? space;
    const shown = sectionProjects(projects);
    const sections: HostSpaceSection[] = [
      { space: PERSONAL_SPACE_ID, label: personalLabel, groupPath: '' },
      ...shown.map((project) => ({
        space: project.id as SpaceId,
        label: projectName(project.id),
        groupPath: normalizeTeamGroupPath(project.groupPath),
      })),
    ];
    const roots = new Map(shown.flatMap((project) => {
      const path = normalizeTeamGroupPath(project.groupPath);
      return path ? [[path, project.id as SpaceId] as const] : [];
    }));
    return {
      sections,
      spaceOfPath: (path) => spaceOfGroupPath(path, projects),
      projectName,
      projectOfRoot: (path) => roots.get(normalizeTeamGroupPath(path)) ?? null,
    };
  }, [enabled, names, personalLabel, projects]);
}

/** A drop on a header goes nowhere: not to the collection, group or root around it (SEC-4). */
const swallowDrag = {
  onDragOver: (event: React.DragEvent) => {
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'none';
  },
  onDragEnter: (event: React.DragEvent) => event.stopPropagation(),
  onDrop: (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
  },
};

const headerText = (label: string, count: number) => `${label} · ${count}`;

/**
 * «Freedom · 12»: a long name is cut, the count always stays (k4); the
 * whole text is in the row's title.
 */
const HeaderLabel: React.FC<{ label: string; count: number }> = ({ label, count }) => (
  <>
    <span className="min-w-0 truncate">{label}</span>
    <span className="shrink-0 whitespace-pre">{` · ${count}`}</span>
  </>
);

/** «Freedom · 12» over a part of the Vault hosts view (list, grid, «Группы» and «Хосты»). */
export const HostSpaceSectionHeader: React.FC<{ space: SpaceId; label: string; count: number; block: 'groups' | 'hosts' }> = ({
  space, label, count, block,
}) => (
  <div
    className="flex w-full min-w-0 items-center border-b border-border/40 pb-1.5 text-xs font-medium text-muted-foreground"
    title={headerText(label, count)}
    data-host-space-header={space}
    data-host-space-block={block}
    {...swallowDrag}
  >
    <HeaderLabel label={label} count={count} />
  </div>
);

/**
 * The header row of a part in a tree (the Vault tree, the terminal side
 * panel): not a tree item, not focusable, not a drop target, not collapsible.
 */
export const HostSpaceHeaderRowView: React.FC<{
  space: SpaceId;
  label: string;
  count: number;
  className?: string;
  style?: React.CSSProperties;
}> = ({ space, label, count, className, style }) => (
  <div
    role="presentation"
    className={cn('flex h-full min-w-0 items-center px-2 text-xs font-medium select-none', className)}
    style={style}
    title={headerText(label, count)}
    data-host-space-header={space}
    data-row-type="space"
    {...swallowDrag}
  >
    <HeaderLabel label={label} count={count} />
  </div>
);

/**
 * The tooltip of the team group's mark in a tree (the Vault tree, the
 * terminal side panel): «Проект «Freedom»» while a project list is in force,
 * as in the list and the grid; the upstream text otherwise.
 */
export const ProjectTeamMarkLabel: React.FC<{ view: HostSpaceView | null; children: React.ReactNode }> = ({ view, children }) => {
  const { t } = useI18n();
  const label = view ? t('projects.space.mark', { project: view.projectName(FREEDOM_PROJECT_ID as SpaceId) }) : undefined;
  return <TeamGroupBadgeLabelContext.Provider value={label}>{children}</TeamGroupBadgeLabelContext.Provider>;
};

/** The project mark with the project's name in its tooltip. */
export const ProjectMark: React.FC<{ name: string; className?: string; size?: number }> = ({ name, className, size }) => {
  const { t } = useI18n();
  return <TeamGroupBadge className={className} size={size} label={t('projects.space.mark', { project: name })} />;
};

/** The project mark of a host of a project (pinned and recent are shared by every space, 7.1); nothing for a personal one. */
export const ProjectHostMark: React.FC<{ view: HostSpaceView; host: Pick<Host, 'group'>; size?: number }> = ({ view, host, size = 12 }) => {
  const space = view.spaceOfPath(host.group);
  return space === PERSONAL_SPACE_ID ? null : <ProjectMark name={view.projectName(space)} size={size} />;
};

/**
 * The project mark of a group: of its project's root group only (the
 * breadcrumbs), or of any group of a project (`anyInProject`: the «по
 * группам» headers, where no section header names the project).
 */
export const ProjectGroupMark: React.FC<{ view: HostSpaceView; path: string; anyInProject?: boolean; className?: string }> = ({
  view, path, anyInProject = false, className,
}) => {
  const space = anyInProject ? view.spaceOfPath(path) : view.projectOfRoot(path);
  if (!space || space === PERSONAL_SPACE_ID) return null;
  return <ProjectMark name={view.projectName(space)} className={className} />;
};

// ---------------------------------------------------------------------------
// The root of the Vault hosts view (list and grid)
// ---------------------------------------------------------------------------

export interface RootHostSpaces<G extends { name: string; hosts: Host[] }> {
  view: HostSpaceView | null;
  /** «Группы» by section, or null: as upstream (not at the root, the tree, no project list in force, no group). */
  groupParts: Array<HostSpacePart<GroupNode>> | null;
  /** «Хосты» by section (not «по группам»), or null: as upstream. */
  hostParts: Array<HostSpacePart<Host>> | null;
  /** The groups, hosts and «по группам» headers in the order shown (as given when there are no sections). */
  displayedGroups: GroupNode[];
  visibleDisplayedHosts: Host[];
  groupedDisplayHosts: G[] | null;
}

/** At the root of the list or the grid, with some project list in force: the views split by space there. */
const splitsRoot = (view: HostSpaceView | null, selectedGroupPath: string | null, viewMode: string): view is HostSpaceView =>
  Boolean(view) && !selectedGroupPath && viewMode !== 'tree';

/** «Группы» by section, or null: as upstream (not split there, or no group shown). */
function rootGroupParts(
  view: HostSpaceView | null,
  displayedGroups: GroupNode[],
  selectedGroupPath: string | null,
  viewMode: string,
): Array<HostSpacePart<GroupNode>> | null {
  if (!splitsRoot(view, selectedGroupPath, viewMode) || displayedGroups.length === 0) return null;
  return splitGroupNodesBySpace(displayedGroups, view.spaceOfPath, view.sections);
}

/**
 * The paths of the group cards as shown, for the multi-select (what stays
 * selected, «Выбрать все»): a project group lifted out of a personal group
 * at the root is a card of its own there; as upstream otherwise.
 */
export function useShownGroupPaths(displayedGroups: GroupNode[], selectedGroupPath: string | null, viewMode: string): string[] {
  const view = useHostSpaceView();
  return useMemo(() => {
    const parts = rootGroupParts(view, displayedGroups, selectedGroupPath, viewMode);
    return (parts ? parts.flatMap((part) => part.items) : displayedGroups).map((group) => group.path);
  }, [displayedGroups, selectedGroupPath, view, viewMode]);
}

/**
 * 7.1 at the root of the list and the grid: «Личные · N», then each project,
 * in «Группы» and in «Хосты»; «по группам» sorted by space. With «в корне
 * только хосты без группы» in effect (no search) «Хосты» holds only hosts
 * without a group, all personal: no project headers there (SEC-6). A block
 * that shows nothing at all keeps the upstream empty state, no headers.
 */
export function useRootHostSpaces<G extends { name: string; hosts: Host[] }>(input: {
  displayedGroups: GroupNode[];
  visibleDisplayedHosts: Host[];
  groupedDisplayHosts: G[] | null;
  selectedGroupPath: string | null;
  viewMode: string;
  sortMode: string;
  search: string | undefined;
  showOnlyUngroupedHostsInRoot: boolean | undefined;
}): RootHostSpaces<G> {
  const view = useHostSpaceView();
  const { displayedGroups, visibleDisplayedHosts, groupedDisplayHosts, selectedGroupPath, viewMode, sortMode, search, showOnlyUngroupedHostsInRoot } = input;
  return useMemo(() => {
    if (!splitsRoot(view, selectedGroupPath, viewMode)) {
      return { view, groupParts: null, hostParts: null, displayedGroups, visibleDisplayedHosts, groupedDisplayHosts };
    }
    const onlyUngrouped = Boolean(showOnlyUngroupedHostsInRoot) && !(search ?? '').trim();
    const hostSections = onlyUngrouped ? view.sections.slice(0, 1) : view.sections;
    const groupParts = rootGroupParts(view, displayedGroups, selectedGroupPath, viewMode);
    const byGroup = sortMode === 'group' && groupedDisplayHosts !== null;
    // Nothing shown in «Хосты» (a search found nothing, no hosts): the upstream empty state, no headers of 0.
    const hostParts = byGroup || visibleDisplayedHosts.length === 0
      ? null
      : splitBySpace(visibleDisplayedHosts, (host) => view.spaceOfPath(host.group), hostSections);
    return {
      view,
      groupParts,
      hostParts,
      displayedGroups: groupParts ? groupParts.flatMap((part) => part.items) : displayedGroups,
      visibleDisplayedHosts: hostParts ? hostParts.flatMap((part) => part.items) : visibleDisplayedHosts,
      groupedDisplayHosts: byGroup
        ? orderHostGroupsBySpace(groupedDisplayHosts, view.spaceOfPath, hostSections, (groupPath) => ({ name: groupPath, hosts: [] as Host[] }) as G)
        : groupedDisplayHosts,
    };
  }, [displayedGroups, groupedDisplayHosts, search, selectedGroupPath, showOnlyUngroupedHostsInRoot, sortMode, view, viewMode, visibleDisplayedHosts]);
}

type VirtualizedHostCollectionProps<T> = Parameters<typeof VirtualizedHostCollection<T>>[0];

/** True for an event on a header row of a grouped collection (the header or the row cell around it). */
const onHeaderRow = (event: React.DragEvent): boolean => {
  const target = event.target as Element | null;
  const row = typeof target?.closest === 'function' ? target.closest('[data-vault-virtual-row]') : null;
  return Boolean(row?.querySelector('[data-host-space-header]'));
};

/**
 * In place of `VirtualizedHostCollection` for «Группы» and «Хосты»: as it is
 * without `spaceParts`; with them, one collection with a header before each
 * part. Keyboard focus moves over the cards only (the headers are not
 * items, SEC-3); a drop on a header goes nowhere (SEC-4).
 */
export function HostSpaceCollection<T>({
  spaceParts,
  block,
  ...props
}: VirtualizedHostCollectionProps<T> & {
  spaceParts: Array<HostSpacePart<T>> | null;
  block: 'groups' | 'hosts';
}): React.ReactElement {
  const groups = useMemo(
    () => spaceParts?.map((part) => ({ name: part.section.space as string, hosts: part.items })) ?? null,
    [spaceParts],
  );
  if (!spaceParts || !groups) return <VirtualizedHostCollection<T> {...props} />;
  const { itemKey, renderItem, scrollRef, viewMode, layoutKey, ariaLabel, onActiveItemChange, activeItemKey, onBoundaryNavigation, onDragOver, onDrop } = props;
  const labels = new Map(spaceParts.map((part) => [part.section.space as string, part.section.label]));
  return (
    <VirtualizedGroupedHostCollection<T>
      groups={groups}
      itemKey={itemKey}
      scrollRef={scrollRef}
      viewMode={viewMode}
      layoutKey={layoutKey}
      ariaLabel={ariaLabel}
      onActiveItemChange={onActiveItemChange}
      activeItemKey={activeItemKey}
      onBoundaryNavigation={onBoundaryNavigation}
      // The whole header row (its cell around the header too) takes no drop (SEC-4).
      onDragOver={(event) => (onHeaderRow(event) ? swallowDrag.onDragOver(event) : onDragOver?.(event))}
      onDrop={(event) => (onHeaderRow(event) ? swallowDrag.onDrop(event) : onDrop?.(event))}
      renderGroupHeader={(group) => (
        <HostSpaceSectionHeader space={group.name as SpaceId} label={labels.get(group.name) ?? group.name} count={group.hosts.length} block={block} />
      )}
      renderItem={(item) => renderItem(item)}
    />
  );
}

// ---------------------------------------------------------------------------
// The terminal side panel
// ---------------------------------------------------------------------------

/** A row of the terminal side panel: upstream's, or a part's header. */
export type HostTreeSidebarRow = HostTreeFlatRow | HostSpaceHeaderRow;

export const hostTreeSidebarRowKey = (row: HostTreeSidebarRow): string =>
  (isHostSpaceHeaderRow(row) ? row.key : hostTreeFlatRowKey(row));
