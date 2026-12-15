// Compares the sprites a low power city loads from the shipped atlas with the ones it would bake
// at runtime, in the demo app (Vite dev server) of Chromium/SwiftShader or Firefox.
// Run: node tools/compare-sprites.mjs [chromium|firefox] [hour ...]   writes shots/sprites-*.png
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from 'playwright';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const engine = process.argv[2] === 'firefox' ? 'firefox' : 'chromium';
const hours = process.argv.slice(3).map(Number);
if (!hours.length) hours.push(10.5);

// No HMR: an edited source would reload the page mid-bake.
const server = await createServer({ root: ROOT, server: { port: 0, hmr: false }, logLevel: 'warn' });
await server.listen();
const browser =
  engine === 'firefox'
    ? await firefox.launch({ firefoxUserPrefs: { 'webgl.force-enabled': true } })
    : await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  for (const hour of hours) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.on('pageerror', (e) => console.log('pageerror:', e.message));
    await page.goto(`${server.resolvedUrls.local[0]}?nogui&power=low&tone=AgX&exposure=1&hour=${hour}`);
    await page.waitForFunction(() => window.__city?.app?.stillStats?.at?.sprites > 0, null, { timeout: 300000 });
    const r = await page.evaluate(async (hour) => {
      const app = window.__city.app;
      const shipped = app.stillView.overlay.sprites;
      const { bakeSprites } = await import('/src/app/sprites.ts');
      const { atlasCars } = await import('/src/app/spriteAtlas.ts');
      const baked = await bakeSprites(app.renderer, app.env, hour, app.kit, app.lib, atlasCars(), () => true);
      const gl = app.renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const pixels = (img) => {
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const g = document.createElement('canvas');
        g.width = img.width;
        g.height = img.height;
        const gctx = g.getContext('2d');
        gctx.fillStyle = '#808080';
        gctx.fillRect(0, 0, g.width, g.height);
        gctx.drawImage(img, 0, 0);
        return { c, d: ctx.getImageData(0, 0, c.width, c.height).data, onGrey: gctx.getImageData(0, 0, g.width, g.height).data };
      };
      const out = { source: app.stillStats.sprites, spriteHour: shipped.hour, gpu: String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER)), sheets: {}, images: {} };
      for (const k of ['walkers', 'cars']) {
        const A = pixels(shipped[k].image), B = pixels(baked[k].image);
        if (A.c.width !== B.c.width || A.c.height !== B.c.height) {
          out.sheets[k] = { size: 'differs' };
          continue;
        }
        const diff = document.createElement('canvas');
        diff.width = A.c.width;
        diff.height = A.c.height;
        const dctx = diff.getContext('2d');
        const dimg = dctx.createImageData(diff.width, diff.height);
        let px = 0, differing = 0, alpha = 0, max = 0, sum = 0, opaque = 0, opaqueDiffering = 0, opaqueMax = 0;
        for (let i = 0; i < A.d.length; i += 4) {
          if (!A.d[i + 3] && !B.d[i + 3]) continue;
          px++;
          if (A.d[i + 3] !== B.d[i + 3]) alpha++;
          let m = 0;
          for (let c = 0; c < 4; c++) {
            const d = Math.abs(A.d[i + c] - B.d[i + c]);
            sum += d;
            m = Math.max(m, d);
          }
          if (m) differing++;
          max = Math.max(max, m);
          if (A.d[i + 3] === 255 && B.d[i + 3] === 255) {
            opaque++;
            if (m) opaqueDiffering++;
            opaqueMax = Math.max(opaqueMax, m);
          }
          const v = Math.min(255, m * 16);
          dimg.data.set([v, v, v, 255], i);
        }
        dctx.putImageData(dimg, 0, 0);
        // What a viewer sees: both drawn over grey.
        let drawnDiffering = 0, drawnMax = 0;
        for (let i = 0; i < A.onGrey.length; i += 4) {
          let m = 0;
          for (let c = 0; c < 3; c++) m = Math.max(m, Math.abs(A.onGrey[i + c] - B.onGrey[i + c]));
          if (m) drawnDiffering++;
          drawnMax = Math.max(drawnMax, m);
        }
        // Edge pixels (alpha below 255) go through the image's straight alpha and back, which can move
        // their colour by up to 255 / alpha in this straight-alpha readback, one level as drawn.
        out.sheets[k] = { pixels: px, differing, alphaDiffers: alpha, maxDiff: max, meanDiff: +(sum / (px * 4)).toFixed(3), opaque, opaqueDiffering, opaqueMax, drawnDiffering, drawnMax };
        out.images[k] = [A.c.toDataURL(), B.c.toDataURL(), diff.toDataURL()];
      }
      return out;
    }, hour);
    for (const [k, [a, b, d]] of Object.entries(r.images)) {
      for (const [name, url] of [['shipped', a], ['baked', b], ['diff16x', d]]) {
        fs.writeFileSync(path.join(OUT, `sprites-${engine}-${hour}-${k}-${name}.png`), Buffer.from(url.split(',')[1], 'base64'));
      }
    }
    delete r.images;
    console.log(JSON.stringify({ engine, hour, ...r }));
    await page.close();
  }
} finally {
  await browser.close();
  await server.close();
}
