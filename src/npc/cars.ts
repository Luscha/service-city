import * as THREE from 'three';
import { CAR_SCALE } from '../layout/decor';
import { ROAD_Y, key } from '../layout/grid';
import { DIR_VEC, type Dir, type RoadTile } from '../layout/types';
import { hashInts, mulberry32 } from '../util/hash';
import type { AssetLibrary } from '../world/assets';

export const CAR_MODELS = ['sedan', 'taxi', 'suv', 'van', 'hatchback-sports', 'delivery', 'sedan-sports', 'police', 'truck', 'garbage-truck'].map(
  (n) => `kenney-car-kit/${n}`,
);

/** Models that drive around (truck and garbage truck are loaded but never picked). */
export const DRIVEN_CARS = CAR_MODELS.slice(0, -2);

const LANE = 0.2;
const SPEED = 0.85;

interface Car {
  obj: THREE.Object3D;
  model: string;
  tile: RoadTile;
  /** Direction of travel when entering the tile. */
  din: Dir;
  dout: Dir;
  t: number;
  len: number;
  speed: number;
  wait: number;
  heading: THREE.Vector3;
  /** Fire truck: exits to take, the tile to park on, and its state. */
  route?: Dir[];
  parkTile?: RoadTile;
  parkDir?: Dir;
  parked?: boolean;
  leaving?: number;
}

const isJunction = (t: RoadTile) => t.shape === 'tee' || t.shape === 'cross';
const right = (d: Dir): [number, number] => [-DIR_VEC[d][1], DIR_VEC[d][0]];
const opposite = (d: Dir): Dir => ((d + 2) % 4) as Dir;

/**
 * Right-hand traffic on the road tiles: each car crosses one tile at a time along a lane curve
 * (line, quarter turn or U-turn at dead ends) and picks a random onward exit.
 */
export class CarSystem {
  readonly group = new THREE.Group();
  private cars: Car[] = [];
  private tiles = new Map<string, RoadTile>();
  private rnd = mulberry32(777);
  count = 14;
  private trucks = new Map<string, Car>();
  private time = 0;
  /** Traffic attractors: building positions weighted by log request rate. */
  hotspots: { x: number; z: number; w: number }[] = [];

  constructor(private lib: AssetLibrary) {
    this.group.name = 'cars';
  }

  async setRoads(roads: RoadTile[]): Promise<void> {
    await this.lib.loadAll([...CAR_MODELS, FIRETRUCK]);
    this.tiles.clear();
    for (const r of roads) this.tiles.set(key(r.i, r.j), r);
    for (const c of this.cars) {
      const t = this.tiles.get(key(c.tile.i, c.tile.j));
      if (!t) this.remove(c);
      else c.tile = t;
      if (c.parkTile) c.parkTile = this.tiles.get(key(c.parkTile.i, c.parkTile.j));
    }
    this.cars = this.cars.filter((c) => c.obj.parent);
    this.ensureCount();
  }

  setCount(n: number): void {
    this.count = n;
    this.ensureCount();
  }

  private ensureCount(): void {
    const roads = [...this.tiles.values()].filter((r) => r.shape === 'straight');
    // Busy districts (high request rates nearby) get proportionally more traffic.
    const weights = roads.map((r) => 0.2 + this.hotspots.reduce((a, h) => a + h.w / (1 + ((r.i - h.x) ** 2 + (r.j - h.z) ** 2) / 9), 0));
    const total = weights.reduce((a, b) => a + b, 0);
    const pick = () => {
      let x = this.rnd() * total;
      for (let k = 0; k < roads.length; k++) if ((x -= weights[k]) <= 0) return roads[k];
      return roads[roads.length - 1];
    };
    for (let guard = 0; this.regular().length < this.count && roads.length && guard < 1000; guard++) {
      const tile = pick();
      const dirs = ([0, 1, 2, 3] as Dir[]).filter((d) => tile.open & (1 << d));
      const dout = dirs[Math.floor(this.rnd() * dirs.length)];
      const din = dout;
      if (this.cars.some((c) => c.tile === tile)) continue;
      const model = DRIVEN_CARS[Math.floor(this.rnd() * DRIVEN_CARS.length)];
      const obj = this.lib.get(model).scene.clone(true);
      obj.scale.setScalar(CAR_SCALE);
      obj.traverse((o) => {
        o.castShadow = true;
        o.receiveShadow = true;
      });
      this.group.add(obj);
      const car: Car = { obj, model, tile, din, dout, t: this.rnd(), len: 1, speed: SPEED * (0.85 + this.rnd() * 0.3), wait: 0, heading: new THREE.Vector3() };
      car.len = this.curveLength(car);
      this.cars.push(car);
    }
    for (const c of this.regular().slice(this.count)) this.remove(c);
    this.cars = this.cars.filter((c) => c.obj.parent);
  }

  private regular(): Car[] {
    const trucks = new Set(this.trucks.values());
    return this.cars.filter((c) => !trucks.has(c));
  }

  private remove(c: Car): void {
    c.obj.removeFromParent();
  }

  /** Lane curve of a car across its current tile. */
  private point(c: Car, t: number, out: THREE.Vector3): THREE.Vector3 {
    const { i, j } = c.tile;
    const vi = DIR_VEC[c.din], vo = DIR_VEC[c.dout];
    const ri = right(c.din), ro = right(c.dout);
    const p0x = i - vi[0] * 0.5 + ri[0] * LANE, p0z = j - vi[1] * 0.5 + ri[1] * LANE;
    const p2x = i + vo[0] * 0.5 + ro[0] * LANE, p2z = j + vo[1] * 0.5 + ro[1] * LANE;
    if (c.din === c.dout) return out.set(p0x + (p2x - p0x) * t, ROAD_Y, p0z + (p2z - p0z) * t);
    if (c.dout === opposite(c.din)) {
      // Dead end: loop around the tile centre.
      const c1x = p0x + vi[0] * 0.55, c1z = p0z + vi[1] * 0.55;
      const c2x = p2x - vo[0] * 0.55, c2z = p2z - vo[1] * 0.55;
      const u = 1 - t;
      return out.set(
        u * u * u * p0x + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * p2x,
        ROAD_Y,
        u * u * u * p0z + 3 * u * u * t * c1z + 3 * u * t * t * c2z + t * t * t * p2z,
      );
    }
    const d = (p2x - p0x) * vi[0] + (p2z - p0z) * vi[1];
    const cx = p0x + vi[0] * d, cz = p0z + vi[1] * d;
    const u = 1 - t;
    return out.set(u * u * p0x + 2 * u * t * cx + t * t * p2x, ROAD_Y, u * u * p0z + 2 * u * t * cz + t * t * p2z);
  }

  private curveLength(c: Car): number {
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    let L = 0;
    this.point(c, 0, a);
    for (let k = 1; k <= 8; k++) {
      this.point(c, k / 8, b);
      L += a.distanceTo(b);
      a.copy(b);
    }
    return L;
  }

  private advanceTile(c: Car): void {
    const [dx, dz] = DIR_VEC[c.dout];
    const next = this.tiles.get(key(c.tile.i + dx, c.tile.j + dz));
    if (!next) {
      c.din = c.dout;
      c.dout = opposite(c.dout);
      return;
    }
    c.tile = next;
    c.din = c.dout;
    if (c.route?.length) {
      c.dout = c.route.shift()!;
      return;
    }
    if (c.parkTile === next && c.parkDir !== undefined) {
      c.dout = c.parkDir;
      return;
    }
    const back = opposite(c.din);
    const exits = ([0, 1, 2, 3] as Dir[]).filter((d) => next.open & (1 << d) && d !== back);
    if (!exits.length) c.dout = back;
    else if (exits.includes(c.din) && this.rnd() < 0.55) c.dout = c.din;
    else c.dout = exits[Math.floor(this.rnd() * exits.length)];
  }

  /**
   * Two-phase lights per junction (X-axis traffic, then Z-axis), each phase ending in a short
   * all-red so the junction clears. Offsets are hashed per tile so the town does not blink in sync.
   */
  private green(tile: RoadTile, dir: Dir): boolean {
    const period = 9;
    const t = (this.time + (hashInts(tile.i, tile.j, 5) % 1000) / 1000 * period * 2) % (period * 2);
    const phase = t < period ? 0 : 1;
    const inPhase = t % period;
    if (inPhase > period - 1.6) return false;
    const alongX = dir === 1 || dir === 3;
    return phase === 0 ? alongX : !alongX;
  }

  update(dt: number): void {
    dt = Math.min(dt, 0.1);
    this.time += dt;
    const p = new THREE.Vector3(), q = new THREE.Vector3();
    for (const c of this.cars) {
      let blocked = false;
      for (const o of this.cars) {
        if (o === c) continue;
        const rx = o.obj.position.x - c.obj.position.x, rz = o.obj.position.z - c.obj.position.z;
        const d = Math.hypot(rx, rz);
        if (d > 0.75) continue;
        const ahead = rx * c.heading.x + rz * c.heading.z;
        const lateral = Math.abs(rx * c.heading.z - rz * c.heading.x);
        if (ahead > 0.05 && lateral < 0.24) blocked = true;
      }
      // Stop line: hold before a junction whose light is red for this direction of travel.
      const [nx, nz] = DIR_VEC[c.dout];
      const next = this.tiles.get(key(c.tile.i + nx, c.tile.j + nz));
      const atLine = !!next && !isJunction(c.tile) && isJunction(next) && c.t > 0.62;
      if (atLine && !this.green(next!, c.dout)) {
        c.wait += dt;
        continue;
      }
      if (blocked && c.wait < 6) {
        c.wait += dt;
        continue;
      }
      c.wait = 0;
      if (c.parked) continue;
      if (c.leaving !== undefined) {
        c.leaving += dt;
        if (c.leaving > 20) c.obj.scale.setScalar(CAR_SCALE * Math.max(0.0001, 1 - (c.leaving - 20) / 0.6));
      }
      c.t += (c.speed * dt) / Math.max(0.2, c.len);
      if (c.parkTile && c.tile === c.parkTile && c.dout === c.parkDir && c.t >= 0.5) {
        // Pull over onto the curb on the building side, clear of the lane.
        c.t = 0.5;
        c.parked = true;
        this.point(c, 0.5, p);
        const [rx, rz] = right(c.dout);
        c.obj.position.set(p.x + rx * 0.3, p.y, p.z + rz * 0.3);
        continue;
      }
      while (c.t >= 1) {
        c.t -= 1;
        this.advanceTile(c);
        c.len = this.curveLength(c);
      }
      this.point(c, c.t, p);
      this.point(c, Math.min(1, c.t + 0.05), q);
      if (q.distanceToSquared(p) < 1e-8) this.point(c, Math.max(0, c.t - 0.05), q).sub(p).negate().add(p);
      c.heading.subVectors(q, p).setY(0).normalize();
      c.obj.position.copy(p);
      c.obj.rotation.y = Math.atan2(c.heading.x, c.heading.z);
    }
    for (const [id, c] of this.trucks) {
      if (c.leaving !== undefined && c.leaving > 20.6) {
        c.obj.removeFromParent();
        this.trucks.delete(id);
      }
    }
    this.cars = this.cars.filter((c) => c.obj.parent);
  }

  /**
   * Send a fire truck to park on the curb of road tile (i,j), on the side facing `curb`.
   * It starts about ten tiles away (breadth-first over the road graph) and follows that route.
   */
  dispatch(id: string, i: number, j: number, curb: Dir): boolean {
    if (this.trucks.has(id)) return true;
    const target = this.tiles.get(key(i, j));
    if (!target) return false;
    const parkDir = ((curb + 3) % 4) as Dir;
    if (!(target.open & (1 << parkDir))) return false;
    const prev = new Map<RoadTile, [RoadTile, Dir]>();
    const dist = new Map<RoadTile, number>([[target, 0]]);
    const queue = [target];
    let start: RoadTile | null = null;
    while (queue.length) {
      const t = queue.shift()!;
      const d = dist.get(t)!;
      if (d >= 10 && t.shape === 'straight') {
        start = t;
        break;
      }
      for (const dir of [0, 1, 2, 3] as Dir[]) {
        if (!(t.open & (1 << dir))) continue;
        const [dx, dz] = DIR_VEC[dir];
        const n = this.tiles.get(key(t.i + dx, t.j + dz));
        if (!n || dist.has(n)) continue;
        dist.set(n, d + 1);
        // Travelling from n back to t goes in the opposite direction.
        prev.set(n, [t, opposite(dir)]);
        queue.push(n);
      }
    }
    if (!start) return false;
    const route: Dir[] = [];
    for (let t = start; t !== target; ) {
      const [next, dir] = prev.get(t)!;
      route.push(dir);
      t = next;
    }
    const first = route.shift()!;
    const obj = this.lib.get(FIRETRUCK).scene.clone(true);
    obj.scale.setScalar(CAR_SCALE);
    obj.traverse((o) => (o.castShadow = true));
    this.group.add(obj);
    const car: Car = { obj, model: FIRETRUCK, tile: start, din: first, dout: first, t: 0, len: 1, speed: SPEED * 1.25, wait: 0, heading: new THREE.Vector3(), route, parkTile: target, parkDir };
    car.len = this.curveLength(car);
    this.cars.push(car);
    this.trucks.set(id, car);
    return true;
  }

  /** The fire is out: drive off and disappear after a while. */
  recall(id: string): void {
    const c = this.trucks.get(id);
    if (!c || c.leaving !== undefined) return;
    c.parked = false;
    c.parkTile = undefined;
    c.route = undefined;
    c.leaving = 0;
  }

  /** Calls `fn` for every car on the road: model, position, heading (radians) and 0..1 size. */
  forEachCar(fn: (model: string, pos: THREE.Vector3, yaw: number, scale: number) => void): void {
    for (const c of this.cars) fn(c.model, c.obj.position, c.obj.rotation.y, c.obj.scale.x / CAR_SCALE);
  }

  truckIds(): string[] {
    return [...this.trucks.keys()];
  }
}

export const FIRETRUCK = 'kenney-car-kit/firetruck';
