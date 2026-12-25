/**
 * The Freedom tab's notices (fork: Clowder projects,
 * docs/clowder/projects-design.md 6.1, 6.2, 3.24, 3.21; carry-overs of
 * 10.2 A3a): texts, which ones show, the restore button, and the wiring
 * into the Team tab and Settings → Sync.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';

import { ruTeamSyncMessages } from '../application/i18n/locales/ru/teamSync';
import { ProjectNoticesView, type ProjectNoticesViewProps } from './projects/ProjectNoticesView';

const messages = ruTeamSyncMessages as Record<string, string>;
const t = (key: string, values: Record<string, string | number> = {}): string =>
  (messages[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(values[name] ?? `{${name}}`));

const render = (props: Partial<ProjectNoticesViewProps> = {}) => renderToStaticMarkup(
  <ProjectNoticesView
    t={t}
    projectName="Freedom"
    migrationPending={false}
    migrationInterrupted={false}
    onRestore={() => {}}
    isolation={[]}
    olderVersionMember={false}
    {...props}
  />,
);

test('6.1 hint while M1 waits: «Ответьте на вопрос (разблокируйте проект) — тогда ключи Freedom разделятся»', () => {
  const markup = render({ migrationPending: true });
  assert.match(markup, /data-clowder-migration="pending"/);
  assert.ok(markup.includes('Ответьте на вопрос (разблокируйте проект) — тогда ключи «Freedom» разделятся.'));
  assert.equal(render(), '', 'nothing to say: nothing shown');
});

test('6.2 banner «Переход на проекты прерван» with «Восстановить копию «Перед переходом на проекты»» (the hint gives way to it)', () => {
  const markup = render({ migrationInterrupted: true, migrationPending: true });
  assert.match(markup, /data-clowder-migration="interrupted"/);
  assert.ok(markup.includes('Переход на проекты прерван'));
  assert.ok(markup.includes('>Восстановить копию «Перед переходом на проекты»</button>'));
  assert.ok(!markup.includes('data-clowder-migration="pending"'));
  assert.match(render({ migrationInterrupted: true, restoreDisabled: true }), /<button[^>]*disabled/);
});

test('3.24 Freedom banner: «Ключ Freedom открывает ваш личный файл. Сделайте для команды отдельный ключ B2» (WebDAV: its own words)', () => {
  const s3 = render({ isolation: ['s3OverlappingPrefix', 's3SameAccessKey'] });
  assert.match(s3, /data-clowder-isolation="s3OverlappingPrefix s3SameAccessKey"/);
  assert.ok(s3.includes('Ключ «Freedom» открывает ваш личный файл. Сделайте для команды отдельный ключ B2.'));
  assert.ok(!s3.includes('<button'), 'a banner, never a refusal');
  const webdav = render({ isolation: ['webdavSameLogin'] });
  assert.ok(webdav.includes('Учётка WebDAV «Freedom» открывает ваш личный файл.'));
});

test('3.21 a member on Clowder 1.0.0 wrote the file last', () => {
  const markup = render({ olderVersionMember: true });
  assert.ok(markup.includes('Кто-то из участников на старой версии Clowder: удаление ключей у всех и «кто изменил» работают полностью, только когда все обновятся.'));
});

test('wiring: the Team tab shows the live notices; Settings → Sync hands it the local-backup apply for the restore', () => {
  const tab = readFileSync(new URL('./cloud-sync/TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(tab, /<FreedomProjectNotices[\s\S]*?onRestoreBackupPayload=\{onRestoreBackupPayload\}/);
  const sync = readFileSync(new URL('./settings/tabs/SettingsSyncTab.tsx', import.meta.url), 'utf8');
  assert.match(sync, /onRestoreBackupPayload=\{onApplyLocalPayload\}/);
  const notices = readFileSync(new URL('./projects/ProjectNotices.tsx', import.meta.url), 'utf8');
  assert.match(notices, /restoreMigrationBackup\(backupId, onRestoreBackupPayload\)/);
});
