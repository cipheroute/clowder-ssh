/**
 * Fork (Clowder): "Report a problem" in Settings → Application opens the
 * fork's issue tracker, not upstream's (binaricat/Netcatty).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { FORK_ISSUES_URL, FORK_REPO_URL } from '../../infrastructure/config/forkInfo.ts';
import { buildIssueUrl } from '../SettingsApplicationTab.tsx';

test('N8: "Report a problem" opens the Clowder bug report form on cipheroute/clowder-ssh', () => {
  assert.equal(FORK_REPO_URL, 'https://github.com/cipheroute/clowder-ssh');
  assert.equal(FORK_ISSUES_URL, 'https://github.com/cipheroute/clowder-ssh/issues');
  const url = new URL(buildIssueUrl({ name: 'Clowder', version: '2.0.0', platform: 'win32' }));
  assert.equal(`${url.origin}${url.pathname}`, 'https://github.com/cipheroute/clowder-ssh/issues/new');
  assert.equal(url.searchParams.get('template'), 'bug_report.yml');
  assert.equal(url.searchParams.get('version'), '2.0.0');
  assert.equal(url.searchParams.get('platform'), 'Windows');
  assert.equal(url.href.includes('binaricat'), false);
  assert.equal(url.href.includes('SqKruch'), false);
});
