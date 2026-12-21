import { serviceId, type Service, type ServiceKind } from '../model/types';
import { hash32, unit } from '../util/hash';
import { buildingPool, fillerPool, tierOf } from './buildings';
import { buildDecor } from './decor';
import { PLOT_Y, facingRot, key, rotQ, styleForNamespace } from './grid';
import { Lattice, PARK_SIZE, normalizeSeed, planSlot, type Leaf, type SlotPlan } from './lattice';
import { MODELS } from './models.gen';
import { buildNav } from './nav';
import { blockPlots } from './plots';
import { buildRoads, classifyTiles, type BuiltSlot } from './roads';
import { DIR_VEC, N, S, type Block, type BuildingPlacement, type CityLayout, type Dir, type District, type DistrictStyle, type Plot } from './types';

export interface LayoutOptions {
  /**
   * Layout this one grows from. Its zoned slots, district blocks and building plots are kept for
   * services that still exist, which makes growth append-only even when services carry no
   * `createdAt`. Ignored when it was laid out with another seed.
   */
  previous?: CityLayout;
  /** District style per namespace, overriding the name heuristics (styleForNamespace). */
  styles?: Record<string, DistrictStyle>;
  /** Draws the street grid, block patterns and district sites; same seed and services, same city. */
  seed?: number | string;
}

/** Clearance kept between a building and its plot edges. */
const PLOT_MARGIN = 0.24;
const SETBACK: Record<string, number> = { residential: 0.32, commercial: 0.1, downtown: 0.14, industrial: 0.2 };
/** Setbacks vary this much from plot to plot, except downtown where towers line the street. */
const SETBACK_JITTER: Record<string, number> = { residential: 0.18, commercial: 0.12, downtown: 0, industrial: 0.2 };

const CENTRE_TILE = 1 + (PARK_SIZE - 1) / 2;
/** Distance in tiles from the park centre at which each style is born: towers hug the park. */
const RING: Record<DistrictStyle, number> = { downtown: 12, commercial: 18, residential: 24, industrial: 26 };
/** Rough slot pitch, only to centre the search for a district's birthplace. */
const PITCH = 13;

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

export const blockId = (sx: number, sz: number, k: number): string => `b:${sx},${sz}:${k}`;

function parseBlockId(id: string): [number, number, number] | null {
  const m = /^b:(-?\d+),(-?\d+):(\d+)$/.exec(id);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const centreOf = (r: { x0: number; z0: number; w: number; d: number }): [number, number] => [r.x0 + (r.w - 1) / 2, r.z0 + (r.d - 1) / 2];

export function createLayout(services: Service[], opts: LayoutOptions = {}): CityLayout {
  const seed = normalizeSeed(opts.seed);
  const lat = new Lattice(seed);
  const items: Item[] = services.map((s) => ({ s, id: serviceId(s), h: hash32(serviceId(s)) }));
  const seen = new Set<string>();
  for (const it of items) {
    if (seen.has(it.id)) throw new Error(`duplicate service ${it.id}`);
    seen.add(it.id);
  }
  items.sort(byPriority);
  const styleOf = (ns: string): DistrictStyle => opts.styles?.[ns] ?? styleForNamespace(ns);

  /** Slot -> style whose street pattern it was given when a district first claimed land in it. */
  const zones = new Map<string, DistrictStyle>();
  const plans = new Map<string, SlotPlan>();
  const planOf = (sx: number, sz: number, style: DistrictStyle | null): SlotPlan => {
    const k = `${sx},${sz}:${style}`;
    return plans.get(k) ?? plans.set(k, planSlot(lat, sx, sz, style)).get(k)!;
  };
  const leafOwner = new Map<string, string>();
  const leafRect = new Map<string, Leaf>();
  const districts = new Map<string, { blocks: string[]; plots: Plot[] }>();
  const plotOwner = new Map<string, string>();
  const plotOf = new Map<string, Plot>();
  const assigned = new Map<string, Plot>();

  const leafBlock = (id: string, leaf: Leaf, namespace: string, style: DistrictStyle, filler: boolean): Block => ({
    id, i0: leaf.x0, j0: leaf.z0, w: leaf.w, d: leaf.d, park: leaf.park, filler, namespace, style,
  });

  const claim = (ns: string, sx: number, sz: number, k: number): boolean => {
    const sk = key(sx, sz);
    const zone = zones.get(sk) ?? styleOf(ns);
    const leaf = planOf(sx, sz, zone).leaves[k];
    const id = blockId(sx, sz, k);
    if (!leaf || leaf.park || leafOwner.has(id) || (sx === 0 && sz === 0)) return false;
    zones.set(sk, zone);
    leafOwner.set(id, ns);
    leafRect.set(id, leaf);
    const d = districts.get(ns) ?? districts.set(ns, { blocks: [], plots: [] }).get(ns)!;
    d.blocks.push(id);
    for (const p of blockPlots(leafBlock(id, leaf, ns, styleOf(ns), false), zone).plots) {
      d.plots.push(p);
      plotOf.set(p.id, p);
    }
    return true;
  };

  const namespaces = new Set(items.map((i) => i.s.namespace));
  const prev = opts.previous && opts.previous.seed === seed ? opts.previous : undefined;
  if (prev) {
    for (const [sx, sz, style] of prev.zones) zones.set(key(sx, sz), style);
    for (const d of prev.districts) {
      if (!namespaces.has(d.namespace)) continue;
      for (const id of d.blocks) {
        const at = parseBlockId(id);
        if (at) claim(d.namespace, ...at);
      }
    }
    for (const it of items) {
      const b = prev.buildings[it.id];
      const plot = b && plotOf.get(b.plotId);
      if (plot && plot.namespace === it.s.namespace && !plotOwner.has(plot.id)) {
        plotOwner.set(plot.id, it.id);
        assigned.set(it.id, plot);
      }
    }
  }

  /** Free blocks a district of `style` may claim in a slot: its own style's zones, or new land. */
  const candidates = (sx: number, sz: number, style: DistrictStyle): { sx: number; sz: number; k: number; c: [number, number] }[] => {
    if (sx === 0 && sz === 0) return [];
    const zone = zones.get(key(sx, sz));
    if (zone && zone !== style) return [];
    return planOf(sx, sz, zone ?? style)
      .leaves.map((l, k) => ({ sx, sz, k, l }))
      .filter(({ l, k }) => !l.park && !leafOwner.has(blockId(sx, sz, k)))
      .map(({ k, l }) => ({ sx, sz, k, c: centreOf(l) }));
  };
  const better = (a: { sx: number; sz: number; k: number }, b: { sx: number; sz: number; k: number }) =>
    a.sz !== b.sz ? a.sz < b.sz : a.sx !== b.sx ? a.sx < b.sx : a.k < b.k;

  /** A district is born on the block nearest a point on its style's ring around the central park. */
  const ensureDistrict = (ns: string) => {
    const existing = districts.get(ns);
    if (existing) return existing;
    const style = styleOf(ns);
    const angle = unit(lat.hash(`ring:${ns}`)) * Math.PI * 2;
    const tx = CENTRE_TILE + Math.cos(angle) * RING[style], tz = CENTRE_TILE + Math.sin(angle) * RING[style];
    const ax = Math.round((tx - CENTRE_TILE) / PITCH), az = Math.round((tz - CENTRE_TILE) / PITCH);
    let best: { sx: number; sz: number; k: number } | null = null;
    let bestD = Infinity;
    for (let r = 2; !best; r += 2) {
      for (let sx = ax - r; sx <= ax + r; sx++) {
        for (let sz = az - r; sz <= az + r; sz++) {
          for (const c of candidates(sx, sz, style)) {
            const d = Math.hypot(c.c[0] - tx, c.c[1] - tz);
            if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && best && better(c, best))) {
              best = c;
              bestD = d;
            }
          }
        }
      }
    }
    claim(ns, best.sx, best.sz, best.k);
    return districts.get(ns)!;
  };

  /** A full district claims a free block: first in its own slots, then ever further out. */
  const growDistrict = (ns: string) => {
    const d = districts.get(ns)!;
    const style = styleOf(ns);
    const [bx, bz] = centreOf(leafRect.get(d.blocks[0])!);
    const own = [...new Set(d.blocks.map((id) => parseBlockId(id)!.slice(0, 2).join(',')))].map((k) => k.split(',').map(Number));
    for (let ring = 0; ring < 64; ring++) {
      const cand = new Map<string, { sx: number; sz: number; k: number; c: [number, number] }>();
      for (const [sx, sz] of own) {
        for (let dx = -ring; dx <= ring; dx++) {
          for (let dz = -ring; dz <= ring; dz++) {
            if (Math.abs(dx) + Math.abs(dz) !== ring) continue;
            for (const c of candidates(sx + dx, sz + dz, style)) cand.set(blockId(c.sx, c.sz, c.k), c);
          }
        }
      }
      if (!cand.size) continue;
      const score = (c: { c: [number, number] }) => Math.hypot(c.c[0] - bx, c.c[1] - bz) + 0.35 * Math.hypot(c.c[0] - CENTRE_TILE, c.c[1] - CENTRE_TILE);
      const list = [...cand.values()].sort((a, b) => score(a) - score(b) || (better(a, b) ? -1 : 1));
      claim(ns, list[0].sx, list[0].sz, list[0].k);
      return;
    }
    throw new Error('layout: no room to grow');
  };

  for (const it of items) {
    if (assigned.has(it.id)) continue;
    let d = ensureDistrict(it.s.namespace);
    let plot: Plot | undefined;
    for (let attempt = 0; !plot; attempt++) {
      const start = it.h % 4;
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
    .map(([namespace, d]) => ({ namespace, style: styleOf(namespace), blocks: d.blocks.slice() }))
    .sort((a, b) => (a.namespace < b.namespace ? -1 : 1));

  // Footprint: zoned slots, the park, and filler slots wedged between them (background buildings,
  // and only the slot's first street, which any district's pattern keeps).
  const parse = (k: string) => k.split(',').map(Number) as [number, number];
  const zoned = [...zones.keys()].map(parse);
  const built = new Set<string>([key(0, 0), ...zones.keys()]);
  // Every zoned slot is tied to the park by an L of filler slots (x first, then z). Being a union
  // over zones, which are never given up, this only ever grows, so no road disappears.
  const corridor: [number, number][] = [];
  for (const [zx, zz] of zoned) {
    let sx = zx, sz = zz;
    const step = () => {
      if (!built.has(key(sx, sz))) corridor.push([sx, sz]);
      built.add(key(sx, sz));
    };
    while (sx !== 0) {
      sx += sx < 0 ? 1 : -1;
      step();
    }
    while (sz !== 0) {
      sz += sz < 0 ? 1 : -1;
      step();
    }
  }
  const coords = [...built].map(parse);
  const minSx = Math.min(...coords.map((c) => c[0])), maxSx = Math.max(...coords.map((c) => c[0]));
  const minSz = Math.min(...coords.map((c) => c[1])), maxSz = Math.max(...coords.map((c) => c[1]));
  const infill: [number, number][] = [...corridor];
  for (let changed = true; changed; ) {
    changed = false;
    for (let sz = minSz; sz <= maxSz; sz++) {
      for (let sx = minSx; sx <= maxSx; sx++) {
        if (built.has(key(sx, sz))) continue;
        const n = DIR_VEC.filter(([dx, dz]) => built.has(key(sx + dx, sz + dz))).length;
        // Only pockets enclosed on three sides: slots are big, so the outline stays ragged.
        if (n >= 3) {
          built.add(key(sx, sz));
          infill.push([sx, sz]);
          changed = true;
        }
      }
    }
  }
  infill.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  zoned.sort((a, b) => a[1] - b[1] || a[0] - b[0]);

  const slots: BuiltSlot[] = [
    { sx: 0, sz: 0, park: true },
    ...zoned.map(([sx, sz]) => ({ sx, sz, park: false, plan: planOf(sx, sz, zones.get(key(sx, sz))!) })),
    ...infill.map(([sx, sz]) => ({ sx, sz, park: false, plan: planOf(sx, sz, null) })),
  ];
  const map = classifyTiles(lat, slots);
  const roads = buildRoads(map);

  const blocks: Block[] = [];
  const plots: Plot[] = [];
  const addBlock = (b: Block, geometry: DistrictStyle) => {
    if (!b.park) {
      const bp = blockPlots(b, geometry, b.style);
      plots.push(...bp.plots);
      if (bp.court) b.court = bp.court;
    }
    blocks.push(b);
  };
  for (const [sx, sz] of zoned) {
    const zone = zones.get(key(sx, sz))!;
    planOf(sx, sz, zone).leaves.forEach((leaf, k) => {
      const id = blockId(sx, sz, k);
      const ns = leafOwner.get(id);
      addBlock(leafBlock(id, leaf, ns ?? '', ns ? styleOf(ns) : zone, !ns && !leaf.park), zone);
    });
  }
  const slotOf = (id: string) => parseBlockId(id)!;
  for (const [sx, sz] of infill) {
    let style: DistrictStyle = 'residential', bestD = Infinity;
    for (const d of districtList) {
      for (const id of d.blocks) {
        const [cx, cz] = slotOf(id);
        const dd = Math.abs(cx - sx) + Math.abs(cz - sz);
        if (dd < bestD) {
          bestD = dd;
          style = d.style;
        }
      }
    }
    planOf(sx, sz, null).leaves.forEach((leaf, k) => addBlock(leafBlock(`f:${sx},${sz}:${k}`, leaf, '', style, true), style));
  }
  blocks.push({ id: 'park:0,0', i0: 1, j0: 1, w: PARK_SIZE, d: PARK_SIZE, park: true, filler: false, namespace: '', style: 'residential' });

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
    seed,
    zones: zoned.map(([sx, sz]) => [sx, sz, zones.get(key(sx, sz))!]),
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
  const facing: Dir = plot.streets[(hash32(it.id, 5) >>> 7) % plot.streets.length];
  return geometry(it.id, it.s.namespace, it.s.kind, tier, plot, model, facing);
}

/** Background building for an empty plot: model by style and distance from the park (skyline gradient). */
function fillerPlacement(plot: Plot): BuildingPlacement {
  const h = hash32(plot.id, 77);
  const pool = fillerPool(plot.style, Math.hypot(plot.x - CENTRE_TILE, plot.z - CENTRE_TILE), h);
  const model = pool[(h >>> 4) % pool.length];
  const facing: Dir = plot.streets[(h >>> 9) % plot.streets.length];
  return geometry(`filler:${plot.id}`, '', 'api', 0, plot, model, facing);
}

function geometry(id: string, namespace: string, kind: ServiceKind, tier: number, plot: Plot, model: string, facing: Dir): BuildingPlacement {
  const info = MODELS[model];
  if (!info) throw new Error(`unknown model ${model}`);
  const [sx, sy, sz] = info.size;
  const rot = facingRot(facing);
  const odd = rot % 2 === 1;
  const scale = Math.min(1, (plot.w - PLOT_MARGIN) / (odd ? sz : sx), (plot.d - PLOT_MARGIN) / (odd ? sx : sz));
  const w = (odd ? sz : sx) * scale;
  const d = (odd ? sx : sz) * scale;
  const alongZ = facing === N || facing === S;
  const depth = alongZ ? d : w;
  const [fx, fz] = DIR_VEC[facing];
  const setback = Math.max(0.06, SETBACK[plot.style] + (unit(hash32(plot.id, 41)) - 0.5) * SETBACK_JITTER[plot.style]);
  const push = Math.max(0, (alongZ ? plot.d : plot.w) / 2 - setback - depth / 2);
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
