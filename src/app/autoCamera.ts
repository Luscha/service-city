import * as THREE from 'three';
import { DIR_VEC, type BuildingPlacement, type CityLayout } from '../layout/types';
import type { Incident } from '../model/incidents';
import { mulberry32 } from '../util/hash';
import { rayBox } from './labels';

/** Orbit-style camera pose: position = target + radius * (sin(polar) sin(az), cos(polar), sin(polar) cos(az)). */
export interface Pose {
  target: THREE.Vector3;
  radius: number;
  azimuth: number;
  polar: number;
}

export interface AutoCameraSettings {
  enabled: boolean;
  /** Seconds without user input before the tour resumes. */
  resumeAfter: number;
  /** No shot is cut shorter than this (seconds), not even for a new fire. */
  minShot: number;
  /**
   * Hard cuts between fixed views instead of camera moves (for renderers that cannot redraw every
   * frame). Street shots are skipped: walker sprites are drawn for a raised view.
   */
  cuts: boolean;
}

export const DEFAULT_AUTO_CAMERA: AutoCameraSettings = { enabled: false, resumeAfter: 20, minShot: 8, cuts: false };

export interface AutoCameraHost {
  layout(): CityLayout | null;
  incidents(): Map<string, Incident>;
  /** Ground height outside the town (hills). */
  groundAt(x: number, z: number): number;
  /** OrbitControls limits, so handing control back never snaps the view. */
  limits(): { minDistance: number; maxDistance: number; minPolar: number; maxPolar: number };
}

type ShotKind = 'orbit' | 'district' | 'flyover' | 'street' | 'incident';


const TOURING: [ShotKind, number][] = [['orbit', 1], ['district', 1], ['flyover', 1.3], ['street', 1]];

type PoseFn = (t: number, out: Pose) => Pose;

/** A shot plus the transition into it from whatever the camera was doing before. */
interface Track {
  shot: Shot;
  /** The previous motion, still running, so the hand-over keeps its velocity. */
  from: PoseFn;
  /** Transition length (s): longer for longer moves so speed stays calm. */
  trans: number;
  /** Whole turns added to the shot's azimuth so the transition takes the short way. */
  turns: number;
  /** Extra lift (polar radians) along the transition, sampled at evenly spaced points. */
  lift: Float32Array | null;
}

const newPose = (): Pose => ({ target: new THREE.Vector3(), radius: 10, azimuth: 0, polar: 1 });

interface Shot {
  kind: ShotKind;
  /** Building the shot is about (incident and street shots). */
  focus: string | null;
  duration: number;
  pose(t: number, out: Pose): Pose;
  /** Highest polar angle (lowest camera) that stays clear of buildings and hills along this shot. */
  polarCap: number;
}

/** Street shots look almost level, a little below OrbitControls' own limit (the app eases it back). */
export const STREET_POLAR = 1.47;
/** Where in a shot a cut holds the camera, as a fraction of the shot's duration. */
const CUT_AT = 0.35;
const easeInOut = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2);
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const _p = new THREE.Vector3();

function copyPose(src: Pose, out: Pose): Pose {
  out.target.copy(src.target);
  out.radius = src.radius;
  out.azimuth = src.azimuth;
  out.polar = src.polar;
  return out;
}

export function poseToPosition(p: Pose, out: THREE.Vector3): THREE.Vector3 {
  const s = Math.sin(p.polar) * p.radius;
  return out.set(p.target.x + s * Math.sin(p.azimuth), p.target.y + Math.cos(p.polar) * p.radius, p.target.z + s * Math.cos(p.azimuth));
}

/**
 * Opt-in cinematic tour: slow city and district orbits, fly-overs along avenues, street-level
 * moments, and lingering visits to burning or smoking buildings (weighted by severity; a fresh
 * fire is visited as soon as the current shot has run its minimum time). Shots are smooth
 * functions of time joined by eased transitions in orbit space, so the camera never jitters and
 * OrbitControls can take over at any moment without a jump. Any user input pauses the tour.
 */
export class AutoCamera {
  readonly settings: AutoCameraSettings;
  private track: Track | null = null;
  /** Seconds since the current shot (and its transition) began. */
  private t = 0;
  private idle = 0;
  private paused = false;
  private rnd = mulberry32(20240611);
  private lastKind: ShotKind | null = null;
  private recent: string[] = [];
  private seenBurning = new Set<string>();
  private urgent: string | null = null;
  private primed = false;
  private hovered = false;
  private dom: HTMLElement | null = null;
  private readonly pose: Pose = { target: new THREE.Vector3(), radius: 10, azimuth: 0, polar: 1 };
  private readonly tmp: Pose = { target: new THREE.Vector3(), radius: 10, azimuth: 0, polar: 1 };

  constructor(private host: AutoCameraHost, settings: Partial<AutoCameraSettings> = {}) {
    this.settings = { ...DEFAULT_AUTO_CAMERA, ...settings };
  }

  /** The building the camera is currently about, if any (labels highlight it). */
  get focus(): string | null {
    return this.active ? this.track?.shot.focus ?? null : null;
  }

  get active(): boolean {
    return this.settings.enabled && !this.paused && this.track !== null;
  }

  get kind(): ShotKind | null {
    return this.active ? this.track!.shot.kind : null;
  }

  attach(dom: HTMLElement): void {
    this.dom = dom;
    dom.addEventListener('pointerdown', this.onInput);
    dom.addEventListener('wheel', this.onInput, { passive: true });
    dom.addEventListener('pointermove', this.onMove);
    dom.addEventListener('pointerenter', this.onEnter);
    dom.addEventListener('pointerleave', this.onLeave);
    window.addEventListener('keydown', this.onKey);
  }

  detach(): void {
    const dom = this.dom;
    if (!dom) return;
    dom.removeEventListener('pointerdown', this.onInput);
    dom.removeEventListener('wheel', this.onInput);
    dom.removeEventListener('pointermove', this.onMove);
    dom.removeEventListener('pointerenter', this.onEnter);
    dom.removeEventListener('pointerleave', this.onLeave);
    window.removeEventListener('keydown', this.onKey);
    this.dom = null;
  }

  setEnabled(on: boolean): void {
    if (on === this.settings.enabled) return;
    this.settings.enabled = on;
    this.track = null;
    this.paused = false;
  }

  /** User took over: stop steering until `resumeAfter` seconds pass without input. */
  interrupt(): void {
    this.paused = true;
    this.idle = 0;
  }

  private onInput = () => this.interrupt();
  private onMove = (e: PointerEvent) => {
    if (e.buttons) this.interrupt();
  };
  private onEnter = () => (this.hovered = true);
  private onLeave = () => (this.hovered = false);
  private onKey = (e: KeyboardEvent) => {
    const focused = this.dom && document.activeElement && this.dom.contains(document.activeElement);
    if (this.hovered || focused) {
      if (!e.metaKey && !e.ctrlKey && !e.altKey) this.interrupt();
    }
  };

  /**
   * Advance the tour. Returns true when it drove the camera this frame (the caller then skips
   * OrbitControls.update); false while disabled or paused.
   */
  update(dt: number, camera: THREE.PerspectiveCamera, controls: { target: THREE.Vector3 }): boolean {
    if (!this.settings.enabled || !this.host.layout()) return false;
    this.watchFires();
    if (this.paused) {
      this.idle += dt;
      if (this.idle < this.settings.resumeAfter) return false;
      this.paused = false;
      this.track = null;
    }
    if (!this.track) {
      const still = this.current(camera, controls);
      this.begin(this.next(), (_t, o) => copyPose(still, o));
    } else {
      this.t += dt;
      const shot = this.track.shot;
      const due = this.t >= shot.duration;
      const preempt = this.urgent !== null && shot.focus !== this.urgent && this.t >= this.settings.minShot;
      if (due || preempt) {
        const prev = this.track, t0 = this.t;
        this.begin(this.next(), (t, o) => this.evalTrack(prev, t0 + t, o));
      }
    }
    this.evalTrack(this.track!, this.settings.cuts ? this.track!.shot.duration * CUT_AT : this.t, this.pose);
    poseToPosition(this.pose, camera.position);
    camera.lookAt(this.pose.target);
    controls.target.copy(this.pose.target);
    return true;
  }

  /** Current pose of the camera as an orbit pose around the controls target. */
  private current(camera: THREE.PerspectiveCamera, controls: { target: THREE.Vector3 }): Pose {
    const off = _p.copy(camera.position).sub(controls.target);
    const r = Math.max(1e-3, off.length());
    return { target: controls.target.clone(), radius: r, azimuth: Math.atan2(off.x, off.z), polar: Math.acos(THREE.MathUtils.clamp(off.y / r, -1, 1)) };
  }

  private begin(shot: Shot, from: PoseFn): void {
    this.t = 0;
    this.lastKind = shot.kind;
    if (shot.focus) {
      this.recent = [shot.focus, ...this.recent.filter((x) => x !== shot.focus)].slice(0, 3);
      if (shot.focus === this.urgent) this.urgent = null;
    }
    if (this.settings.cuts) {
      this.track = { shot, from, turns: 0, trans: 0, lift: null };
      return;
    }
    const f0 = from(0, newPose());
    const s0 = shot.pose(0, newPose());
    const dist = poseToPosition(f0, new THREE.Vector3()).distanceTo(poseToPosition(s0, new THREE.Vector3()));
    // Samples every ~0.25 units of travel so no building slips between two of them.
    const steps = THREE.MathUtils.clamp(Math.ceil((dist * 1.5) / 0.25), 64, 600);
    const track: Track = {
      shot,
      from,
      turns: Math.round((f0.azimuth - s0.azimuth) / (2 * Math.PI)),
      trans: THREE.MathUtils.clamp(3 + dist / 10, 3.5, 10),
      lift: null,
    };
    // Clearance along the transition: how much higher the camera must be at each point, spread
    // with a smooth kernel so the camera rises early and gently (the ends need none: they are
    // the previous motion and the shot, both clear).
    const need = new Float32Array(steps + 1);
    let any = false;
    for (let k = 1; k < steps; k++) {
      this.evalTrack(track, (k / steps) * track.trans, this.tmp);
      need[k] = Math.max(0, this.tmp.polar - this.clearPolar(this.tmp));
      any ||= need[k] > 0;
    }
    if (any) {
      const lift = new Float32Array(steps + 1);
      const W = Math.ceil(steps / 6);
      for (let k = 0; k <= steps; k++) {
        let v = 0;
        for (let j = Math.max(0, k - W); j <= Math.min(steps, k + W); j++) v = Math.max(v, need[j] * Math.cos(((k - j) / (W + 1)) * (Math.PI / 2)) ** 2);
        lift[k] = Math.min(1.2, v * 1.15);
      }
      track.lift = lift;
    }
    this.track = track;
  }

  /** Pose of a track at time t: the shot, cross-faded from the previous motion while t < trans. */
  private evalTrack(track: Track, t: number, out: Pose): Pose {
    const shot = track.shot;
    shot.pose(t, out);
    out.polar = Math.min(out.polar, shot.polarCap);
    if (t >= track.trans) return this.clampToLimits(out);
    const from = track.from(t, newPose());
    const u = t / track.trans;
    const e = easeInOut(u);
    const travel = from.target.distanceTo(out.target);
    out.target.lerpVectors(from.target, out.target, e);
    // Pulling back on the way lets the lift clear towers even between two close-up shots.
    out.radius = Math.exp(THREE.MathUtils.lerp(Math.log(from.radius), Math.log(out.radius), e)) * (1 + Math.sin(Math.PI * u) ** 2 * Math.min(1, travel / 12));
    out.azimuth = THREE.MathUtils.lerp(from.azimuth, out.azimuth + track.turns * 2 * Math.PI, e);
    // Long moves arc up and over the town instead of cutting through it.
    let lift = 0;
    if (track.lift) {
      const n = track.lift.length - 1;
      const x = u * n, k = Math.floor(x);
      lift = THREE.MathUtils.lerp(track.lift[k], track.lift[Math.min(n, k + 1)], x - k);
    }
    const arc = Math.min(0.45, travel / 60);
    out.polar = THREE.MathUtils.lerp(from.polar, out.polar, e) - Math.sin(Math.PI * u) ** 2 * arc - lift;
    return this.clampToLimits(out);
  }

  private clampToLimits(p: Pose): Pose {
    const l = this.host.limits();
    p.radius = THREE.MathUtils.clamp(p.radius, l.minDistance + 0.05, l.maxDistance * 0.98);
    p.polar = THREE.MathUtils.clamp(p.polar, l.minPolar + 0.01, Math.max(l.maxPolar - 0.01, STREET_POLAR));
    return p;
  }

  private watchFires(): void {
    // Fires already burning when the tour starts are not news; later ones are.
    const primed = this.primed;
    this.primed = true;
    for (const [id, inc] of this.host.incidents()) {
      if (inc.condition === 'burning') {
        if (!this.seenBurning.has(id)) {
          this.seenBurning.add(id);
          if (primed) this.urgent = id;
        }
      } else if (inc.condition === 'healthy' || inc.condition === 'dark') this.seenBurning.delete(id);
    }
    if (this.urgent && this.host.incidents().get(this.urgent)?.condition !== 'burning') this.urgent = null;
  }

  /** Weighted pick: incidents by severity (recently visited ones less), otherwise a touring shot. */
  private next(): Shot {
    const L = this.host.layout()!;
    if (this.urgent && L.buildings[this.urgent]) return this.incidentShot(L.buildings[this.urgent], this.host.incidents().get(this.urgent)!);
    const weights: { w: number; make: () => Shot }[] = [];
    for (const [id, inc] of this.host.incidents()) {
      const b = L.buildings[id];
      if (!b) continue;
      const base = inc.condition === 'burning' ? 3 + 2 * inc.severity : inc.condition === 'burnt' ? 1.6 : inc.condition === 'warning' ? 0.6 + inc.severity : 0;
      if (base <= 0) continue;
      const seen = this.recent.indexOf(id);
      weights.push({ w: base / (seen === -1 ? 1 : 4 - seen), make: () => this.incidentShot(b, inc) });
    }
    if (this.lastKind === 'incident') for (const x of weights) x.w *= 0.5;
    const touring = TOURING.filter(([kind]) => !(this.settings.cuts && kind === 'street'));
    let tourTotal = 0;
    for (const [kind, w] of touring) if (kind !== this.lastKind) tourTotal += w;
    // Incidents get at most half of the picks, however many there are, so the tour still tours.
    const incTotal = weights.reduce((a, x) => a + x.w, 0);
    if (incTotal > tourTotal) for (const x of weights) x.w *= tourTotal / incTotal;
    for (const [kind, w] of touring) if (kind !== this.lastKind) weights.push({ w, make: () => this.tourShot(kind, L) });
    const total = weights.reduce((a, x) => a + x.w, 0);
    let r = this.rnd() * total;
    for (const x of weights) if ((r -= x.w) <= 0) return x.make();
    return weights[weights.length - 1].make();
  }

  private tourShot(kind: ShotKind, L: CityLayout): Shot {
    const b = L.bounds;
    const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
    const span = Math.max(b.maxX - b.minX, b.maxZ - b.minZ);
    const az0 = this.pose.azimuth;
    const dirSign = this.rnd() < 0.5 ? -1 : 1;
    if (kind === 'orbit') {
      const radius = span * (0.7 + this.rnd() * 0.15);
      const polar = 0.9 + this.rnd() * 0.15;
      return this.make('orbit', null, 18, (t, o) => this.orbitPose(o, cx, 0.5, cz, radius, az0 + dirSign * 0.03 * t, polar));
    }
    if (kind === 'district' && L.districts.length) {
      const d = L.districts[Math.floor(this.rnd() * L.districts.length)];
      let x = 0, z = 0;
      const blocks = L.blocks.filter((k) => d.blocks.includes(k.id));
      for (const k of blocks) {
        x += k.i0 + (k.w - 1) / 2;
        z += k.j0 + (k.d - 1) / 2;
      }
      x /= Math.max(1, blocks.length);
      z /= Math.max(1, blocks.length);
      const radius = 9 + Math.sqrt(d.blocks.length) * 3;
      const az = az0 + (this.rnd() - 0.5) * 1.2;
      return this.make('district', null, 13, (t, o) => this.orbitPose(o, x, 0.6, z, radius, az + dirSign * 0.05 * t, 0.95));
    }
    if (kind === 'flyover') {
      const run = this.pickAvenue(L);
      if (run) {
        const [ax, az, bx, bz] = run;
        const len = Math.hypot(bx - ax, bz - az);
        const dur = THREE.MathUtils.clamp(len / 1.5, 9, 18);
        const dx = (bx - ax) / len, dz = (bz - az) / len;
        const heading = Math.atan2(-dx, -dz);
        return this.make('flyover', null, dur, (t, o) => {
          const u = t / dur;
          // Constant cruise with eased ends.
          const s = (u * 0.8 + 0.1 * (1 - Math.cos(Math.PI * u))) * len;
          o.target.set(ax + dx * (s + 3), 0.4, az + dz * (s + 3));
          o.radius = 6;
          o.azimuth = heading;
          o.polar = 1.08;
          return o;
        });
      }
    }
    if (kind === 'street') {
      const list = Object.values(L.buildings);
      // The camera swings in low around the door : no lift clears a tower that close.
      const towers = [...list, ...L.fillers].filter((b) => b.height > 3.2);
      const open = (bp: BuildingPlacement) => !towers.some((b) => Math.max(0, Math.abs(b.cx - bp.door[0]) - b.w / 2) ** 2 + Math.max(0, Math.abs(b.cz - bp.door[2]) - b.d / 2) ** 2 < 4 ** 2);
      let bp: BuildingPlacement | undefined;
      for (let k = 0; k < 12 && list.length && !bp; k++) {
        const c = list[Math.floor(this.rnd() * list.length)];
        if (open(c)) bp = c;
      }
      if (bp) {
        const [fx, fz] = DIR_VEC[bp.facing];
        const face = Math.atan2(fx, fz);
        const tx = bp.door[0] + fx * 0.15, tz = bp.door[2] + fz * 0.15;
        return this.make('street', bp.serviceId, 11, (t, o) => {
          o.target.set(tx, 0.45, tz);
          o.radius = 3.3;
          o.azimuth = face + dirSign * (-0.4 + (0.8 * t) / 11);
          o.polar = STREET_POLAR;
          return o;
        });
      }
    }
    return this.tourShot('orbit', L);
  }

  private incidentShot(bp: BuildingPlacement, inc: Incident): Shot {
    const [fx, fz] = DIR_VEC[bp.facing];
    const radius = THREE.MathUtils.clamp(bp.height * 1.5 + 3.8, 4.6, 9);
    const dur = inc.condition === 'burning' ? 18 : 13;
    const sign = this.rnd() < 0.5 ? -1 : 1;
    const ty = Math.min(2.2, bp.height * 0.5);
    const pose = (az0: number) => (t: number, o: Pose) => this.orbitPose(o, bp.cx, ty, bp.cz, radius - t * 0.05, az0 + sign * 0.045 * t, 1.02);
    // Start where neighbours hide the building least over the whole orbit, the front preferred.
    const front = Math.atan2(fx, fz);
    let best = front, bestScore = Infinity;
    for (let k = 0; k < 12; k++) {
      const az = front + (k * Math.PI) / 6;
      const f = pose(az);
      let hidden = 0;
      for (let n = 0; n <= 6; n++) if (this.hidden(f((n / 6) * dur, this.tmp), bp.serviceId)) hidden++;
      const score = hidden + Math.abs(wrapPi(az - front)) * 0.15;
      if (score < bestScore) {
        bestScore = score;
        best = az;
      }
    }
    return this.make('incident', bp.serviceId, dur, pose(best));
  }

  /** Does another building or filler stand between the camera and the pose target? */
  private hidden(p: Pose, self: string): boolean {
    const L = this.host.layout();
    if (!L) return false;
    const from = poseToPosition(p, new THREE.Vector3());
    const dir = p.target.clone().sub(from);
    const len = dir.length();
    dir.divideScalar(len);
    const test = (b: BuildingPlacement) => {
      if (b.serviceId === self) return false;
      const t = rayBox(from, dir, b.cx - b.w / 2, b.y, b.cz - b.d / 2, b.cx + b.w / 2, b.y + b.height, b.cz + b.d / 2);
      return t >= 0 && t < len - 0.5;
    };
    for (const id in L.buildings) if (test(L.buildings[id])) return true;
    return L.fillers.some(test);
  }

  private orbitPose(o: Pose, x: number, y: number, z: number, radius: number, azimuth: number, polar: number): Pose {
    o.target.set(x, y, z);
    o.radius = radius;
    o.azimuth = azimuth;
    o.polar = polar;
    return o;
  }

  private make(kind: ShotKind, focus: string | null, duration: number, pose: (t: number, out: Pose) => Pose): Shot {
    const shot: Shot = { kind, focus, duration, pose, polarCap: Math.PI };
    let cap = Math.PI;
    for (let k = 0; k <= 64; k++) cap = Math.min(cap, this.clearPolar(pose((k / 64) * duration, this.tmp)));
    shot.polarCap = cap;
    return shot;
  }

  /** Largest polar angle <= p.polar at which the camera is outside every building and above the hills. */
  private clearPolar(p: Pose): number {
    const L = this.host.layout();
    if (!L) return p.polar;
    let polar = p.polar;
    const probe: Pose = { target: p.target, radius: p.radius, azimuth: p.azimuth, polar };
    for (let k = 0; k < 30 && polar > 0.1; k++) {
      probe.polar = polar;
      if (!this.blocked(poseToPosition(probe, _p), L)) break;
      polar -= 0.04;
    }
    return polar;
  }

  private blocked(pos: THREE.Vector3, L: CityLayout): boolean {
    if (pos.y < this.host.groundAt(pos.x, pos.z) + 0.45) return true;
    const hit = (b: BuildingPlacement) =>
      Math.abs(pos.x - b.cx) < b.w / 2 + 0.35 && Math.abs(pos.z - b.cz) < b.d / 2 + 0.35 && pos.y < b.y + b.height + 0.35;
    for (const id in L.buildings) if (hit(L.buildings[id])) return true;
    for (const f of L.fillers) if (hit(f)) return true;
    return false;
  }

  /** A long straight road (an avenue), as [ax, az, bx, bz] tile centres. */
  private pickAvenue(L: CityLayout): [number, number, number, number] | null {
    const rows = new Map<string, number[]>();
    for (const r of L.roads) {
      (rows.get(`z${r.j}`) ?? rows.set(`z${r.j}`, []).get(`z${r.j}`)!).push(r.i);
      (rows.get(`x${r.i}`) ?? rows.set(`x${r.i}`, []).get(`x${r.i}`)!).push(r.j);
    }
    const runs: [number, number, number, number][] = [];
    for (const [k, list] of rows) {
      list.sort((a, b) => a - b);
      let start = list[0];
      for (let n = 1; n <= list.length; n++) {
        if (n < list.length && list[n] === list[n - 1] + 1) continue;
        const end = list[n - 1];
        if (end - start >= 12) {
          const c = Number(k.slice(1));
          runs.push(k[0] === 'z' ? [start, c, end, c] : [c, start, c, end]);
        }
        start = list[n];
      }
    }
    if (!runs.length) return null;
    const r = runs[Math.floor(this.rnd() * runs.length)];
    return this.rnd() < 0.5 ? r : [r[2], r[3], r[0], r[1]];
  }
}
