// Lists the asset files the city can actually load, for shipping only those with the Grafana plugin.
// Union of (a) model ids produced by the real code paths (building pools over every input, layouts of
// many generated cities with their terrain scatter, fire/car/character lists) and (b) every quoted
// name in src/ that is a catalog model under some pack. Each model then pulls in its .bin/textures.
// Run: node tools/asset-manifest.mjs [out.json]   (default grafana-plugin/assets-manifest.json)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'assets');
const out = path.resolve(process.argv[2] ?? path.join(ROOT, 'grafana-plugin/assets-manifest.json'));

const server = await createServer({ root: ROOT, logLevel: 'warn', server: { middlewareMode: true }, appType: 'custom' });
const load = (p) => server.ssrLoadModule(p);
const { MODELS } = await load('/src/layout/models.gen.ts');
const { buildingPool, fillerPool } = await load('/src/layout/buildings.ts');
const { createLayout } = await load('/src/layout/layout.ts');
const { generateDataset, addRandomService } = await load('/src/model/fake.ts');
const { layoutModels } = await load('/src/world/city.ts');
const { Terrain } = await load('/src/world/terrain.ts');
const { FIRE_MODELS } = await load('/src/world/fire.ts');
const { CAR_MODELS } = await load('/src/npc/cars.ts');
const { CIVILIANS } = await load('/src/npc/characters.ts');
const { SPRITES } = await load('/src/world/particles.ts');
const { SERVICE_KINDS } = await load('/src/model/types.ts');

const ids = new Set([...FIRE_MODELS, ...CAR_MODELS, 'kenney-car-kit/firetruck', ...CIVILIANS]);
const styles = ['downtown', 'commercial', 'residential', 'industrial'];
for (const k of SERVICE_KINDS) for (const s of styles) for (let t = 0; t <= 4; t++) buildingPool(k, s, t).forEach((m) => ids.add(m));
for (const s of styles) for (const d of [0, 10, 20, 40]) for (let h = 0; h < 6; h++) fillerPool(s, d, h).forEach((m) => ids.add(m));
const ROADS = ['road-straight', 'road-crossing', 'road-bend-square', 'road-intersection', 'road-crossroad', 'road-end', 'road-square'];
ROADS.forEach((r) => ids.add(`kenney-city-kit-roads/${r}`));
for (let seed = 1; seed <= 24; seed++) {
  let ds = generateDataset(seed, 20 + (seed % 5) * 13);
  for (let k = 0; k < 4; k++) ds = addRandomService(ds, seed * 100 + k);
  const layout = createLayout(ds.services);
  layoutModels(layout).forEach((m) => ids.add(m));
  new Terrain(layout).scatter().forEach((s) => ids.add(s.model));
}
const packs = [...new Set(Object.keys(MODELS).map((k) => k.split('/')[0]))];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
for (const f of walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.ts') && !f.endsWith('.gen.ts'))) {
  for (const [, tok] of fs.readFileSync(f, 'utf8').matchAll(/'([A-Za-z0-9_\-]+)'/g)) for (const p of packs) if (MODELS[`${p}/${tok}`]) ids.add(`${p}/${tok}`);
}
await server.close();

const files = new Set();
for (const id of ids) {
  const info = MODELS[id];
  if (!info) throw new Error(`model not in catalog: ${id}`);
  files.add(info.file);
  const abs = path.join(ASSETS, info.file);
  const buf = fs.readFileSync(abs);
  let json;
  if (abs.endsWith('.glb')) {
    const len = buf.readUInt32LE(12);
    json = JSON.parse(buf.subarray(20, 20 + len).toString('utf8'));
  } else json = JSON.parse(buf.toString('utf8'));
  for (const r of [...(json.buffers ?? []), ...(json.images ?? [])]) {
    if (r.uri && !r.uri.startsWith('data:')) files.add(path.posix.join(path.posix.dirname(info.file), decodeURIComponent(r.uri)));
  }
}
for (const s of SPRITES) files.add(`kenney-particle-pack/sprites/${s}.png`);
for (const f of files) if (!fs.existsSync(path.join(ASSETS, f))) throw new Error(`missing asset file ${f}`);
const list = [...files].sort();
const bytes = list.reduce((a, f) => a + fs.statSync(path.join(ASSETS, f)).size, 0);
const usedPacks = [...new Set(list.map((f) => f.split('/')[0]))].sort();
fs.writeFileSync(out, JSON.stringify({ generatedBy: 'tools/asset-manifest.mjs', models: ids.size, packs: usedPacks, files: list }, null, 1) + '\n');
console.log(`${ids.size} models, ${list.length} files, ${(bytes / 1e6).toFixed(1)} MB -> ${path.relative(ROOT, out)}`);
