/**
 * The bottom of a project page (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.17, 7.4, 10.2 A4): «Ваше имя в проекте»
 * and «Покинуть проект» (a dangerous action, confirmed with the text of 3.17,
 * «На других ваших устройствах проект останется» included).
 *
 * 1.2 A6 (7.4, 7.6, section 8): «Подпись этого устройства» (one for every
 * project, empty unless entered — never the computer name), «Участники»
 * and «Последние изменения». «Режим» and «Приглашение» are not for bucket
 * projects (the owner's decision of 2026-10-18: the server mode has them).
 */
import { LogOut } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { ClowderProjectId } from '../../domain/clowderProjects';
import { leaveProject } from '../../application/state/projects/projectLifecycle';
import {
  createWindowProjectLifecycleEnvironment,
  readWindowProjectMemberName,
  writeWindowProjectMemberName,
} from '../../application/state/projects/projectLifecycleEnvironment';
import { describeLeaveProjectRefusal } from '../../application/state/projects/projectLifecycleView';
import { readClowderDeviceLabel, writeClowderDeviceLabel } from '../../application/state/projects/projectMeta';
import { formatTeamMessage } from '../cloud-sync/TeamSyncSections';
import { SettingCard, SettingRow, SettingsSection } from '../settings/settings-ui';
import { Button } from '../ui/button';
import { ConfirmDialog } from '../ui/confirm-dialog';
import { Input } from '../ui/input';
import { toast } from '../ui/toast';
import { translateForProject } from './projectWording';
import { ProjectWhoSections } from './ProjectWhoChanged';

export interface ProjectMembershipSectionProps {
  projectId: ClowderProjectId;
  projectName: string;
  /** A round runs or the vault is loading: leaving waits. */
  disabled?: boolean;
  /** The project was left here: back to the list. */
  onLeft: () => void;
}

export const ProjectMembershipSection: React.FC<ProjectMembershipSectionProps> = ({
  projectId,
  projectName,
  disabled = false,
  onLeft,
}) => {
  const { t: translate } = useI18n();
  // A8 (7.4): a `p…` project's strings in project wording; Freedom's as in 1.0.0.
  const t = useMemo(() => translateForProject(translate, projectId), [projectId, translate]);
  const [stored, setStored] = useState(() => readWindowProjectMemberName(projectId));
  const [name, setName] = useState(stored);
  useEffect(() => {
    const current = readWindowProjectMemberName(projectId);
    setStored(current);
    setName(current);
  }, [projectId]);
  const saveName = useCallback(() => {
    if (name.trim() === stored.trim()) return;
    if (!writeWindowProjectMemberName(projectId, name)) {
      toast.error(t('projects.member.saveFailed'), t('teamSync.toast.errorTitle'));
      return;
    }
    const saved = readWindowProjectMemberName(projectId);
    setStored(saved);
    setName(saved);
    toast.success(t('projects.member.saved'));
  }, [name, projectId, stored, t]);

  // 1.2 A6 (section 8): «Подпись этого устройства» — device-wide, sent from the next upload of each project.
  const [storedLabel, setStoredLabel] = useState(() => readClowderDeviceLabel() ?? '');
  const [deviceLabel, setDeviceLabel] = useState(storedLabel);
  const saveDeviceLabel = useCallback(() => {
    if (deviceLabel.trim() === storedLabel.trim()) return;
    if (!writeClowderDeviceLabel(deviceLabel)) {
      toast.error(t('projects.member.saveFailed'), t('teamSync.toast.errorTitle'));
      return;
    }
    const saved = readClowderDeviceLabel() ?? '';
    setStoredLabel(saved);
    setDeviceLabel(saved);
    toast.success(t('projects.member.saved'));
  }, [deviceLabel, storedLabel, t]);

  const [confirming, setConfirming] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const leave = useCallback(async () => {
    setLeaving(true);
    try {
      const result = await leaveProject({
        ...createWindowProjectLifecycleEnvironment(),
        // A8 (live4-3): back to the list as soon as the registry no longer has the project —
        // before its manager is reset (the page's hooks would resolve a project that is gone).
        onRegistryLeft: () => flushSync(onLeft),
      }, projectId);
      if (result.status === 'refused') {
        toast.error(formatTeamMessage(t, describeLeaveProjectRefusal(result)), t('teamSync.toast.errorTitle'));
        return;
      }
      setConfirming(false);
      toast.success(t('projects.leave.done', { project: projectName }));
      onLeft();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error), t('teamSync.toast.errorTitle'));
    } finally {
      setLeaving(false);
    }
  }, [onLeft, projectId, projectName, t]);

  return (
    <>
      <SettingsSection title={t('projects.member.title')}>
        <SettingCard>
          <SettingRow label={t('projects.member.name')} description={t('projects.member.nameDesc')}>
            <Input
              className="w-56 max-w-full"
              value={name}
              maxLength={100}
              placeholder={t('projects.member.namePlaceholder')}
              onChange={(event) => setName(event.target.value)}
              onBlur={saveName}
              onKeyDown={(event) => {
                if (event.key === 'Enter') saveName();
              }}
            />
          </SettingRow>
          <SettingRow label={t('projects.member.deviceLabel')} description={t('projects.member.deviceLabelDesc')}>
            <Input
              className="w-56 max-w-full"
              value={deviceLabel}
              maxLength={100}
              placeholder={t('projects.member.deviceLabelPlaceholder')}
              data-device-label-input="true"
              onChange={(event) => setDeviceLabel(event.target.value)}
              onBlur={saveDeviceLabel}
              onKeyDown={(event) => {
                if (event.key === 'Enter') saveDeviceLabel();
              }}
            />
          </SettingRow>
        </SettingCard>
      </SettingsSection>

      <ProjectWhoSections projectId={projectId} />

      <SettingsSection title={t('projects.leave.title')}>
        <SettingCard>
          <SettingRow label={t('projects.leave.action')} description={t('projects.leave.desc')}>
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5 text-red-600 dark:text-red-400"
              disabled={disabled || leaving}
              onClick={() => setConfirming(true)}
            >
              <LogOut size={14} />
              {t('projects.leave.action')}
            </Button>
          </SettingRow>
        </SettingCard>
      </SettingsSection>

      <ConfirmDialog
        open={confirming}
        title={t('projects.leave.confirmTitle', { project: projectName })}
        message={t('projects.leave.confirmMessage', { project: projectName })}
        confirmLabel={t('projects.leave.action')}
        destructive
        busy={leaving}
        onOpenChange={(open) => {
          if (!open && !leaving) setConfirming(false);
        }}
        onConfirm={() => void leave()}
      />
    </>
  );
};

export default ProjectMembershipSection;
