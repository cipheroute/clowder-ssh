import test from 'node:test';
import assert from 'node:assert/strict';

import type { TeamSyncLocalData } from '../../../domain/teamSync';
import { personalVaultLocalHash } from './useProjectsAutoSync';

function baseLocalData(overrides: Partial<TeamSyncLocalData> = {}): TeamSyncLocalData {
  return {
    hosts: [],
    keys: [],
    identities: [],
    proxyProfiles: [],
    snippets: [],
    customGroups: [],
    snippetPackages: [],
    groupConfigs: [],
    notes: [],
    noteGroups: [],
    portForwardingRules: [],
    knownHosts: [],
    sftpBookmarks: [],
    ...overrides,
  };
}

test('P2 #1: personalVaultLocalHash reacts to localData.settings?.ai changes when localData.aiRules is undefined', () => {
  const initial = baseLocalData({
    settings: {
      ai: {
        commandBlocklist: ['rm -rf /'],
        quickMessages: [{ id: 'q1', title: 'Status', prompt: 'Check status' }],
        hostPermissions: [{ hostId: 'h1', mode: 'ask' }],
      },
    },
  });
  const identical = baseLocalData({
    settings: {
      ai: {
        commandBlocklist: ['rm -rf /'],
        quickMessages: [{ id: 'q1', title: 'Status', prompt: 'Check status' }],
        hostPermissions: [{ hostId: 'h1', mode: 'ask' }],
      },
    },
  });
  const editedBlocklist = baseLocalData({
    settings: {
      ai: {
        commandBlocklist: ['rm -rf /', 'mkfs'],
        quickMessages: [{ id: 'q1', title: 'Status', prompt: 'Check status' }],
        hostPermissions: [{ hostId: 'h1', mode: 'ask' }],
      },
    },
  });
  const emptyAi = baseLocalData();

  assert.equal(personalVaultLocalHash(initial), personalVaultLocalHash(identical));
  assert.notEqual(
    personalVaultLocalHash(initial),
    personalVaultLocalHash(editedBlocklist),
    'editing AI safety rules in localData.settings.ai must change personalVaultLocalHash',
  );
  assert.notEqual(
    personalVaultLocalHash(initial),
    personalVaultLocalHash(emptyAi),
    'presence of localData.settings.ai must differ from null aiRules',
  );
});

test('P2 #1: personalVaultLocalHash prefers explicit localData.aiRules over settings.ai when set', () => {
  const withExplicitA = baseLocalData({
    aiRules: { commandBlocklist: ['shutdown'] },
    settings: { ai: { commandBlocklist: ['rm -rf /'] } },
  });
  const withExplicitB = baseLocalData({
    aiRules: { commandBlocklist: ['reboot'] },
    settings: { ai: { commandBlocklist: ['rm -rf /'] } },
  });
  const withoutSettings = baseLocalData({
    aiRules: { commandBlocklist: ['shutdown'] },
  });

  assert.equal(personalVaultLocalHash(withExplicitA), personalVaultLocalHash(withoutSettings));
  assert.notEqual(personalVaultLocalHash(withExplicitA), personalVaultLocalHash(withExplicitB));
});
