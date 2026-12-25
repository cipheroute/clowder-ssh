/**
 * «С другого вашего устройства» (fork: Clowder projects,
 * docs/clowder/projects-design.md 3.22, 7.9, 10.2 A2e): what personal sync
 * brought into a project from another device of yours.
 *
 * > С другого вашего устройства пришли изменения «Проекта 2»: изменены
 * > хосты: db-1, web-1; новые хосты: test-3; удалены прокси: office.
 * > Удалённое у участников не удалится и вернётся из проекта. Изменения и
 * > новое уйдут в проект только по вашему ответу.
 * > [Отправить в проект] [Взять версию проекта] [Вынести новое в «Личные»]
 *
 * Presentational: the marks come from `useOtherDeviceSummary`, the answer
 * runs a round of the project (`teamOtherDevice`).
 */

import { Smartphone } from 'lucide-react';
import React from 'react';

import type {
  OtherDeviceProjectSummary,
  OtherDeviceSummaryItem,
} from '../../application/state/projects/projectOtherDevice';
import type {
  OtherDeviceAnswerAction,
  OtherDeviceMarkKind,
} from '../../application/state/projects/projectOtherDeviceMarks';
import { Button } from '../ui/button';

type Translate = (key: string, values?: Record<string, string | number>) => string;

const KIND_ORDER: readonly OtherDeviceMarkKind[] = [
  'hosts', 'keys', 'identities', 'proxyProfiles', 'snippets', 'groupConfigs', 'customGroups', 'snippetPackages',
];
const MAX_NAMES = 5;

function describeItems(t: Translate, what: 'changed' | 'added' | 'removed', items: readonly OtherDeviceSummaryItem[]): string[] {
  const parts: string[] = [];
  for (const kind of KIND_ORDER) {
    const ofKind = items.filter((item) => item.kind === kind);
    if (ofKind.length === 0) continue;
    const shown = ofKind.slice(0, MAX_NAMES).map((item) => item.label).join(', ');
    const hidden = ofKind.length - MAX_NAMES;
    const names = hidden > 0 ? `${shown} ${t('projects.otherDevice.more', { count: hidden })}` : shown;
    parts.push(t(`projects.otherDevice.${what}`, { kind: t(`projects.otherDevice.kind.${kind}`), names }));
  }
  return parts;
}

/** The first line of 7.9: what came, per kind. */
export function describeOtherDeviceChanges(t: Translate, summary: OtherDeviceProjectSummary): string {
  const items = [
    ...describeItems(t, 'changed', summary.changed),
    ...describeItems(t, 'added', summary.added),
    ...describeItems(t, 'removed', summary.removed),
  ].join('; ');
  return t('projects.otherDevice.intro', { project: summary.name, items });
}

/** The cat button's tooltip line (3.22 п. 3): «…«Проекта 2»: хостов — 3, ключей — 1». */
export function describeOtherDeviceTooltip(t: Translate, summary: OtherDeviceProjectSummary): string {
  const waiting = [...summary.changed, ...summary.added];
  const counts = KIND_ORDER
    .map((kind) => ({ kind, count: waiting.filter((item) => item.kind === kind).length }))
    .filter((entry) => entry.count > 0)
    .map((entry) => t(`projects.otherDevice.count.${entry.kind}`, { count: entry.count }))
    .join(', ');
  return t('projects.otherDevice.tooltip', { project: summary.name, counts });
}

export const OtherDeviceChangesCard: React.FC<{
  t: Translate;
  summary: OtherDeviceProjectSummary;
  disabled?: boolean;
  /** `summary`: what the block showed — the answer covers only that (fix concurrency-1). */
  onAnswer: (action: OtherDeviceAnswerAction, summary: OtherDeviceProjectSummary) => void;
}> = ({ t, summary, disabled = false, onAnswer }) => (
  <div
    role="status"
    data-clowder-other-device={summary.projectId}
    className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300"
  >
    <div className="flex items-start gap-2">
      <Smartphone size={16} className="mt-0.5 shrink-0" />
      <div className="min-w-0 space-y-1 break-words">
        <p>{describeOtherDeviceChanges(t, summary)}</p>
        <p className="text-xs">
          {summary.needsAnswer ? t('projects.otherDevice.explain') : t('projects.otherDevice.explainRemovedOnly')}
        </p>
      </div>
    </div>
    {summary.needsAnswer ? (
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAnswer('send', summary)}>
          {t('projects.otherDevice.send')}
        </Button>
        {summary.changed.length > 0 ? (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAnswer('take', summary)}>
            {t('projects.otherDevice.take')}
          </Button>
        ) : null}
        {summary.added.length > 0 ? (
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAnswer('moveOut', summary)}>
            {t('projects.otherDevice.moveOut')}
          </Button>
        ) : null}
      </div>
    ) : null}
  </div>
);

export default OtherDeviceChangesCard;
