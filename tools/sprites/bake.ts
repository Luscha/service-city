import * as THREE from 'three';
import { expectedAtlas, type AtlasManifest, type AtlasSheet } from '../../src/app/spriteAtlas';
import { bakeSprites, type SpriteSheet } from '../../src/app/sprites';
import { loadCharacters } from '../../src/npc/characters';
import { AssetLibrary } from '../../src/world/assets';
import { Environment } from '../../src/world/environment';

/**
 * Bakes the still-mode sprite sheets the way a low power CityApp does (same renderer settings,
 * asset library and bakeSprites), for tools/bake-sprites.mjs.
 */
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'low-power' });
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = false;
renderer.setSize(64, 64);
document.body.appendChild(renderer.domElement);
const lib = new AssetLibrary('/', renderer.capabilities.getMaxAnisotropy(), true);
const env = new Environment(new THREE.Scene(), renderer);
const expect = expectedAtlas();
const cars = expect.cars;

/** Straight-alpha RGBA of a sheet, base64, as the canvas would encode it. */
function pixels(c: HTMLCanvasElement): string {
  const bytes = new Uint8Array(c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function sheetInfo(s: SpriteSheet): AtlasSheet & { width: number; height: number } {
  return { cellW: s.cellW, cellH: s.cellH, cols: s.cols, ax: s.ax, ay: s.ay, worldH: s.worldH, dirs: s.dirs, width: s.image.width, height: s.image.height };
}

function gpuName(): string {
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  return String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
}

async function bake(hour: number) {
  const kit = await loadCharacters(lib);
  await lib.loadAll(cars);
  env.setHour(hour);
  const sp = await bakeSprites(renderer, env, hour, kit, lib, cars, () => true);
  if (!sp) throw new Error('bake cancelled');
  const walkers = sp.walkers.image as HTMLCanvasElement, carImg = sp.cars.image as HTMLCanvasElement;
  return {
    walkers: { ...sheetInfo(sp.walkers), data: pixels(walkers) },
    cars: { ...sheetInfo(sp.cars), data: pixels(carImg) },
    gpu: gpuName(),
  };
}

const head: Omit<AtlasManifest, 'sourceHash' | 'sheets' | 'variants'> = {
  version: expect.version,
  toneMapping: 'AgX',
  exposure: renderer.toneMappingExposure,
  elevationDeg: expect.elevationDeg,
  frames: expect.frames,
  characterScale: expect.characterScale,
  carScale: expect.carScale,
  characters: expect.characters,
  cars,
};

(window as unknown as { __atlas: unknown }).__atlas = { bake, head };
