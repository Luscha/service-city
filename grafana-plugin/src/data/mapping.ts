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
  /** Service name as the metrics carry it. */
  name: string;
  /** Namespace label of the service, when the data has one. */
  namespace?: string;
  /** The name runs in several namespaces, each its own building. */
  shared: boolean;
  /**
   * Some rows (service-graph edges, or errors and p95 without a namespace label) name this service
   * but could belong to another namespace with the same name: they are left out, not averaged.
   */
  unattributed: boolean;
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
  /** service name -> serviceId, for names that run in one namespace only (traces carry no namespace here). */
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

/** Namespace of one end of a service-graph edge, when Tempo was configured to add it as a dimension. */
const sideNamespace = (labels: Record<string, string>, side: 'client' | 'server') =>
  pick(
    labels,
    NAMESPACE_LABELS.map((l) => `${side}_${l}`)
  );

/** Key of a service: its name, or namespace and name for a name that runs in several namespaces. */
const SEP = '\u0000';
const splitKey = (ns: string, name: string) => `${ns}${SEP}${name}`;
const nameOfKey = (key: string) => key.slice(key.indexOf(SEP) + 1);

/**
 * Does the response carry anything a city can be drawn from: a rate row naming a service, an edge
 * naming both ends, or an inventory row? An empty result (frames with fields but no rows) and a
 * lone value without labels (e.g. `sum(rate(...))` over nothing) are no data.
 */
export function hasData(rows: RoleRows): boolean {
  const named = (r: Row) => !!pick(r.labels, SERVICE_LABELS);
  return (
    rows.rate.some(named) ||
    rows.edges.some((r) => !!r.labels.client && !!r.labels.server) ||
    !!rows.inventory?.some(named) ||
    !!rows.tracedInventory?.some(named)
  );
}

const inScope = (e: RegistryEntry, scope: string) => !scope || !e.sc || e.sc.includes(scope);

/**
 * Prometheus rows (by role) -> the city's Dataset. Services come from span metrics, from the
 * service graph (servers seen only through edges, e.g. databases) and from the inventory. The
 * first-seen registry fixes their order, kind and tier. Without an inventory it also keeps known
 * services with no data now (silent instead of vanishing), but only those seen under the current
 * dashboard variable values (`scope`, see scopeOf); with an inventory, the inventory decides what
 * exists, so a service that left its scope (e.g. a namespace filter) leaves the city too.
 *
 * Several queries may play one role; their rows merge per service: rates and error rates add up,
 * p95 takes the worst, the inventory is the union.
 *
 * A name seen with several namespace labels is one service per namespace. Rows of such a name
 * without a namespace label are attributed only when unambiguous: an edge end goes to the service
 * in the namespace of the other end (or the end's own `client_`/`server_` namespace label); the
 * rest is left out and the services are flagged `unattributed`.
 *
 * A service is traced once it shows up in span metrics, the service graph or a traced inventory
 * query, and stays traced in the registry. Inventory services never traced are `unmonitored`.
 */
export function mapToDataset(rows: RoleRows, opts: MappingOptions, registry: Registry, scope = ''): Mapped {
  // Namespaces per name, from every row that has one and from the registry (once split, a name
  // stays split, so its buildings keep their plots).
  const namespacesOf = new Map<string, Set<string>>();
  const noteNs = (name: string | undefined, ns: string | undefined) => {
    if (name && ns) {
      let set = namespacesOf.get(name);
      if (!set) {
        namespacesOf.set(name, (set = new Set()));
      }
      set.add(ns);
    }
  };
  for (const list of [rows.rate, rows.errors, rows.p95, rows.inventory ?? [], rows.tracedInventory ?? []]) {
    for (const r of list) {
      noteNs(pick(r.labels, SERVICE_LABELS), pick(r.labels, NAMESPACE_LABELS));
    }
  }
  for (const e of registry.services) {
    noteNs(e.n, e.s);
  }
  const split = (name: string) => (namespacesOf.get(name)?.size ?? 0) > 1;
  const ambiguous = new Set<string>();
  /** Key for a row, or null when the name is split and the row says nothing about the namespace. */
  const keyOf = (name: string, ns: string | undefined): string | null => {
    if (!split(name)) {
      return name;
    }
    if (ns) {
      return splitKey(ns, name);
    }
    ambiguous.add(name);
    return null;
  };

  const rate = new Map<string, number>();
  const errors = new Map<string, number>();
  const p95 = new Map<string, number>();
  const namespaceOf = new Map<string, string>();
  for (const r of rows.rate) {
    const n = pick(r.labels, SERVICE_LABELS);
    const ns = pick(r.labels, NAMESPACE_LABELS);
    const k = n && keyOf(n, ns);
    if (!k) {
      continue;
    }
    add(rate, k, Number.isFinite(r.value) ? r.value : 0);
    if (ns) {
      namespaceOf.set(k, ns);
    }
  }
  for (const r of rows.errors) {
    const n = pick(r.labels, SERVICE_LABELS);
    const k = n && keyOf(n, pick(r.labels, NAMESPACE_LABELS));
    if (k) {
      add(errors, k, r.value);
    }
  }
  const unit = opts.latencyUnit === 'ms' ? 1 : 1000;
  for (const r of rows.p95) {
    const n = pick(r.labels, SERVICE_LABELS);
    const k = n && keyOf(n, pick(r.labels, NAMESPACE_LABELS));
    if (k && Number.isFinite(r.value)) {
      p95.set(k, Math.max(p95.get(k) ?? 0, r.value * unit));
    }
  }

  // Service graph. A virtual node (Tempo's "user" root, or an uninstrumented peer) is not a
  // service unless span metrics know it; databases are the exception and become buildings.
  const edgeRate = new Map<string, Map<string, number>>();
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
      const ns = pick(r.labels, NAMESPACE_LABELS);
      const k = n && keyOf(n, ns);
      if (!k) {
        continue;
      }
      set.add(k);
      inventory.add(k);
      if (ns && !namespaceOf.has(k)) {
        namespaceOf.set(k, ns);
      }
    }
  }
  const nsOfKey = (k: string) => (k.includes(SEP) ? k.slice(0, k.indexOf(SEP)) : namespaceOf.get(k));
  /** Keys of both ends of an edge; a split name without its own namespace takes the other end's. */
  const edgeKeys = (labels: Record<string, string>): [string | null, string | null] => {
    const { client, server } = labels;
    const own = (name: string, side: 'client' | 'server') => (split(name) ? sideNamespace(labels, side) : undefined);
    let c = !split(client) || own(client, 'client') ? keyOf(client, own(client, 'client')) : null;
    let s = !split(server) || own(server, 'server') ? keyOf(server, own(server, 'server')) : null;
    const via = (name: string, other: string | null) => {
      const ns = other && nsOfKey(other);
      return ns && namespacesOf.get(name)?.has(ns) ? splitKey(ns, name) : null;
    };
    if (!s) {
      s = via(server, c);
    }
    if (!c) {
      c = via(client, s);
    }
    if (!c) {
      ambiguous.add(client);
    }
    if (!s) {
      ambiguous.add(server);
    }
    return [c, s];
  };
  const known = (k: string) => rate.has(k);
  for (const r of rows.edges) {
    const type = r.labels.connection_type ?? '';
    if (!r.labels.client || !r.labels.server) {
      continue;
    }
    const [client, server] = edgeKeys(r.labels);
    if (server && type === 'database') {
      dbServer.add(server);
    }
    if (type === 'messaging_system') {
      for (const k of [client, server]) {
        if (k) {
          messaging.set(k, (messaging.get(k) ?? 0) + 1);
        }
      }
    }
    const clientReal = !!client && (type !== 'virtual_node' || known(client));
    const serverReal = !!server && (type !== 'virtual_node' || known(server));
    if (serverReal) {
      graphNodes.add(server!);
      add(inbound, server!, r.value);
    }
    if (clientReal) {
      graphNodes.add(client!);
      add(outbound, client!, r.value);
    }
    if (clientReal && serverReal) {
      let out = edgeRate.get(client!);
      if (!out) {
        edgeRate.set(client!, (out = new Map()));
      }
      add(out, server!, r.value);
    }
  }
  for (const r of rows.edgeErrors) {
    if (!r.labels.server) {
      continue;
    }
    const server = r.labels.client ? edgeKeys(r.labels)[1] : keyOf(r.labels.server, sideNamespace(r.labels, 'server'));
    if (!server || (r.labels.connection_type === 'virtual_node' && !known(server))) {
      continue;
    }
    add(failedIn, server, r.value);
  }

  const inferred = (k: string): ServiceKind | null => {
    if (dbServer.has(k) && !known(k)) {
      return 'database';
    }
    if ((messaging.get(k) ?? 0) >= 3) {
      return 'gateway';
    }
    return null;
  };

  // Registry entries by key. An entry of a name that has since split (written before its second
  // namespace showed up) is taken over by the first namespace in name order, so it keeps its plot.
  const next: Registry = { v: 1, services: registry.services.map((e) => ({ ...e })) };
  const regIndex = new Map<string, RegistryEntry>();
  const adoptable = new Map<string, RegistryEntry>();
  for (const e of next.services) {
    if (!split(e.n)) {
      if (!regIndex.has(e.n)) {
        regIndex.set(e.n, e);
      }
    } else if (e.s) {
      regIndex.set(splitKey(e.s, e.n), e);
    } else if (!adoptable.has(e.n)) {
      adoptable.set(e.n, e);
    }
  }
  for (const [n, set] of namespacesOf) {
    const e = adoptable.get(n);
    const ns = e && [...set].sort().find((x) => !regIndex.has(splitKey(x, n)));
    if (e && ns) {
      e.s = ns;
      regIndex.set(splitKey(ns, n), e);
    }
  }
  const remembered = inventory.size ? [] : [...regIndex.entries()].filter(([, e]) => inScope(e, scope)).map(([k]) => k);
  const keys = new Set<string>([...rate.keys(), ...graphNodes, ...remembered, ...inventory]);
  const traced = (k: string) => {
    const reg = regIndex.get(k);
    return rate.has(k) || graphNodes.has(k) || tracedInventory.has(k) || (!!reg && !reg.u);
  };

  const classifier = new Classifier(opts.rules);
  const styles: Record<string, DistrictStyle> = {};
  const meta = new Map<string, ServiceMeta>();
  const byName = new Map<string, string>();
  const idOf = new Map<string, string>();
  const services: Service[] = [];
  const keyOfService = new Map<Service, string>();
  const positive: number[] = [];
  // Own (server/consumer) rate when span metrics have it, else graph traffic in, else out (a
  // client-only job is busy even though nobody calls it).
  const activity = (k: string) => {
    const own = rate.get(k);
    if (own !== undefined && own > 0) {
      return own;
    }
    return (inbound.get(k) ?? 0) || (outbound.get(k) ?? 0) || own || 0;
  };
  for (const k of keys) {
    if (activity(k) > 0) {
      positive.push(activity(k));
    }
  }
  const tierCont = tierScaleFn(opts, positive);

  const sorted = [...keys].sort();
  const classified = new Map(
    sorted.map((k) => {
      const reg = regIndex.get(k);
      const kindGuess = inferred(k) ?? (graphNodes.has(k) || rate.has(k) ? null : (reg?.k ?? null));
      return [k, classifier.classify(nameOfKey(k), kindGuess, nsOfKey(k))] as const;
    })
  );
  // Two namespaces of one name in the same district would share a building id: name them apart.
  const idCount = new Map<string, number>();
  for (const [k, c] of classified) {
    const id = `${c.district}/${nameOfKey(k)}`;
    idCount.set(id, (idCount.get(id) ?? 0) + 1);
  }

  for (const k of sorted) {
    const n = nameOfKey(k);
    const reg = regIndex.get(k);
    const c = classified.get(k)!;
    styles[c.district] ??= c.style;
    const inb = inbound.get(k) ?? 0;
    const requestRate = activity(k);
    const failed = failedIn.get(k) ?? 0;
    const spanErr = requestRate > 0 ? (errors.get(k) ?? 0) / requestRate : 0;
    const edgeErr = inb > 0 ? failed / inb : failed > 0 ? 1 : 0;
    const errorRate = Math.min(1, Math.max(spanErr, edgeErr));
    const silent = !(requestRate > 0) && !(failed > 0);
    const unmonitored = !traced(k);
    // Silent services keep their last tier; active ones follow the scale with a little hysteresis.
    let tier = reg?.t ?? 0;
    if (!silent) {
      const x = tierCont(requestRate);
      const prev = reg?.t;
      tier = prev !== undefined && x >= prev - 0.3 && x < prev + 1.3 ? prev : clampTier(Math.floor(x));
    }
    const ns = nsOfKey(k);
    const s: Service = {
      name: (idCount.get(`${c.district}/${n}`) ?? 0) > 1 ? `${n} (${ns})` : n,
      namespace: c.district,
      kind: c.kind,
      requestRate,
      errorRate,
      p95ms: p95.get(k) ?? 0,
      tier,
      silent,
      unmonitored,
      latencyBaselineMs: c.latencyBaselineMs,
    };
    services.push(s);
    keyOfService.set(s, k);
    const id = serviceId(s);
    idOf.set(k, id);
    if (!split(n)) {
      byName.set(n, id);
    }
    meta.set(id, {
      name: n,
      namespace: ns,
      shared: split(n),
      unattributed: ambiguous.has(n),
      district: c.district,
      kind: c.kind,
      inbound: inb,
      unmonitored,
    });
  }

  const edges: Edge[] = [];
  for (const [a, out] of edgeRate) {
    for (const [b, v] of out) {
      const from = idOf.get(a),
        to = idOf.get(b);
      if (from && to && from !== to && v > 0) {
        edges.push({ from, to, rate: v });
      }
    }
  }
  edges.sort((x, y) => (x.from + x.to < y.from + y.to ? -1 : 1));

  // New services are appended in key order, so viewers that start together agree on the order.
  // Inventory services are appended even when silent: the inventory is what keeps the city whole.
  for (const s of services) {
    const k = keyOfService.get(s)!;
    let e = regIndex.get(k);
    if (!e && (!s.silent || inventory.has(k))) {
      e = split(nameOfKey(k)) ? { n: nameOfKey(k), s: nsOfKey(k) } : { n: nameOfKey(k) };
      next.services.push(e);
      regIndex.set(k, e);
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
    if (scope && (!s.silent || inventory.has(k)) && !e.sc?.includes(scope)) {
      e.sc = [...(e.sc ?? []), scope];
    }
  }
  // Entries from before scopes were kept belong to the first scope they are loaded under.
  if (scope) {
    for (const e of next.services) {
      e.sc ??= [scope];
    }
  }
  // Placement priority is the registry order, including the services appended just now, so the
  // first load already lays the city out the way every later reload will.
  const order = new Map<RegistryEntry, number>();
  next.services.forEach((e, i) => order.set(e, i));
  for (const s of services) {
    const e = regIndex.get(keyOfService.get(s)!);
    if (e && order.has(e)) {
      s.createdAt = order.get(e)! + 1;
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
