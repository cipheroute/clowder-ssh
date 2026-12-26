/**
 * Reusable Personal / Project X section splitter, "Where to store" picker, and
 * move-between-spaces menu + secret warning dialog for Scripts, Notes,
 * Port Forwarding, and SFTP Bookmarks (Clowder v2 sync categories & Stage 4).
 *
 * - Zero-project upstream parity: while no project list is in force, section
 *   splitters render the plain upstream container and pickers/menus return null.
 * - Supports all 3 project provider kinds: GitHub Private Repo, Clowder Server,
 *   and legacy Cloud Bucket (including Freedom).
 * - Enforces Clowder k4 layout rules (`min-w-0`, `[overflow-wrap:anywhere]`,
 *   wrapping buttons, `flex-wrap` footers) and ВС-1 / ВС-2 / ВС-3 / ВС-4 / ВС-5.
 */

import { AlertTriangle, FolderInput, FolderOutput, Plus, ShieldAlert } from 'lucide-react';
import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { readProjectNames, readProjectSpaces } from '../../application/state/projects/projectSpaceState';
import { readLocalClowderProjectsRegistry } from '../../application/state/projects/projectSyncChannels';
import { useVaultSnapshotField } from '../../application/state/vaultSnapshotStore';
import {
  clowderProjectLocalStoragePrefix,
  getClowderProjectProviderKind,
  listClowderSyncProjects,
  type ClowderProjectId,
  type ClowderServerProject,
  type ClowderSyncProject,
} from '../../domain/clowderProjects';
import type { Host, PortForwardingRule, SftpBookmark, Snippet, VaultNote } from '../../domain/models';
import { PERSONAL_SPACE_ID, spaceOfPath, type SpaceId } from '../../domain/projectSpaces';
import {
  isSyncCategoryEnabled,
  resolveProjectSyncCategories,
  type ProjectSyncCategories,
  type ProjectSyncProviderKind,
} from '../../domain/projectSyncScope';
import { normalizeTeamGroupPath } from '../../domain/teamSync';
import { cn } from '../../lib/utils';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ContextMenuItem } from '../ui/context-menu';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { ProjectMark } from './ProjectHostSections';
import { subscribeProjectSpaces } from './useProjectSpaceGuard';

export type ProjectEntityKind = 'snippets' | 'notes' | 'portForwarding' | 'sftpBookmarks';

export interface ProjectEntitySpaceDescriptor {
  id: ClowderProjectId;
  name: string;
  groupPath: string;
  providerKind: ProjectSyncProviderKind;
  readOnly: boolean;
  syncCategories: ProjectSyncCategories;
  listInForce: boolean;
}

export interface EntitySpaceSection<T> {
  space: SpaceId;
  label: string;
  project: ProjectEntitySpaceDescriptor | null;
  items: T[];
}

type Translate = (key: string, values?: Record<string, string | number | boolean | null | undefined>) => string;

export const translateEntityWithFallback = (
  t: Translate,
  key: string,
  fallback: string,
  values?: Record<string, string | number | boolean | null | undefined>,
): string => {
  const translated = t(key, values);
  if (translated !== key) return translated;
  if (!values) return fallback;
  return fallback
    .replace(/\{\{(\w+)\}\}/g, (match, token) => (values[token] == null ? match : String(values[token])))
    .replace(/\{(\w+)\}/g, (_match, token) => (values[token] == null ? '' : String(values[token])));
};

const WRAP_BUTTON = 'h-auto min-h-10 max-w-full whitespace-normal text-center [overflow-wrap:anywhere]';

const isProjectReadOnly = (project: ClowderSyncProject | undefined): boolean => {
  if (!project) return false;
  if (project.type === 'server') {
    return (project as ClowderServerProject).server?.role === 'viewer';
  }
  if (project.type === 'github_repo') {
    return project.role === 'read';
  }
  return false;
};

const readStoredProjectGroupPath = (projectId: ClowderProjectId): string => {
  if (typeof globalThis.localStorage === 'undefined') return '';
  try {
    const raw = globalThis.localStorage.getItem(`${clowderProjectLocalStoragePrefix(projectId)}team_sync_config_v1`);
    if (!raw) return '';
    const parsed = JSON.parse(raw) as { groupPath?: unknown } | null;
    return typeof parsed?.groupPath === 'string' ? normalizeTeamGroupPath(parsed.groupPath) : '';
  } catch {
    return '';
  }
};

/**
 * Read active project space descriptors across bucket, server, and GitHub repo
 * projects while preserving zero-project upstream parity.
 */
export function readProjectEntitySpaces(): ProjectEntitySpaceDescriptor[] {
  const registry = readLocalClowderProjectsRegistry();
  const registryProjects = listClowderSyncProjects(registry);
  const registryById = new Map<string, ClowderSyncProject>(
    registryProjects.map((project) => [project.id, project]),
  );
  const rawSpaces = readProjectSpaces(registry);
  const names = readProjectNames(registry);

  const descriptors: ProjectEntitySpaceDescriptor[] = [];
  const seenIds = new Set<string>();

  for (const space of rawSpaces) {
    const reg = registryById.get(space.id);
    if (reg?.type === 'github_repo' && reg.isPersonal) continue;
    seenIds.add(space.id);
    const providerKind: ProjectSyncProviderKind = reg ? getClowderProjectProviderKind(reg) : 'bucket';
    descriptors.push({
      id: space.id,
      name: names[space.id] ?? reg?.name ?? space.id,
      groupPath: normalizeTeamGroupPath(space.groupPath),
      providerKind,
      readOnly: isProjectReadOnly(reg),
      syncCategories: resolveProjectSyncCategories(reg ?? { id: space.id, kind: providerKind }),
      listInForce: space.listInForce !== false,
    });
  }

  for (const reg of registryProjects) {
    if (reg.type === 'github_repo' && reg.isPersonal) continue;
    if (seenIds.has(reg.id)) continue;
    const providerKind = getClowderProjectProviderKind(reg);
    const storedGroup = readStoredProjectGroupPath(reg.id);
    descriptors.push({
      id: reg.id,
      name: (typeof reg.name === 'string' && reg.name.trim()) ? reg.name.trim() : reg.id,
      groupPath: storedGroup || normalizeTeamGroupPath(reg.name),
      providerKind,
      readOnly: isProjectReadOnly(reg),
      syncCategories: resolveProjectSyncCategories(reg),
      listInForce: true,
    });
  }

  return descriptors;
}

export interface ProjectEntitySpacesHookResult {
  /** True only when at least one project's space list is in force (zero-project upstream parity when false). */
  enabled: boolean;
  /** Projects visible in section lists (projects with a group or list in force). */
  spaces: ProjectEntitySpaceDescriptor[];
  spaceById: ReadonlyMap<string, ProjectEntitySpaceDescriptor>;
  projectName: (id: string) => string;
}

/** Reactive hook reading project spaces + categories across all 3 provider types. */
export function useProjectEntitySpaces(
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[],
): ProjectEntitySpacesHookResult {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (spacesOverride) return undefined;
    return subscribeProjectSpaces(() => setVersion((value) => value + 1));
  }, [spacesOverride]);
  const customGroups = useVaultSnapshotField('customGroups');

  return useMemo(() => {
    void [version, customGroups];
    const all = spacesOverride ? [...spacesOverride] : readProjectEntitySpaces();
    const enabled = all.some((project) => project.listInForce);
    const spaces = enabled
      ? all.filter((project) => Boolean(project.groupPath) || project.listInForce)
      : [];
    const spaceById = new Map<string, ProjectEntitySpaceDescriptor>(
      spaces.map((project) => [project.id, project]),
    );
    return {
      enabled,
      spaces,
      spaceById,
      projectName: (id: string) => spaceById.get(id)?.name ?? id,
    };
  }, [customGroups, spacesOverride, version]);
}

// ---------------------------------------------------------------------------
// Pure space-resolution helpers for all 4 entity kinds
// ---------------------------------------------------------------------------

export function spaceOfEntityPath(
  path: string | undefined | null,
  spaces: readonly Pick<ProjectEntitySpaceDescriptor, 'id' | 'groupPath'>[],
): SpaceId {
  if (!path || spaces.length === 0) return PERSONAL_SPACE_ID;
  return spaceOfPath(path, spaces);
}

export function spaceOfSnippet(
  snippet: Pick<Snippet, 'package'>,
  spaces: readonly Pick<ProjectEntitySpaceDescriptor, 'id' | 'groupPath'>[],
): SpaceId {
  return spaceOfEntityPath(snippet.package, spaces);
}

export function spaceOfNote(
  note: Pick<VaultNote, 'group'>,
  spaces: readonly Pick<ProjectEntitySpaceDescriptor, 'id' | 'groupPath'>[],
): SpaceId {
  return spaceOfEntityPath(note.group, spaces);
}

export function spaceOfPortForwardingRule(
  rule: Pick<PortForwardingRule, 'hostId'>,
  hostById: ReadonlyMap<string, Pick<Host, 'group'>>,
  spaces: readonly Pick<ProjectEntitySpaceDescriptor, 'id' | 'groupPath'>[],
): SpaceId {
  if (!rule.hostId) return PERSONAL_SPACE_ID;
  const host = hostById.get(rule.hostId);
  return host ? spaceOfEntityPath(host.group, spaces) : PERSONAL_SPACE_ID;
}

export function spaceOfSftpBookmark(
  bookmark: Pick<SftpBookmark, 'global'>,
  host: Pick<Host, 'group'> | undefined,
  spaces: readonly Pick<ProjectEntitySpaceDescriptor, 'id' | 'groupPath'>[],
): SpaceId {
  if (bookmark.global || !host) return PERSONAL_SPACE_ID;
  return spaceOfEntityPath(host.group, spaces);
}

export function isCategoryEnabledForSpace(
  space: ProjectEntitySpaceDescriptor,
  kind: ProjectEntityKind,
): boolean {
  return isSyncCategoryEnabled(space.syncCategories, kind);
}

export function splitEntitiesBySpace<T>(
  items: readonly T[],
  spaceOf: (item: T) => SpaceId,
  spaces: readonly ProjectEntitySpaceDescriptor[],
  personalLabel: string,
): Array<EntitySpaceSection<T>> {
  const sections: Array<EntitySpaceSection<T>> = [
    { space: PERSONAL_SPACE_ID, label: personalLabel, project: null, items: [] },
    ...spaces.map((project) => ({
      space: project.id as SpaceId,
      label: project.name,
      project,
      items: [] as T[],
    })),
  ];
  const indexBySpace = new Map<string, number>(
    sections.map((section, idx) => [section.space as string, idx]),
  );
  for (const item of items) {
    const at = indexBySpace.get(spaceOf(item)) ?? 0;
    sections[at]?.items.push(item);
  }
  return sections;
}

/**
 * Compute the resulting package/group path when moving an entity between spaces.
 * - Moving to personal (`targetSpace === null`): strips the source project's root
 *   group prefix so the item leaves the project cleanly.
 * - Moving to a project (`targetSpace !== null`): places the item at
 *   `targetSpace.groupPath` (preserving any personal subpath underneath it).
 */
export function resolveEntityMoveTargetPath(
  currentPath: string | undefined | null,
  targetSpace: Pick<ProjectEntitySpaceDescriptor, 'groupPath'> | null,
  sourceSpace: Pick<ProjectEntitySpaceDescriptor, 'groupPath'> | null,
): string {
  const normalizedCurrent = normalizeTeamGroupPath(currentPath ?? '');
  if (!targetSpace) {
    const sourceRoot = normalizeTeamGroupPath(sourceSpace?.groupPath ?? '');
    if (!sourceRoot || normalizedCurrent === sourceRoot) return '';
    if (normalizedCurrent.startsWith(`${sourceRoot}/`)) {
      return normalizedCurrent.slice(sourceRoot.length + 1);
    }
    return '';
  }
  const targetRoot = normalizeTeamGroupPath(targetSpace.groupPath);
  if (!targetRoot) return normalizedCurrent;
  if (!normalizedCurrent) return targetRoot;
  if (normalizedCurrent === targetRoot || normalizedCurrent.startsWith(`${targetRoot}/`)) {
    return normalizedCurrent;
  }
  const sourceRoot = normalizeTeamGroupPath(sourceSpace?.groupPath ?? '');
  const relative = sourceRoot && normalizedCurrent.startsWith(`${sourceRoot}/`)
    ? normalizedCurrent.slice(sourceRoot.length + 1)
    : sourceRoot && normalizedCurrent === sourceRoot
      ? ''
      : normalizedCurrent;
  return relative ? `${targetRoot}/${relative}` : targetRoot;
}

// ---------------------------------------------------------------------------
// ProjectEntitySpaceSections: "Personal · N", "<Project> · N" with "+" button
// ---------------------------------------------------------------------------

export interface ProjectEntitySpaceSectionsProps<T> {
  kind: ProjectEntityKind;
  items: readonly T[];
  spaceOf: (item: T) => SpaceId;
  renderItems: (items: T[], section: EntitySpaceSection<T>) => React.ReactNode;
  renderEmpty?: (section: EntitySpaceSection<T>) => React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  containerRef?: React.Ref<HTMLDivElement>;
  containerProps?: React.HTMLAttributes<HTMLDivElement>;
  onCreatePersonal?: () => void;
  onCreateInProject?: (projectId: string, groupPath: string) => void;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
  /** Force upstream rendering (e.g., when drilled inside a single folder/package). */
  disabled?: boolean;
  showSyncCategoryHint?: boolean;
}

export function ProjectEntitySpaceSections<T>({
  kind,
  items,
  spaceOf,
  renderItems,
  renderEmpty,
  className,
  style,
  containerRef,
  containerProps,
  onCreatePersonal,
  onCreateInProject,
  spacesOverride,
  disabled = false,
  showSyncCategoryHint = true,
}: ProjectEntitySpaceSectionsProps<T>): React.ReactElement {
  const { t } = useI18n();
  const { enabled, spaces } = useProjectEntitySpaces(spacesOverride);
  const personalLabel = translateEntityWithFallback(t, 'projects.space.section.personal', 'Personal');

  if (disabled || !enabled) {
    const upstreamSection: EntitySpaceSection<T> = {
      space: PERSONAL_SPACE_ID,
      label: personalLabel,
      project: null,
      items: [...items],
    };
    return (
      <div ref={containerRef} className={className} style={style} {...containerProps}>
        {renderItems([...items], upstreamSection)}
      </div>
    );
  }

  const sections = splitEntitiesBySpace(items, spaceOf, spaces, personalLabel);

  return (
    <div
      ref={containerRef}
      className="min-w-0 w-full max-w-full space-y-4"
      data-entity-space-sections={kind}
      {...containerProps}
    >
      {sections.map((section) => {
        const isPersonal = section.space === PERSONAL_SPACE_ID;
        const canCreate = isPersonal
          ? Boolean(onCreatePersonal)
          : Boolean(onCreateInProject && section.project && !section.project.readOnly && section.project.groupPath);
        const categoryDisabled = Boolean(
          showSyncCategoryHint && section.project && !isCategoryEnabledForSpace(section.project, kind),
        );
        const createTitle = isPersonal
          ? translateEntityWithFallback(t, 'projects.entitySpace.createPersonal', 'Create in Personal')
          : translateEntityWithFallback(
            t,
            'projects.space.section.create',
            'Create in the project «{project}»',
            { project: section.label },
          );

        return (
          <div
            key={section.space}
            className="min-w-0 space-y-2"
            data-entity-space-section={section.space}
            data-entity-kind={kind}
          >
            <div
              className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border/40 pb-1.5 text-xs font-medium text-muted-foreground"
              title={`${section.label} · ${section.items.length}`}
              data-entity-space-header={section.space}
            >
              {section.project ? <ProjectMark name={section.label} size={13} className="shrink-0" /> : null}
              <span className="min-w-0 truncate">{section.label}</span>
              <span className="shrink-0 whitespace-pre">{` · ${section.items.length}`}</span>
              {section.project?.readOnly ? (
                <Badge
                  variant="secondary"
                  className="h-auto px-1.5 py-0 text-[10px] font-normal whitespace-normal"
                  data-entity-space-readonly={section.space}
                >
                  {translateEntityWithFallback(t, 'projects.entitySpace.readOnlyBadge', 'View only')}
                </Badge>
              ) : null}
              {categoryDisabled ? (
                <Badge
                  variant="outline"
                  className="h-auto px-1.5 py-0 text-[10px] font-normal whitespace-normal text-muted-foreground"
                  data-entity-space-sync-off={section.space}
                >
                  {translateEntityWithFallback(t, 'projects.entitySpace.syncOffBadge', 'Sync off locally')}
                </Badge>
              ) : null}
              {canCreate ? (
                <button
                  type="button"
                  className="rounded p-0.5 hover:bg-secondary hover:text-foreground"
                  aria-label={createTitle}
                  title={createTitle}
                  data-entity-space-create={section.space}
                  onClick={() => {
                    if (isPersonal) {
                      onCreatePersonal?.();
                    } else if (section.project) {
                      onCreateInProject?.(section.project.id, section.project.groupPath);
                    }
                  }}
                >
                  <Plus size={12} />
                </button>
              ) : null}
            </div>
            {section.items.length > 0 ? (
              <div className={className} style={style}>
                {renderItems(section.items, section)}
              </div>
            ) : (
              renderEmpty?.(section) ?? null
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// EntityWhereToStoreField: "Where to store" picker for all 4 entity kinds
// ---------------------------------------------------------------------------

const WHERE_TO_STORE_HINT: Record<ProjectEntityKind, { key: string; fallback: string }> = {
  snippets: {
    key: 'projects.entitySpace.whereToStore.snippetsHint',
    fallback: 'Every member of «{project}» will see this script and its commands. Avoid hardcoding personal secrets or tokens.',
  },
  notes: {
    key: 'projects.entitySpace.whereToStore.notesHint',
    fallback: 'Every member of «{project}» will see this note and everything written inside it.',
  },
  portForwarding: {
    key: 'projects.entitySpace.whereToStore.portForwardingHint',
    fallback: 'Every member of «{project}» will see this port forwarding rule and its target addresses.',
  },
  sftpBookmarks: {
    key: 'projects.entitySpace.whereToStore.sftpBookmarksHint',
    fallback: 'Every member of «{project}» will see this SFTP bookmark path.',
  },
};

export interface EntityWhereToStoreFieldProps {
  kind: ProjectEntityKind;
  /** Selected project id, or null for Personal. */
  projectId: string | null;
  onChange: (projectId: string | null, groupPath: string) => void;
  disabled?: boolean;
  /** Snippets (ВС-1): whether "Run on all hosts" is enabled. */
  targetsAllHosts?: boolean;
  /** Snippets (ВС-3): whether created by AI assistant. */
  createdByAi?: boolean;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
  className?: string;
}

export const EntityWhereToStoreField: React.FC<EntityWhereToStoreFieldProps> = ({
  kind,
  projectId,
  onChange,
  disabled = false,
  targetsAllHosts = false,
  createdByAi = false,
  spacesOverride,
  className,
}) => {
  const { t } = useI18n();
  const triggerId = useId();
  const { enabled, spaces, spaceById } = useProjectEntitySpaces(spacesOverride);

  const selectedProject = projectId ? spaceById.get(projectId) ?? null : null;
  const known = Boolean(selectedProject);

  useEffect(() => {
    if (projectId && !known) onChange(null, '');
  }, [known, onChange, projectId]);

  if (!enabled) return null;

  const value = known && projectId ? projectId : PERSONAL_SPACE_ID;
  const hintSpec = WHERE_TO_STORE_HINT[kind];
  const syncCategoryOff = selectedProject ? !isCategoryEnabledForSpace(selectedProject, kind) : false;

  return (
    <div
      className={cn('min-w-0 space-y-2', className)}
      data-entity-where-to-store={value}
      data-entity-kind={kind}
    >
      <Label htmlFor={triggerId} className="text-xs font-semibold text-muted-foreground">
        {translateEntityWithFallback(t, 'projects.space.whereToStore', 'Where to store')}
      </Label>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (next === PERSONAL_SPACE_ID) {
            onChange(null, '');
            return;
          }
          const target = spaceById.get(next);
          if (!target || target.readOnly || !target.groupPath) return;
          onChange(target.id, target.groupPath);
        }}
      >
        <SelectTrigger id={triggerId} className="w-full min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={PERSONAL_SPACE_ID}>
            {translateEntityWithFallback(t, 'projects.space.section.personal', 'Personal')}
          </SelectItem>
          {spaces.map((project) => {
            const unusable = project.readOnly || !project.groupPath;
            const suffix = project.readOnly
              ? ` ${translateEntityWithFallback(t, 'projects.entitySpace.readOnlySuffix', '(view only)')}`
              : !project.groupPath
                ? ` ${translateEntityWithFallback(t, 'projects.entitySpace.noGroupSuffix', '(no group)')}`
                : '';
            return (
              <SelectItem key={project.id} value={project.id} disabled={unusable}>
                {`${project.name}${suffix}`}
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>

      {selectedProject ? (
        <div className="min-w-0 space-y-1.5">
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {translateEntityWithFallback(t, hintSpec.key, hintSpec.fallback, {
              project: selectedProject.name,
            })}
          </p>
          {kind === 'snippets' ? (
            <p
              data-script-ai-warning="true"
              className="text-xs text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]"
            >
              {translateEntityWithFallback(
                t,
                'projects.scripts.aiAccessWarning',
                "AI assistants can read project scripts (including teammates' scripts) and send them to your configured AI provider. Never embed personal secrets.",
              )}
            </p>
          ) : null}
          {kind === 'snippets' && targetsAllHosts ? (
            <p
              data-script-all-hosts-scope-notice="true"
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
            >
              {translateEntityWithFallback(
                t,
                'projects.scripts.allHostsScopeNotice',
                '«All hosts» on a project script runs only on hosts in project «{project}», never on your personal servers or other projects.',
                { project: selectedProject.name },
              )}
            </p>
          ) : null}
          {kind === 'snippets' && createdByAi ? (
            <p
              data-script-ai-created-notice="true"
              className="text-xs font-medium text-foreground [overflow-wrap:anywhere]"
            >
              {translateEntityWithFallback(
                t,
                'projects.scripts.aiCreatedNotice',
                'Created in project «{project}» — visible to all project members.',
                { project: selectedProject.name },
              )}
            </p>
          ) : null}
          {syncCategoryOff ? (
            <p
              data-entity-sync-off-hint="true"
              className="text-xs text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]"
            >
              {translateEntityWithFallback(
                t,
                'projects.entitySpace.syncOffHint',
                'Sync for this category is turned off on this device in project settings.',
              )}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------------------
// EntityMoveSpaceDialog: Secret / AI / ВС-1 / ВС-2 / ВС-5 confirmation dialog
// ---------------------------------------------------------------------------

const MOVE_SECRET_WARNING: Record<ProjectEntityKind, { key: string; fallback: string }> = {
  snippets: {
    key: 'projects.entitySpace.move.toProject.secretWarning.snippets',
    fallback: 'Every member of «{project}» will see this script and its full command text. Remove any personal passwords, API keys, or tokens before sharing.',
  },
  notes: {
    key: 'projects.entitySpace.move.toProject.secretWarning.notes',
    fallback: 'Every member of «{project}» will see this note. Check that it contains no personal passwords, recovery codes, or private tokens.',
  },
  portForwarding: {
    key: 'projects.entitySpace.move.toProject.secretWarning.portForwarding',
    fallback: 'Every member of «{project}» will see this port forwarding rule, bind address, and destination.',
  },
  sftpBookmarks: {
    key: 'projects.entitySpace.move.toProject.secretWarning.sftpBookmarks',
    fallback: 'Every member of «{project}» will see this SFTP bookmark and its directory path.',
  },
};

export interface EntityMoveSpaceDialogProps {
  open: boolean;
  kind: ProjectEntityKind;
  direction: 'toProject' | 'toPersonal';
  itemLabel: string;
  targetProject?: Pick<ProjectEntitySpaceDescriptor, 'id' | 'name' | 'groupPath'> | null;
  sourceProject?: Pick<ProjectEntitySpaceDescriptor, 'id' | 'name' | 'groupPath'> | null;
  /** Snippets (ВС-1): snippet currently has "Run on all hosts" enabled. */
  targetsAllHosts?: boolean;
  /** Snippets (ВС-2): number of personal hosts assigned to this script. */
  usedOnPersonalHostsCount?: number;
  /** Snippets (ВС-5): show two-step move-to-another-project hint when making personal. */
  showTwoStepProjectHint?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const EntityMoveSpaceDialog: React.FC<EntityMoveSpaceDialogProps> = ({
  open,
  kind,
  direction,
  itemLabel,
  targetProject,
  sourceProject,
  targetsAllHosts = false,
  usedOnPersonalHostsCount = 0,
  showTwoStepProjectHint = true,
  onConfirm,
  onCancel,
}) => {
  const { t } = useI18n();
  if (!open) return null;

  const isToProject = direction === 'toProject';
  const projectName = (isToProject ? targetProject?.name : sourceProject?.name) ?? '';
  const title = isToProject
    ? translateEntityWithFallback(
      t,
      'projects.entitySpace.move.toProject.title',
      'Move «{item}» to project «{project}»?',
      { item: itemLabel, project: projectName },
    )
    : translateEntityWithFallback(
      t,
      'projects.entitySpace.move.toPersonal.title',
      'Make «{item}» personal?',
      { item: itemLabel },
    );

  const confirmLabel = isToProject
    ? translateEntityWithFallback(t, 'projects.entitySpace.move.toProject.confirm', 'Move to project')
    : translateEntityWithFallback(t, 'projects.entitySpace.move.toPersonal.confirm', 'Make personal');

  const secretWarningSpec = MOVE_SECRET_WARNING[kind];

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onCancel(); }}>
      <DialogContent
        className="max-w-[calc(100vw-2rem)] grid-cols-[minmax(0,1fr)] sm:max-w-[480px]"
        data-entity-move-dialog={direction}
        data-entity-kind={kind}
      >
        <DialogHeader className="min-w-0 pr-6">
          <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
        </DialogHeader>

        <div className="min-w-0 space-y-3">
          {isToProject ? (
            <>
              <div
                data-move-secret-warning="true"
                className="flex min-w-0 items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
              >
                <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]">
                  {translateEntityWithFallback(t, secretWarningSpec.key, secretWarningSpec.fallback, {
                    project: projectName,
                  })}
                </p>
              </div>

              {kind === 'snippets' ? (
                <div
                  data-move-ai-warning="true"
                  className="flex min-w-0 items-start gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
                >
                  <ShieldAlert size={14} className="mt-0.5 shrink-0 text-foreground/70" />
                  <p className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                    {translateEntityWithFallback(
                      t,
                      'projects.scripts.aiAccessWarning',
                      "AI assistants can read project scripts (including teammates' scripts) and send them to your configured AI provider. Never embed personal secrets.",
                    )}
                  </p>
                </div>
              ) : null}

              {kind === 'snippets' && targetsAllHosts ? (
                <p
                  data-move-all-hosts-notice="true"
                  className="whitespace-pre-wrap break-words text-xs text-muted-foreground [overflow-wrap:anywhere]"
                >
                  {translateEntityWithFallback(
                    t,
                    'projects.scripts.allHostsScopeNotice',
                    '«All hosts» on a project script runs only on hosts in project «{project}», never on your personal servers or other projects.',
                    { project: projectName },
                  )}
                </p>
              ) : null}

              {kind === 'snippets' && usedOnPersonalHostsCount > 0 ? (
                <p
                  data-move-personal-host-notice="true"
                  className="whitespace-pre-wrap break-words text-xs text-amber-700 dark:text-amber-300 [overflow-wrap:anywhere]"
                >
                  {translateEntityWithFallback(
                    t,
                    'projects.scripts.personalHostDirectLinkWarning',
                    "Assigned to {count} personal host(s): teammates' edits to this project script will also take effect on those personal hosts.",
                    { count: usedOnPersonalHostsCount },
                  )}
                </p>
              ) : null}
            </>
          ) : (
            <>
              <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {translateEntityWithFallback(
                  t,
                  'projects.entitySpace.move.toPersonal.message',
                  '«{item}» will move from project «{project}» into your Personal space. It will stop syncing with «{project}» and disappear for other project members.',
                  { item: itemLabel, project: projectName },
                )}
              </p>
              {kind === 'snippets' && showTwoStepProjectHint ? (
                <p
                  data-move-two-step-hint="true"
                  className="whitespace-pre-wrap break-words text-xs text-muted-foreground [overflow-wrap:anywhere]"
                >
                  {translateEntityWithFallback(
                    t,
                    'projects.scripts.twoStepMoveHint',
                    'To move a script to another project, make it personal first, then choose «Move to project…».',
                  )}
                </p>
              ) : null}
            </>
          )}
        </div>

        <DialogFooter className="flex-wrap gap-2 sm:flex-wrap sm:space-x-0">
          <Button
            type="button"
            variant="outline"
            className={WRAP_BUTTON}
            data-answer="cancel"
            onClick={onCancel}
          >
            {translateEntityWithFallback(t, 'common.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            className={WRAP_BUTTON}
            data-answer="confirm"
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

// ---------------------------------------------------------------------------
// EntityMoveSpaceMenuItems: "Move to project…" / "Make personal" (ВС-5 aware)
// ---------------------------------------------------------------------------

export interface EntityMoveSpaceMenuItemsProps {
  kind: ProjectEntityKind;
  currentSpace: SpaceId;
  onRequestMoveToProject: (project: ProjectEntitySpaceDescriptor) => void;
  onRequestMakePersonal: (sourceProject: ProjectEntitySpaceDescriptor) => void;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
  mode?: 'context' | 'button';
  buttonClassName?: string;
  onActionInvoked?: () => void;
}

export const EntityMoveSpaceMenuItems: React.FC<EntityMoveSpaceMenuItemsProps> = ({
  kind,
  currentSpace,
  onRequestMoveToProject,
  onRequestMakePersonal,
  spacesOverride,
  mode = 'context',
  buttonClassName,
  onActionInvoked,
}) => {
  const { t } = useI18n();
  const { enabled, spaces, spaceById } = useProjectEntitySpaces(spacesOverride);
  if (!enabled) return null;

  // ВС-5: from Personal -> offer "Move to project «X»…"; from a project -> offer ONLY "Make personal" (two-step move).
  if (currentSpace === PERSONAL_SPACE_ID) {
    const targets = spaces.filter((project) => !project.readOnly && Boolean(project.groupPath));
    if (targets.length === 0) return null;
    if (mode === 'button') {
      return (
        <>
          {targets.map((project) => (
            <button
              key={project.id}
              type="button"
              className={buttonClassName}
              data-entity-move-to-project={project.id}
              data-entity-kind={kind}
              onClick={(event) => {
                event.stopPropagation();
                onActionInvoked?.();
                onRequestMoveToProject(project);
              }}
            >
              {translateEntityWithFallback(
                t,
                'projects.entitySpace.menu.moveToProject',
                'Move to project «{project}»…',
                { project: project.name },
              )}
            </button>
          ))}
        </>
      );
    }
    return (
      <>
        {targets.map((project) => (
          <ContextMenuItem
            key={project.id}
            data-entity-move-to-project={project.id}
            data-entity-kind={kind}
            onClick={() => {
              onActionInvoked?.();
              onRequestMoveToProject(project);
            }}
          >
            <FolderInput size={14} className="mr-2 shrink-0" />
            <span className="min-w-0 truncate">
              {translateEntityWithFallback(
                t,
                'projects.entitySpace.menu.moveToProject',
                'Move to project «{project}»…',
                { project: project.name },
              )}
            </span>
          </ContextMenuItem>
        ))}
      </>
    );
  }

  const sourceProject = spaceById.get(currentSpace);
  // 12.x.11: view-only members cannot move items out of a project.
  if (!sourceProject || sourceProject.readOnly) return null;

  const makePersonalLabel = translateEntityWithFallback(
    t,
    'projects.entitySpace.menu.makePersonal',
    'Make personal',
  );

  if (mode === 'button') {
    return (
      <button
        type="button"
        className={buttonClassName}
        data-entity-make-personal={sourceProject.id}
        data-entity-kind={kind}
        onClick={(event) => {
          event.stopPropagation();
          onActionInvoked?.();
          onRequestMakePersonal(sourceProject);
        }}
      >
        {makePersonalLabel}
      </button>
    );
  }

  return (
    <ContextMenuItem
      data-entity-make-personal={sourceProject.id}
      data-entity-kind={kind}
      onClick={() => {
        onActionInvoked?.();
        onRequestMakePersonal(sourceProject);
      }}
    >
      <FolderOutput size={14} className="mr-2 shrink-0" />
      <span>{makePersonalLabel}</span>
    </ContextMenuItem>
  );
};

// ---------------------------------------------------------------------------
// Minimal Notes integration controller & tree section helper
// ---------------------------------------------------------------------------

interface PendingNoteMove {
  note: VaultNote;
  direction: 'toProject' | 'toPersonal';
  targetProject?: ProjectEntitySpaceDescriptor | null;
  sourceProject?: ProjectEntitySpaceDescriptor | null;
}

export function useProjectNoteSpaceController(params: {
  onMoveNoteToGroup: (noteId: string, group: string | null) => void;
  onEnsureNoteGroup?: (groupPath: string) => void;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
}) {
  const { onMoveNoteToGroup, onEnsureNoteGroup, spacesOverride } = params;
  const { enabled, spaces } = useProjectEntitySpaces(spacesOverride);
  const [pending, setPending] = useState<PendingNoteMove | null>(null);

  const spaceOf = useCallback(
    (note: Pick<VaultNote, 'group'>) => spaceOfNote(note, spaces),
    [spaces],
  );

  const requestMoveToProject = useCallback((note: VaultNote, targetProject: ProjectEntitySpaceDescriptor) => {
    setPending({ note, direction: 'toProject', targetProject, sourceProject: null });
  }, []);

  const requestMakePersonal = useCallback((note: VaultNote, sourceProject: ProjectEntitySpaceDescriptor) => {
    setPending({ note, direction: 'toPersonal', targetProject: null, sourceProject });
  }, []);

  const confirmMove = useCallback(() => {
    if (!pending) return;
    const nextGroup = resolveEntityMoveTargetPath(
      pending.note.group,
      pending.direction === 'toProject' ? pending.targetProject ?? null : null,
      pending.direction === 'toPersonal' ? pending.sourceProject ?? null : null,
    );
    if (nextGroup) onEnsureNoteGroup?.(nextGroup);
    onMoveNoteToGroup(pending.note.id, nextGroup || null);
    setPending(null);
  }, [onEnsureNoteGroup, onMoveNoteToGroup, pending]);

  const dialog = pending ? (
    <EntityMoveSpaceDialog
      open
      kind="notes"
      direction={pending.direction}
      itemLabel={pending.note.title || pending.note.id}
      targetProject={pending.targetProject}
      sourceProject={pending.sourceProject}
      onConfirm={confirmMove}
      onCancel={() => setPending(null)}
    />
  ) : null;

  return {
    enabled,
    spaces,
    spaceOf,
    requestMoveToProject,
    requestMakePersonal,
    dialog,
  };
}

export interface ProjectNotesSpaceHeaderStripProps {
  notes: readonly VaultNote[];
  onCreatePersonal: () => void;
  onCreateInProject: (projectId: string, groupPath: string) => void;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
}

/**
 * Compact space summary + "+" creator strip mounted in the Notes sidebar ONLY
 * when at least one project is active (returns null in zero-project mode).
 */
export const ProjectNotesSpaceHeaderStrip: React.FC<ProjectNotesSpaceHeaderStripProps> = ({
  notes,
  onCreatePersonal,
  onCreateInProject,
  spacesOverride,
}) => {
  const { t } = useI18n();
  const { enabled, spaces } = useProjectEntitySpaces(spacesOverride);
  if (!enabled) return null;

  const personalLabel = translateEntityWithFallback(t, 'projects.space.section.personal', 'Personal');
  const sections = splitEntitiesBySpace(notes, (note) => spaceOfNote(note, spaces), spaces, personalLabel);

  return (
    <div
      className="min-w-0 space-y-1 border-b border-border/50 px-2 py-1.5"
      data-notes-space-strip=""
    >
      {sections.map((section) => {
        const isPersonal = section.space === PERSONAL_SPACE_ID;
        const canCreate = isPersonal || Boolean(section.project && !section.project.readOnly && section.project.groupPath);
        const createTitle = isPersonal
          ? translateEntityWithFallback(t, 'projects.entitySpace.createPersonal', 'Create in Personal')
          : translateEntityWithFallback(
            t,
            'projects.space.section.create',
            'Create in the project «{project}»',
            { project: section.label },
          );
        return (
          <div
            key={section.space}
            className="flex min-w-0 items-center justify-between gap-1 text-[11px] font-medium text-muted-foreground"
            data-entity-space-header={section.space}
            data-entity-kind="notes"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {section.project ? <ProjectMark name={section.label} size={11} className="shrink-0" /> : null}
              <span className="min-w-0 truncate">{section.label}</span>
              <span className="shrink-0 whitespace-pre">{` · ${section.items.length}`}</span>
            </div>
            {canCreate ? (
              <button
                type="button"
                className="shrink-0 rounded p-0.5 hover:bg-secondary hover:text-foreground"
                aria-label={createTitle}
                title={createTitle}
                data-entity-space-create={section.space}
                onClick={() => {
                  if (isPersonal) onCreatePersonal();
                  else if (section.project) onCreateInProject(section.project.id, section.project.groupPath);
                }}
              >
                <Plus size={11} />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
};
