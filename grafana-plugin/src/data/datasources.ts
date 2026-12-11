import type { DataQuery } from '@grafana/schema';
import { getDataSourceSrv } from '@grafana/runtime';

export type DatasourceKind = 'prometheus' | 'tempo';

export interface ResolvedDatasource {
  uid: string;
  type: string;
  name: string;
}

/** `ds` or the reason there is none, worded for a tooltip. */
export type Resolution = { ds: ResolvedDatasource; reason?: undefined } | { ds?: undefined; reason: string };

export interface DatasourceDeps {
  replace: (value: string) => string;
  lookup: (uidOrName: string) => ResolvedDatasource | undefined;
}

const KIND_LABEL: Record<DatasourceKind, string> = { prometheus: 'Prometheus', tempo: 'Tempo' };

/** `replace` is the panel's `replaceVariables`; lookups read the live data source list. */
export const runtimeDeps = (replace: (value: string) => string): DatasourceDeps => ({
  replace,
  lookup: (uidOrName) => {
    const s = getDataSourceSrv().getInstanceSettings(uidOrName);
    return s ? { uid: s.uid, type: s.type, name: s.name } : undefined;
  },
});

/** An empty string would otherwise resolve to the default data source. */
function find(value: string, deps: DatasourceDeps): ResolvedDatasource | undefined {
  const v = deps.replace(value).trim();
  return v ? deps.lookup(v) : undefined;
}

/** The data source of the first query that uses a data source of `kind`. */
function fromQueries(kind: DatasourceKind, targets: DataQuery[] | undefined, deps: DatasourceDeps) {
  for (const t of targets ?? []) {
    const ref: unknown = t.datasource;
    const raw = typeof ref === 'string' ? ref : (ref as { uid?: string } | null | undefined)?.uid;
    const ds = raw ? find(raw, deps) : undefined;
    if (ds?.type === kind) {
      return ds;
    }
  }
  return undefined;
}

/**
 * The data source for links and trace walkers: by default the one the panel's own queries use
 * (first query of that type). A non-empty option overrides it, as a uid, a name, or either with
 * `${variables}`; Grafana does not interpolate panel options itself. A set but unknown option never
 * falls back to the queries, so a typo is visible.
 */
export function resolveDatasource(
  option: string | undefined,
  kind: DatasourceKind,
  targets: DataQuery[] | undefined,
  deps: DatasourceDeps
): Resolution {
  const label = KIND_LABEL[kind];
  const raw = option?.trim();
  if (!raw) {
    const ds = fromQueries(kind, targets, deps);
    return ds
      ? { ds }
      : { reason: `No ${label} data source: set one under Links, or add a ${label} query to the panel.` };
  }
  const ds = find(raw, deps);
  if (!ds) {
    return { reason: `${label} data source "${deps.replace(raw)}" was not found. Check the name or the variable.` };
  }
  if (ds.type !== kind) {
    return { reason: `"${ds.name}" is not a ${label} data source.` };
  }
  return { ds };
}
