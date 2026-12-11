import { hash32, hashInts, rngFor, unit } from '../util/hash';
import { CURB_INSET, OVERLAY_Y, PLOT_Y, RING_INSET, WALK_Y, facingRot } from './grid';
import type { TileMap } from './roads';
import { DIR_VEC, E, N, S, W, type Block, type BuildingPlacement, type DecorItem, type Dir, type GroundPatch, type Plot, type RoadTile } from './types';

const R = (n: string) => `kenney-city-kit-roads/${n}`;
const NK = (n: string) => `kenney-nature-kit/${n}`;
const SB = (n: string) => `kenney-city-kit-suburban/${n}`;
const IN = (n: string) => `kenney-city-kit-industrial/${n}`;
const CM = (n: string) => `kenney-city-kit-commercial/${n}`;
const KK = (n: string) => `kaykit-city-builder-bits/${n}`;
const CAR = (n: string) => `kenney-car-kit/${n}`;

const PARK_TREES = ['tree_default', 'tree_oak', 'tree_fat', 'tree_detailed', 'tree_plateau', 'tree_small'].map(NK);
const BUSHES = ['plant_bush', 'plant_bushLarge', 'plant_bushSmall', 'plant_bushDetailed'].map(NK);
const FLOWERS = ['flower_redA', 'flower_yellowB', 'flower_purpleA', 'flower_redC', 'flower_yellowA', 'flower_purpleC'].map(NK);
const CARS = ['sedan', 'suv', 'hatchback-sports', 'sedan-sports', 'van', 'taxi', 'suv-luxury'].map(CAR);
const CONTAINERS = ['shipping-container-a', 'shipping-container-b', 'shipping-container-c'].map(IN);

export const CAR_SCALE = 0.3;
const Q = Math.PI / 2;
const ryFacing = (d: Dir) => facingRot(d) * Q;
/** Kenney street lamps stand at their origin with the arm reaching towards -Z. */
const ryArm = (d: Dir) => ((4 - d) % 4) * Q;

export interface BenchSpot {
  x: number;
  z: number;
  ry: number;
  /** Matching point on the sidewalk centre line. */
  sx: number;
  sz: number;
  /** Path points between the sidewalk and the bench. */
  via?: [number, number][];
}

interface Input {
  map: TileMap;
  roads: RoadTile[];
  blocks: Block[];
  plots: Plot[];
  byPlot: Map<string, BuildingPlacement>;
  /** Background building for a plot no service uses. */
  filler: (plot: Plot) => BuildingPlacement;
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;

export function buildDecor(inp: Input) {
  const decor: DecorItem[] = [];
  const parked: DecorItem[] = [];
  const ground: GroundPatch[] = [];
  const benches: BenchSpot[] = [];
  const fillers: BuildingPlacement[] = [];
  const put = (model: string, x: number, y: number, z: number, ry = 0, s: DecorItem['s'] = 1, into = decor) =>
    into.push({ model, x: r3(x), y: r3(y), z: r3(z), ry: r3(ry), s });

  const plotsByBlock = new Map<string, Plot[]>();
  for (const p of inp.plots) (plotsByBlock.get(p.blockId) ?? plotsByBlock.set(p.blockId, []).get(p.blockId)!).push(p);

  for (const b of inp.blocks) {
    const ex0 = b.i0 - 0.5, ex1 = b.i0 + b.size - 0.5, ez0 = b.j0 - 0.5, ez1 = b.j0 + b.size - 0.5;
    ground.push({ kind: 'sidewalk', x0: ex0, z0: ez0, x1: ex1, z1: ez1, y: WALK_Y });
    streetFurniture(b, ex0, ex1, ez0, ez1, put);
    const plots = plotsByBlock.get(b.id) ?? [];
    const pocketPark = b.filler && hash32(b.id, 13) % 9 === 0 && !plots.some((p) => inp.byPlot.has(p.id));
    if (b.park || pocketPark) {
      parkBlock(b, ex0, ex1, ez0, ez1, put, ground, benches);
      continue;
    }
    const used = new Map<string, BuildingPlacement>();
    for (const p of plots) {
      const bld = inp.byPlot.get(p.id);
      if (bld) {
        occupiedPlot(p, bld, put, ground);
        used.set(p.id, bld);
        continue;
      }
      // Empty plots mostly get a background building; the rest become parking or a pocket garden.
      const roll = unit(hash32(p.id, 31));
      if (roll < 0.74) {
        const f = inp.filler(p);
        fillers.push(f);
        used.set(p.id, f);
        occupiedPlot(p, f, put, ground);
      } else if (roll < 0.87 && p.style !== 'residential') {
        parkingLot(p, rngFor(p.id, 34), put, ground);
      } else {
        emptyPlot(p, put, ground, benches);
      }
    }
    fences(b, plots, used, put);
  }

  for (const [i, j, kind] of inp.map.entries()) {
    if (kind === 'median') {
      ground.push({ kind: 'median', x0: i - 0.5, z0: j - 0.5, x1: i + 0.5, z1: j + 0.5, y: WALK_Y });
      const h = hashInts(i, j, 11);
      const tree = PARK_TREES[h % 4];
      put(tree, i + (unit(h) - 0.5) * 0.1, WALK_Y, j + (unit(hashInts(i, j, 12)) - 0.5) * 0.1, unit(h) * 6.28, 0.42 + unit(hashInts(i, j, 13)) * 0.08);
      if (h % 3 === 0) put(BUSHES[h % BUSHES.length], i + 0.28, WALK_Y, j - 0.28, unit(h) * 6.28, 0.7);
    } else if (kind === 'island' || kind === 'plaza') {
      ground.push({ kind: 'sidewalk', x0: i - 0.5, z0: j - 0.5, x1: i + 0.5, z1: j + 0.5, y: WALK_Y });
      if (kind === 'plaza') {
        put(NK('statue_obelisk'), i, WALK_Y, j, 0, 0.55);
        for (const [dx, dz] of [[-0.32, -0.32], [0.32, -0.32], [-0.32, 0.32], [0.32, 0.32]]) put(SB('planter'), i + dx, WALK_Y, j + dz, dx * dz > 0 ? 0 : Q, 0.6);
      }
    }
  }

  return { decor, parked, ground, benches, fillers };

  function occupiedPlot(p: Plot, b: BuildingPlacement, put: Put, ground: GroundPatch[]) {
    const rnd = rngFor(`${p.id}|${b.serviceId}`, 21);
    const industrialKind = b.kind === 'database' || b.kind === 'worker' || b.kind === 'collector';
    const style = p.style;
    const groundKind = style === 'industrial' || industrialKind ? 'concrete' : style === 'residential' ? 'grass' : 'pavement';
    const [fx, fz] = DIR_VEC[b.facing];
    if (groundKind === 'pavement') {
      // Lawn with a paved forecourt wrapping the building and reaching the sidewalk.
      ground.push({ kind: 'grass', x0: p.x - 1, z0: p.z - 1, x1: p.x + 1, z1: p.z + 1, y: PLOT_Y });
      const m = 0.16;
      let x0 = Math.max(p.x - 1, b.cx - b.w / 2 - m), x1 = Math.min(p.x + 1, b.cx + b.w / 2 + m);
      let z0 = Math.max(p.z - 1, b.cz - b.d / 2 - m), z1 = Math.min(p.z + 1, b.cz + b.d / 2 + m);
      if (fx > 0) x1 = p.x + 1;
      if (fx < 0) x0 = p.x - 1;
      if (fz > 0) z1 = p.z + 1;
      if (fz < 0) z0 = p.z - 1;
      ground.push({ kind: 'pavement', x0, z0, x1, z1, y: OVERLAY_Y });
    } else {
      ground.push({ kind: groundKind, x0: p.x - 1, z0: p.z - 1, x1: p.x + 1, z1: p.z + 1, y: PLOT_Y });
    }
    const free = freeChecker(p, b);
    const [lx, lz] = [-fz, fx];
    const at = (along: number, lat: number): [number, number] => [p.x + fx * along + lx * lat, p.z + fz * along + lz * lat];
    const backCorners = [at(-0.62, -0.62), at(-0.62, 0.62)];
    const frontCorners = [at(0.68, -0.7), at(0.68, 0.7)];
    const sideMid = [at(0, -0.72), at(0, 0.72)];

    const frontGap = Math.abs((p.x + fx - b.door[0]) * fx + (p.z + fz - b.door[2]) * fz);
    if (frontGap > 0.12 && groundKind !== 'pavement') {
      const len = frontGap;
      const mx = (b.door[0] + p.x + fx) / 2, mz = (b.door[2] + p.z + fz) / 2;
      ground.push({
        kind: 'path',
        x0: mx - (fx ? len / 2 : 0.12), x1: mx + (fx ? len / 2 : 0.12),
        z0: mz - (fz ? len / 2 : 0.12), z1: mz + (fz ? len / 2 : 0.12),
        y: OVERLAY_Y,
      });
    }

    if (groundKind === 'grass') {
      // House: garden trees behind, shrubs and flowers in front, car in the side drive when there is room.
      for (const c of backCorners) if (free(c, 0.25) && rnd() < 0.85) put(PARK_TREES[Math.floor(rnd() * 4)], c[0], PLOT_Y, c[1], rnd() * 6.28, 0.42 + rnd() * 0.1);
      for (const c of frontCorners) {
        if (!free(c, 0.2)) continue;
        if (rnd() < 0.6) put(BUSHES[Math.floor(rnd() * BUSHES.length)], c[0], PLOT_Y, c[1], rnd() * 6.28, 0.8);
        else for (let k = 0; k < 3; k++) put(FLOWERS[Math.floor(rnd() * FLOWERS.length)], c[0] + (rnd() - 0.5) * 0.3, PLOT_Y, c[1] + (rnd() - 0.5) * 0.3, rnd() * 6.28, 0.8);
      }
      const lateralHalf = (fx ? b.d : b.w) / 2;
      const room = 1 - lateralHalf;
      if (room >= 0.5) {
        const side = rnd() < 0.5 ? -1 : 1;
        const lat = side * (lateralHalf + room / 2);
        const [x, z] = at(0.5, lat);
        if (free([x, z], 0.22)) {
          ground.push({ kind: 'path', x0: x - (fx ? 0.5 : 0.24), x1: x + (fx ? 0.5 : 0.24), z0: z - (fz ? 0.5 : 0.24), z1: z + (fz ? 0.5 : 0.24), y: OVERLAY_Y });
          put(CARS[Math.floor(rnd() * CARS.length)], x, OVERLAY_Y, z, ryFacing(b.facing) + (rnd() < 0.5 ? Math.PI : 0), CAR_SCALE, parked);
        }
      }
    } else if (groundKind === 'concrete') {
      const extras: [string, number, number][] = [];
      if (b.kind === 'database') extras.push(rnd() < 0.5 ? [IN('detail-tank'), 0.32, 0.75] : [IN('detail-tank-large'), 0.42, 0.5]);
      if (b.kind === 'worker') extras.push([IN('chimney-small'), 0.16, 1]);
      if (b.kind === 'collector') extras.push([IN('water-tower'), 0.24, 0.55]);
      const spots = [...backCorners, ...sideMid, ...frontCorners];
      for (const [model, r, s] of extras) {
        const c = spots.find((c) => free(c, r));
        if (c) {
          put(model, c[0], PLOT_Y, c[1], ryFacing(b.facing), s);
          spots.splice(spots.indexOf(c), 1);
        }
      }
      for (const c of spots.slice(0, 3)) {
        if (!free(c, 0.3) || rnd() < 0.35) continue;
        const ry = ryFacing(b.facing) + (rnd() < 0.5 ? Q : 0);
        put(CONTAINERS[Math.floor(rnd() * 3)], c[0], PLOT_Y, c[1], ry, 0.85);
        if (rnd() < 0.4) put(CONTAINERS[Math.floor(rnd() * 3)], c[0], PLOT_Y + 0.3, c[1], ry, 0.85);
      }
    } else {
      const frontend = b.kind === 'frontend';
      for (const c of frontCorners) {
        if (!free(c, 0.2)) continue;
        if (frontend && style === 'commercial') put(CM(rnd() < 0.5 ? 'detail-parasol-a' : 'detail-parasol-b'), c[0], PLOT_Y, c[1], ryFacing(b.facing), 0.9);
        else put(SB('planter'), c[0], PLOT_Y, c[1], ryFacing(b.facing) + Q, 0.8);
      }
      for (const c of backCorners) {
        if (!free(c, 0.18)) continue;
        if (style === 'commercial' && rnd() < 0.4) put(R('dumpster'), c[0], PLOT_Y, c[1], ryFacing(b.facing), 0.9);
        else put(SB(rnd() < 0.5 ? 'tree-large' : 'tree-small'), c[0], PLOT_Y, c[1], rnd() * 6.28, 1);
      }
    }
  }

  /** Two facing rows of three bays, some taken. */
  function parkingLot(p: Plot, rnd: () => number, put: Put, ground: GroundPatch[]) {
    ground.push({ kind: 'asphalt', x0: p.x - 1, z0: p.z - 1, x1: p.x + 1, z1: p.z + 1, y: PLOT_Y });
    const d = p.streets[Math.floor(rnd() * 2)];
    const [fx, fz] = DIR_VEC[d];
    const [lx, lz] = [-fz, fx];
    const at = (along: number, lat: number): [number, number] => [p.x + fx * along + lx * lat, p.z + fz * along + lz * lat];
    for (const [row, nose] of [[-0.48, 1], [0.48, -1]] as const) {
      for (const lat of [-0.82, -0.27, 0.27, 0.82]) {
        const [x, z] = at(row, lat);
        const hw = 0.012, hl = 0.36;
        ground.push({ kind: 'line', x0: x - (fx ? hl : hw), x1: x + (fx ? hl : hw), z0: z - (fz ? hl : hw), z1: z + (fz ? hl : hw), y: OVERLAY_Y });
      }
      for (const lat of [-0.545, 0, 0.545]) {
        if (rnd() < 0.3) continue;
        const [x, z] = at(row, lat);
        const ry = Math.atan2(fx * nose, fz * nose);
        put(CARS[Math.floor(rnd() * CARS.length)], x, PLOT_Y, z, ry, CAR_SCALE, parked);
      }
    }
  }

  function emptyPlot(p: Plot, put: Put, ground: GroundPatch[], benches: BenchSpot[]) {
    const rnd = rngFor(p.id, 33);
    const plaza = (p.style === 'downtown' && rnd() < 0.4) || (p.style === 'commercial' && rnd() < 0.2);
    ground.push({ kind: plaza ? 'pavement' : 'grass', x0: p.x - 1, z0: p.z - 1, x1: p.x + 1, z1: p.z + 1, y: PLOT_Y });
    const taken: [number, number, number][] = [];
    const room = (x: number, z: number, r: number) => taken.every(([tx, tz, tr]) => Math.hypot(tx - x, tz - z) >= tr + r);
    const add = (model: string, x: number, z: number, r: number, ry: number, s: DecorItem['s']) => {
      taken.push([x, z, r]);
      put(model, x, PLOT_Y, z, ry, s);
    };

    for (const d of p.streets) {
      if (rnd() < (plaza ? 0.15 : 0.35)) continue;
      const [fx, fz] = DIR_VEC[d];
      const lat = (rnd() < 0.5 ? -1 : 1) * (0.25 + rnd() * 0.3);
      const [lx, lz] = [-fz, fx];
      const x = p.x + fx * 0.84 + lx * lat, z = p.z + fz * 0.84 + lz * lat;
      add(KK('bench'), x, z, 0.3, ryFacing(d), 1.3);
      benches.push({ x: r3(x), z: r3(z), ry: r3(ryFacing(d)), sx: r3(p.x + fx * (1 + RING_INSET) + lx * lat), sz: r3(p.z + fz * (1 + RING_INSET) + lz * lat) });
    }

    if (plaza) {
      add(NK(rnd() < 0.5 ? 'statue_obelisk' : 'statue_column'), p.x, p.z, 0.3, 0, 0.55);
      for (const [dx, dz] of [[-0.62, -0.62], [0.62, -0.62], [-0.62, 0.62], [0.62, 0.62]]) {
        const x = p.x + dx, z = p.z + dz;
        if (!room(x, z, 0.2)) continue;
        add(SB('planter'), x, z, 0.2, dx * dz > 0 ? 0 : Q, 0.75);
        put(SB('tree-large'), x, PLOT_Y + 0.06, z, rnd() * 6.28, 0.8);
      }
      if (rnd() < 0.6) {
        const x = p.x + (rnd() - 0.5) * 0.6, z = p.z + 0.45 * (rnd() < 0.5 ? -1 : 1);
        if (room(x, z, 0.2)) add(CM(rnd() < 0.5 ? 'detail-parasol-a' : 'detail-parasol-b'), x, z, 0.2, rnd() * 6.28, 0.9);
      }
      return;
    }

    if (p.style === 'industrial' && rnd() < 0.6) {
      add(IN('solar-panel-landscape-group'), p.x, p.z, 0.7, rnd() < 0.5 ? 0 : Q, 0.95);
    } else if (rnd() < 0.3) {
      add(NK('statue_column'), p.x, p.z, 0.2, 0, 0.45);
    }
    const n = 3 + Math.floor(rnd() * 3);
    for (let k = 0, tries = 0; k < n && tries < 30; tries++) {
      const x = p.x + (rnd() - 0.5) * 1.5, z = p.z + (rnd() - 0.5) * 1.5;
      if (!room(x, z, 0.3)) continue;
      add(PARK_TREES[Math.floor(rnd() * PARK_TREES.length)], x, z, 0.3, rnd() * 6.28, 0.45 + rnd() * 0.15);
      k++;
    }
    for (let k = 0, tries = 0; k < 7 && tries < 30; tries++) {
      const x = p.x + (rnd() - 0.5) * 1.7, z = p.z + (rnd() - 0.5) * 1.7;
      if (!room(x, z, 0.12)) continue;
      const flower = rnd() < 0.5;
      add(flower ? FLOWERS[Math.floor(rnd() * FLOWERS.length)] : BUSHES[Math.floor(rnd() * BUSHES.length)], x, z, 0.12, rnd() * 6.28, flower ? 0.9 : 0.75);
      k++;
    }
  }

  function parkBlock(b: Block, ex0: number, ex1: number, ez0: number, ez1: number, put: Put, ground: GroundPatch[], benches: BenchSpot[]) {
    const inset = 0.5;
    ground.push({ kind: 'grass', x0: ex0 + inset, z0: ez0 + inset, x1: ex1 - inset, z1: ez1 - inset, y: PLOT_Y });
    const rnd = rngFor(b.id, 44);
    const big = b.size > 5;
    const pcx = (ex0 + ex1) / 2, pcz = (ez0 + ez1) / 2;
    const pond = big || rnd() < 0.5;
    const prx = big ? 2.1 + rnd() * 0.7 : pond ? 0.75 + rnd() * 0.2 : 0.42;
    const prz = big ? 1.5 + rnd() * 0.5 : pond ? 0.55 + rnd() * 0.15 : 0.42;
    if (pond) {
      ground.push({ kind: 'water', x0: pcx - prx, z0: pcz - prz, x1: pcx + prx, z1: pcz + prz, y: OVERLAY_Y });
      for (let a = 0; a < Math.PI * 2; a += big ? 0.3 : 0.55) {
        const x = pcx + Math.cos(a) * (prx + 0.06), z = pcz + Math.sin(a) * (prz + 0.06);
        const h = hashInts(Math.round(x * 10), Math.round(z * 10), 45);
        put(NK(['stone_smallA', 'stone_smallB', 'stone_smallC', 'stone_smallFlatA'][h % 4]), x, PLOT_Y, z, unit(h) * 6.28, big ? 0.6 : 0.45);
      }
      put(NK('lily_large'), pcx - prx * 0.4, OVERLAY_Y + 0.002, pcz + prz * 0.25, 0.4, big ? 1 : 0.6);
      put(NK('lily_small'), pcx + prx * 0.3, OVERLAY_Y + 0.002, pcz - prz * 0.3, 1.4, big ? 1 : 0.6);
    } else {
      ground.push({ kind: 'pavement', x0: pcx - prx, z0: pcz - prz, x1: pcx + prx, z1: pcz + prz, y: OVERLAY_Y });
      put(NK(rnd() < 0.5 ? 'statue_obelisk' : 'statue_ring'), pcx, OVERLAY_Y, pcz, 0, 0.5);
    }

    // Four gravel paths from the sidewalk to the pond, a bench at the end of each.
    const pw = 0.2;
    const spokes: [number, number, number, number, Dir][] = [
      [pcx, ez0 + inset, pcx, pcz - prz - 0.25, N],
      [pcx, ez1 - inset, pcx, pcz + prz + 0.25, S],
      [ex0 + inset, pcz, pcx - prx - 0.25, pcz, W],
      [ex1 - inset, pcz, pcx + prx + 0.25, pcz, E],
    ];
    for (const [x0, z0, x1, z1, d] of spokes) {
      ground.push({ kind: 'path', x0: Math.min(x0, x1) - (x0 === x1 ? pw : 0), x1: Math.max(x0, x1) + (x0 === x1 ? pw : 0), z0: Math.min(z0, z1) - (z0 === z1 ? pw : 0), z1: Math.max(z0, z1) + (z0 === z1 ? pw : 0), y: OVERLAY_Y });
      const [fx, fz] = DIR_VEC[d];
      const side = rnd() < 0.5 ? -1 : 1;
      const [lx, lz] = [-fz * side, fx * side];
      const bx = x1 + fx * 0.35 + lx * 0.42, bz = z1 + fz * 0.35 + lz * 0.42;
      const ry = Math.atan2(-lx, -lz);
      put(KK('bench'), bx, PLOT_Y, bz, ry, 1.3);
      benches.push({ x: r3(bx), z: r3(bz), ry: r3(ry), sx: r3(x0 - fx * (inset - RING_INSET)), sz: r3(z0 - fz * (inset - RING_INSET)), via: [[r3(x0), r3(z0)], [r3(x1 + fx * 0.35), r3(z1 + fz * 0.35)]] });
    }

    const nearSpoke = (x: number, z: number, r: number) => Math.abs(x - pcx) < pw + r || Math.abs(z - pcz) < pw + r;
    const step = big ? 0.8 : 0.62;
    for (let gx = ex0 + inset + 0.3; gx <= ex1 - inset - 0.2; gx += step) {
      for (let gz = ez0 + inset + 0.3; gz <= ez1 - inset - 0.2; gz += step) {
        const h = hashInts(Math.round(gx * 20), Math.round(gz * 20), 46);
        const x = gx + (unit(h) - 0.5) * 0.4, z = gz + (unit(hashInts(h, 1)) - 0.5) * 0.4;
        const pd = ((x - pcx) / (prx + (big ? 0.7 : 0.35))) ** 2 + ((z - pcz) / (prz + (big ? 0.7 : 0.35))) ** 2;
        if (pd < 1) continue;
        const roll = unit(hashInts(h, 2));
        if (roll < (big ? 0.4 : 0.62) && !nearSpoke(x, z, 0.26)) put(PARK_TREES[h % PARK_TREES.length], x, PLOT_Y, z, unit(h) * 6.28, (big ? 0.5 : 0.44) + unit(hashInts(h, 3)) * 0.18);
        else if (roll < (big ? 0.5 : 0.75) && !nearSpoke(x, z, 0.15)) put(BUSHES[h % BUSHES.length], x, PLOT_Y, z, unit(h) * 6.28, 0.85);
        else if (roll < (big ? 0.6 : 0.88) && !nearSpoke(x, z, 0.1)) put(FLOWERS[h % FLOWERS.length], x, PLOT_Y, z, unit(h) * 6.28, 1);
        else if (roll < (big ? 0.62 : 0.9) && !nearSpoke(x, z, 0.3)) put(NK(['rock_smallA', 'rock_smallC', 'rock_largeA'][h % 3]), x, PLOT_Y, z, unit(h) * 6.28, 0.6);
      }
    }
  }
}

type Put = (model: string, x: number, y: number, z: number, ry?: number, s?: DecorItem['s'], into?: DecorItem[]) => void;

function streetFurniture(b: Block, ex0: number, ex1: number, ez0: number, ez1: number, put: Put) {
  const sides: [Dir, (t: number) => [number, number]][] = [
    [N, (t) => [ex0 + t, ez0 + CURB_INSET]],
    [E, (t) => [ex1 - CURB_INSET, ez0 + t]],
    [S, (t) => [ex1 - t, ez1 - CURB_INSET]],
    [W, (t) => [ex0 + CURB_INSET, ez1 - t]],
  ];
  const green = b.style === 'residential' || b.style === 'commercial';
  const lamps = b.park ? [2.5, 8.5] : [2.5];
  const trees = b.park ? [1.5, 3.5, 7.5, 9.5] : [1.0, 4.0];
  for (const [d, at] of sides) {
    const h = hash32(`${b.id}:${d}`, 9);
    for (const t of lamps) {
      const [lx, lz] = at(t);
      put(R(b.style === 'industrial' ? 'light-square' : 'light-curved'), lx, WALK_Y, lz, ryArm(d));
    }
    if (green || b.style === 'downtown') {
      for (const t of trees) {
        const [x, z] = at(t);
        const hh = hashInts(Math.round(x * 4), Math.round(z * 4), 10);
        if (b.style === 'residential') put(PARK_TREES[hh % 3], x, WALK_Y, z, unit(hh) * 6.28, 0.4);
        else put(SB(hh % 2 ? 'tree-large' : 'tree-small'), x, WALK_Y, z, unit(hh) * 6.28, 1);
      }
    } else {
      const [x, z] = at(1.0);
      put(R('electricity-pole-single'), x, WALK_Y, z, ryFacing(d));
    }
    if (h % 4 === 1) {
      const [x, z] = at(2.0);
      put(KK('firehydrant'), x, WALK_Y, z, ryFacing(d));
    }
  }
  if (!b.park && (b.style === 'downtown' || b.style === 'commercial')) {
    const corners: [number, number, number][] = [
      [ex0 + 0.1, ez0 + 0.1, Math.atan2(-1, -1)],
      [ex1 - 0.1, ez0 + 0.1, Math.atan2(1, -1)],
      [ex1 - 0.1, ez1 - 0.1, Math.atan2(1, 1)],
      [ex0 + 0.1, ez1 - 0.1, Math.atan2(-1, 1)],
    ];
    for (const [x, z, ry] of corners) put(R('traffic-light'), x, WALK_Y, z, ry);
  }
}

/** Shared plot boundaries get one fence when either neighbour is a house garden. */
function fences(b: Block, plots: Plot[], byPlot: Map<string, BuildingPlacement>, put: Put) {
  const garden = (p: Plot | undefined) => {
    const bld = p && byPlot.get(p.id);
    return !!bld && p!.style === 'residential' && bld.kind !== 'database' && bld.kind !== 'worker' && bld.kind !== 'collector';
  };
  const at = (px: number, pz: number) => plots.find((p) => p.x === b.i0 + 1 + px * 2 && p.z === b.j0 + 1 + pz * 2);
  const fenceModel = SB('fence');
  const seg = 0.5;
  for (const row of [0, 1]) {
    if (!garden(at(0, row)) && !garden(at(1, row))) continue;
    const x = b.i0 + 2, z0 = b.j0 + row * 2;
    for (let k = 0; k < 4; k++) put(fenceModel, x, PLOT_Y, z0 + seg * (k + 0.5), Q, [1.05, 1, 1]);
  }
  for (const col of [0, 1]) {
    if (!garden(at(col, 0)) && !garden(at(col, 1))) continue;
    const z = b.j0 + 2, x0 = b.i0 + col * 2;
    for (let k = 0; k < 4; k++) put(fenceModel, x0 + seg * (k + 0.5), PLOT_Y, z, 0, [1.05, 1, 1]);
  }
}

function freeChecker(p: Plot, b: BuildingPlacement) {
  return ([x, z]: [number, number], r: number) => {
    if (Math.abs(x - p.x) > 1 - r * 0.6 || Math.abs(z - p.z) > 1 - r * 0.6) return false;
    return Math.abs(x - b.cx) >= b.w / 2 + r || Math.abs(z - b.cz) >= b.d / 2 + r;
  };
}
