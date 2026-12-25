/**
 * Clowder (fork): switch an existing install to the Clowder look once.
 *
 * New installs already get it from the defaults (dark mode, "clowder" UI
 * theme, theme accent, Golos Text). Installs upgraded from Netcatty keep their
 * stored choices, so on the first start of a Clowder build we overwrite exactly
 * those four settings, then never again: anything the user picks afterwards
 * stays. Runs before React renders so the first frame already uses the theme.
 */
import {
  STORAGE_KEY_ACCENT_MODE,
  STORAGE_KEY_THEME,
  STORAGE_KEY_UI_FONT_FAMILY,
  STORAGE_KEY_UI_THEME_DARK,
} from '../../infrastructure/config/storageKeys';

export const STORAGE_KEY_CLOWDER_LOOK_APPLIED = 'clowder_look_applied_v1';

export function applyClowderLookOnce(storage: Storage | undefined = globalThis.localStorage): boolean {
  if (!storage) return false;
  try {
    if (storage.getItem(STORAGE_KEY_CLOWDER_LOOK_APPLIED)) return false;
    storage.setItem(STORAGE_KEY_THEME, 'dark');
    storage.setItem(STORAGE_KEY_UI_THEME_DARK, 'clowder');
    storage.setItem(STORAGE_KEY_ACCENT_MODE, 'theme');
    storage.setItem(STORAGE_KEY_UI_FONT_FAMILY, 'golos-text');
    storage.setItem(STORAGE_KEY_CLOWDER_LOOK_APPLIED, '1');
    return true;
  } catch {
    return false;
  }
}
