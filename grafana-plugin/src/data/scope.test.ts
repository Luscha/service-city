import { scopeOf, scopeTag } from './scope';

const vars: Record<string, string> = { namespace: 'shop', env: 'prod', cluster: 'eu' };
const interpolate = (v: string) => v.replace(/\$\{(\w+)\}/g, (m, n) => vars[n] ?? m);
const target = (expr: string) => ({ refId: 'rate', expr, datasource: { uid: 'prom' } });

describe('variable scope', () => {
  it('lists the dashboard variables the queries use with their values', () => {
    const t = [
      target('sum by (service) (rate(x{namespace=~"$namespace"}[$__rate_interval]))'),
      target('label_replace(y{env="${env:regex}"}, "service", "$1", "deployment", "(.*)")'),
    ];
    expect(scopeOf(t, ['namespace', 'env', 'cluster'], interpolate)).toBe('env=prod&namespace=shop');
  });

  it('is empty without variables, so dashboards without them keep one registry', () => {
    expect(scopeOf([target('sum(rate(x[$__range]))')], ['namespace'], interpolate)).toBe('');
    expect(scopeOf([target('x{a="$namespace"}')], [], interpolate)).toBe('');
    expect(scopeOf(undefined, ['namespace'], interpolate)).toBe('');
    expect(scopeTag('')).toBe('');
  });

  it('changes with the variable value; the tag is short and stable', () => {
    const t = [target('x{namespace="[[namespace]]"}')];
    const a = scopeTag(scopeOf(t, ['namespace'], interpolate));
    vars.namespace = 'billing';
    const b = scopeTag(scopeOf(t, ['namespace'], interpolate));
    vars.namespace = 'shop';
    expect(a).not.toBe(b);
    expect(scopeTag(scopeOf(t, ['namespace'], interpolate))).toBe(a);
    expect(a.length).toBeLessThanOrEqual(7);
  });
});
