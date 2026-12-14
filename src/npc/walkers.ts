import * as THREE from 'three';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import type { CityLayout, NavGraph } from '../layout/types';
import type { Edge } from '../model/types';
import { mulberry32 } from '../util/hash';
import { CHARACTER_SCALE, type CharacterKit } from './characters';
import { findPath } from './path';

export interface WalkerSettings {
  maxWalkers: number;
  /** Spawn-rate multiplier. */
  density: number;
  /** Share of the population that strolls between benches instead of following service calls. */
  ambientShare: number;
  /** Animation update rate (Hz) close to the camera. */
  animHz: number;
  /** Beyond this distance animation updates at a quarter of animHz. */
  lodNear: number;
  /** Beyond this distance poses update once a second. */
  lodFar: number;
  shadows: boolean;
  /** Skinned animation; off when walkers are drawn as sprites and the 3D figures are never shown. */
  animate: boolean;
}

export type WalkerPoseKind = 'walk' | 'sprint' | 'idle' | 'sit';

/** What a sprite needs to draw a walker; one object is reused for every walker of a pass. */
export interface WalkerPose {
  variant: number;
  pos: THREE.Vector3;
  yaw: number;
  /** 0..1 pop-in and fade-out size. */
  scale: number;
  kind: WalkerPoseKind;
  /** 0..1 position in the gait cycle, from distance walked so feet stay planted. */
  phase: number;
}

export const DEFAULT_WALKER_SETTINGS: WalkerSettings = {
  maxWalkers: 220,
  density: 2,
  ambientShare: 0.3,
  animHz: 60,
  lodNear: 18,
  lodFar: 55,
  shadows: true,
  animate: true,
};

class Path {
  readonly pts: THREE.Vector3[];
  readonly cum: number[];
  readonly length: number;
  constructor(pts: THREE.Vector3[]) {
    this.pts = pts;
    this.cum = [0];
    for (let k = 1; k < pts.length; k++) this.cum.push(this.cum[k - 1] + Math.hypot(pts[k].x - pts[k - 1].x, pts[k].z - pts[k - 1].z));
    this.length = this.cum[this.cum.length - 1];
  }
  /** Point at arc length s (clamped); returns segment index. */
  at(s: number, out: THREE.Vector3): number {
    const L = this.length;
    s = Math.max(0, Math.min(L, s));
    let k = 1;
    while (k < this.cum.length - 1 && this.cum[k] < s) k++;
    const a = this.pts[k - 1], b = this.pts[k];
    const seg = this.cum[k] - this.cum[k - 1];
    const t = seg > 1e-9 ? (s - this.cum[k - 1]) / seg : 1;
    out.lerpVectors(a, b, t);
    return k;
  }
}

type Mode = 'appear' | 'walk' | 'sit' | 'watch' | 'queue' | 'vanish';

/** One stop of a replayed trace: the service's door, how long to wait there, whether it failed. */
export interface RouteHop {
  service: string;
  /** Seconds spent queueing at the door (slow spans queue longer). */
  wait: number;
  error: boolean;
}

/** A burning building pedestrians react to. */
export interface Hazard {
  x: number;
  z: number;
  /** Radius of the burning footprint. */
  r: number;
  door: number | undefined;
}

const CORNER = 0.14;
/** KayKit bench at scale 1.3: seat height, and the root offset (negative = forwards) that puts the hips on the seat. */
const SEAT_HEIGHT = 0.105;
const SEAT_BACK = -0.075;
const KEEP_RIGHT = 0.07;
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _sphere = new THREE.Sphere();

class Walker {
  readonly obj: THREE.Object3D;
  readonly mixer: THREE.AnimationMixer;
  readonly walk: THREE.AnimationAction;
  readonly idle: THREE.AnimationAction;
  readonly sit: THREE.AnimationAction;
  readonly sprint: THREE.AnimationAction;
  readonly meshes: THREE.SkinnedMesh[] = [];
  current: THREE.AnimationAction | null = null;
  active = false;
  mode: Mode = 'walk';
  path: Path | null = null;
  s = 0;
  /** Gait multiplier: speed and walk clip timeScale scale together so feet stay planted. */
  gait = 1;
  factor = 1;
  offset = KEEP_RIGHT;
  push = 0;
  yaw = 0;
  timer = 0;
  animAcc = 0;
  benchNode = -1;
  running = false;
  /** Replaying a failed request: sprints the whole way. */
  panic = false;
  route: RouteHop[] | null = null;
  hop = 0;
  watch: Hazard | null = null;
  graphVersion = 0;
  readonly pos = new THREE.Vector3();
  readonly dir = new THREE.Vector3(0, 0, 1);

  constructor(readonly variant: number, kit: CharacterKit) {
    this.obj = SkeletonUtils.clone(kit.protos[variant].scene);
    this.obj.traverse((o) => {
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) this.meshes.push(o as THREE.SkinnedMesh);
    });
    this.mixer = new THREE.AnimationMixer(this.obj);
    this.walk = this.mixer.clipAction(kit.walk);
    this.idle = this.mixer.clipAction(kit.idle);
    this.sit = this.mixer.clipAction(kit.sit);
    this.sprint = this.mixer.clipAction(kit.sprint);
    this.sit.setLoop(THREE.LoopOnce, 1);
    this.sit.clampWhenFinished = true;
    this.obj.visible = false;
  }

  play(next: THREE.AnimationAction, fade = 0.25): void {
    const prev = this.current;
    if (prev === next && next.isRunning()) return;
    this.current = next;
    next.reset().play();
    if (prev && prev !== next && fade > 0) {
      // A finished LoopOnce clip (sit) is paused but still weighted; unpause so it can fade.
      prev.paused = false;
      prev.fadeOut(fade);
      next.fadeIn(fade);
    } else {
      if (prev && prev !== next) prev.stop();
      next.setEffectiveWeight(1);
    }
  }

}

export interface WalkerStats {
  active: number;
  animated: number;
  edgeSpawnRate: number;
  /** Measured walk-clip ground speed at character scale (units/s). */
  clipSpeed: number;
}

/**
 * Pedestrians. Each service edge spawns walkers from the caller's door to the callee's door at a rate
 * proportional to the edge's request rate (clamped); the rest of the population strolls to benches.
 */
export class WalkerSystem {
  readonly group = new THREE.Group();
  readonly settings: WalkerSettings;
  private walkers: Walker[] = [];
  private pool: Walker[][];
  private graph: NavGraph | null = null;
  private graphVersion = 0;
  private edges: { from: number; to: number; lambda: number }[] = [];
  /** Door node -> the doors of its district, so strollers mostly stay in their own quarter. */
  private neighbours = new Map<number, number[]>();
  private cache = new Map<string, Path | null>();
  private rnd = mulberry32(12345);
  private spawnCounter = 0;
  private frustum = new THREE.Frustum();
  private projScreen = new THREE.Matrix4();
  private grid = new Map<number, Walker[]>();
  private hazards: Hazard[] = [];
  private hazardDoors = new Set<number>();
  private watchTimer = 0;
  readonly stats: WalkerStats = { active: 0, animated: 0, edgeSpawnRate: 0, clipSpeed: 0 };
  private pose: WalkerPose = { variant: 0, pos: new THREE.Vector3(), yaw: 0, scale: 1, kind: 'walk', phase: 0 };
  /** Service-graph walker spawn multiplier; lowered while trace walkers carry the story. */
  edgeDensity = 1;

  constructor(private kit: CharacterKit, settings: Partial<WalkerSettings> = {}) {
    this.settings = { ...DEFAULT_WALKER_SETTINGS, ...settings };
    this.pool = kit.protos.map(() => []);
    this.group.name = 'walkers';
    this.stats.clipSpeed = kit.walkSpeed * CHARACTER_SCALE;
  }

  /** Burning buildings: nobody enters or leaves them, onlookers gather, passers-by hurry past. */
  setHazards(h: Hazard[]): void {
    // Keep hazard identity stable across updates: watchers refer to their hazard object.
    h = h.map((x) => this.hazards.find((o) => o.x === x.x && o.z === x.z) ?? x);
    this.hazards = h;
    this.hazardDoors = new Set(h.map((x) => x.door).filter((d): d is number => d !== undefined));
  }

  /** Seat someone on a free bench right away (debugging and screenshots). */
  seatSomeone(): boolean {
    const g = this.graph;
    if (!g) return false;
    for (const b of g.benches) {
      if (this.walkers.some((w) => w.active && w.benchNode === b)) continue;
      const w = this.acquire();
      const n = g.nodes[b];
      this.launch(w, new Path([new THREE.Vector3(n.x, n.y, n.z + 0.01), new THREE.Vector3(n.x, n.y, n.z)]));
      w.benchNode = b;
      w.obj.scale.setScalar(CHARACTER_SCALE);
      this.arrive(w);
      w.timer = 30;
      return true;
    }
    return false;
  }

  /** Positions and headings of pedestrians in a mode (for cameras and debugging). */
  sample(mode: 'walk' | 'sit' = 'walk'): { pos: THREE.Vector3; dir: THREE.Vector3; yaw: number }[] {
    return this.walkers.filter((w) => w.active && w.mode === mode).map((w) => ({ pos: w.obj.position.clone(), dir: w.dir.clone(), yaw: w.yaw }));
  }

  /** New layout or traffic: rebuild spawn table; walkers already out keep their own path copies. */
  setData(layout: CityLayout, edges: Edge[]): void {
    if (this.graph !== layout.nav) {
      this.graph = layout.nav;
      this.graphVersion++;
      this.cache.clear();
    }
    const g = layout.nav;
    const byDistrict = new Map<string, number[]>();
    for (const b of Object.values(layout.buildings)) {
      const d = g.doors[b.serviceId];
      if (d === undefined) continue;
      if (!byDistrict.has(b.namespace)) byDistrict.set(b.namespace, []);
      byDistrict.get(b.namespace)!.push(d);
    }
    this.neighbours = new Map([...byDistrict.values()].flatMap((list) => list.map((d) => [d, list] as [number, number[]])));
    const usable = edges
      .filter((e) => e.rate > 0)
      .map((e) => ({ from: g.doors[e.from], to: g.doors[e.to], rate: e.rate }))
      .filter((e) => e.from !== undefined && e.to !== undefined && e.from !== e.to);
    // Proportional to rate, clamped, with k chosen so the edge walkers fill their share of the population.
    const sample = usable.slice(0, 40).map((e) => this.path(e.from, e.to)?.length ?? 0).filter((l) => l > 0);
    const avgLen = sample.length ? sample.reduce((a, b) => a + b, 0) / sample.length : 15;
    const lifetime = avgLen / (this.kit.walkSpeed * CHARACTER_SCALE) + 0.7;
    const target = (this.settings.maxWalkers * (1 - this.settings.ambientShare)) / lifetime;
    const lo = 0.004, hi = 0.35;
    const total = (k: number) => usable.reduce((a, e) => a + Math.min(hi, Math.max(lo, e.rate * k)), 0);
    let kLo = 0, kHi = 10;
    for (let it = 0; it < 40; it++) {
      const k = (kLo + kHi) / 2;
      if (total(k) > target) kHi = k;
      else kLo = k;
    }
    this.edges = usable.map((e) => ({ from: e.from, to: e.to, lambda: Math.min(hi, Math.max(lo, e.rate * kLo)) }));
    this.stats.edgeSpawnRate = this.edges.reduce((a, e) => a + e.lambda, 0);
  }

  /** Populate the streets immediately, walkers spread along their routes. */
  prefill(fraction = 0.85): void {
    if (!this.graph) return;
    const want = Math.floor(this.settings.maxWalkers * fraction);
    for (let tries = 0; this.activeCount() < want && tries < want * 4; tries++) {
      const w = this.rnd() < this.ambientShare() ? this.spawnAmbient() : this.spawnEdge(this.pickEdge());
      if (w && w.path) {
        w.s = this.rnd() * w.path.length * 0.9;
        w.mode = 'walk';
        w.obj.scale.setScalar(CHARACTER_SCALE);
      }
    }
  }

  /**
   * A walker that replays one trace: door to door through the services it called, queueing at
   * each door for the hop's wait and sprinting when the hop failed. Returns false when the route
   * cannot be walked (unknown services, no path) or the city is full.
   */
  spawnRoute(hops: RouteHop[]): boolean {
    const g = this.graph;
    if (!g || hops.length < 2 || this.activeCount() >= this.settings.maxWalkers) return false;
    const doors = hops.map((h) => g.doors[h.service]);
    if (doors.some((d) => d === undefined) || this.hazardDoors.has(doors[0])) return false;
    const p = this.path(doors[0], doors[1]);
    if (!p || this.crowded(p)) return false;
    const w = this.acquire();
    this.launch(w, p);
    w.benchNode = -3;
    w.route = hops;
    w.hop = 1;
    w.panic = hops[1].error;
    return true;
  }

  update(dt: number, camera: THREE.Camera): void {
    const g = this.graph;
    if (!g) return;
    dt = Math.min(dt, 0.1);
    const st = this.settings;
    if (this.activeCount() < st.maxWalkers) {
      // Edges into or out of burning buildings are closed; the others pick up their share.
      let open = 0, total = 0;
      for (const e of this.edges) {
        total += e.lambda;
        if (!this.hazardDoors.has(e.from) && !this.hazardDoors.has(e.to)) open += e.lambda;
      }
      const boost = open > 0 ? Math.min(4, total / open) : 1;
      for (const e of this.edges) {
        if (this.hazardDoors.has(e.from) || this.hazardDoors.has(e.to)) continue;
        if (this.rnd() < e.lambda * boost * st.density * this.edgeDensity * dt && this.activeCount() < st.maxWalkers * (1 - st.ambientShare * 0.5)) this.spawnEdge(e);
      }
      const ambient = this.activeCount() - this.edgeActive();
      if (ambient < st.maxWalkers * this.ambientShare() && this.rnd() < dt * 1.5 * st.density) this.spawnAmbient();
    }
    this.watchTimer -= dt;
    if (this.watchTimer <= 0 && this.activeCount() < st.maxWalkers) {
      this.watchTimer = 0.6;
      const watching = this.walkers.filter((w) => w.active && w.watch).length;
      for (const h of this.hazards) {
        if (watching >= 16) break;
        if (this.walkers.filter((w) => w.active && w.watch === h).length < 4) this.spawnWatcher(h);
      }
    }
    while (this.activeCount() > st.maxWalkers) {
      const w = this.walkers.find((x) => x.active && x.mode !== 'vanish');
      if (!w) break;
      w.mode = 'vanish';
      w.timer = 0;
    }

    this.rebuildGrid();
    camera.updateMatrixWorld();
    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreen);
    const camPos = camera.getWorldPosition(_b.clone());
    let animated = 0;
    for (const w of this.walkers) {
      if (!w.active) continue;
      this.step(w, dt);
      if (!w.active) continue;
      _sphere.center.copy(w.obj.position);
      _sphere.radius = 0.3;
      const visible = this.frustum.intersectsSphere(_sphere);
      const dist = camPos.distanceTo(w.obj.position);
      w.animAcc += dt;
      let interval = 1 / st.animHz;
      if (dist > st.lodFar) interval = 1;
      else if (dist > st.lodNear) interval = 4 / st.animHz;
      if (!st.animate) {
        w.animAcc = 0;
      } else if (visible && w.animAcc >= interval) {
        w.mixer.update(w.animAcc);
        w.animAcc = 0;
        animated++;
      } else if (w.animAcc > 1) {
        w.animAcc = 1;
      }
    }
    this.stats.animated = animated;
    this.stats.active = this.activeCount();
  }

  /** Calls `fn` for every active walker with a reused pose object. */
  forEachPose(fn: (p: WalkerPose) => void): void {
    const p = this.pose;
    const walkStride = this.kit.walkSpeed * CHARACTER_SCALE * this.kit.walk.duration;
    const sprintStride = this.kit.sprintSpeed * CHARACTER_SCALE * this.kit.sprint.duration;
    for (const w of this.walkers) {
      if (!w.active) continue;
      p.variant = w.variant;
      p.pos.copy(w.obj.position);
      p.yaw = w.obj.rotation.y;
      p.scale = w.obj.scale.x / CHARACTER_SCALE;
      const moving = w.mode === 'walk' || w.mode === 'appear';
      p.kind = w.mode === 'sit' ? 'sit' : !moving ? 'idle' : w.running ? 'sprint' : 'walk';
      const stride = p.kind === 'sprint' ? sprintStride : walkStride;
      // Offset by variant so walkers leaving the same door are out of step.
      p.phase = stride > 0 ? (((w.s + w.variant * 0.37) / stride) % 1 + 1) % 1 : 0;
      fn(p);
    }
  }

  setShadows(on: boolean): void {
    this.settings.shadows = on;
    for (const w of this.walkers) for (const m of w.meshes) m.castShadow = on;
  }

  /** Without service-graph edges the whole population strolls, so the city never looks deserted. */
  private ambientShare(): number {
    return this.edges.length ? this.settings.ambientShare : 1;
  }

  private edgeActive(): number {
    let n = 0;
    for (const w of this.walkers) if (w.active && w.benchNode === -2) n++;
    return n;
  }

  private activeCount(): number {
    let n = 0;
    for (const w of this.walkers) if (w.active) n++;
    return n;
  }

  private pickEdge() {
    const total = this.edges.reduce((a, e) => a + e.lambda, 0);
    let r = this.rnd() * total;
    for (const e of this.edges) if ((r -= e.lambda) <= 0) return e;
    return this.edges[this.edges.length - 1];
  }

  private path(a: number, b: number): Path | null {
    const k = `${a}>${b}`;
    if (this.cache.has(k)) return this.cache.get(k)!;
    const g = this.graph!;
    const ids = findPath(g, a, b);
    const p = ids && ids.length > 1 ? new Path(ids.map((i) => new THREE.Vector3(g.nodes[i].x, g.nodes[i].y, g.nodes[i].z))) : null;
    this.cache.set(k, p);
    return p;
  }

  private acquire(): Walker {
    const variant = this.spawnCounter++ % this.pool.length;
    const v = (variant * 7 + Math.floor(this.rnd() * this.pool.length)) % this.pool.length;
    let w = this.pool[v].pop();
    if (!w) {
      w = new Walker(v, this.kit);
      this.walkers.push(w);
      this.group.add(w.obj);
    }
    for (const m of w.meshes) m.castShadow = this.settings.shadows;
    return w;
  }

  private release(w: Walker): void {
    w.active = false;
    w.obj.visible = false;
    w.mixer.stopAllAction();
    w.current = null;
    this.pool[w.variant].push(w);
  }

  private launch(w: Walker, path: Path): void {
    w.active = true;
    w.path = path;
    w.s = 0;
    w.mode = 'appear';
    w.timer = 0;
    w.gait = 0.85 + this.rnd() * 0.3;
    w.offset = KEEP_RIGHT;
    w.push = 0;
    w.running = false;
    w.panic = false;
    w.route = null;
    w.hop = 0;
    w.watch = null;
    w.factor = 1;
    w.graphVersion = this.graphVersion;
    w.obj.visible = true;
    w.obj.scale.setScalar(0.0001);
    path.at(0, w.pos);
    path.at(0.3, _a);
    w.dir.subVectors(_a, w.pos).setY(0).normalize();
    w.yaw = Math.atan2(w.dir.x, w.dir.z);
    w.obj.position.copy(w.pos);
    w.obj.rotation.y = w.yaw;
    w.play(w.walk, 0);
    w.walk.time = this.rnd() * w.walk.getClip().duration;
    w.mixer.update(0);
    w.animAcc = 0;
  }

  private spawnEdge(e: { from: number; to: number } | undefined): Walker | null {
    if (!e) return null;
    const p = this.path(e.from, e.to);
    if (!p || this.crowded(p)) return null;
    const w = this.acquire();
    this.launch(w, p);
    w.benchNode = -2;
    return w;
  }

  private spawnAmbient(): Walker | null {
    const g = this.graph!;
    const doors = Object.values(g.doors).filter((d) => !this.hazardDoors.has(d));
    if (!doors.length) return null;
    const from = doors[Math.floor(this.rnd() * doors.length)];
    const toBench = g.benches.length > 0 && this.rnd() < 0.65;
    const local = this.neighbours.get(from)?.filter((d) => !this.hazardDoors.has(d));
    const pool = local && local.length > 1 && this.rnd() < 0.7 ? local : doors;
    const to = toBench ? g.benches[Math.floor(this.rnd() * g.benches.length)] : pool[Math.floor(this.rnd() * pool.length)];
    if (from === to) return null;
    if (toBench && this.walkers.some((w) => w.active && w.benchNode === to && w.graphVersion === this.graphVersion)) return null;
    const p = this.path(from, to);
    if (!p || this.crowded(p)) return null;
    const w = this.acquire();
    this.launch(w, p);
    w.benchNode = toBench ? to : -1;
    return w;
  }

  /** Send an onlooker to a sidewalk spot a safe distance from the fire. */
  private spawnWatcher(h: Hazard): void {
    const g = this.graph!;
    const spots: number[] = [];
    g.nodes.forEach((n, k) => {
      const d = Math.hypot(n.x - h.x, n.z - h.z);
      if (n.kind === 'walk' && d > h.r + 1.3 && d < h.r + 2.8) spots.push(k);
    });
    const doors = Object.values(g.doors).filter((d) => !this.hazardDoors.has(d));
    if (!spots.length || !doors.length) return;
    const to = spots[Math.floor(this.rnd() * spots.length)];
    const near = doors.filter((d) => Math.hypot(g.nodes[d].x - h.x, g.nodes[d].z - h.z) < 14);
    const from = (near.length ? near : doors)[Math.floor(this.rnd() * (near.length || doors.length))];
    const p = this.path(from, to);
    if (!p || this.crowded(p)) return;
    const w = this.acquire();
    this.launch(w, p);
    w.benchNode = -1;
    w.watch = h;
  }

  /** Someone is still stepping out of the same door. */
  private crowded(p: Path): boolean {
    const d = p.pts[0];
    return this.walkers.some((w) => w.active && w.s < 0.35 && Math.abs(w.pos.x - d.x) < 0.3 && Math.abs(w.pos.z - d.z) < 0.3);
  }

  private step(w: Walker, dt: number): void {
    const S = CHARACTER_SCALE;
    const clipSpeed = this.kit.walkSpeed * S;
    switch (w.mode) {
      case 'appear':
      case 'walk': {
        if (w.mode === 'appear') {
          w.timer += dt;
          const t = Math.min(1, w.timer / 0.35);
          w.obj.scale.setScalar(S * Math.max(0.0001, t));
          if (t >= 1) w.mode = 'walk';
        }
        this.separation(w, dt);
        const running = w.panic || (!w.watch && this.hazards.some((h) => Math.hypot(w.pos.x - h.x, w.pos.z - h.z) < h.r + 1.4));
        if (running !== w.running && w.mode === 'walk') {
          w.running = running;
          w.play(running ? w.sprint : w.walk, 0.2);
        }
        const speed = (w.running ? this.kit.sprintSpeed * S : clipSpeed) * w.gait * w.factor;
        (w.running ? w.sprint : w.walk).timeScale = w.gait * w.factor;
        w.s += speed * dt;
        const path = w.path!;
        if (w.s >= path.length) {
          this.arrive(w);
          return;
        }
        // Average of two points either side rounds corners; the tangent comes from the same pair.
        path.at(w.s - CORNER, _a);
        path.at(w.s + CORNER, _b);
        w.pos.addVectors(_a, _b).multiplyScalar(0.5);
        const dx = _b.x - _a.x, dz = _b.z - _a.z;
        const len = Math.hypot(dx, dz);
        if (len > 1e-5) w.dir.set(dx / len, 0, dz / len);
        // Fade the lateral offset out at both ends so walkers arrive exactly at doors and benches.
        const ends = Math.min(1, w.s / 0.4, (path.length - w.s) / 0.4);
        const off = Math.max(-0.12, Math.min(0.13, w.offset + w.push)) * Math.max(0, ends);
        w.obj.position.set(w.pos.x - w.dir.z * off, w.pos.y, w.pos.z + w.dir.x * off);
        const target = Math.atan2(w.dir.x, w.dir.z);
        let d = target - w.yaw;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        w.yaw += d * Math.min(1, dt * 9);
        w.obj.rotation.y = w.yaw;
        break;
      }
      case 'sit': {
        w.timer -= dt;
        if (w.timer <= 0) {
          const g = this.graph!;
          const doors = Object.values(g.doors);
          const p = w.graphVersion === this.graphVersion && doors.length ? this.path(w.benchNode, doors[Math.floor(this.rnd() * doors.length)]) : null;
          if (p) {
            w.path = p;
            w.s = 0;
            w.mode = 'walk';
            w.benchNode = -1;
            w.play(w.walk, 0.35);
          } else {
            w.mode = 'vanish';
            w.timer = 0;
          }
        }
        break;
      }
      case 'watch': {
        w.timer -= dt;
        const h = w.watch;
        if (h) {
          const target = Math.atan2(h.x - w.obj.position.x, h.z - w.obj.position.z);
          let d = target - w.yaw;
          d = Math.atan2(Math.sin(d), Math.cos(d));
          w.yaw += d * Math.min(1, dt * 4);
          w.obj.rotation.y = w.yaw;
        }
        if (w.timer <= 0 || !h || !this.hazards.includes(h)) {
          const g = this.graph!;
          const here = this.nearestNode(w.obj.position);
          const doors = Object.values(g.doors).filter((d) => !this.hazardDoors.has(d));
          const p = w.graphVersion === this.graphVersion && here >= 0 && doors.length ? this.path(here, doors[Math.floor(this.rnd() * doors.length)]) : null;
          w.watch = null;
          if (p) {
            w.path = p;
            w.s = 0;
            w.mode = 'walk';
            w.running = false;
            w.play(w.walk, 0.3);
          } else {
            w.mode = 'vanish';
            w.timer = 0;
          }
        }
        break;
      }
      case 'queue': {
        w.timer -= dt;
        if (w.timer > 0) break;
        const g = this.graph!;
        const route = w.route!;
        const next = route[w.hop + 1];
        const here = g.doors[route[w.hop].service];
        const to = next && g.doors[next.service];
        const p = next && to !== undefined && here !== undefined && w.graphVersion === this.graphVersion ? this.path(here, to) : null;
        if (p) {
          w.hop++;
          w.path = p;
          w.s = 0;
          w.mode = 'walk';
          w.panic = next.error;
          w.running = !w.panic;
        } else {
          w.mode = 'vanish';
          w.timer = 0;
        }
        break;
      }
      case 'vanish': {
        w.timer += dt;
        const t = Math.min(1, w.timer / 0.3);
        w.obj.scale.setScalar(S * Math.max(0.0001, 1 - t));
        if (t >= 1) this.release(w);
        break;
      }
    }
  }

  private nearestNode(p: THREE.Vector3): number {
    const g = this.graph!;
    let best = -1, bd = Infinity;
    g.nodes.forEach((n, k) => {
      if (n.kind !== 'walk') return;
      const d = (n.x - p.x) ** 2 + (n.z - p.z) ** 2;
      if (d < bd) {
        bd = d;
        best = k;
      }
    });
    return best;
  }

  private arrive(w: Walker): void {
    const g = this.graph!;
    if (w.route) {
      w.mode = 'queue';
      w.timer = w.route[w.hop].wait;
      w.running = false;
      w.play(w.idle, 0.25);
      return;
    }
    if (w.watch) {
      w.mode = 'watch';
      w.timer = 8 + this.rnd() * 10;
      w.play(w.idle, 0.3);
      return;
    }
    if (w.benchNode >= 0 && w.graphVersion === this.graphVersion) {
      const n = g.nodes[w.benchNode];
      w.mode = 'sit';
      w.timer = 5 + this.rnd() * 10;
      w.yaw = n.ry ?? w.yaw;
      // The sit clip is posed for a seat at root height: lift onto the bench and shift so the legs clear its front edge.
      w.obj.position.set(n.x - Math.sin(w.yaw) * SEAT_BACK, n.y + SEAT_HEIGHT, n.z - Math.cos(w.yaw) * SEAT_BACK);
      w.obj.rotation.y = w.yaw;
      w.sit.timeScale = 1;
      w.play(w.sit, 0.3);
      return;
    }
    w.mode = 'vanish';
    w.timer = 0;
    w.play(w.idle, 0.2);
  }

  private key(x: number, z: number): number {
    return (Math.floor(x / 0.4) + 4096) * 8192 + (Math.floor(z / 0.4) + 4096);
  }

  private rebuildGrid(): void {
    this.grid.clear();
    for (const w of this.walkers) {
      if (!w.active || w.mode === 'sit') continue;
      const k = this.key(w.obj.position.x, w.obj.position.z);
      (this.grid.get(k) ?? this.grid.set(k, []).get(k)!).push(w);
    }
  }

  /** Slow down behind someone going the same way; sidestep anyone too close. */
  private separation(w: Walker, dt: number): void {
    const p = w.obj.position;
    let factor = 1;
    let push = 0;
    const cx = Math.floor(p.x / 0.4), cz = Math.floor(p.z / 0.4);
    for (let ix = -1; ix <= 1; ix++) {
      for (let iz = -1; iz <= 1; iz++) {
        const list = this.grid.get((cx + ix + 4096) * 8192 + (cz + iz + 4096));
        if (!list) continue;
        for (const o of list) {
          if (o === w) continue;
          const rx = o.obj.position.x - p.x, rz = o.obj.position.z - p.z;
          const d = Math.hypot(rx, rz);
          if (d > 0.26 || d < 1e-5) continue;
          const ahead = rx * w.dir.x + rz * w.dir.z;
          const side = rx * -w.dir.z + rz * w.dir.x;
          if (ahead > 0 && w.dir.dot(o.dir) > 0.3 && d < 0.24) factor = Math.min(factor, Math.max(0, (d - 0.12) / 0.12));
          push -= Math.sign(side || 1) * (0.26 - d) * 1.5;
        }
      }
    }
    const target = Math.max(-0.19, Math.min(0.05, push));
    w.push += (target - w.push) * Math.min(1, dt * 4);
    const f = Math.max(0.15, factor);
    w.factor += (f - w.factor) * Math.min(1, dt * 6);
  }
}
