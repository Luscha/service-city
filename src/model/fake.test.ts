import { describe, expect, it } from 'vitest';
import { addRandomService, generateDataset } from './fake';
import { serviceId } from './types';

describe('fake dataset', () => {
  const ds = generateDataset(7, 45);

  it('is deterministic per seed', () => {
    expect(generateDataset(7, 45)).toEqual(ds);
    expect(generateDataset(8, 45)).not.toEqual(ds);
  });

  it('has ~45 services over 6 namespaces with rates spanning orders of magnitude', () => {
    expect(ds.services).toHaveLength(45);
    expect(new Set(ds.services.map((s) => s.namespace)).size).toBe(6);
    const rates = ds.services.map((s) => s.requestRate);
    expect(Math.log10(Math.max(...rates) / Math.min(...rates))).toBeGreaterThanOrEqual(3.5);
  });

  it('builds edges between existing services', () => {
    const ids = new Set(ds.services.map(serviceId));
    expect(ds.edges.length).toBeGreaterThan(40);
    for (const e of ds.edges) {
      expect(ids.has(e.from) && ids.has(e.to)).toBe(true);
      expect(e.rate).toBeGreaterThan(0);
    }
  });

  it('adds services that are newer than all existing ones', () => {
    const next = addRandomService(ds, 1);
    expect(next.services).toHaveLength(46);
    const last = next.services[45];
    expect(last.createdAt!).toBeGreaterThan(Math.max(...ds.services.map((s) => s.createdAt!)));
  });
});
