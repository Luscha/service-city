import { describe, expect, it } from 'vitest';
import { addRandomService, generateDataset } from '../model/fake';
import { serviceId, type Service } from '../model/types';
import { findPath } from '../npc/path';
import { mulberry32 } from '../util/hash';
import { createLayout } from './layout';
import { shapeOf, solveRot } from './roads';
import type { CityLayout, Plot, RoadTile } from './types';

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
      expect(b.cx - b.w / 2).toBeGreaterThanOrEqual(plot.x - plot.w / 2 - 1e-6);
      expect(b.cx + b.w / 2).toBeLessThanOrEqual(plot.x + plot.w / 2 + 1e-6);
      expect(b.cz - b.d / 2).toBeGreaterThanOrEqual(plot.z - plot.d / 2 - 1e-6);
      expect(b.cz + b.d / 2).toBeLessThanOrEqual(plot.z + plot.d / 2 + 1e-6);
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
    for (const seed of ['1', 'harbour']) {
      const ds = generateDataset(7, 45);
      const L = createLayout(ds.services, { seed });
      const plotsIn = (ids: string[]) => L.plots.filter((p) => ids.includes(p.blockId)).length;
      for (const d of L.districts) {
        const n = ds.services.filter((s) => s.namespace === d.namespace).length;
        expect(plotsIn(d.blocks)).toBeGreaterThanOrEqual(n);
        // Without its last block the district would not fit.
        expect(plotsIn(d.blocks.slice(0, -1))).toBeLessThan(n);
      }
    }
  });

  it('service buildings never sit on filler plots and fillers never overlap services', () => {
    const L = createLayout(generateDataset(3, 50).services);
    const used = new Set(Object.values(L.buildings).map((b) => b.plotId));
    for (const f of L.fillers) expect(used.has(f.plotId)).toBe(false);
  });
});

const SEEDS = ['1', '2', 'harbour', '9137'];

function bigCity(seed: string | number, extra = 14): { ds: ReturnType<typeof generateDataset>; L: CityLayout } {
  let ds = generateDataset(7, 66);
  for (let k = 0; k < extra; k++) ds = addRandomService(ds, 7000 + k);
  return { ds, L: createLayout(ds.services, { seed }) };
}

const roadKeys = (L: CityLayout) => L.roads.map((r) => `${r.i},${r.j}`).sort().join(' ');

describe('layout seed', () => {
  it('same seed and services give the same city; 7 and "7" are the same seed', () => {
    const ds = generateDataset(3, 50).services;
    expect(createLayout(ds, { seed: 'harbour' })).toEqual(createLayout(shuffle(ds, 5), { seed: 'harbour' }));
    expect(createLayout(ds, { seed: 7 })).toEqual(createLayout(ds, { seed: ' 7 ' }));
    expect(createLayout(ds).seed).toBe(createLayout(ds, { seed: '' }).seed);
  });

  it('another seed reshuffles streets and districts', () => {
    const ds = generateDataset(3, 50).services;
    const ref = createLayout(ds, { seed: '1' });
    for (const seed of ['2', 'harbour', 42]) {
      const L = createLayout(ds, { seed });
      expect(roadKeys(L)).not.toBe(roadKeys(ref));
      const moved = Object.keys(ref.buildings).filter((id) => ref.buildings[id].plotId !== L.buildings[id].plotId);
      expect(moved.length).toBeGreaterThan(ds.length / 2);
    }
  });

  it('growing from a layout of another seed starts afresh', () => {
    const ds = generateDataset(3, 30).services;
    const fresh = createLayout(ds, { seed: 'b' });
    expect(createLayout(ds, { seed: 'b', previous: createLayout(ds, { seed: 'a' }) })).toEqual(fresh);
  });

  it('district blocks differ by style: towers on small square blocks, houses in rows, wide yards', () => {
    const lots = new Map<string, { w: number; d: number }[]>();
    for (const seed of SEEDS) {
      const { L } = bigCity(seed);
      for (const p of L.plots) if (p.namespace) (lots.get(p.style) ?? lots.set(p.style, []).get(p.style)!).push(p);
    }
    const mean = (xs: { w: number; d: number }[]) => xs.reduce((a, p) => a + p.w * p.d, 0) / xs.length;
    expect(mean(lots.get('industrial')!)).toBeGreaterThan(1.5 * mean(lots.get('downtown')!));
    expect(mean(lots.get('residential')!)).toBeLessThan(mean(lots.get('industrial')!));
  });
});

describe('append-only growth with any seed', () => {
  it('N services is a subset of N+1, from scratch and from the previous layout', () => {
    for (const seed of ['2', 'harbour']) {
      let ds = generateDataset(11, 30);
      let scratch = createLayout(ds.services, { seed });
      let grown = scratch;
      for (let k = 1; k <= 25; k++) {
        ds = addRandomService(ds, 31 * k);
        const s2 = createLayout(shuffle(ds.services, k), { seed });
        const g2 = createLayout(ds.services, { seed, previous: grown });
        expectSubset(scratch, s2);
        expectSubset(grown, g2);
        scratch = s2;
        grown = g2;
      }
    }
  });

  it('removing a service moves nobody else', () => {
    const ds = generateDataset(5, 50);
    const L = createLayout(ds.services, { seed: 'harbour' });
    for (const k of [0, 7, 23]) {
      const gone = serviceId(ds.services[k]);
      const next = createLayout(ds.services.filter((_, i) => i !== k), { seed: 'harbour', previous: L });
      for (const [id, b] of Object.entries(L.buildings)) if (id !== gone) expect(next.buildings[id], id).toEqual(b);
    }
  });
});

describe('streets of the seeded grid', () => {
  const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  const cities = SEEDS.map((seed) => bigCity(seed).L);

  it('one tile per road cell, shapes match their open sides, nothing outside a road', () => {
    for (const L of cities) {
      const roads = new Map<string, RoadTile>();
      for (const r of L.roads) {
        expect(roads.has(`${r.i},${r.j}`), `${L.seed}: duplicate ${r.i},${r.j}`).toBe(false);
        roads.set(`${r.i},${r.j}`, r);
      }
      for (const r of L.roads) {
        DIRS.forEach(([di, dj], d) => expect(!!(r.open & (1 << d)), `${L.seed}: ${r.i},${r.j} side ${d}`).toBe(roads.has(`${r.i + di},${r.j + dj}`)));
        const shape = r.shape === 'crossing' ? 'straight' : r.shape;
        expect(shapeOf(r.open)).toBe(shape);
        expect(solveRot(r.shape, r.open)).toBe(r.rot);
        expect(r.shape).not.toBe('single');
      }
      for (const b of L.blocks) {
        for (let i = b.i0; i < b.i0 + b.w; i++) for (let j = b.j0; j < b.j0 + b.d; j++) expect(roads.has(`${i},${j}`), `${L.seed}: road in block ${b.id}`).toBe(false);
      }
    }
  });

  it('roads form one network with no gaps; dead ends are single-exit tiles', () => {
    for (const L of cities) {
      const roads = new Map(L.roads.map((r) => [`${r.i},${r.j}`, r]));
      const seen = new Set<string>([`${L.roads[0].i},${L.roads[0].j}`]);
      const queue = [L.roads[0]];
      while (queue.length) {
        const r = queue.pop()!;
        DIRS.forEach(([di, dj], d) => {
          const k = `${r.i + di},${r.j + dj}`;
          if (r.open & (1 << d) && !seen.has(k)) {
            seen.add(k);
            queue.push(roads.get(k)!);
          }
        });
      }
      expect(seen.size, L.seed).toBe(L.roads.length);
      for (const r of L.roads.filter((x) => x.shape === 'end')) expect([1, 2, 4, 8]).toContain(r.open);
    }
    expect(cities.some((L) => L.roads.some((r) => r.shape === 'end')), 'some seed has a dead end').toBe(true);
  });

  it('avenues only on some lines: most streets are single', () => {
    for (const L of cities) {
      const medians = L.ground.filter((g) => g.kind === 'median').length;
      expect(medians).toBeGreaterThan(0);
      expect(medians).toBeLessThan(L.roads.length / 2);
    }
  });

  it('every plot lies on its block edge, facing a road, and plots never overlap', () => {
    for (const L of cities) {
      const roads = new Set(L.roads.map((r) => `${r.i},${r.j}`));
      const blocks = new Map(L.blocks.map((b) => [b.id, b]));
      const byBlock = new Map<string, Plot[]>();
      for (const p of L.plots) (byBlock.get(p.blockId) ?? byBlock.set(p.blockId, []).get(p.blockId)!).push(p);
      for (const p of L.plots) {
        const b = blocks.get(p.blockId)!;
        expect(p.streets.length).toBeGreaterThan(0);
        // Plot centres and sizes are rounded to 1 mm each.
        const eps = 2e-3;
        expect(p.x - p.w / 2).toBeGreaterThanOrEqual(b.i0 - eps);
        expect(p.x + p.w / 2).toBeLessThanOrEqual(b.i0 + b.w - 1 + eps);
        expect(p.z - p.d / 2).toBeGreaterThanOrEqual(b.j0 - eps);
        expect(p.z + p.d / 2).toBeLessThanOrEqual(b.j0 + b.d - 1 + eps);
        let touches = false;
        for (const s of p.streets) {
          const [fx, fz] = DIRS[s];
          // The plot edge on side s is the block's edge (0.5 inside it, past the sidewalk) ...
          const edge = fx ? p.x + (fx * p.w) / 2 : p.z + (fz * p.d) / 2;
          const blockEdge = fx > 0 ? b.i0 + b.w - 1 : fx < 0 ? b.i0 : fz > 0 ? b.j0 + b.d - 1 : b.j0;
          expect(Math.abs(edge - blockEdge)).toBeLessThan(eps);
          // ... and the tiles just beyond it are road for at least part of the plot's frontage.
          const lo = fx ? p.z - p.d / 2 : p.x - p.w / 2, hi = fx ? p.z + p.d / 2 : p.x + p.w / 2;
          for (let t = Math.round(lo); t <= Math.round(hi); t++) {
            const k = fx ? `${blockEdge + fx},${t}` : `${t},${blockEdge + fz}`;
            if (roads.has(k)) touches = true;
          }
        }
        expect(touches, `${L.seed}: ${p.id} fronts no road`).toBe(true);
      }
      for (const list of byBlock.values()) {
        for (let a = 0; a < list.length; a++) {
          for (let c = a + 1; c < list.length; c++) {
            const p = list[a], q = list[c];
            const ox = Math.min(p.x + p.w / 2, q.x + q.w / 2) - Math.max(p.x - p.w / 2, q.x - q.w / 2);
            const oz = Math.min(p.z + p.d / 2, q.z + q.d / 2) - Math.max(p.z - p.d / 2, q.z - q.d / 2);
            expect(ox > 2e-3 && oz > 2e-3, `${p.id} overlaps ${q.id}`).toBe(false);
          }
        }
      }
    }
  });

  it('walkers reach every door and bench; buildings stay off roads', () => {
    for (const L of cities) {
      const seen = new Set<number>([0]);
      const queue = [0];
      while (queue.length) for (const n of L.nav.adj[queue.pop()!]) if (!seen.has(n)) (seen.add(n), queue.push(n));
      for (const d of Object.values(L.nav.doors)) expect(seen.has(d), `${L.seed}: door ${d}`).toBe(true);
      for (const b of L.nav.benches) expect(seen.has(b), `${L.seed}: bench ${b}`).toBe(true);
      const roads = new Set(L.roads.map((r) => `${r.i},${r.j}`));
      for (const b of [...Object.values(L.buildings), ...L.fillers]) {
        for (let x = Math.round(b.cx - b.w / 2 + 0.01); x <= Math.round(b.cx + b.w / 2 - 0.01); x++) {
          for (let z = Math.round(b.cz - b.d / 2 + 0.01); z <= Math.round(b.cz + b.d / 2 - 0.01); z++) expect(roads.has(`${x},${z}`), `${L.seed}: ${b.serviceId} on road`).toBe(false);
        }
      }
    }
  });
});
