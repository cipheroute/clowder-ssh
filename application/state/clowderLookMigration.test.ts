import assert from 'node:assert/strict';
import test from 'node:test';

import {
  STORAGE_KEY_ACCENT_MODE,
  STORAGE_KEY_THEME,
  STORAGE_KEY_UI_FONT_FAMILY,
  STORAGE_KEY_UI_THEME_DARK,
} from '../../infrastructure/config/storageKeys';
import { applyClowderLookOnce } from './clowderLookMigration';

class MemoryStorage {
  data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.has(key) ? this.data.get(key)! : null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
}

test('clowder look replaces upgraded Netcatty choices once, then leaves user picks alone', () => {
  const storage = new MemoryStorage() as unknown as Storage;
  storage.setItem(STORAGE_KEY_THEME, 'system');
  storage.setItem(STORAGE_KEY_UI_THEME_DARK, 'midnight');
  storage.setItem(STORAGE_KEY_ACCENT_MODE, 'custom');
  storage.setItem(STORAGE_KEY_UI_FONT_FAMILY, 'mona-sans');

  assert.equal(applyClowderLookOnce(storage), true);
  assert.equal(storage.getItem(STORAGE_KEY_THEME), 'dark');
  assert.equal(storage.getItem(STORAGE_KEY_UI_THEME_DARK), 'clowder');
  assert.equal(storage.getItem(STORAGE_KEY_ACCENT_MODE), 'theme');
  assert.equal(storage.getItem(STORAGE_KEY_UI_FONT_FAMILY), 'golos-text');

  storage.setItem(STORAGE_KEY_UI_THEME_DARK, 'nord-midnight');
  assert.equal(applyClowderLookOnce(storage), false);
  assert.equal(storage.getItem(STORAGE_KEY_UI_THEME_DARK), 'nord-midnight');
});
