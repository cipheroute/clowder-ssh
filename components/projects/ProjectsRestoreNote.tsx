/**
 * The restore window's note on the projects (fork: Clowder projects,
 * docs/clowder/projects-design.md 5.2, P4f, 10.2 A8). A restore voids the
 * agreement of every project here (`withTeamSyncRestoreGuard`), so the window
 * names each project with a group, not only Freedom: the next round of each
 * deletes nothing from its members, brings back from the project file what the
 * backup lacks and asks about what differs. No project with a group: no note.
 */
import React from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { useProjectsForRestoreNote } from '../../application/state/projects/useProjectsList';

export const ProjectsRestoreNote: React.FC = () => {
  const { t } = useI18n();
  const projects = useProjectsForRestoreNote();
  if (projects.length === 0) return null;
  const items = projects
    .map((project) => t('projects.backup.restoreNoteItem', { project: project.name, group: project.groupPath }))
    .join(', ');
  return <>{' '}{t('projects.backup.restoreNote', { projects: items })}</>;
};

export default ProjectsRestoreNote;
