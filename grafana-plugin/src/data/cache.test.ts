import { CACHE_MAX_AGE_MS, CACHE_MAX_BYTES, CACHE_VERSION, cacheKey, loadCache, parseCache, saveCache } from './cache';
import type { RoleRows } from './mapping';

const rows = (n = 2): RoleRows => ({
  rate: Array.from({ length: n }, (_, i) => ({
    labels: { service: `svc-${i}`, k8s_namespace_name: 'core' },
    value: i + 0.5,
  })),
  errors: [{ labels: { service: 'svc-0' }, value: 0.1 }],
  p95: [{ labels: { service: 'svc-0' }, value: NaN }],
  edges: [{ labels: { client: 'svc-0', server: 'svc-1' }, value: 3 }],
  edgeErrors: [],
  inventory: [{ labels: { namespace: 'core', service: 'svc-0' }, value: 1 }],
  tracedInventory: [{ labels: { service: 'svc-1' }, value: 4 }],
});

const NOW = 1_700_000_000_000;
const KEY = cacheKey('dash', 7);

beforeEach(() => window.localStorage.clear());

describe('cache', () => {
  it('uses the registry key scheme, per dashboard and panel, under the plugin id', () => {
    expect(KEY).toBe('luscha-servicecity-panel:rows:dash:7');
    expect(cacheKey(undefined, 3)).toBe('luscha-servicecity-panel:rows:no-dashboard:3');
  });

  it('moves rows stored under the pre-1.5.0 key once', () => {
    window.localStorage.setItem('service-city:rows:dash:7', JSON.stringify({ v: CACHE_VERSION, t: NOW, rows: rows() }));
    expect(loadCache(KEY, NOW)!.rate).toEqual(rows().rate);
    expect(window.localStorage.getItem('service-city:rows:dash:7')).toBeNull();
    expect(window.localStorage.getItem(KEY)).not.toBeNull();
  });

  it('only gives back rows of the same variable scope', () => {
    saveCache(KEY, rows(), NOW, 'ns-a');
    expect(loadCache(KEY, NOW, 'ns-a')).not.toBeNull();
    expect(loadCache(KEY, NOW, 'ns-b')).toBeNull();
    expect(loadCache(KEY, NOW)).toBeNull();
    saveCache(KEY, rows(), NOW);
    expect(loadCache(KEY, NOW)).not.toBeNull();
    expect(loadCache(KEY, NOW, 'ns-a')).toBeNull();
  });

  it('round-trips rows, NaN values included', () => {
    expect(saveCache(KEY, rows(), NOW)).toBe(true);
    const back = loadCache(KEY, NOW + 1000)!;
    expect(back.rate).toEqual(rows().rate);
    expect(back.edges).toEqual(rows().edges);
    expect(back.tracedInventory).toEqual(rows().tracedInventory);
    expect(back.p95).toHaveLength(1);
    expect(Number.isNaN(back.p95[0].value)).toBe(true);
  });

  it('is empty without an entry or with garbage', () => {
    expect(loadCache(KEY, NOW)).toBeNull();
    window.localStorage.setItem(KEY, '{nope');
    expect(loadCache(KEY, NOW)).toBeNull();
    expect(parseCache(JSON.stringify({ v: CACHE_VERSION, t: NOW, rows: { rate: 'x' } }), NOW)).toBeNull();
  });

  it('ignores another format version', () => {
    window.localStorage.setItem(KEY, JSON.stringify({ v: CACHE_VERSION + 1, t: NOW, rows: rows() }));
    expect(loadCache(KEY, NOW)).toBeNull();
    window.localStorage.setItem(KEY, JSON.stringify({ t: NOW, rows: rows() }));
    expect(loadCache(KEY, NOW)).toBeNull();
  });

  it('expires after 24 h', () => {
    saveCache(KEY, rows(), NOW);
    expect(loadCache(KEY, NOW + CACHE_MAX_AGE_MS - 1)).not.toBeNull();
    expect(loadCache(KEY, NOW + CACHE_MAX_AGE_MS + 1)).toBeNull();
  });

  it('ignores a timestamp from the future', () => {
    saveCache(KEY, rows(), NOW + 3600_000);
    expect(loadCache(KEY, NOW)).toBeNull();
  });

  it('skips rows over the size cap and drops the previous entry', () => {
    expect(saveCache(KEY, rows(), NOW)).toBe(true);
    const big = rows(Math.ceil(CACHE_MAX_BYTES / 60));
    expect(saveCache(KEY, big, NOW)).toBe(false);
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it('survives blocked storage', () => {
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(saveCache(KEY, rows(), NOW)).toBe(false);
    spy.mockRestore();
    const get = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(loadCache(KEY, NOW)).toBeNull();
    get.mockRestore();
  });
});
