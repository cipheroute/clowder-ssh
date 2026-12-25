import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import en from './en.ts';
import ru from './ru.ts';
import es from './es.ts';
import { enTeamSyncMessages } from './en/teamSync.ts';
import { ruTeamSyncMessages } from './ru/teamSync.ts';

const teamKeys = (messages: Record<string, string>) =>
  Object.keys(messages).filter((key) => key.startsWith('teamSync.')).sort();

test('en and ru carry exactly the same teamSync.* keys, none empty', () => {
  const enKeys = teamKeys(en);
  const ruKeys = teamKeys(ru);
  assert.ok(enKeys.length > 0);
  assert.deepEqual(ruKeys, enKeys);
  for (const key of enKeys) {
    assert.notEqual(en[key].trim(), '', `en has empty ${key}`);
    assert.notEqual(ru[key].trim(), '', `ru has empty ${key}`);
  }
});

test('team sync strings live only in the fork chunk files', () => {
  assert.deepEqual(teamKeys(enTeamSyncMessages), teamKeys(en));
  assert.deepEqual(teamKeys(ruTeamSyncMessages), teamKeys(ru));
});

test('placeholders match between en and ru', () => {
  const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
  for (const key of teamKeys(en)) {
    assert.deepEqual(placeholders(ru[key]), placeholders(en[key]), `placeholders differ for ${key}`);
  }
});

test('other locales fall back to en for team sync strings', () => {
  // I18nProvider resolves a missing key through the base locale, then en.
  assert.deepEqual(teamKeys(es), []);
});

test('every teamSync.* key used in the code exists in en', () => {
  const root = process.cwd();
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !name.includes('.test.') && !full.includes(join('i18n', 'locales'))) {
        files.push(full);
      }
    }
  };
  for (const dir of ['components', 'application', 'domain']) walk(join(root, dir));
  const used = new Set<string>();
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(/['"](teamSync\.[A-Za-z0-9_.]+)['"]/g)) {
      used.add(match[1]);
    }
  }
  assert.ok(used.size > 0);
  const missing = [...used].filter((key) => typeof en[key] !== 'string').sort();
  assert.deepEqual(missing, []);
});

test('F4: the S3 hints name the S3 dialog fields exactly as the dialog labels them', () => {
  for (const [name, messages] of [['en', en], ['ru', ru]] as const) {
    for (const key of ['teamSync.providers.s3Hint', 'teamSync.b2.step3']) {
      assert.ok(
        messages[key].includes(messages['cloudSync.s3.endpoint']),
        `${name} ${key} must call the field "${messages['cloudSync.s3.endpoint']}"`,
      );
      assert.ok(
        messages[key].includes(messages['cloudSync.provider.s3']),
        `${name} ${key} must call the provider "${messages['cloudSync.provider.s3']}"`,
      );
    }
  }
});

test('fix8 V7-A3: the R6 texts tell the teammate to choose the new group in the group list, not "Switch to group" (meant for a renamed group)', () => {
  const advice = { en: { list: 'in the group list', stale: 'until they switch' }, ru: { list: 'в списке групп', stale: 'пока он не переключится' } };
  for (const [name, messages] of [['en', en], ['ru', ru]] as const) {
    for (const key of ['teamSync.join.otherGroup', 'teamSync.group.changeConfirm.message', 'teamSync.group.changeConfirm.messageGroup']) {
      assert.ok(messages[key].includes(advice[name].list), `${name} ${key} must say to choose the group in the group list`);
      assert.ok(!messages[key].includes(advice[name].stale), `${name} ${key} still says "until they switch"`);
    }
    const switchLabel = messages['teamSync.status.switchGroup'].replace(/\s*[«"]\{group\}[»"]$/, '');
    assert.ok(messages['teamSync.join.otherGroup'].includes(switchLabel), `${name} R6 names the "${switchLabel}" button to avoid`);
  }
});
