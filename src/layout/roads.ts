import { key } from './grid';
import type { Lattice, SlotPlan } from './lattice';
import type { Dir, RoadShape, RoadTile, TileKind } from './types';


export class TileMap {
  readonly tiles = new Map<string, TileKind>();
  get(i: number, j: number): TileKind {
    return this.tiles.get(key(i, j)) ?? 'grass';
  }
  set(i: number, j: number, k: TileKind): void {
    this.tiles.set(key(i, j), k);
  }
  *entries(): IterableIterator<[number, number, TileKind]> {
    for (const [k, v] of this.tiles) {
      const [i, j] = k.split(',').map(Number);
      yield [i, j, v];
    }
  }
}

export interface BuiltSlot {
  sx: number;
  sz: number;
  park: boolean;
  /** Interior streets of a zoned slot; filler and park slots have none. */
  plan?: SlotPlan;
}

/**
 * Tile classes for the built slots. Each slot is ringed by road and cut by its plan's streets.
 * Where two built slots meet across an avenue line the median runs between their lanes, opened
 * where streets from both sides line up; where four meet at two avenues the centre is a plaza.
 */
export function classifyTiles(lat: Lattice, slots: BuiltSlot[]): TileMap {
  const map = new TileMap();
  const built = new Set(slots.map((s) => key(s.sx, s.sz)));
  const list = slots.slice().sort((a, b) => a.sz - b.sz || a.sx - b.sx);
  for (const s of list) {
    const r = lat.slot(s.sx, s.sz);
    for (let i = r.x0 - 1; i <= r.x0 + r.w; i++) {
      for (let j = r.z0 - 1; j <= r.z0 + r.d; j++) {
        const edge = i === r.x0 - 1 || i === r.x0 + r.w || j === r.z0 - 1 || j === r.z0 + r.d;
        map.set(i, j, edge ? 'road' : s.park ? 'park' : 'block');
      }
    }
    for (const [i, j] of s.plan?.streets ?? []) map.set(i, j, 'road');
    for (const [i, j] of s.plan?.paths ?? []) map.set(i, j, 'path');
  }

  const road = (i: number, j: number) => map.get(i, j) === 'road';
  const avenue: [number, number, TileKind][] = [];
  for (const s of list) {
    const r = lat.slot(s.sx, s.sz);
    const east = lat.avenue(0, s.sx + 1) && built.has(key(s.sx + 1, s.sz));
    const south = lat.avenue(1, s.sz + 1) && built.has(key(s.sx, s.sz + 1));
    if (east) {
      const c = lat.median(0, s.sx + 1);
      for (let j = r.z0 - 1; j <= r.z0 + r.d; j++) {
        const cross = road(c - 1, j) && road(c - 2, j) && road(c + 1, j) && road(c + 2, j);
        avenue.push([c, j, cross ? 'road' : 'median']);
      }
    }
    if (south) {
      const c = lat.median(1, s.sz + 1);
      for (let i = r.x0 - 1; i <= r.x0 + r.w; i++) {
        const cross = road(i, c - 1) && road(i, c - 2) && road(i, c + 1) && road(i, c + 2);
        avenue.push([i, c, cross ? 'road' : 'median']);
      }
    }
    if (east && south && built.has(key(s.sx + 1, s.sz + 1))) avenue.push([lat.median(0, s.sx + 1), lat.median(1, s.sz + 1), 'plaza']);
  }
  for (const [i, j, k] of avenue) if (map.get(i, j) !== 'road' || k === 'road') map.set(i, j, k);
  return map;
}

/** Open sides of each Kenney road model at rotation 0 (bit d = connects towards Dir d). */
const BASE_OPEN: Record<RoadShape, number> = {
  straight: (1 << 1) | (1 << 3),
  crossing: (1 << 1) | (1 << 3),
  tee: (1 << 1) | (1 << 2) | (1 << 3),
  cross: 15,
  bend: (1 << 2) | (1 << 3),
  end: 1 << 1,
  single: 0,
};

function rotateMask(mask: number, q: number): number {
  let out = 0;
  for (let d = 0; d < 4; d++) if (mask & (1 << d)) out |= 1 << ((((d - q) % 4) + 4) % 4);
  return out;
}

export function solveRot(shape: RoadShape, open: number): 0 | 1 | 2 | 3 {
  for (let q = 0; q < 4; q++) if (rotateMask(BASE_OPEN[shape], q) === open) return q as 0 | 1 | 2 | 3;
  throw new Error(`no rotation of ${shape} gives ${open}`);
}

/** Plain road shape (no crossings) for a set of open sides. */
export function shapeOf(open: number): RoadShape {
  const n = popcount(open);
  if (n === 4) return 'cross';
  if (n === 3) return 'tee';
  if (n === 2) return open === 5 || open === 10 ? 'straight' : 'bend';
  return n === 1 ? 'end' : 'single';
}

const popcount = (m: number) => ((m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1));
const NEIGH: [number, number][] = [[0, -1], [1, 0], [0, 1], [-1, 0]];

export function openMask(map: TileMap, i: number, j: number): number {
  let m = 0;
  NEIGH.forEach(([di, dj], d) => {
    if (map.get(i + di, j + dj) === 'road') m |= 1 << d;
  });
  return m;
}

/**
 * Road tiles with their shape. Straight tiles next to an intersection become zebra crossings when
 * both sides are walkable; a median on one side of a crossing becomes a pedestrian island.
 */
export function buildRoads(map: TileMap): RoadTile[] {
  const roads: RoadTile[] = [];
  const walkSide = (k: TileKind) => k === 'block' || k === 'park' || k === 'median' || k === 'island' || k === 'path';
  const entries = [...map.entries()].filter(([, , k]) => k === 'road').sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  for (const [i, j] of entries) {
    const open = openMask(map, i, j);
    let shape = shapeOf(open);
    if (shape === 'straight') {
      const alongX = open === 10;
      const along = alongX ? [[1, 0], [-1, 0]] : [[0, 1], [0, -1]];
      const perp = alongX ? [[0, -1], [0, 1]] : [[-1, 0], [1, 0]];
      const nearJunction = along.some(([di, dj]) => map.get(i + di, j + dj) === 'road' && popcount(openMask(map, i + di, j + dj)) >= 3);
      const sides = perp.map(([di, dj]) => map.get(i + di, j + dj));
      if (nearJunction && sides.every(walkSide) && (sides.includes('block') || sides.includes('park'))) {
        shape = 'crossing';
        perp.forEach(([di, dj]) => {
          if (map.get(i + di, j + dj) === 'median') map.set(i + di, j + dj, 'island');
        });
      }
    }
    roads.push({ i, j, shape, rot: solveRot(shape, open), open });
  }
  return roads;
}

export const dirAxisX = (d: Dir): boolean => d === 1 || d === 3;
