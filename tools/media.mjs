// Stills and GIFs for the READMEs, written to docs/media/ (and the catalog screenshots).
// Needs the local Grafana (grafana-plugin/dev/up.sh) for the "grafana" part, ffmpeg and ImageMagick.
// Run: node tools/media.mjs [grafana] [demo] [name...]   (no arguments: everything)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs/media');
const CATALOG = path.join(ROOT, 'grafana-plugin/src/img/screenshots');
fs.mkdirSync(OUT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(ROOT, 'docs/.media-tmp-'));
fs.mkdirSync(CATALOG, { recursive: true });

const args = process.argv.slice(2);
const parts = args.filter((a) => a === 'grafana' || a === 'demo');
const names = args.filter((a) => a !== 'grafana' && a !== 'demo');
const part = (p) => !parts.length || parts.includes(p);
const want = (n) => !names.length || names.includes(n);

const VIEW = { width: 1600, height: 900 };
const GL = ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist'];
const browser = await chromium.launch({ args: GL });

/** PNG screenshot -> JPEG in docs/media (and optionally the plugin catalog). */
async function still(page, name, { catalog = false, clip } = {}) {
  if (!want(name)) return;
  const png = path.join(TMP, `${name}.png`);
  await page.screenshot({ path: png, clip });
  const jpg = path.join(OUT, `${name}.jpg`);
  execFileSync('magick', [png, '-strip', '-quality', '86', jpg]);
  if (catalog) fs.copyFileSync(jpg, path.join(CATALOG, `${name}.jpg`));
  console.log('wrote', path.relative(ROOT, jpg), `${(fs.statSync(jpg).size / 1024).toFixed(0)} KB`);
}

const FPS = 15;

/**
 * Steps the city with a fixed 1/15 s instead of the render loop and screenshots every frame, so
 * the GIF is smooth, free of video-codec noise, and static areas stay identical between frames.
 * `at(t)` runs before the frame at time t (seconds) for scripted events. The GIF starts at `from`
 * seconds; a moving camera repaints every pixel, so such GIFs use a smaller size, rate and palette.
 */
async function gif(page, name, seconds, { at = async () => {}, from = 0, width = 800, fps = 15, colors = 128, dither = 'bayer:bayer_scale=5' } = {}) {
  if (!want(name)) return;
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  const clip = await page.evaluate(() => {
    const app = window.__app();
    app.stop();
    app.clock = { update() {}, getDelta: () => 1 / 15 };
    const r = app.renderer.domElement.parentElement.getBoundingClientRect();
    const even = (v) => Math.floor(v / 2) * 2;
    return { x: even(r.left), y: even(r.top), width: even(r.width), height: even(r.height) };
  });
  const n = Math.round(seconds * FPS);
  for (let k = 0; k < n; k++) {
    await at(k / FPS);
    await page.evaluate(() => window.__app().tick());
    await page.screenshot({ path: path.join(dir, `f${String(k).padStart(4, '0')}.png`), clip });
  }
  const out = path.join(OUT, `${name}.gif`);
  const input = ['-framerate', String(FPS), '-start_number', String(Math.round(from * FPS)), '-i', path.join(dir, 'f%04d.png')];
  const scale = `fps=${fps},scale=${width}:-2:flags=lanczos`;
  const palette = path.join(dir, 'palette.png');
  execFileSync('ffmpeg', ['-y', '-v', 'error', ...input, '-vf', `${scale},palettegen=max_colors=${colors}:stats_mode=full`, palette]);
  execFileSync('ffmpeg', ['-y', '-v', 'error', ...input, '-i', palette, '-lavfi', `[0:v]${scale} [x]; [x][1:v] paletteuse=dither=${dither}:diff_mode=rectangle`, out]);
  console.log('wrote', path.relative(ROOT, out), `${(fs.statSync(out).size / 1024 / 1024).toFixed(2)} MB`);
}

async function open() {
  const ctx = await browser.newContext({ viewport: VIEW });
  await ctx.addInitScript(() => {
    localStorage.setItem('grafana.navigation.docked', 'false');
    window.__app = () => document.querySelector('[data-service-city]')?.serviceCity ?? window.__city?.app;
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  return { ctx, page };
}

const finish = ({ ctx }) => ctx.close();

if (part('grafana')) {
  const env = Object.fromEntries(
    fs.readFileSync(path.join(ROOT, 'grafana-plugin/dev/.state/env'), 'utf8').trim().split('\n').map((l) => l.split('=')),
  );
  const G = `http://127.0.0.1:${env.GRAFANA_PORT}`;
  const city = (page) =>
    page.waitForFunction(() => document.querySelector('[data-service-city]')?.serviceCity?.walkers, null, { timeout: 180000 }).then(() => page.waitForTimeout(6000));

  // Camera helpers that run in the page: frame a building, or a group of buildings.
  const look = (page, fn, arg) => page.evaluate(fn, arg).then(() => page.waitForTimeout(2500));
  const burningId = (page) =>
    page.evaluate(() => {
      const app = document.querySelector('[data-service-city]').serviceCity;
      return [...app.incidents.incidents].find(([, v]) => v.condition === 'burning')?.[0] ?? null;
    });

  {
    const s = await open();
    const { page } = s;
    await page.goto(`${G}/d/service-city/service-city?orgId=1`);
    await city(page);
    await still(page, 'overview', { catalog: true });

    await page.goto(`${G}/d/service-city/service-city?orgId=1&viewPanel=1`);
    await city(page);
    await still(page, 'hero');

    if (want('no-traces')) {
      // An untraced building with traced and idle neighbours, labelled by name.
      await look(page, () => {
        const app = document.querySelector('[data-service-city]').serviceCity;
        app.labels.settings.mode = 'names';
        const L = app.layout;
        const cond = (id) => app.incidents.incidents.get(id)?.condition;
        let best = null, bestScore = -1;
        for (const [id, b] of Object.entries(L.buildings)) {
          if (cond(id) !== 'unmonitored') continue;
          const near = Object.entries(L.buildings).filter(([, o]) => Math.hypot(o.cx - b.cx, o.cz - b.cz) < 4.5).map(([k]) => cond(k));
          const kinds = new Set(near);
          const score = (kinds.has('healthy') ? 2 : 0) + (kinds.has('dark') ? 2 : 0) + near.filter((c) => c === 'unmonitored').length * 0.3;
          if (score > bestScore) [best, bestScore] = [b, score];
        }
        app.lookFrom(app.camera.position.clone().set(best.cx, 0.4, best.cz), 10, 0.75, 0.6);
      });
      await still(page, 'no-traces', { catalog: true });
    }

    if (want('labels')) {
      await look(page, () => {
        const app = document.querySelector('[data-service-city]').serviceCity;
        app.labels.settings.mode = 'red';
        const L = app.layout;
        const ids = Object.keys(L.buildings).filter((id) => id.startsWith('core/') || id.startsWith('storage/'));
        const cx = ids.reduce((a, id) => a + L.buildings[id].cx, 0) / ids.length;
        const cz = ids.reduce((a, id) => a + L.buildings[id].cz, 0) / ids.length;
        app.lookFrom(app.camera.position.clone().set(cx, 0.4, cz), 24, 0.55, 0.78);
      });
      await still(page, 'labels', { catalog: true });
    }

    const fire = await burningId(page);
    if (fire && want('fire')) {
      await look(page, (id) => {
        const app = document.querySelector('[data-service-city]').serviceCity;
        app.labels.settings.mode = 'incidents';
        const b = app.layout.buildings[id];
        const az = [Math.PI, Math.PI / 2, 0, -Math.PI / 2][b.facing];
        app.lookFrom(app.camera.position.clone().set(b.cx, 0.6, b.cz), 6.5, az + 0.55, 0.42);
      }, fire);
      await page.waitForTimeout(2000);
      await still(page, 'fire', { catalog: true });
    }

    if (want('tooltip') || want('menu')) {
      // A degraded service, so the tooltip shows real RED values, seen from mid-distance.
      const target = await page.evaluate(() => {
        const app = document.querySelector('[data-service-city]').serviceCity;
        app.labels.settings.mode = 'incidents';
        const id = [...app.incidents.incidents].find(([k, v]) => v.condition === 'warning' && k.startsWith('transformers/'))?.[0]
          ?? [...app.incidents.incidents].find(([, v]) => v.condition === 'warning')[0];
        const b = app.layout.buildings[id];
        app.lookFrom(app.camera.position.clone().set(b.cx - 2, 0.4, b.cz - 1), 20, 0.6, 0.7);
        return id;
      });
      await page.waitForTimeout(1500);
      const p = await page.evaluate((target) => {
        const el = document.querySelector('[data-service-city]');
        const app = el.serviceCity;
        const ids = [target];
        const r = el.getBoundingClientRect();
        for (const id of ids) {
          const b = app.layout.buildings[id];
          if (!b) continue;
          const v = app.camera.position.clone().set(b.cx, b.y + b.height * 0.5, b.cz).project(app.camera);
          const x = r.left + (v.x * 0.5 + 0.5) * r.width, y = r.top + (-v.y * 0.5 + 0.5) * r.height;
          if (app.pickAt(x, y) === id) return { x, y };
        }
        return null;
      }, target);
      await page.mouse.move(p.x - 30, p.y - 10);
      await page.mouse.move(p.x, p.y, { steps: 4 });
      await page.waitForTimeout(700);
      await still(page, 'tooltip', { catalog: true });
      await page.mouse.click(p.x, p.y);
      await page.waitForTimeout(700);
      await still(page, 'menu');
    }

    if (want('options')) {
      await page.goto(`${G}/d/service-city/service-city?orgId=1&editPanel=1`);
      await city(page);
      await page.getByPlaceholder('Search options').fill('inventory');
      await page.waitForTimeout(1200);
      await still(page, 'options', { catalog: true });
    }
    await finish(s);
  }

  if (want('tour')) {
    // Auto camera: a touring shot, then the tour cuts to the fire it is told is new.
    const t = await open();
    const { page } = t;
    await page.goto(`${G}/d/service-city/service-city?orgId=1&viewPanel=1&kiosk`);
    await city(page);
    const fire = await burningId(page);
    await page.evaluate((id) => {
      const auto = window.__app().auto;
      auto.settings.minShot = 3.5;
      auto.setEnabled(true);
      auto.urgent = id;
    }, fire);
    await gif(page, 'tour', 10, { from: 3, width: 640, fps: 10, colors: 64, dither: 'none' });
    await finish(t);
  }
}

if (part('demo')) {
  const server = await createServer({ root: ROOT, server: { port: 0 }, logLevel: 'warn' });
  await server.listen();
  const url = server.resolvedUrls.local[0];
  const ready = (page) => page.waitForFunction(() => window.__city?.ready === true, null, { timeout: 240000 }).then(() => page.waitForTimeout(4000));

  if (want('damage-stages')) {
    const s = await open();
    await s.page.goto(`${url}?nogui&debug=damage`);
    await ready(s.page);
    await s.page.evaluate(() => (window.__city.app.labels.settings.mode = 'off'));
    await s.page.waitForTimeout(500);
    await still(s.page, 'damage-stages', { catalog: true });
    await finish(s);
  }

  if (want('walkers')) {
    const s = await open();
    const { page } = s;
    await page.goto(`${url}?nogui`);
    await ready(page);
    // The busiest sidewalk, seen from the side with no building in the way.
    await page.evaluate(() => {
      const { app } = window.__city;
      const THREE = app.camera.position.constructor;
      const ws = app.walkers.sample('walk');
      let best = ws[0], bestN = -1;
      for (const w of ws) {
        const n = ws.filter((o) => o.pos.distanceTo(w.pos) < 3).length;
        if (n > bestN) [best, bestN] = [w, n];
      }
      const target = best.pos.clone().setY(0.2);
      const boxes = Object.values(app.layout.buildings);
      const blocked = (cam) => {
        for (let k = 1; k < 24; k++) {
          const p = cam.clone().lerp(target, k / 24);
          if (boxes.some((b) => Math.abs(p.x - b.cx) < b.w / 2 + 0.2 && Math.abs(p.z - b.cz) < b.d / 2 + 0.2 && p.y < b.y + b.height + 0.2)) return true;
        }
        return false;
      };
      const along = Math.atan2(best.dir.x, best.dir.z);
      const el = 0.5, dist = 6;
      for (const off of [1.1, -1.1, 0.8, -0.8, 1.4, -1.4, 0.5, -0.5, 2, -2]) {
        const az = along + off;
        const cam = new THREE(target.x + Math.sin(az) * Math.cos(el) * dist, target.y + Math.sin(el) * dist, target.z + Math.cos(az) * Math.cos(el) * dist);
        if (!blocked(cam)) return app.lookFrom(target, dist, az, el);
      }
      app.lookFrom(target, dist, along + 1.1, 0.8);
    });
    await page.waitForTimeout(1000);
    await gif(page, 'walkers', 8);
    await finish(s);
  }

  if (want('fire-cycle')) {
    // A healthy mid-size building catches fire from errors, then recovers when they stop.
    const s = await open();
    const { page } = s;
    await page.goto(`${url}?nogui`);
    await ready(page);
    const id = await page.evaluate(() => {
      const c = window.__city;
      c.app.incidents.thresholds.calmSeconds = 1;
      const L = c.app.layout;
      const healthy = c.withCondition('healthy').filter((k) => L.buildings[k].height > 1.2 && L.buildings[k].height < 2.6);
      const id = healthy[Math.floor(healthy.length / 2)];
      c.setView('aerial:' + id);
      return id;
    });
    await page.waitForTimeout(1200);
    let step = 0;
    await gif(page, 'fire-cycle', 10, { fps: 12, colors: 96, dither: 'none', at: async (t) => {
      if (step === 0 && t >= 0.6) {
        step = 1;
        await page.evaluate((id) => window.__city.setMetrics(id, { errorRate: 0.4 }), id);
      } else if (step === 1 && t >= 4.8) {
        step = 2;
        await page.evaluate((id) => window.__city.setMetrics(id, { errorRate: 0.001, p95ms: 80 }), id);
      }
    } });
    await finish(s);
  }

  if (want('demo')) {
    const s = await open();
    await s.page.goto(`${url}`);
    await ready(s.page);
    await still(s.page, 'demo');
    await finish(s);
  }
  await server.close();
}

await browser.close();
if (!process.env.MEDIA_KEEP) fs.rmSync(TMP, { recursive: true, force: true });
