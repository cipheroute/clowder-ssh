/**
 * The texts of creating, joining and leaving a project (fork: Clowder
 * projects, docs/clowder/projects-design.md 3.2, 3.17, 3.24, 7.5, 10.2 A4):
 * every refusal of projectLifecycle.ts as a message of the settings window
 * (`{ key, values }`, formatted by `formatTeamMessage`). Pure.
 */

import type { ClowderCloudIsolationWarning } from '../../../domain/clowderProjects';
import type { TeamSyncMessage } from '../teamSyncView';
import type { ProjectGroupRefusal } from './projectGroupChecks';
import type { LeaveProjectResult, ProjectCloudCheck, ProjectLifecycleRefusal } from './projectLifecycle';

/** 3.2: why a group cannot be the project's. */
export function describeProjectGroupRefusal(refusal: ProjectGroupRefusal): TeamSyncMessage {
  if (!('otherProjectId' in refusal)) {
    return refusal.reason === 'noGroup'
      ? { key: 'projects.group.noGroup' }
      : { key: 'projects.group.notTopLevel', values: { group: refusal.groupPath } };
  }
  return {
    key: `projects.group.${refusal.reason}`,
    values: { group: refusal.groupPath, other: refusal.otherProjectName, otherGroup: refusal.otherGroupPath },
  };
}

/**
 * 3.2 on «Войти вручную»: the project file's group is another project's
 * here — «Группа «Infra» уже занята проектом «P3» на этом устройстве. Чтобы
 * подключиться, участникам одного из проектов нужно переименовать группу».
 */
export function describeJoinGroupRefusal(refusal: ProjectGroupRefusal): TeamSyncMessage {
  if (!('otherProjectId' in refusal)) return describeProjectGroupRefusal(refusal);
  return {
    key: `projects.join.groupRefused.${refusal.reason}`,
    values: { group: refusal.groupPath, other: refusal.otherProjectName, otherGroup: refusal.otherGroupPath },
  };
}

/** 3.24: why a cloud cannot be the project's («Это облако уже подключено как «X»», the probe...). */
export function describeProjectCloudRefusal(check: Exclude<ProjectCloudCheck, { status: 'ok' }>): TeamSyncMessage {
  if (check.status === 'probeFailed') return { key: 'projects.cloud.probeFailed' };
  // The strongest reason first: the personal file reachable, then the same cloud as another project.
  const order = ['s3ProbeReadable', 's3SameAccessKey', 's3OverlappingPrefix', 'webdavSameLogin', 'sameCloudAsProject'] as const;
  const reason = order.find((item) => check.refusals.includes(item)) ?? check.refusals[0] ?? 's3OverlappingPrefix';
  if (reason === 'sameCloudAsProject') return { key: 'projects.cloud.sameCloudAsProject', values: { project: check.sameAs || '?' } };
  return { key: `projects.cloud.${reason}` };
}

/** 3.24: what is allowed but worth saying (the personal bucket with another prefix, a bucket of another project). */
export function describeProjectCloudWarnings(warnings: readonly ClowderCloudIsolationWarning[]): TeamSyncMessage[] {
  return [...new Set(warnings)].map((warning) => ({ key: `projects.cloud.warning.${warning}` }));
}

/** A refused «Создать» / «Подключиться» (7.5): nothing was stored. */
export function describeProjectLifecycleRefusal(refusal: ProjectLifecycleRefusal): TeamSyncMessage {
  switch (refusal.reason) {
    case 'group':
      return refusal.joining ? describeJoinGroupRefusal(refusal.group) : describeProjectGroupRefusal(refusal.group);
    case 'cloud':
      return describeProjectCloudRefusal(refusal.check);
    case 'newGroup':
      // 1.2 «Новая группа…»: the texts of the name field.
      return { key: `projects.create.newGroup.${refusal.check.reason}`, values: { group: refusal.check.groupPath } };
    case 'fileNotReadable':
    case 'storageFailed':
      return { key: `projects.refusal.${refusal.reason}`, values: { message: refusal.message || '—' } };
    default:
      return { key: `projects.refusal.${refusal.reason}` };
  }
}

/** A refused «Покинуть проект» (3.17): nothing was changed. */
export function describeLeaveProjectRefusal(result: Extract<LeaveProjectResult, { status: 'refused' }>): TeamSyncMessage {
  return { key: `projects.leave.refused.${result.reason}` };
}
