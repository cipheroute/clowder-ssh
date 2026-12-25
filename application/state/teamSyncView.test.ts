import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TeamSyncGroupChangedError,
  TeamSyncScopeMismatchError,
  type TeamOutOfScopeReference,
} from '../../domain/teamSync.ts';
import en from '../i18n/locales/en.ts';
import ru from '../i18n/locales/ru.ts';
import { SNIPPET_PACKAGE_NAME_PATTERN } from '../../domain/snippetPackage.ts';
import {
  describeTeamJoinChoices,
  isTeamOtherGroupConflict,
  describeTeamOutOfScopeReference,
  describeTeamSyncError,
  describeTeamSyncHeader,
  describeTeamSyncRunResult,
  describeTeamUnreadableCredentials,
  suggestTeamPrivateName,
  getTeamSyncDisabledReason,
  isTeamDecryptFailure,
  isTeamGroupPathPresent,
  isTeamRunErrorStale,
  listTeamGroupPaths,
  planTeamGroupChange,
  shouldConfirmTeamGroupChange,
  describeTeamGroupChangeConfirm,
  type TeamSyncMessage,
} from './teamSyncView.ts';

/** Same shape as TeamSyncSkippedError (matched by name, not instanceof). */
const skipped = (reason: string) =>
  Object.assign(new Error(`Team sync skipped: ${reason}`), { name: 'TeamSyncSkippedError', reason });

const assertLocalized = (message: TeamSyncMessage) => {
  assert.equal(typeof en[message.key], 'string', `en is missing ${message.key}`);
  assert.equal(typeof ru[message.key], 'string', `ru is missing ${message.key}`);
};

test('group picker lists every local group path with its ancestors, sorted and unique', () => {
  const paths = listTeamGroupPaths({
    hosts: [
      { group: 'Freedom/eu' },
      { group: ' Freedom / us ' },
      { group: undefined },
      { group: '' },
      { group: 'Home' },
    ],
    customGroups: ['Lab/empty', 'Freedom'],
    groupConfigs: [{ path: 'Archive/old' }],
  });
  assert.deepEqual(paths, [
    'Archive',
    'Archive/old',
    'Freedom',
    'Freedom/eu',
    'Freedom/us',
    'Home',
    'Lab',
    'Lab/empty',
  ]);
});

test('a renamed or deleted team group is reported as missing', () => {
  const paths = listTeamGroupPaths({ hosts: [{ group: 'Freedom VPN' }], customGroups: [] });
  assert.equal(isTeamGroupPathPresent('Freedom VPN', paths), true);
  assert.equal(isTeamGroupPathPresent('Freedom', paths), false);
  assert.equal(isTeamGroupPathPresent(null, paths), false);
});

test('changing the group asks for confirmation only when a team file exists', () => {
  assert.equal(shouldConfirmTeamGroupChange({ current: 'Freedom', next: 'Home', teamFileExists: true }), true);
  assert.equal(shouldConfirmTeamGroupChange({ current: null, next: 'Home', teamFileExists: true }), true);
  assert.equal(shouldConfirmTeamGroupChange({ current: 'Freedom', next: 'Home', teamFileExists: false }), false);
  assert.equal(shouldConfirmTeamGroupChange({ current: 'Freedom', next: 'Freedom', teamFileExists: true }), false);
  // Stopping sharing deletes nothing and never needs a confirmation.
  assert.equal(shouldConfirmTeamGroupChange({ current: 'Freedom', next: null, teamFileExists: true }), false);
});

test('a group mismatch keeps both paths for the "switch group" action', () => {
  const view = describeTeamSyncError(new TeamSyncScopeMismatchError('Freedom', 'Freedom VPN'));
  assert.equal(view.kind, 'mismatch');
  assert.ok(view.kind === 'mismatch');
  assert.equal(view.remoteGroupPath, 'Freedom VPN');
  assert.equal(view.localGroupPath, 'Freedom');
  assert.deepEqual(view.message, {
    key: 'teamSync.error.mismatch',
    values: { local: 'Freedom', remote: 'Freedom VPN' },
  });
  assertLocalized(view.message);
});

test('every skip reason maps to a localized message', () => {
  const reasons = [
    'noProvider',
    'noGroup',
    'busy',
    'locked',
    'restoreInProgress',
    'interruptedApply',
    'joinDisabled',
    'vaultNotReady',
    'credentialsUnavailable',
    'groupMissing',
    'joinNeedsConfirmation',
    'copiesNeedConfirmation',
    'groupChanged',
  ];
  const keys = new Set<string>();
  for (const reason of reasons) {
    const view = describeTeamSyncError(skipped(reason));
    assert.equal(view.kind, 'skipped', reason);
    assert.ok(view.kind === 'skipped');
    assert.equal(view.reason, reason);
    assertLocalized(view.message);
    keys.add(view.message.key);
  }
  assert.equal(keys.size, reasons.length);
});

test('a wrong team key on join surfaces as a decrypt error', () => {
  const operationError = Object.assign(new Error(''), { name: 'OperationError' });
  assert.equal(isTeamDecryptFailure(operationError), true);
  assert.equal(
    isTeamDecryptFailure(new Error('Decryption failed (master password may differ between devices): x')),
    true,
  );
  assert.equal(isTeamDecryptFailure(new Error('Network down')), false);
  const view = describeTeamSyncError(operationError);
  assert.equal(view.kind, 'wrongKey');
  assertLocalized(view.message);
});

test('other errors keep their message and engine guards are localized', () => {
  const network = describeTeamSyncError(new Error('S3 request failed: 403'));
  assert.deepEqual(network, {
    kind: 'other',
    message: { key: 'teamSync.error.generic', values: { message: 'S3 request failed: 403' } },
  });
  assertLocalized(network.message);

  const noGroup = describeTeamSyncError(new Error('Team group is not configured'));
  assert.equal(noGroup.kind, 'skipped');
  assertLocalized(noGroup.message);

  const locked = describeTeamSyncError(new Error('Vault is locked'));
  assert.equal(locked.kind, 'skipped');
  assertLocalized(locked.message);

  const pushFailed = describeTeamSyncError(new Error('Team sync failed'));
  assert.deepEqual(pushFailed.message, { key: 'teamSync.error.pushFailed' });
  assertLocalized(pushFailed.message);
});

test('run results map to localized toasts, the join flow names the adopted group', () => {
  assert.deepEqual(describeTeamSyncRunResult({ status: 'pulled' }), { key: 'teamSync.result.pulled' });
  assert.deepEqual(describeTeamSyncRunResult({ status: 'pushed' }), { key: 'teamSync.result.pushed' });
  assert.deepEqual(describeTeamSyncRunResult({ status: 'unchanged' }), { key: 'teamSync.result.unchanged' });
  assert.deepEqual(
    describeTeamSyncRunResult({ status: 'pulled', adoptedGroupPath: 'Freedom' }),
    { key: 'teamSync.result.joined', values: { group: 'Freedom' } },
  );
  for (const status of ['pulled', 'pushed', 'unchanged'] as const) {
    assertLocalized(describeTeamSyncRunResult({ status }));
  }
  assertLocalized(describeTeamSyncRunResult({ status: 'pulled', adoptedGroupPath: 'Freedom' }));
});

test('out-of-scope references are described per kind', () => {
  const references: TeamOutOfScopeReference[] = [
    {
      kind: 'jumpHost',
      sourceType: 'host',
      sourceId: 'h1',
      sourceLabel: 'web-1',
      targetHostId: 'j1',
      targetLabel: 'bastion',
      missing: false,
    },
    {
      kind: 'jumpHost',
      sourceType: 'host',
      sourceId: 'h1',
      sourceLabel: 'web-1',
      targetHostId: 'gone-id',
      missing: true,
    },
    {
      kind: 'jumpHost',
      sourceType: 'groupConfig',
      sourceId: 'Freedom/eu',
      sourceLabel: 'Freedom/eu',
      targetHostId: 'j1',
      targetLabel: 'bastion',
      missing: false,
    },
    {
      kind: 'jumpHost',
      sourceType: 'groupConfig',
      sourceId: 'Freedom/eu',
      sourceLabel: 'Freedom/eu',
      targetHostId: 'gone-id',
      missing: true,
    },
    { kind: 'ancestorGroupConfig', path: 'Work' },
  ];
  const messages = references.map(describeTeamOutOfScopeReference);
  assert.deepEqual(messages, [
    { key: 'teamSync.outOfScope.jumpHost', values: { source: 'web-1', target: 'bastion' } },
    { key: 'teamSync.outOfScope.jumpHostMissing', values: { source: 'web-1', target: 'gone-id' } },
    { key: 'teamSync.outOfScope.groupJumpHost', values: { source: 'Freedom/eu', target: 'bastion' } },
    { key: 'teamSync.outOfScope.groupJumpHostMissing', values: { source: 'Freedom/eu', target: 'gone-id' } },
    { key: 'teamSync.outOfScope.ancestorGroupConfig', values: { path: 'Work' } },
  ]);
  messages.forEach(assertLocalized);
});

test('DS-4: a join that needs confirmation names the group and what this device has', () => {
  const error = Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 3, snippets: 0 },
  });
  const view = describeTeamSyncError(error);
  assert.equal(view.kind, 'joinConfirm');
  assert.ok(view.kind === 'joinConfirm');
  assert.deepEqual(view.conflict, { groupPath: 'Freedom', hosts: 3, snippets: 0 });
  assert.deepEqual(view.message, {
    key: 'teamSync.join.found',
    values: { group: 'Freedom', hosts: '3', snippets: '0' },
  });
  assertLocalized(view.message);
  const withSnippets = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 1, snippets: 2 },
  }));
  assert.equal(withSnippets.message.key, 'teamSync.join.foundWithSnippets');
  assertLocalized(withSnippets.message);
  assertLocalized({ key: 'teamSync.join.choices' });
  assertLocalized({ key: 'teamSync.join.merge' });
});

test('DS-6: a shrink-blocked push says what would be removed and offers to send anyway', () => {
  const error = Object.assign(new Error('blocked'), {
    name: 'TeamSyncShrinkBlockedError',
    finding: { suspicious: true, reason: 'bulk-shrink', entityType: 'hosts', baseCount: 5, outgoingCount: 2, lost: 3 },
  });
  const view = describeTeamSyncError(error);
  assert.equal(view.kind, 'shrinkBlocked');
  assert.deepEqual(view.message, {
    key: 'teamSync.error.shrinkBlocked',
    values: { lost: '3', baseCount: '5' },
    valueKeys: { entity: 'sync.entityType.hosts' },
  });
  assertLocalized(view.message);
  assertLocalized({ key: 'sync.entityType.hosts' });
  assertLocalized({ key: 'teamSync.error.shrinkConfirm' });
  const unknown = describeTeamSyncError(Object.assign(new Error('blocked'), { name: 'TeamSyncShrinkBlockedError', finding: null }));
  assert.deepEqual(unknown.message, { key: 'teamSync.error.shrinkBlockedUnknown' });
  assertLocalized(unknown.message);
});

test('DS-7: team actions wait for the key, the cloud and this window\'s vault', () => {
  assert.deepEqual(getTeamSyncDisabledReason({ hasKey: false, providerConnected: true, vaultReady: true }), { key: 'teamSync.status.needKey' });
  assert.deepEqual(getTeamSyncDisabledReason({ hasKey: true, providerConnected: false, vaultReady: true }), { key: 'teamSync.status.needProvider' });
  const loading = getTeamSyncDisabledReason({ hasKey: true, providerConnected: true, vaultReady: false });
  assert.deepEqual(loading, { key: 'teamSync.status.vaultLoading' });
  assertLocalized(loading!);
  assert.equal(getTeamSyncDisabledReason({ hasKey: true, providerConnected: true, vaultReady: true }), null);
});

test('F7: a wrong-key error goes away once a sync succeeds; pending confirmations stay', () => {
  const wrongKey = describeTeamSyncError(Object.assign(new Error(''), { name: 'OperationError' }));
  assert.equal(isTeamRunErrorStale(wrongKey, 'lastSync'), true);
  assert.equal(isTeamRunErrorStale(wrongKey, 'context'), true);
  const pushFailed = describeTeamSyncError(new Error('Team sync failed'));
  assert.equal(isTeamRunErrorStale(pushFailed, 'lastSync'), false, 'a failed push after a pull stays visible');
  const shrink = describeTeamSyncError(Object.assign(new Error('x'), { name: 'TeamSyncShrinkBlockedError', finding: null }));
  assert.equal(isTeamRunErrorStale(shrink, 'lastSync'), false);
  assert.equal(isTeamRunErrorStale(shrink, 'context'), true);
});

test('F6: results say whether something was sent', () => {
  assert.deepEqual(describeTeamSyncRunResult({ status: 'pulled', pushedAfterPull: true }), { key: 'teamSync.result.pulledAndPushed' });
  assertLocalized({ key: 'teamSync.result.pulledAndPushed' });
  assert.match(en['teamSync.result.unchanged'], /nothing to send/);
});


test('N6: "Not selected" while joining opts out; while opted out (or sharing nothing) it changes nothing', () => {
  // Joining (no group, joining allowed): "Not selected" must save the opt-out.
  assert.equal(planTeamGroupChange({ current: null, next: null, joinDisabled: false, teamFileExists: true }), 'commit');
  assert.equal(planTeamGroupChange({ current: null, next: null, joinDisabled: true, teamFileExists: true }), 'none');
  assert.equal(planTeamGroupChange({ current: 'Freedom', next: ' Freedom ', joinDisabled: false, teamFileExists: true }), 'none');
  assert.equal(planTeamGroupChange({ current: 'Freedom', next: null, joinDisabled: false, teamFileExists: true }), 'commit');
  assert.equal(planTeamGroupChange({ current: 'Freedom', next: 'Home', joinDisabled: false, teamFileExists: true }), 'confirm');
  assert.equal(planTeamGroupChange({ current: null, next: 'Home', joinDisabled: false, teamFileExists: false }), 'commit');
});

test('N1: copies outside the group ask "take" or "keep private"; with a same-named group a note explains merging', () => {
  const copiesOnly = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, copyHosts: 2, copySnippets: 1 },
  }));
  assert.ok(copiesOnly.kind === 'joinConfirm');
  assert.equal(copiesOnly.joining, true);
  assert.deepEqual(copiesOnly.conflict, { groupPath: 'Freedom', hosts: 0, snippets: 0, copyHosts: 2, copySnippets: 1 });
  assert.deepEqual(copiesOnly.message, { key: 'teamSync.join.copies', values: { group: 'Freedom', count: '3' } });
  assert.equal(copiesOnly.note, undefined);
  assertLocalized(copiesOnly.message);

  const sharing = describeTeamSyncError(Object.assign(skipped('copiesNeedConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, copyHosts: 1 },
  }));
  assert.ok(sharing.kind === 'joinConfirm');
  assert.equal(sharing.joining, false, 'no "Don\'t join" while the group is already chosen');

  const both = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 1, snippets: 0, copyHosts: 1 },
  }));
  assert.ok(both.kind === 'joinConfirm');
  assert.equal(both.message.key, 'teamSync.join.found');
  assert.deepEqual(both.note, { key: 'teamSync.join.copiesAlso', values: { group: 'Freedom', count: '1' } });
  for (const key of ['teamSync.join.copiesChoices', 'teamSync.join.takeCopies', 'teamSync.join.keepPrivate', 'teamSync.join.decline']) {
    assertLocalized({ key });
  }
});

test('N3: a team group changed during the upload is reported as such (nothing was sent)', () => {
  const view = describeTeamSyncError(new TeamSyncGroupChangedError('Freedom', 'FreedomVPN'));
  assert.ok(view.kind === 'skipped');
  assert.equal(view.reason, 'groupChanged');
  assert.equal(view.message.key, 'teamSync.error.groupChanged');
  assertLocalized(view.message);
  assert.equal(isTeamRunErrorStale(view, 'lastSync'), true);
});


test('N3: a same-named snippet package is named, and the suggested new name is a valid package name', () => {
  const view = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 2, packages: ['Freedom'] },
  }));
  assert.ok(view.kind === 'joinConfirm');
  assert.deepEqual(view.conflict, { groupPath: 'Freedom', hosts: 0, snippets: 2, packages: ['Freedom'] });
  assert.deepEqual(view.message, {
    key: 'teamSync.join.foundPackage',
    values: { group: 'Freedom', hosts: '0', snippets: '2', packages: 'Freedom' },
  });
  assertLocalized(view.message);
  // fix4 (N3T): only the package conflicts, so the hint names only the
  // package (this used to say "rename the host group too").
  const choices = describeTeamJoinChoices(view.conflict);
  assert.equal(choices.key, 'teamSync.join.choicesPackageOnly');
  assert.equal(choices.values?.suggestion, 'Freedom_mine');
  assertLocalized(choices);
  const both = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 1, snippets: 1, packages: ['Freedom/tools'] },
  }));
  assert.equal(both.message.key, 'teamSync.join.foundWithPackage');
  assertLocalized(both.message);
  assert.ok(both.kind === 'joinConfirm');
  assert.equal(describeTeamJoinChoices(both.conflict).key, 'teamSync.join.choicesPackage', 'host group and package: both named');
  // Hosts only: the host-group wording, its suggestion is valid for packages too.
  assert.deepEqual(describeTeamJoinChoices({ groupPath: 'Freedom', hosts: 2, snippets: 0 }), {
    key: 'teamSync.join.choices',
    values: { group: 'Freedom' },
  });
  for (const locale of [en, ru]) {
    assert.ok(locale['teamSync.join.choices'].includes('{group}_mine'));
    assert.equal(/\(mine\)|\(моя\)/.test(locale['teamSync.join.choices']), false);
  }
  for (const path of ['Freedom', 'Team/Freedom VPN', 'Свобода', 'a.b (c)', '!!!']) {
    const name = suggestTeamPrivateName(path);
    assert.ok(SNIPPET_PACKAGE_NAME_PATTERN.test(name), `${path} -> ${name}`);
  }
  assert.equal(suggestTeamPrivateName('Team/Freedom VPN'), 'Freedom_VPN_mine');
});

test('N7: unreadable team credentials are named (five at most, then "...and N more") and say updates are paused', () => {
  const credentials = [
    { kind: 'host', label: 'web-1' },
    { kind: 'host', label: 'web-2' },
    { kind: 'key', label: 'Deploy' },
    { kind: 'identity', label: 'ops' },
    { kind: 'proxyProfile', label: 'Bastion' },
    { kind: 'groupSettings', label: 'Freedom/EU' },
    { kind: 'host', label: 'web-3' },
  ];
  const view = describeTeamSyncError(Object.assign(skipped('credentialsUnavailable'), { credentials }));
  assert.ok(view.kind === 'skipped');
  assert.equal(view.reason, 'credentialsUnavailable');
  assert.equal(view.message.key, 'teamSync.error.credentialsUnavailableList');
  assert.deepEqual(view.message.valueLists?.items, [
    { key: 'teamSync.credentials.host', values: { label: 'web-1' } },
    { key: 'teamSync.credentials.host', values: { label: 'web-2' } },
    { key: 'teamSync.credentials.key', values: { label: 'Deploy' } },
    { key: 'teamSync.credentials.identity', values: { label: 'ops' } },
    { key: 'teamSync.credentials.proxyProfile', values: { label: 'Bastion' } },
    { key: 'teamSync.credentials.more', values: { count: '2' } },
  ]);
  assertLocalized(view.message);
  for (const item of view.message.valueLists?.items ?? []) assertLocalized(item);
  for (const kind of ['host', 'key', 'identity', 'proxyProfile', 'groupSettings']) {
    assertLocalized({ key: `teamSync.credentials.${kind}` });
  }
  assert.match(en['teamSync.error.credentialsUnavailableList'], /paused/);
  assert.match(ru['teamSync.error.credentialsUnavailableList'], /приостановлены/);
  assert.deepEqual(describeTeamUnreadableCredentials([]).valueLists?.items, []);
  // Without the list (background result) the team wording is still used.
  const bare = describeTeamSyncError(skipped('credentialsUnavailable'));
  assert.equal(bare.message.key, 'teamSync.error.credentialsUnavailable');
});

test('N3T: the join hint is built from the conflict: package only, host group only, or both', () => {
  const packageOnly = describeTeamJoinChoices({ groupPath: 'Freedom', hosts: 0, snippets: 2, packages: ['Freedom'] });
  assert.equal(packageOnly.key, 'teamSync.join.choicesPackageOnly');
  for (const locale of [en, ru]) {
    assert.ok(locale['teamSync.join.choicesPackageOnly'].includes('{packages}'));
    assert.equal(/host group|группу хостов/i.test(locale['teamSync.join.choicesPackageOnly']), false, 'no host group in a package-only hint');
  }
  assert.equal(describeTeamJoinChoices({ groupPath: 'Freedom', hosts: 1, snippets: 2, packages: ['Freedom'] }).key, 'teamSync.join.choicesPackage');
  assert.equal(describeTeamJoinChoices({ groupPath: 'Freedom', hosts: 0, snippets: 2, groupSettings: 1, packages: ['Freedom'] }).key, 'teamSync.join.choicesPackage');
  assert.equal(describeTeamJoinChoices({ groupPath: 'Freedom', hosts: 2, snippets: 0 }).key, 'teamSync.join.choices');
});

test('F1: own group settings the team file does not have make a same-named conflict with its own message', () => {
  const view = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, groupSettings: 2 },
  }));
  assert.ok(view.kind === 'joinConfirm');
  assert.equal(view.conflict.groupSettings, 2);
  assert.deepEqual(view.message, { key: 'teamSync.join.foundSettings', values: { group: 'Freedom', settings: '2' } });
  assertLocalized(view.message);
  assert.equal(describeTeamJoinChoices(view.conflict).key, 'teamSync.join.choices');
});

test('F2: picking the team file\'s own group again needs no "change the shared group?" confirmation', () => {
  // After "Not selected" (or another pick) the team file is still for Freedom.
  assert.equal(planTeamGroupChange({ current: null, next: 'Freedom', joinDisabled: true, teamFileExists: true, teamFileGroupPath: 'Freedom' }), 'commit');
  assert.equal(planTeamGroupChange({ current: 'Other', next: ' Freedom/ ', joinDisabled: false, teamFileExists: true, teamFileGroupPath: 'Freedom' }), 'commit');
  // Another group still asks; unknown team file group: as before.
  assert.equal(planTeamGroupChange({ current: 'Freedom', next: 'Other', joinDisabled: false, teamFileExists: true, teamFileGroupPath: 'Freedom' }), 'confirm');
  assert.equal(planTeamGroupChange({ current: null, next: 'Freedom', joinDisabled: true, teamFileExists: true }), 'confirm');
  assert.equal(planTeamGroupChange({ current: null, next: 'Freedom', joinDisabled: true, teamFileExists: true, teamFileGroupPath: null }), 'confirm');
});

test('G2: what stayed in the previous group after "Switch to group" is named in the result', () => {
  const message = describeTeamSyncRunResult({
    status: 'pulled',
    pushedAfterPull: true,
    leftInPreviousGroup: { groupPath: 'Freedom', hosts: 1, snippets: 0, groups: 2 },
  });
  assert.deepEqual(message, {
    key: 'teamSync.result.leftInPreviousGroup',
    values: { previous: 'Freedom', hosts: '1', snippets: '0', groups: '2' },
    valueLists: { result: [{ key: 'teamSync.result.pulledAndPushed' }] },
  });
  assertLocalized(message);
  assert.deepEqual(describeTeamSyncRunResult({ status: 'pulled' }), { key: 'teamSync.result.pulled' });
});

test('fix5 S6: a push that merged a teammate\'s upload says both directions', () => {
  assert.deepEqual(describeTeamSyncRunResult({ status: 'pushed', mergedTeamChanges: true }), { key: 'teamSync.result.pulledAndPushed' });
  assert.deepEqual(describeTeamSyncRunResult({ status: 'pushed' }), { key: 'teamSync.result.pushed' });
});

test('fix5 S5: team copies changed here make an own-items conflict with its own message (nothing to rename)', () => {
  const view = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, changed: 2 },
  }));
  assert.ok(view.kind === 'joinConfirm');
  assert.equal(view.conflict.changed, 2);
  assert.deepEqual(view.message, { key: 'teamSync.join.changed', values: { group: 'Freedom', count: '2' } });
  assertLocalized(view.message);
  const choices = describeTeamJoinChoices(view.conflict);
  assert.deepEqual(choices, { key: 'teamSync.join.changedChoices', values: { group: 'Freedom' } });
  assertLocalized(choices);
  assert.equal(view.note, undefined);
  // With other own items: the usual message plus a note about the changed copies.
  const mixed = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 1, snippets: 0, changed: 3 },
  }));
  assert.ok(mixed.kind === 'joinConfirm');
  assert.equal(mixed.message.key, 'teamSync.join.found');
  assert.deepEqual(mixed.note, { key: 'teamSync.join.changedAlso', values: { group: 'Freedom', count: '3' } });
  assertLocalized(mixed.note!);
  assert.equal(describeTeamJoinChoices(mixed.conflict).key, 'teamSync.join.choices');
});

test('fix6 R6 (V5-F5): a group the team file is not for names the file\'s group and offers share / keep, no rename advice', () => {
  const view = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Work', hosts: 1, snippets: 0, teamFileGroupPath: 'Freedom' },
  }));
  assert.ok(view.kind === 'joinConfirm');
  assert.equal(view.conflict.teamFileGroupPath, 'Freedom');
  assert.deepEqual(view.message, {
    key: 'teamSync.join.otherGroup',
    values: { group: 'Work', teamGroup: 'Freedom', hosts: '1', snippets: '0', settings: '0' },
  });
  assertLocalized(view.message);
  assert.doesNotMatch(view.message.key, /^teamSync\.join\.found/);
  const choices = describeTeamJoinChoices(view.conflict);
  assert.deepEqual(choices, { key: 'teamSync.join.otherGroupChoices', values: { group: 'Work', teamGroup: 'Freedom' } });
  assertLocalized(choices);
  for (const locale of [en, ru]) {
    assert.ok(!/_mine/.test(locale['teamSync.join.otherGroupChoices']), 'no rename-first hint');
    assert.ok(locale['teamSync.join.otherGroup'].includes('{teamGroup}'));
  }
});

test('fix6 R1/R6: only copies or settings changed here: the "changed" text lists every collection, and the choices offer "Take the team version"', () => {
  const view = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: {
      groupPath: 'Freedom', hosts: 0, snippets: 0, changed: 4,
      changedItems: { identities: 1, keys: 1, scripts: 1, groupSettings: 1, bogus: 3 },
    },
  }));
  assert.ok(view.kind === 'joinConfirm');
  assert.deepEqual(view.message, {
    key: 'teamSync.join.changedList',
    values: { group: 'Freedom' },
    valueLists: { items: [
      { key: 'teamSync.kind.scripts', values: { count: '1' } },
      { key: 'teamSync.kind.identities', values: { count: '1' } },
      { key: 'teamSync.kind.keys', values: { count: '1' } },
      { key: 'teamSync.kind.groupSettings', values: { count: '1' } },
    ] },
  });
  assertLocalized(view.message);
  for (const item of view.message.valueLists!.items) assertLocalized(item);
  assert.equal(describeTeamJoinChoices(view.conflict).key, 'teamSync.join.changedChoices');
  for (const locale of [en, ru]) assert.ok(locale['teamSync.join.changedChoices'].includes(locale['teamSync.join.takeTeam']));
  // Changed group settings alone are "changed" too, not "your own group settings" (no rename advice).
  const settings = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, changed: 1, changedItems: { groupSettings: 1 } },
  }));
  assert.ok(settings.kind === 'joinConfirm');
  assert.equal(settings.message.key, 'teamSync.join.changedList');
  assert.equal(describeTeamJoinChoices(settings.conflict).key, 'teamSync.join.changedChoices');
  // With new own items too: the usual message, the changes as a listed note.
  const mixed = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Freedom', hosts: 1, snippets: 0, changed: 1, changedItems: { keys: 1 } },
  }));
  assert.ok(mixed.kind === 'joinConfirm');
  assert.equal(mixed.message.key, 'teamSync.join.found');
  assert.deepEqual(mixed.note, { key: 'teamSync.join.changedAlsoList', values: { group: 'Freedom' }, valueLists: { items: [{ key: 'teamSync.kind.keys', values: { count: '1' } }] } });
  assertLocalized(mixed.note!);
});

test('fix6 R6: the header says "shared" only once something is agreed or confirmed for the group', () => {
  const base = { securityState: 'UNLOCKED', providerName: 'S3', groupPath: 'Freedom', groupMissing: false, questionPending: false };
  assert.deepEqual(describeTeamSyncHeader({ ...base, shared: true }), { key: 'teamSync.header.sharing', values: { group: 'Freedom', provider: 'S3' } });
  assert.deepEqual(describeTeamSyncHeader({ ...base, shared: false }), { key: 'teamSync.header.notShared', values: { group: 'Freedom', provider: 'S3' } });
  assert.deepEqual(describeTeamSyncHeader({ ...base, shared: false, questionPending: true }), { key: 'teamSync.header.needsAnswer', values: { group: 'Freedom', provider: 'S3' } });
  assert.equal(describeTeamSyncHeader({ ...base, shared: true, groupMissing: true }).key, 'teamSync.header.groupMissing');
  assert.equal(describeTeamSyncHeader({ ...base, shared: false, groupPath: null }).key, 'teamSync.header.noGroup');
  assert.equal(describeTeamSyncHeader({ ...base, shared: false, providerName: null }).key, 'teamSync.header.noProvider');
  assert.equal(describeTeamSyncHeader({ ...base, shared: false, securityState: 'NO_KEY' }).key, 'teamSync.header.noKey');
  assert.equal(describeTeamSyncHeader({ ...base, shared: false, securityState: 'LOCKED' }).key, 'teamSync.header.locked');
  for (const key of ['teamSync.header.notShared', 'teamSync.header.needsAnswer', 'teamSync.group.selectedToast']) {
    assertLocalized({ key });
    assert.doesNotMatch(ru[key], /общая ·|теперь общая/);
    assert.doesNotMatch(en[key], /^Sharing|is now shared/);
  }
});

test('fix7 R6-DEADEND: "Change the team group?" is asked whenever a team file was seen (its group is known), and says what happens: a question first, the file is replaced only after "Share"', () => {
  assert.equal(planTeamGroupChange({ current: null, next: 'Work', joinDisabled: false, teamFileExists: false, teamFileGroupPath: 'Freedom' }), 'confirm');
  assert.equal(planTeamGroupChange({ current: 'Freedom', next: 'Work', joinDisabled: false, teamFileExists: false, teamFileGroupPath: 'Freedom' }), 'confirm');
  assert.equal(planTeamGroupChange({ current: null, next: 'Freedom', joinDisabled: false, teamFileExists: false, teamFileGroupPath: 'Freedom' }), 'commit');
  assert.equal(planTeamGroupChange({ current: null, next: 'Work', joinDisabled: false, teamFileExists: false, teamFileGroupPath: null }), 'commit');
  const known = describeTeamGroupChangeConfirm({ next: 'Work', teamFileGroupPath: 'Freedom' });
  assert.deepEqual(known, { key: 'teamSync.group.changeConfirm.messageGroup', values: { next: 'Work', teamGroup: 'Freedom' } });
  const unknown = describeTeamGroupChangeConfirm({ next: 'Work', teamFileGroupPath: null });
  assert.deepEqual(unknown, { key: 'teamSync.group.changeConfirm.message', values: { next: 'Work' } });
  for (const message of [known, unknown]) assertLocalized(message);
  for (const locale of [en, ru]) {
    // It names the question's answers with the buttons' words; nothing is replaced before "Share".
    const text = locale['teamSync.group.changeConfirm.messageGroup'];
    assert.ok(text.includes(locale['teamSync.join.shareGroup'].replace('{group}', '{next}')), text);
    assert.ok(text.includes(locale['teamSync.join.keepTeamGroup']), text);
    assert.ok(locale['teamSync.group.changeConfirm.message'].includes(locale['teamSync.join.shareGroup'].replace('{group}', '{next}')));
  }
  // An empty picked group gets the R6 question as well.
  const empty = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Lab', hosts: 0, snippets: 0, teamFileGroupPath: 'Freedom' },
  }));
  assert.ok(empty.kind === 'joinConfirm');
  assert.equal(isTeamOtherGroupConflict(empty.conflict), true);
  assert.equal(empty.message.key, 'teamSync.join.otherGroup');
  assert.deepEqual(describeTeamJoinChoices(empty.conflict), { key: 'teamSync.join.otherGroupChoices', values: { group: 'Lab', teamGroup: 'Freedom' } });
});

test('fix7 R5B: own items that differ from the team version are described neutrally; when the base never had some of them, the rename hint stays', () => {
  const view = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Ops', hosts: 0, snippets: 0, changed: 1, changedItems: { groupSettings: 1 }, changedNotInBase: 1 },
  }));
  assert.ok(view.kind === 'joinConfirm');
  assert.equal(view.conflict.changedNotInBase, 1);
  assert.equal(view.message.key, 'teamSync.join.changedList');
  const choices = describeTeamJoinChoices(view.conflict);
  assert.deepEqual(choices, { key: 'teamSync.join.changedChoicesRename', values: { group: 'Ops', suggestion: 'Ops_mine' } });
  assertLocalized(choices);
  for (const locale of [en, ru]) {
    for (const key of ['teamSync.join.changed', 'teamSync.join.changedList', 'teamSync.join.changedAlso', 'teamSync.join.changedAlsoList']) {
      assert.doesNotMatch(locale[key], /Not selected|Не выбрана|restore|восстановлен|changed while|изменены, пока|were changed on|изменены данные/i, `${key}: ${locale[key]}`);
    }
    assert.ok(locale['teamSync.join.changedChoicesRename'].includes('{suggestion}'));
    assert.ok(locale['teamSync.join.changedChoicesRename'].includes(locale['teamSync.join.takeTeam']));
    assert.ok(locale['teamSync.join.changedChoicesRename'].includes(locale['teamSync.join.merge']));
  }
  assert.match(ru['teamSync.join.changedList'], /отличаются от версии команды/);
  assert.match(en['teamSync.join.changedList'], /differ from the team's version/);
  // Every changed item was in the base (changed here): no rename hint.
  const based = describeTeamSyncError(Object.assign(skipped('joinNeedsConfirmation'), {
    joinConflict: { groupPath: 'Ops', hosts: 0, snippets: 0, changed: 1, changedItems: { groupSettings: 1 } },
  }));
  assert.ok(based.kind === 'joinConfirm');
  assert.equal(describeTeamJoinChoices(based.conflict).key, 'teamSync.join.changedChoices');
});

test('UI-8: Clowder server error codes (project_key_missing, busy) map to localized messages instead of raw codes', () => {
  for (const code of ['project_key_missing', 'busy']) {
    const view = describeTeamSyncError(new Error(`Clowder server: ${code}`));
    assert.equal(view.kind, 'other');
    assert.equal(view.message.key, `clowderServer.error.${code}`);
    assertLocalized(view.message);
  }
});
