import { mulberry32 } from '../util/hash';
import { serviceId, type Dataset, type Edge, type Service, type ServiceKind } from './types';

type Pool = Record<string, [string, ServiceKind][]>;

const POOL: Pool = {
  core: [
    ['edge-gateway', 'gateway'], ['service-registry', 'api'], ['config-api', 'api'], ['tenant-api', 'api'],
    ['core-db', 'database'], ['event-bus', 'worker'], ['scheduler', 'worker'], ['quota-api', 'api'],
    ['feature-flags', 'api'], ['audit-log', 'collector'], ['cache-redis', 'database'], ['metadata-api', 'api'],
  ],
  auth: [
    ['auth-gateway', 'gateway'], ['oauth-api', 'api'], ['token-service', 'api'], ['user-api', 'api'],
    ['session-store', 'database'], ['user-db', 'database'], ['mfa-api', 'api'], ['login-ui', 'frontend'],
    ['key-rotator', 'worker'], ['consent-api', 'api'],
  ],
  web: [
    ['web-portal', 'frontend'], ['open-data-hub-ui', 'frontend'], ['bff-api', 'api'], ['web-gateway', 'gateway'],
    ['cdn-purger', 'worker'], ['sitemap-builder', 'worker'], ['analytics-ui', 'frontend'], ['assets-api', 'api'],
    ['search-ui', 'frontend'], ['docs-site', 'frontend'],
  ],
  content: [
    ['tourism-api', 'api'], ['events-api', 'api'], ['poi-api', 'api'], ['media-api', 'api'],
    ['content-db', 'database'], ['media-store', 'database'], ['search-indexer', 'worker'], ['translation-api', 'api'],
    ['image-resizer', 'worker'], ['content-gateway', 'gateway'], ['weather-api', 'api'], ['article-api', 'api'],
  ],
  mobility: [
    ['parking-api', 'api'], ['traffic-api', 'api'], ['transit-api', 'api'], ['charging-api', 'api'],
    ['mobility-db', 'database'], ['timeseries-db', 'database'], ['route-planner', 'worker'], ['bike-share-api', 'api'],
    ['mobility-gateway', 'gateway'], ['sensor-api', 'api'], ['journey-ui', 'frontend'],
  ],
  ingestion: [
    ['sensor-collector', 'collector'], ['log-collector', 'collector'], ['etl-worker', 'worker'], ['import-worker', 'worker'],
    ['raw-store', 'database'], ['kafka', 'database'], ['dedup-worker', 'worker'], ['metrics-collector', 'collector'],
    ['geo-enricher', 'worker'], ['validator', 'worker'], ['archive-db', 'database'],
  ],
};

/** Namespaces that only show up through "add service", to exercise new districts. */
const EXTRA: Pool = {
  billing: [['billing-api', 'api'], ['invoice-worker', 'worker'], ['billing-db', 'database'], ['pricing-api', 'api']],
  notify: [['notify-api', 'api'], ['mailer', 'worker'], ['push-gateway', 'gateway'], ['notify-db', 'database']],
};

const RATE: Record<ServiceKind, [number, number]> = {
  gateway: [300, 3000],
  frontend: [5, 300],
  api: [1, 800],
  database: [10, 1500],
  worker: [0.05, 5],
  collector: [40, 2000],
};

const WEIGHT: Record<string, number> = { core: 1.1, auth: 0.8, web: 0.9, content: 1.2, mobility: 1, ingestion: 1 };

function logUniform(rnd: () => number, [lo, hi]: [number, number]): number {
  const v = Math.exp(Math.log(lo) + rnd() * (Math.log(hi) - Math.log(lo)));
  return v < 10 ? Math.round(v * 100) / 100 : Math.round(v);
}

function makeService(rnd: () => number, namespace: string, name: string, kind: ServiceKind, createdAt: number): Service {
  const errorRate = rnd() < 0.85 ? rnd() * 0.01 : 0.02 + rnd() * 0.15;
  const p95ms = Math.round(kind === 'database' ? 2 + rnd() * 40 : kind === 'worker' ? 200 + rnd() * 3000 : 15 + rnd() * rnd() * 900);
  return { namespace, name, kind, requestRate: logUniform(rnd, RATE[kind]), errorRate: Math.round(errorRate * 1e4) / 1e4, p95ms, createdAt };
}

const EPOCH = Date.UTC(2024, 0, 1);

export function generateDataset(seed: number, count = 45): Dataset {
  const rnd = mulberry32(seed);
  const names = Object.keys(POOL);
  const shuffled: Record<string, [string, ServiceKind][]> = {};
  for (const ns of names) shuffled[ns] = shuffle(rnd, POOL[ns].slice());
  // The gateway of each namespace is created first, the rest in random order.
  for (const ns of names) shuffled[ns].sort((a, b) => Number(b[1] === 'gateway') - Number(a[1] === 'gateway'));

  const services: Service[] = [];
  const taken: Record<string, number> = Object.fromEntries(names.map((n) => [n, 0]));
  let t = EPOCH;
  const capacity = names.reduce((a, n) => a + POOL[n].length, 0);
  while (services.length < Math.min(count, capacity)) {
    const ns = weighted(rnd, names.filter((n) => taken[n] < shuffled[n].length), (n) => WEIGHT[n] ?? 1);
    const [name, kind] = shuffled[ns][taken[ns]++];
    t += 3600_000 * (1 + Math.floor(rnd() * 48));
    services.push(makeService(rnd, ns, name, kind, t));
  }
  seedIncidents(services, seed);
  return { services, edges: buildEdges(services, seed) };
}

/**
 * A few services start out unhealthy so the demo shows every state: three slow or erroring
 * (smoke), two burning, one burnt out (failing with no traffic left). Everyone else is healthy.
 */
function seedIncidents(services: Service[], seed: number): void {
  const rnd = mulberry32(seed * 7919 + 13);
  for (const s of services) s.errorRate = Math.min(s.errorRate, 0.008);
  const order = shuffle(rnd, services.filter((s) => s.kind !== 'database').slice());
  const set = (s: Service | undefined, errorRate: number, p95Factor: number, requestRate?: number) => {
    if (!s) return;
    s.errorRate = errorRate;
    s.p95ms = Math.round(s.p95ms * p95Factor);
    if (requestRate !== undefined) s.requestRate = requestRate;
  };
  set(order[0], 0.18, 3);
  set(order[1], 0.12, 2);
  set(order[2], 0.035, 1);
  set(order[3], 0.012, 4);
  set(order[4], 0.045, 1.5);
  set(order[5], 0.6, 1, 0);
}

/** Adds one plausible service (new namespaces appear occasionally) and rebuilds the call graph. */
export function addRandomService(ds: Dataset, seed: number): Dataset {
  const rnd = mulberry32(seed ^ 0x9e3779b9);
  const have = new Set(ds.services.map(serviceId));
  const candidates: [string, string, ServiceKind][] = [];
  const pools = { ...POOL, ...EXTRA };
  for (const [ns, list] of Object.entries(pools)) for (const [n, k] of list) if (!have.has(`${ns}/${n}`)) candidates.push([ns, n, k]);
  const existingNs = new Set(ds.services.map((s) => s.namespace));
  let ns: string, name: string, kind: ServiceKind;
  if (candidates.length) {
    const pick = weighted(rnd, candidates, ([n]) => (existingNs.has(n) ? 1 : 0.35));
    [ns, name, kind] = pick;
  } else {
    const base = ds.services[Math.floor(rnd() * ds.services.length)];
    ns = base.namespace;
    kind = (['api', 'worker', 'api', 'database'] as ServiceKind[])[Math.floor(rnd() * 4)];
    let i = 2;
    while (have.has(`${ns}/${kind}-${i}`)) i++;
    name = `${kind}-${i}`;
  }
  const last = ds.services.reduce((a, s) => Math.max(a, s.createdAt ?? 0), EPOCH);
  const services = [...ds.services, makeService(rnd, ns, name, kind, last + 3600_000)];
  return { services, edges: buildEdges(services, seed) };
}

/**
 * Plausible call graph: frontends -> gateways -> apis -> databases, workers read/write stores,
 * collectors receive from many. Rates derive from callee load so busy services have busy edges.
 */
export function buildEdges(services: Service[], seed: number): Edge[] {
  const rnd = mulberry32(seed * 31 + 7);
  const byNs = new Map<string, Service[]>();
  for (const s of services) (byNs.get(s.namespace) ?? byNs.set(s.namespace, []).get(s.namespace)!).push(s);
  const of = (ns: string | null, k: ServiceKind) => services.filter((s) => s.kind === k && (ns === null || s.namespace === ns));
  const edges = new Map<string, Edge>();
  const add = (a: Service, b: Service, frac: number) => {
    if (a === b) return;
    const key = `${serviceId(a)}>${serviceId(b)}`;
    const rate = Math.max(0.05, Math.round(Math.min(a.requestRate, b.requestRate) * frac * 100) / 100);
    if (!edges.has(key)) edges.set(key, { from: serviceId(a), to: serviceId(b), rate });
  };
  const any = <T>(xs: T[]) => (xs.length ? xs[Math.floor(rnd() * xs.length)] : undefined);
  const edgeGw = any(of(null, 'gateway').filter((s) => s.namespace === 'core')) ?? any(of(null, 'gateway'));
  const authApi = any(of('auth', 'api'));

  for (const [ns, list] of byNs) {
    const gws = list.filter((s) => s.kind === 'gateway');
    const apis = list.filter((s) => s.kind === 'api');
    const dbs = list.filter((s) => s.kind === 'database');
    for (const s of list) {
      switch (s.kind) {
        case 'frontend': {
          const gw = any(gws) ?? edgeGw;
          if (gw) add(s, gw, 0.6);
          if (rnd() < 0.5) { const a = any(of(null, 'api')); if (a) add(s, a, 0.2); }
          break;
        }
        case 'gateway':
          for (const a of apis) if (rnd() < 0.8) add(s, a, 0.3 + rnd() * 0.4);
          if (edgeGw && s !== edgeGw && rnd() < 0.7) add(edgeGw, s, 0.4);
          break;
        case 'api': {
          const db = any(dbs) ?? any(of(null, 'database'));
          if (db) add(s, db, 0.7);
          if (authApi && ns !== 'auth' && rnd() < 0.45) add(s, authApi, 0.3);
          if (rnd() < 0.3) { const other = any(apis); if (other) add(s, other, 0.15); }
          break;
        }
        case 'worker': {
          const db = any(dbs) ?? any(of(null, 'database'));
          if (db) add(s, db, 1);
          if (rnd() < 0.5) { const a = any(of(null, 'api')); if (a) add(s, a, 1); }
          break;
        }
        case 'collector': {
          const db = any(dbs) ?? any(of(null, 'database'));
          if (db) add(s, db, 0.9);
          break;
        }
        case 'database':
          break;
      }
    }
  }
  // Telemetry: random services report to collectors.
  for (const c of of(null, 'collector')) {
    for (const s of services) if (s !== c && s.kind !== 'database' && rnd() < 0.12) add(s, c, 0.05 + rnd() * 0.1);
  }
  return [...edges.values()];
}

function shuffle<T>(rnd: () => number, a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function weighted<T>(rnd: () => number, xs: T[], w: (x: T) => number): T {
  const total = xs.reduce((a, x) => a + w(x), 0);
  let r = rnd() * total;
  for (const x of xs) if ((r -= w(x)) <= 0) return x;
  return xs[xs.length - 1];
}
