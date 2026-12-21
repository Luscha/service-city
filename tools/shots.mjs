// Starts the Vite dev server, drives the app with Playwright and writes screenshots to shots/.
// Run: node tools/shots.mjs [query-string]   e.g. node tools/shots.mjs "data=7&n=45&seed=1"
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const query = process.argv[2] ?? '';
const only = process.argv.slice(3);

const server = await createServer({ root: ROOT, server: { port: 0 }, logLevel: 'warn' });
await server.listen();
const url = server.resolvedUrls.local[0];

// Hardware GL through ANGLE/EGL when a GPU is present; SHOTS_GL=swiftshader forces the software path.
const GL = process.env.SHOTS_GL === 'swiftshader'
  ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
  : ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu'];
const browser = await chromium.launch({ args: [...GL, '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const problems = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`);
});
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
if (process.env.VERBOSE) page.on('console', (m) => console.log('[page]', m.type(), m.text()));

await page.goto(`${url}?nogui&${query}`);
try {
  await page.waitForFunction(() => window.__city?.ready === true, null, { timeout: 240000 });
} catch (e) {
  await page.screenshot({ path: path.join(OUT, 'failed.png') });
  console.log('not ready:', e.message, '\n', problems.join('\n'));
  await browser.close();
  await server.close();
  process.exit(1);
}
const settle = (ms) => page.waitForTimeout(ms);
const shot = async (name) => {
  if (only.length && !only.includes(name)) return;
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log('wrote', name);
};

await settle(4000);
await page.evaluate(() => window.__city.setView('overview'));
await settle(1500);
await shot('overview');

await page.evaluate(() => window.__city.setView('skyline'));
await settle(1500);
await shot('skyline');

await page.evaluate(() => window.__city.setView('street'));
await settle(2500);
await shot('street');

await page.evaluate(() => window.__city.setView('walker'));
await settle(300);
await shot('walker');

await settle(6000);
await page.evaluate(() => window.__city.setView('bench'));
await settle(300);
await shot('bench');

await page.evaluate(() => window.__city.setView('plaza'));
await settle(1500);
await shot('plaza');

const before = await page.evaluate(() => window.__city.snapshot());
const added = await page.evaluate(() => window.__city.addServices(5));
await page.evaluate(() => window.__city.setView('overview'));
await settle(2500);
await shot('after-add-5');
const after = await page.evaluate(() => window.__city.snapshot());
const moved = Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
console.log('added', added, 'moved', moved.length);

// Fire: the seeded dataset has burning, smoking and burnt-out buildings.
await page.evaluate(() => window.__city.setView('overview'));
await settle(2500);
await shot('fire-overview');
const burning = await page.evaluate(() => window.__city.withCondition('burning'));
const burnt = await page.evaluate(() => window.__city.withCondition('burnt'));
console.log('burning', burning, 'burnt', burnt);
if (burning[0]) {
  await page.evaluate((id) => window.__city.setView('building:' + id), burning[0]);
  await settle(7000);
  await shot('fire-close');
  await page.evaluate((id) => window.__city.setView('aerial:' + id), burning[0]);
  await settle(800);
  await shot('fire-aerial');
}
if (burnt[0]) {
  await page.evaluate((id) => window.__city.setView('building:' + id), burnt[0]);
  await settle(1500);
  await shot('burnt');
}
if (burning[0]) {
  await page.evaluate((id) => window.__city.setMetrics(id, { errorRate: 0.001, p95ms: 80 }), burning[0]);
  await page.evaluate((id) => window.__city.setView('building:' + id), burning[0]);
  await settle(6500);
  await shot('fire-recovering');
}

await page.evaluate(() => window.__city.app.env.setHour(18.4));
await page.evaluate(() => window.__city.setView('plaza'));
await settle(800);
await shot('evening');
await page.evaluate(() => window.__city.app.env.setHour(10.5));

await page.evaluate(() => window.__city.setView('overview'));
const fps = await page.evaluate(() => window.__city.fps(4000));
const stats = await page.evaluate(() => window.__city.stats());
// Load test: at least five buildings on fire.
for (let k = 0; k < 8 && (await page.evaluate(() => window.__city.withCondition('burning').length)) < 5; k++) await page.evaluate(() => window.__city.randomIncident());
await settle(5000);
const fireFps = await page.evaluate(() => window.__city.fps(4000));
const fireStats = await page.evaluate(() => window.__city.stats());
console.log('fps with fires (overview, rAF)', fireFps.toFixed(1), JSON.stringify(fireStats.fire), 'walkers', fireStats.active);
const b0 = await page.evaluate(() => window.__city.withCondition('burning')[0]);
await page.evaluate((id) => window.__city.setView('aerial:' + id), b0);
await settle(1500);
const fireFpsClose = await page.evaluate(() => window.__city.fps(4000));
console.log('fps with fires (close aerial)', fireFpsClose.toFixed(1), JSON.stringify((await page.evaluate(() => window.__city.stats())).fire));
console.log('fps (overview, rAF)', fps.toFixed(1));
console.log('stats', JSON.stringify(stats));
console.log(problems.length ? `console problems:\n${[...new Set(problems)].join('\n')}` : 'console clean');

// Damage stages of one model side by side.
if (!only.length || only.includes('damage-stages')) {
  const dpage = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  dpage.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(`${m.type()}: ${m.text()}`));
  await dpage.goto(`${url}?nogui&debug=damage`);
  await dpage.waitForFunction(() => window.__city?.ready === true, null, { timeout: 240000 });
  await dpage.waitForTimeout(9000);
  await dpage.screenshot({ path: path.join(OUT, 'damage-stages.png') });
  console.log('wrote damage-stages');
  await dpage.close();
}
console.log(problems.length ? `console problems (all pages):\n${[...new Set(problems)].join('\n')}` : 'console clean (all pages)');
await browser.close();
await server.close();
