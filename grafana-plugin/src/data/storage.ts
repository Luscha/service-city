import { PLUGIN_ID } from '../constants';

/** Every key this plugin writes starts with the plugin id, as the plugin catalog requires. */
export const storageKey = (kind: string, dashboardUid: string | undefined, panelId: number | string): string =>
  `${PLUGIN_ID}:${kind}:${dashboardUid || 'no-dashboard'}:${panelId}`;

/** Keys of versions up to 1.4.0, read once to carry layouts over. */
export const legacyStorageKey = (kind: string, key: string): string | null => {
  const prefix = `${PLUGIN_ID}:${kind}:`;
  return key.startsWith(prefix) ? `service-city:${kind}:${key.slice(prefix.length)}` : null;
};

/**
 * The value under `key`; when there is none, the value under its pre-1.5.0 key, moved to `key`
 * (written there, then removed from the old key) so it is found under the new name from now on.
 */
export function readMigrated(kind: string, key: string): string | null {
  try {
    const ls = window.localStorage;
    const current = ls.getItem(key);
    if (current !== null) {
      return current;
    }
    const old = legacyStorageKey(kind, key);
    const value = old ? ls.getItem(old) : null;
    if (old && value !== null) {
      try {
        ls.setItem(key, value);
      } catch {
        // Storage full: keep the old copy so the next load can try again.
        return value;
      }
      ls.removeItem(old);
    }
    return value;
  } catch {
    return null;
  }
}
