// Kenney Nature Kit GLBs are authored for Kenney's own viewer: metallicFactor=1 (renders black in
// three.js without an env map) and base colours that are sRGB values stored as linear (washed out).
// This patches materials in place: metallic 0, sRGB->linear colours, and greens/teals pulled
// toward the City Kits' palette (#61cb8b roofs). Idempotent via material extras.
// Run: node tools/fix-nature-kit.mjs
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/kenney-nature-kit/models');
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const GREENS = { grass: '#74d07e', leafsGreen: '#4fc27f', leafsDark: '#3aa779' };

let n = 0;
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.glb'))) {
  const doc = await io.read(path.join(dir, f));
  let changed = false;
  for (const m of doc.getRoot().listMaterials()) {
    if (m.getExtras().cityFix) continue;
    const [r, g, b, a] = m.getBaseColorFactor();
    const rgb = GREENS[m.getName()] ? hex(GREENS[m.getName()]) : [r, g, b];
    m.setBaseColorFactor([...rgb.map(toLinear), a]).setMetallicFactor(0).setExtras({ ...m.getExtras(), cityFix: true });
    changed = true;
  }
  if (changed) { await io.write(path.join(dir, f), doc); n++; }
}
console.log(`patched ${n} files`);
