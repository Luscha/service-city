import { CAR_SCALE } from '../layout/decor';
import { DRIVEN_CARS, FIRETRUCK } from '../npc/cars';
import { CHARACTER_SCALE, CIVILIANS } from '../npc/characters';
import { CAR_CELL_W, CAR_DIRS, FRAMES, SPRITE_ELEVATION, WALKER_CELL_W, WALKER_DIRS, type SpriteSheet, type Sprites } from './sprites';

/**
 * The still-mode sprite sheets, baked at build time by tools/bake-sprites.mjs and shipped as images
 * next to a manifest, so a low power city loads them instead of baking them on a weak GPU.
 */
export const ATLAS_VERSION = 1;
export const ATLAS_DIR = 'sprites';
export const ATLAS_MANIFEST = 'manifest.json';

/** Car models of the car sheet, in cell order. */
export const atlasCars = (): string[] => [...DRIVEN_CARS, FIRETRUCK];

export interface AtlasSheet {
  cellW: number;
  cellH: number;
  cols: number;
  ax: number;
  ay: number;
  worldH: number;
  dirs: number;
  width: number;
  height: number;
}

/** One light: the sheets as rendered at `hour`. */
export interface AtlasVariant {
  hour: number;
  walkers: string;
  cars: string;
}

export interface AtlasManifest {
  version: number;
  /** Renderer settings the sheets were rendered with; other settings bake at runtime. */
  toneMapping: string;
  exposure: number;
  /** What the cells show, checked against the code so a stale atlas is not used. */
  elevationDeg: number;
  frames: number;
  characterScale: number;
  carScale: number;
  characters: string[];
  cars: string[];
  /** sha256 of the sources and models the sheets are rendered from (tools/sprite-sources.mjs). */
  sourceHash: string;
  sheets: { walkers: AtlasSheet; cars: AtlasSheet };
  /** Sorted by hour. */
  variants: AtlasVariant[];
}

/** What this build of the code would bake, for checking a manifest against. */
export function expectedAtlas(): Pick<AtlasManifest, 'version' | 'elevationDeg' | 'frames' | 'characterScale' | 'carScale' | 'characters' | 'cars'> & { cellW: { walkers: number; cars: number }; dirs: { walkers: number; cars: number } } {
  return {
    version: ATLAS_VERSION,
    elevationDeg: Math.round((SPRITE_ELEVATION * 180) / Math.PI * 1e6) / 1e6,
    frames: FRAMES,
    characterScale: CHARACTER_SCALE,
    carScale: CAR_SCALE,
    characters: [...CIVILIANS],
    cars: atlasCars(),
    cellW: { walkers: WALKER_CELL_W, cars: CAR_CELL_W },
    dirs: { walkers: WALKER_DIRS, cars: CAR_DIRS },
  };
}

const FILE = /^[\w.-]+\.(webp|png)$/;

/** The manifest if this code can use it; throws saying why not otherwise. */
export function parseManifest(json: unknown): AtlasManifest {
  const m = json as AtlasManifest;
  const e = expectedAtlas();
  const fail = (why: string) => {
    throw new Error(`sprite atlas: ${why}`);
  };
  if (!m || typeof m !== 'object') fail('not an object');
  if (m.version !== e.version) fail(`version ${m.version}, want ${e.version}`);
  for (const k of ['elevationDeg', 'frames', 'characterScale', 'carScale'] as const) if (m[k] !== e[k]) fail(`${k} ${m[k]}, want ${e[k]}`);
  for (const k of ['characters', 'cars'] as const) if (!Array.isArray(m[k]) || m[k].join() !== e[k].join()) fail(`${k} differ`);
  if (typeof m.toneMapping !== 'string' || !(m.exposure > 0)) fail('no renderer settings');
  const count = { walkers: e.characters.length * e.frames * e.dirs.walkers, cars: e.cars.length * e.dirs.cars };
  for (const k of ['walkers', 'cars'] as const) {
    const s = m.sheets?.[k];
    if (!s) fail(`no ${k} sheet`);
    for (const f of ['cellW', 'cellH', 'cols', 'width', 'height', 'dirs'] as const) if (!Number.isInteger(s[f]) || s[f] <= 0) fail(`${k}.${f} invalid`);
    for (const f of ['ax', 'ay', 'worldH'] as const) if (!Number.isFinite(s[f])) fail(`${k}.${f} invalid`);
    if (s.cellW !== e.cellW[k] || s.dirs !== e.dirs[k]) fail(`${k} cells differ`);
    if (s.width < s.cols * s.cellW || s.height < Math.ceil(count[k] / s.cols) * s.cellH) fail(`${k} sheet too small`);
  }
  if (!Array.isArray(m.variants) || !m.variants.length) fail('no variants');
  let prev = -Infinity;
  for (const v of m.variants) {
    if (!Number.isFinite(v.hour) || v.hour <= prev) fail('variant hours not ascending');
    if (!FILE.test(v.walkers) || !FILE.test(v.cars)) fail('bad file name');
    prev = v.hour;
  }
  return m;
}

/**
 * The two variants around `hour` and the weight of the second; t is 0 on a variant's own hour and
 * outside the variants' range, where the light no longer changes.
 */
export function bracket(m: AtlasManifest, hour: number): { a: AtlasVariant; b: AtlasVariant; t: number; hour: number } {
  const vs = m.variants;
  const h = Math.min(Math.max(hour, vs[0].hour), vs[vs.length - 1].hour);
  let k = 0;
  while (k < vs.length - 1 && vs[k + 1].hour <= h) k++;
  const a = vs[k];
  if (a.hour === h || k === vs.length - 1) return { a, b: a, t: 0, hour: h };
  const b = vs[k + 1];
  return { a, b, t: (h - a.hour) / (b.hour - a.hour), hour: h };
}

const TIMEOUT_MS = 20000;

/** Fetch with a timeout, aborted early through `signal`. */
async function get(url: string, signal: AbortSignal): Promise<Response> {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  const timer = setTimeout(stop, TIMEOUT_MS);
  signal.addEventListener('abort', stop);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

const dirOf = (assetBase: string) => `${assetBase.replace(/\/?$/, '/')}${ATLAS_DIR}/`;

/** The shipped manifest under `assetBase`; rejects when it is missing or does not fit this code. */
export async function fetchAtlas(assetBase: string, signal: AbortSignal): Promise<AtlasManifest> {
  const r = await get(dirOf(assetBase) + ATLAS_MANIFEST, signal);
  return parseManifest(await r.json());
}

/**
 * The sheets for `hour`: one variant's images, or the two around it blended. Decoding goes through
 * createImageBitmap, which browsers do off the main thread; a blend is two canvas draws per sheet.
 * Resolves to null when `signal` aborts.
 */
export async function loadSprites(assetBase: string, m: AtlasManifest, hour: number, signal: AbortSignal): Promise<Sprites | null> {
  const t0 = performance.now();
  const dir = dirOf(assetBase);
  const { a, b, t, hour: h } = bracket(m, hour);
  const decode = async (file: string, s: AtlasSheet): Promise<ImageBitmap> => {
    const blob = await (await get(dir + file, signal)).blob();
    const img = await createImageBitmap(blob, { premultiplyAlpha: 'premultiply', colorSpaceConversion: 'none' });
    if (img.width !== s.width || img.height !== s.height) {
      img.close();
      throw new Error(`sprite atlas: ${file} is ${img.width}x${img.height}, want ${s.width}x${s.height}`);
    }
    return img;
  };
  const jobs = [decode(a.walkers, m.sheets.walkers), decode(a.cars, m.sheets.cars)];
  if (t > 0) jobs.push(decode(b.walkers, m.sheets.walkers), decode(b.cars, m.sheets.cars));
  const got = await Promise.allSettled(jobs);
  const imgs = got.flatMap((g) => (g.status === 'fulfilled' ? [g.value] : []));
  const failed = got.find((g): g is PromiseRejectedResult => g.status === 'rejected');
  if (failed || signal.aborted) {
    for (const i of imgs) i.close();
    if (signal.aborted) return null;
    throw failed!.reason;
  }
  const sheet = (s: AtlasSheet, k: number): SpriteSheet => {
    const image = t > 0 ? blend(imgs[k], imgs[k + 2], t) : imgs[k];
    return { image, cellW: s.cellW, cellH: s.cellH, cols: s.cols, ax: s.ax, ay: s.ay, worldH: s.worldH, dirs: s.dirs };
  };
  return {
    walkers: sheet(m.sheets.walkers, 0),
    cars: sheet(m.sheets.cars, 1),
    carIndex: new Map(m.cars.map((id, k) => [id, k])),
    hour: h,
    ms: performance.now() - t0,
    stats: null,
  };
}

/**
 * a * (1 - t) + b * t on premultiplied pixels. The variants differ only in light, so their alpha is
 * the same and the sum keeps it.
 */
function blend(a: ImageBitmap, b: ImageBitmap, t: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = a.width;
  c.height = a.height;
  const ctx = c.getContext('2d')!;
  ctx.globalAlpha = 1 - t;
  ctx.drawImage(a, 0, 0);
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = t;
  ctx.drawImage(b, 0, 0);
  a.close();
  b.close();
  return c;
}
