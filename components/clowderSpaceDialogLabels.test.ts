/**
 * Fork (Clowder 1.1.1): the confirm button of the 7.2 window says only what
 * happens. «Добавить в проект…» from a key card's menu assigns the copy to
 * nothing, so it must not say «…и назначить»; a pick for a host still does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { describeSpaceDialog } from './projects/ProjectSpaceDialogs';
import type { SpaceDialogModel } from '../application/state/projects/projectSpaceGuard';

const t = (key: string) => key;
const item = { kind: 'keys', id: 'k-jopa', label: 'jopa', sourceSpace: 'personal' } as SpaceDialogModel extends infer M
  ? M extends { kind: 'addOne'; item: infer I } ? I : never
  : never;

test('1.1.1: «Добавить в проект…» from a card menu (no target) confirms with «Добавить в проект», not «…и назначить»', () => {
  const view = describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'first' });
  assert.equal(view.confirm, 'projects.space.addOne.confirmNoTarget');
});

test('1.1.1: a pick for a host (with a target) still confirms with «Добавить в проект и назначить»', () => {
  const view = describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'first', forLabel: 'IHOR-YT' });
  assert.equal(view.confirm, 'projects.space.addOne.confirm');
});

test('1.1.1 k5: «Экспорт ключа на хост», asked before the upload — «Отмена», «Только экспортировать, не назначать», «Добавить ключ в проект и назначить»', () => {
  const view = describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'first', forLabel: 'IHOR-YT', cancelAs: 'exportWithoutAssign' });
  assert.equal(view.cancel, 'common.cancel', '«Отмена» does nothing');
  assert.deepEqual(view.extra, { label: 'projects.space.exportWithoutAssign', answer: 'exportOnly' });
  assert.equal(view.confirm, 'projects.space.addOne.confirmKeyAssign');
  // The connection form keeps its own two answers (3.6 п. 4).
  const connect = describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'first', forLabel: 'IHOR-YT', cancelAs: 'connectWithoutSave' });
  assert.equal(connect.cancel, 'projects.space.connectWithoutSave');
  assert.equal(connect.confirm, 'projects.space.addOne.confirmKey');
  assert.equal(connect.extra, undefined);
});

test('1.1.1 k5: «Удалён в проекте» before the export of a key confirms with «Только экспортировать, не назначать»; elsewhere «Снять ссылку»', () => {
  const items = [{ kind: 'keys' as const, label: 'jopa', at: 1 }];
  const exporting = describeSpaceDialog(t, { kind: 'removedInProject', projectName: 'Freedom', items, exportOnly: true });
  assert.equal(exporting.confirm, 'projects.space.exportWithoutAssign');
  assert.equal(exporting.cancel, 'common.cancel');
  assert.deepEqual(exporting.lines, ['projects.space.removed.itemExport'], 'no «можно только снять ссылку»: the host has none');
  const plain = describeSpaceDialog(t, { kind: 'removedInProject', projectName: 'Freedom', items });
  assert.equal(plain.confirm, 'projects.space.removed.unlink');
  assert.deepEqual(plain.lines, ['projects.space.removed.item']);
});

test('1.1.1 k5: «Удалён в проекте» found only after the upload — the export lines and one button «Понятно»', () => {
  const items = [
    { kind: 'keys' as const, label: 'jopa', at: 1, byName: 'Иван' },
    { kind: 'keys' as const, label: 'jopa', at: 1, via: 'jopa (copy)' },
    { kind: 'keys' as const, label: 'jopa', at: 1, via: 'jopa (copy)', byName: 'Иван' },
  ];
  const after = describeSpaceDialog(t, { kind: 'removedInProject', projectName: 'Freedom', items, exported: true });
  assert.equal(after.confirm, undefined, 'nothing to confirm: the key is on the host, nothing is assigned');
  assert.equal(after.cancel, 'projects.space.notice.ok');
  assert.deepEqual(after.lines, ['projects.space.removed.itemByExport', 'projects.space.removed.itemViaExport', 'projects.space.removed.itemViaByExport']);
});

test('1.1.1 k5: a question asked only after the upload of a key — «Отмена» reads «Не назначать»; elsewhere «Отмена»', () => {
  const first = describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'first', forLabel: 'IHOR-YT', exported: true });
  assert.equal(first.cancel, 'projects.space.dontAssign', 'the key is on the host already: «Отмена» only does not assign');
  assert.equal(first.confirm, 'projects.space.addOne.confirm');
  assert.equal(first.extra, undefined, 'no «Только экспортировать»');
  const second = describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'otherProject', forLabel: 'IHOR-YT', exported: true });
  assert.equal(second.cancel, 'projects.space.dontAssign');
  const copies = [{ id: 'k-old', label: 'jopa (old)' }];
  const older = describeSpaceDialog(t, { kind: 'olderCopy', projectName: 'Freedom', label: 'jopa', copies, exported: true });
  assert.equal(older.cancel, 'projects.space.dontAssign');
  assert.equal(older.confirm, 'projects.space.olderCopy.use');
  assert.deepEqual(older.extra, { label: 'projects.space.olderCopy.new', answer: 'newCopy' });
  // Any other pick keeps «Отмена».
  assert.equal(describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'first', forLabel: 'IHOR-YT' }).cancel, 'common.cancel');
  assert.equal(describeSpaceDialog(t, { kind: 'addOne', projectId: 'team', projectName: 'Freedom', item, step: 'otherProject', forLabel: 'IHOR-YT' }).cancel, 'common.cancel');
  assert.equal(describeSpaceDialog(t, { kind: 'olderCopy', projectName: 'Freedom', label: 'jopa', copies }).cancel, 'common.cancel');
});
