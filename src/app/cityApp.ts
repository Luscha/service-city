import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { createLayout } from '../layout/layout';
import type { CityLayout } from '../layout/types';
import { healthOf, serviceId, type BuildingState, type Dataset, type Service } from '../model/types';
import { CarSystem, DRIVEN_CARS, FIRETRUCK } from '../npc/cars';
import { IncidentTracker, type Incident } from '../model/incidents';
import { FireSystem } from '../world/fire';
import { DIR_VEC, type Dir } from '../layout/types';
import { loadCharacters, type CharacterKit } from '../npc/characters';
import { WalkerSystem, type Hazard, type WalkerSettings } from '../npc/walkers';
import { AssetLibrary } from '../world/assets';
import { CityView, type BuildingView } from '../world/city';
import { Environment, type ShadowQuality } from '../world/environment';
import type { FireSettings } from '../world/fire';
import { AutoCamera, type AutoCameraSettings } from './autoCamera';
import { Labels, type LabelSettings } from './labels';
import { StillOverlay, type DepthSnapshot } from './overlay';
import { bakeSprites } from './sprites';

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
  /**
   * Still city: the 3D scene is drawn only when something in it changes (data, damage, camera,
   * size, light) and walkers, cars, smoke and fire move as sprites on a 2D canvas above it. The
   * auto camera cuts between views instead of flying. For GPUs that cannot redraw the scene
   * every frame. Fixed for the app's lifetime.
   */
  still?: boolean;
}

/** User camera moves redraw the still frame at most this often (ms). */
const STILL_CAMERA_MS = 500;
/** Default sprite frame rate in still mode. */
const STILL_FPS = 24;
/** Shadow map size for still frames: one shadow pass per frame, released right after. */
const STILL_SHADOWS: ShadowQuality = 'low';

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
  readonly still: boolean;
  /** Still mode: overlay, the camera of the frame on screen, and what triggered redraws. */
  private stillView: {
    overlay: StillOverlay;
    cam: THREE.PerspectiveCamera;
    dirty: boolean;
    changed: boolean;
    key: string;
    keyClock: number;
    labelClock: number;
    hour: number;
    last: number;
  } | null = null;
  /** Still-mode counters, for measurements. */
  readonly stillStats = { renders: 0, renderMs: 0, depthMs: 0, bakeMs: 0, bakes: 0 };
  /** Shadows in still frames; takes effect on the next setShadowQuality(). */
  stillShadows = true;
  /** Still mode: minimum seconds between redraws caused by damage and look changes (0: right away). */
  redrawInterval = 2;
  private kit: CharacterKit | null = null;
  /** Render rate cap (in still mode, the sprite rate); 0 renders on every animation frame. */
  maxFps = 0;
  private frameDebt = 0;
  private lastFrame = 0;

  constructor(private container: HTMLElement, opts: CityAppOptions) {
    this.lowPower = opts.lowPower ?? false;
    this.still = opts.still ?? false;
    const low = this.lowPower;
    // Sprites are keyed out of an aliased render, so still mode has no antialiasing either.
    this.renderer = new THREE.WebGLRenderer({ antialias: !low && !this.still, powerPreference: low ? 'low-power' : 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, opts.pixelRatioCap ?? 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.shadowMap.enabled = !low;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = false;
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = 'block';

    this.lib = new AssetLibrary(opts.assetBase, this.renderer.capabilities.getMaxAnisotropy(), low || this.still);
    this.env = new Environment(this.scene, this.renderer);
    if (low) {
      this.env.setShadowQuality('off');
      this.maxFps = 20;
    }
    if (this.still) {
      this.env.setShadowQuality(STILL_SHADOWS);
      this.maxFps = STILL_FPS;
    }
    this.city = new CityView(this.lib);
    this.cars = new CarSystem(this.lib);
    this.fire = new FireSystem(this.lib, opts.assetBase, low ? { ...opts.fire, maxLights: 0, shells: false } : opts.fire);
    this.scene.add(this.city.root, this.cars.group, this.fire.group);
    this.walkerOpts = this.still ? { ...opts.walkers, animate: false, shadows: false } : opts.walkers ?? {};

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = !this.still;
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
      this.still ? { ...opts.autoCamera, cuts: true } : opts.autoCamera,
    );
    this.auto.attach(this.renderer.domElement);
    this.labels = new Labels(container, opts.labels);
    if (this.still) {
      this.stillView = {
        overlay: new StillOverlay(container, this.renderer.domElement),
        cam: this.camera.clone(),
        dirty: true,
        changed: false,
        key: '',
        keyClock: 0,
        labelClock: 0,
        hour: NaN,
        last: -Infinity,
      };
      this.cars.group.visible = false;
    }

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
    this.kit = kit;
    this.walkers = new WalkerSystem(kit, this.walkerOpts);
    this.scene.add(this.walkers.group);
    if (this.still) {
      this.walkers.group.visible = false;
      this.fire.setParticleMeshes(false);
      await this.lib.loadAll([...DRIVEN_CARS, FIRETRUCK]);
    }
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
      const added = await this.city.update(layout, this.states, grow && !!this.layout && !this.still);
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
      this.invalidate();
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
      this.invalidate();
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

  /** Still mode: redraw the 3D frame on the next tick. */
  invalidate(): void {
    if (this.stillView) this.stillView.dirty = true;
  }

  setToneMapping(t: ToneMap, exposure: number): void {
    this.renderer.toneMapping = TONE[t];
    this.renderer.toneMappingExposure = exposure;
    this.invalidate();
  }

  setShadowQuality(q: ShadowQuality): void {
    this.env.setShadowQuality(this.still ? (this.stillShadows ? STILL_SHADOWS : 'off') : this.lowPower ? 'off' : q);
    this.invalidate();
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
    this.invalidate();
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
      this.invalidate();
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
    const view = this.stillView?.cam ?? this.camera;
    this.city.tick(dt);
    this.cars.update(dt);
    this.updateIncidents(dt);
    this.walkers?.update(dt, view);
    this.fire.update(dt, view, this.debugScene?.buildings ?? this.city.buildings, this.debugScene?.incidents ?? this.incidents.incidents);
    if (this.stillView) {
      this.stillTick(dt);
      this.frameMs = this.frameMs * 0.95 + (performance.now() - t0) * 0.05;
      return;
    }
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

  /** Still mode, once per sprite frame: redraw the 3D frame if something asks for it, then the sprites. */
  private stillTick(dt: number): void {
    const s = this.stillView!;
    const now = performance.now();
    if ((s.keyClock -= dt) <= 0) {
      s.keyClock = Math.min(0.5, this.redrawInterval);
      const key = `${this.city.visualKey()}|${this.fire.visualKey()}`;
      if (key !== s.key) {
        s.key = key;
        s.changed = true;
      }
      if (this.timeOfDay === 'clock' && Math.abs(localHour() - s.hour) >= 1 / 30) s.dirty = true;
    }
    this.camera.updateMatrixWorld();
    const moved = !this.camera.matrixWorld.equals(s.cam.matrixWorld) || !this.camera.projectionMatrix.equals(s.cam.projectionMatrix);
    const due = s.dirty || (moved && (this.auto.active || now - s.last >= STILL_CAMERA_MS)) || (s.changed && now - s.last >= this.redrawInterval * 1000);
    if (due && this.layout) this.renderStill();
    else if ((s.labelClock -= dt) <= 0) this.stillLabels();
    s.overlay.draw(s.cam, this.walkers, this.cars, this.fire);
  }

  private stillLabels(): void {
    const s = this.stillView!;
    s.labelClock = 1;
    this.labels.update(1, s.cam, { layout: this.layout, services: this.services, incidents: this.incidents.incidents, thresholds: this.incidents.thresholds, focus: this.auto.focus });
  }

  /**
   * One still frame: sprites (re)baked when the light has changed, the scene with a one-off shadow
   * map, then a half-size depth pass read back for sprite occlusion. Nothing of either pass stays
   * on the GPU.
   */
  private renderStill(): void {
    const s = this.stillView!;
    const r = this.renderer;
    const t0 = performance.now();
    s.hour = this.timeOfDay === 'clock' ? localHour() : this.timeOfDay;
    const sp = s.overlay.sprites;
    if (this.kit && (!sp || Math.abs(sp.hour - s.hour) >= 1)) {
      s.overlay.sprites = bakeSprites(r, this.env, s.hour, this.kit, this.lib, [...DRIVEN_CARS, FIRETRUCK]);
      this.stillStats.bakeMs = s.overlay.sprites.ms;
      this.stillStats.bakes++;
      // The 3D walkers are never drawn in still mode: their buffers go until the next bake.
      for (const p of this.kit.protos) {
        p.scene.traverse((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh) return;
          m.geometry.dispose();
          for (const mat of Array.isArray(m.material) ? m.material : [m.material]) (mat as THREE.MeshStandardMaterial).map?.dispose();
        });
      }
      this.sizeRenderer();
    }
    r.shadowMap.needsUpdate = this.env.sun.castShadow;
    r.render(this.scene, this.camera);
    const t1 = performance.now();
    s.overlay.depth = s.overlay.occlusion ? this.depthSnapshot() : null;
    if (this.env.sun.shadow.map) {
      this.env.sun.shadow.map.dispose();
      this.env.sun.shadow.map = null;
    }
    this.camera.updateMatrixWorld();
    s.cam.copy(this.camera);
    s.cam.matrixWorldInverse.copy(this.camera.matrixWorldInverse);
    s.cam.projectionMatrixInverse.copy(this.camera.projectionMatrixInverse);
    s.dirty = false;
    s.changed = false;
    s.last = performance.now();
    this.stillLabels();
    this.stillStats.renders++;
    this.stillStats.renderMs = t1 - t0;
    this.stillStats.depthMs = s.last - t1;
  }

  /** Half-size depth of the scene without the sky (walkers, cars and particles are hidden in still mode). */
  private depthSnapshot(): DepthSnapshot {
    const r = this.renderer;
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    const w = Math.max(1, Math.floor(size.x / 2)), h = Math.max(1, Math.floor(size.y / 2));
    const rt = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, generateMipmaps: false });
    const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
    const prevColor = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    const prevSky = this.env.sky.visible;
    try {
      this.scene.overrideMaterial = mat;
      this.env.sky.visible = false;
      r.setRenderTarget(rt);
      r.setClearColor(0xffffff, 1);
      r.clear();
      r.render(this.scene, this.camera);
      const data = new Uint8Array(w * h * 4);
      r.readRenderTargetPixels(rt, 0, 0, w, h, data);
      return { data, w, h, near: this.camera.near, far: this.camera.far };
    } finally {
      this.scene.overrideMaterial = null;
      this.env.sky.visible = prevSky;
      r.setRenderTarget(null);
      r.setClearColor(prevColor, prevAlpha);
      rt.dispose();
      mat.dispose();
    }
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
    const { w, h } = this.sizeRenderer();
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.composer?.setSize(w, h);
    if (!this.userMoved && this.layout && !this.auto?.active) this.frame();
    // A resized canvas is blank: redraw now rather than show an empty frame until the next tick.
    if (this.stillView && this.layout && !this.disposed) this.renderStill();
  }

  private sizeRenderer(): { w: number; h: number } {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h);
    if (this.stillView) {
      const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
      this.stillView.overlay.resize(size.x, size.y);
    }
    return { w, h };
  }

  /** Building under a canvas-relative pointer position (NDC), for tooltips/drill-down. */
  pick(ndc: THREE.Vector2): string | null {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.stillView?.cam ?? this.camera);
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
    this.stillView?.overlay.dispose();
    this.stillView = null;
    this.kit = null;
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
