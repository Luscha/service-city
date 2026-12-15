// Bakes the still-mode sprite atlas that low power cities load instead of baking it on their GPU.
// Renders with Chromium's SwiftShader (software, the same on every machine) through the same
// bakeSprites() the app runs, and writes assets/sprites/: lossless WebP per hour + manifest.json.
// The plugin build ships it as city/sprites/. Commit the result.
//   npm run sprites                 bake the hours below
//   npm run sprites -- --check      also bake every quarter hour in between and report how far the
//                                   app's blend of the two nearest hours is from an exact bake
// SPRITE_HOURS=10.5,18 and SPRITE_OUT=dir bake other hours elsewhere.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { createServer } from 'vite';
import { spriteSourceHash } from './sprite-sources.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(ROOT, process.env.SPRITE_OUT ?? 'assets/sprites');
/**
 * Hours with a sheet of their own; the app blends the two nearest for the hours in between. The
 * light changes linearly between environment.ts keyframes but the tone curve does not, so these were
 * picked (with --check) to keep every quarter hour from 5 to 21 within a mean of about 4 levels of an
 * exact bake. 10.5, the default, is exact. Outside 5..21 the light no longer changes.
 */
const HOURS = [5, 5.5, 7, 8.5, 10.5, 13, 17.5, 19.5, 20.5, 21];
const hours = process.env.SPRITE_HOURS ? process.env.SPRITE_HOURS.split(',').map(Number) : HOURS;
const check = process.argv.includes('--check');

// No HMR: an edited source would reload the page mid-bake.
const server = await createServer({ root: ROOT, server: { port: 0, hmr: false }, logLevel: 'warn' });
await server.listen();
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage();
  const problems = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(e.message));
  await page.goto(`${server.resolvedUrls.local[0]}tools/sprites/index.html`);
  await page.waitForFunction(() => window.__atlas, null, { timeout: 120000 });
  const head = await page.evaluate(() => window.__atlas.head);
  const sheets = {};
  const bake = async (hour) => {
    const r = await page.evaluate((h) => window.__atlas.bake(h), hour);
    if (problems.length) throw new Error(problems.join('\n'));
    const out = { gpu: r.gpu };
    for (const k of ['walkers', 'cars']) {
      const { data, ...geom } = r[k];
      if (sheets[k] && JSON.stringify(sheets[k]) !== JSON.stringify(geom)) throw new Error(`${k} sheet geometry changed between hours`);
      sheets[k] = geom;
      out[k] = Buffer.from(data, 'base64');
    }
    return out;
  };

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const variants = [];
  const baked = new Map();
  let bytes = 0;
  for (const hour of [...hours].sort((a, b) => a - b)) {
    const r = await bake(hour);
    if (check) baked.set(hour, r);
    const v = { hour };
    for (const k of ['walkers', 'cars']) {
      v[k] = `${k}-${hour.toFixed(2).padStart(5, '0')}.webp`;
      const { width, height } = sheets[k];
      const webp = await sharp(r[k], { raw: { width, height, channels: 4 } }).webp({ lossless: true, quality: 100, effort: 6 }).toBuffer();
      fs.writeFileSync(path.join(OUT, v[k]), webp);
      bytes += webp.length;
    }
    variants.push(v);
    console.log(`hour ${hour}: ${v.walkers} ${v.cars}  (${r.gpu})`);
  }
  const manifest = { ...head, sourceHash: spriteSourceHash(ROOT), generatedBy: 'tools/bake-sprites.mjs', sheets, variants };
  fs.writeFileSync(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
  console.log(`wrote ${variants.length * 2} images, ${(bytes / 1024).toFixed(0)} KiB, to ${path.relative(ROOT, OUT)}/`);

  if (check) {
    const knots = [...baked.keys()].sort((a, b) => a - b);
    let worst = { mean: 0, max: 0, hour: 0 };
    for (let h = knots[0]; h <= knots[knots.length - 1]; h += 0.25) {
      if (baked.has(h)) continue;
      const a = knots.filter((k) => k < h).pop(), b = knots.find((k) => k > h);
      const t = (h - a) / (b - a);
      const exact = await bake(h);
      let sum = 0, n = 0, max = 0;
      for (const k of ['walkers', 'cars']) {
        const A = baked.get(a)[k], B = baked.get(b)[k], E = exact[k];
        for (let i = 0; i < E.length; i += 4) {
          if (E[i + 3] !== 255) continue;
          for (let c = 0; c < 3; c++) {
            // The app draws a at 1 - t and adds b at t, each rounded to 8 bits.
            const d = Math.abs(Math.min(255, Math.round(A[i + c] * (1 - t)) + Math.round(B[i + c] * t)) - E[i + c]);
            sum += d;
            n++;
            if (d > max) max = d;
          }
        }
      }
      const mean = sum / n;
      console.log(`  ${h.toFixed(2)}: blend of ${a} and ${b}, mean ${mean.toFixed(2)}, max ${max}`);
      if (mean > worst.mean) worst = { mean, max, hour: h };
    }
    console.log(`worst blend: hour ${worst.hour}, mean ${worst.mean.toFixed(2)} levels, max ${worst.max}`);
  }
} finally {
  await browser.close();
  await server.close();
}
