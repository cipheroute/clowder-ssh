/**
 * «Где хранить» of a new key or identity in the keychain (fork: Clowder
 * projects, 1.1.1 k3; docs/clowder/projects-design.md 3.3 п. 1, 7.1):
 * «Личные» or a project this device is in (its list in force, the sections
 * of 7.1). A project creates the item there the way the section's «+» does:
 * the caller lists it once it is saved (3.3.1), no window. The «+» of a
 * project's section opens the dialog with that project chosen; every other
 * way starts at «Личные». Without any project list in force nothing is
 * shown (upstream, 1.0.0).
 */

import React, { useEffect, useId } from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { PERSONAL_SPACE_ID } from '../../domain/projectSpaces';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { useProjectSpaceGuard } from './useProjectSpaceGuard';

export interface WhereToStoreFieldProps {
  kind: 'keys' | 'identities';
  /** The project chosen, or null: «Личные». */
  projectId: string | null;
  onChange: (projectId: string | null) => void;
  disabled?: boolean;
}

export const WhereToStoreField: React.FC<WhereToStoreFieldProps> = ({ kind, projectId, onChange, disabled }) => {
  const { t } = useI18n();
  const guard = useProjectSpaceGuard();
  const triggerId = useId();
  const projects = guard.projects.filter((project) => project.listInForce !== false);
  const known = Boolean(projectId) && projects.some((project) => project.id === projectId);
  // A project no longer here (left while the dialog was open): the item is created personal, as the field shows.
  useEffect(() => {
    if (projectId && !known) onChange(null);
  }, [known, onChange, projectId]);
  if (!guard.enabled) return null;
  const value = known && projectId ? projectId : PERSONAL_SPACE_ID;
  return (
    <div className="space-y-2" data-where-to-store={value}>
      <Label htmlFor={triggerId}>{t('projects.space.whereToStore')}</Label>
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(next) => onChange(next === PERSONAL_SPACE_ID ? null : next)}
      >
        <SelectTrigger id={triggerId} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={PERSONAL_SPACE_ID}>{t('projects.space.section.personal')}</SelectItem>
          {projects.map((project) => (
            <SelectItem key={project.id} value={project.id}>{guard.projectName(project.id)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {value !== PERSONAL_SPACE_ID ? (
        <p className="text-xs text-muted-foreground">
          {t(kind === 'keys' ? 'projects.space.whereToStore.keysHint' : 'projects.space.whereToStore.identitiesHint', { project: guard.projectName(value) })}
        </p>
      ) : null}
    </div>
  );
};
