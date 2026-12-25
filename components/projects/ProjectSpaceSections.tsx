/**
 * The sections of the keychain by space (fork: Clowder projects,
 * docs/clowder/projects-design.md 7.1, 3.3.1, 3.5, 3.7, 10.2 A2d):
 * «Личные · N», then each project in registry order with its count (an
 * empty section shows 0) and a «+» that creates the item in the project.
 * «Добавить в проект…» in a card's menu copies the item into a project by
 * 3.5. A project item that personal items keep using because its personal
 * copy cannot be made (an unreadable secret, 3.7) is named under its
 * section. Without any project list in force everything looks as upstream:
 * one container with the cards.
 */

import { FolderPlus, Plus } from 'lucide-react';
import React, { useMemo } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { useVaultSnapshotField } from '../../application/state/vaultSnapshotStore';
import {
  PERSONAL_SPACE_ID,
  splitPersonalUses,
  type ProjectCredentialKind,
  type SplitPersonalUsesWarning,
} from '../../domain/projectSpaces';
import { ContextMenuItem } from '../ui/context-menu';
import { toast } from '../ui/toast';
import { useProjectSpaceGuard } from './useProjectSpaceGuard';

export interface ProjectSpaceSectionsProps<T extends { id: string }> {
  kind: ProjectCredentialKind;
  items: readonly T[];
  /** Renders the cards of one section (the upstream grid or list items). */
  renderItems: (items: T[]) => React.ReactNode;
  /** The class of the cards' container (the upstream grid or list): one per section. */
  className?: string;
  /** «+» of a project's section: create an item in that project. */
  onCreateInProject?: (projectId: string) => void;
}

/**
 * 3.7: the project items of `kind` personal items keep using because no
 * personal copy can be made here (`splitPersonalUses` warnings).
 */
function useNoPersonalCopyWarnings(kind: ProjectCredentialKind, enabled: boolean): SplitPersonalUsesWarning[] {
  const guard = useProjectSpaceGuard();
  const hosts = useVaultSnapshotField('hosts');
  const keys = useVaultSnapshotField('keys');
  const identities = useVaultSnapshotField('identities');
  const proxyProfiles = useVaultSnapshotField('proxyProfiles');
  const groupConfigs = useVaultSnapshotField('groupConfigs');
  return useMemo(() => {
    if (!enabled) return [];
    const projects = guard.projects.filter((project) => project.listInForce !== false);
    if (projects.length === 0) return [];
    const result = splitPersonalUses({
      hosts: [...hosts],
      keys: [...keys],
      identities: [...identities],
      proxyProfiles: [...proxyProfiles],
      groupConfigs: [...groupConfigs],
      snippets: [],
      customGroups: [],
    }, projects);
    return result.warnings.filter((warning) => warning.kind === kind);
  }, [enabled, groupConfigs, guard.projects, hosts, identities, keys, kind, proxyProfiles]);
}

/** The keychain items split into the sections of 7.1, or as they are (no project list in force). */
export function ProjectSpaceSections<T extends { id: string }>({
  kind,
  items,
  renderItems,
  className,
  onCreateInProject,
}: ProjectSpaceSectionsProps<T>): React.ReactElement {
  const { t } = useI18n();
  const guard = useProjectSpaceGuard();
  const warnings = useNoPersonalCopyWarnings(kind, guard.enabled);
  if (!guard.enabled) return <div className={className}>{renderItems([...items])}</div>;
  const projects = guard.projects.filter((project) => project.listInForce !== false);
  const spaceOf = (id: string) => guard.spaceOfItem(kind, id);
  const sections = [
    { space: PERSONAL_SPACE_ID as string, label: t('projects.space.section.personal'), items: items.filter((item) => spaceOf(item.id) === PERSONAL_SPACE_ID) },
    ...projects.map((project) => ({
      space: project.id as string,
      label: guard.projectName(project.id),
      items: items.filter((item) => spaceOf(item.id) === project.id),
    })),
  ];
  return (
    <div className="min-w-0 w-full max-w-full space-y-4">
      {sections.map((section) => (
        <div key={section.space} className="min-w-0 space-y-2" data-space-section={section.space}>
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <span>{`${section.label} · ${section.items.length}`}</span>
            {section.space !== PERSONAL_SPACE_ID && onCreateInProject ? (
              <button
                type="button"
                className="rounded p-0.5 hover:bg-secondary hover:text-foreground"
                aria-label={t('projects.space.section.create', { project: section.label })}
                title={t('projects.space.section.create', { project: section.label })}
                data-space-create={section.space}
                onClick={() => onCreateInProject(section.space)}
              >
                <Plus size={12} />
              </button>
            ) : null}
          </div>
          {warnings.filter((warning) => spaceOf(warning.id) === section.space).map((warning) => (
            <p
              key={`${warning.kind}:${warning.id}`}
              className="text-xs text-amber-700 dark:text-amber-300"
              data-space-warning={warning.id}
            >
              {t('projects.space.warning.noPersonalCopy', { count: warning.personalHosts, item: warning.label })}
            </p>
          ))}
          {section.items.length > 0 ? <div className={className}>{renderItems(section.items)}</div> : null}
        </div>
      ))}
    </div>
  );
}

/** «Добавить в проект «X»…» for one card: one entry per project the item is not in (3.5, 7.1). */
export const AddToProjectMenuItems: React.FC<{ kind: ProjectCredentialKind; id: string }> = ({ kind, id }) => {
  const { t } = useI18n();
  const guard = useProjectSpaceGuard();
  if (!guard.enabled) return null;
  const here = guard.spaceOfItem(kind, id);
  const targets = guard.projects.filter((project) => project.listInForce !== false && project.id !== here);
  return (
    <>
      {targets.map((project) => (
        <ContextMenuItem
          key={project.id}
          data-add-to-project={project.id}
          onClick={() => {
            void guard.addToProject(project.id, kind, id).then((copy) => {
              if (copy) toast.success(t('teamSync.foreign.addToProject'), guard.projectName(project.id));
            });
          }}
        >
          <FolderPlus size={14} className="mr-2" />
          {t('projects.space.menu.addToProject', { project: guard.projectName(project.id) })}
        </ContextMenuItem>
      ))}
    </>
  );
};
