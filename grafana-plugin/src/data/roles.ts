import type { DataFrame } from '@grafana/data';
import type { CityOptions } from '../types';
import { ROLES, type Role } from './mapping';

const OPTION: Record<Role, keyof CityOptions> = {
  rate: 'roleRate',
  errors: 'roleErrors',
  p95: 'roleP95',
  edges: 'roleEdges',
  edgeErrors: 'roleEdgeErrors',
  traces: 'roleTraces',
  inventory: 'roleInventory',
};

/** Roles that unnamed queries A..F fill in this order. Inventory is opt-in by name only. */
const LETTER_ROLES: readonly Role[] = ['rate', 'errors', 'p95', 'edges', 'edgeErrors', 'traces'];

const list = (v: unknown): string[] =>
  String(v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * Role named by a refId: the role itself ("rate"), or the role followed by anything that does not
 * continue the word ("rateSpans", "rate_http", "inventory2"). The longest role wins.
 */
export function roleOfRefId(refId: string): Role | null {
  let best: Role | null = null;
  for (const role of ROLES) {
    if (refId.length < role.length || refId.slice(0, role.length).toLowerCase() !== role.toLowerCase()) {
      continue;
    }
    const next = refId.charAt(role.length);
    if (next && /[a-z]/.test(next)) {
      continue;
    }
    if (!best || role.length > best.length) {
      best = role;
    }
  }
  return best;
}

/**
 * Frames per role. A role takes every query listed in its option (comma-separated refIds); a role
 * without that option takes the queries whose refId names it (see roleOfRefId); the roles still
 * empty take the unused refIds A..F in order. A query plays one role at most.
 */
export function framesByRole(series: DataFrame[], options: Partial<CityOptions>): Record<Role, DataFrame[]> {
  const refIds = [...new Set(series.map((f) => f.refId ?? ''))];
  const owner = new Map<string, Role>();
  const explicit = new Set<Role>();
  for (const role of ROLES) {
    const set = list(options[OPTION[role]]);
    if (set.length) {
      explicit.add(role);
    }
    for (const ref of set) {
      if (refIds.includes(ref) && !owner.has(ref)) {
        owner.set(ref, role);
      }
    }
  }
  for (const ref of refIds) {
    const role = roleOfRefId(ref);
    if (role && !explicit.has(role) && !owner.has(ref)) {
      owner.set(ref, role);
    }
  }
  const claimed = new Set(owner.values());
  const letters = refIds.filter((r) => !owner.has(r) && /^[A-F]$/.test(r)).sort();
  for (const role of LETTER_ROLES) {
    if (claimed.has(role) || explicit.has(role)) {
      continue;
    }
    const ref = letters.shift();
    if (ref === undefined) {
      break;
    }
    owner.set(ref, role);
  }
  const out = Object.fromEntries(ROLES.map((r) => [r, [] as DataFrame[]])) as Record<Role, DataFrame[]>;
  for (const f of series) {
    const role = owner.get(f.refId ?? '');
    if (role) {
      out[role].push(f);
    }
  }
  return out;
}

/**
 * Does this inventory query list services that are known to have traces (e.g. span metrics over
 * a long window)? Its services count as traced even when idle now. Default: refIds mentioning
 * "trace" or "span", e.g. "inventoryTraces".
 */
export function isTracedInventory(refId: string | undefined, options: Partial<CityOptions>): boolean {
  const set = list(options.inventoryTraced);
  return set.length ? set.includes(refId ?? '') : /trace|span/i.test(refId ?? '');
}
