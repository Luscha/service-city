import type { ServiceKind } from '@city/model/types';
import { readMigrated, storageKey } from './storage';

/**
 * First-seen order of services, which the layout uses as placement priority (in place of a
 * creation time) so the city is append-only across reloads. The last known kind and tier are kept
 * so a service that falls silent keeps its building; `u` marks services nobody has traced yet.
 */
export interface Registry {
  v: 1;
  services: RegistryEntry[];
}

export interface RegistryEntry {
  /** Service name. */
  n: string;
  /**
   * Namespace, only for a name that runs in several namespaces: each is its own building then.
   * Entries without it stand for the name in whatever namespace it runs.
   */
  s?: string;
  k?: ServiceKind;
  t?: number;
  /** Known only from the inventory, never seen in traces yet. Cleared for good once traced. */
  u?: 1;
  /**
   * Scope tags (see scopeTag) of the dashboard variable values the service was seen under. A silent
   * service stays as a dark building only in those scopes. Absent: seen before scopes were kept.
   */
  sc?: string[];
}

export const emptyRegistry = (): Registry => ({ v: 1, services: [] });

export function parseRegistry(text: string | undefined | null): Registry | null {
  if (!text || !text.trim()) {
    return null;
  }
  try {
    const r = JSON.parse(text);
    if (r?.v !== 1 || !Array.isArray(r.services)) {
      return null;
    }
    return { v: 1, services: r.services.filter((e: RegistryEntry) => typeof e?.n === 'string') };
  } catch {
    return null;
  }
}

export const registryKey = (dashboardUid: string | undefined, panelId: number | string): string =>
  storageKey('registry', dashboardUid, panelId);

export function loadRegistry(key: string): Registry {
  return parseRegistry(readMigrated('registry', key)) ?? emptyRegistry();
}

export function saveRegistry(key: string, r: Registry): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(r));
  } catch {
    // Storage full or blocked: the hash fallback still gives a deterministic city.
  }
}
