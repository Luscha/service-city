import type { BenchSpot } from './decor';
import { PLOT_Y, RING_INSET, ROAD_Y, WALK_Y } from './grid';
import type { TileMap } from './roads';
import type { Block, BuildingPlacement, NavGraph, NavNode, NavNodeKind, Plot, RoadTile } from './types';

interface Input {
  map: TileMap;
  roads: RoadTile[];
  blocks: Block[];
  plots: Plot[];
  buildings: Record<string, BuildingPlacement>;
  benches: BenchSpot[];
}

/**
 * Pedestrian graph: the centre line of every block's sidewalk ring, zebra crossings between rings
 * (via pedestrian islands on avenues), plus spurs to building doors and park benches.
 */
export function buildNav(inp: Input): NavGraph {
  const nodes: NavNode[] = [];
  const adj: number[][] = [];
  const index = new Map<string, number>();
  const node = (x: number, y: number, z: number, kind: NavNodeKind, ry?: number) => {
    const k = `${Math.round(x * 1000)},${Math.round(z * 1000)}`;
    const found = index.get(k);
    if (found !== undefined) return found;
    const n: NavNode = { x, y, z, kind };
    if (ry !== undefined) n.ry = ry;
    nodes.push(n);
    adj.push([]);
    index.set(k, nodes.length - 1);
    return nodes.length - 1;
  };
  const link = (a: number, b: number) => {
    if (a === b || adj[a].includes(b)) return;
    adj[a].push(b);
    adj[b].push(a);
  };

  const doors: Record<string, number> = {};
  const benches: number[] = [];
  const spurs: { sx: number; sz: number; attach: (station: number) => void }[] = [];
  const plotById = new Map(inp.plots.map((p) => [p.id, p]));
  for (const b of Object.values(inp.buildings)) {
    spurs.push({
      sx: 0, sz: 0,
      attach: (st) => {
        const d = node(b.door[0], PLOT_Y, b.door[2], 'door');
        link(st, d);
        doors[b.serviceId] = d;
      },
    });
    const s = spurs[spurs.length - 1];
    const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][b.facing];
    const plot = plotById.get(b.plotId)!;
    s.sx = dx ? plot.x + dx * (plot.w / 2 + RING_INSET) : b.door[0];
    s.sz = dz ? plot.z + dz * (plot.d / 2 + RING_INSET) : b.door[2];
  }
  for (const bs of inp.benches) {
    spurs.push({
      sx: bs.sx, sz: bs.sz,
      attach: (st) => {
        let prev = st;
        for (const [vx, vz] of bs.via ?? []) {
          const v = node(vx, PLOT_Y, vz, 'walk');
          link(prev, v);
          prev = v;
        }
        const n = node(bs.x, PLOT_Y, bs.z, 'bench', bs.ry);
        link(prev, n);
        benches.push(n);
      },
    });
  }

  // Crossing endpoints that land on a sidewalk ring become stations on that ring.
  for (const r of inp.roads) {
    if (r.shape !== 'crossing') continue;
    // Road along X (open E|W): people cross along Z, and vice versa.
    const alongX = r.open === 10;
    const [px, pz] = alongX ? [0, 1] : [1, 0];
    const ca = node(r.i - px * 0.44, ROAD_Y, r.j - pz * 0.44, 'crossing');
    const cb = node(r.i + px * 0.44, ROAD_Y, r.j + pz * 0.44, 'crossing');
    link(ca, cb);
    for (const [sgn, c] of [[-1, ca], [1, cb]] as const) {
      const ti = r.i + px * sgn, tj = r.j + pz * sgn;
      if (inp.map.get(ti, tj) === 'island') {
        link(c, node(ti, WALK_Y, tj, 'walk'));
      } else {
        spurs.push({ sx: r.i + px * sgn * (0.5 + RING_INSET), sz: r.j + pz * sgn * (0.5 + RING_INSET), attach: (st) => link(st, c) });
      }
    }
  }

  const eq = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  for (const b of inp.blocks) {
    const x0 = b.i0 - 0.5 + RING_INSET, x1 = b.i0 + b.w - 0.5 - RING_INSET;
    const z0 = b.j0 - 0.5 + RING_INSET, z1 = b.j0 + b.d - 0.5 - RING_INSET;
    const inside = (x: number, z: number) => x >= x0 - 1e-6 && x <= x1 + 1e-6 && z >= z0 - 1e-6 && z <= z1 + 1e-6;
    const sides: { fixed: 'x' | 'z'; at: number; ts: number[]; extra: [number, (st: number) => void][] }[] = [
      { fixed: 'z', at: z0, ts: [x0, x1], extra: [] },
      { fixed: 'z', at: z1, ts: [x0, x1], extra: [] },
      { fixed: 'x', at: x0, ts: [z0, z1], extra: [] },
      { fixed: 'x', at: x1, ts: [z0, z1], extra: [] },
    ];
    for (const s of spurs) {
      if (!inside(s.sx, s.sz)) continue;
      const side = sides.find((sd) => (sd.fixed === 'z' ? eq(s.sz, sd.at) : eq(s.sx, sd.at)));
      if (side) side.extra.push([side.fixed === 'z' ? s.sx : s.sz, s.attach]);
    }
    for (const sd of sides) {
      const ts = [...new Set([...sd.ts, ...sd.extra.map((e) => e[0])])].sort((a, b) => a - b);
      const ids = ts.map((t) => (sd.fixed === 'z' ? node(t, WALK_Y, sd.at, 'walk') : node(sd.at, WALK_Y, t, 'walk')));
      for (let k = 1; k < ids.length; k++) link(ids[k - 1], ids[k]);
      for (const [t, attach] of sd.extra) attach(ids[ts.indexOf(t)]);
    }
  }

  return { nodes, adj, doors, benches };
}
