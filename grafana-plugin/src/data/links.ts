import { locationUtil, toURLRange, urlUtil, type RawTimeRange } from '@grafana/data';

export interface ExploreTarget {
  datasource: { type: string; uid: string };
  query: Record<string, unknown>;
}

/** Explore URL for one query, keeping the dashboard's time range (relative stays relative). */
export function exploreUrl(t: ExploreTarget, range: RawTimeRange, orgId?: number): string {
  const pane = {
    datasource: t.datasource.uid,
    queries: [{ refId: 'A', datasource: t.datasource, ...t.query }],
    range: toURLRange(range),
  };
  const params: Record<string, string | number> = { schemaVersion: 1, panes: JSON.stringify({ city: pane }) };
  if (orgId) {
    params.orgId = orgId;
  }
  return locationUtil.assureBaseUrl(urlUtil.renderUrl('/explore', params));
}

export const traceQL = (service: string) => `{resource.service.name="${service.replace(/(["\\])/g, '\\$1')}"}`;

export const promQuery = (template: string, service: string) =>
  template.replace(/\$\{service\}/g, service.replace(/(["\\])/g, '\\$1'));
