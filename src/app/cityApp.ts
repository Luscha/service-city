import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { normalizeSeed } from '../layout/lattice';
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
import { fetchAtlas, loadSprites, bracket, type AtlasManifest } from './spriteAtlas';
import { bakeSprites, releaseSprites, type Sprites } from './sprites';
import { compileOverride, compileShadowDepth, compileVisible, gpuSettled, nextFrame, programsSettled, uploadTextures } from './warmup';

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
  /** Seed of the street grid and block patterns (see LayoutOptions.seed). */
  layoutSeed?: number | string;
}

/** User camera moves redraw the still frame at most this often (ms). */
const STILL_CAMERA_MS = 500;
/** Default sprite frame rate in still mode. */
const STILL_FPS = 24;
/** Shadow map size for still frames: one shadow pass per frame, released right after. */
const STILL_SHADOWS: ShadowQuality = 'low';
/** Hours the light may drift before shipped sprites are reloaded for it (a bake waits for a whole hour). */
const ATLAS_STEP = 0.25;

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
    /** 0: nothing drawn yet; 1: frames without shadows or depth pass while their programs compile; 2: full frames. */
    stage: 0 | 1 | 2;
    warming: boolean;
    /** Sprites are being baked or loaded. */
    baking: boolean;
    /** The shipped sprite atlas; undefined while it is asked for, null when there is none that fits (sprites are baked). */
    atlas: AtlasManifest | null | undefined;
    /** Cancels atlas requests on dispose. */
    abort: AbortController;
    /** Camera of the full frame whose depth pass is being read back; the frame is drawn when it is in. */
    pending: THREE.PerspectiveCamera | null;
    /** The shadow map was rendered for the pending frame in a step of its own. */
    shadowFresh: boolean;
    arrived: { cam: THREE.PerspectiveCamera; depth: DepthSnapshot; drawn: boolean } | null;
  } | null = null;
  /**
   * Still-mode counters, for measurements (read them from the panel element's serviceCity). Phases
   * are ms of the first mount: assets (init), layout, models (loading the layout's models), build
   * (terrain and city), compilePlain and compileFull (waiting for the programs of the first frame
   * and of shadows and the depth pass), firstFrame (drawing it), atlasLoad (sprites from the shipped
   * atlas: from asking for it to having them decoded), bake* (sprites baked when there is no atlas:
   * program wait, main-thread rendering, readback wait, main-thread keying and downsampling, longest
   * stretch). `sprites`: where they came from, 'atlas' or 'bake'.
   * `at`: ms after the app was created when the city, the full frame and the sprites appeared.
   * gapMs/gapAt/gaps: longest gap between animation frames since then, when it ended, gaps over 300 ms.
   */
  readonly stillStats = {
    renders: 0,
    renderMs: 0,
    depthMs: 0,
    bakeMs: 0,
    bakes: 0,
    programs: 0,
    phases: { assets: 0, layout: 0, models: 0, build: 0, compilePlain: 0, firstFrame: 0, compileFull: 0, atlasLoad: 0, bakeCompile: 0, bakeRender: 0, bakeRead: 0, bakeCpu: 0, bakeLongest: 0 },
    sprites: '' as '' | 'atlas' | 'bake',
    at: { city: 0, full: 0, sprites: 0 },
    gapMs: 0,
    gapAt: 0,
    gaps: 0,
  };
  private readonly born = performance.now();
  /** When the shipped sprite atlas was asked for, for stillStats.phases.atlasLoad. */
  private atlasAsked = 0;
  private gapRaf = 0;
  private gapPrev = 0;
  /** Depth pass material of still frames, kept so its programs are compiled once. */
  private depthMaterial: THREE.MeshDepthMaterial | null = null;
  /** Stand-in materials whose programs the warm-up compiled ahead of first use. */
  private warmKeep: THREE.Material[] = [];
  /** Target and camera of the shadow-only render: the camera sees nothing, so only the shadow pass draws. */
  private shadowOnly: { target: THREE.WebGLRenderTarget; cam: THREE.PerspectiveCamera } | null = null;
  /** Shadows in still frames, off because their programs cost the Pi seconds of compiling on every page load; takes effect on the next setShadowQuality(). */
  stillShadows = false;
  /** Still mode: minimum seconds between redraws caused by damage and look changes (0: right away). */
  redrawInterval = 2;
  private kit: CharacterKit | null = null;
  /** Render rate cap (in still mode, the sprite rate); 0 renders on every animation frame. */
  maxFps = 0;
  private frameDebt = 0;
  private lastFrame = 0;

  private readonly assetBase: string;
  private layoutSeed: string;

  constructor(private container: HTMLElement, opts: CityAppOptions) {
    this.assetBase = opts.assetBase;
    this.layoutSeed = normalizeSeed(opts.layoutSeed);
    this.lowPower = opts.lowPower ?? false;
    this.still = opts.still ?? false;
    const low = this.lowPower;
    // The still frame is drawn rarely, so it can afford MSAA; the sprite bake renders into its own unsampled targets.
    this.renderer = new THREE.WebGLRenderer({ antialias: !low || this.still, powerPreference: low ? 'low-power' : 'high-performance' });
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
      this.env.setShadowQuality(this.stillShadows ? STILL_SHADOWS : 'off');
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
        stage: 0,
        warming: false,
        baking: false,
        atlas: undefined,
        abort: new AbortController(),
        pending: null,
        shadowFresh: false,
        arrived: null,
      };
      this.cars.group.visible = false;
      this.depthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
      this.watchGaps();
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
    const t0 = performance.now();
    if (this.stillView) this.askAtlas(this.stillView);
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
    this.stillStats.phases.assets = Math.round(performance.now() - t0);
  }

  /**
   * Apply a dataset. With `grow`, the previous layout is kept as the base so nothing that exists
   * moves; without it the city is laid out from scratch (still deterministic).
   */
  setDataset(ds: Dataset, grow: boolean): Promise<string[]> {
    return this.queue(() => this.applyDataset(ds, grow));
  }

  private queue(run: () => Promise<string[]>): Promise<string[]> {
    const p = this.pending.then(run);
    this.pending = p.catch(() => undefined);
    return p;
  }

  private async applyDataset(ds: Dataset, grow: boolean): Promise<string[]> {
    if (this.disposed) return [];
    const t0 = performance.now();
    const layout = createLayout(ds.services, { previous: grow && this.layout ? this.layout : undefined, styles: ds.styles, seed: this.layoutSeed });
    const t1 = performance.now();
    this.states = new Map(ds.services.map((s: Service) => [serviceId(s), healthOf(s)]));
    this.services = new Map(ds.services.map((s) => [serviceId(s), s]));
    const added = await this.city.update(layout, this.states, grow && !!this.layout && !this.still, this.still && !this.layout ? nextFrame : undefined);
    if (this.disposed) return [];
    const ph = this.stillStats.phases;
    if (!this.layout) {
      ph.layout = Math.round(t1 - t0);
      ph.build = Math.round(this.city.buildMs);
      ph.models = Math.round(performance.now() - t1 - this.city.buildMs);
    }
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
  }

  /** A new seed lays the city out afresh; the same seed again changes nothing. */
  setLayoutSeed(seed: number | string | undefined): Promise<string[]> {
    const next = normalizeSeed(seed);
    if (next === this.layoutSeed) return Promise.resolve([]);
    this.layoutSeed = next;
    // The dataset is read when the relayout runs, after any update queued before it.
    return this.queue(async () => (this.dataset ? this.applyDataset(this.dataset, false) : []));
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
      .flatMap((k) => [[k.i0 - 1.5, k.j0 - 1.5], [k.i0 + k.w + 0.5, k.j0 - 1.5], [k.i0 - 1.5, k.j0 + k.d + 0.5], [k.i0 + k.w + 0.5, k.j0 + k.d + 0.5]])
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
    this.gapPrev = 0;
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
    if (s.arrived) this.presentStill();
    else if (due && this.layout) this.renderStill();
    else if ((s.labelClock -= dt) <= 0) this.stillLabels();
    s.overlay.draw(s.cam, this.walkers, this.cars, this.fire);
  }

  private stillLabels(): void {
    const s = this.stillView!;
    s.labelClock = 1;
    this.labels.update(1, s.cam, { layout: this.layout, services: this.services, incidents: this.incidents.incidents, thresholds: this.incidents.thresholds, focus: this.auto.focus });
  }

  /**
   * Asks for a still frame. The first frames have neither shadows nor a depth pass, so the city
   * shows as soon as their few programs are compiled; shadows, the depth pass and the sprites follow
   * once theirs are ready (warmFull, bakeSprites). A full frame renders its shadow map and its
   * half-size depth pass first and is drawn when the depth is read back (fullFrame), so the main
   * thread never waits for the GPU;
   * with `now` (a resized, blank canvas) the frame is drawn at once and the sprites wait for the
   * depth. Shadow map and depth target are released after each frame.
   */
  private renderStill(now = false): void {
    const s = this.stillView!;
    if (!this.layout) return;
    if (s.stage === 0) {
      if (!s.warming) void this.warmPlain(s);
      return;
    }
    s.hour = this.timeOfDay === 'clock' ? localHour() : this.timeOfDay;
    this.ensureSprites(s);
    if (s.pending && !now) return;
    s.arrived = null;
    s.dirty = false;
    s.changed = false;
    this.camera.updateMatrixWorld();
    const cam = this.camera.clone();
    if (s.stage === 1 || !s.overlay.occlusion) {
      s.pending = null;
      this.drawStill(cam, s.stage === 1);
      return;
    }
    if (now) {
      this.drawStill(cam, false);
      s.overlay.depth = null;
    }
    void this.fullFrame(s, cam, now);
  }

  /**
   * The GPU work of a full frame in steps that each get their own frames: the shadow map, then the
   * depth pass and its readback, then (presentStill) the frame itself. A browser that waits for the
   * GPU before its next frame then waits for one step at a time, not for all of them at once.
   */
  private async fullFrame(s: NonNullable<CityApp['stillView']>, cam: THREE.PerspectiveCamera, drawn: boolean): Promise<void> {
    s.pending = cam;
    const live = () => s.pending === cam && this.stillView === s;
    const r = this.renderer;
    if (!drawn && this.env.sun.castShadow) {
      this.shadowPass(s);
      await gpuSettled(r, live);
      if (!live()) return;
    }
    const t0 = performance.now();
    const depth = await this.depthPass(cam).catch(() => null);
    if (!live()) return;
    if (!depth) {
      // No readback: frames go on without occlusion rather than waiting for depth forever.
      s.pending = null;
      s.overlay.occlusion = false;
      s.dirty = true;
      return;
    }
    this.stillStats.depthMs = Math.round(performance.now() - t0);
    s.arrived = { cam, depth, drawn };
  }

  /** Renders only the sun's shadow map, kept for the next drawStill. */
  private shadowPass(s: NonNullable<CityApp['stillView']>): void {
    const r = this.renderer;
    if (!this.shadowOnly) {
      const cam = new THREE.PerspectiveCamera(1, 1, 0.1, 0.2);
      cam.position.set(0, -1e5, 0);
      cam.lookAt(0, -2e5, 0);
      cam.updateMatrixWorld();
      this.shadowOnly = { target: new THREE.WebGLRenderTarget(1, 1), cam };
    }
    const { target, cam } = this.shadowOnly;
    const prevSky = this.env.sky.visible;
    try {
      // The shadow pass picks its programs with the lights of the previous render; set them up as a full frame has them.
      r.compile(new THREE.Object3D(), cam, this.scene);
      this.env.sky.visible = false;
      r.setRenderTarget(target);
      r.shadowMap.needsUpdate = true;
      r.render(this.scene, cam);
    } finally {
      this.env.sky.visible = prevSky;
      r.setRenderTarget(null);
    }
    s.shadowFresh = true;
  }

  /** Draws the frame whose depth came back, and hands the depth to the overlay. */
  private presentStill(): void {
    const s = this.stillView!;
    const a = s.arrived!;
    s.arrived = null;
    s.pending = null;
    if (!a.drawn) this.drawStill(a.cam, false);
    if (s.cam === a.cam) s.overlay.depth = a.depth;
  }

  private drawStill(cam: THREE.PerspectiveCamera, plain: boolean): void {
    const s = this.stillView!;
    const r = this.renderer;
    const sun = this.env.sun;
    const t0 = performance.now();
    const cast = sun.castShadow;
    if (plain) sun.castShadow = false;
    try {
      r.shadowMap.needsUpdate = sun.castShadow && !s.shadowFresh;
      r.render(this.scene, cam);
    } finally {
      sun.castShadow = cast;
    }
    if (sun.shadow.map) {
      sun.shadow.map.dispose();
      sun.shadow.map = null;
    }
    s.shadowFresh = false;
    s.cam = cam;
    s.last = performance.now();
    this.stillLabels();
    const st = this.stillStats;
    st.renders++;
    st.renderMs = Math.round(s.last - t0);
    st.programs = r.info.programs?.length ?? 0;
    if (!st.at.city) {
      st.at.city = Math.round(s.last - this.born);
      st.phases.firstFrame = st.renderMs;
    }
    if (!plain && !st.at.full) st.at.full = Math.round(s.last - this.born);
    if (s.stage === 1 && !s.warming) void this.warmFull(s);
  }

  /** Half-size depth of the scene without the sky (walkers, cars and particles are hidden in still mode), read back asynchronously. */
  private async depthPass(cam: THREE.PerspectiveCamera): Promise<DepthSnapshot> {
    const r = this.renderer;
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    const w = Math.max(1, Math.floor(size.x / 2)), h = Math.max(1, Math.floor(size.y / 2));
    const rt = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, generateMipmaps: false });
    const prevColor = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    const prevSky = this.env.sky.visible;
    try {
      try {
        this.scene.overrideMaterial = this.depthMaterial;
        this.env.sky.visible = false;
        r.setRenderTarget(rt);
        r.setClearColor(0xffffff, 1);
        r.clear();
        r.render(this.scene, cam);
      } finally {
        this.scene.overrideMaterial = null;
        this.env.sky.visible = prevSky;
        r.setRenderTarget(null);
        r.setClearColor(prevColor, prevAlpha);
      }
      const data = new Uint8Array(w * h * 4);
      await r.readRenderTargetPixelsAsync(rt, 0, 0, w, h, data);
      return { data, w, h, near: cam.near, far: cam.far };
    } finally {
      rt.dispose();
    }
  }

  /** Compiles the programs of the first, plain frames without blocking, then lets them draw. */
  private async warmPlain(s: NonNullable<CityApp['stillView']>): Promise<void> {
    s.warming = true;
    const t0 = performance.now();
    const sun = this.env.sun;
    const cast = sun.castShadow;
    sun.castShadow = false;
    try {
      this.camera.updateMatrixWorld();
      compileVisible(this.renderer, this.scene, this.camera);
      uploadTextures(this.renderer, this.scene);
    } finally {
      sun.castShadow = cast;
    }
    await programsSettled(this.renderer, () => this.stillView === s);
    if (this.stillView !== s) return;
    this.stillStats.phases.compilePlain = Math.round(performance.now() - t0);
    s.warming = false;
    s.stage = 1;
    s.dirty = true;
  }

  /**
   * Compiles everything full frames need but plain ones do not: the scene with shadows, the shadow
   * pass, the depth pass, and what fire adds to a building. Full frames start when it is ready.
   */
  private async warmFull(s: NonNullable<CityApp['stillView']>): Promise<void> {
    s.warming = true;
    // Let the first frame reach the screen before the GPU process gets busy compiling.
    await nextFrame();
    await nextFrame();
    if (this.stillView !== s) return;
    const t0 = performance.now();
    const r = this.renderer;
    const tiny = new THREE.WebGLRenderTarget(1, 1);
    const sample = this.fire.warmSample(this.city.buildings.values().next().value?.object);
    const sky = this.env.sky.visible;
    try {
      this.scene.add(sample.group);
      this.camera.updateMatrixWorld();
      compileVisible(r, this.scene, this.camera);
      if (this.env.sun.castShadow) compileShadowDepth(r, this.scene, this.camera, tiny, this.warmKeep);
      this.env.sky.visible = false;
      if (s.overlay.occlusion) compileOverride(r, this.scene, this.camera, this.depthMaterial!, tiny);
    } finally {
      this.env.sky.visible = sky;
      sample.group.removeFromParent();
      for (const g of sample.geometries) g.dispose();
      this.warmKeep.push(...sample.materials);
      tiny.dispose();
    }
    await programsSettled(r, () => this.stillView === s);
    if (this.stillView !== s) return;
    this.stillStats.phases.compileFull = Math.round(performance.now() - t0);
    s.warming = false;
    s.stage = 2;
    s.dirty = true;
  }

  /**
   * Asks for the shipped sprite atlas alongside the other assets; its sheets for the current hour
   * load right away, so they are usually in before the first frame. Sheets rendered with other tone
   * mapping than the renderer's do not fit and are baked instead.
   */
  private askAtlas(s: NonNullable<CityApp['stillView']>): void {
    this.atlasAsked = performance.now();
    fetchAtlas(this.assetBase, s.abort.signal)
      .then(
        (m) => {
          const r = this.renderer;
          if (TONE[m.toneMapping as ToneMap] === r.toneMapping && m.exposure === r.toneMappingExposure) return m;
          console.info(`Service City: shipped sprites are for ${m.toneMapping} at exposure ${m.exposure}; baking them for this tone mapping`);
          return null;
        },
        (e) => {
          if (!s.abort.signal.aborted) console.info('Service City: no shipped sprites, baking them:', e?.message ?? e);
          return null;
        },
      )
      .then((m) => {
        if (this.stillView !== s) return;
        s.atlas = m;
        if (Number.isNaN(s.hour)) s.hour = this.timeOfDay === 'clock' ? localHour() : this.timeOfDay;
        this.ensureSprites(s);
      });
  }

  /**
   * Gets sprites when there are none yet or the light has changed: from the shipped atlas when it
   * fits, else by baking them (once the first frame is up, and again when the light is an hour
   * off). The old sprites show meanwhile.
   */
  private ensureSprites(s: NonNullable<CityApp['stillView']>): void {
    if (s.baking || s.atlas === undefined) return;
    const sp = s.overlay.sprites;
    const atlas = s.atlas;
    if (atlas) {
      const hour = bracket(atlas, s.hour).hour;
      if (sp && Math.abs(sp.hour - hour) < ATLAS_STEP) return;
      s.baking = true;
      loadSprites(this.assetBase, atlas, hour, s.abort.signal).then(
        (loaded) => {
          if (!loaded || this.stillView !== s) {
            if (loaded) releaseSprites(loaded);
            return;
          }
          s.baking = false;
          if (!this.stillStats.at.sprites) this.stillStats.phases.atlasLoad = Math.round(performance.now() - this.atlasAsked);
          this.useSprites(s, loaded, 'atlas');
        },
        (e) => {
          if (this.stillView !== s) return;
          console.warn('Service City: shipped sprites failed to load, baking them', e);
          s.atlas = null;
          s.baking = false;
          this.ensureSprites(s);
        },
      );
      return;
    }
    const kit = this.kit;
    if (!kit || s.stage === 0 || (sp && Math.abs(sp.hour - s.hour) < 1)) return;
    s.baking = true;
    bakeSprites(this.renderer, this.env, s.hour, kit, this.lib, [...DRIVEN_CARS, FIRETRUCK], () => this.stillView === s).then(
      (baked) => {
        if (!baked || this.stillView !== s) return;
        s.baking = false;
        const st = this.stillStats;
        st.bakeMs = Math.round(baked.ms);
        if (!st.bakes && baked.stats) {
          Object.assign(st.phases, {
            bakeCompile: Math.round(baked.stats.compile),
            bakeRender: Math.round(baked.stats.render),
            bakeRead: Math.round(baked.stats.read),
            bakeCpu: Math.round(baked.stats.cpu),
            bakeLongest: Math.round(baked.stats.longest),
          });
        }
        st.bakes++;
        this.useSprites(s, baked, 'bake');
        // The 3D walkers are never drawn in still mode: their buffers go until the next bake.
        for (const p of kit.protos) {
          p.scene.traverse((o) => {
            const m = o as THREE.Mesh;
            if (!m.isMesh) return;
            m.geometry.dispose();
            for (const mat of Array.isArray(m.material) ? m.material : [m.material]) (mat as THREE.MeshStandardMaterial).map?.dispose();
          });
        }
      },
      (e) => {
        // Leaves `baking` set: a bake that failed once is not retried every frame.
        console.error('Service City: sprite bake failed', e);
      },
    );
  }

  private useSprites(s: NonNullable<CityApp['stillView']>, sp: Sprites, from: 'atlas' | 'bake'): void {
    const old = s.overlay.sprites;
    s.overlay.sprites = sp;
    if (old) releaseSprites(old);
    const st = this.stillStats;
    st.sprites = from;
    if (!st.at.sprites) st.at.sprites = Math.round(performance.now() - this.born);
  }

  /** Longest gap between animation frames, for stillStats; pauses while the page is hidden. */
  private watchGaps(): void {
    const st = this.stillStats;
    const f = (now: number) => {
      this.gapRaf = requestAnimationFrame(f);
      if (this.gapPrev && document.visibilityState === 'visible') {
        const g = now - this.gapPrev;
        if (g > st.gapMs) {
          st.gapMs = Math.round(g);
          st.gapAt = Math.round(now - this.born);
        }
        if (g > 300) st.gaps++;
      }
      this.gapPrev = now;
    };
    this.gapRaf = requestAnimationFrame(f);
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
        const i = Math.round(plot.x + fx * (plot.w / 2 + 1) + (fx ? 0 : b.door[0] - plot.x));
        const j = Math.round(plot.z + fz * (plot.d / 2 + 1) + (fz ? 0 : b.door[2] - plot.z));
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
    if (this.stillView && this.layout && !this.disposed) this.renderStill(true);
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
    cancelAnimationFrame(this.gapRaf);
    this.stillView?.abort.abort();
    this.stillView?.overlay.dispose();
    this.stillView = null;
    this.depthMaterial?.dispose();
    this.shadowOnly?.target.dispose();
    this.shadowOnly = null;
    for (const m of this.warmKeep) m.dispose();
    this.warmKeep = [];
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
