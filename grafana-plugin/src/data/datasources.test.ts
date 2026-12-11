import { resolveDatasource, type DatasourceDeps, type ResolvedDatasource } from './datasources';

const SETTINGS: ResolvedDatasource[] = [
  { uid: 'p-prod', type: 'prometheus', name: 'Prometheus - Prod' },
  { uid: 'p-test', type: 'prometheus', name: 'Prometheus - Test SCW' },
  { uid: 't-prod', type: 'tempo', name: 'Tempo - Prod' },
  { uid: 't-test', type: 'tempo', name: 'Tempo - Test SCW' },
];

const depsFor = (vars: Record<string, string> = {}): DatasourceDeps => ({
  replace: (v) => v.replace(/\$\{(\w+)\}/g, (m, name) => vars[name] ?? m),
  lookup: (v) => SETTINGS.find((s) => s.uid === v || s.name === v),
});

const env = depsFor({ env: 'Test SCW', prometheus: 't-prod' });
const queries = [
  { refId: 'rate', datasource: { type: 'prometheus', uid: 'Prometheus - ${env}' } },
  { refId: 'traces', datasource: { type: 'tempo', uid: 'Tempo - ${env}' } },
];

describe('resolveDatasource', () => {
  it('accepts a uid', () => {
    expect(resolveDatasource('t-prod', 'tempo', [], env).ds?.uid).toBe('t-prod');
  });

  it('accepts a name and returns the real uid', () => {
    expect(resolveDatasource('Prometheus - Prod', 'prometheus', [], env).ds).toEqual(SETTINGS[0]);
  });

  it('interpolates a variable holding a uid', () => {
    const deps = depsFor({ ds: 'p-test' });
    expect(resolveDatasource('${ds}', 'prometheus', [], deps).ds?.uid).toBe('p-test');
  });

  it('interpolates a variable inside a name', () => {
    expect(resolveDatasource('Tempo - ${env}', 'tempo', [], env).ds?.uid).toBe('t-test');
  });

  it('follows a variable that changed since the last call', () => {
    const prod = depsFor({ env: 'Prod' });
    expect(resolveDatasource('Tempo - ${env}', 'tempo', [], prod).ds?.uid).toBe('t-prod');
    expect(resolveDatasource('Tempo - ${env}', 'tempo', [], env).ds?.uid).toBe('t-test');
  });

  it('falls back to the first query of the type when empty, through variables', () => {
    expect(resolveDatasource('', 'tempo', queries, env).ds?.uid).toBe('t-test');
    expect(resolveDatasource(undefined, 'prometheus', queries, env).ds?.uid).toBe('p-test');
    expect(resolveDatasource('  ', 'prometheus', queries, depsFor({ env: 'Prod' })).ds?.uid).toBe('p-prod');
  });

  it('skips queries of other types and unresolvable ones in the fallback', () => {
    const targets = [
      { refId: 'x', datasource: { type: 'tempo', uid: 'gone' } },
      { refId: 'y', datasource: { type: 'prometheus', uid: 'p-prod' } },
      { refId: 'z' },
      { refId: 'a', datasource: { type: 'tempo', uid: 't-prod' } },
    ];
    expect(resolveDatasource('', 'tempo', targets, env).ds?.uid).toBe('t-prod');
  });

  it('reads a legacy query that names its data source with a string', () => {
    const targets = [{ refId: 'a', datasource: 'Tempo - Prod' as never }];
    expect(resolveDatasource('', 'tempo', targets, env).ds?.uid).toBe('t-prod');
  });

  it('has no data source and says why when empty and no query matches', () => {
    const r = resolveDatasource('', 'tempo', [queries[0]], env);
    expect(r.ds).toBeUndefined();
    expect(r.reason).toMatch(/No Tempo data source/);
  });

  it('does not fall back to the queries when the option is set but unknown', () => {
    const r = resolveDatasource('Tempo - ${env}', 'tempo', queries, depsFor({ env: 'Staging' }));
    expect(r.ds).toBeUndefined();
    expect(r.reason).toBe('Tempo data source "Tempo - Staging" was not found. Check the name or the variable.');
  });

  it('reports a variable that is not defined', () => {
    const r = resolveDatasource('Tempo - ${nope}', 'tempo', queries, env);
    expect(r.reason).toContain('Tempo - ${nope}');
  });

  it('rejects a data source of the wrong type', () => {
    const r = resolveDatasource('t-prod', 'prometheus', [], env);
    expect(r.ds).toBeUndefined();
    expect(r.reason).toBe('"Tempo - Prod" is not a Prometheus data source.');
  });

  it('never resolves an empty variable to the default data source', () => {
    const lookup = jest.fn(() => SETTINGS[0]);
    const r = resolveDatasource('${empty}', 'prometheus', [], { replace: () => '', lookup });
    expect(r.ds).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });
});
