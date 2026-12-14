import { tierOf } from '@city/layout/buildings';
import type { DistrictStyle } from '@city/layout/types';
import { serviceId, type Dataset, type Edge, type Service, type ServiceKind } from '@city/model/types';
import type { Row } from './frames';
import type { Registry, RegistryEntry } from './registry';
import { Classifier, type DistrictRule } from './rules';

export const ROLES = ['rate', 'errors', 'p95', 'edges', 'edgeErrors', 'traces', 'inventory'] as const;
export type Role = (typeof ROLES)[number];

export type RoleRows = Record<Exclude<Role, 'traces' | 'inventory'>, Row[]> & {
  /** Known services (e.g. Kubernetes workloads), one row per service; values are ignored. */
  inventory?: Row[];
  /** Inventory rows from queries that list services known to have traces. */
  tracedInventory?: Row[];
};

export type TierScale = 'auto' | 'absolute' | 'custom';

export interface MappingOptions {
  rules: DistrictRule[];
  tierScale: TierScale;
  /** Request rates (req/s) at the bottom of tier 0 and the top of tier 4 for the custom scale. */
  tierMin?: number;
  tierMax?: number;
  /** Unit of the p95 query result. Tempo histograms are in seconds. */
  latencyUnit?: 's' | 'ms';
}

export interface ServiceMeta {
  name: string;
  district: string;
  kind: ServiceKind;
  /** Inbound edge traffic, for services seen only through the service graph (databases). */
  inbound: number;
  /** Listed by the inventory, never seen in traces. */
  unmonitored: boolean;
}

export interface Mapped {
  dataset: Dataset;
  registry: Registry;
  /** serviceId -> details for tooltips and links. */
  meta: Map<string, ServiceMeta>;
  /** service name -> serviceId */
  byName: Map<string, string>;
}

const SERVICE_LABELS = ['service', 'service_name', 'job'];
const NAMESPACE_LABELS = ['service_namespace', 'k8s_namespace_name', 'namespace'];
const TIERS = 5;

const pick = (labels: Record<string, string>, keys: string[]): string | undefined => {
  for (const k of keys) {
    if (labels[k]) {
      return labels[k];
    }
  }
  return undefined;
};

const add = (m: Map<string, number>, k: string, v: number) => {
  if (Number.isFinite(v)) {
    m.set(k, (m.get(k) ?? 0) + v);
  }
};

/**
 * Prometheus rows (by role) -> the city's Dataset. Services come from span metrics, from the
 * service graph (servers seen only through edges, e.g. databases) and from the inventory. The
 * first-seen registry fixes their order, kind and tier. Without an inventory it also keeps known
 * services with no data now (silent instead of vanishing); with one, the inventory decides what
 * exists, so a service that left its scope (e.g. a namespace filter) leaves the city too.
 *
 * Several queries may play one role; their rows merge per service: rates and error rates add up,
 * p95 takes the worst, the inventory is the union.
 *
 * A service is traced once it shows up in span metrics, the service graph or a traced inventory
 * query, and stays traced in the registry. Inventory services never traced are `unmonitored`.
 */
export function mapToDataset(rows: RoleRows, opts: MappingOptions, registry: Registry): Mapped {
  const rate = new Map<string, number>();
  const errors = new Map<string, number>();
  const p95 = new Map<string, number>();
  const namespaceOf = new Map<string, string>();
  for (const r of rows.rate) {
    const n = pick(r.labels, SERVICE_LABELS);
    if (!n) {
      continue;
    }
    add(rate, n, Number.isFinite(r.value) ? r.value : 0);
    const ns = pick(r.labels, NAMESPACE_LABELS);
    if (ns) {
      namespaceOf.set(n, ns);
    }
  }
  for (const r of rows.errors) {
    const n = pick(r.labels, SERVICE_LABELS);
    if (n) {
      add(errors, n, r.value);
    }
  }
  const unit = opts.latencyUnit === 'ms' ? 1 : 1000;
  for (const r of rows.p95) {
    const n = pick(r.labels, SERVICE_LABELS);
    if (n && Number.isFinite(r.value)) {
      p95.set(n, Math.max(p95.get(n) ?? 0, r.value * unit));
    }
  }

  // Service graph. A virtual node (Tempo's "user" root, or an uninstrumented peer) is not a
  // service unless span metrics know it; databases are the exception and become buildings.
  const edgeRate = new Map<string, number>();
  const inbound = new Map<string, number>();
  const outbound = new Map<string, number>();
  const failedIn = new Map<string, number>();
  const dbServer = new Set<string>();
  const messaging = new Map<string, number>();
  const graphNodes = new Set<string>();
  const inventory = new Set<string>();
  const tracedInventory = new Set<string>();
  for (const [list, set] of [
    [rows.inventory ?? [], inventory],
    [rows.tracedInventory ?? [], tracedInventory],
  ] as const) {
    for (const r of list) {
      const n = pick(r.labels, SERVICE_LABELS);
      if (!n) {
        continue;
      }
      set.add(n);
      inventory.add(n);
      const ns = pick(r.labels, NAMESPACE_LABELS);
      if (ns && !namespaceOf.has(n)) {
        namespaceOf.set(n, ns);
      }
    }
  }
  const known = (n: string) => rate.has(n);
  for (const r of rows.edges) {
    const { client, server } = r.labels;
    const type = r.labels.connection_type ?? '';
    if (!client || !server) {
      continue;
    }
    if (type === 'database') {
      dbServer.add(server);
    }
    if (type === 'messaging_system') {
      messaging.set(client, (messaging.get(client) ?? 0) + 1);
      messaging.set(server, (messaging.get(server) ?? 0) + 1);
    }
    const clientReal = type !== 'virtual_node' || known(client);
    const serverReal = type !== 'virtual_node' || known(server);
    if (serverReal) {
      graphNodes.add(server);
      add(inbound, server, r.value);
    }
    if (clientReal) {
      graphNodes.add(client);
      add(outbound, client, r.value);
    }
    if (clientReal && serverReal) {
      add(edgeRate, `${client}\u0000${server}`, r.value);
    }
  }
  for (const r of rows.edgeErrors) {
    const { client, server } = r.labels;
    if (!server || (r.labels.connection_type === 'virtual_node' && !known(server))) {
      continue;
    }
    if (client || server) {
      add(failedIn, server, r.value);
    }
  }

  const inferred = (n: string): ServiceKind | null => {
    if (dbServer.has(n) && !known(n)) {
      return 'database';
    }
    if ((messaging.get(n) ?? 0) >= 3) {
      return 'gateway';
    }
    return null;
  };

  const regIndex = new Map<string, RegistryEntry>();
  const order = new Map<string, number>();
  registry.services.forEach((e, k) => {
    regIndex.set(e.n, e);
    order.set(e.n, k);
  });
  const remembered = inventory.size ? [] : [...regIndex.keys()];
  const names = new Set<string>([...rate.keys(), ...graphNodes, ...remembered, ...inventory]);
  const traced = (n: string) => {
    const reg = regIndex.get(n);
    return rate.has(n) || graphNodes.has(n) || tracedInventory.has(n) || (!!reg && !reg.u);
  };

  const classifier = new Classifier(opts.rules);
  const styles: Record<string, DistrictStyle> = {};
  const meta = new Map<string, ServiceMeta>();
  const byName = new Map<string, string>();
  const services: Service[] = [];
  const positive: number[] = [];
  // Own (server/consumer) rate when span metrics have it, else graph traffic in, else out (a
  // client-only job is busy even though nobody calls it).
  const activity = (n: string) => {
    const own = rate.get(n);
    if (own !== undefined && own > 0) {
      return own;
    }
    return (inbound.get(n) ?? 0) || (outbound.get(n) ?? 0) || own || 0;
  };
  for (const n of names) {
    if (activity(n) > 0) {
      positive.push(activity(n));
    }
  }
  const tierCont = tierScaleFn(opts, positive);

  for (const n of [...names].sort()) {
    const reg = regIndex.get(n);
    const kindGuess = inferred(n) ?? (graphNodes.has(n) || rate.has(n) ? null : (reg?.k ?? null));
    const c = classifier.classify(n, kindGuess, namespaceOf.get(n));
    styles[c.district] ??= c.style;
    const inb = inbound.get(n) ?? 0;
    const requestRate = activity(n);
    const failed = failedIn.get(n) ?? 0;
    const spanErr = requestRate > 0 ? (errors.get(n) ?? 0) / requestRate : 0;
    const edgeErr = inb > 0 ? failed / inb : failed > 0 ? 1 : 0;
    const errorRate = Math.min(1, Math.max(spanErr, edgeErr));
    const silent = !(requestRate > 0) && !(failed > 0);
    const unmonitored = !traced(n);
    // Silent services keep their last tier; active ones follow the scale with a little hysteresis.
    let tier = reg?.t ?? 0;
    if (!silent) {
      const x = tierCont(requestRate);
      const prev = reg?.t;
      tier = prev !== undefined && x >= prev - 0.3 && x < prev + 1.3 ? prev : clampTier(Math.floor(x));
    }
    const s: Service = {
      name: n,
      namespace: c.district,
      kind: c.kind,
      requestRate,
      errorRate,
      p95ms: p95.get(n) ?? 0,
      tier,
      silent,
      unmonitored,
      latencyBaselineMs: c.latencyBaselineMs,
    };
    services.push(s);
    const id = serviceId(s);
    byName.set(n, id);
    meta.set(id, { name: n, district: c.district, kind: c.kind, inbound: inb, unmonitored });
  }

  const edges: Edge[] = [];
  for (const [k, v] of edgeRate) {
    const [a, b] = k.split('\u0000');
    const from = byName.get(a),
      to = byName.get(b);
    if (from && to && from !== to && v > 0) {
      edges.push({ from, to, rate: v });
    }
  }
  edges.sort((x, y) => (x.from + x.to < y.from + y.to ? -1 : 1));

  // New names are appended in name order, so viewers that start together agree on the order.
  // Inventory services are appended even when silent: the inventory is what keeps the city whole.
  const next: Registry = { v: 1, services: registry.services.map((e) => ({ ...e })) };
  const idx = new Map(next.services.map((e) => [e.n, e]));
  for (const s of services) {
    let e = idx.get(s.name);
    if (!e && (!s.silent || inventory.has(s.name))) {
      e = { n: s.name };
      next.services.push(e);
    }
    if (!e) {
      continue;
    }
    e.k = s.kind;
    e.t = s.tier;
    if (s.unmonitored) {
      e.u = 1;
    } else {
      delete e.u;
    }
  }
  // Placement priority is the registry order, including the services appended just now, so the
  // first load already lays the city out the way every later reload will.
  next.services.forEach((e, k) => order.set(e.n, k));
  for (const s of services) {
    if (order.has(s.name)) {
      s.createdAt = order.get(s.name)! + 1;
    }
  }
  return { dataset: { services, edges, styles }, registry: next, meta, byName };
}

const clampTier = (t: number) => Math.max(0, Math.min(TIERS - 1, t));

/**
 * Continuous tier position (0..5) for a request rate. 'auto' spreads the data's own log range over
 * the five tiers so 0.003..1.7 req/s still gives a varied skyline; 'absolute' is the core's fixed
 * decades (<1, <10, ... req/s); 'custom' spreads [tierMin, tierMax].
 */
export function tierScaleFn(opts: MappingOptions, positive: number[]): (r: number) => number {
  if (opts.tierScale === 'absolute') {
    return (r) => tierOf(r) + 0.5;
  }
  let lo: number, hi: number;
  if (opts.tierScale === 'custom' && opts.tierMin! > 0 && opts.tierMax! > opts.tierMin!) {
    lo = Math.log10(opts.tierMin!);
    hi = Math.log10(opts.tierMax!);
  } else {
    if (!positive.length) {
      return () => 0;
    }
    lo = Math.log10(Math.min(...positive));
    hi = Math.log10(Math.max(...positive));
  }
  const span = Math.max(hi - lo, 1e-6);
  return (r) => (r > 0 ? Math.max(0, Math.min(TIERS - 1e-6, ((Math.log10(r) - lo) / span) * TIERS)) : 0);
}
