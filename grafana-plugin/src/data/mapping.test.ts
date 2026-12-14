import { FieldType, dataFrameFromJSON, toDataFrame, type DataFrame, type DataFrameJSON } from '@grafana/data';
import { IncidentTracker } from '@city/model/incidents';
import { createLayout } from '@city/layout/layout';
import fixture from '../__fixtures__/devscw-red.json';
import inventoryFixture from '../__fixtures__/devscw-inventory.json';
import rulesFixture from '../__fixtures__/devscw-rules.json';
import { frameRows } from './frames';
import { mapToDataset, tierScaleFn, type RoleRows } from './mapping';
import { emptyRegistry, type Registry } from './registry';
import { framesByRole, isTracedInventory, roleOfRefId } from './roles';
import { Classifier, GENERIC_RULES, rulesFor, type DistrictRule } from './rules';
import { routeOf, spansOf, traceIds } from './traces';

const RULES = rulesFixture as DistrictRule[];
const results = {
  ...(fixture as unknown as { results: Record<string, DataFrameJSON[]> }).results,
  ...(inventoryFixture as unknown as { results: Record<string, DataFrameJSON[]> }).results,
};
const framesOf = (ref: string): DataFrame[] => results[ref].map((f) => ({ ...dataFrameFromJSON(f), refId: ref }));
const allFrames = () => ['rate', 'errors', 'p95', 'edges', 'edgeErrors'].flatMap(framesOf);

function rows(): RoleRows {
  const by = framesByRole(allFrames(), {});
  return {
    rate: by.rate.flatMap(frameRows),
    errors: by.errors.flatMap(frameRows),
    p95: by.p95.flatMap(frameRows),
    edges: by.edges.flatMap(frameRows),
    edgeErrors: by.edgeErrors.flatMap(frameRows),
  };
}

/** RED rows plus the recorded inventory: kube-state-metrics workloads and services traced over a day. */
function rowsWithInventory(withTraced = true): RoleRows {
  const by = framesByRole(
    [...allFrames(), ...framesOf('inventory'), ...(withTraced ? framesOf('inventoryTraces') : [])],
    {}
  );
  return {
    ...rows(),
    inventory: by.inventory.filter((f) => !isTracedInventory(f.refId, {})).flatMap(frameRows),
    tracedInventory: by.inventory.filter((f) => isTracedInventory(f.refId, {})).flatMap(frameRows),
  };
}

const mapCustom = (reg: Registry = emptyRegistry()) => mapToDataset(rows(), { rules: RULES, tierScale: 'auto' }, reg);
const svc = (m: ReturnType<typeof mapCustom>, name: string) => m.dataset.services.find((s) => s.name === name)!;

describe('frames', () => {
  it('reads the recorded dev-scw frames (one frame per series)', () => {
    const r = rows();
    expect(r.rate.length).toBeGreaterThanOrEqual(60);
    expect(r.edges.length).toBeGreaterThanOrEqual(100);
    expect(r.rate.every((x) => x.labels.service && Number.isFinite(x.value))).toBe(true);
    expect(r.edges[0].labels).toHaveProperty('client');
  });

  it('reads table-shaped frames too', () => {
    const f = toDataFrame({
      refId: 'rate',
      fields: [
        { name: 'Time', type: FieldType.time, values: [1, 1] },
        { name: 'service', type: FieldType.string, values: ['a', 'b'] },
        { name: 'Value #rate', type: FieldType.number, values: [0.5, 2] },
      ],
    });
    expect(frameRows(f)).toEqual([
      { labels: { service: 'a' }, value: 0.5 },
      { labels: { service: 'b' }, value: 2 },
    ]);
  });
});

describe('roles', () => {
  const f = (refId: string) => toDataFrame({ refId, fields: [{ name: 'Value', type: FieldType.number, values: [1] }] });

  it('matches refIds named like the role, then A..F in order, then explicit options', () => {
    const named = framesByRole([f('rate'), f('edges')], {});
    expect(named.rate[0].refId).toBe('rate');
    expect(named.edges[0].refId).toBe('edges');
    const letters = framesByRole([f('A'), f('B'), f('C'), f('D'), f('E')], {});
    expect([
      letters.rate[0].refId,
      letters.errors[0].refId,
      letters.p95[0].refId,
      letters.edges[0].refId,
      letters.edgeErrors[0].refId,
    ]).toEqual(['A', 'B', 'C', 'D', 'E']);
    const explicit = framesByRole([f('A'), f('X')], { roleRate: 'X' });
    expect(explicit.rate[0].refId).toBe('X');
    expect(explicit.errors[0].refId).toBe('A');
  });
});

describe('district rules', () => {
  it('custom rules from the dashboard group the real services by convention', () => {
    const m = mapCustom();
    const d = (n: string) => svc(m, n).namespace;
    expect(d('dc-sta-siri-lite')).toBe('collectors');
    expect(d('tr-parking-valgardena')).toBe('transformers');
    expect(d('raw-writer')).toBe('core');
    expect(d('router')).toBe('core');
    const inDistrict = (district: string) => m.dataset.services.filter((s) => s.namespace === district).length;
    expect(inDistrict('identity')).toBe(1);
    expect(inDistrict('catalog')).toBeGreaterThanOrEqual(4);
    expect(d('mongo-raw-data-table')).toBe('storage');
    expect(svc(m, 'mongo-raw-data-table').kind).toBe('database');
    // Database edges make uninstrumented peers databases even without a mongo- prefix.
    expect(svc(m, 'content-api').kind).toBe('database');
    // Messaging hubs become gateways (stations); collectors are industrial collectors.
    expect(svc(m, 'router').kind).toBe('gateway');
    expect(svc(m, 'raw-writer').kind).toBe('gateway');
    expect(svc(m, 'dc-sta-siri-lite').kind).toBe('collector');
    expect(m.dataset.styles).toMatchObject({
      collectors: 'industrial',
      transformers: 'residential',
      core: 'downtown',
      catalog: 'commercial',
      storage: 'industrial',
    });
    // The virtual "user" root of the service graph is not a building.
    expect(m.byName.has('user')).toBe(false);
  });

  it('generic preset uses the name prefix and a databases district', () => {
    const m = mapToDataset(rows(), { rules: GENERIC_RULES, tierScale: 'auto' }, emptyRegistry());
    const d = (n: string) => m.dataset.services.find((s) => s.name === n)!.namespace;
    expect(d('dc-sta-siri-lite')).toBe('dc');
    expect(d('tr-parking-valgardena')).toBe('tr');
    expect(d('mongo-raw-data-table')).toBe('databases');
    expect(d('router')).toBe('other');
  });

  it('uses a namespace label when present and skips rules that need one when absent', () => {
    const c = new Classifier(GENERIC_RULES);
    expect(c.classify('checkout-api', null, 'shop').district).toBe('shop');
    expect(c.classify('checkout-api', null, undefined).district).toBe('checkout');
    expect(c.classify('mongo', 'database', 'shop').district).toBe('databases');
  });

  it('rejects broken custom rules with a message and falls back', () => {
    expect(rulesFor('custom', '[{"match": "("}]').error).toMatch(/District rules/);
    expect(rulesFor('custom', '[{"match": "^a", "district": "A"}]').rules).toHaveLength(1);
  });

  it('falls back to generic for a preset saved by an older version', () => {
    expect(rulesFor('retired-preset' as never, undefined).rules).toBe(GENERIC_RULES);
  });
});

describe('tiers', () => {
  it('auto scale spreads 0.003..7 req/s over all five tiers', () => {
    const m = mapCustom();
    const tiers = new Set(m.dataset.services.filter((s) => !s.silent).map((s) => s.tier));
    expect(tiers.size).toBe(5);
    const top = m.dataset.services.reduce((a, s) => (s.requestRate > a.requestRate ? s : a));
    expect(top.tier).toBe(4);
  });

  it('decade scale puts nearly all real services in the lowest tiers', () => {
    const m = mapToDataset(rows(), { rules: RULES, tierScale: 'absolute' }, emptyRegistry());
    expect(m.dataset.services.filter((s) => (s.tier ?? 0) >= 2).length).toBe(0);
  });

  it('custom range and hysteresis', () => {
    const f = tierScaleFn({ rules: [], tierScale: 'custom', tierMin: 0.01, tierMax: 100 }, []);
    expect(Math.floor(f(0.01))).toBe(0);
    expect(Math.floor(f(1))).toBe(2);
    // A service registered at tier 2 stays there when its rate wobbles just over the boundary.
    const base = mapCustom();
    const name = base.dataset.services.find((s) => s.tier === 2)!.name;
    const reg: Registry = { v: 1, services: [{ n: name, t: 1 }] };
    const again = mapCustom(reg);
    expect(svc(again, name).tier).toBe(1);
  });
});

describe('health', () => {
  it('feeds error rates, p95 and edge failures into the incident states', () => {
    const m = mapCustom();
    const rw = svc(m, 'raw-writer');
    expect(rw.errorRate).toBeGreaterThan(0);
    // content-api is only seen through the graph; its failed edges count as its errors.
    expect(svc(m, 'content-api').errorRate).toBeGreaterThan(0);
    expect(svc(m, 'tr-parking-valgardena').p95ms).toBeGreaterThan(10);
    const t = new IncidentTracker();
    t.settle(m.dataset.services);
    const conds = new Set([...t.incidents.values()].map((i) => i.condition));
    expect(conds.has('healthy')).toBe(true);
    // Batch jobs (baseline 60 s) do not burn for minute-long runs.
    expect(t.incidents.get('collectors/dc-sta-siri-lite')!.condition).toBe('healthy');
  });

  it('a known service without traffic goes dark, never burnt', () => {
    const reg: Registry = { v: 1, services: [{ n: 'gone-away', k: 'api', t: 3 }] };
    const m = mapCustom(reg);
    const s = svc(m, 'gone-away');
    expect(s.silent).toBe(true);
    expect(s.tier).toBe(3);
    const t = new IncidentTracker();
    for (let k = 0; k < 200; k++) {
      t.update(m.dataset.services, 0.5);
    }
    expect(t.incidents.get('apps/gone-away')!.condition).toBe('dark');
  });

  it('a slow service never burns out, a failing one does', () => {
    const base = { namespace: 'n', kind: 'api' as const, requestRate: 0.003, p95ms: 100 };
    const slow = { ...base, name: 'slow', errorRate: 0, p95ms: 250 * 20 };
    const failing = { ...base, name: 'failing', errorRate: 0.5 };
    const t = new IncidentTracker();
    for (let k = 0; k < 200; k++) {
      t.update([slow, failing], 0.5);
    }
    expect(t.incidents.get('n/slow')!.condition).toBe('burning');
    expect(t.incidents.get('n/failing')!.condition).toBe('burnt');
  });
});

describe('registry', () => {
  it('records first-seen order and keeps the city stable across reloads', () => {
    const first = mapCustom();
    const names = first.registry.services.map((e) => e.n);
    expect(names).toEqual([...names].sort());
    const second = mapCustom(first.registry);
    expect(second.registry.services.map((e) => e.n)).toEqual(names);
    expect(createLayout(second.dataset.services, { styles: second.dataset.styles }).buildings).toEqual(
      createLayout(first.dataset.services, { styles: first.dataset.styles }).buildings
    );
  });

  it('new services are appended and do not move existing buildings', () => {
    const r = rows();
    const late = [...new Set(r.rate.map((x) => x.labels.service))].sort()[0];
    const without = {
      ...r,
      rate: r.rate.filter((x) => x.labels.service !== late),
      edges: r.edges.filter((x) => x.labels.client !== late && x.labels.server !== late),
    };
    const a = mapToDataset(without, { rules: RULES, tierScale: 'auto' }, emptyRegistry());
    const b = mapToDataset(r, { rules: RULES, tierScale: 'auto' }, a.registry);
    expect(b.registry.services[b.registry.services.length - 1].n).toBe(late);
    const la = createLayout(a.dataset.services, { styles: a.dataset.styles });
    const lb = createLayout(b.dataset.services, { styles: b.dataset.styles });
    for (const [id, p] of Object.entries(la.buildings)) {
      if (lb.buildings[id].tier === p.tier) {
        expect(lb.buildings[id].plotId).toBe(p.plotId);
      }
    }
  });
});

describe('roles with several queries', () => {
  const f = (refId: string) => toDataFrame({ refId, fields: [{ name: 'Value', type: FieldType.number, values: [1] }] });

  it('a refId names its role by prefix; the longest role wins', () => {
    expect(roleOfRefId('rate')).toBe('rate');
    expect(roleOfRefId('rateSpans')).toBe('rate');
    expect(roleOfRefId('rate_http')).toBe('rate');
    expect(roleOfRefId('rates')).toBeNull();
    expect(roleOfRefId('edgeErrors')).toBe('edgeErrors');
    expect(roleOfRefId('edges2')).toBe('edges');
    expect(roleOfRefId('inventoryTraces')).toBe('inventory');
    expect(roleOfRefId('A')).toBeNull();
  });

  it('collects every query of a role; inventory never takes a letter', () => {
    const by = framesByRole([f('rate'), f('rate2'), f('inventory'), f('inventoryK8s'), f('A')], {});
    expect(by.rate.map((x) => x.refId)).toEqual(['rate', 'rate2']);
    expect(by.inventory.map((x) => x.refId)).toEqual(['inventory', 'inventoryK8s']);
    expect(by.errors.map((x) => x.refId)).toEqual(['A']);
    const explicit = framesByRole([f('X'), f('Y'), f('inventory')], { roleInventory: 'X, Y' });
    expect(explicit.inventory.map((x) => x.refId)).toEqual(['X', 'Y']);
  });

  it('merges several queries per service: rates add up, p95 takes the worst', () => {
    const row = (service: string, value: number) => ({ labels: { service }, value });
    const m = mapToDataset(
      {
        rate: [row('a', 1), row('a', 2), row('b', 1)],
        errors: [row('a', 0.3)],
        p95: [row('a', 0.2), row('a', 0.9)],
        edges: [],
        edgeErrors: [],
        inventory: [row('a', 1), row('c', 1)],
      },
      { rules: GENERIC_RULES, tierScale: 'auto' },
      emptyRegistry()
    );
    const a = m.dataset.services.find((s) => s.name === 'a')!;
    expect(a.requestRate).toBe(3);
    expect(a.errorRate).toBeCloseTo(0.1);
    expect(a.p95ms).toBe(900);
    expect(m.dataset.services.map((s) => s.name)).toEqual(['a', 'b', 'c']);
  });

  it('with an inventory, the registry keeps order but not services that left the scope', () => {
    const row = (service: string, value: number) => ({ labels: { service }, value });
    const at = (inventory: string[], rate: string[] = []): RoleRows => ({
      rate: rate.map((n) => row(n, 1)),
      errors: [],
      p95: [],
      edges: [],
      edgeErrors: [],
      inventory: inventory.map((n) => row(n, 1)),
    });
    const opts = { rules: GENERIC_RULES, tierScale: 'auto' as const };
    const all = mapToDataset(at(['a', 'monitor', 'z']), opts, emptyRegistry());
    const narrow = mapToDataset(at(['a', 'z']), opts, all.registry);
    expect(narrow.dataset.services.map((s) => s.name)).toEqual(['a', 'z']);
    expect(narrow.registry.services.map((e) => e.n)).toEqual(['a', 'monitor', 'z']);
    const order = (m: typeof all) => Object.fromEntries(m.dataset.services.map((s) => [s.name, s.createdAt]));
    expect(order(narrow)).toEqual({ a: order(all).a, z: order(all).z });
    // Without an inventory the registry still keeps quiet services alive.
    const bare = mapToDataset(at([], ['a']), opts, all.registry);
    expect(bare.dataset.services.map((s) => s.name)).toEqual(['a', 'monitor', 'z']);
  });

  it('traced inventory queries are recognised by refId or option', () => {
    expect(isTracedInventory('inventoryTraces', {})).toBe(true);
    expect(isTracedInventory('inventorySpans', {})).toBe(true);
    expect(isTracedInventory('inventory', {})).toBe(false);
    expect(isTracedInventory('inventory', { inventoryTraced: 'inventory' })).toBe(true);
    expect(isTracedInventory('inventoryTraces', { inventoryTraced: 'other' })).toBe(false);
  });
});

describe('inventory (recorded kube-state-metrics + 7-day span metrics)', () => {
  const mapInv = (reg: Registry = emptyRegistry(), withTraced = true) =>
    mapToDataset(rowsWithInventory(withTraced), { rules: RULES, tierScale: 'auto' }, reg);
  const count = (m: ReturnType<typeof mapInv>, prefix: string) => {
    const l = m.dataset.services.filter((s) => s.name.startsWith(prefix));
    return {
      all: l.length,
      active: l.filter((s) => !s.silent).length,
      idle: l.filter((s) => s.silent && !s.unmonitored).length,
      unmonitored: l.filter((s) => s.unmonitored).length,
    };
  };

  it('reads the recorded workloads with a service and namespace label', () => {
    const r = rowsWithInventory();
    expect(r.inventory!.length).toBe(180);
    expect(r.inventory!.every((x) => x.labels.service && x.labels.namespace)).toBe(true);
    expect(r.tracedInventory!.length).toBeGreaterThanOrEqual(100);
  });

  it('every workload gets a building, whether it has traffic or not', () => {
    const m = mapInv();
    const names = new Set(m.dataset.services.map((s) => s.name));
    for (const x of rowsWithInventory().inventory!) {
      expect(names.has(x.labels.service)).toBe(true);
    }
    const tr = count(m, 'tr-'),
      dc = count(m, 'dc-');
    expect(tr.all + dc.all).toBeGreaterThanOrEqual(121);
    // Active in the hour, traced over the day but idle now, and never traced at all.
    expect(tr.active).toBeGreaterThan(20);
    expect(tr.idle).toBeGreaterThan(5);
    expect(tr.unmonitored).toBeGreaterThan(5);
    expect(dc.unmonitored).toBeGreaterThan(5);
    expect(tr.active + tr.idle + tr.unmonitored).toBe(tr.all);
  });

  it('without the traced inventory, rarely active services count as untraced until seen', () => {
    const withTraced = count(mapInv(), 'tr-');
    const without = count(mapInv(emptyRegistry(), false), 'tr-');
    expect(without.unmonitored).toBeGreaterThan(withTraced.unmonitored);
    expect(without.active).toBe(withTraced.active);
  });

  it('inventory names land in the same districts as traced ones', () => {
    const m = mapInv();
    for (const s of m.dataset.services) {
      if (s.name.startsWith('tr-')) {
        expect(s.namespace).toBe('transformers');
      }
      if (s.name.startsWith('dc-')) {
        expect(s.namespace).toBe('collectors');
      }
    }
    expect(svc(m, 'mongodb').namespace).toBe('storage');
  });

  it('a service without traces never burns, whatever its numbers say', () => {
    const m = mapInv();
    const quiet = m.dataset.services.filter((s) => s.unmonitored);
    expect(quiet.length).toBeGreaterThan(20);
    const t = new IncidentTracker();
    const hot = quiet.map((s) => ({ ...s, errorRate: 0.9, p95ms: 1e6 }));
    for (let k = 0; k < 200; k++) {
      t.update(hot, 0.5);
    }
    const conds = new Set(hot.map((s) => t.incidents.get(`${s.namespace}/${s.name}`)!.condition));
    expect([...conds]).toEqual(['unmonitored']);
    for (const inc of t.incidents.values()) {
      expect(inc.fire).toBe(0);
      expect(inc.smoke).toBe(0);
    }
    expect(m.meta.get(`${quiet[0].namespace}/${quiet[0].name}`)!.unmonitored).toBe(true);
  });

  it('feeds the registry: appended in name order, flagged until traced, then traced for good', () => {
    const m = mapInv();
    const names = m.registry.services.map((e) => e.n);
    expect(names).toEqual([...names].sort());
    expect(names.length).toBe(m.dataset.services.length);
    const quiet = m.dataset.services.find((s) => s.unmonitored)!.name;
    expect(m.registry.services.find((e) => e.n === quiet)!.u).toBe(1);
    const r = rowsWithInventory();
    const seen = mapToDataset(
      { ...r, rate: [...r.rate, { labels: { service: quiet }, value: 0.5 }] },
      { rules: RULES, tierScale: 'auto' },
      m.registry
    );
    expect(seen.registry.services.find((e) => e.n === quiet)!.u).toBeUndefined();
    const later = mapToDataset(r, { rules: RULES, tierScale: 'auto' }, seen.registry);
    const s = later.dataset.services.find((x) => x.name === quiet)!;
    expect(s.unmonitored).toBe(false);
    expect(s.silent).toBe(true);
  });

  it('adding the inventory to a running city only appends and moves nothing', () => {
    const before = mapCustom();
    const after = mapInv(before.registry);
    const prefix = before.registry.services.map((e) => e.n);
    expect(after.registry.services.slice(0, prefix.length).map((e) => e.n)).toEqual(prefix);
    const la = createLayout(before.dataset.services, { styles: before.dataset.styles });
    const lb = createLayout(after.dataset.services, { previous: la, styles: after.dataset.styles });
    for (const [id, p] of Object.entries(la.buildings)) {
      expect(lb.buildings[id]).toMatchObject({ plotId: p.plotId, model: p.model, x: p.x, z: p.z });
    }
  });

  it('is deterministic: the same data and registry give the same city', () => {
    const a = mapInv();
    const b = mapInv();
    expect(b.registry).toEqual(a.registry);
    expect(b.dataset).toEqual(a.dataset);
    const again = mapInv(a.registry);
    expect(again.registry).toEqual(a.registry);
    expect(createLayout(again.dataset.services, { styles: again.dataset.styles }).buildings).toEqual(
      createLayout(a.dataset.services, { styles: a.dataset.styles }).buildings
    );
  });
});

describe('trace walkers', () => {
  it('turns a Tempo trace into door-to-door hops with waits and errors', () => {
    const span = (service: string, start: number, ms: number, code = 0) => ({
      resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
      scopeSpans: [
        {
          spans: [
            { startTimeUnixNano: String(start * 1e6), endTimeUnixNano: String((start + ms) * 1e6), status: { code } },
          ],
        },
      ],
    });
    const res = { batches: [span('router', 0, 5), span('tr-a', 10, 2000), span('raw-data-bridge', 20, 30, 2)] };
    const byName = new Map([
      ['router', 'core/router'],
      ['tr-a', 'transformers/tr-a'],
      ['raw-data-bridge', 'core/raw-data-bridge'],
    ]);
    const route = routeOf(spansOf(res), byName)!;
    expect(route.map((h) => h.service)).toEqual(['core/router', 'transformers/tr-a', 'core/raw-data-bridge']);
    expect(route[1].wait).toBeGreaterThan(route[0].wait);
    expect(route[2].error).toBe(true);
    // Tempo's v2 API wraps the same payload in { trace }.
    expect(routeOf(spansOf({ trace: res }), byName)).toEqual(route);
    expect(spansOf({ trace: {} })).toEqual([]);
    const search = toDataFrame({
      fields: [{ name: 'traceID', type: FieldType.string, values: ['abc', 'def', 'abc'] }],
    });
    expect(traceIds([search])).toEqual(['0'.repeat(29) + 'abc', '0'.repeat(29) + 'def']);
  });
});
