import type { RoleRows } from './mapping';
import { readMigrated, storageKey } from './storage';

/** Bump when RoleRows or the stored envelope changes shape: older caches are then ignored. */
export const CACHE_VERSION = 1;
export const CACHE_MAX_AGE_MS = 24 * 3600 * 1000;
export const CACHE_MAX_BYTES = 500_000;

interface Stored {
  v: number;
  /** Epoch ms of the query result the rows came from. */
  t: number;
  /** Variable scope the rows were queried under (see scopeOf); absent means no variables. */
  s?: string;
  rows: RoleRows;
}

const ROLE_KEYS = ['rate', 'errors', 'p95', 'edges', 'edgeErrors', 'inventory', 'tracedInventory'] as const;

export const cacheKey = (dashboardUid: string | undefined, panelId: number | string): string =>
  storageKey('rows', dashboardUid, panelId);

/**
 * Last query rows per role, stored per dashboard and panel so the city can be drawn before the
 * first query returns. Rows queried under other variable values are not this city's.
 */
export function parseCache(text: string | null | undefined, now = Date.now(), scope = ''): RoleRows | null {
  if (!text) {
    return null;
  }
  try {
    const s = JSON.parse(text) as Stored;
    if (s?.v !== CACHE_VERSION || typeof s.t !== 'number' || !s.rows) {
      return null;
    }
    if (s.t > now + 60_000 || now - s.t > CACHE_MAX_AGE_MS || (s.s ?? '') !== scope) {
      return null;
    }
    const out: Record<string, unknown> = {};
    for (const k of ROLE_KEYS) {
      const list = (s.rows as unknown as Record<string, unknown>)[k];
      if (list === undefined) {
        continue;
      }
      if (!Array.isArray(list)) {
        return null;
      }
      out[k] = list
        .filter((r) => r && typeof r.labels === 'object' && r.labels !== null)
        // JSON has no NaN: a missing value came back as null.
        .map((r) => ({ labels: r.labels, value: typeof r.value === 'number' ? r.value : NaN }));
    }
    for (const k of ['rate', 'errors', 'p95', 'edges', 'edgeErrors']) {
      out[k] ??= [];
    }
    return out as unknown as RoleRows;
  } catch {
    return null;
  }
}

export function loadCache(key: string, now = Date.now(), scope = ''): RoleRows | null {
  return parseCache(readMigrated('rows', key), now, scope);
}

/** Returns false when the rows are over the size cap or storage is unavailable. */
export function saveCache(key: string, rows: RoleRows, now = Date.now(), scope = ''): boolean {
  try {
    const text = JSON.stringify({ v: CACHE_VERSION, t: now, ...(scope ? { s: scope } : {}), rows } satisfies Stored);
    if (text.length > CACHE_MAX_BYTES) {
      window.localStorage.removeItem(key);
      return false;
    }
    window.localStorage.setItem(key, text);
    return true;
  } catch {
    return false;
  }
}
