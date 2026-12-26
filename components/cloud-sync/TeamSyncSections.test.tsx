import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';

import { describeTeamSyncError } from '../../application/state/teamSyncView.ts';
import { TeamSyncScopeMismatchError } from '../../domain/teamSync.ts';
import {
  formatTeamMessage,
  TeamGroupPicker,
  TeamKeyCard,
  TeamOutOfScopeList,
  TeamSyncStatusCard,
  type TeamSyncStatusCardProps,
} from './TeamSyncSections.tsx';

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}(${Object.entries(values).map(([name, value]) => `${name}=${value}`).join(',')})` : key;

const statusProps = (overrides: Partial<TeamSyncStatusCardProps> = {}): TeamSyncStatusCardProps => ({
  t,
  providerName: 'S3',
  groupPath: 'Freedom',
  groupMissing: false,
  disabledReason: null,
  running: false,
  onSyncNow: () => {},
  runError: null,
  lastResult: null,
  managerError: null,
  onSwitchGroup: () => {},
  ...overrides,
});

test('a group mismatch offers switching to the team file group', () => {
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard
      {...statusProps({
        runError: describeTeamSyncError(new TeamSyncScopeMismatchError('Freedom', 'Freedom VPN')),
      })}
    />,
  );
  assert.ok(markup.includes('teamSync.error.mismatch(local=Freedom,remote=Freedom VPN)'));
  assert.ok(markup.includes('teamSync.status.switchGroup(group=Freedom VPN)'));
});

test('sync now is disabled with the reason when no cloud is connected', () => {
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ providerName: null, disabledReason: 'NEED_PROVIDER' })} />,
  );
  assert.ok(markup.includes('NEED_PROVIDER'));
  assert.ok(markup.includes('cloudSync.provider.notConnected'));
  assert.match(markup, /<button[^>]*disabled=""[^>]*>.*teamSync\.status\.syncNow/s);
});

test('a configured group that no longer exists is flagged', () => {
  const markup = renderToStaticMarkup(
    <TeamGroupPicker
      t={t}
      groupPath="Freedom"
      groupPaths={['Freedom VPN', 'Home']}
      groupMissing
      references={[]}
      onChange={() => {}}
    />,
  );
  assert.ok(markup.includes('teamSync.group.missing(group=Freedom)'));
  assert.ok(markup.includes('teamSync.group.stopHint'));
});

test('out-of-scope references are listed and capped', () => {
  const references = Array.from({ length: 10 }, (_, index) => ({
    kind: 'jumpHost' as const,
    sourceType: 'host' as const,
    sourceId: `h${index}`,
    sourceLabel: `web-${index}`,
    targetHostId: 'j1',
    targetLabel: 'bastion',
    missing: false,
  }));
  const markup = renderToStaticMarkup(<TeamOutOfScopeList t={t} references={references} />);
  assert.ok(markup.includes('teamSync.outOfScope.jumpHost(source=web-0,target=bastion)'));
  assert.equal(markup.includes('source=web-9'), false);
  assert.ok(markup.includes('teamSync.outOfScope.more(count=2)'));
});

test('DS-4: a join that needs confirmation explains the choice and offers "Merge into team"', () => {
  const runError = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 2, snippets: 0 },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ groupPath: null, runError, onMergeIntoTeam: () => {} })} />,
  );
  assert.ok(markup.includes('teamSync.join.found(group=Freedom,hosts=2,snippets=0)'));
  assert.ok(markup.includes('teamSync.join.choices(group=Freedom)'));
  assert.match(markup, /<button[^>]*>teamSync\.join\.merge<\/button>/);
  const disabled = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ groupPath: null, runError, onMergeIntoTeam: () => {}, actionsDisabled: true })} />,
  );
  assert.match(disabled, /<button[^>]*disabled=""[^>]*>teamSync\.join\.merge<\/button>/);
});

test('DS-6: a shrink-blocked push shows the finding and a "send anyway" button', () => {
  const runError = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncShrinkBlockedError',
    finding: { suspicious: true, reason: 'bulk-shrink', entityType: 'hosts', baseCount: 5, outgoingCount: 2, lost: 3 },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError, onConfirmShrink: () => {} })} />,
  );
  assert.ok(markup.includes('teamSync.error.shrinkBlocked(lost=3,baseCount=5,entity=sync.entityType.hosts)'));
  assert.match(markup, /<button[^>]*>teamSync\.error\.shrinkConfirm<\/button>/);
  assert.equal(
    formatTeamMessage(t, { key: 'k', values: { a: '1' }, valueKeys: { b: 'x.y' } }),
    'k(a=1,b=x.y)',
  );
});

test('DS-3: after "Not selected" the picker offers "Join from team file" instead of the join hint', () => {
  const markup = renderToStaticMarkup(
    <TeamGroupPicker
      t={t}
      groupPath={null}
      groupPaths={['Freedom']}
      groupMissing={false}
      references={[]}
      onChange={() => {}}
      joinDisabled
      onJoin={() => {}}
    />,
  );
  assert.ok(markup.includes('teamSync.group.optedOut'));
  assert.match(markup, /<button[^>]*>teamSync\.group\.joinButton<\/button>/);
  assert.equal(markup.includes('teamSync.group.joinHint'), false);
  const joining = renderToStaticMarkup(
    <TeamGroupPicker t={t} groupPath={null} groupPaths={[]} groupMissing={false} references={[]} onChange={() => {}} />,
  );
  assert.ok(joining.includes('teamSync.group.joinHint'));
  assert.equal(joining.includes('teamSync.group.joinButton'), false);
});

test('DS-7: "Sync now" and "Change key" stay disabled while the vault loads', () => {
  const card = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ disabledReason: 'VAULT_LOADING' })} />,
  );
  assert.ok(card.includes('VAULT_LOADING'));
  assert.match(card, /<button[^>]*disabled=""[^>]*>.*teamSync\.status\.syncNow/s);
  const key = renderToStaticMarkup(
    <TeamKeyCard t={t} securityState="UNLOCKED" onUnlock={() => {}} onChangeKey={() => {}} changeDisabled />,
  );
  assert.match(key, /<button[^>]*disabled=""[^>]*>.*cloudSync\.changeKey/s);
});


test('N1/N6: copies outside the group offer "Take team copies", "Keep mine private" and "Don\'t join"', () => {
  const runError = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, copyHosts: 2 },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard
      {...statusProps({
        groupPath: null,
        runError,
        onMergeIntoTeam: () => {},
        onResolveCopies: () => {},
        onDeclineJoin: () => {},
      })}
    />,
  );
  assert.ok(markup.includes('teamSync.join.copies(group=Freedom,count=2)'));
  assert.ok(markup.includes('teamSync.join.copiesChoices(group=Freedom)'));
  assert.match(markup, /<button[^>]*>teamSync\.join\.takeCopies<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.keepPrivate<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.decline<\/button>/);
  assert.equal(markup.includes('teamSync.join.merge'), false, 'no same-named group to merge');
});

test('N6: a same-named group conflict while joining also offers "Don\'t join"', () => {
  const runError = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 2, snippets: 0, copyHosts: 1 },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard
      {...statusProps({ groupPath: null, runError, onMergeIntoTeam: () => {}, onDeclineJoin: () => {} })}
    />,
  );
  assert.match(markup, /<button[^>]*>teamSync\.join\.merge<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.decline<\/button>/);
  assert.ok(markup.includes('teamSync.join.copiesAlso(group=Freedom,count=1)'));
  // Not joining (copies found while sharing): no "Don't join".
  const sharing = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'copiesNeedConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, copyHosts: 1 },
  }));
  const sharingMarkup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError: sharing, onResolveCopies: () => {}, onDeclineJoin: () => {} })} />,
  );
  assert.equal(sharingMarkup.includes('teamSync.join.decline'), false);
  assert.match(sharingMarkup, /<button[^>]*>teamSync\.join\.keepPrivate<\/button>/);
});

test('N6: the Team tab routes "Not selected" through the change plan and wires "Don\'t join" to the opt-out', () => {
  const source = readFileSync(new URL('./TeamSyncSettings.tsx', import.meta.url), 'utf8');
  // fix4 (F2): the plan also gets the team file's group.
  assert.match(source, /planTeamGroupChange\(\{\s*current: groupPath,\s*next: normalized,\s*joinDisabled,\s*teamFileExists,/);
  assert.match(source, /const declineJoin = useCallback\(\(\) => \{\s*commitGroupChange\(null\);/);
  assert.match(source, /onDeclineJoin=\{declineJoin\}/);
  assert.match(source, /onResolveCopies=\{resolveTeamCopies\}/);
});


test('N3/N5: the join prompt names a same-named snippet package with a valid new name and offers merge / don\'t join', () => {
  const runError = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 1, packages: ['Freedom'] },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError, onMergeIntoTeam: () => {}, onDeclineJoin: () => {} })} />,
  );
  assert.ok(markup.includes('teamSync.join.foundPackage(group=Freedom,hosts=0,snippets=1,packages=Freedom)'));
  // fix4 (N3T): only the package conflicts: the hint names only the package.
  assert.ok(markup.includes('teamSync.join.choicesPackageOnly(group=Freedom,packages=Freedom,suggestion=Freedom_mine)'));
  assert.match(markup, /<button[^>]*>teamSync\.join\.merge<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.decline<\/button>/);
});

test('N7: message lists are formatted item by item', () => {
  assert.equal(
    formatTeamMessage(t, {
      key: 'k',
      valueLists: { items: [{ key: 'a', values: { label: 'x' } }, { key: 'more', values: { count: '2' } }] },
    }),
    'k(items=a(label=x), more(count=2))',
  );
});

test('N5: "Merge into team" tells the round the merge was confirmed; picking a group checks it; "Switch to group" moves the record', () => {
  const source = readFileSync(new URL('./TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(source, /handleSyncNow\(\{ teamMerge: \{ groupPath: group \} \}\)/);
  assert.match(source, /const pickGroup = useCallback\(\(next: string\) => \{\s*if \(commitGroupChange\(next\) && syncDisabledReason === null\) void handleSyncNow\(\);/);
  assert.match(source, /if \(normalized\) pickGroup\(normalized\);/);
  assert.match(source, /if \(next\) pickGroup\(next\);/);
  assert.match(source, /commitGroupChange\(remote, t\('teamSync\.status\.switchedToast', \{ group: remote \}\), switchToTeamFileGroup\)/);
  assert.match(source, /describeTeamUnreadableCredentials\(listTeamUnreadableCredentials\(payload\)\)/);
});

test('F1: own group settings the team file does not have offer the same-named choices (merge / rename / don\'t join)', () => {
  const runError = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, groupSettings: 1 },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError, onMergeIntoTeam: () => {}, onResolveCopies: () => {}, onDeclineJoin: () => {} })} />,
  );
  assert.ok(markup.includes('teamSync.join.foundSettings(group=Freedom,settings=1)'));
  assert.ok(markup.includes('teamSync.join.choices(group=Freedom)'));
  assert.match(markup, /<button[^>]*>teamSync\.join\.merge<\/button>/);
  assert.doesNotMatch(markup, /teamSync\.join\.takeCopies/);
});

test('F2: the group picker is told which group the team file is for (picking it again needs no confirmation)', () => {
  const source = readFileSync(new URL('./TeamSyncSettings.tsx', import.meta.url), 'utf8');
  // fix7 (adapted: the R6 question names the team file's group too; fix live-2: also the stored question of an automatic round).
  assert.match(source, /const knownTeamFileGroupPath = shownError\?\.kind === 'mismatch'\s*\? shownError\.remoteGroupPath\s*: \(shownError\?\.kind === 'joinConfirm' && shownError\.conflict\.teamFileGroupPath\) \|\| teamFileGroupPath;/);
  assert.match(source, /planTeamGroupChange\(\{[\s\S]*?teamFileGroupPath: knownTeamFileGroupPath,[\s\S]*?\}\)/);
  const hook = readFileSync(new URL('../../application/state/useTeamSync.ts', import.meta.url), 'utf8');
  assert.match(hook, /setTeamFileGroupPath\(readTeamGroupPathFromPayload\(base\)\)/);
});

test('fix5 S5: team copies changed here offer "Merge into team" and "Don\'t join", without rename advice', () => {
  const runError = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, changed: 1 },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError, onMergeIntoTeam: () => {}, onResolveCopies: () => {}, onDeclineJoin: () => {} })} />,
  );
  assert.ok(markup.includes('teamSync.join.changed(group=Freedom,count=1)'));
  assert.ok(markup.includes('teamSync.join.changedChoices(group=Freedom)'));
  assert.doesNotMatch(markup, /teamSync\.join\.choices\(/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.merge<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.decline<\/button>/);
  assert.doesNotMatch(markup, /teamSync\.join\.takeCopies/);
});

test('fix5 S6: "Switch to group" runs the round right away (like a picked group); the backups panel names team restore points', () => {
  const source = readFileSync(new URL('./TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(source, /const switchToRemoteGroup = useCallback\(\(remote: string\) => \{\s*if \(commitGroupChange\(remote, t\('teamSync\.status\.switchedToast', \{ group: remote \}\), switchToTeamFileGroup\)\s*&& syncDisabledReason === null\) \{\s*void handleSyncNow\(\);/);
  const panel = readFileSync(new URL('./CloudSyncLocalBackupsPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /\{t\('cloudSync\.localBackups\.desc'\)\}[\s\S]{0,200}\{t\('teamSync\.backup\.panelNote'\)\}/);
});

test('fix6 R2/R6: only changed copies offer "Take the team version"; a group the team file is not for offers share / keep instead of rename or merge', () => {
  const taken: string[] = [];
  const changed = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError',
    reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Freedom', hosts: 0, snippets: 0, changed: 2, changedItems: { identities: 1, keys: 1 } },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({
      runError: changed, onMergeIntoTeam: () => {}, onDeclineJoin: () => {}, onTakeTeamVersion: (group) => taken.push(group),
    })} />,
  );
  assert.ok(markup.includes('teamSync.join.changedList(group=Freedom,items=teamSync.kind.identities(count=1), teamSync.kind.keys(count=1))'));
  assert.match(markup, /<button[^>]*>teamSync\.join\.merge<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.takeTeam<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.decline<\/button>/);
  // New own hosts: no "take the team version" (there is no team version of them).
  const found = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError', reason: 'joinNeedsConfirmation', joinConflict: { groupPath: 'Freedom', hosts: 1, snippets: 0 },
  }));
  assert.doesNotMatch(renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError: found, onMergeIntoTeam: () => {}, onTakeTeamVersion: () => {} })} />,
  ), /teamSync\.join\.takeTeam/);
  // Another group's team file.
  const other = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError', reason: 'joinNeedsConfirmation', joinConflict: { groupPath: 'Work', hosts: 1, snippets: 0, teamFileGroupPath: 'Freedom' },
  }));
  // fix8 (adapted): the share answer is its own handler (onShareGroup), never "Merge into team".
  const otherMarkup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError: other, onMergeIntoTeam: () => {}, onDeclineJoin: () => {}, onKeepTeamGroup: () => {}, onShareGroup: () => {} })} />,
  );
  assert.ok(otherMarkup.includes('teamSync.join.otherGroup(group=Work,teamGroup=Freedom,hosts=1,snippets=0,settings=0)'));
  assert.match(otherMarkup, /<button[^>]*>teamSync\.join\.shareGroup\(group=Work\)<\/button>/);
  assert.match(otherMarkup, /<button[^>]*>teamSync\.join\.keepTeamGroup\(teamGroup=Freedom\)<\/button>/);
  assert.doesNotMatch(otherMarkup, /teamSync\.join\.(choices|merge|found)/);
});

test('fix6 R2/R4/R6: the Team tab wires "Take the team version" (also into a follow-up copies answer), "Keep X shared" and the header; a restore voids the team agreement first and says so', () => {
  const source = readFileSync(new URL('./TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(source, /void handleSyncNow\(\{ teamTake: \{ groupPath: group \} \}\)/);
  assert.match(source, /teamCopies: \{ groupPath: group, choice \},\s*\.\.\.\(taken \? \{ teamTake: \{ groupPath: group \} \} : \{\}\)/);
  assert.match(source, /onTakeTeamVersion=\{takeTeamVersion\}/);
  assert.match(source, /onKeepTeamGroup=\{keepTeamFileGroup\}/);
  assert.match(source, /describeTeamSyncHeader\(\{[\s\S]{0,300}shared: groupShared,[\s\S]{0,100}questionPending: shownError\?\.kind === 'joinConfirm'/); // fix live-2: the question shown
  const panel = readFileSync(new URL('./CloudSyncLocalBackupsPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /const detail = await readBackup\(backupId\);[\s\S]{0,400}await withTeamSyncRestoreGuard\(\(\) => Promise\.resolve\(onApplyPayload\(detail\.payload\)\)\);/);
  // A8: the note names every project the restore resets (components/clowderProjectWording.test.tsx), Freedom among them.
  assert.match(panel, /\{t\('cloudSync\.localBackups\.restoreConfirmDesc'\)\}[\s\S]{0,300}<ProjectsRestoreNote \/>/);
  const settings = readFileSync(new URL('../CloudSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(settings, /await withTeamSyncRestoreGuard\(\(\) => Promise\.resolve\(onApplyPayload\(historyPreview\.payload,\s*collectAiSessionsForSync\(\) \?\? \[\]\)\)\);/);
});

test('fix7 R6-DEADEND / R5B: an empty picked group gets the share / keep answers; "Change the team group?" is asked whenever the team file\'s group is known and names what happens; never-in-base changes keep the rename hint', () => {
  const empty = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError', reason: 'joinNeedsConfirmation', joinConflict: { groupPath: 'Lab', hosts: 0, snippets: 0, teamFileGroupPath: 'Freedom' },
  }));
  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError: empty, onMergeIntoTeam: () => {}, onDeclineJoin: () => {}, onKeepTeamGroup: () => {}, onShareGroup: () => {} })} />,
  );
  assert.ok(markup.includes('teamSync.join.otherGroup(group=Lab,teamGroup=Freedom,hosts=0,snippets=0,settings=0)'));
  assert.match(markup, /<button[^>]*>teamSync\.join\.shareGroup\(group=Lab\)<\/button>/);
  assert.match(markup, /<button[^>]*>teamSync\.join\.keepTeamGroup\(teamGroup=Freedom\)<\/button>/);
  assert.doesNotMatch(markup, /teamSync\.join\.(copies|found)/);
  const renamed = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError', reason: 'joinNeedsConfirmation',
    joinConflict: { groupPath: 'Ops', hosts: 0, snippets: 0, changed: 1, changedItems: { groupSettings: 1 }, changedNotInBase: 1 },
  }));
  const renamedMarkup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError: renamed, onMergeIntoTeam: () => {}, onTakeTeamVersion: () => {} })} />,
  );
  assert.ok(renamedMarkup.includes('teamSync.join.changedChoicesRename(group=Ops,suggestion=Ops_mine)'));
  assert.match(renamedMarkup, /<button[^>]*>teamSync\.join\.takeTeam<\/button>/);
  const source = readFileSync(new URL('./TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(source, /: \(shownError\?\.kind === 'joinConfirm' && shownError\.conflict\.teamFileGroupPath\) \|\| teamFileGroupPath;/); // fix live-2
  assert.match(source, /teamFileGroupPath: knownTeamFileGroupPath,\s*\}\);/);
  assert.match(source, /formatTeamMessage\(t, describeTeamGroupChangeConfirm\(\{\s*next: pendingGroupChange\.next,\s*teamFileGroupPath: knownTeamFileGroupPath,\s*\}\)\)/);
});

/** The element tree of a card, with TeamJoinChoices expanded (no DOM: buttons are found by their label). */
function findButtons(node: unknown, label: RegExp, out: Array<{ onClick: () => void }> = []): Array<{ onClick: () => void }> {
  if (Array.isArray(node)) {
    for (const child of node) findButtons(child, label, out);
    return out;
  }
  if (!React.isValidElement(node)) return out;
  const element = node as React.ReactElement<{ children?: unknown; onClick?: () => void }>;
  if (typeof element.type === 'function' && element.type.name === 'TeamJoinChoices') {
    return findButtons((element.type as (props: unknown) => unknown)(element.props), label, out);
  }
  const text = renderToStaticMarkup(<>{element.props.children as React.ReactNode}</>);
  if (element.props.onClick && label.test(text)) out.push({ onClick: element.props.onClick });
  return findButtons(element.props.children, label, out);
}

test('fix8 V7-A1/V7-A4: "Share X" sends the explicit replace answer naming the team file\'s group (never "Merge into team"); "Send anyway" re-runs the kept answer', () => {
  const other = describeTeamSyncError(Object.assign(new Error('x'), {
    name: 'TeamSyncSkippedError', reason: 'joinNeedsConfirmation', joinConflict: { groupPath: 'Work', hosts: 1, snippets: 0, teamFileGroupPath: 'Freedom' },
  }));
  const merged: string[] = [];
  const shared: string[] = [];
  const card = TeamSyncStatusCard(statusProps({
    runError: other,
    onMergeIntoTeam: (group) => merged.push(group),
    onShareGroup: (group, replaces) => shared.push(`${group}<-${replaces}`),
    onKeepTeamGroup: () => {},
  }));
  const buttons = findButtons(card, /teamSync\.join\.shareGroup\(group=Work\)/);
  assert.equal(buttons.length, 1);
  buttons[0].onClick();
  assert.deepEqual(shared, ['Work<-Freedom']);
  assert.deepEqual(merged, [], '"Merge into team" is never the R6 answer');
  // Without a share handler there is no share button (the merge handler is not used for it).
  assert.doesNotMatch(renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError: other, onMergeIntoTeam: () => {}, onKeepTeamGroup: () => {} })} />,
  ), /teamSync\.join\.shareGroup/);
  const source = readFileSync(new URL('./TeamSyncSettings.tsx', import.meta.url), 'utf8');
  assert.match(source, /onShareGroup=\{shareGroup\}/);
  assert.match(source, /const shareGroup = useCallback\(\(group: string, replacesGroupPath: string\) => \{\s*void handleSyncNow\(\{ teamReplace: \{ groupPath: group, replacesGroupPath \} \}\);/);
  // V7-A4: every run remembers its replace answer; "Send anyway" re-runs it with the override.
  assert.match(source, /if \(runningRef\.current \|\| !vaultReady\) return;\s*lastTeamReplaceRef\.current = options\?\.teamReplace \?\? null;/);
  assert.match(source, /const teamReplace = lastTeamReplaceRef\.current;\s*void handleSyncNow\(\{ overrideShrink: true, \.\.\.\(teamReplace \? \{ teamReplace \} : \{\}\) \}\);/);
  assert.match(source, /onConfirmShrink=\{confirmShrink\}/);
  const hook = readFileSync(new URL('../../application/state/useTeamSync.ts', import.meta.url), 'utf8');
  assert.match(hook, /\.\.\.\(options\?\.teamReplace \? \{ teamReplace: options\.teamReplace \} : \{\}\),/);
});

test('linux safeStorage failure maps to Linux Secret Service guidance and offers Retry button', () => {
  const err = Object.assign(
    new Error("Error invoking remote method 'netcatty:vaultBackups:create': VaultBackupEncryptionUnavailableError: Secure storage is unavailable on this platform."),
    { name: 'ProtectiveBackupUnavailableError' },
  );
  const runError = describeTeamSyncError(err, { isLinux: true });
  assert.equal(runError.kind, 'other');
  assert.equal(runError.message.key, 'cloudSync.localBackups.protectiveBackupFailedLinux');

  let retried = 0;
  const card = TeamSyncStatusCard(statusProps({
    runError,
    onSyncNow: () => { retried += 1; },
  }));
  const retryButtons = findButtons(card, /teamSync\.status\.retry/);
  assert.equal(retryButtons.length, 1);
  retryButtons[0].onClick();
  assert.equal(retried, 1);

  const markup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ runError })} />,
  );
  assert.ok(markup.includes('cloudSync.localBackups.protectiveBackupFailedLinux'));
  assert.ok(markup.includes('teamSync.status.retry'));
  assert.ok(markup.includes('[overflow-wrap:anywhere]'));
  assert.ok(markup.includes('whitespace-normal'));

  const managerErrMarkup = renderToStaticMarkup(
    <TeamSyncStatusCard {...statusProps({ managerError: 'Network timeout' })} />,
  );
  assert.ok(managerErrMarkup.includes('teamSync.status.lastError(message=Network timeout)'));
  assert.ok(managerErrMarkup.includes('teamSync.status.retry'));
});
