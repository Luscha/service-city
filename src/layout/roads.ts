import { CELL, MEDIAN_LOCAL, key } from './grid';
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

/**
 * Tile classes for the built blocks and park cells. Each block is ringed by road; parks only get
 * their cell perimeter. Where blocks meet across a cell boundary there is an avenue
 * (road, median, road) that cross streets continue through.
 */
export function classifyTiles(blocks: Set<string>, parkCells: Set<string>): TileMap {
  const map = new TileMap();
  const parkBlock = (bx: number, bz: number) => parkCells.has(key(Math.floor(bx / 2), Math.floor(bz / 2)));
  const built = (bx: number, bz: number) => blocks.has(key(bx, bz)) || parkBlock(bx, bz);
  const origin = (bx: number, bz: number): [number, number] => {
    const cx = Math.floor(bx / 2), cz = Math.floor(bz / 2);
    return [cx * CELL + (bx - 2 * cx === 0 ? 1 : 7), cz * CELL + (bz - 2 * cz === 0 ? 1 : 7)];
  };
  const parse = (k: string) => k.split(',').map(Number) as [number, number];

  for (const [cx, cz] of [...parkCells].map(parse).sort((a, b) => a[1] - b[1] || a[0] - b[0])) {
    const ox = cx * CELL, oz = cz * CELL;
    for (let lx = 0; lx <= 12; lx++) {
      for (let lz = 0; lz <= 12; lz++) map.set(ox + lx, oz + lz, lx === 0 || lx === 12 || lz === 0 || lz === 12 ? 'road' : 'park');
    }
  }
  const list = [...blocks].map(parse).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  for (const [bx, bz] of list) {
    const [i0, j0] = origin(bx, bz);
    for (let i = i0 - 1; i <= i0 + 5; i++) {
      for (let j = j0 - 1; j <= j0 + 5; j++) {
        const edge = i === i0 - 1 || i === i0 + 5 || j === j0 - 1 || j === j0 + 5;
        if (edge) map.set(i, j, 'road');
        else if (map.get(i, j) !== 'road') map.set(i, j, 'block');
      }
    }
  }

  const road = (i: number, j: number) => map.get(i, j) === 'road';
  const all = [...list, ...[...parkCells].map(parse).flatMap(([cx, cz]) => [[2 * cx, 2 * cz], [2 * cx + 1, 2 * cz], [2 * cx, 2 * cz + 1], [2 * cx + 1, 2 * cz + 1]] as [number, number][])];
  const avenue: [number, number, TileKind][] = [];
  for (const [bx, bz] of all) {
    const [i0, j0] = origin(bx, bz);
    if (bx % 2 !== 0 && built(bx + 1, bz)) {
      const c = Math.floor(bx / 2) * CELL + MEDIAN_LOCAL;
      for (let j = j0 - 1; j <= j0 + 5; j++) {
        const cross = (road(c - 1, j) && road(c - 2, j)) || (road(c + 1, j) && road(c + 2, j));
        avenue.push([c, j, cross ? 'road' : 'median']);
      }
    }
    if (bz % 2 !== 0 && built(bx, bz + 1)) {
      const r = Math.floor(bz / 2) * CELL + MEDIAN_LOCAL;
      for (let i = i0 - 1; i <= i0 + 5; i++) {
        const cross = (road(i, r - 1) && road(i, r - 2)) || (road(i, r + 1) && road(i, r + 2));
        avenue.push([i, r, cross ? 'road' : 'median']);
      }
    }
    if (bx % 2 !== 0 && bz % 2 !== 0 && built(bx + 1, bz) && built(bx, bz + 1) && built(bx + 1, bz + 1)) {
      avenue.push([Math.floor(bx / 2) * CELL + MEDIAN_LOCAL, Math.floor(bz / 2) * CELL + MEDIAN_LOCAL, 'plaza']);
    }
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
  const walkSide = (k: TileKind) => k === 'block' || k === 'park' || k === 'median' || k === 'island';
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
