import type * as THREE from 'three';
import type { CarSystem } from '../npc/cars';
import type { WalkerSystem } from '../npc/walkers';
import type { FireSystem } from '../world/fire';
import { cellRect, dirIndex, releaseSprites, walkerCell, type SpriteSheet, type Sprites } from './sprites';

/** Depth of a still frame, packed as three's RGBADepthPacking, read back once per frame. */
export interface DepthSnapshot {
  data: Uint8Array;
  w: number;
  h: number;
  near: number;
  far: number;
}

interface Item {
  depth: number;
  img: CanvasImageSource;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  /** Models: depth bias; particles: rotation. */
  extra: number;
  alpha: number;
}

/** How far (world units, along the view axis) a sprite may sit behind the still frame's surface and still show. */
const WALKER_BIAS = 0.3;
const CAR_BIAS = 0.45;
const PARTICLE_BIAS = 0.3;
const TINT_CELL = 64;
const TINT_SLOTS = 16;
const PARTICLE_CELL = 256;
const ADDITIVE_GAIN = 1.4;
/** Smoke and fire are soft: their layer has half the resolution, a quarter of the pixels to blend. */
const PARTICLE_SCALE = 0.5;

/** A canvas layer and the area drawn on it last frame, which is all the next frame has to clear. */
class Layer {
  readonly canvas = document.createElement('canvas');
  readonly ctx: CanvasRenderingContext2D;
  w = 0;
  h = 0;
  private x0 = 0;
  private y0 = 0;
  private x1 = 0;
  private y1 = 0;

  constructor(after: Element) {
    Object.assign(this.canvas.style, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', pointerEvents: 'none' });
    after.after(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
  }

  resize(w: number, h: number): void {
    w = Math.max(1, Math.round(w));
    h = Math.max(1, Math.round(h));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.w = w;
    this.h = h;
    this.x0 = this.y0 = 0;
    this.x1 = w;
    this.y1 = h;
  }

  begin(): void {
    if (this.x1 > this.x0) this.ctx.clearRect(this.x0, this.y0, this.x1 - this.x0, this.y1 - this.y0);
    this.x0 = this.y0 = Infinity;
    this.x1 = this.y1 = -Infinity;
  }

  grow(x: number, y: number, w: number, h: number): void {
    this.x0 = Math.min(this.x0, x);
    this.y0 = Math.min(this.y0, y);
    this.x1 = Math.max(this.x1, x + w);
    this.y1 = Math.max(this.y1, y + h);
  }

  end(): void {
    if (this.x1 <= this.x0) {
      this.x0 = this.y0 = this.x1 = this.y1 = 0;
      return;
    }
    this.x0 = Math.max(0, Math.floor(this.x0) - 2);
    this.y0 = Math.max(0, Math.floor(this.y0) - 2);
    this.x1 = Math.min(this.w, Math.ceil(this.x1) + 2);
    this.y1 = Math.min(this.h, Math.ceil(this.y1) + 2);
  }
}

/**
 * The moving part of a still city: walkers, cars, smoke and fire drawn with Canvas 2D over a WebGL
 * frame that is only redrawn when something in it changes. World positions are projected with the
 * camera of that frame, sprites come from sheets baked from the 3D models, and the frame's depth
 * hides the parts of each sprite that are behind buildings, trees or hills. Walkers and cars are
 * sorted by depth on one layer; smoke and fire go on a layer above it, smoke back to front and fire
 * after it, as the 3D renderer orders them.
 */
export class StillOverlay {
  sprites: Sprites | null = null;
  depth: DepthSnapshot | null = null;
  /** Hide sprite parts behind the still frame's surfaces; off just sorts sprites by depth. */
  occlusion = true;
  frames = 0;
  drawMs = 0;
  private models: Layer;
  private particles: Layer;
  private items: Item[] = [];
  private used = 0;
  private walkersCars: Item[] = [];
  private smoke: Item[] = [];
  private fire: Item[] = [];
  private shadows: number[] = [];
  private tint: HTMLCanvasElement;
  private tintCtx: CanvasRenderingContext2D;
  private tintSlots = new Map<number, number>();
  private blob: HTMLCanvasElement;

  constructor(container: HTMLElement, after: HTMLElement) {
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    this.models = new Layer(after);
    this.particles = new Layer(this.models.canvas);
    this.tint = document.createElement('canvas');
    this.tint.width = this.tint.height = TINT_CELL * TINT_SLOTS;
    this.tintCtx = this.tint.getContext('2d')!;
    this.blob = document.createElement('canvas');
    this.blob.width = this.blob.height = 32;
    const b = this.blob.getContext('2d')!;
    const g = b.createRadialGradient(16, 16, 2, 16, 16, 16);
    g.addColorStop(0, 'rgba(0,0,0,0.5)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    b.fillStyle = g;
    b.fillRect(0, 0, 32, 32);
  }

  /** Drawing-buffer size of the WebGL canvas, in device pixels. */
  resize(w: number, h: number): void {
    this.models.resize(w, h);
    this.particles.resize(w * PARTICLE_SCALE, h * PARTICLE_SCALE);
  }

  draw(cam: THREE.PerspectiveCamera, walkers: WalkerSystem | null, cars: CarSystem, fire: FireSystem): void {
    const t0 = performance.now();
    const M = this.models, Pl = this.particles;
    M.begin();
    Pl.begin();
    const sp = this.sprites;
    const W = M.w, H = M.h;
    // Without the frame's depth nothing could hide behind buildings: wait for it.
    if (!sp || W < 2 || H < 2 || (this.occlusion && !this.depth)) {
      M.end();
      Pl.end();
      return;
    }
    this.used = 0;
    this.walkersCars.length = this.smoke.length = this.fire.length = this.shadows.length = 0;

    const v = cam.matrixWorldInverse.elements, P = cam.projectionMatrix.elements, cw = cam.matrixWorld.elements;
    const camX = cw[12], camZ = cw[14];
    const near = cam.near;
    const halfW = W / 2, halfH = H / 2;
    let sx = 0, sy = 0, depth = 0;
    const project = (x: number, y: number, z: number): boolean => {
      depth = -(v[2] * x + v[6] * y + v[10] * z + v[14]);
      if (depth < near) return false;
      sx = halfW + ((P[0] * (v[0] * x + v[4] * y + v[8] * z + v[12])) / depth) * halfW;
      sy = halfH - ((P[5] * (v[1] * x + v[5] * y + v[9] * z + v[13])) / depth) * halfH;
      return true;
    };
    const ppu = () => (halfH * P[5]) / depth;
    const onScreen = (x: number, y: number, w: number, h: number) => x < W && y < H && x + w > 0 && y + h > 0;

    const model = (sheet: SpriteSheet, k: number, scale: number, bias: number, shadowR: number) => {
      const s = (sheet.worldH * ppu() * scale) / sheet.cellH;
      const dw = sheet.cellW * s, dh = sheet.cellH * s;
      if (dh < 1.5) return;
      const dx = sx - sheet.ax * s, dy = sy - sheet.ay * s;
      if (!onScreen(dx, dy, dw, dh)) return;
      const [cx, cy] = cellRect(sheet, k);
      this.walkersCars.push(this.item(depth, sheet.image, cx, cy, sheet.cellW, sheet.cellH, dx, dy, dw, dh, bias, 1));
      const r = shadowR * ppu() * scale;
      if (r > 1) this.shadows.push(sx, sy, r, depth, bias);
    };

    walkers?.forEachPose((p) => {
      if (p.scale < 0.05 || !project(p.pos.x, p.pos.y, p.pos.z)) return;
      const dir = dirIndex(p.yaw, Math.atan2(camX - p.pos.x, camZ - p.pos.z), sp.walkers.dirs);
      model(sp.walkers, walkerCell(p.variant, p.kind, p.phase, dir), p.scale, WALKER_BIAS, 0.09);
    });
    cars.forEachCar((id, pos, yaw, scale) => {
      const m = sp.carIndex.get(id);
      if (m === undefined || scale < 0.05 || !project(pos.x, pos.y, pos.z)) return;
      const dir = dirIndex(yaw, Math.atan2(camX - pos.x, camZ - pos.z), sp.cars.dirs);
      model(sp.cars, m * sp.cars.dirs + dir, scale, CAR_BIAS, 0.26);
    });
    const atlas = fire.atlasImage;
    if (atlas) {
      fire.forEachParticle((x, y, z, size, rot, cell, r, g, b, a, additive) => {
        if (!project(x, y, z)) return;
        const d = size * ppu();
        if (d < 1 || !onScreen(sx - d / 2, sy - d / 2, d, d)) return;
        const vis = this.coverage(sx, sy, d, depth);
        if (vis <= 0) return;
        const slot = this.tinted(atlas, cell, toSrgb(r), toSrgb(g), toSrgb(b));
        const tx = (slot % TINT_SLOTS) * TINT_CELL, ty = Math.floor(slot / TINT_SLOTS) * TINT_CELL;
        // Canvas blending cannot add onto the WebGL frame below, so additive sprites get more opacity instead.
        const alpha = Math.min(1, (additive ? a * ADDITIVE_GAIN : a) * vis);
        (additive ? this.fire : this.smoke).push(this.item(depth, this.tint, tx, ty, TINT_CELL, TINT_CELL, sx * PARTICLE_SCALE, sy * PARTICLE_SCALE, d * PARTICLE_SCALE, d * PARTICLE_SCALE, rot, alpha));
      });
    }

    const ctx = M.ctx;
    const sh = this.shadows;
    for (let k = 0; k < sh.length; k += 5) {
      const px = sh[k], py = sh[k + 1], r = sh[k + 2];
      if (!this.visible(px, py - r * 0.2, sh[k + 3], sh[k + 4])) continue;
      const ry = r * 0.55;
      ctx.drawImage(this.blob, px - r, py - ry, r * 2, ry * 2);
      M.grow(px - r, py - ry, r * 2, ry * 2);
    }
    this.walkersCars.sort(farFirst);
    for (const it of this.walkersCars) if (this.drawModel(it)) M.grow(it.dx, it.dy, it.dw, it.dh);

    const pc = Pl.ctx;
    this.smoke.sort(farFirst);
    this.drawParticles(this.smoke);
    if (this.fire.length) {
      pc.globalCompositeOperation = 'lighter';
      this.drawParticles(this.fire);
      pc.globalCompositeOperation = 'source-over';
    }
    pc.globalAlpha = 1;
    M.end();
    Pl.end();
    this.frames++;
    this.drawMs = this.drawMs * 0.9 + (performance.now() - t0) * 0.1;
  }

  dispose(): void {
    this.models.canvas.remove();
    this.particles.canvas.remove();
    if (this.sprites) releaseSprites(this.sprites);
    this.sprites = null;
    this.depth = null;
    this.items = [];
    this.tintSlots.clear();
  }

  private item(depth: number, img: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number, extra: number, alpha: number): Item {
    let it = this.items[this.used];
    if (!it) {
      it = { depth: 0, img, sx: 0, sy: 0, sw: 0, sh: 0, dx: 0, dy: 0, dw: 0, dh: 0, extra: 0, alpha: 1 };
      this.items.push(it);
    }
    this.used++;
    it.depth = depth;
    it.img = img;
    it.sx = sx;
    it.sy = sy;
    it.sw = sw;
    it.sh = sh;
    it.dx = dx;
    it.dy = dy;
    it.dw = dw;
    it.dh = dh;
    it.extra = extra;
    it.alpha = alpha;
    return it;
  }

  /** Rotated particle sprites, centred on (dx, dy) in particle-layer pixels. */
  private drawParticles(list: Item[]): void {
    const L = this.particles, ctx = L.ctx;
    for (const it of list) {
      ctx.globalAlpha = it.alpha;
      const c = Math.cos(it.extra), s = Math.sin(it.extra), k = it.dw / TINT_CELL;
      ctx.setTransform(c * k, -s * k, s * k, c * k, it.dx, it.dy);
      ctx.drawImage(it.img, it.sx, it.sy, it.sw, it.sh, -TINT_CELL / 2, -TINT_CELL / 2, TINT_CELL, TINT_CELL);
      const half = it.dw * 0.71;
      L.grow(it.dx - half, it.dy - half, half * 2, half * 2);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** A model sprite, minus the grid cells whose middle is behind the still frame's surface. */
  private drawModel(it: Item): boolean {
    const ctx = this.models.ctx;
    const nx = Math.min(4, Math.max(1, Math.round(it.dw / 7)));
    const ny = Math.min(5, Math.max(1, Math.round(it.dh / 7)));
    let mask = 0, all = 0;
    for (let j = 0, bit = 1; j < ny; j++) {
      for (let i = 0; i < nx; i++, bit <<= 1) {
        all |= bit;
        if (this.visible(it.dx + ((i + 0.5) * it.dw) / nx, it.dy + ((j + 0.5) * it.dh) / ny, it.depth, it.extra)) mask |= bit;
      }
    }
    if (!mask) return false;
    if (mask === all) {
      ctx.drawImage(it.img, it.sx, it.sy, it.sw, it.sh, it.dx, it.dy, it.dw, it.dh);
      return true;
    }
    const sw = it.sw / nx, sh = it.sh / ny, dw = it.dw / nx, dh = it.dh / ny;
    for (let j = 0, bit = 1; j < ny; j++) {
      for (let i = 0; i < nx; i++, bit <<= 1) {
        if (mask & bit) ctx.drawImage(it.img, it.sx + i * sw, it.sy + j * sh, sw, sh, it.dx + i * dw, it.dy + j * dh, dw, dh);
      }
    }
    return true;
  }

  /** Share of a particle (centre, and four points around it for big ones) in front of the still frame's surface. */
  private coverage(x: number, y: number, d: number, depth: number): number {
    if (d < 14) return this.visible(x, y, depth, PARTICLE_BIAS) ? 1 : 0;
    const r = d * 0.28;
    let n = 0;
    if (this.visible(x, y, depth, PARTICLE_BIAS)) n++;
    if (this.visible(x + r, y, depth, PARTICLE_BIAS)) n++;
    if (this.visible(x - r, y, depth, PARTICLE_BIAS)) n++;
    if (this.visible(x, y + r, depth, PARTICLE_BIAS)) n++;
    if (this.visible(x, y - r, depth, PARTICLE_BIAS)) n++;
    return n / 5;
  }

  /** Is a point at view depth `depth`, drawn at model-layer pixel (x, y), in front of the still frame? */
  private visible(x: number, y: number, depth: number, bias: number): boolean {
    const D = this.depth;
    if (!D || !this.occlusion) return true;
    const px = Math.floor((x / this.models.w) * D.w);
    const py = D.h - 1 - Math.floor((y / this.models.h) * D.h);
    if (px < 0 || py < 0 || px >= D.w || py >= D.h) return true;
    const o = (py * D.w + px) * 4, d = D.data;
    const z = d[o] / 256 + d[o + 1] / 65536 + d[o + 2] / 16777216 + d[o + 3] / (255 * 16777216);
    if (z >= 0.999999) return true;
    const scene = (D.near * D.far) / (D.far - (D.far - D.near) * z);
    return scene + bias >= depth;
  }

  /** Slot of a particle cell tinted to (r, g, b), made on first use. */
  private tinted(atlas: CanvasImageSource, cell: number, r: number, g: number, b: number): number {
    const q = (c: number) => Math.max(0, Math.min(15, Math.round(c * 15)));
    const key = (cell << 12) | (q(r) << 8) | (q(g) << 4) | q(b);
    let slot = this.tintSlots.get(key);
    if (slot !== undefined) return slot;
    if (this.tintSlots.size >= TINT_SLOTS * TINT_SLOTS) {
      this.tintSlots.clear();
      this.tintCtx.clearRect(0, 0, this.tint.width, this.tint.height);
    }
    slot = this.tintSlots.size;
    this.tintSlots.set(key, slot);
    const x = (slot % TINT_SLOTS) * TINT_CELL, y = Math.floor(slot / TINT_SLOTS) * TINT_CELL;
    const t = this.tintCtx;
    t.save();
    t.beginPath();
    t.rect(x, y, TINT_CELL, TINT_CELL);
    t.clip();
    t.clearRect(x, y, TINT_CELL, TINT_CELL);
    t.drawImage(atlas, (cell % 4) * PARTICLE_CELL, Math.floor(cell / 4) * PARTICLE_CELL, PARTICLE_CELL, PARTICLE_CELL, x, y, TINT_CELL, TINT_CELL);
    t.globalCompositeOperation = 'source-in';
    t.fillStyle = `rgb(${q(r) * 17},${q(g) * 17},${q(b) * 17})`;
    t.fillRect(x, y, TINT_CELL, TINT_CELL);
    t.restore();
    return slot;
  }
}

const farFirst = (a: Item, b: Item) => b.depth - a.depth;

/** Particle ramps are linear; the canvas wants sRGB. */
function toSrgb(c: number): number {
  c = Math.max(0, Math.min(1, c));
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}
