import * as THREE from 'three';
import { PLOT_Y } from '../layout/grid';
import type { Incident } from '../model/incidents';
import { hash32, mulberry32 } from '../util/hash';
import type { AssetLibrary } from './assets';
import type { BuildingView } from './city';
import { cutGeometry } from './csg';
import { damageDepthMaterial, damageMaterial, damageUniforms, type DamageUniforms } from './damage';
import { ParticleLayer, cell, loadAtlas } from './particles';

export interface FireSettings {
  /** Total live particles across all layers. */
  budget: number;
  /** Fire point lights (0 disables them). */
  maxLights: number;
  /** Full emission within this camera distance, tapering to a quarter at lodFar. */
  lodNear: number;
  lodFar: number;
  /** Burnt-out buildings get a CSG shell with bitten-out roof chunks; off keeps only the damage shader. */
  shells: boolean;
}

export const DEFAULT_FIRE_SETTINGS: FireSettings = { budget: 4000, maxLights: 4, lodNear: 14, lodFar: 70, shells: true };

/** Colour ramps, indexed by particle `ramp`. */
const RAMP = { flame: 0, puff: 1, glow: 2, ember: 3, smokeDark: 4, smokeLight: 5, spark: 6 } as const;

const DEBRIS = ['debris-plate-a', 'debris-plate-b', 'debris-tire', 'debris-door', 'debris-plate-small-a', 'debris-bumper'].map((n) => `kenney-car-kit/${n}`);
const CONSTRUCTION = ['construction-barrier', 'construction-cone', 'construction-light', 'construction-cone'].map((n) => `kenney-city-kit-roads/${n}`);
const SCAFFOLD = ['construction-fence', 'construction-light'].map((n) => `kenney-city-kit-roads/${n}`);
export const FIRE_MODELS = [...DEBRIS, ...CONSTRUCTION, ...SCAFFOLD];

interface Damage {
  materials: Map<THREE.Mesh, THREE.Material | THREE.Material[]>;
  geometries: Map<THREE.Mesh, THREE.BufferGeometry>;
  damaged: Map<THREE.Mesh, THREE.MeshStandardMaterial>;
  clones: THREE.MeshStandardMaterial[];
  base: THREE.Color[];
  u: DamageUniforms;
  /** Smoothed shader damage. */
  level: number;
  decal: THREE.Mesh;
  debris: THREE.Group;
  rubble: THREE.InstancedMesh;
  scaffold: THREE.Group;
  /** CSG shell applied (burnt out) / pending. */
  shell: 'none' | 'pending' | 'applied';
  wasBurnt: boolean;
  fragments: { mesh: THREE.Mesh; v: THREE.Vector3; spin: THREE.Vector3 }[];
  lastCondition: string;
}

/**
 * Fire, smoke and damage for all buildings: two shared instanced billboard layers (additive fire,
 * sorted alpha smoke), a small pool of flickering point lights given to the worst fires near the
 * camera, and per-building charring (cloned, darkened materials), scorch decals and debris.
 */
export class FireSystem {
  readonly group = new THREE.Group();
  readonly settings: FireSettings;
  private fire!: ParticleLayer;
  private smoke!: ParticleLayer;
  private atlas: THREE.Texture | null = null;
  private rgba = new Float32Array(4);
  private lights: THREE.PointLight[] = [];
  private damage = new Map<string, Damage>();
  private decalMat!: THREE.MeshBasicMaterial;
  readonly wind = new THREE.Vector3(0.22, 0, 0.09);
  private time = 0;
  private rnd = mulberry32(99);
  stats = { particles: 0, lights: 0, burning: 0 };

  constructor(private lib: AssetLibrary, private assetBase: string, settings: Partial<FireSettings> = {}) {
    this.settings = { ...DEFAULT_FIRE_SETTINGS, ...settings };
    this.group.name = 'fire';
  }

  async init(): Promise<void> {
    const atlas = await loadAtlas(this.assetBase);
    this.atlas = atlas;
    await this.lib.loadAll(FIRE_MODELS);
    this.fire = new ParticleLayer(atlas, 6000, true, false);
    this.smoke = new ParticleLayer(atlas, 4000, false, true);
    this.group.add(this.smoke.mesh, this.fire.mesh);
    this.decalMat = new THREE.MeshBasicMaterial({ map: scorchTexture(), color: '#ffffff', transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });
    // Always keep the full pool in the scene (intensity 0 when idle) so toggling never recompiles shaders.
    // Idle lights still cost every lit fragment, so without lights there is no pool at all.
    for (let k = 0; k < (this.settings.maxLights > 0 ? 6 : 0); k++) {
      const l = new THREE.PointLight('#ff8a3c', 0, 5.5, 1.6);
      l.castShadow = false;
      this.lights.push(l);
      this.group.add(l);
    }
  }

  update(dt: number, camera: THREE.Camera, buildings: Map<string, BuildingView>, incidents: Map<string, Incident>): void {
    if (!this.fire) return;
    dt = Math.min(dt, 0.1);
    this.dt = dt;
    this.time += dt;
    this.wind.set(0.22 + Math.sin(this.time * 0.13) * 0.08, 0, 0.09 + Math.cos(this.time * 0.09) * 0.06);
    const camPos = camera.getWorldPosition(new THREE.Vector3());
    const st = this.settings;

    const active: { v: BuildingView; inc: Incident; dist: number }[] = [];
    for (const [id, v] of buildings) {
      const inc = incidents.get(id);
      if (inc) this.applyDamage(id, v, inc);
      if (!inc || (inc.fire < 0.01 && inc.smoke < 0.01)) continue;
      active.push({ v, inc, dist: camPos.distanceTo(v.object.position) });
    }
    const burning = active.filter((a) => a.inc.fire > 0.2).length;
    this.stats.burning = burning;
    // Share the budget: more fires and a fuller pool both thin out emission.
    const used = (this.fire.count + this.smoke.count) / Math.max(1, st.budget);
    const crowd = 1 / Math.max(1, burning / 4);
    const throttle = Math.max(0, Math.min(1, (1 - used) * 2.5)) * crowd;

    for (const { v, inc, dist } of active) {
      const lod = 1 - 0.75 * Math.max(0, Math.min(1, (dist - st.lodNear) / Math.max(1, st.lodFar - st.lodNear)));
      this.emit(v, inc, dt, lod * throttle);
    }

    this.fire.update(dt, this.wind, 0.35, camera, fireColor);
    this.smoke.update(dt, this.wind, 0.06, camera, smokeColor);
    this.stats.particles = this.fire.count + this.smoke.count;

    // Lights to the most severe fires, nearest first among equals.
    const ranked = active.filter((a) => a.inc.fire > 0.05).sort((a, b) => b.inc.fire / (1 + b.dist / 25) - a.inc.fire / (1 + a.dist / 25));
    let lit = 0;
    this.lights.forEach((l, k) => {
      const a = k < st.maxLights ? ranked[k] : undefined;
      if (!a) {
        l.intensity = 0;
        return;
      }
      const p = a.v.placement;
      const flicker = 0.75 + 0.25 * Math.sin(this.time * 13 + k * 2.1) * Math.sin(this.time * 7.3 + k);
      l.position.set(p.cx, p.y + p.height * 0.55, p.cz);
      l.distance = 3.5 + Math.max(p.w, p.d) * 1.5;
      l.intensity = 9 * a.inc.fire * flicker;
      lit++;
    });
    this.stats.lights = lit;
  }

  /** The particle sprite atlas (4x4 cells, white on alpha), for drawing particles without WebGL. */
  get atlasImage(): CanvasImageSource | null {
    return (this.atlas?.image as CanvasImageSource | undefined) ?? null;
  }

  /**
   * One of each mesh fire adds to a building (damage and its shadow material on `building`'s
   * meshes, scorch decal, rubble, fragments), for compiling their programs before the first fire.
   * The caller disposes the geometries and keeps the materials alive while their programs matter.
   */
  warmSample(building?: THREE.Object3D): { group: THREE.Group; materials: THREE.Material[]; geometries: THREE.BufferGeometry[] } {
    const group = new THREE.Group();
    const materials: THREE.Material[] = [];
    const geometries: THREE.BufferGeometry[] = [];
    if (!this.fire) return { group, materials, geometries };
    const add = (mesh: THREE.Mesh) => {
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      materials.push(...(Array.isArray(mesh.material) ? mesh.material : [mesh.material]));
      group.add(mesh);
    };
    building?.traverse((o) => {
      const src = o as THREE.Mesh;
      if (!src.isMesh) return;
      const u = damageUniforms(src.geometry, 1);
      const mesh = new THREE.Mesh(src.geometry, damageMaterial((Array.isArray(src.material) ? src.material[0] : src.material) as THREE.MeshStandardMaterial, u));
      const depth = damageDepthMaterial(u);
      mesh.customDepthMaterial = depth;
      materials.push(depth);
      add(mesh);
    });
    const decal = this.decalMat.clone();
    decal.map = this.decalMat.map;
    const plane = new THREE.PlaneGeometry(1, 1);
    const decalMesh = new THREE.Mesh(plane, decal);
    add(decalMesh);
    decalMesh.castShadow = decalMesh.receiveShadow = false;
    const chunk = new THREE.DodecahedronGeometry(0.06, 0);
    add(new THREE.InstancedMesh(chunk, new THREE.MeshStandardMaterial({ color: '#3a332e', roughness: 1, flatShading: true }), 1));
    const box = new THREE.BoxGeometry(0.1, 0.1, 0.1);
    add(new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: '#2a2420', roughness: 1 })));
    geometries.push(plane, chunk, box);
    return { group, materials, geometries };
  }

  /** Hide the particle billboards (another renderer draws the particles); they still simulate. */
  setParticleMeshes(visible: boolean): void {
    if (!this.fire) return;
    this.fire.mesh.visible = visible;
    this.smoke.mesh.visible = visible;
  }

  /**
   * Every live particle: position, size and rotation in world units, atlas cell, linear colour and
   * alpha from the same ramps as the billboards, and whether it blends additively.
   */
  forEachParticle(fn: (x: number, y: number, z: number, size: number, rot: number, cell: number, r: number, g: number, b: number, a: number, additive: boolean) => void): void {
    if (!this.fire) return;
    const c = this.rgba;
    for (const [layer, colorOf] of [[this.smoke, smokeColor], [this.fire, fireColor]] as const) {
      for (let k = 0; k < layer.count; k++) {
        const t = layer.age[k] / layer.life[k];
        colorOf(layer.ramp[k], t, layer.alpha[k], c, 0);
        if (c[3] < 0.004) continue;
        const size = layer.size[k * 2] + (layer.size[k * 2 + 1] - layer.size[k * 2]) * t;
        fn(layer.p[k * 3], layer.p[k * 3 + 1], layer.p[k * 3 + 2], size, layer.rot[k * 2], layer.cellIdx[k], c[0], c[1], c[2], c[3], layer.additive);
      }
    }
  }

  /** Changes when the damage on screen changes enough to be worth a new still frame. */
  visualKey(): string {
    let k = '';
    for (const [id, d] of this.damage) {
      const moving = d.fragments.some((f) => f.v.lengthSq() > 0);
      k += `${id}:${Math.round(d.level * 10)}:${Math.round(d.u.uFire.value * 4)}:${+d.decal.visible}${+d.debris.visible}${+d.rubble.visible}${+d.scaffold.visible}${d.shell[0]}${+moving};`;
    }
    return k;
  }

  private emit(v: BuildingView, inc: Incident, dt: number, lod: number): void {
    const p = v.placement;
    const top = p.y + p.height * v.object.scale.y / Math.max(1e-4, p.scale);
    const hw = p.w / 2, hd = p.d / 2;
    const scale = Math.max(0.75, Math.min(1.6, Math.sqrt(p.w * p.d)));
    const R = this.rnd;
    const n = (rate: number) => {
      const x = rate * dt * lod;
      return Math.floor(x) + (R() < x - Math.floor(x) ? 1 : 0);
    };
    const roof = () => [p.cx + (R() - 0.5) * p.w * 0.85, top, p.cz + (R() - 0.5) * p.d * 0.85];
    const wall = () => {
      const side = Math.floor(R() * 4);
      const u = (R() - 0.5) * 0.85;
      const y = p.y + p.height * (0.2 + R() * 0.7);
      if (side === 0) return [p.cx + u * p.w, y, p.cz - hd - 0.03];
      if (side === 1) return [p.cx + hw + 0.03, y, p.cz + u * p.d];
      if (side === 2) return [p.cx + u * p.w, y, p.cz + hd + 0.03];
      return [p.cx - hw - 0.03, y, p.cz + u * p.d];
    };
    const f = inc.fire;
    if (f > 0.02) {
      for (let k = n(36 * f * scale); k > 0; k--) {
        const [x, y, z] = R() < 0.62 ? roof() : wall();
        this.fire.spawn(x, y, z, (R() - 0.5) * 0.15, 0.45 + R() * 0.45, (R() - 0.5) * 0.15, 0.5 + R() * 0.45, 0.2 * scale * (0.7 + f * 0.5), 0.42 * scale * (0.6 + f * 0.6), cell(R() < 0.5 ? 'flame_05' : 'flame_06'), RAMP.flame, 0.9, 0.5);
      }
      for (let k = n(f > 0.3 ? 7 * f * scale : 0); k > 0; k--) {
        const [x, y, z] = roof();
        this.fire.spawn(x, y + 0.05, z, 0, 0.5 + R() * 0.3, 0, 0.55 + R() * 0.3, 0.45 * scale, 0.75 * scale, cell(R() < 0.5 ? 'fire_01' : 'fire_02'), RAMP.puff, 0.8, 0.8);
      }
      for (let k = n(f > 0.3 ? 3 * f : 0); k > 0; k--) {
        this.fire.spawn(p.cx, p.y + p.height * (0.5 + R() * 0.5), p.cz, 0, 0.05, 0, 0.9, 1.1 * scale, 1.5 * scale, cell('circle_05'), RAMP.glow, 0.13 * f, 0);
      }
      for (let k = n(22 * f); k > 0; k--) {
        const [x, y, z] = roof();
        this.fire.spawn(x, y + 0.1, z, (R() - 0.5) * 0.5, 0.7 + R() * 0.8, (R() - 0.5) * 0.5, 1.4 + R() * 1.4, 0.05, 0.03, cell('circle_05'), RAMP.ember, 1, 0.3);
      }
      for (let k = n(2.5 * f); k > 0; k--) {
        const [x, y, z] = R() < 0.5 ? roof() : wall();
        this.fire.spawn(x, y, z, 0, 0.2, 0, 0.18, 0.28, 0.32, cell(R() < 0.5 ? 'spark_01' : 'spark_02'), RAMP.spark, 1, 0);
      }
    }
    const s = inc.smoke;
    if (s > 0.02) {
      const dark = inc.condition === 'burning' || inc.condition === 'burnt';
      for (let k = n((dark ? 16 : 7) * s * scale); k > 0; k--) {
        const [x, y, z] = roof();
        const smokes = ['smoke_01', 'smoke_02', 'smoke_04', 'smoke_07', 'smoke_08'] as const;
        this.smoke.spawn(x, y + 0.15, z, (R() - 0.5) * 0.08, 0.32 + R() * 0.2, (R() - 0.5) * 0.08, 4 + R() * 3, 0.35 * scale, (dark ? 2.4 : 1.3) * scale, cell(smokes[Math.floor(R() * 5)]), dark ? RAMP.smokeDark : RAMP.smokeLight, (dark ? 0.85 : 0.45) * Math.min(1, s * 1.3), 0.15);
      }
    }
  }

  /**
   * Damage stages on the model itself (shader: char, glowing then broken windows, holes,
   * deformation), a CSG shell with bitten-out roof chunks when burnt out, then scaffolding while
   * rebuilding. Plus the scorch decal, debris and rubble on the plot.
   */
  private applyDamage(id: string, v: BuildingView, inc: Incident): void {
    let d = this.damage.get(id);
    const target = inc.condition === 'burnt' ? 1 : Math.min(0.85, inc.char * 1.05);
    const hurt = target > 0.01 || inc.fire > 0.01 || (d !== undefined && d.level > 0.01);
    if (!hurt) {
      if (d) this.restore(id, v, d);
      return;
    }
    if (!d) d = this.createDamage(id, v);
    d.level += (target - d.level) * Math.min(1, this.dt * (target > d.level ? 0.6 : 0.18));
    d.u.uDamage.value = d.level;
    d.u.uFire.value = inc.fire;
    d.u.uTime.value = this.time;
    d.clones.forEach((m, k) => m.color.copy(d!.base[k]).multiplyScalar(1 - 0.25 * d!.level));
    (d.decal.material as THREE.MeshBasicMaterial).opacity = Math.min(0.9, d.level * 1.1);
    d.decal.visible = d.level > 0.03;
    const burnt = inc.condition === 'burnt';
    if (burnt && d.lastCondition !== 'burnt' && d.lastCondition !== '') this.collapse(v, d);
    d.lastCondition = inc.condition;
    if (burnt) d.wasBurnt = true;
    d.debris.visible = d.level > 0.55;
    d.rubble.visible = burnt || (d.wasBurnt && d.level > 0.3);
    // Rebuilding: the shell comes off, scaffolding goes up until the damage has faded.
    d.scaffold.visible = d.wasBurnt && !burnt;
    if (burnt && d.shell === 'none' && this.settings.shells) this.applyShell(id, v, d);
    if (!burnt && d.shell === 'applied') {
      for (const [mesh, geo] of d.geometries) {
        mesh.geometry = geo;
        mesh.material = d.damaged.get(mesh)!;
      }
      d.shell = 'none';
    }
    v.object.position.y = v.placement.y - 0.05 * Math.max(0, d.level - 0.6) / 0.4;
    this.stepFragments(d);
  }

  private dt = 0;

  private applyShell(id: string, v: BuildingView, d: Damage): void {
    d.shell = 'pending';
    const interior = new THREE.MeshStandardMaterial({ color: '#1c1714', roughness: 1, side: THREE.DoubleSide });
    for (const [mesh, geo] of d.geometries) {
      cutGeometry(v.placement.model, geo, hash32(id, 21) % 997)
        .then((cut) => {
          if (d.shell !== 'pending' || !this.damage.has(id)) return;
          mesh.geometry = cut;
          mesh.material = [mesh.material as THREE.Material, interior];
          d.shell = 'applied';
        })
        .catch(() => (d.shell = 'applied'));
    }
  }

  /** The moment a building gives out: fragments drop off the roof and a dust cloud rolls out. */
  private collapse(v: BuildingView, d: Damage): void {
    const p = v.placement;
    const R = this.rnd;
    for (let k = 0; k < 30; k++) {
      const a = R() * Math.PI * 2;
      this.smoke.spawn(p.cx + Math.cos(a) * p.w * 0.4, PLOT_Y + 0.1, p.cz + Math.sin(a) * p.d * 0.4, Math.cos(a) * 0.5, 0.15 + R() * 0.2, Math.sin(a) * 0.5, 2.5 + R() * 1.5, 0.4, 1.4, cell('smoke_07'), RAMP.smokeLight, 0.55, 0.8);
    }
    const mat = new THREE.MeshStandardMaterial({ color: '#2a2420', roughness: 1 });
    for (let k = 0; k < 10; k++) {
      const s = 0.05 + R() * 0.08;
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(s, s * 0.6, s * 1.3), mat);
      mesh.position.set(p.cx + (R() - 0.5) * p.w, p.y + p.height * (0.8 + R() * 0.2), p.cz + (R() - 0.5) * p.d);
      mesh.castShadow = true;
      d.debris.parent?.add(mesh);
      const out = new THREE.Vector3(mesh.position.x - p.cx, 0, mesh.position.z - p.cz).normalize().multiplyScalar(0.4 + R() * 0.5);
      d.fragments.push({ mesh, v: new THREE.Vector3(out.x, 0.6 + R() * 0.6, out.z), spin: new THREE.Vector3(R() * 6, R() * 6, R() * 6) });
    }
  }

  private stepFragments(d: Damage): void {
    for (const f of d.fragments) {
      if (f.mesh.position.y <= PLOT_Y + 0.02 && f.v.y <= 0) continue;
      f.v.y -= 9.8 * 0.35 * this.dt;
      f.mesh.position.addScaledVector(f.v, this.dt);
      f.mesh.rotation.x += f.spin.x * this.dt;
      f.mesh.rotation.y += f.spin.y * this.dt;
      if (f.mesh.position.y < PLOT_Y + 0.02) {
        f.mesh.position.y = PLOT_Y + 0.02;
        f.v.set(0, 0, 0);
      }
    }
  }

  private createDamage(id: string, v: BuildingView): Damage {
    const materials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
    const geometries = new Map<THREE.Mesh, THREE.BufferGeometry>();
    const clones: THREE.MeshStandardMaterial[] = [];
    const damaged = new Map<THREE.Mesh, THREE.MeshStandardMaterial>();
    const base: THREE.Color[] = [];
    let u: DamageUniforms | null = null;
    let depth: THREE.MeshDepthMaterial | null = null;
    v.object.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      materials.set(mesh, mesh.material);
      geometries.set(mesh, mesh.geometry);
      u ??= damageUniforms(mesh.geometry, hash32(id, 6) % 100000);
      depth ??= damageDepthMaterial(u);
      const src = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
      const m = damageMaterial(src, u);
      clones.push(m);
      damaged.set(mesh, m);
      base.push(src.color.clone());
      mesh.material = m;
      mesh.customDepthMaterial = depth;
    });
    const p = v.placement;
    const decalMat = this.decalMat.clone();
    decalMat.map = this.decalMat.map;
    const size = Math.max(p.w, p.d) + 0.9;
    const geo = new THREE.PlaneGeometry(size, size);
    const decal = new THREE.Mesh(geo, decalMat);
    decal.rotation.x = -Math.PI / 2;
    decal.rotation.z = (hash32(id, 4) % 628) / 100;
    decal.position.set(p.cx, PLOT_Y + 0.012, p.cz);
    decal.renderOrder = 5;
    this.group.add(decal);

    const rnd = mulberry32(hash32(id, 8));
    const debris = new THREE.Group();
    const ring = Math.max(p.w, p.d) / 2 + 0.2;
    for (let k = 0; k < 6; k++) {
      const a = rnd() * Math.PI * 2;
      const r = ring + rnd() * 0.25;
      const model = k < 4 ? DEBRIS[Math.floor(rnd() * DEBRIS.length)] : CONSTRUCTION[Math.floor(rnd() * CONSTRUCTION.length)];
      const o = this.lib.get(model).scene.clone(true);
      o.position.set(p.cx + Math.cos(a) * r, PLOT_Y, p.cz + Math.sin(a) * r);
      o.rotation.y = rnd() * Math.PI * 2;
      o.scale.setScalar(model.includes('car-kit') ? 0.3 : 0.9);
      o.traverse((m) => (m.castShadow = true));
      debris.add(o);
    }
    this.group.add(debris);

    // Rubble: instanced charred chunks heaped around the footprint.
    const rubble = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(0.06, 0), new THREE.MeshStandardMaterial({ color: '#3a332e', roughness: 1, flatShading: true }), 26);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler();
    for (let k = 0; k < 26; k++) {
      const side = Math.floor(rnd() * 4);
      const u2 = rnd() - 0.5;
      const out = 0.05 + rnd() * 0.3;
      const x = side < 2 ? p.cx + u2 * p.w : p.cx + (side === 2 ? 1 : -1) * (p.w / 2 + out);
      const z = side < 2 ? p.cz + (side === 0 ? 1 : -1) * (p.d / 2 + out) : p.cz + u2 * p.d;
      const s = 0.6 + rnd() * 1.4;
      m4.compose(new THREE.Vector3(x, PLOT_Y + 0.02 * s, z), q.setFromEuler(e.set(rnd() * 3, rnd() * 3, rnd() * 3)), new THREE.Vector3(s, s * 0.7, s));
      rubble.setMatrixAt(k, m4);
    }
    rubble.castShadow = true;
    rubble.receiveShadow = true;
    rubble.visible = false;
    this.group.add(rubble);

    // Scaffolding for the rebuild: a fence ring and lights around the footprint.
    const scaffold = new THREE.Group();
    const fence = 'kenney-city-kit-roads/construction-fence';
    const hw = p.w / 2 + 0.15, hd = p.d / 2 + 0.15;
    for (const [x, z, ry] of [[p.cx, p.cz - hd, 0], [p.cx, p.cz + hd, 0], [p.cx - hw, p.cz, Math.PI / 2], [p.cx + hw, p.cz, Math.PI / 2]] as const) {
      const o = this.lib.get(fence).scene.clone(true);
      o.position.set(x, PLOT_Y, z);
      o.rotation.y = ry;
      o.scale.set((ry ? p.d : p.w) / 0.9, 1.6, 1);
      scaffold.add(o);
    }
    for (const [x, z] of [[p.cx - hw, p.cz - hd], [p.cx + hw, p.cz + hd]]) {
      const o = this.lib.get('kenney-city-kit-roads/construction-light').scene.clone(true);
      o.position.set(x, PLOT_Y, z);
      scaffold.add(o);
    }
    scaffold.visible = false;
    this.group.add(scaffold);

    const d: Damage = { materials, geometries, damaged, clones, base, u: u!, level: 0, decal, debris, rubble, scaffold, shell: 'none', wasBurnt: false, fragments: [], lastCondition: '' };
    this.damage.set(id, d);
    return d;
  }

  private restore(id: string, v: BuildingView, d: Damage): void {
    for (const [mesh, mat] of d.materials) {
      mesh.material = mat;
      mesh.customDepthMaterial = undefined;
    }
    for (const [mesh, geo] of d.geometries) mesh.geometry = geo;
    for (const m of d.clones) m.dispose();
    d.decal.geometry.dispose();
    (d.decal.material as THREE.Material).dispose();
    for (const o of [d.decal, d.debris, d.rubble, d.scaffold]) o.removeFromParent();
    for (const f of d.fragments) f.mesh.removeFromParent();
    v.object.position.y = v.placement.y;
    this.damage.delete(id);
  }

  hasDamage(id: string): boolean {
    return this.damage.has(id);
  }

  /** Drop damage state of buildings that no longer exist. */
  prune(buildings: Map<string, BuildingView>): void {
    for (const [id, d] of this.damage) {
      const v = buildings.get(id);
      if (!v) {
        for (const o of [d.decal, d.debris, d.rubble, d.scaffold]) o.removeFromParent();
        for (const f of d.fragments) f.mesh.removeFromParent();
        this.damage.delete(id);
      }
    }
  }
}

/** Soot ring: dark centre fading out through blotchy noise (deterministic). */
function scorchTexture(): THREE.Texture {
  const n = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = n;
  const ctx = canvas.getContext('2d')!;
  const g = ctx.createRadialGradient(n / 2, n / 2, n * 0.08, n / 2, n / 2, n / 2);
  g.addColorStop(0, 'rgba(20,16,12,0.95)');
  g.addColorStop(0.55, 'rgba(30,24,18,0.75)');
  g.addColorStop(1, 'rgba(30,24,18,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, n, n);
  const rnd = mulberry32(7);
  for (let k = 0; k < 140; k++) {
    const a = rnd() * Math.PI * 2, r = (0.3 + rnd() * 0.45) * n * 0.5;
    ctx.fillStyle = `rgba(25,20,15,${0.25 + rnd() * 0.4})`;
    ctx.beginPath();
    ctx.arc(n / 2 + Math.cos(a) * r, n / 2 + Math.sin(a) * r, 3 + rnd() * 10, 0, Math.PI * 2);
    ctx.fill();
  }
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function fireColor(ramp: number, t: number, a: number, out: Float32Array, o: number): void {
  const fadeIn = Math.min(1, t * 8);
  let r = 1, g = 1, b = 1, al = a;
  switch (ramp) {
    case RAMP.flame:
      // white-yellow core cooling to orange and deep red
      r = 1.0; g = 0.7 - 0.45 * t; b = 0.22 - 0.2 * t;
      al = a * fadeIn * (1 - t) * (1 - t * 0.3);
      break;
    case RAMP.puff:
      r = 1.0; g = 0.55 - 0.3 * t; b = 0.12;
      al = a * fadeIn * (1 - t) * 0.45;
      break;
    case RAMP.glow:
      r = 1.0; g = 0.45; b = 0.12;
      al = a * Math.sin(Math.PI * t);
      break;
    case RAMP.ember:
      r = 1.0; g = 0.6 - 0.35 * t; b = 0.15;
      al = a * (1 - t) * (0.6 + 0.4 * Math.sin(t * 40 + o));
      break;
    case RAMP.spark:
      r = 1.0; g = 0.85; b = 0.55;
      al = a * (1 - t);
      break;
  }
  out[o] = r * 1.1; out[o + 1] = g * 1.05; out[o + 2] = b; out[o + 3] = Math.max(0, al);
}

function smokeColor(ramp: number, t: number, a: number, out: Float32Array, o: number): void {
  const dark = ramp === RAMP.smokeDark;
  const c = dark ? 0.09 + 0.2 * t : 0.6 + 0.15 * t;
  out[o] = c; out[o + 1] = c * 0.98; out[o + 2] = c * 0.96;
  out[o + 3] = a * Math.min(1, t * 5) * (1 - t) * (1 - t * 0.4);
}
