import { FieldType, toDataFrame } from '@grafana/data';
import { frameRows, type Row } from './frames';
import { hasData, mapToDataset, type MappingOptions, type RoleRows } from './mapping';
import { emptyRegistry, type Registry } from './registry';
import { GENERIC_RULES } from './rules';

const OPTS: MappingOptions = { rules: GENERIC_RULES, tierScale: 'auto' };
const row = (labels: Record<string, string>, value: number): Row => ({ labels, value });
const rowsOf = (r: Partial<RoleRows>): RoleRows => ({ rate: [], errors: [], p95: [], edges: [], edgeErrors: [], ...r });
const svc = (m: ReturnType<typeof mapToDataset>, name: string, district?: string) =>
  m.dataset.services.filter((s) => s.name === name && (!district || s.namespace === district));

describe('no data', () => {
  // What Grafana's Prometheus data source returns for an instant query with an empty result.
  const emptyInstant = toDataFrame({
    refId: 'rate',
    fields: [
      { name: 'Time', type: FieldType.time, values: [] },
      { name: 'Value', type: FieldType.number, values: [] },
    ],
  });

  it('an empty result of the README queries (fields, no rows) has no rows', () => {
    expect(frameRows(emptyInstant)).toEqual([]);
    const table = toDataFrame({
      refId: 'rate',
      fields: [
        { name: 'Time', type: FieldType.time, values: [] },
        { name: 'service', type: FieldType.string, values: [] },
        { name: 'Value', type: FieldType.number, values: [] },
      ],
    });
    expect(frameRows(table)).toEqual([]);
    expect(hasData(rowsOf({ rate: frameRows(emptyInstant) }))).toBe(false);
  });

  it('a lone value without labels is no data, not a service', () => {
    const lone = toDataFrame({
      refId: 'rate',
      fields: [
        { name: 'Time', type: FieldType.time, values: [1] },
        { name: 'Value', type: FieldType.number, values: [0] },
      ],
    });
    expect(hasData(rowsOf({ rate: frameRows(lone) }))).toBe(false);
    expect(hasData(rowsOf({ edges: [row({ client: 'a' }, 1)] }))).toBe(false);
    expect(hasData(rowsOf({ errors: [row({ service: 'a' }, 1)] }))).toBe(false);
  });

  it('a rate row, an edge or an inventory row is data', () => {
    expect(hasData(rowsOf({ rate: [row({ service: 'a' }, 0)] }))).toBe(true);
    expect(hasData(rowsOf({ edges: [row({ client: 'a', server: 'b' }, 1)] }))).toBe(true);
    expect(hasData(rowsOf({ inventory: [row({ service: 'a', namespace: 'x' }, 1)] }))).toBe(true);
  });

  it('mapped without rows, every remembered building is dark and nothing burns', () => {
    const live = mapToDataset(
      rowsOf({ rate: [row({ service: 'a' }, 2), row({ service: 'b' }, 3)], errors: [row({ service: 'a' }, 2)] }),
      OPTS,
      emptyRegistry()
    );
    expect(svc(live, 'a')[0].errorRate).toBe(1);
    const none = mapToDataset(rowsOf({}), OPTS, live.registry);
    expect(none.dataset.services.map((s) => [s.name, s.silent, s.errorRate, s.requestRate])).toEqual([
      ['a', true, 0, 0],
      ['b', true, 0, 0],
    ]);
  });
});

describe('services with the same name in several namespaces', () => {
  const rate = [
    row({ service: 'api', k8s_namespace_name: 'shop' }, 10),
    row({ service: 'api', k8s_namespace_name: 'billing' }, 10),
    row({ service: 'web', k8s_namespace_name: 'shop' }, 5),
  ];
  const errors = [
    row({ service: 'api', k8s_namespace_name: 'shop' }, 8),
    row({ service: 'api', k8s_namespace_name: 'billing' }, 0),
  ];

  it('are one building per namespace, never averaged', () => {
    const m = mapToDataset(rowsOf({ rate, errors }), OPTS, emptyRegistry());
    const api = svc(m, 'api');
    expect(api.map((s) => [s.namespace, s.errorRate])).toEqual([
      ['billing', 0],
      ['shop', 0.8],
    ]);
    expect(new Set(m.dataset.services.map((s) => `${s.namespace}/${s.name}`)).size).toBe(3);
    const meta = [...m.meta.values()].find((x) => x.name === 'api' && x.namespace === 'shop')!;
    expect(meta).toMatchObject({ shared: true, district: 'shop' });
    expect(m.byName.has('api')).toBe(false);
    expect(m.byName.has('web')).toBe(true);
  });

  it('errors without a namespace label for a shared name are left out and flagged', () => {
    const m = mapToDataset(rowsOf({ rate, errors: [row({ service: 'api' }, 8)] }), OPTS, emptyRegistry());
    expect(svc(m, 'api').map((s) => s.errorRate)).toEqual([0, 0]);
    expect([...m.meta.values()].filter((x) => x.name === 'api').every((x) => x.unattributed)).toBe(true);
    expect([...m.meta.values()].find((x) => x.name === 'web')!.unattributed).toBe(false);
  });

  it('edges attach to the namespace of the other end, or to their own client_/server_ namespace label', () => {
    const edges = [
      row({ client: 'web', server: 'api' }, 4),
      row({ client: 'gateway', server: 'api', server_k8s_namespace_name: 'billing' }, 2),
    ];
    const edgeErrors = [row({ client: 'web', server: 'api' }, 4)];
    const m = mapToDataset(rowsOf({ rate, errors, edges, edgeErrors }), OPTS, emptyRegistry());
    const ids = m.dataset.edges.map((e) => `${e.from}>${e.to}`).sort();
    expect(ids).toEqual(['other/gateway>billing/api', 'shop/web>shop/api']);
    expect(svc(m, 'api', 'shop')[0].errorRate).toBe(1);
    expect(svc(m, 'api', 'billing')[0].errorRate).toBe(0);
  });

  it('an edge whose end cannot be told apart is left out, not split or averaged', () => {
    const edges = [row({ client: 'cron', server: 'api' }, 4)];
    const edgeErrors = [row({ client: 'cron', server: 'api' }, 4)];
    const m = mapToDataset(rowsOf({ rate, edges, edgeErrors }), OPTS, emptyRegistry());
    expect(m.dataset.edges).toEqual([]);
    expect(svc(m, 'api').map((s) => s.errorRate)).toEqual([0, 0]);
    expect([...m.meta.values()].find((x) => x.name === 'api')!.unattributed).toBe(true);
  });

  it('two namespaces that land in one district get distinct buildings', () => {
    const rules = [{ match: '.*', district: 'all' }];
    const m = mapToDataset(rowsOf({ rate }), { ...OPTS, rules }, emptyRegistry());
    expect(m.dataset.services.map((s) => s.name).sort()).toEqual(['api (billing)', 'api (shop)', 'web']);
  });

  it('a single-namespace city keeps its registry; a second namespace takes a new plot', () => {
    const before = mapToDataset(rowsOf({ rate: [rate[0], rate[2]] }), OPTS, emptyRegistry());
    expect(before.registry.services.map((e) => [e.n, e.s])).toEqual([
      ['api', undefined],
      ['web', undefined],
    ]);
    const after = mapToDataset(rowsOf({ rate }), OPTS, before.registry);
    expect(after.registry.services.map((e) => [e.n, e.s])).toEqual([
      ['api', 'billing'],
      ['web', undefined],
      ['api', 'shop'],
    ]);
    // The old entry is kept as the first namespace in name order, so its priority stays.
    expect(svc(after, 'api', 'billing')[0].createdAt).toBe(1);
    expect(svc(after, 'web')[0].createdAt).toBe(2);
    // Once split, it stays split, and both are remembered without data.
    const quiet = mapToDataset(rowsOf({}), OPTS, after.registry);
    expect(svc(quiet, 'api').map((s) => s.namespace)).toEqual(['billing', 'shop']);
  });

  it('keeps old registries working unchanged when every name has one namespace', () => {
    const reg: Registry = {
      v: 1,
      services: [
        { n: 'web', k: 'api', t: 1 },
        { n: 'api', k: 'api', t: 2 },
      ],
    };
    const m = mapToDataset(rowsOf({ rate: [rate[0], rate[2]] }), OPTS, reg);
    expect(m.registry.services.map((e) => e.n)).toEqual(['web', 'api']);
    expect(m.registry.services.every((e) => e.s === undefined && e.sc === undefined)).toBe(true);
    expect(svc(m, 'web')[0].createdAt).toBe(1);
  });
});

describe('variable scope', () => {
  const at = (ns: string, names: string[]) => rowsOf({ rate: names.map((n) => row({ service: n, namespace: ns }, 1)) });

  it('a silent service stays as a dark building only under the variable values it was seen with', () => {
    const a = mapToDataset(at('a', ['a1', 'a2']), OPTS, emptyRegistry(), 'tagA');
    const b = mapToDataset(at('b', ['b1']), OPTS, a.registry, 'tagB');
    expect(b.dataset.services.map((s) => s.name)).toEqual(['b1']);
    // Back to the first value: its services come back where they were, b1 stays out.
    const back = mapToDataset(at('a', ['a1']), OPTS, b.registry, 'tagA');
    expect(back.dataset.services.map((s) => [s.name, !!s.silent])).toEqual([
      ['a1', false],
      ['a2', true],
    ]);
    expect(back.registry.services.map((e) => e.n)).toEqual(['a1', 'a2', 'b1']);
    expect(svc(back, 'a2')[0].createdAt).toBe(2);
  });

  it('a service seen under both values belongs to both', () => {
    const a = mapToDataset(at('x', ['shared']), OPTS, emptyRegistry(), 'tagA');
    const b = mapToDataset(at('x', ['shared']), OPTS, a.registry, 'tagB');
    expect(b.registry.services[0].sc).toEqual(['tagA', 'tagB']);
    expect(mapToDataset(rowsOf({}), OPTS, b.registry, 'tagA').dataset.services).toHaveLength(1);
    expect(mapToDataset(rowsOf({}), OPTS, b.registry, 'tagC').dataset.services).toHaveLength(0);
  });

  it('a registry from before scopes belongs to the first scope it is loaded under', () => {
    const legacy: Registry = { v: 1, services: [{ n: 'old1' }, { n: 'old2' }] };
    const first = mapToDataset(at('a', ['old1']), OPTS, legacy, 'tagA');
    expect(first.dataset.services.map((s) => s.name)).toEqual(['old1', 'old2']);
    expect(first.registry.services.map((e) => e.sc)).toEqual([['tagA'], ['tagA']]);
    expect(mapToDataset(rowsOf({}), OPTS, first.registry, 'tagB').dataset.services).toHaveLength(0);
  });

  it('without variables nothing is scoped', () => {
    const a = mapToDataset(at('a', ['a1']), OPTS, emptyRegistry());
    expect(a.registry.services[0].sc).toBeUndefined();
    expect(mapToDataset(rowsOf({}), OPTS, a.registry).dataset.services).toHaveLength(1);
  });
});
