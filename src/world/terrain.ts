import * as THREE from 'three';
import { shapeOf, solveRot } from '../layout/roads';
import { DIR_VEC, type CityLayout, type DecorItem, type Dir, type RoadTile } from '../layout/types';
import { hashInts, unit } from '../util/hash';
import { PALETTE } from './ground';

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function valueNoise(x: number, z: number, salt: number): number {
  const xi = Math.floor(x), zi = Math.floor(z);
  const fx = x - xi, fz = z - zi;
  const v = (a: number, b: number) => unit(hashInts(a, b, salt));
  const sx = fx * fx * (3 - 2 * fx), sz = fz * fz * (3 - 2 * fz);
  const a = v(xi, zi) + (v(xi + 1, zi) - v(xi, zi)) * sx;
  const b = v(xi, zi + 1) + (v(xi + 1, zi + 1) - v(xi, zi + 1)) * sx;
  return a + (b - a) * sz;
}

const fbm = (x: number, z: number, salt: number) =>
  valueNoise(x, z, salt) * 0.6 + valueNoise(x * 2.1, z * 2.1, salt + 1) * 0.28 + valueNoise(x * 4.3, z * 4.3, salt + 2) * 0.12;

const NK = (n: string) => `kenney-nature-kit/${n}`;
const R = (n: string) => `kenney-city-kit-roads/${n}`;
const KK = (n: string) => `kaykit-city-builder-bits/${n}`;
const SB = (n: string) => `kenney-city-kit-suburban/${n}`;

export interface ExitRoad {
  /** City road tile the exit leaves from. */
  attach: [number, number];
  dir: Dir;
  tiles: [number, number][];
}

interface Field {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  crop: number;
  alongX: boolean;
}

const FIELD_CELL = 6;

/**
 * Countryside around the city, driven by a distance field to the built footprint: flat apron,
 * fields and farmhouses on the outskirts, forest thickening into hills further out, a river along
 * the south edge with a promenade on the town side, and roads leaving town (bridged over the river).
 * Noise is keyed to world coordinates so the land does not reshuffle as the city grows.
 */
export class Terrain {
  readonly margin = 34;
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
  readonly riverHalfWidth = 0.95;
  readonly exits: ExitRoad[] = [];
  private dist: Float32Array;
  private w: number;
  private h: number;
  private riverBase: number;
  private promX0: number;
  private promX1: number;
  private cityMaxZ: number;
  private fieldCache = new Map<string, Field | null>();

  constructor(private layout: CityLayout) {
    const b = layout.bounds;
    this.x0 = Math.floor(b.minX - this.margin);
    this.x1 = Math.ceil(b.maxX + this.margin);
    this.z0 = Math.floor(b.minZ - this.margin);
    this.z1 = Math.ceil(b.maxZ + this.margin);
    this.riverBase = b.maxZ + 5.4;
    this.cityMaxZ = b.maxZ;
    this.promX0 = b.minX - 3;
    this.promX1 = b.maxX + 3;
    this.w = this.x1 - this.x0 + 1;
    this.h = this.z1 - this.z0 + 1;
    this.dist = this.distanceField();
    this.findExits();
  }

  river(x: number): number {
    return this.riverBase + Math.sin(x * 0.13) * 0.9 + Math.sin(x * 0.047 + 1.3) * 1.0;
  }

  riverDist(x: number, z: number): number {
    return Math.abs(z - this.river(x));
  }

  /** Tiles from the nearest built city tile (0 inside town). */
  outside(x: number, z: number): number {
    const fx = x - this.x0, fz = z - this.z0;
    const i = Math.floor(fx), j = Math.floor(fz);
    if (i < 0 || j < 0 || i >= this.w - 1 || j >= this.h - 1) return 99;
    const tx = fx - i, tz = fz - j;
    const d = this.dist;
    const a = d[j * this.w + i] + (d[j * this.w + i + 1] - d[j * this.w + i]) * tx;
    const c = d[(j + 1) * this.w + i] + (d[(j + 1) * this.w + i + 1] - d[(j + 1) * this.w + i]) * tx;
    return a + (c - a) * tz;
  }

  /** Distance to the nearest exit road centre line. */
  exitDist(x: number, z: number): number {
    let best = 99;
    for (const e of this.exits) {
      const [ax, az] = e.tiles[0], [bx, bz] = e.tiles[e.tiles.length - 1];
      const cx = Math.max(Math.min(ax, bx), Math.min(Math.max(ax, bx), x));
      const cz = Math.max(Math.min(az, bz), Math.min(Math.max(az, bz), z));
      best = Math.min(best, Math.hypot(x - cx, z - cz));
    }
    return best;
  }

  /** Between the town's south edge and the river, along the promenade. */
  private waterfront(x: number, z: number): boolean {
    return x > this.promX0 && x < this.promX1 && z > this.cityMaxZ - 1 && z < this.river(x) - this.riverHalfWidth - 0.15;
  }

  height(x: number, z: number): number {
    const d = this.outside(x, z);
    if (d <= 0.7 || this.waterfront(x, z)) return this.riverCarve(x, z, -0.004);
    const ripple = smooth(1.5, 6, d) * (fbm(x * 0.18, z * 0.18, 3) - 0.5) * 0.5;
    const hills = smooth(6, 22, d) * Math.max(0, fbm(x * 0.06, z * 0.06, 5) * 3.6 - 1.0) + smooth(16, 34, d) * 3.8;
    let y = (Math.max(0, ripple + 0.15) + hills) * smooth(0.7, 3, d);
    y *= smooth(0.9, 3.5, this.exitDist(x, z));
    const bank = smooth(this.riverHalfWidth * 0.6, this.riverHalfWidth + 2.4, this.riverDist(x, z));
    return this.riverCarve(x, z, y * bank - 0.004);
  }

  private riverCarve(x: number, z: number, y: number): number {
    const rd = this.riverDist(x, z);
    return y - (1 - smooth(0, this.riverHalfWidth + 0.35, rd)) * 0.34;
  }

  private distanceField(): Float32Array {
    const W = this.w, H = this.h;
    const d = new Float32Array(W * H).fill(1e6);
    const mark = (i: number, j: number) => {
      const x = i - this.x0, z = j - this.z0;
      if (x >= 0 && z >= 0 && x < W && z < H) d[z * W + x] = 0;
    };
    for (const r of this.layout.roads) mark(r.i, r.j);
    for (const p of this.layout.ground) {
      for (let i = Math.round(p.x0 + 0.5); i <= Math.round(p.x1 - 0.5); i++) for (let j = Math.round(p.z0 + 0.5); j <= Math.round(p.z1 - 0.5); j++) mark(i, j);
    }
    const D = Math.SQRT2;
    for (let z = 0; z < H; z++) {
      for (let x = 0; x < W; x++) {
        let v = d[z * W + x];
        if (x > 0) v = Math.min(v, d[z * W + x - 1] + 1);
        if (z > 0) v = Math.min(v, d[(z - 1) * W + x] + 1);
        if (x > 0 && z > 0) v = Math.min(v, d[(z - 1) * W + x - 1] + D);
        if (x < W - 1 && z > 0) v = Math.min(v, d[(z - 1) * W + x + 1] + D);
        d[z * W + x] = v;
      }
    }
    for (let z = H - 1; z >= 0; z--) {
      for (let x = W - 1; x >= 0; x--) {
        let v = d[z * W + x];
        if (x < W - 1) v = Math.min(v, d[z * W + x + 1] + 1);
        if (z < H - 1) v = Math.min(v, d[(z + 1) * W + x] + 1);
        if (x < W - 1 && z < H - 1) v = Math.min(v, d[(z + 1) * W + x + 1] + D);
        if (x > 0 && z < H - 1) v = Math.min(v, d[(z + 1) * W + x - 1] + D);
        d[z * W + x] = v;
      }
    }
    return d;
  }

  /** Roads out of town: from an outermost street end towards S (over the river), E and W. */
  private findExits(): void {
    const roads = new Map(this.layout.roads.map((r) => [`${r.i},${r.j}`, r]));
    const b = this.layout.bounds;
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
    for (const dir of [2, 1, 3] as Dir[]) {
      const [dx, dz] = DIR_VEC[dir];
      const back = (dir + 2) % 4;
      const cands = this.layout.roads.filter((r) => r.open & (1 << back) && !roads.has(`${r.i + dx},${r.j + dz}`));
      if (!cands.length) continue;
      const reach = (r: RoadTile) => r.i * dx + r.j * dz;
      const off = (r: RoadTile) => (dx ? Math.abs(r.j - cz) : Math.abs(r.i - cx));
      const far = Math.max(...cands.map(reach));
      const best = cands.filter((r) => reach(r) >= far - 8).sort((p, q) => off(p) - off(q) || reach(q) - reach(p))[0];
      const tiles: [number, number][] = [];
      let ok = true;
      for (let k = 1; ; k++) {
        const i = best.i + dx * k, j = best.j + dz * k;
        if (i <= this.x0 + 1 || i >= this.x1 - 1 || j <= this.z0 + 1 || j >= this.z1 - 1) break;
        if (this.outside(i, j) < 0.5) {
          ok = false;
          break;
        }
        tiles.push([i, j]);
      }
      if (ok && tiles.length > 4) this.exits.push({ attach: [best.i, best.j], dir, tiles });
    }
  }

  /** City roads with the exit junctions widened, plus the exit tiles (for rendering and traffic). */
  roadTiles(): RoadTile[] {
    const extra = new Map<string, number>();
    for (const e of this.exits) extra.set(`${e.attach[0]},${e.attach[1]}`, (extra.get(`${e.attach[0]},${e.attach[1]}`) ?? 0) | (1 << e.dir));
    const out: RoadTile[] = this.layout.roads.map((r) => {
      const add = extra.get(`${r.i},${r.j}`);
      if (!add) return r;
      const open = r.open | add;
      const shape = shapeOf(open);
      return { i: r.i, j: r.j, open, shape, rot: solveRot(shape, open) };
    });
    for (const e of this.exits) {
      const along = (1 << e.dir) | (1 << ((e.dir + 2) % 4));
      e.tiles.forEach(([i, j], k) => {
        const open = k === e.tiles.length - 1 ? 1 << ((e.dir + 2) % 4) : along;
        const shape = shapeOf(open);
        out.push({ i, j, open, shape, rot: solveRot(shape, open) });
      });
    }
    return out;
  }

  isBridge(i: number, j: number): boolean {
    return this.riverDist(i, j) < this.riverHalfWidth + 0.9;
  }

  private field(cx: number, cz: number): Field | null {
    const k = `${cx},${cz}`;
    const cached = this.fieldCache.get(k);
    if (cached !== undefined) return cached;
    let f: Field | null = null;
    const h = hashInts(cx, cz, 91);
    if (unit(h) < 0.45) {
      const x0 = cx * FIELD_CELL + 0.7, z0 = cz * FIELD_CELL + 0.7, x1 = x0 + FIELD_CELL - 1.4, z1 = z0 + FIELD_CELL - 1.4;
      const pts = [[x0, z0], [x1, z0], [x0, z1], [x1, z1], [(x0 + x1) / 2, (z0 + z1) / 2]];
      const ok = pts.every(([x, z]) => {
        const d = this.outside(x, z);
        return d > 2.5 && d < 20 && this.riverDist(x, z) > this.riverHalfWidth + 1.5 && this.exitDist(x, z) > 1.6 && !this.waterfront(x, z);
      });
      const ys = pts.map(([x, z]) => this.height(x, z));
      if (ok && Math.max(...ys) - Math.min(...ys) < 0.7) f = { x0, z0, x1, z1, crop: h % 5, alongX: (h >>> 8) % 2 === 0 };
    }
    this.fieldCache.set(k, f);
    return f;
  }

  private inField(x: number, z: number, pad = 0): Field | null {
    const f = this.field(Math.floor(x / FIELD_CELL), Math.floor(z / FIELD_CELL));
    return f && x > f.x0 - pad && x < f.x1 + pad && z > f.z0 - pad && z < f.z1 + pad ? f : null;
  }

  build(): THREE.Group {
    const group = new THREE.Group();
    group.name = 'terrain';
    const pos: number[] = [], col: number[] = [];
    const grass = new THREE.Color(PALETTE.grass);
    const dark = new THREE.Color('#3f8a56');
    const sand = new THREE.Color('#d8c99a');
    const rock = new THREE.Color('#8f9a86');
    const meadow = new THREE.Color('#9cc46e');
    const soil = new THREE.Color('#a9875c');
    const wheat = new THREE.Color('#d2bd6c');
    const c = new THREE.Color();
    const hv = (i: number, j: number) => {
      const x = this.x0 + i, z = this.z0 + j;
      return [x, this.height(x, z), z];
    };
    const tint = (p: number[], out: THREE.Color) => {
      const [x, y, z] = p;
      const d = this.outside(x, z);
      out.copy(grass).lerp(dark, 0.15 + smooth(4, 24, d) * 0.5 + (fbm(x * 0.2, z * 0.2, 9) - 0.5) * 0.35);
      out.lerp(meadow, Math.max(0, fbm(x * 0.06 + 9, z * 0.06, 12) - 0.45) * 1.4);
      if (y > 2.6) out.lerp(rock, smooth(2.6, 4.8, y) * 0.45);
      const f = this.inField(x, z, 0.15);
      if (f) out.copy(f.crop === 1 ? wheat : soil);
      const rd = this.riverDist(x, z);
      if (rd < this.riverHalfWidth + 1.0) out.lerp(sand, 1 - smooth(this.riverHalfWidth, this.riverHalfWidth + 1.0, rd));
      return out;
    };
    const nx = this.x1 - this.x0, nz = this.z1 - this.z0;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const a = hv(i, j), b = hv(i, j + 1), cc = hv(i + 1, j + 1), d = hv(i + 1, j);
        const tris = (i + j) % 2 ? [[a, b, cc], [a, cc, d]] : [[a, b, d], [b, cc, d]];
        for (const t of tris) {
          tint([(t[0][0] + t[1][0] + t[2][0]) / 3, (t[0][1] + t[1][1] + t[2][1]) / 3, (t[0][2] + t[1][2] + t[2][2]) / 3], c);
          for (const p of t) {
            pos.push(p[0], p[1], p[2]);
            col.push(c.r, c.g, c.b);
          }
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    const land = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0, flatShading: true }));
    land.receiveShadow = true;
    land.name = 'land';
    group.add(land, this.buildSkirt(), this.buildWater(), this.buildPromenade());
    return group;
  }

  private buildSkirt(): THREE.Mesh {
    const pos: number[] = [];
    const bottom = -3;
    const edge: [number, number][] = [];
    for (let x = this.x0; x < this.x1; x++) edge.push([x, this.z0]);
    for (let z = this.z0; z < this.z1; z++) edge.push([this.x1, z]);
    for (let x = this.x1; x > this.x0; x--) edge.push([x, this.z1]);
    for (let z = this.z1; z > this.z0; z--) edge.push([this.x0, z]);
    for (let k = 0; k < edge.length; k++) {
      const [ax, az] = edge[k], [bx, bz] = edge[(k + 1) % edge.length];
      const ay = this.height(ax, az), by = this.height(bx, bz);
      pos.push(ax, ay, az, ax, bottom, az, bx, bottom, bz, ax, ay, az, bx, bottom, bz, bx, by, bz);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: '#8a6a4e', roughness: 1, side: THREE.DoubleSide, flatShading: true }));
    m.name = 'skirt';
    return m;
  }

  private ribbon(zOf: (x: number) => [number, number], y: number, x0: number, x1: number): THREE.BufferGeometry {
    const pos: number[] = [];
    for (let x = x0; x < x1; x += 0.5) {
      const [a0, a1] = zOf(x), [b0, b1] = zOf(x + 0.5);
      pos.push(x, y, a0, x, y, a1, x + 0.5, y, b1, x, y, a0, x + 0.5, y, b1, x + 0.5, y, b0);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    return g;
  }

  private buildWater(): THREE.Mesh {
    const w = this.riverHalfWidth + 0.3;
    const g = this.ribbon((x) => [this.river(x) - w, this.river(x) + w], -0.1, this.x0, this.x1);
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: PALETTE.water, roughness: 0.25, metalness: 0, transparent: true, opacity: 0.9 }));
    m.receiveShadow = true;
    m.name = 'river';
    return m;
  }

  private promenadeEdge(x: number): [number, number] {
    const r = this.river(x) - this.riverHalfWidth - 0.35;
    return [r - 0.85, r];
  }

  private buildPromenade(): THREE.Mesh {
    const g = this.ribbon((x) => this.promenadeEdge(x), 0.03, this.promX0, this.promX1);
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: PALETTE.pavement, roughness: 0.95 }));
    m.receiveShadow = true;
    m.name = 'promenade';
    return m;
  }

  /** Bridge rails and poles along the exit roads, the promenade furniture, and the countryside. */
  scatter(): DecorItem[] {
    const out: DecorItem[] = [];
    const round = ['tree_default', 'tree_oak', 'tree_fat', 'tree_detailed', 'tree_plateau', 'tree_default_dark', 'tree_oak_dark'].map(NK);
    const pines = ['tree_pineRoundC', 'tree_pineRoundD', 'tree_pineTallA', 'tree_pineDefaultA', 'tree_pineSmallB', 'tree_cone'].map(NK);
    const bushes = ['plant_bush', 'plant_bushLarge', 'plant_bushDetailed', 'grass_large', 'grass_leafsLarge'].map(NK);
    const rocks = ['rock_largeA', 'rock_largeB', 'rock_smallA', 'rock_smallC', 'rock_tallB', 'stone_largeA'].map(NK);
    const crops = [['crops_wheatStageB', 0.7], ['crops_wheatStageA', 0.8], ['crops_cornStageB', 0.45], ['crops_leafsStageB', 0.7], ['crop_pumpkin', 0.7]] as const;
    const houses = 'acfhijkqr'.split('').map((c) => SB(`building-type-${c}`));

    for (const e of this.exits) {
      const [dx, dz] = DIR_VEC[e.dir];
      for (const [i, j] of e.tiles) {
        if (this.isBridge(i, j)) {
          out.push({ model: R('road-straight-barrier'), x: i, y: 0, z: j, ry: dx ? 0 : Math.PI / 2, s: 1 });
          out.push({ model: R('bridge-pillar-wide'), x: i, y: -0.48, z: j, ry: 0, s: 1 });
        } else if ((i + j) % 4 === 0) {
          const px = i - dz * 0.62, pz = j + dx * 0.62;
          out.push({ model: R('electricity-pole-single'), x: px, y: this.height(px, pz), z: pz, ry: dx ? 0 : Math.PI / 2, s: 1 });
        }
      }
    }

    for (let x = this.promX0 + 0.6; x < this.promX1 - 0.6; x += 1.6) {
      if (this.exits.some((e) => e.dir === 2 && Math.abs(e.attach[0] - x) < 1.2)) continue;
      const [z0, z1] = this.promenadeEdge(x);
      const k = Math.round(x / 1.6);
      if (k % 2 === 0) out.push({ model: R('light-curved'), x, y: 0.03, z: z1 - 0.06, ry: Math.PI, s: 1 });
      else out.push({ model: KK('bench'), x, y: 0.03, z: z1 - 0.2, ry: 0, s: 1.3 });
      out.push({ model: NK(k % 3 === 0 ? 'tree_oak' : 'tree_default'), x: x + 0.8, y: 0.03, z: z0 - 0.25, ry: k, s: 0.42 });
    }

    for (let cx = Math.floor(this.x0 / FIELD_CELL); cx <= Math.ceil(this.x1 / FIELD_CELL); cx++) {
      for (let cz = Math.floor(this.z0 / FIELD_CELL); cz <= Math.ceil(this.z1 / FIELD_CELL); cz++) {
        const f = this.field(cx, cz);
        if (f) {
          const [model, s] = crops[f.crop];
          for (let a = f.x0 + 0.35; a < f.x1 - 0.2; a += f.alongX ? 0.5 : 0.62) {
            for (let b = f.z0 + 0.35; b < f.z1 - 0.2; b += f.alongX ? 0.62 : 0.5) {
              out.push({ model: NK(model), x: a, y: this.height(a, b), z: b, ry: (hashInts(Math.round(a * 10), Math.round(b * 10), 3) % 4) * 1.57, s });
            }
          }
          for (let x = f.x0 + 0.5; x < f.x1; x += 1) {
            out.push({ model: NK('fence_simple'), x, y: this.height(x, f.z0), z: f.z0, ry: 0, s: 1 });
            out.push({ model: NK('fence_simple'), x, y: this.height(x, f.z1), z: f.z1, ry: 0, s: 1 });
          }
          for (let z = f.z0 + 0.5; z < f.z1; z += 1) {
            out.push({ model: NK('fence_simple'), x: f.x0, y: this.height(f.x0, z), z, ry: Math.PI / 2, s: 1 });
            out.push({ model: NK('fence_simple'), x: f.x1, y: this.height(f.x1, z), z, ry: Math.PI / 2, s: 1 });
          }
          continue;
        }
        const h = hashInts(cx, cz, 92);
        const x = cx * FIELD_CELL + 3 + (unit(h) - 0.5) * 2, z = cz * FIELD_CELL + 3 + (unit(hashInts(h, 1)) - 0.5) * 2;
        const d = this.outside(x, z);
        if (unit(hashInts(h, 2)) < 0.3 && d > 3.5 && d < 18 && this.riverDist(x, z) > 3 && this.exitDist(x, z) > 2 && !this.waterfront(x, z)) {
          out.push({ model: houses[h % houses.length], x, y: this.height(x, z), z, ry: (h % 4) * 1.5708, s: 1 });
          out.push({ model: round[h % round.length], x: x + 1.0, y: this.height(x + 1, z + 0.6), z: z + 0.6, ry: 1, s: 0.55 });
          out.push({ model: round[(h >>> 3) % round.length], x: x - 0.9, y: this.height(x - 0.9, z - 0.7), z: z - 0.7, ry: 2, s: 0.5 });
        }
      }
    }

    const step = 0.85;
    for (let gx = this.x0 + 1; gx < this.x1 - 1; gx += step) {
      for (let gz = this.z0 + 1; gz < this.z1 - 1; gz += step) {
        const h = hashInts(Math.round(gx * 20), Math.round(gz * 20), 71);
        const x = gx + (unit(h) - 0.5) * 0.6, z = gz + (unit(hashInts(h, 1)) - 0.5) * 0.6;
        const d = this.outside(x, z);
        if (d < 1.4 || this.waterfront(x, z)) continue;
        const rd = this.riverDist(x, z);
        if (rd < this.riverHalfWidth + 0.5 || this.exitDist(x, z) < 1.2 || this.inField(x, z, 0.5)) continue;
        const y = this.height(x, z);
        const forest = fbm(x * 0.09, z * 0.09, 31);
        const pTree = 0.025 + smooth(5, 14, d) * Math.max(0, forest - 0.36) * 2.2 + smooth(12, 30, d) * 0.18;
        const roll = unit(hashInts(h, 2));
        const ry = unit(hashInts(h, 3)) * Math.PI * 2;
        if (roll < pTree) {
          const pine = fbm(x * 0.05 + 40, z * 0.05, 32) > 0.55 || y > 1.8;
          const list = pine ? pines : round;
          out.push({ model: list[h % list.length], x, y, z, ry, s: 0.5 + unit(hashInts(h, 4)) * 0.3 });
        } else if (roll < pTree + 0.04) {
          out.push({ model: bushes[h % bushes.length], x, y, z, ry, s: 0.9 });
        } else if (roll < pTree + 0.05 || (rd < this.riverHalfWidth + 1.2 && roll < 0.18)) {
          out.push({ model: rocks[h % rocks.length], x, y: y - 0.03, z, ry, s: 0.5 + unit(hashInts(h, 5)) * 0.4 });
        }
      }
    }
    return out;
  }
}
