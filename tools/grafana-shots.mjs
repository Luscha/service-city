// Screenshots and checks of the panel inside the local Grafana (grafana-plugin/dev, must be up).
// Run: node tools/grafana-shots.mjs [only...]   writes shots/grafana-*.png
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'shots');
const env = Object.fromEntries(
  fs.readFileSync(path.join(ROOT, 'grafana-plugin/dev/.state/env'), 'utf8').trim().split('\n').map((l) => l.split('=')),
);
const G = `http://127.0.0.1:${env.GRAFANA_PORT}`;
const only = process.argv.slice(2);
const want = (n) => !only.length || only.includes(n);

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist'] });
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await ctx.newPage();
const consoleLines = [];
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && consoleLines.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => consoleLines.push(`pageerror: ${e.message}\n${e.stack ?? ''}`));
page.on('requestfailed', (r) => consoleLines.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));
page.on('response', (r) => r.status() >= 400 && consoleLines.push(`http ${r.status()}: ${r.url()}`));

const shot = async (name) => {
  await page.screenshot({ path: path.join(OUT, `grafana-${name}.png`) });
  console.log('wrote', `shots/grafana-${name}.png`);
};

/** Wait until every city panel on the page has a layout and has rendered a while. */
async function waitCity(n = 1) {
  await page.waitForFunction(
    (n) => {
      const els = [...document.querySelectorAll('[data-service-city]')];
      return els.length >= n && els.every((e) => e.serviceCity?.layout && e.serviceCity?.walkers);
    },
    n,
    { timeout: 180000 },
  );
  await page.waitForTimeout(5000);
}

/** Page position of a building's middle, choosing an incident if there is one. */
async function buildingPoint(prefer = ['burning', 'burnt', 'warning']) {
  return page.evaluate((prefer) => {
    const el = document.querySelector('[data-service-city]');
    const app = el.serviceCity;
    const inc = [...app.incidents.incidents];
    let id = null;
    for (const c of prefer) {
      id = inc.find(([, v]) => v.condition === c)?.[0];
      if (id) break;
    }
    const L = app.layout;
    const ids = id ? [id] : Object.keys(L.buildings).sort((a, b) => L.buildings[b].height - L.buildings[a].height);
    const r = el.getBoundingClientRect();
    for (const cand of ids) {
      const b = L.buildings[cand];
      const v = app.camera.position.clone();
      v.set(b.cx, b.y + b.height * 0.5, b.cz).project(app.camera);
      const x = r.left + (v.x * 0.5 + 0.5) * r.width, y = r.top + (-v.y * 0.5 + 0.5) * r.height;
      if (app.pickAt(x, y) === cand) return { id: cand, x, y };
    }
    return null;
  }, prefer);
}

async function fps(ms = 5000) {
  return page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        let n = 0;
        const t0 = performance.now();
        const f = () => (performance.now() - t0 < ms ? (n++, requestAnimationFrame(f)) : resolve((n * 1000) / (performance.now() - t0)));
        requestAnimationFrame(f);
      }),
    ms,
  );
}

const results = {};

await page.goto(`${G}/d/service-city/service-city?orgId=1`);
await waitCity(1);
await page.waitForTimeout(4000);
if (want('dashboard')) await shot('dashboard');
results.dashboard = await page.evaluate(() => {
  const app = document.querySelector('[data-service-city]').serviceCity;
  const cond = {};
  for (const v of app.incidents.incidents.values()) cond[v.condition] = (cond[v.condition] ?? 0) + 1;
  const districts = {};
  for (const s of app.dataset.services) districts[s.namespace] = (districts[s.namespace] ?? 0) + 1;
  return { services: app.dataset.services.length, edges: app.dataset.edges.length, districts, conditions: cond, tiers: app.dataset.services.reduce((a, s) => ((a[s.tier] = (a[s.tier] ?? 0) + 1), a), {}) };
});
results.fpsDashboard = await fps();
results.frameMs = await page.evaluate(() => document.querySelector('[data-service-city]').serviceCity.frameMs);
results.draw = await page.evaluate(() => {
  const r = document.querySelector('[data-service-city]').serviceCity.renderer.info.render;
  return { calls: r.calls, tris: r.triangles };
});

if (want('tooltip') || want('menu') || want('explore')) {
  const p = await buildingPoint();
  results.hovered = p?.id;
  await page.mouse.move(p.x - 30, p.y - 10);
  await page.mouse.move(p.x, p.y, { steps: 4 });
  await page.waitForTimeout(600);
  if (want('tooltip')) await shot('tooltip');
  await page.mouse.click(p.x, p.y);
  await page.waitForTimeout(600);
  if (want('menu')) await shot('menu');
  if (want('explore')) {
    const link = page.locator('a', { hasText: 'View traces' }).first();
    const href = await link.getAttribute('href');
    results.tracesLink = href;
    await link.click();
    await page.waitForURL(/\/explore/, { timeout: 30000 });
    await page.waitForTimeout(9000);
    await shot('explore-traces');
  }
}

if (want('labels-incidents')) {
  await page.goto(`${G}/d/service-city/service-city?orgId=1&viewPanel=1`);
  await waitCity(1);
  // Close in on the worst incident so its tag reads at a glance.
  await page.evaluate(() => {
    const app = document.querySelector('[data-service-city]').serviceCity;
    const order = ['burning', 'burnt', 'warning'];
    const inc = [...app.incidents.incidents].sort((a, b) => order.indexOf(a[1].condition) - order.indexOf(b[1].condition));
    const id = inc.find(([, v]) => order.includes(v.condition))?.[0];
    const b = id && app.layout.buildings[id];
    if (b) app.lookFrom(app.camera.position.clone().set(b.cx, 0.5, b.cz), 26, 0.6, 0.62);
  });
  await page.waitForTimeout(2500);
  await shot('labels-incidents');
}

if (want('two-panels') || want('labels-red')) {
  await page.goto(`${G}/d/service-city-pair/service-city-two-panels?orgId=1`);
  await waitCity(2);
  await page.waitForTimeout(6000);
  // Catch the touring panel inside a shot, not halfway through a transition.
  await page
    .waitForFunction(() => {
      const a = [...document.querySelectorAll('[data-service-city]')].map((e) => e.serviceCity.auto).find((x) => x.settings.enabled);
      return a && a.track && a.t > a.track.trans + 1.5;
    }, null, { timeout: 30000 })
    .catch(() => {});
  if (want('two-panels')) await shot('two-panels');
  results.fpsTwoPanels = await fps();
  if (want('labels-red')) {
    await page.goto(`${G}/d/service-city-pair/service-city-two-panels?orgId=1&viewPanel=1`);
    await waitCity(1);
    await page.waitForTimeout(3000);
    await shot('labels-red');
  }
}

if (want('options')) {
  await page.goto(`${G}/d/service-city/service-city?orgId=1&editPanel=1`);
  await waitCity(1);
  await page.waitForTimeout(2000);
  await shot('options');
  // The "Layout stability" group: the live first-seen order is offered for freezing.
  await page.getByPlaceholder('Search options').fill('frozen');
  await page.waitForTimeout(800);
  results.freezeEnabled = await page.getByRole('button', { name: 'Freeze current city' }).isEnabled();
  await shot('options-frozen');
}

if (want('lifecycle')) {
  // Off-screen and hidden-tab pausing, then disposal on navigating away (SPA, no reload).
  await page.setViewportSize({ width: 1600, height: 360 });
  await page.goto(`${G}/d/service-city/service-city?orgId=1`);
  await waitCity(1);
  const lc = {};
  lc.renderingOnScreen = await page.evaluate(() => document.querySelector('[data-service-city]').serviceCity.rendering);
  // Move the panel's box out of the viewport (the dashboard is too short to scroll it fully away).
  await page.evaluate(() => (document.querySelector('[data-service-city]').style.transform = 'translateY(-4000px)'));
  await page.waitForTimeout(800);
  lc.renderingScrolledAway = await page.evaluate(() => {
    const el = document.querySelector('[data-service-city]');
    const r = el.getBoundingClientRect();
    return { rendering: el.serviceCity.rendering, top: Math.round(r.top), bottom: Math.round(r.bottom), viewport: innerHeight };
  });
  await page.evaluate(() => (document.querySelector('[data-service-city]').style.transform = ''));
  await page.waitForTimeout(800);
  lc.renderingBack = await page.evaluate(() => document.querySelector('[data-service-city]').serviceCity.rendering);
  lc.renderingTabHidden = await page.evaluate(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    const r = document.querySelector('[data-service-city]').serviceCity.rendering;
    delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
    return r;
  });
  await page.evaluate(() => (window.__lastCity = document.querySelector('[data-service-city]').serviceCity));
  await page.getByRole('link', { name: 'Dashboards' }).first().click();
  await page.waitForTimeout(1500);
  lc.afterNavigate = await page.evaluate(() => {
    const a = window.__lastCity;
    return { canvases: document.querySelectorAll('canvas').length, contextLost: a.renderer.getContext().isContextLost(), rendering: a.rendering, sceneChildren: a.scene.children.length, labelsAttached: a.labels.root.isConnected };
  });
  results.lifecycle = lc;
}

results.console = [...new Set(consoleLines)];
console.log(JSON.stringify(results, null, 1));
await browser.close();
