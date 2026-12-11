import { serviceId, type Service, type ServiceKind } from '../model/types';
import { hash32 } from '../util/hash';
import { buildingPool, fillerPool, tierOf } from './buildings';
import { buildDecor } from './decor';
import { BLOCK, CELL, PLOT, PLOT_Y, facingRot, key, rotQ, styleForNamespace } from './grid';
import { MODELS } from './models.gen';
import { buildNav } from './nav';
import { buildRoads, classifyTiles } from './roads';
import { DIR_VEC, E, N, S, W, type Block, type BuildingPlacement, type CityLayout, type Dir, type District, type DistrictStyle, type Plot } from './types';

export interface LayoutOptions {
  /**
   * Layout this one grows from. Its district blocks and building plots are kept for services that
   * still exist, which makes growth append-only even when services carry no `createdAt`.
   */
  previous?: CityLayout;
  /** District style per namespace, overriding the name heuristics (styleForNamespace). */
  styles?: Record<string, DistrictStyle>;
}

/** Longest footprint side a building may have on a 2x2 plot. */
const MAX_FOOT = 1.76;
const SETBACK: Record<string, number> = { residential: 0.32, commercial: 0.1, downtown: 0.14, industrial: 0.2 };
const PLOTS_PER_BLOCK = 4;

/** Central park: the whole cell (0,0), i.e. blocks (0..1, 0..1). No district ever claims it. */
const PARK_BLOCKS: [number, number][] = [[0, 0], [1, 0], [0, 1], [1, 1]];
const isParkBlock = (bx: number, bz: number) => (bx === 0 || bx === 1) && (bz === 0 || bz === 1);
/** Park centre in block coordinates, and in tiles. */
const CENTRE = 1;
const CENTRE_TILE = 6;
/** Distance in blocks from the park centre at which each style is born: towers hug the park. */
const RING: Record<DistrictStyle, number> = { downtown: 1.9, commercial: 2.8, residential: 3.8, industrial: 4.1 };

interface Item {
  s: Service;
  id: string;
  h: number;
}

/**
 * Placement priority: creation time first (so a later service can never take an earlier one's
 * plot or block), then identity hash. Never the input order.
 */
function byPriority(a: Item, b: Item): number {
  const ta = a.s.createdAt ?? Number.POSITIVE_INFINITY;
  const tb = b.s.createdAt ?? Number.POSITIVE_INFINITY;
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.h !== b.h) return a.h - b.h;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export const blockId = (bx: number, bz: number): string => `b:${bx},${bz}`;

/** Block (bx,bz) lies in cell floor(b/2); a cell's two blocks start at local tiles 1 and 7 (avenue at 13). */
export function blockOrigin(bx: number, bz: number): [number, number] {
  const cx = Math.floor(bx / 2), cz = Math.floor(bz / 2);
  return [cx * CELL + (bx - 2 * cx === 0 ? 1 : 7), cz * CELL + (bz - 2 * cz === 0 ? 1 : 7)];
}

export function blockPlots(bx: number, bz: number, namespace: string, style: DistrictStyle): Plot[] {
  const [i0, j0] = blockOrigin(bx, bz);
  const out: Plot[] = [];
  let p = 0;
  for (const pz of [0, 1]) {
    for (const px of [0, 1]) {
      out.push({
        id: `p:${bx},${bz}:${p++}`,
        blockId: blockId(bx, bz),
        namespace,
        style,
        x: i0 + 1 + px * PLOT,
        z: j0 + 1 + pz * PLOT,
        streets: [pz === 0 ? N : S, px === 0 ? W : E],
      });
    }
  }
  return out;
}

export function createLayout(services: Service[], opts: LayoutOptions = {}): CityLayout {
  const items: Item[] = services.map((s) => ({ s, id: serviceId(s), h: hash32(serviceId(s)) }));
  const seen = new Set<string>();
  for (const it of items) {
    if (seen.has(it.id)) throw new Error(`duplicate service ${it.id}`);
    seen.add(it.id);
  }
  items.sort(byPriority);
  const styleOf = (ns: string): DistrictStyle => opts.styles?.[ns] ?? styleForNamespace(ns);

  const blockOwner = new Map<string, string>();
  const districts = new Map<string, { blocks: [number, number][]; plots: Plot[] }>();
  const plotOwner = new Map<string, string>();
  const plotOf = new Map<string, Plot>();
  const assigned = new Map<string, Plot>();
  const free = (bx: number, bz: number) => !blockOwner.has(key(bx, bz)) && !isParkBlock(bx, bz);

  const claimBlock = (ns: string, b: [number, number]) => {
    blockOwner.set(key(b[0], b[1]), ns);
    const d = districts.get(ns) ?? districts.set(ns, { blocks: [], plots: [] }).get(ns)!;
    d.blocks.push(b);
    for (const p of blockPlots(b[0], b[1], ns, styleOf(ns))) {
      d.plots.push(p);
      plotOf.set(p.id, p);
    }
  };

  const namespaces = new Set(items.map((i) => i.s.namespace));
  const prev = opts.previous;
  if (prev) {
    for (const d of prev.districts) if (namespaces.has(d.namespace)) for (const b of d.blocks) claimBlock(d.namespace, b);
    for (const it of items) {
      const b = prev.buildings[it.id];
      const plot = b && plotOf.get(b.plotId);
      if (plot && plot.namespace === it.s.namespace && !plotOwner.has(plot.id)) {
        plotOwner.set(plot.id, it.id);
        assigned.set(it.id, plot);
      }
    }
  }

  /** A district is born as a single block on its style's ring around the central park. */
  const ensureDistrict = (ns: string) => {
    const existing = districts.get(ns);
    if (existing) return existing;
    const style = styleOf(ns);
    const angle = (hash32(ns, 1) / 4294967296) * Math.PI * 2;
    const tx = CENTRE + Math.cos(angle) * RING[style], tz = CENTRE + Math.sin(angle) * RING[style];
    let best: [number, number] = [0, 0];
    let bestD = Infinity;
    for (let r = 0; bestD === Infinity; r += 6) {
      for (let bx = Math.floor(tx) - 6 - r; bx <= Math.floor(tx) + 6 + r; bx++) {
        for (let bz = Math.floor(tz) - 6 - r; bz <= Math.floor(tz) + 6 + r; bz++) {
          if (!free(bx, bz)) continue;
          const d = Math.hypot(bx + 0.5 - tx, bz + 0.5 - tz);
          if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && (bz < best[1] || (bz === best[1] && bx < best[0])))) {
            best = [bx, bz];
            bestD = d;
          }
        }
      }
    }
    claimBlock(ns, best);
    return districts.get(ns)!;
  };

  /** A full district claims the nearest free block, preferring its birthplace and the city centre. */
  const growDistrict = (ns: string) => {
    const d = districts.get(ns)!;
    const [sx, sz] = d.blocks[0];
    const cand = new Map<string, [number, number]>();
    for (let ring = 1; cand.size === 0; ring++) {
      for (const [bx, bz] of d.blocks) {
        for (let dx = -ring; dx <= ring; dx++) {
          for (let dz = -ring; dz <= ring; dz++) {
            if (Math.abs(dx) + Math.abs(dz) !== ring) continue;
            if (free(bx + dx, bz + dz)) cand.set(key(bx + dx, bz + dz), [bx + dx, bz + dz]);
          }
        }
      }
    }
    const score = (c: [number, number]) => Math.hypot(c[0] - sx, c[1] - sz) + 0.35 * Math.hypot(c[0] + 0.5 - CENTRE, c[1] + 0.5 - CENTRE);
    const list = [...cand.values()].sort((a, b) => score(a) - score(b) || a[1] - b[1] || a[0] - b[0]);
    claimBlock(ns, list[0]);
  };

  for (const it of items) {
    if (assigned.has(it.id)) continue;
    let d = ensureDistrict(it.s.namespace);
    let plot: Plot | undefined;
    for (let attempt = 0; !plot; attempt++) {
      const start = it.h % PLOTS_PER_BLOCK;
      for (let t = 0; t < d.plots.length; t++) {
        const p = d.plots[(start + t) % d.plots.length];
        if (!plotOwner.has(p.id)) {
          plot = p;
          break;
        }
      }
      if (!plot) {
        growDistrict(it.s.namespace);
        d = districts.get(it.s.namespace)!;
      }
      if (attempt > 256) throw new Error('layout: cannot place service');
    }
    plotOwner.set(plot.id, it.id);
    assigned.set(it.id, plot);
  }

  const buildings: Record<string, BuildingPlacement> = {};
  for (const it of items) buildings[it.id] = place(it, assigned.get(it.id)!);

  const districtList: District[] = [...districts.entries()]
    .map(([namespace, d]) => ({ namespace, style: styleOf(namespace), blocks: d.blocks.map((c) => [c[0], c[1]] as [number, number]) }))
    .sort((a, b) => (a.namespace < b.namespace ? -1 : 1));

  // Footprint: claimed blocks, the park, and infill blocks wedged between them (background buildings).
  const built = new Set(blockOwner.keys());
  for (const [bx, bz] of PARK_BLOCKS) built.add(key(bx, bz));
  // Every claimed block is tied to the park by an L of street blocks (x first, then z). Being a
  // union over claimed blocks, this only ever grows, so no road disappears as the city grows.
  const corridor: [number, number][] = [];
  for (const k of blockOwner.keys()) {
    let [bx, bz] = k.split(',').map(Number);
    while (bx < 0 || bx > 1) {
      bx += bx < 0 ? 1 : -1;
      if (!built.has(key(bx, bz)) && !isParkBlock(bx, bz)) corridor.push([bx, bz]);
      built.add(key(bx, bz));
    }
    while (bz < 0 || bz > 1) {
      bz += bz < 0 ? 1 : -1;
      if (!built.has(key(bx, bz)) && !isParkBlock(bx, bz)) corridor.push([bx, bz]);
      built.add(key(bx, bz));
    }
  }
  const coords = [...built].map((k) => k.split(',').map(Number));
  const minBx = Math.min(...coords.map((c) => c[0])), maxBx = Math.max(...coords.map((c) => c[0]));
  const minBz = Math.min(...coords.map((c) => c[1])), maxBz = Math.max(...coords.map((c) => c[1]));
  const infill: [number, number][] = [...corridor];
  for (let changed = true; changed; ) {
    changed = false;
    for (let bz = minBz; bz <= maxBz; bz++) {
      for (let bx = minBx; bx <= maxBx; bx++) {
        if (built.has(key(bx, bz))) continue;
        const n = DIR_VEC.filter(([dx, dz]) => built.has(key(bx + dx, bz + dz))).length;
        let nearDistrict = false;
        for (let dx = -1; dx <= 1 && !nearDistrict; dx++) for (let dz = -1; dz <= 1; dz++) if (blockOwner.has(key(bx + dx, bz + dz))) nearDistrict = true;
        if (n >= 3 || (n >= 2 && nearDistrict)) {
          built.add(key(bx, bz));
          infill.push([bx, bz]);
          changed = true;
        }
      }
    }
  }
  infill.sort((a, b) => a[1] - b[1] || a[0] - b[0]);

  const parkKeys = new Set(PARK_BLOCKS.map(([a, b]) => key(a, b)));
  const map = classifyTiles(new Set([...built].filter((k) => !parkKeys.has(k))), new Set([key(0, 0)]));
  const roads = buildRoads(map);

  const blocks: Block[] = [];
  const plots: Plot[] = [];
  for (const d of districtList) {
    for (const [bx, bz] of d.blocks) {
      const [i0, j0] = blockOrigin(bx, bz);
      blocks.push({ id: blockId(bx, bz), i0, j0, size: BLOCK, park: false, filler: false, namespace: d.namespace, style: d.style });
      plots.push(...blockPlots(bx, bz, d.namespace, d.style));
    }
  }
  for (const [bx, bz] of infill) {
    let style: DistrictStyle = 'residential', bestD = Infinity;
    for (const d of districtList) {
      for (const [cx, cz] of d.blocks) {
        const dd = Math.abs(cx - bx) + Math.abs(cz - bz);
        if (dd < bestD) {
          bestD = dd;
          style = d.style;
        }
      }
    }
    const [i0, j0] = blockOrigin(bx, bz);
    blocks.push({ id: blockId(bx, bz), i0, j0, size: BLOCK, park: false, filler: true, namespace: '', style });
    plots.push(...blockPlots(bx, bz, '', style));
  }
  blocks.push({ id: 'park:0,0', i0: 1, j0: 1, size: 11, park: true, filler: false, namespace: '', style: 'residential' });

  const byPlot = new Map<string, BuildingPlacement>();
  for (const b of Object.values(buildings)) byPlot.set(b.plotId, b);
  const decor = buildDecor({ map, roads, blocks, plots, byPlot, filler: fillerPlacement });
  const nav = buildNav({ map, roads, blocks, plots, buildings, benches: decor.benches });

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [i, j] of map.entries()) {
    minX = Math.min(minX, i - 0.5);
    maxX = Math.max(maxX, i + 0.5);
    minZ = Math.min(minZ, j - 0.5);
    maxZ = Math.max(maxZ, j + 0.5);
  }

  return {
    districts: districtList,
    blocks,
    plots,
    buildings,
    fillers: decor.fillers,
    roads,
    ground: decor.ground,
    decor: decor.decor,
    parked: decor.parked,
    nav,
    bounds: { minX, maxX, minZ, maxZ },
    parks: [[0, 0]],
  };
}

function place(it: Item, plot: Plot): BuildingPlacement {
  const tier = it.s.tier ?? tierOf(it.s.requestRate);
  const pool = buildingPool(it.s.kind, plot.style, tier);
  const model = pool[hash32(it.id, 3) % pool.length];
  const facing: Dir = plot.streets[(hash32(it.id, 5) >>> 7) & 1];
  return geometry(it.id, it.s.namespace, it.s.kind, tier, plot, model, facing);
}

/** Background building for an empty plot: model by style and distance from the park (skyline gradient). */
function fillerPlacement(plot: Plot): BuildingPlacement {
  const h = hash32(plot.id, 77);
  const pool = fillerPool(plot.style, Math.hypot(plot.x - CENTRE_TILE, plot.z - CENTRE_TILE), h);
  const model = pool[(h >>> 4) % pool.length];
  const facing: Dir = plot.streets[(h >>> 9) & 1];
  return geometry(`filler:${plot.id}`, '', 'api', 0, plot, model, facing);
}

function geometry(id: string, namespace: string, kind: ServiceKind, tier: number, plot: Plot, model: string, facing: Dir): BuildingPlacement {
  const info = MODELS[model];
  if (!info) throw new Error(`unknown model ${model}`);
  const [sx, sy, sz] = info.size;
  const scale = Math.min(1, MAX_FOOT / Math.max(sx, sz));
  const rot = facingRot(facing);
  const odd = rot % 2 === 1;
  const w = (odd ? sz : sx) * scale;
  const d = (odd ? sx : sz) * scale;
  const depth = facing === N || facing === S ? d : w;
  const [fx, fz] = DIR_VEC[facing];
  const push = Math.max(0, PLOT / 2 - SETBACK[plot.style] - depth / 2);
  const cx = plot.x + fx * push;
  const cz = plot.z + fz * push;
  const [ox, oz] = rotQ((info.min[0] + sx / 2) * scale, (info.min[2] + sz / 2) * scale, rot);
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  return {
    serviceId: id,
    namespace,
    kind,
    plotId: plot.id,
    model,
    x: r3(cx - ox),
    y: PLOT_Y,
    z: r3(cz - oz),
    rot,
    scale: r3(scale),
    tier,
    facing,
    height: r3(sy * scale),
    cx: r3(cx),
    cz: r3(cz),
    w: r3(w),
    d: r3(d),
    door: [r3(cx + (fx * depth) / 2), PLOT_Y, r3(cz + (fz * depth) / 2)],
  };
}
