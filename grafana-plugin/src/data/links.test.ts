import { PanelModel } from '@grafana/data';
import {
  DEFAULT_LINK_ERRORS,
  DEFAULT_LINK_RATE,
  LEGACY_LINK_ERRORS,
  LEGACY_LINK_RATE,
  type CityOptions,
} from '../types';
import { promQuery } from './links';
import { migrateOptions } from './migrate';

const OWN = 'span_kind=~"SPAN_KIND_SERVER|SPAN_KIND_CONSUMER"';

describe('link queries', () => {
  it('count only own server and consumer spans, like the dashboard queries', () => {
    const rate = promQuery(DEFAULT_LINK_RATE, 'checkout');
    expect(rate).toContain(`traces_spanmetrics_calls_total{service="checkout", ${OWN}}`);
    expect(rate).toContain('traces_service_graph_request_total{server="checkout"}');
    const errors = promQuery(DEFAULT_LINK_ERRORS, 'checkout');
    expect(errors.match(/traces_spanmetrics_calls_total\{[^}]*\}/g)).toEqual([
      `traces_spanmetrics_calls_total{service="checkout", ${OWN}, status_code="STATUS_CODE_ERROR"}`,
      `traces_spanmetrics_calls_total{service="checkout", ${OWN}}`,
    ]);
    expect(errors).not.toContain('${service}');
  });

  it('the errors link shows both parts of the building error rate as named series', () => {
    const errors = promQuery(DEFAULT_LINK_ERRORS, 'db');
    expect(errors).toContain('"ratio", "own spans"');
    expect(errors).toContain('"ratio", "calls into it"');
    expect(errors).toContain('traces_service_graph_request_failed_total{server="db"}');
    expect(errors).toContain('traces_service_graph_request_total{server="db"}');
  });

  it('escapes the service name and fills ${namespace}', () => {
    expect(promQuery('{service="${service}", ns="${namespace}"}', 'a"b$1', 'shop')).toBe(
      '{service="a\\"b$1", ns="shop"}'
    );
    expect(promQuery('{ns="${namespace}"}', 'x')).toBe('{ns=""}');
  });

  it('panels saved with the old default links get the new ones; custom links stay', () => {
    const panel = (o: Partial<CityOptions>) => ({ options: o }) as unknown as PanelModel<Partial<CityOptions>>;
    expect(
      migrateOptions(panel({ linkRateQuery: LEGACY_LINK_RATE, linkErrorQuery: LEGACY_LINK_ERRORS }))
    ).toMatchObject({ linkRateQuery: DEFAULT_LINK_RATE, linkErrorQuery: DEFAULT_LINK_ERRORS });
    expect(migrateOptions(panel({ linkRateQuery: 'mine', layoutSeed: '7' }))).toEqual({
      linkRateQuery: 'mine',
      layoutSeed: '7',
    });
  });
});
