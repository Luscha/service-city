import { afterEach, describe, expect, it, vi } from 'vitest';
import { spriteSourceHash } from '../../tools/sprite-sources.mjs';
import manifestText from '../../assets/sprites/manifest.json?raw';
import { ATLAS_DIR, ATLAS_MANIFEST, bracket, fetchAtlas, loadSprites, parseManifest, type AtlasManifest } from './spriteAtlas';

const ROOT = decodeURIComponent(new URL('../..', import.meta.url).pathname);
const images = Object.keys(import.meta.glob('../../assets/sprites/*.webp')).map((f) => f.split('/').pop());
const shipped = (): AtlasManifest => JSON.parse(manifestText);

describe('shipped sprite atlas', () => {
  it('fits this code', () => {
    expect(() => parseManifest(shipped())).not.toThrow();
  });

  it('has every image it lists', () => {
    for (const v of shipped().variants) for (const f of [v.walkers, v.cars]) expect(images).toContain(f);
  });

  it('is baked from the current sprite code and models (else run npm run sprites)', () => {
    expect(shipped().sourceHash).toBe(spriteSourceHash(ROOT));
  });

  it('has the default hour as a variant of its own', () => {
    expect(bracket(shipped(), 10.5).t).toBe(0);
  });
});

describe('parseManifest', () => {
  const broken: [string, (m: AtlasManifest) => void][] = [
    ['another version', (m) => (m.version = 99)],
    ['other characters', (m) => m.characters.pop()],
    ['other cars', (m) => m.cars.reverse()],
    ['other elevation', (m) => (m.elevationDeg = 30)],
    ['other poses', (m) => (m.frames = 5)],
    ['no variants', (m) => (m.variants = [])],
    ['unsorted hours', (m) => m.variants.reverse()],
    ['a path in a file name', (m) => (m.variants[0].walkers = '../x.webp')],
    ['a sheet too small for its cells', (m) => (m.sheets.walkers.height = 10)],
    ['other cell width', (m) => (m.sheets.cars.cellW = 64)],
    ['no tone mapping', (m) => (m.toneMapping = undefined as unknown as string)],
  ];
  it.each(broken)('rejects %s', (_, change) => {
    const m = shipped();
    change(m);
    expect(() => parseManifest(m)).toThrow(/sprite atlas/);
  });

  it('rejects what is not a manifest', () => {
    expect(() => parseManifest(null)).toThrow(/sprite atlas/);
    expect(() => parseManifest('x')).toThrow(/sprite atlas/);
  });
});

describe('bracket', () => {
  const m = { variants: [5, 7, 10.5, 21].map((hour) => ({ hour, walkers: 'w.webp', cars: 'c.webp' })) } as AtlasManifest;

  it('takes a variant as is on its own hour', () => {
    expect(bracket(m, 7)).toMatchObject({ a: { hour: 7 }, t: 0, hour: 7 });
  });

  it('blends the two around an hour in between', () => {
    const b = bracket(m, 8.75);
    expect(b.a.hour).toBe(7);
    expect(b.b.hour).toBe(10.5);
    expect(b.t).toBeCloseTo(0.5);
  });

  it('holds the first and last light outside their range', () => {
    expect(bracket(m, 2)).toMatchObject({ a: { hour: 5 }, t: 0, hour: 5 });
    expect(bracket(m, 23.5)).toMatchObject({ a: { hour: 21 }, t: 0, hour: 21 });
  });
});

describe('loading', () => {
  afterEach(() => vi.unstubAllGlobals());
  const base = 'http://x/city/';
  const signal = () => new AbortController().signal;

  it('rejects a missing manifest, so the app bakes instead', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    await expect(fetchAtlas(base, signal())).rejects.toThrow(/HTTP 404/);
  });

  it('rejects a manifest for other code', async () => {
    const m = shipped();
    m.version = 0;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(m)));
    await expect(fetchAtlas(base, signal())).rejects.toThrow(/version/);
  });

  it('reads the manifest from the sprites folder', async () => {
    const f = vi.fn(async () => Response.json(shipped()));
    vi.stubGlobal('fetch', f);
    await expect(fetchAtlas('http://x/city', signal())).resolves.toMatchObject({ version: shipped().version });
    expect(f.mock.calls[0]).toEqual(expect.arrayContaining([`http://x/city/${ATLAS_DIR}/${ATLAS_MANIFEST}`]));
  });

  const bitmaps = (m: AtlasManifest, closed: string[]) =>
    vi.fn(async (blob: Blob) => {
      const name = await blob.text();
      const s = name.startsWith('walkers') ? m.sheets.walkers : m.sheets.cars;
      return { width: s.width, height: s.height, close: () => closed.push(name) };
    });

  it('decodes one variant on its own hour', async () => {
    const m = shipped();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.split('/').pop())));
    vi.stubGlobal('createImageBitmap', bitmaps(m, []));
    const sp = await loadSprites(base, m, 10.5, signal());
    expect(sp?.hour).toBe(10.5);
    expect(sp?.stats).toBeNull();
    expect(sp?.walkers.cols).toBe(m.sheets.walkers.cols);
    expect(sp?.carIndex.get(m.cars[0])).toBe(0);
  });

  it('rejects an image of the wrong size and closes what it decoded', async () => {
    const m = shipped();
    const closed: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.split('/').pop())));
    vi.stubGlobal('createImageBitmap', vi.fn(async (blob: Blob) => ({ width: 1, height: 1, close: () => closed.push('x'), name: await blob.text() })));
    await expect(loadSprites(base, m, 10.5, signal())).rejects.toThrow(/sprite atlas/);
    expect(closed.length).toBe(2);
  });

  it('rejects when an image is missing', async () => {
    const m = shipped();
    const closed: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.includes('cars') ? new Response('', { status: 404 }) : new Response(url.split('/').pop()))));
    vi.stubGlobal('createImageBitmap', bitmaps(m, closed));
    await expect(loadSprites(base, m, 10.5, signal())).rejects.toThrow(/HTTP 404/);
    expect(closed).toEqual([m.variants.find((v) => v.hour === 10.5)!.walkers]);
  });

  it('resolves to null once aborted', async () => {
    const m = shipped();
    const ctl = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.split('/').pop())));
    vi.stubGlobal('createImageBitmap', bitmaps(m, []));
    const p = loadSprites(base, m, 10.5, ctl.signal);
    ctl.abort();
    await expect(p).resolves.toBeNull();
  });
});
