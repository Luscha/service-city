import * as THREE from 'three';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import { CAR_SCALE } from '../layout/decor';
import { CHARACTER_SCALE, type CharacterKit } from '../npc/characters';
import type { WalkerPoseKind } from '../npc/walkers';
import type { AssetLibrary } from '../world/assets';
import type { Environment } from '../world/environment';
import { gpuSettled, nextFrame, programsSettled } from './warmup';

/** Camera elevation the sprites are drawn for; the default view and most auto-camera shots sit near it. */
export const SPRITE_ELEVATION = THREE.MathUtils.degToRad(32);
export const WALKER_DIRS = 8;
export const CAR_DIRS = 16;
/** Walk cycle frames; sprinting reuses them at the sprint stride. */
export const WALK_FRAMES = 4;
/** Poses per walker direction: the walk frames, idle and sitting. */
export const FRAMES = WALK_FRAMES + 2;
/** Cell widths of the sheets, in sheet pixels. */
export const WALKER_CELL_W = 40;
export const CAR_CELL_W = 72;
const SUPERSAMPLE = 2;
/** Side of the offscreen pages the cells are rendered on (capped by the GPU's limits). */
const PAGE_MAX = 2048;
/** Background the cells are rendered on, keyed out afterwards (the WebGL canvas has no alpha). */
const KEY = [255, 0, 255] as const;

/**
 * Pre-rendered views of a set of models in a fixed grid of cells. A cell shows its model from
 * SPRITE_ELEVATION, with the model's origin at (ax, ay) and `worldH` world units across its height.
 */
export interface SpriteSheet {
  image: HTMLCanvasElement | ImageBitmap;
  cellW: number;
  cellH: number;
  cols: number;
  ax: number;
  ay: number;
  worldH: number;
  dirs: number;
}

export interface Sprites {
  walkers: SpriteSheet;
  cars: SpriteSheet;
  carIndex: Map<string, number>;
  /** Hour of the light the sheets were rendered in. */
  hour: number;
  ms: number;
  /** Null for sheets loaded from the shipped atlas. */
  stats: BakeStats | null;
}

export function cellRect(s: SpriteSheet, k: number): [number, number] {
  return [(k % s.cols) * s.cellW, Math.floor(k / s.cols) * s.cellH];
}

/** Direction cell for a model heading `yaw` seen from a camera at azimuth `viewAz` around it. */
export function dirIndex(yaw: number, viewAz: number, dirs: number): number {
  const step = (Math.PI * 2) / dirs;
  return ((Math.round((yaw - viewAz) / step) % dirs) + dirs) % dirs;
}

export function walkerCell(variant: number, kind: WalkerPoseKind, phase: number, dir: number): number {
  const frame = kind === 'idle' ? WALK_FRAMES : kind === 'sit' ? WALK_FRAMES + 1 : Math.floor(phase * WALK_FRAMES) % WALK_FRAMES;
  return (variant * FRAMES + frame) * WALKER_DIRS + dir;
}

/** Where a bake spends its time, ms. Render and CPU are main-thread work; read is the wait for the GPU and the readback. */
export interface BakeStats {
  compile: number;
  render: number;
  read: number;
  cpu: number;
  /** Longest single stretch of main-thread work. */
  longest: number;
  pages: number;
}

/** Main-thread work per slice before the bake lets a frame through. */
const SLICE_MS = 8;

/**
 * Renders every walker variant (walk frames, idle, sitting) and every car model in all directions,
 * lit like the city at the given hour, into two canvases. Cells are tiled on a few large offscreen
 * pages that are read back asynchronously once each; the work is cut into slices of a few
 * milliseconds with a frame in between, so the page keeps animating. Leaves the renderer's state
 * as it found it. Resolves to null when `alive` turns false.
 */
export async function bakeSprites(renderer: THREE.WebGLRenderer, env: Environment, hour: number, kit: CharacterKit, lib: AssetLibrary, cars: string[], alive: () => boolean): Promise<Sprites | null> {
  const t0 = performance.now();
  const stats: BakeStats = { compile: 0, render: 0, read: 0, cpu: 0, longest: 0, pages: 0 };
  const slice = <T>(kind: 'compile' | 'render' | 'cpu', fn: () => T): T => {
    const t = performance.now();
    try {
      return fn();
    } finally {
      const ms = performance.now() - t;
      stats[kind] += ms;
      stats.longest = Math.max(stats.longest, ms);
    }
  };
  const scene = new THREE.Scene();
  const hemi = new THREE.HemisphereLight(env.hemi.color, env.hemi.groundColor, env.hemi.intensity);
  const sun = new THREE.DirectionalLight(env.sun.color, Math.max(env.sun.intensity, 0.4));
  sun.position.set(-4, 9, 6);
  scene.add(hemi, sun);

  const rig = (proto: THREE.Object3D, scale: number) => {
    const box = new THREE.Box3().setFromObject(proto);
    const h = box.max.y * scale;
    const r = Math.max(-box.min.x, box.max.x, -box.min.z, box.max.z) * scale;
    return { h, r };
  };
  const { walkers, carCam } = slice('cpu', () => {
    const walkerBox = posedBounds(kit);
    const carBox = cars.map((id) => rig(lib.get(id).scene, CAR_SCALE)).reduce((a, b) => ({ h: Math.max(a.h, b.h), r: Math.max(a.r, b.r) }));
    return { walkers: sheetCamera(walkerBox.h, walkerBox.r, WALKER_CELL_W), carCam: sheetCamera(carBox.h, carBox.r * 1.05, CAR_CELL_W) };
  });
  const walkerSheet = newSheet(walkers, kit.protos.length * FRAMES * WALKER_DIRS, WALKER_DIRS);
  const carSheet = newSheet(carCam, cars.length * CAR_DIRS, CAR_DIRS);

  const gl = renderer.getContext();
  const side = Math.min(PAGE_MAX, renderer.capabilities.maxTextureSize, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number);
  const page = new THREE.WebGLRenderTarget(side, side, { depthBuffer: true, generateMipmaps: false });
  // An XR target gets the renderer's tone mapping and output colour space in the shaders, like the
  // canvas the city is drawn on; RGBA8 storage keeps the GPU from encoding sRGB a second time.
  (page as THREE.WebGLRenderTarget & { isXRRenderTarget: boolean }).isXRRenderTarget = true;
  page.texture.colorSpace = THREE.SRGBColorSpace;
  page.texture.internalFormat = 'RGBA8';

  const held: { current: Held | null } = { current: null };
  const release = () => {
    held.current?.dispose();
    held.current = null;
  };
  /** Runs `fn` with the renderer drawing into the page on the key colour, then puts its state back. */
  const onPage = (fn: () => void) => {
    const prev = { target: renderer.getRenderTarget(), color: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha(), autoClear: renderer.autoClear };
    renderer.setClearColor(new THREE.Color(KEY[0] / 255, KEY[1] / 255, KEY[2] / 255), 1);
    renderer.autoClear = false;
    try {
      fn();
    } finally {
      renderer.setRenderTarget(prev.target);
      renderer.setClearColor(prev.color, prev.alpha);
      renderer.autoClear = prev.autoClear;
    }
  };
  const live = () => alive() && !gl.isContextLost();
  try {
    const tc = performance.now();
    slice('compile', () =>
      onPage(() => {
        renderer.setRenderTarget(page);
        for (const p of kit.protos) renderer.compile(p.scene, walkers.cam, scene);
        for (const id of cars) renderer.compile(lib.get(id).scene, carCam.cam, scene);
      }),
    );
    await programsSettled(renderer, live);
    stats.compile = performance.now() - tc;
    if (!live()) return null;

    const useWalker = (k: number) => {
      const per = FRAMES * WALKER_DIRS;
      const v = Math.floor(k / per);
      if (!held.current || held.current.obj.userData.bakeVariant !== v) {
        release();
        const w = walkerRig(kit, v);
        w.obj.userData.bakeVariant = v;
        scene.add(w.obj);
        held.current = w;
      }
      poseWalker(kit, held.current.mixer!, Math.floor((k % per) / WALKER_DIRS));
      held.current.obj.rotation.y = ((k % WALKER_DIRS) * Math.PI * 2) / WALKER_DIRS;
    };
    const useCar = (k: number) => {
      const m = Math.floor(k / CAR_DIRS);
      if (!held.current || held.current.obj.userData.bakeModel !== m) {
        release();
        const obj = lib.get(cars[m]).scene.clone(true);
        obj.scale.setScalar(CAR_SCALE);
        obj.userData.bakeModel = m;
        scene.add(obj);
        held.current = { obj, mixer: null, dispose: () => obj.removeFromParent() };
      }
      held.current.obj.rotation.y = ((k % CAR_DIRS) * Math.PI * 2) / CAR_DIRS;
    };
    const sheets: [SpriteSheet & { image: HTMLCanvasElement }, THREE.Camera, number, (k: number) => void][] = [
      [walkerSheet, walkers.cam, kit.protos.length * FRAMES * WALKER_DIRS, useWalker],
      [carSheet, carCam.cam, cars.length * CAR_DIRS, useCar],
    ];
    for (const [sheet, cam, count, pose] of sheets) {
      if (!(await bakeSheet(renderer, scene, cam, sheet, count, pose, page, onPage, slice, stats, live))) return null;
      release();
    }
  } finally {
    release();
    page.dispose();
    hemi.dispose();
    sun.dispose();
  }
  return { walkers: walkerSheet, cars: carSheet, carIndex: new Map(cars.map((id, k) => [id, k])), hour, ms: performance.now() - t0, stats };
}

function walkerRig(kit: CharacterKit, variant: number): Held {
  const obj = SkeletonUtils.clone(kit.protos[variant].scene);
  obj.scale.setScalar(CHARACTER_SCALE);
  const mixer = new THREE.AnimationMixer(obj);
  return {
    obj,
    mixer,
    dispose: () => {
      mixer.stopAllAction();
      obj.removeFromParent();
      obj.traverse((o) => (o as THREE.SkinnedMesh).isSkinnedMesh && (o as THREE.SkinnedMesh).skeleton.dispose());
    },
  };
}

/** Walk frames, then idle, then the end of the sit clip. */
function poseWalker(kit: CharacterKit, mixer: THREE.AnimationMixer, frame: number): void {
  mixer.stopAllAction();
  const clip = frame < WALK_FRAMES ? kit.walk : frame === WALK_FRAMES ? kit.idle : kit.sit;
  const action = mixer.clipAction(clip);
  action.reset().play();
  if (clip === kit.sit) {
    action.setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
  }
  mixer.setTime(frame < WALK_FRAMES ? (frame / WALK_FRAMES) * clip.duration : clip === kit.sit ? clip.duration - 1e-3 : 0);
}

/** Height and ground radius of the first character over every baked pose, from its skinned vertices. */
function posedBounds(kit: CharacterKit): { h: number; r: number } {
  const w = walkerRig(kit, 0);
  const v = new THREE.Vector3();
  let h = 0, r = 0;
  for (let f = 0; f < FRAMES; f++) {
    poseWalker(kit, w.mixer!, f);
    w.obj.updateMatrixWorld(true);
    w.obj.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (!m.isSkinnedMesh) return;
      m.skeleton.update();
      const n = m.geometry.getAttribute('position').count;
      for (let i = 0; i < n; i++) {
        m.getVertexPosition(i, v).applyMatrix4(m.matrixWorld);
        h = Math.max(h, v.y);
        r = Math.max(r, Math.abs(v.x), Math.abs(v.z));
      }
    });
  }
  w.dispose();
  return { h, r: r * 1.05 };
}

interface Held {
  obj: THREE.Object3D;
  mixer: THREE.AnimationMixer | null;
  dispose: () => void;
}

interface SheetCamera {
  cam: THREE.OrthographicCamera;
  cellW: number;
  cellH: number;
  ax: number;
  ay: number;
  worldH: number;
}

/** An orthographic camera at SPRITE_ELEVATION framing a model of height h and ground radius r. */
function sheetCamera(h: number, r: number, cellW: number): SheetCamera {
  const el = SPRITE_ELEVATION;
  const top = h * Math.cos(el) + r * Math.sin(el);
  const bottom = r * Math.sin(el);
  const hh = ((top + bottom) / 2) * 1.12;
  const hw = r * 1.12;
  const cam = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 0.01, 100);
  const dir = new THREE.Vector3(0, Math.sin(el), Math.cos(el));
  // Aim at the middle of the model's screen extent so the frame hugs it.
  const mid = new THREE.Vector3(0, ((top - bottom) / 2) * Math.cos(el), -((top - bottom) / 2) * Math.sin(el));
  cam.position.copy(mid).addScaledVector(dir, 20);
  cam.lookAt(mid);
  cam.updateMatrixWorld();
  const cellH = Math.round((cellW * hh) / hw);
  const o = new THREE.Vector3(0, 0, 0).project(cam);
  return { cam, cellW, cellH, ax: (o.x * 0.5 + 0.5) * cellW, ay: (0.5 - o.y * 0.5) * cellH, worldH: hh * 2 };
}

/** Closes sheet images that hold decoded pixels outside the garbage collector's reach. */
export function releaseSprites(sp: Sprites): void {
  for (const s of [sp.walkers, sp.cars]) if (typeof ImageBitmap !== 'undefined' && s.image instanceof ImageBitmap) s.image.close();
}

function newSheet(c: SheetCamera, count: number, dirs: number): SpriteSheet & { image: HTMLCanvasElement } {
  const cols = Math.max(1, Math.ceil(Math.sqrt((count * c.cellH) / c.cellW)));
  const image = document.createElement('canvas');
  image.width = cols * c.cellW;
  image.height = Math.ceil(count / cols) * c.cellH;
  return { image, cellW: c.cellW, cellH: c.cellH, cols, ax: c.ax, ay: c.ay, worldH: c.worldH, dirs };
}

/**
 * Renders the sheet's cells page by page, a slice of cells per frame, reads each page back once
 * without blocking, then keys and downsamples it into the sheet in slices. False when cancelled.
 */
async function bakeSheet(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  cam: THREE.Camera,
  sheet: SpriteSheet & { image: HTMLCanvasElement },
  count: number,
  pose: (k: number) => void,
  target: THREE.WebGLRenderTarget,
  onPage: (fn: () => void) => void,
  slice: <T>(kind: 'render' | 'cpu', fn: () => T) => T,
  stats: BakeStats,
  live: () => boolean,
): Promise<boolean> {
  const cw = sheet.cellW * SUPERSAMPLE, ch = sheet.cellH * SUPERSAMPLE;
  const side = target.width;
  const pageCols = Math.max(1, Math.floor(side / cw));
  const pageRows = Math.max(1, Math.floor(side / ch));
  const perPage = pageCols * pageRows;
  // The last page only needs the rows its cells use.
  const pw = pageCols * cw;
  const phFor = (n: number) => Math.ceil(n / pageCols) * ch;
  const pixels = new Uint8Array(pw * phFor(Math.min(perPage, count)) * 4);
  const canvas = document.createElement('canvas');
  canvas.width = pw;
  canvas.height = phFor(Math.min(perPage, count));
  const pctx = canvas.getContext('2d')!;
  const img = pctx.createImageData(canvas.width, canvas.height);
  const out = sheet.image.getContext('2d')!;
  out.imageSmoothingEnabled = true;
  out.imageSmoothingQuality = 'high';
  for (let first = 0; first < count; first += perPage) {
    const n = Math.min(perPage, count - first);
    const ph = phFor(n);
    stats.pages++;
    onPage(() => {
      target.scissorTest = false;
      target.viewport.set(0, 0, side, side);
      renderer.setRenderTarget(target);
      renderer.clear();
    });
    for (let i = 0; i < n; ) {
      slice('render', () =>
        onPage(() => {
          const t = performance.now();
          target.scissorTest = true;
          do {
            const c = i % pageCols, r = Math.floor(i / pageCols);
            // Cell rows run top-down in the sheet and bottom-up in GL: page row r ends up at y = r * ch after the flip.
            const x = c * cw, y = ph - (r + 1) * ch;
            target.viewport.set(x, y, cw, ch);
            target.scissor.set(x, y, cw, ch);
            renderer.setRenderTarget(target);
            pose(first + i);
            renderer.render(scene, cam);
            i++;
          } while (i < n && performance.now() - t < SLICE_MS);
          target.scissorTest = false;
        }),
      );
      await gpuSettled(renderer, live);
      if (!live()) return false;
    }
    const tr = performance.now();
    await renderer.readRenderTargetPixelsAsync(target, 0, 0, pw, ph, pixels.subarray(0, pw * ph * 4));
    stats.read += performance.now() - tr;
    if (!live()) return false;
    const d = img.data;
    for (let y = 0; y < ph; ) {
      const y0 = y;
      slice('cpu', () => {
        const t = performance.now();
        do {
          const src = (ph - 1 - y) * pw * 4, dst = y * pw * 4;
          for (let x = 0; x < pw * 4; x += 4) {
            const r = pixels[src + x], g = pixels[src + x + 1], b = pixels[src + x + 2];
            d[dst + x] = r;
            d[dst + x + 1] = g;
            d[dst + x + 2] = b;
            d[dst + x + 3] = r === KEY[0] && g === KEY[1] && b === KEY[2] ? 0 : 255;
          }
          y++;
        } while (y < ph && performance.now() - t < SLICE_MS);
        pctx.putImageData(img, 0, 0, 0, y0, pw, y - y0);
      });
      await nextFrame();
      if (!live()) return false;
    }
    for (let i = 0; i < n; ) {
      slice('cpu', () => {
        const t = performance.now();
        do {
          const [sx, sy] = [(i % pageCols) * cw, Math.floor(i / pageCols) * ch];
          const [dx, dy] = cellRect(sheet, first + i);
          out.drawImage(canvas, sx, sy, cw, ch, dx, dy, sheet.cellW, sheet.cellH);
          i++;
        } while (i < n && performance.now() - t < SLICE_MS);
      });
      await nextFrame();
      if (!live()) return false;
    }
  }
  return true;
}
