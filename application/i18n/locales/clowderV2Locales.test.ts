/**
 * Fork (clowder v2): 100% EN + RU locale parity for Wave 2 surfaces:
 * - githubProject.* (GitHub Private Repo settings, members, history, secrets checklist)
 * - vpsDeploy.* (1-click VPS SSH auto-deploy wizard + VPS_DEPLOY_I18N_FALLBACKS)
 * - syncWizard.* (3-tier onboarding wizard & GitHub Device Flow quick setup)
 * - projects.* (selectable sync categories, entity spaces, shared scripts)
 * - teamSync.* (toolbar summary & provider labels)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import en from './en.ts';
import ru from './ru.ts';
import es from './es.ts';
import { enTeamSyncMessages } from './en/teamSync.ts';
import { ruTeamSyncMessages } from './ru/teamSync.ts';

const V2_PREFIXES = ['githubProject.', 'vpsDeploy.', 'syncWizard.', 'projects.', 'teamSync.'] as const;

const keysWithPrefixes = (messages: Record<string, string>, prefixes: readonly string[]) =>
  Object.keys(messages)
    .filter((key) => prefixes.some((prefix) => key.startsWith(prefix)))
    .sort();

const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('en and ru carry identical v2 sync keys (githubProject, vpsDeploy, syncWizard, projects, teamSync), none empty', () => {
  const enKeys = keysWithPrefixes(en, V2_PREFIXES);
  const ruKeys = keysWithPrefixes(ru, V2_PREFIXES);
  assert.ok(enKeys.length > 400);
  assert.deepEqual(ruKeys, enKeys);
  assert.deepEqual(keysWithPrefixes(enTeamSyncMessages, V2_PREFIXES), enKeys);
  assert.deepEqual(keysWithPrefixes(ruTeamSyncMessages, V2_PREFIXES), ruKeys);
  for (const key of enKeys) {
    assert.notEqual(en[key].trim(), '', `en has empty ${key}`);
    assert.notEqual(ru[key].trim(), '', `ru has empty ${key}`);
    assert.deepEqual(placeholders(ru[key]), placeholders(en[key]), `placeholders differ for ${key}`);
  }
  assert.deepEqual(keysWithPrefixes(es, ['githubProject.', 'vpsDeploy.', 'syncWizard.']), []);
});

test('en and ru teamSync.ts files contain zero duplicate keys', () => {
  for (const rel of ['application/i18n/locales/en/teamSync.ts', 'application/i18n/locales/ru/teamSync.ts']) {
    const src = readFileSync(join(process.cwd(), rel), 'utf8');
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const match of src.matchAll(/^\s*['"]([A-Za-z0-9_.-]+)['"]\s*:/gm)) {
      const key = match[1];
      if (seen.has(key)) dupes.push(key);
      seen.add(key);
    }
    assert.deepEqual(dupes, [], `duplicate keys in ${rel}`);
  }
});

test('every VPS_DEPLOY_I18N_FALLBACKS key exists in both en and ru', () => {
  const src = readFileSync(join(process.cwd(), 'components/projects/VpsDeployWizard.tsx'), 'utf8');
  const blockMatch = src.match(/export const VPS_DEPLOY_I18N_FALLBACKS[\s\S]*?=\s*\{([\s\S]*?)\n\};/);
  assert.ok(blockMatch, 'VPS_DEPLOY_I18N_FALLBACKS object found');
  const keys = [...blockMatch[1].matchAll(/^\s*['"](vpsDeploy\.[A-Za-z0-9_.-]+)['"]\s*:/gm)].map((m) => m[1]).sort();
  assert.ok(keys.length >= 170, `expected >= 170 vpsDeploy fallback keys, got ${keys.length}`);
  const missingEn = keys.filter((key) => typeof en[key] !== 'string');
  const missingRu = keys.filter((key) => typeof ru[key] !== 'string');
  assert.deepEqual(missingEn, []);
  assert.deepEqual(missingRu, []);
});

test('every githubProject.*, vpsDeploy.*, syncWizard.*, and projects.* key used in source exists in en and ru', () => {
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
  const keyRe = /['"`]((?:githubProject|vpsDeploy|syncWizard|projects)\.[A-Za-z0-9_.-]+)['"`]/g;
  for (const file of files) {
    for (const match of readFileSync(file, 'utf8').matchAll(keyRe)) {
      const key = match[1];
      if (key.endsWith('.') || /\.(ts|tsx|cjs|js|json|md)$/.test(key)) continue;
      used.add(key);
    }
  }
  assert.ok(used.size > 0);
  const missingEn = [...used].filter((key) => typeof en[key] !== 'string').sort();
  const missingRu = [...used].filter((key) => typeof ru[key] !== 'string').sort();
  assert.deepEqual(missingEn, []);
  assert.deepEqual(missingRu, []);
});
