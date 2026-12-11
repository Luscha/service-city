// Auto camera and labels: screenshots plus a smoothness/clearance check of the tour.
// Run: node tools/shots-auto.mjs [seconds]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const seconds = Number(process.argv[2] ?? 90);

const server = await createServer({ root: ROOT, server: { port: 0 }, logLevel: 'warn' });
await server.listen();
const url = server.resolvedUrls.local[0];
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const problems = [];
page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && problems.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));

await page.goto(`${url}?nogui&auto=1&labels=incidents`);
await page.waitForFunction(() => window.__city?.ready === true, null, { timeout: 240000 });

// Record the camera every frame: speed changes (jitter), and whether it is ever inside a building.
await page.evaluate(() => {
  const c = window.__city;
  const rec = (window.__rec = { n: 0, maxJerk: 0, inside: 0, below: 0, kinds: {}, focus: {}, prevV: null, prevP: null, minHeight: Infinity });
  const boxes = () => [...Object.values(c.app.layout.buildings), ...c.app.layout.fillers];
  let last = performance.now();
  const f = () => {
    const now = performance.now();
    const slow = now - last > 40;
    last = now;
    const p = c.app.camera.position.clone();
    const L = c.app.layout;
    if (rec.prevP) {
      const v = p.clone().sub(rec.prevP);
      const j = v.clone().sub(rec.prevV ?? v).length();
      if (!slow && rec.prevV && j > rec.maxJerk) {
        rec.maxJerk = j;
        rec.jerkAt = `${c.auto.kind} ${c.auto.focus ?? ''}`;
      }
      rec.prevV = v;
    }
    rec.prevP = p;
    for (const b of boxes()) if (Math.abs(p.x - b.cx) < b.w / 2 && Math.abs(p.z - b.cz) < b.d / 2 && p.y < b.y + b.height) rec.inside++;
    const g = c.app.city.terrain?.height(p.x, p.z) ?? 0;
    if (p.y < g + 0.1) rec.below++;
    rec.minHeight = Math.min(rec.minHeight, p.y - g);
    const k = c.auto.kind;
    if (k) rec.kinds[k] = (rec.kinds[k] ?? 0) + 1;
    if (c.auto.focus && k === 'incident') rec.focus[c.auto.focus] = (rec.focus[c.auto.focus] ?? 0) + 1;
    rec.n++;
    if (L) requestAnimationFrame(f);
  };
  requestAnimationFrame(f);
});

const shots = [];
const t0 = Date.now();
let k = 0;
while ((Date.now() - t0) / 1000 < seconds) {
  await page.waitForTimeout(1000);
  const st = await page.evaluate(() => ({ kind: window.__city.auto.kind, focus: window.__city.auto.focus }));
  const tag = `${st.kind}${st.focus ? ':' + st.focus : ''}`;
  if (st.kind && !shots.some((s) => s.startsWith(st.kind)) && (Date.now() - t0) / 1000 > 6) {
    // Past the transition, so the picture shows the shot itself.
    await page.waitForFunction(() => {
      const a = window.__city.auto;
      return !a.track || a.t > a.track.trans + 1.5;
    }, null, { timeout: 20000 }).catch(() => {});
    const name = `auto-${st.kind}`;
    await page.screenshot({ path: path.join(OUT, `${name}.png`) });
    shots.push(tag);
    console.log('wrote', name, tag);
  }
  k++;
}
// Input pauses the tour, idle resumes it.
await page.mouse.move(800, 450);
await page.mouse.down();
await page.mouse.move(900, 470, { steps: 5 });
await page.mouse.up();
const pausedNow = await page.evaluate(() => !window.__city.auto.active);
const rec = await page.evaluate(() => {
  const r = window.__rec;
  return { frames: r.n, maxJerk: r.maxJerk, jerkAt: r.jerkAt, inside: r.inside, below: r.below, kinds: r.kinds, focus: r.focus, minHeight: r.minHeight };
});
console.log('paused after drag:', pausedNow);
console.log(JSON.stringify(rec));

await page.goto(`${url}?nogui&labels=red`);
await page.waitForFunction(() => window.__city?.ready === true, null, { timeout: 240000 });
await page.waitForTimeout(3000);
await page.screenshot({ path: path.join(OUT, 'labels-red.png') });
await page.evaluate(() => window.__city.setView('plaza'));
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(OUT, 'labels-red-close.png') });
console.log(problems.length ? `console problems:\n${[...new Set(problems)].join('\n')}` : 'console clean');
await browser.close();
await server.close();
