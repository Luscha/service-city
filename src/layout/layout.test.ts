import { describe, expect, it } from 'vitest';
import { addRandomService, generateDataset } from '../model/fake';
import { serviceId, type Service } from '../model/types';
import { findPath } from '../npc/path';
import { mulberry32 } from '../util/hash';
import { createLayout } from './layout';
import type { CityLayout } from './types';

const shuffle = <T>(xs: T[], seed: number): T[] => {
  const r = mulberry32(seed);
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

function expectSubset(small: CityLayout, big: CityLayout) {
  for (const [id, b] of Object.entries(small.buildings)) expect(big.buildings[id], id).toEqual(b);
  const bigRoads = new Set(big.roads.map((r) => `${r.i},${r.j}`));
  for (const r of small.roads) expect(bigRoads.has(`${r.i},${r.j}`), `road ${r.i},${r.j}`).toBe(true);
  for (const d of small.districts) {
    const bd = big.districts.find((x) => x.namespace === d.namespace)!;
    expect(bd.blocks.slice(0, d.blocks.length)).toEqual(d.blocks);
  }
}

describe('layout determinism', () => {
  it('same input twice gives a deep-equal city', () => {
    const ds = generateDataset(3, 45);
    expect(createLayout(ds.services)).toEqual(createLayout(ds.services));
  });

  it('does not depend on input order', () => {
    const ds = generateDataset(5, 45);
    const a = createLayout(ds.services);
    for (const seed of [1, 2, 3]) expect(createLayout(shuffle(ds.services, seed))).toEqual(a);
  });

  it('does not depend on input order even without creation times', () => {
    const services = generateDataset(9, 40).services.map(({ createdAt: _c, ...s }) => s as Service);
    const a = createLayout(services);
    expect(createLayout(shuffle(services, 4))).toEqual(a);
  });
});

describe('layout is append-only', () => {
  it('N services is a subset of N+1, from scratch, over many random additions', () => {
    for (const seed of [1, 7, 42]) {
      let ds = generateDataset(seed, 30);
      let prev = createLayout(ds.services);
      for (let k = 1; k <= 25; k++) {
        ds = addRandomService(ds, seed * 1000 + k);
        const next = createLayout(shuffle(ds.services, k));
        expectSubset(prev, next);
        prev = next;
      }
    }
  });

  it('growing from a previous layout never moves anything, even without creation times', () => {
    const strip = (xs: Service[]) => xs.map(({ createdAt: _c, ...s }) => s as Service);
    for (const seed of [2, 11]) {
      let ds = generateDataset(seed, 20);
      let prev = createLayout(strip(ds.services));
      for (let k = 1; k <= 30; k++) {
        ds = addRandomService(ds, seed * 977 + k);
        const next = createLayout(strip(shuffle(ds.services, k)), { previous: prev });
        expectSubset(prev, next);
        prev = next;
      }
    }
  });
});

describe('layout geometry', () => {
  const ds = generateDataset(7, 60);
  const L = createLayout(ds.services);

  it('places every service on its own plot of its own district', () => {
    const plots = new Set<string>();
    for (const s of ds.services) {
      const b = L.buildings[serviceId(s)];
      expect(b).toBeDefined();
      expect(plots.has(b.plotId)).toBe(false);
      plots.add(b.plotId);
      const plot = L.plots.find((p) => p.id === b.plotId)!;
      expect(plot.namespace).toBe(s.namespace);
    }
  });

  it('keeps buildings off roads and inside their plot', () => {
    const roads = new Set(L.roads.map((r) => `${r.i},${r.j}`));
    for (const b of Object.values(L.buildings)) {
      const plot = L.plots.find((p) => p.id === b.plotId)!;
      expect(b.cx - b.w / 2).toBeGreaterThanOrEqual(plot.x - 1 - 1e-6);
      expect(b.cx + b.w / 2).toBeLessThanOrEqual(plot.x + 1 + 1e-6);
      expect(b.cz - b.d / 2).toBeGreaterThanOrEqual(plot.z - 1 - 1e-6);
      expect(b.cz + b.d / 2).toBeLessThanOrEqual(plot.z + 1 + 1e-6);
      for (let x = Math.ceil(b.cx - b.w / 2 - 0.5); x <= Math.floor(b.cx + b.w / 2 + 0.5); x++) {
        for (let z = Math.ceil(b.cz - b.d / 2 - 0.5); z <= Math.floor(b.cz + b.d / 2 + 0.5); z++) {
          const insideTile = Math.abs(x - b.cx) < b.w / 2 + 0.5 - 1e-6 && Math.abs(z - b.cz) < b.d / 2 + 0.5 - 1e-6;
          if (insideTile) expect(roads.has(`${x},${z}`), `${b.serviceId} on road ${x},${z}`).toBe(false);
        }
      }
    }
  });

  it('every road tile has a valid shape and connects only to roads', () => {
    const roads = new Map(L.roads.map((r) => [`${r.i},${r.j}`, r]));
    const dirs = [[0, -1], [1, 0], [0, 1], [-1, 0]];
    for (const r of L.roads) {
      dirs.forEach(([di, dj], d) => {
        expect(!!(r.open & (1 << d))).toBe(roads.has(`${r.i + di},${r.j + dj}`));
      });
    }
  });

  it('connects every pair of doors on the sidewalk graph', () => {
    const doors = Object.values(L.nav.doors);
    for (const a of doors.slice(0, 8)) for (const b of doors) if (a !== b) expect(findPath(L.nav, a, b)).not.toBeNull();
  });

  it('walk graph only uses sidewalks, crossings and plots', () => {
    const roads = new Set(L.roads.filter((r) => r.shape !== 'crossing').map((r) => `${r.i},${r.j}`));
    for (const n of L.nav.nodes) expect(roads.has(`${Math.round(n.x)},${Math.round(n.z)}`), `${n.x},${n.z}`).toBe(false);
  });
});

describe('on-demand district growth', () => {
  it('a district holds only as many blocks as its services need', () => {
    const ds = generateDataset(7, 45);
    const L = createLayout(ds.services);
    for (const d of L.districts) {
      const n = ds.services.filter((s) => s.namespace === d.namespace).length;
      expect(d.blocks.length).toBe(Math.ceil(n / 4));
    }
  });

  it('service buildings never sit on filler plots and fillers never overlap services', () => {
    const L = createLayout(generateDataset(3, 50).services);
    const used = new Set(Object.values(L.buildings).map((b) => b.plotId));
    for (const f of L.fillers) expect(used.has(f.plotId)).toBe(false);
  });
});
