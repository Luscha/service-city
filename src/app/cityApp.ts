import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { createLayout } from '../layout/layout';
import type { CityLayout } from '../layout/types';
import { healthOf, serviceId, type BuildingState, type Dataset, type Service } from '../model/types';
import { CarSystem } from '../npc/cars';
import { IncidentTracker, type Incident } from '../model/incidents';
import { FireSystem } from '../world/fire';
import { DIR_VEC, type Dir } from '../layout/types';
import { loadCharacters } from '../npc/characters';
import { WalkerSystem, type Hazard, type WalkerSettings } from '../npc/walkers';
import { AssetLibrary } from '../world/assets';
import { CityView, type BuildingView } from '../world/city';
import { Environment, type ShadowQuality } from '../world/environment';
import type { FireSettings } from '../world/fire';
import { AutoCamera, type AutoCameraSettings } from './autoCamera';
import { Labels, type LabelSettings } from './labels';

export interface CityAppOptions {
  /** URL prefix the asset packs are served under. */
  assetBase: string;
  walkers?: Partial<WalkerSettings>;
  fire?: Partial<FireSettings>;
  autoCamera?: Partial<AutoCameraSettings>;
  labels?: Partial<LabelSettings>;
  pixelRatioCap?: number;
  /**
   * Weak GPUs (Raspberry Pi and the like): no antialiasing, low-power GPU, no shadows, AO, fire
   * lights or CSG shells, and at most 20 frames per second. Fixed for the app's lifetime because
   * antialiasing is a context creation flag.
   */
  lowPower?: boolean;
}

/** Fixed hour, or 'clock' to follow local time. */
export type TimeOfDay = number | 'clock';

const MAX_POLAR = 1.38;

export type ToneMap = 'AgX' | 'ACES' | 'Neutral';
const TONE: Record<ToneMap, THREE.ToneMapping> = { AgX: THREE.AgXToneMapping, ACES: THREE.ACESFilmicToneMapping, Neutral: THREE.NeutralToneMapping };

/**
 * The embeddable city: renderer, scene, camera and simulation bound to one container element.
 * It knows nothing about GUIs or data sources; feed it datasets with setDataset().
 */
export class CityApp {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(32, 1, 0.5, 2000);
  readonly controls: OrbitControls;
  readonly env: Environment;
  readonly lib: AssetLibrary;
  readonly city: CityView;
  readonly cars: CarSystem;
  walkers: WalkerSystem | null = null;
  layout: CityLayout | null = null;
  dataset: Dataset | null = null;
  states = new Map<string, BuildingState>();
  readonly incidents = new IncidentTracker();
  readonly fire: FireSystem;
  private composer: EffectComposer | null = null;
  private gtao: GTAOPass | null = null;
  private clock = new THREE.Timer();
  private raf = 0;
  private resizeObs: ResizeObserver;
  private walkerOpts: Partial<WalkerSettings>;
  private framed = false;
  /** Until the user moves the camera, resizing re-frames the city (panels start at size 0). */
  private userMoved = false;
  private pending: Promise<unknown> = Promise.resolve();
  readonly auto: AutoCamera;
  readonly labels: Labels;
  /** serviceId -> service of the current dataset. */
  services = new Map<string, Service>();
  private intersection: IntersectionObserver;
  private onScreen = true;
  private running = false;
  private disposed = false;
  private timeOfDay: TimeOfDay = 10.5;
  private clockTimer = 0;
  ao = false;
  /** Stand-in buildings and incidents for debug views (e.g. damage stages side by side). */
  debugScene: { buildings: Map<string, BuildingView>; incidents: Map<string, Incident> } | null = null;
  frameMs = 16;
  /** Shadow map refresh rate. The sun's frustum is fixed to the city, so only moving casters need it. */
  shadowHz = 30;
  private shadowClock = 0;
  readonly lowPower: boolean;
  /** Render rate cap; 0 renders on every animation frame. */
  maxFps = 0;
  private frameDebt = 0;
  private lastFrame = 0;

  constructor(private container: HTMLElement, opts: CityAppOptions) {
    this.lowPower = opts.lowPower ?? false;
    const low = this.lowPower;
    this.renderer = new THREE.WebGLRenderer({ antialias: !low, powerPreference: low ? 'low-power' : 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, opts.pixelRatioCap ?? 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = !low;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = 'block';

    this.lib = new AssetLibrary(opts.assetBase, this.renderer.capabilities.getMaxAnisotropy());
    this.env = new Environment(this.scene, this.renderer);
    if (low) {
      this.env.setShadowQuality('off');
      this.maxFps = 20;
    }
    this.city = new CityView(this.lib);
    this.cars = new CarSystem(this.lib);
    this.fire = new FireSystem(this.lib, opts.assetBase, low ? { ...opts.fire, maxLights: 0, shells: false } : opts.fire);
    this.scene.add(this.city.root, this.cars.group, this.fire.group);
    this.walkerOpts = opts.walkers ?? {};

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 2.2;
    this.controls.maxPolarAngle = MAX_POLAR;
    this.controls.minPolarAngle = 0.12;
    this.controls.screenSpacePanning = false;
    this.controls.addEventListener('start', () => (this.userMoved = true));

    this.auto = new AutoCamera(
      {
        layout: () => this.layout,
        incidents: () => this.incidents.incidents,
        groundAt: (x, z) => this.city.terrain?.height(x, z) ?? 0,
        limits: () => ({ minDistance: this.controls.minDistance, maxDistance: this.controls.maxDistance, minPolar: this.controls.minPolarAngle, maxPolar: this.controls.maxPolarAngle }),
      },
      opts.autoCamera,
    );
    this.auto.attach(this.renderer.domElement);
    this.labels = new Labels(container, opts.labels);

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    // Render only while on screen and the tab is visible.
    this.intersection = new IntersectionObserver((entries) => {
      this.onScreen = entries[entries.length - 1].isIntersecting;
      this.syncLoop();
    });
    this.intersection.observe(container);
    document.addEventListener('visibilitychange', this.syncLoop);
  }

  async init(): Promise<void> {
    await this.fire.init();
    const kit = await loadCharacters(this.lib);
    this.walkers = new WalkerSystem(kit, this.walkerOpts);
    this.scene.add(this.walkers.group);
  }

  /**
   * Apply a dataset. With `grow`, the previous layout is kept as the base so nothing that exists
   * moves; without it the city is laid out from scratch (still deterministic).
   */
  setDataset(ds: Dataset, grow: boolean): Promise<string[]> {
    const run = async () => {
      if (this.disposed) return [];
      const layout = createLayout(ds.services, { previous: grow && this.layout ? this.layout : undefined, styles: ds.styles });
      this.states = new Map(ds.services.map((s: Service) => [serviceId(s), healthOf(s)]));
      this.services = new Map(ds.services.map((s) => [serviceId(s), s]));
      const added = await this.city.update(layout, this.states, grow && !!this.layout);
      if (this.disposed) return [];
      this.layout = layout;
      this.dataset = ds;
      this.env.setBounds(layout.bounds);
      this.cars.hotspots = Object.values(layout.buildings).map((b) => {
        const s = ds.services.find((x) => serviceId(x) === b.serviceId);
        return { x: b.cx, z: b.cz, w: Math.log10(1 + (s?.requestRate ?? 1)) };
      });
      await this.cars.setRoads(this.city.roadTiles);
      if (this.walkers) {
        this.walkers.setData(layout, ds.edges);
        if (!grow) this.walkers.prefill();
      }
      if (!grow) this.incidents.settle(ds.services);
      this.fire.prune(this.city.buildings);
      this.controls.maxDistance = Math.max(layout.bounds.maxX - layout.bounds.minX, layout.bounds.maxZ - layout.bounds.minZ) * 2.4;
      if (!this.framed || !grow) this.frame();
      this.framed = true;
      return added;
    };
    const p = this.pending.then(run);
    this.pending = p.catch(() => undefined);
    return p;
  }

  /**
   * Live data refresh. Same services (and tiers and districts): metrics are swapped in place and
   * nothing in the scene is rebuilt. Otherwise the city grows from the current layout, so
   * existing buildings stay where they are.
   */
  update(ds: Dataset): Promise<string[]> {
    const cur = this.dataset;
    const sameShape =
      cur &&
      this.layout &&
      cur.services.length === ds.services.length &&
      ds.services.every((s) => {
        const b = this.layout!.buildings[serviceId(s)];
        return b && b.namespace === s.namespace && b.kind === s.kind && (s.tier === undefined || b.tier === s.tier);
      }) &&
      JSON.stringify(cur.styles ?? {}) === JSON.stringify(ds.styles ?? {});
    if (!sameShape) return this.setDataset(ds, !!this.layout);
    const run = async () => {
      if (this.disposed || !this.layout) return [];
      this.dataset = ds;
      this.services = new Map(ds.services.map((s) => [serviceId(s), s]));
      this.states = new Map(ds.services.map((s) => [serviceId(s), healthOf(s)]));
      for (const [id, v] of this.city.buildings) v.state = this.states.get(id) ?? v.state;
      this.cars.hotspots = Object.values(this.layout.buildings).map((b) => ({ x: b.cx, z: b.cz, w: Math.log10(1 + (this.services.get(b.serviceId)?.requestRate ?? 1)) }));
      this.walkers?.setData(this.layout, ds.edges);
      return [];
    };
    const p = this.pending.then(run);
    this.pending = p.catch(() => undefined);
    return p;
  }

  /** Default 3/4 view: the closest camera distance at which every city corner stays on screen. */
  frame(): void {
    const b = this.layout?.bounds;
    if (!b) return;
    const target = new THREE.Vector3((b.minX + b.maxX) / 2, 0, (b.minZ + b.maxZ) / 2);
    // Corners of the built blocks, not of the bounding box: an L-shaped town fills the view.
    const corners = this.layout!.blocks
      .flatMap((k) => [[k.i0 - 1.5, k.j0 - 1.5], [k.i0 + k.size + 0.5, k.j0 - 1.5], [k.i0 - 1.5, k.j0 + k.size + 0.5], [k.i0 + k.size + 0.5, k.j0 + k.size + 0.5]])
      .flatMap(([x, z]) => [new THREE.Vector3(x, 0, z), new THREE.Vector3(x, 1.5, z)]);
    const az = THREE.MathUtils.degToRad(35), el = THREE.MathUtils.degToRad(31);
    const p = new THREE.Vector3();
    const fov = THREE.MathUtils.degToRad(this.camera.fov);
    const box = () => {
      this.camera.updateMatrixWorld();
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const c of corners) {
        p.copy(c).project(this.camera);
        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      }
      return { x0, x1, y0, y1 };
    };
    let dist = 60;
    for (let pass = 0; pass < 4; pass++) {
      let lo = 2, hi = 600;
      for (let it = 0; it < 30; it++) {
        const d = (lo + hi) / 2;
        this.lookFrom(target, d, az, el);
        const b = box();
        if (Math.max(-b.x0, b.x1) < 0.95 && Math.max(-b.y0, b.y1) < 0.9) hi = d;
        else lo = d;
      }
      dist = hi;
      this.lookFrom(target, dist, az, el);
      // Centre the city's screen box by sliding the target on the ground.
      const b = box();
      const halfH = dist * Math.tan(fov / 2), halfW = halfH * this.camera.aspect;
      const right = new THREE.Vector3(Math.cos(az), 0, -Math.sin(az));
      const away = new THREE.Vector3(-Math.sin(az), 0, -Math.cos(az));
      target.addScaledVector(right, ((b.x0 + b.x1) / 2) * halfW).addScaledVector(away, (((b.y0 + b.y1) / 2) * halfH) / Math.sin(el));
    }
    this.lookFrom(target, dist, az, el);
  }

  lookFrom(target: THREE.Vector3, dist: number, azimuth: number, elevation: number): void {
    this.controls.target.copy(target);
    this.camera.position.set(
      target.x + Math.sin(azimuth) * Math.cos(elevation) * dist,
      target.y + Math.sin(elevation) * dist,
      target.z + Math.cos(azimuth) * Math.cos(elevation) * dist,
    );
    this.camera.lookAt(target);
    this.controls.update();
  }

  setToneMapping(t: ToneMap, exposure: number): void {
    this.renderer.toneMapping = TONE[t];
    this.renderer.toneMappingExposure = exposure;
  }

  setShadowQuality(q: ShadowQuality): void {
    this.env.setShadowQuality(this.lowPower ? 'off' : q);
  }

  setAO(on: boolean): void {
    this.ao = on && !this.lowPower;
    if (this.ao && !this.composer) {
      const size = this.renderer.getSize(new THREE.Vector2());
      this.composer = new EffectComposer(this.renderer);
      this.composer.addPass(new RenderPass(this.scene, this.camera));
      this.gtao = new GTAOPass(this.scene, this.camera, size.x, size.y);
      this.gtao.updateGtaoMaterial({ radius: 0.35, distanceExponent: 1.5, thickness: 1, scale: 1 });
      this.gtao.blendIntensity = 0.8;
      this.composer.addPass(this.gtao);
      this.composer.addPass(new OutputPass());
      this.composer.setSize(size.x, size.y);
    }
  }

  setTimeOfDay(t: TimeOfDay): void {
    this.timeOfDay = t;
    this.env.setHour(t === 'clock' ? localHour() : t);
  }

  start(): void {
    this.running = true;
    this.syncLoop();
  }

  stop(): void {
    this.running = false;
    this.syncLoop();
  }

  /** True while frames are being rendered (started, on screen, tab visible). */
  get rendering(): boolean {
    return this.raf !== 0;
  }

  private syncLoop = (): void => {
    const want = this.running && !this.disposed && this.onScreen && document.visibilityState !== 'hidden';
    if (want && !this.raf) {
      this.clock.update();
      this.lastFrame = performance.now();
      this.frameDebt = 0;
      const loop = (now: number) => {
        this.raf = requestAnimationFrame(loop);
        if (this.maxFps > 0) {
          // Skipped frames leave the clock alone, so the next tick's dt covers them.
          const interval = 1000 / this.maxFps;
          this.frameDebt += now - this.lastFrame;
          this.lastFrame = now;
          // Slack for vsync jitter: three 60 Hz frames make one 20 fps frame, not four.
          if (this.frameDebt < interval - 4) return;
          this.frameDebt = Math.min(Math.max(0, this.frameDebt - interval), interval);
        }
        this.tick();
      };
      this.raf = requestAnimationFrame(loop);
    } else if (!want && this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  };

  tick(): void {
    this.clock.update();
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const t0 = performance.now();
    if (this.auto.update(dt, this.camera, this.controls)) {
      // Let OrbitControls accept the tour's low street angles, so taking over never snaps.
      const off = this.camera.position.clone().sub(this.controls.target);
      this.controls.maxPolarAngle = Math.max(MAX_POLAR, Math.acos(THREE.MathUtils.clamp(off.y / off.length(), -1, 1)) + 0.01);
    } else {
      if (this.controls.maxPolarAngle > MAX_POLAR) this.controls.maxPolarAngle = Math.max(MAX_POLAR, this.controls.maxPolarAngle - dt * 0.25);
      this.controls.update();
      this.clampTarget();
    }
    if (this.timeOfDay === 'clock' && (this.clockTimer -= dt) <= 0) {
      this.clockTimer = 30;
      this.env.setHour(localHour());
    }
    this.city.tick(dt);
    this.cars.update(dt);
    this.updateIncidents(dt);
    this.walkers?.update(dt, this.camera);
    this.fire.update(dt, this.camera, this.debugScene?.buildings ?? this.city.buildings, this.debugScene?.incidents ?? this.incidents.incidents);
    this.shadowClock -= dt;
    if (this.shadowClock <= 0) {
      this.shadowClock += 1 / this.shadowHz;
      if (this.shadowClock < 0) this.shadowClock = 0;
      this.renderer.shadowMap.needsUpdate = true;
    }
    if (this.ao && this.composer) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
    this.labels.update(dt, this.camera, { layout: this.layout, services: this.services, incidents: this.incidents.incidents, thresholds: this.incidents.thresholds, focus: this.auto.focus });
    this.frameMs = this.frameMs * 0.95 + (performance.now() - t0) * 0.05;
  }

  private incidentClock = 0;

  /** Metrics -> conditions; burning buildings become walker hazards and get a fire truck. */
  private updateIncidents(dt: number): void {
    if (!this.dataset || !this.layout) return;
    this.incidents.update(this.dataset.services, dt);
    this.incidentClock -= dt;
    if (this.incidentClock > 0) return;
    this.incidentClock = 0.5;
    const hazards: Hazard[] = [];
    const burning = new Set<string>();
    for (const [id, inc] of this.incidents.incidents) {
      this.city.setUnmonitored(id, inc.condition === 'unmonitored');
      this.city.setDark(id, inc.condition === 'dark' && !this.fire.hasDamage(id));
      const b = this.layout.buildings[id];
      if (!b || inc.condition !== 'burning') continue;
      burning.add(id);
      hazards.push({ x: b.cx, z: b.cz, r: Math.max(b.w, b.d) / 2 + 0.3, door: this.layout.nav.doors[id] });
      if (this.cars.truckIds().length < 3 || this.cars.truckIds().includes(id)) {
        const [fx, fz] = DIR_VEC[b.facing];
        const plot = this.layout.plots.find((p) => p.id === b.plotId)!;
        // The street tile just outside the sidewalk in front of the building.
        const i = Math.round(plot.x + fx * 2 + (fx ? 0 : b.door[0] - plot.x));
        const j = Math.round(plot.z + fz * 2 + (fz ? 0 : b.door[2] - plot.z));
        for (const off of [0, 1, -1]) {
          if (this.cars.dispatch(id, i + (fx ? 0 : off), j + (fz ? 0 : off), ((b.facing + 2) % 4) as Dir)) break;
        }
      }
    }
    for (const id of this.cars.truckIds()) if (!burning.has(id)) this.cars.recall(id);
    this.walkers?.setHazards(hazards);
  }

  /** Change a service's live metrics (incident controls); the city reacts without a relayout. */
  setMetrics(id: string, patch: Partial<Pick<Service, 'errorRate' | 'p95ms' | 'requestRate' | 'silent' | 'unmonitored'>>): void {
    const s = this.dataset?.services.find((x) => serviceId(x) === id);
    if (!s) return;
    Object.assign(s, patch);
    this.states.set(id, healthOf(s));
  }

  private clampTarget(): void {
    const b = this.layout?.bounds;
    if (!b) return;
    const t = this.controls.target;
    const cx = THREE.MathUtils.clamp(t.x, b.minX - 4, b.maxX + 4);
    const cz = THREE.MathUtils.clamp(t.z, b.minZ - 4, b.maxZ + 4);
    const cy = THREE.MathUtils.clamp(t.y, 0, 3);
    if (cx !== t.x || cz !== t.z || cy !== t.y) {
      const d = new THREE.Vector3(cx - t.x, cy - t.y, cz - t.z);
      t.add(d);
      this.camera.position.add(d);
    }
  }

  resize(): void {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.composer?.setSize(w, h);
    if (!this.userMoved && this.layout && !this.auto?.active) this.frame();
  }

  /** Building under a canvas-relative pointer position (NDC), for tooltips/drill-down. */
  pick(ndc: THREE.Vector2): string | null {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const objs = [...this.city.buildings.values()].map((b) => b.object);
    const hit = ray.intersectObjects(objs, true)[0];
    return (hit?.object.userData.serviceId as string | undefined) ?? null;
  }

  /** Building under a client (page) position, or null. */
  pickAt(clientX: number, clientY: number): string | null {
    const r = this.renderer.domElement.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return this.pick(new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1));
  }

  /** Releases everything: GPU resources, observers, listeners, the canvas and the WebGL context. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.syncLoop();
    this.resizeObs.disconnect();
    this.intersection.disconnect();
    document.removeEventListener('visibilitychange', this.syncLoop);
    this.auto.detach();
    this.labels.dispose();
    this.controls.dispose();
    this.city.dispose();
    disposeTree(this.scene);
    this.lib.dispose();
    this.composer?.dispose();
    this.gtao?.dispose();
    this.env.sun.shadow.map?.dispose();
    this.renderer.renderLists.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
    this.walkers = null;
    this.layout = null;
    this.dataset = null;
  }
}

function localHour(): number {
  const d = new Date();
  return d.getHours() + d.getMinutes() / 60;
}

/** Dispose every geometry, material and texture reachable from a scene graph (each once). */
function disposeTree(root: THREE.Object3D): void {
  const geos = new Set<THREE.BufferGeometry>();
  const mats = new Set<THREE.Material>();
  const texs = new Set<THREE.Texture>();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.geometry) geos.add(m.geometry);
    if ((m as unknown as THREE.InstancedMesh).isInstancedMesh) (m as unknown as THREE.InstancedMesh).dispose();
    const list = m.material ? (Array.isArray(m.material) ? m.material : [m.material]) : [];
    for (const mat of list) mats.add(mat);
    if (m.customDepthMaterial) mats.add(m.customDepthMaterial);
  });
  for (const mat of mats) {
    for (const v of Object.values(mat)) if ((v as THREE.Texture)?.isTexture) texs.add(v as THREE.Texture);
    const u = (mat as THREE.ShaderMaterial).uniforms;
    if (u) for (const x of Object.values(u)) if ((x.value as THREE.Texture)?.isTexture) texs.add(x.value as THREE.Texture);
    mat.dispose();
  }
  for (const g of geos) g.dispose();
  for (const t of texs) t.dispose();
  root.clear();
}
