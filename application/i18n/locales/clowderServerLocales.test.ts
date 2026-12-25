/**
 * Fork (clowder server): the server mode strings — the same keys in en and
 * ru, none empty, the same placeholders, every key used in the code exists,
 * and every error code of the bridge has its text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import en from './en.ts';
import ru from './ru.ts';
import es from './es.ts';
import { enClowderServerMessages } from './en/clowderServer.ts';
import { ruClowderServerMessages } from './ru/clowderServer.ts';
import { CLOWDER_SERVER_ERROR_CODES } from '../../../domain/clowderServer/accounts.ts';

const keysOf = (messages: Record<string, string>) => Object.keys(messages).filter((key) => key.startsWith('clowderServer.')).sort();

test('en and ru carry exactly the same clowderServer.* keys, none empty, only from the fork chunks', () => {
  assert.ok(keysOf(en).length > 0);
  assert.deepEqual(keysOf(ru), keysOf(en));
  assert.deepEqual(keysOf(enClowderServerMessages), keysOf(en));
  assert.deepEqual(keysOf(ruClowderServerMessages), keysOf(ru));
  for (const key of keysOf(en)) {
    assert.notEqual(en[key].trim(), '', `en ${key}`);
    assert.notEqual(ru[key].trim(), '', `ru ${key}`);
  }
  assert.deepEqual(keysOf(es), [], 'other locales fall back to en');
});

test('placeholders match between en and ru', () => {
  const placeholders = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of keysOf(en)) assert.deepEqual(placeholders(ru[key]), placeholders(en[key]), key);
});

test('every error code has a text, and every clowderServer.* key used in the code exists', () => {
  for (const code of [...CLOWDER_SERVER_ERROR_CODES, 'unknown', 'bridge_unavailable']) {
    assert.equal(typeof en[`clowderServer.error.${code}`], 'string', code);
  }
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !name.includes('.test.') && !full.includes(join('i18n', 'locales'))) files.push(full);
    }
  };
  for (const dir of ['components', 'application', 'domain']) walk(join(process.cwd(), dir));
  const used = new Set<string>();
  for (const file of files) {
    for (const m of readFileSync(file, 'utf8').matchAll(/['"`](clowderServer\.[A-Za-z0-9_.]+)['"`]/g)) used.add(m[1]);
  }
  assert.ok(used.size > 0);
  assert.deepEqual([...used].filter((key) => typeof en[key] !== 'string').sort(), []);
});
