import test from 'node:test';
import assert from 'node:assert/strict';

import {
  areProjectSyncCategoriesEqual,
  canEmitDeletionForCategory,
  canEmitDeletionForEntity,
  categoryForSyncEntityKey,
  compareProjectSyncProviderPriority,
  createNewProjectSyncCategories,
  DEFAULT_NEW_PROJECT_SYNC_CATEGORIES,
  defaultProjectSyncCategories,
  disabledSyncCategories,
  enabledSyncCategories,
  filterDeletionsByEnabledCategories,
  FREEDOM_LEGACY_SYNC_CATEGORIES,
  hasAnyExtendedCategoryEnabled,
  isLegacyCompatCategories,
  isProjectSyncCategoryKey,
  isProjectSyncProviderKind,
  isSyncCategoryEnabled,
  isSyncEntityEnabled,
  isValidProjectSyncCategoriesRecord,
  LEGACY_PROJECT_SYNC_CATEGORIES,
  normalizeProjectSyncCategories,
  PROJECT_AI_RULES_ALLOWED_FIELDS,
  PROJECT_AI_RULES_FORBIDDEN_FIELDS,
  PROJECT_SYNC_CATEGORY_ENTITY_KEYS,
  PROJECT_SYNC_CATEGORY_KEYS,
  PROJECT_SYNC_EXTENDED_CATEGORY_KEYS,
  PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS,
  PROJECT_SYNC_PROVIDER_PRIORITY,
  projectSyncProviderPriorityIndex,
  resolveProjectSyncCategories,
  sanitizeProjectAiRules,
  setProjectSyncCategory,
  usesLegacyBucketPayloadFormat,
  type ProjectSyncCategories,
  type ProjectSyncProviderKind,
} from './projectSyncScope.ts';
import {
  addClowderProject,
  findClowderProjectEntry,
  freedomRegistryEntry,
  listClowderProjectEntries,
  withClowderProjectSyncCategories,
} from './clowderProjects.ts';

test('provider kinds follow UI priority: #1 github_repo, #2 server, #3 bucket', () => {
  assert.deepEqual([...PROJECT_SYNC_PROVIDER_PRIORITY], ['github_repo', 'server', 'bucket']);
  assert.equal(projectSyncProviderPriorityIndex('github_repo'), 0);
  assert.equal(projectSyncProviderPriorityIndex('server'), 1);
  assert.equal(projectSyncProviderPriorityIndex('bucket'), 2);

  const shuffled: ProjectSyncProviderKind[] = ['bucket', 'github_repo', 'server'];
  shuffled.sort(compareProjectSyncProviderPriority);
  assert.deepEqual(shuffled, ['github_repo', 'server', 'bucket']);

  assert.equal(isProjectSyncProviderKind('github_repo'), true);
  assert.equal(isProjectSyncProviderKind('server'), true);
  assert.equal(isProjectSyncProviderKind('bucket'), true);
  assert.equal(isProjectSyncProviderKind('s3'), false);
  assert.equal(isProjectSyncProviderKind(null), false);
});

test('category defaults separate legacy G1 compat from new v2 projects', () => {
  assert.deepEqual(LEGACY_PROJECT_SYNC_CATEGORIES, {
    hosts: true,
    credentials: true,
    snippets: true,
    notes: false,
    portForwarding: false,
    knownHosts: false,
    sftpBookmarks: false,
    aiRules: false,
  });
  assert.deepEqual(FREEDOM_LEGACY_SYNC_CATEGORIES, LEGACY_PROJECT_SYNC_CATEGORIES);

  assert.deepEqual(DEFAULT_NEW_PROJECT_SYNC_CATEGORIES, {
    hosts: true,
    credentials: true,
    snippets: true,
    notes: true,
    portForwarding: true,
    knownHosts: true,
    sftpBookmarks: true,
    aiRules: true,
  });

  assert.deepEqual(defaultProjectSyncCategories('legacy'), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(defaultProjectSyncCategories('new'), DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);
  assert.equal(PROJECT_SYNC_CATEGORY_KEYS.length, 8);
  assert.equal(PROJECT_SYNC_OPTIONAL_CATEGORY_KEYS.length, 7);
  assert.equal(PROJECT_SYNC_EXTENDED_CATEGORY_KEYS.length, 5);
  assert.equal(isProjectSyncCategoryKey('aiRules'), true);
  assert.equal(isProjectSyncCategoryKey('providers'), false);
});

test('normalization enforces hosts=true and preserves G1 Freedom / legacy bucket behavior', () => {
  // Hosts can never be disabled.
  const forced = normalizeProjectSyncCategories({ hosts: false, notes: true }, 'legacy');
  assert.equal(forced.hosts, true);
  assert.equal(forced.notes, true);
  assert.equal(forced.aiRules, false);

  // Untrusted inputs safely fall back to legacy defaults.
  assert.deepEqual(normalizeProjectSyncCategories(undefined), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(normalizeProjectSyncCategories(null), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(normalizeProjectSyncCategories('bad'), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(normalizeProjectSyncCategories([]), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(
    normalizeProjectSyncCategories({ notes: 'yes', aiRules: 1, credentials: false }),
    { ...LEGACY_PROJECT_SYNC_CATEGORIES, credentials: false },
  );

  // New project creation defaults all categories on, with optional overrides.
  const created = createNewProjectSyncCategories({ aiRules: false, hosts: false });
  assert.equal(created.hosts, true);
  assert.equal(created.notes, true);
  assert.equal(created.aiRules, false);

  // resolveProjectSyncCategories: Freedom & legacy bucket/server default to legacy; github_repo defaults to new.
  assert.deepEqual(resolveProjectSyncCategories({ id: 'team', type: 'bucket' }), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(resolveProjectSyncCategories({ id: 'paaaaaaaaaaaaaaa', type: 'bucket' }), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(resolveProjectSyncCategories({ id: 'paaaaaaaaaaaaaaa', type: 'server' }), LEGACY_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(resolveProjectSyncCategories({ id: 'paaaaaaaaaaaaaaa', type: 'github_repo' }), DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(resolveProjectSyncCategories({ id: 'paaaaaaaaaaaaaaa', kind: 'github_repo' }), DEFAULT_NEW_PROJECT_SYNC_CATEGORIES);
  assert.deepEqual(resolveProjectSyncCategories(null), LEGACY_PROJECT_SYNC_CATEGORIES);

  // setProjectSyncCategory never disables hosts.
  const afterToggleHosts = setProjectSyncCategory(createNewProjectSyncCategories(), 'hosts', false);
  assert.equal(afterToggleHosts.hosts, true);
  const afterToggleNotes = setProjectSyncCategory(afterToggleHosts, 'notes', false);
  assert.equal(afterToggleNotes.notes, false);
  assert.equal(areProjectSyncCategoriesEqual(afterToggleHosts, afterToggleNotes), false);
});

test('G1 backward compatibility: Freedom and legacy bucket payloads stay byte-identical when extended categories are off', () => {
  assert.equal(isLegacyCompatCategories(defaultProjectSyncCategories('legacy')), true);
  assert.equal(hasAnyExtendedCategoryEnabled(defaultProjectSyncCategories('legacy')), false);
  assert.equal(usesLegacyBucketPayloadFormat('team'), true);
  assert.equal(usesLegacyBucketPayloadFormat('team', null), true);
  assert.equal(usesLegacyBucketPayloadFormat('team', LEGACY_PROJECT_SYNC_CATEGORIES), true);
  assert.equal(usesLegacyBucketPayloadFormat('paaaaaaaaaaaaaaa', LEGACY_PROJECT_SYNC_CATEGORIES), true);

  // Enabling any extended category opts out of legacy 1.0/1.1.x byte format.
  for (const key of PROJECT_SYNC_EXTENDED_CATEGORY_KEYS) {
    const withExt = setProjectSyncCategory(defaultProjectSyncCategories('legacy'), key, true);
    assert.equal(hasAnyExtendedCategoryEnabled(withExt), true, key);
    assert.equal(isLegacyCompatCategories(withExt), false, key);
    assert.equal(usesLegacyBucketPayloadFormat('team', withExt), false, key);
    assert.equal(usesLegacyBucketPayloadFormat('paaaaaaaaaaaaaaa', withExt), false, key);
  }
});

test('safety invariant: disabling a category locally MUST NOT emit deletions for that category', () => {
  const categories: ProjectSyncCategories = {
    hosts: true,
    credentials: true,
    snippets: false,
    notes: false,
    portForwarding: true,
    knownHosts: false,
    sftpBookmarks: false,
    aiRules: false,
  };

  assert.deepEqual(enabledSyncCategories(categories), ['hosts', 'credentials', 'portForwarding']);
  assert.deepEqual(disabledSyncCategories(categories), ['snippets', 'notes', 'knownHosts', 'sftpBookmarks', 'aiRules']);

  // Every disabled category blocks deletion emission.
  assert.equal(canEmitDeletionForCategory(categories, 'hosts'), true);
  assert.equal(canEmitDeletionForCategory(categories, 'credentials'), true);
  assert.equal(canEmitDeletionForCategory(categories, 'portForwarding'), true);
  assert.equal(canEmitDeletionForCategory(categories, 'snippets'), false);
  assert.equal(canEmitDeletionForCategory(categories, 'notes'), false);
  assert.equal(canEmitDeletionForCategory(categories, 'knownHosts'), false);
  assert.equal(canEmitDeletionForCategory(categories, 'sftpBookmarks'), false);
  assert.equal(canEmitDeletionForCategory(categories, 'aiRules'), false);

  // Entity-level checks + fail-closed on unknown entity keys.
  assert.equal(categoryForSyncEntityKey('noteGroups'), 'notes');
  assert.equal(categoryForSyncEntityKey('snippetPackages'), 'snippets');
  assert.equal(categoryForSyncEntityKey('portForwardingRules'), 'portForwarding');
  assert.equal(categoryForSyncEntityKey('unknownThing'), null);
  assert.equal(isSyncCategoryEnabled(categories, 'hosts'), true);
  assert.equal(isSyncEntityEnabled(categories, 'hosts'), true);
  assert.equal(isSyncEntityEnabled(categories, 'notes'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'hosts'), true);
  assert.equal(canEmitDeletionForEntity(categories, 'keys'), true);
  assert.equal(canEmitDeletionForEntity(categories, 'portForwardingRules'), true);
  assert.equal(canEmitDeletionForEntity(categories, 'snippets'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'snippetPackages'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'notes'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'noteGroups'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'knownHosts'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'sftpBookmarks'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'aiRules'), false);
  assert.equal(canEmitDeletionForEntity(categories, 'unknownFutureEntity'), false);

  // Every declared category entity key maps back to its category.
  for (const [category, entityKeys] of Object.entries(PROJECT_SYNC_CATEGORY_ENTITY_KEYS)) {
    for (const entityKey of entityKeys) {
      assert.equal(categoryForSyncEntityKey(entityKey), category);
    }
  }

  // filterDeletionsByEnabledCategories drops disabled & unknown candidates cleanly.
  const candidates = [
    { id: 'h1', entityType: 'hosts' },
    { id: 'k1', kind: 'keys' },
    { id: 'pf1', entityType: 'portForwardingRules' },
    { id: 's1', entityType: 'snippets' },
    { id: 'n1', entityType: 'notes' },
    { id: 'kh1', kind: 'knownHosts' },
    { id: 'sb1', category: 'sftpBookmarks' as const },
    { id: 'ai1', category: 'aiRules' as const },
    { id: 'x1', entityType: 'unknownCollection' },
    { id: 'x2' },
  ];
  const allowed = filterDeletionsByEnabledCategories(candidates, categories);
  assert.deepEqual(allowed.map((c) => c.id), ['h1', 'k1', 'pf1']);
});

test('AI safety rules sanitizer strips provider API keys and secrets while keeping allowlisted fields', () => {
  assert.deepEqual([...PROJECT_AI_RULES_ALLOWED_FIELDS], ['commandBlocklist', 'quickMessages', 'hostPermissions']);
  assert.ok(PROJECT_AI_RULES_FORBIDDEN_FIELDS.includes('providers'));
  assert.ok(PROJECT_AI_RULES_FORBIDDEN_FIELDS.includes('apiKey'));

  const sanitized = sanitizeProjectAiRules({
    providers: [{ id: 'openai', apiKey: 'sk-secret-123' }],
    apiKey: 'sk-top-level',
    activeProviderId: 'openai',
    webSearchConfig: { apiKey: 'tavily-secret' },
    externalAgents: [{ command: '/usr/bin/codex' }],
    commandBlocklist: ['rm -rf /', 42, 'mkfs'],
    quickMessages: [
      { id: 'qm1', label: 'Check disk', prompt: 'df -h', apiKey: 'leak-1', bearerToken: 'leak-2' },
    ],
    hostPermissions: [
      { hostId: 'h1', mode: 'confirm', nested: { secretKey: 'leak-3', safe: true } },
    ],
  });

  assert.deepEqual(sanitized, {
    commandBlocklist: ['rm -rf /', 'mkfs'],
    quickMessages: [{ id: 'qm1', label: 'Check disk', prompt: 'df -h' }],
    hostPermissions: [{ hostId: 'h1', mode: 'confirm', nested: { safe: true } }],
  });
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes('sk-secret'), false);
  assert.equal(serialized.includes('sk-top-level'), false);
  assert.equal(serialized.includes('tavily-secret'), false);
  assert.equal(serialized.includes('leak-1'), false);
  assert.equal(serialized.includes('leak-2'), false);
  assert.equal(serialized.includes('leak-3'), false);
});

test('syncCategories validator and registry integration preserve forward-compat and reject malformed records', () => {
  assert.equal(isValidProjectSyncCategoriesRecord({ hosts: true, notes: false, futureToggle: true }), true);
  assert.equal(isValidProjectSyncCategoriesRecord({ notes: true }), true);
  assert.equal(isValidProjectSyncCategoriesRecord({ hosts: false }), false);
  assert.equal(isValidProjectSyncCategoriesRecord({ notes: 'yes' }), false);
  assert.equal(isValidProjectSyncCategoriesRecord(null), false);
  assert.equal(isValidProjectSyncCategoriesRecord([]), false);

  // Freedom entry created by M0 has no syncCategories (G1) and remains valid.
  const freedom = freedomRegistryEntry('Freedom', 1_700_000_000_000);
  assert.equal('syncCategories' in freedom, false);
  const reg = addClowderProject(null, freedom);
  assert.equal(findClowderProjectEntry(reg, 'team')?.status, 'bucket');

  // Updating syncCategories on Freedom writes normalized categories; unchanged returns null.
  const updated = withClowderProjectSyncCategories(reg, 'team', { notes: true });
  assert.ok(updated);
  const entry = findClowderProjectEntry(updated, 'team');
  assert.equal(entry?.status, 'bucket');
  if (entry?.status === 'bucket') {
    assert.deepEqual(entry.project.syncCategories, { ...LEGACY_PROJECT_SYNC_CATEGORIES, notes: true });
  }
  assert.equal(withClowderProjectSyncCategories(updated, 'team', { notes: true }), null);
  assert.equal(withClowderProjectSyncCategories(updated, 'team', { hosts: false }), null);

  // Malformed syncCategories on a stored bucket entry marks it invalid instead of crashing.
  const badReg = {
    v: 1 as const,
    projects: [{ ...freedom, syncCategories: { hosts: false } }],
  };
  assert.deepEqual(listClowderProjectEntries(badReg), [{ status: 'invalid', index: 0, reason: 'invalidSyncCategories' }]);
});
