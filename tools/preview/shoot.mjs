// Serves the project root and screenshots tools/preview/index.html per sheet.
// Run: node tools/preview/shoot.mjs [sheet ...]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream' };
const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
}).listen(0);
const port = server.address().port;

const sheets = process.argv.slice(2).length ? process.argv.slice(2) :
  ['building-small', 'building-mid', 'building-tall', 'building-special', 'road', 'nature', 'prop', 'vehicle', 'character', 'effect', 'scale'];
const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
for (const s of sheets) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.on('console', (m) => m.type() === 'error' && console.log(s, 'console:', m.text()));
  page.on('pageerror', (e) => console.log(s, 'pageerror:', e.message));
  await page.goto(`http://localhost:${port}/tools/preview/index.html?sheet=${s}`);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 120000 });
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const h = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: 1600, height: Math.max(h, 400) });
  await page.screenshot({ path: path.join(ROOT, 'tools/preview', `contact-${s}.png`), fullPage: true });
  console.log('wrote', s);
  await page.close();
}
await browser.close();
server.close();
