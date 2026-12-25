/**
 * The views of the host sections (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.1 R5, 10.2 A5) as the tests render them:
 * the Vault hosts view (list, grid, by group, tree, inside a group) through
 * the real `useVaultHostCollections`, and the terminal side panel.
 *
 * `clowderHostSections.upstream.json` holds the markup of every scenario as
 * the upstream files rendered it (Clowder 1.1.1, fe838fc, before 1.2 A5), in
 * the two states without a project list in force: no projects at all, and
 * Freedom before its move to projects. SEC-5 compares against it. Regenerate
 * it ONLY from a checkout of the code before A5 (or after an upstream merge
 * that changes these views, from the merged upstream files without the A5
 * hooks): `node --import tsx components/clowderHostSections.writeUpstream.ts`.
 * Importing this module needs a `localStorage` (the stores read it on import).
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CheckSquare,
  ClipboardCopy,
  Clock,
  Copy,
  Edit2,
  FileSymlink,
  FolderPlus,
  FolderTree,
  LayoutGrid,
  Pin,
  Plug,
  Square,
  Star,
  Trash2,
} from 'lucide-react';

import { I18nProvider } from '../application/i18n/I18nProvider.tsx';
import { TERMINAL_THEMES } from '../infrastructure/config/terminalThemes.ts';
import { getEffectiveHostDistro, sanitizeHost } from '../domain/host.ts';
import type { GroupConfig, Host } from '../types.ts';
import { cn } from '../lib/utils.ts';
import { DistroAvatar } from './DistroAvatar.tsx';
import { HostTreeView } from './HostTreeView.tsx';
import { Badge } from './ui/badge.tsx';
import { Button } from './ui/button.tsx';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from './ui/context-menu.tsx';
import { TooltipProvider } from './ui/tooltip.tsx';
import { VaultHostListSection } from './vault/VaultHostListSection.tsx';
import { useVaultHostCollections } from './vault/useVaultHostCollections.tsx';
import { TerminalHostTreeSidebar } from './terminalLayer/TerminalHostTreeSidebar.tsx';

const noop = () => undefined;

export const scenarioHost = (id: string, group: string, extra: Partial<Host> = {}): Host => ({
  id,
  label: id,
  hostname: `${id}.example`,
  username: 'root',
  port: 22,
  os: 'linux',
  protocol: 'ssh',
  tags: [],
  group,
  createdAt: 1,
  ...extra,
});

/** Personal hosts (Home, no group), Freedom's (Freedom, Freedom/db), Проект 2's (Infra). */
export const SCENARIO_HOSTS: Host[] = [
  scenarioHost('home-web', 'Home', { tags: ['web'] }),
  scenarioHost('home-pinned', 'Home', { pinned: true }),
  scenarioHost('solo', ''),
  scenarioHost('solo-recent', '', { lastConnectedAt: 5 }),
  scenarioHost('freedom-db', 'Freedom', { tags: ['web'] }),
  scenarioHost('freedom-deep', 'Freedom/db'),
  scenarioHost('freedom-pinned', 'Freedom', { pinned: true }),
  scenarioHost('freedom-recent', 'Freedom', { lastConnectedAt: 9 }),
  scenarioHost('infra-1', 'Infra'),
];
export const SCENARIO_GROUPS = ['Home', 'Freedom', 'Freedom/db', 'Infra', 'Empty'];

export interface HostListScenarioOptions {
  hosts?: Host[];
  customGroups?: string[];
  groupConfigs?: GroupConfig[];
  viewMode: 'list' | 'grid' | 'tree';
  sortMode?: 'az' | 'group' | 'manual';
  search?: string;
  selectedTags?: string[];
  selectedGroupPath?: string | null;
  showOnlyUngroupedHostsInRoot?: boolean;
  showRecentHosts?: boolean;
  /** Overrides of the view's handlers (moveHostToGroup, moveGroup, …). */
  ctx?: Record<string, unknown>;
  scrollRef?: React.RefObject<HTMLDivElement | null>;
}

/** The Vault hosts view as VaultView feeds it: the collections of `useVaultHostCollections`. */
export function HostListScenario({
  hosts = SCENARIO_HOSTS,
  customGroups = SCENARIO_GROUPS,
  groupConfigs = [],
  viewMode,
  sortMode = 'az',
  search = '',
  selectedTags = [],
  selectedGroupPath = null,
  showOnlyUngroupedHostsInRoot = false,
  showRecentHosts = true,
  ctx = {},
  scrollRef,
}: HostListScenarioOptions): React.ReactElement {
  const fallbackRef = React.useRef<HTMLDivElement | null>(null);
  const collections = useVaultHostCollections({
    customGroups,
    groupConfigs,
    hosts,
    knownHosts: [],
    onConvertKnownHost: noop,
    onUpdateHosts: noop,
    onUpdateKnownHosts: noop,
    search,
    selectedGroupPath,
    selectedTags,
    showOnlyUngroupedHostsInRoot,
    showRecentHosts,
    sortMode,
    viewMode,
  });
  const treeExpandedState = React.useMemo(() => ({
    expandedPaths: new Set<string>(['Freedom']),
    togglePath: noop,
    expandAll: noop,
    collapseAll: noop,
  }), []);
  return (
    <VaultHostListSection
      ctx={{
        Badge, Boolean, Button, CheckSquare, ClipboardCopy, Clock, cn, ContextMenu, ContextMenuContent, ContextMenuItem,
        ContextMenuTrigger, Copy, DistroAvatar, Edit2, FileSymlink, FolderPlus, FolderTree, HostTreeView, LayoutGrid, Pin,
        Plug, Square, Star, Trash2,
        cancelInlineGroupEdit: noop,
        commitInlineGroupRename: noop,
        displayedGroups: collections.displayedGroups,
        displayedHosts: collections.displayedHosts,
        getDropTargetClasses: () => '',
        getEffectiveHostDistro,
        groupConfigs,
        groupedDisplayHosts: collections.groupedDisplayHosts,
        handleCopyCredentials: noop,
        handleCopyHostname: noop,
        handleDuplicateHost: noop,
        handleEditGroupConfig: noop,
        handleEditHost: noop,
        handleHostConnect: noop,
        handleUnmanageGroup: noop,
        hasHostsSidePanel: false,
        hostClickBehavior: 'connect',
        hostListScrollRef: scrollRef ?? fallbackRef,
        isHostsSectionActive: true,
        isMultiSelectMode: false,
        lastPinnedId: null,
        managedGroupPaths: new Set<string>(),
        moveGroup: noop,
        moveHostToGroup: noop,
        onDeleteHost: noop,
        pinnedHosts: collections.pinnedHosts,
        pinnedRecentIds: collections.pinnedRecentIds,
        recentHosts: collections.recentHosts,
        reorderGroup: () => false,
        reorderHost: noop,
        sanitizeHost,
        search,
        selectedGroupPath,
        selectedGroupPaths: new Set<string>(),
        selectedHostIds: new Set<string>(),
        selectedTags,
        sessionCount: 0,
        setDeleteTargetPath: noop,
        setDragOverDropTarget: noop,
        setGroupDragOverDropTarget: noop,
        setIsDeleteGroupOpen: noop,
        setIsNewFolderOpen: noop,
        setLastPinnedId: noop,
        setNewFolderName: noop,
        setSelectedGroupPath: noop,
        setTargetParentPath: noop,
        shouldHideEmptyRootHostsSection: collections.shouldHideEmptyRootHostsSection,
        showOnlyUngroupedHostsInRoot,
        showRecentHosts,
        sortMode,
        startInlineDeleteGroup: noop,
        startInlineNewGroup: noop,
        startInlineRenameGroup: noop,
        t: (key: string, values?: Record<string, unknown>) => (values ? `${key}${JSON.stringify(values)}` : key),
        toggleGroupSelection: noop,
        toggleHostPinned: noop,
        toggleHostSelection: noop,
        treeExpandedState,
        treeViewGroupTree: collections.treeViewGroupTree,
        treeViewHosts: collections.treeViewHosts,
        viewMode,
        visibleDisplayedHosts: collections.visibleDisplayedHosts,
        ...ctx,
      }}
    />
  );
}

/** The terminal side panel's host tree. */
export function SidebarScenario({ hosts = SCENARIO_HOSTS, customGroups = SCENARIO_GROUPS }: { hosts?: Host[]; customGroups?: string[] }) {
  return (
    <TerminalHostTreeSidebar
      hosts={hosts}
      customGroups={customGroups}
      groupConfigs={[]}
      resolvedPreviewTheme={TERMINAL_THEMES[0]}
      onConnect={noop}
    />
  );
}

export const wrapScenario = (element: React.ReactElement) => (
  <I18nProvider locale="en">
    <TooltipProvider>{element}</TooltipProvider>
  </I18nProvider>
);

/** The scenarios SEC-5 renders in each state without a project list in force. */
export const UPSTREAM_SCENARIOS: Array<{ name: string; element: () => React.ReactElement }> = [
  { name: 'list root', element: () => <HostListScenario viewMode="list" /> },
  { name: 'grid root', element: () => <HostListScenario viewMode="grid" /> },
  { name: 'list by group', element: () => <HostListScenario viewMode="list" sortMode="group" /> },
  { name: 'grid by group', element: () => <HostListScenario viewMode="grid" sortMode="group" /> },
  { name: 'list search', element: () => <HostListScenario viewMode="list" search="db" /> },
  { name: 'list tag', element: () => <HostListScenario viewMode="list" selectedTags={['web']} /> },
  { name: 'list only ungrouped at root', element: () => <HostListScenario viewMode="list" showOnlyUngroupedHostsInRoot /> },
  { name: 'list inside Freedom', element: () => <HostListScenario viewMode="list" selectedGroupPath="Freedom" /> },
  { name: 'list inside Freedom/db', element: () => <HostListScenario viewMode="grid" selectedGroupPath="Freedom/db" /> },
  { name: 'tree', element: () => <HostListScenario viewMode="tree" /> },
  { name: 'tree search', element: () => <HostListScenario viewMode="tree" search="freedom" /> },
  { name: 'sidebar', element: () => <SidebarScenario /> },
];

/** The two states without a project list in force (7: «всё как в upstream»). */
export type UpstreamState = 'no projects' | 'Freedom before migration';
export const UPSTREAM_STATES: UpstreamState[] = ['no projects', 'Freedom before migration'];

/**
 * Puts `storage` in `state`; `refreshTeamConfig` reads the team config again
 * (`readTeamSyncConfig`: the badge's cached snapshot follows it).
 */
export function setUpstreamState(storage: Storage, state: UpstreamState, refreshTeamConfig: () => void): void {
  storage.clear();
  if (state === 'Freedom before migration') {
    storage.setItem('clowder_projects_v1', JSON.stringify({
      v: 1,
      projects: [{ id: 'team', uid: 'team', type: 'bucket', name: 'Freedom', fileName: 'netcatty-team-vault.json', createdAt: 1 }],
    }));
    storage.setItem('netcatty_team_sync_config_v1', JSON.stringify({ groupPath: 'Freedom', joinDisabled: false }));
  }
  refreshTeamConfig();
}

export function renderUpstreamScenarios(storage: Storage, refreshTeamConfig: () => void): Record<string, string> {
  const out: Record<string, string> = {};
  for (const state of UPSTREAM_STATES) {
    setUpstreamState(storage, state, refreshTeamConfig);
    for (const scenario of UPSTREAM_SCENARIOS) {
      out[`${state} / ${scenario.name}`] = renderToStaticMarkup(wrapScenario(scenario.element()));
    }
  }
  return out;
}
