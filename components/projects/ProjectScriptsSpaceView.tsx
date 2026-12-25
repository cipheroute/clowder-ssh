/**
 * Stage 4: Shared Project Scripts UI (docs/clowder/stage-3-4-design.md §2,
 * rules ВС-1..ВС-5 & server role rule 12.x.11).
 *
 * - Sectioned scripts view («Personal · N», «<Project> · N») with "+" button;
 * - "Where to store" card for snippet/script editors with ВС-1 / ВС-3 / ВС-4 notices;
 * - Two-step move actions («Move to project…» / «Make personal», ВС-5) with
 *   secret + AI provider + ВС-1 all-hosts + ВС-2 personal-host warnings;
 * - Host script ordering helper + picker (project host -> project scripts first;
 *   personal host -> personal scripts first, then divider + project scripts, ВС-2);
 * - Scoped "Run on all hosts" host resolution (ВС-1: project script with
 *   `targetsAllHosts` runs ONLY on hosts of that project).
 * - Zero-project upstream parity: renders exact upstream markup when no projects exist.
 */

import React, { useCallback, useMemo, useState } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { Host, Snippet } from '../../domain/models';
import { PERSONAL_SPACE_ID, type SpaceId } from '../../domain/projectSpaces';
import { getRunnableHostsForSnippet } from '../../domain/snippetTargets';
import { cn } from '../../lib/utils';
import { Card } from '../ui/card';
import { ProjectMark } from './ProjectHostSections';
import {
  EntityMoveSpaceDialog,
  EntityWhereToStoreField,
  ProjectEntitySpaceSections,
  resolveEntityMoveTargetPath,
  spaceOfEntityPath,
  spaceOfSnippet,
  translateEntityWithFallback,
  useProjectEntitySpaces,
  type ProjectEntitySpaceDescriptor,
} from './ProjectEntitySpaceSections';

// ---------------------------------------------------------------------------
// Pure Stage 4 policy helpers (ВС-1..ВС-5)
// ---------------------------------------------------------------------------

/**
 * ВС-1: When a project script has `targetsAllHosts: true`, on this device it
 * applies ONLY to connectable hosts in THAT project — never personal hosts or
 * hosts belonging to another project. Personal scripts retain upstream behavior.
 */
export function getScopedRunnableHostsForProjectScript(
  snippet: Pick<Snippet, 'package' | 'targets' | 'targetGroups' | 'targetsAllHosts'>,
  hosts: readonly Host[],
  spaces: readonly Pick<ProjectEntitySpaceDescriptor, 'id' | 'groupPath'>[],
): Host[] {
  const runnable = getRunnableHostsForSnippet(snippet, [...hosts]);
  if (!snippet.targetsAllHosts || spaces.length === 0) return runnable;
  const scriptSpace = spaceOfSnippet(snippet, spaces);
  if (scriptSpace === PERSONAL_SPACE_ID) return runnable;
  return runnable.filter((host) => spaceOfEntityPath(host.group, spaces) === scriptSpace);
}

/** Count how many explicit target hosts of a snippet are personal hosts (ВС-2 warning). */
export function countPersonalHostTargets(
  snippet: Pick<Snippet, 'targets'>,
  hosts: readonly Host[],
  spaces: readonly Pick<ProjectEntitySpaceDescriptor, 'id' | 'groupPath'>[],
): number {
  if (!snippet.targets?.length) return 0;
  const hostById = new Map(hosts.map((host) => [host.id, host]));
  let count = 0;
  for (const hostId of snippet.targets) {
    const host = hostById.get(hostId);
    if (host && spaceOfEntityPath(host.group, spaces) === PERSONAL_SPACE_ID) {
      count += 1;
    }
  }
  return count;
}

export interface OrderedHostScriptGroup {
  space: SpaceId;
  label: string;
  isProject: boolean;
  scripts: Snippet[];
}

export interface OrderedHostScriptsResult {
  hostSpace: SpaceId;
  primaryLabel: string;
  primary: Snippet[];
  secondary: OrderedHostScriptGroup[];
  all: Snippet[];
  /** ВС-2: true when a personal host has project scripts listed under the divider. */
  showPersonalHostProjectScriptWarning: boolean;
}

/**
 * Stage 4 host script picker ordering (ВС-2):
 * - Project host: that project's scripts first, then personal & other projects.
 * - Personal host: personal scripts first, then under a divider — project scripts
 *   (assigned directly without creating a personal copy).
 */
export function orderScriptsForHost(
  snippets: readonly Snippet[],
  host: Pick<Host, 'group'> | null | undefined,
  spaces: readonly ProjectEntitySpaceDescriptor[],
  personalLabel: string,
): OrderedHostScriptsResult {
  const hostSpace = host ? spaceOfEntityPath(host.group, spaces) : PERSONAL_SPACE_ID;
  const spaceName = (space: SpaceId): string =>
    space === PERSONAL_SPACE_ID
      ? personalLabel
      : spaces.find((project) => project.id === space)?.name ?? space;

  const grouped = new Map<SpaceId, Snippet[]>();
  for (const snippet of snippets) {
    const space = spaceOfSnippet(snippet, spaces);
    const list = grouped.get(space);
    if (list) list.push(snippet);
    else grouped.set(space, [snippet]);
  }

  const primary = grouped.get(hostSpace) ?? [];
  const secondaryOrder: SpaceId[] = hostSpace === PERSONAL_SPACE_ID
    ? spaces.map((project) => project.id as SpaceId)
    : [PERSONAL_SPACE_ID, ...spaces.map((project) => project.id as SpaceId).filter((id) => id !== hostSpace)];

  const secondary: OrderedHostScriptGroup[] = [];
  for (const space of secondaryOrder) {
    const list = grouped.get(space);
    if (!list || list.length === 0) continue;
    secondary.push({
      space,
      label: spaceName(space),
      isProject: space !== PERSONAL_SPACE_ID,
      scripts: list,
    });
  }

  return {
    hostSpace,
    primaryLabel: spaceName(hostSpace),
    primary,
    secondary,
    all: [...primary, ...secondary.flatMap((group) => group.scripts)],
    showPersonalHostProjectScriptWarning:
      hostSpace === PERSONAL_SPACE_ID && secondary.some((group) => group.isProject),
  };
}

/** ВС-3: standardized confirmation message when an AI agent creates a script in a project package. */
export function formatAiProjectScriptCreatedNotice(
  t: (key: string, values?: Record<string, string | number | boolean | null | undefined>) => string,
  projectName: string,
): string {
  return translateEntityWithFallback(
    t,
    'projects.scripts.aiCreatedNotice',
    'Created in project «{project}» — visible to all project members.',
    { project: projectName },
  );
}

/** Build the updated snippet object when moving between Personal and a Project. */
export function buildMovedSnippetForSpace(
  snippet: Snippet,
  targetSpace: Pick<ProjectEntitySpaceDescriptor, 'groupPath'> | null,
  sourceSpace: Pick<ProjectEntitySpaceDescriptor, 'groupPath'> | null,
): Snippet {
  const nextPackage = resolveEntityMoveTargetPath(snippet.package, targetSpace, sourceSpace);
  return {
    ...snippet,
    package: nextPackage,
  };
}

// ---------------------------------------------------------------------------
// ProjectScriptsSpaceView: sectioned scripts list ("Personal · N", "<Project> · N")
// ---------------------------------------------------------------------------

export interface ProjectScriptsSpaceViewProps {
  snippets: readonly Snippet[];
  renderSnippet: (snippet: Snippet) => React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  onCreatePersonal?: () => void;
  onCreateInProject?: (projectId: string, projectGroupPath: string) => void;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
  disabled?: boolean;
}

export const ProjectScriptsSpaceView: React.FC<ProjectScriptsSpaceViewProps> = ({
  snippets,
  renderSnippet,
  className,
  style,
  onCreatePersonal,
  onCreateInProject,
  spacesOverride,
  disabled = false,
}) => {
  const { spaces } = useProjectEntitySpaces(spacesOverride);
  const resolveSpace = useCallback(
    (snippet: Snippet) => spaceOfSnippet(snippet, spaces),
    [spaces],
  );

  return (
    <ProjectEntitySpaceSections
      kind="snippets"
      items={snippets}
      spaceOf={resolveSpace}
      className={className}
      style={style}
      onCreatePersonal={onCreatePersonal}
      onCreateInProject={onCreateInProject}
      spacesOverride={spacesOverride}
      disabled={disabled}
      renderItems={(sectionSnippets) => sectionSnippets.map((snippet) => renderSnippet(snippet))}
    />
  );
};

// ---------------------------------------------------------------------------
// ProjectScriptWhereToStoreCard: "Where to store" card for snippet/script editors
// ---------------------------------------------------------------------------

export interface ProjectScriptWhereToStoreCardProps {
  /** Current snippet package path ('' = Personal root). */
  packagePath: string;
  onSelectPackage: (nextPackagePath: string) => void;
  targetsAllHosts?: boolean;
  createdByAi?: boolean;
  disabled?: boolean;
  /** Render inside a bordered Card (SnippetsRightPanel) or bare (QuickAddSnippetDialog). */
  variant?: 'card' | 'bare';
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
  className?: string;
}

export const ProjectScriptWhereToStoreCard: React.FC<ProjectScriptWhereToStoreCardProps> = ({
  packagePath,
  onSelectPackage,
  targetsAllHosts = false,
  createdByAi = false,
  disabled = false,
  variant = 'card',
  spacesOverride,
  className,
}) => {
  const { enabled, spaces, spaceById } = useProjectEntitySpaces(spacesOverride);
  if (!enabled) return null;

  const currentSpace = spaceOfEntityPath(packagePath, spaces);
  const currentProjectId = currentSpace === PERSONAL_SPACE_ID ? null : currentSpace;
  const currentSource = currentProjectId ? spaceById.get(currentProjectId) ?? null : null;

  const handleChange = (nextProjectId: string | null) => {
    const targetSpace = nextProjectId ? spaceById.get(nextProjectId) ?? null : null;
    const nextPath = resolveEntityMoveTargetPath(packagePath, targetSpace, currentSource);
    onSelectPackage(nextPath);
  };

  const field = (
    <EntityWhereToStoreField
      kind="snippets"
      projectId={currentProjectId}
      onChange={handleChange}
      disabled={disabled}
      targetsAllHosts={targetsAllHosts}
      createdByAi={createdByAi}
      spacesOverride={spacesOverride}
    />
  );

  if (variant === 'bare') {
    return <div className={cn('min-w-0', className)}>{field}</div>;
  }

  return (
    <Card className={cn('min-w-0 p-3 space-y-2 bg-card border-border/80', className)}>
      {field}
    </Card>
  );
};

// ---------------------------------------------------------------------------
// ProjectHostScriptPickerList: Stage 4 host-aware script ordering list (ВС-2)
// ---------------------------------------------------------------------------

export interface ProjectHostScriptPickerListProps {
  host: Pick<Host, 'group'> | null | undefined;
  snippets: readonly Snippet[];
  renderSnippet: (snippet: Snippet) => React.ReactNode;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
  className?: string;
}

export const ProjectHostScriptPickerList: React.FC<ProjectHostScriptPickerListProps> = ({
  host,
  snippets,
  renderSnippet,
  spacesOverride,
  className,
}) => {
  const { t } = useI18n();
  const { enabled, spaces } = useProjectEntitySpaces(spacesOverride);
  const personalLabel = translateEntityWithFallback(t, 'projects.space.section.personal', 'Personal');

  const ordered = useMemo(
    () => orderScriptsForHost(snippets, host, spaces, personalLabel),
    [host, personalLabel, snippets, spaces],
  );

  if (!enabled) {
    return <div className={className}>{snippets.map((snippet) => renderSnippet(snippet))}</div>;
  }

  return (
    <div className={cn('min-w-0 space-y-3', className)} data-host-script-picker="">
      {ordered.primary.length > 0 ? (
        <div className="min-w-0 space-y-1.5" data-host-script-group="primary">
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            {ordered.hostSpace !== PERSONAL_SPACE_ID ? (
              <ProjectMark name={ordered.primaryLabel} size={12} className="shrink-0" />
            ) : null}
            <span className="min-w-0 truncate">
              {ordered.hostSpace === PERSONAL_SPACE_ID
                ? translateEntityWithFallback(t, 'projects.scripts.hostPicker.personalFirst', 'Personal scripts')
                : translateEntityWithFallback(
                  t,
                  'projects.scripts.hostPicker.projectFirst',
                  'Project «{project}» scripts',
                  { project: ordered.primaryLabel },
                )}
            </span>
          </div>
          <div className="min-w-0 space-y-1">
            {ordered.primary.map((snippet) => renderSnippet(snippet))}
          </div>
        </div>
      ) : null}

      {ordered.secondary.length > 0 ? (
        <div className="min-w-0 space-y-2 border-t border-border/60 pt-2" data-host-script-group="secondary">
          {ordered.showPersonalHostProjectScriptWarning ? (
            <p
              data-host-script-bc2-warning="true"
              className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
            >
              {translateEntityWithFallback(
                t,
                'projects.scripts.hostPicker.otherProjectsDivider',
                "Project scripts (shared — teammates' edits apply directly)",
              )}
            </p>
          ) : null}
          {ordered.secondary.map((group) => (
            <div key={group.space} className="min-w-0 space-y-1" data-host-script-space={group.space}>
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                {group.isProject ? <ProjectMark name={group.label} size={11} className="shrink-0" /> : null}
                <span className="min-w-0 truncate">{group.label}</span>
              </div>
              <div className="min-w-0 space-y-1">
                {group.scripts.map((snippet) => renderSnippet(snippet))}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------------------
// useProjectScriptMoveController: minimal hook for SnippetsManager
// ---------------------------------------------------------------------------

interface PendingScriptMove {
  snippet: Snippet;
  direction: 'toProject' | 'toPersonal';
  targetProject?: ProjectEntitySpaceDescriptor | null;
  sourceProject?: ProjectEntitySpaceDescriptor | null;
}

export function useProjectScriptMoveController(params: {
  hosts: readonly Host[];
  packages: readonly string[];
  onPackagesChange: (nextPackages: string[]) => void;
  onSave: (snippet: Snippet) => void;
  spacesOverride?: readonly ProjectEntitySpaceDescriptor[];
}) {
  const { hosts, packages, onPackagesChange, onSave, spacesOverride } = params;
  const { enabled, spaces } = useProjectEntitySpaces(spacesOverride);
  const [pending, setPending] = useState<PendingScriptMove | null>(null);

  const spaceOf = useCallback(
    (snippet: Pick<Snippet, 'package'>) => spaceOfSnippet(snippet, spaces),
    [spaces],
  );

  const requestMoveToProject = useCallback(
    (snippet: Snippet, targetProject: ProjectEntitySpaceDescriptor) => {
      setPending({ snippet, direction: 'toProject', targetProject, sourceProject: null });
    },
    [],
  );

  const requestMakePersonal = useCallback(
    (snippet: Snippet, sourceProject: ProjectEntitySpaceDescriptor) => {
      setPending({ snippet, direction: 'toPersonal', targetProject: null, sourceProject });
    },
    [],
  );

  const confirmMove = useCallback(() => {
    if (!pending) return;
    const updated = buildMovedSnippetForSpace(
      pending.snippet,
      pending.direction === 'toProject' ? pending.targetProject ?? null : null,
      pending.direction === 'toPersonal' ? pending.sourceProject ?? null : null,
    );
    if (updated.package && !packages.includes(updated.package)) {
      onPackagesChange([...packages, updated.package]);
    }
    onSave(updated);
    setPending(null);
  }, [onPackagesChange, onSave, packages, pending]);

  const personalHostCount = useMemo(
    () => (pending?.direction === 'toProject' ? countPersonalHostTargets(pending.snippet, hosts, spaces) : 0),
    [hosts, pending, spaces],
  );

  const dialog = pending ? (
    <EntityMoveSpaceDialog
      open
      kind="snippets"
      direction={pending.direction}
      itemLabel={pending.snippet.label || pending.snippet.id}
      targetProject={pending.targetProject}
      sourceProject={pending.sourceProject}
      targetsAllHosts={Boolean(pending.snippet.targetsAllHosts)}
      usedOnPersonalHostsCount={personalHostCount}
      showTwoStepProjectHint={spaces.length > 1}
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

export default ProjectScriptsSpaceView;
