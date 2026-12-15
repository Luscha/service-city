// Inputs of the shipped sprite atlas, hashed so a test can tell when the atlas is stale.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CODE = ['src/app/sprites.ts', 'src/world/environment.ts', 'src/world/assets.ts'];
const PACKS = ['kenney-mini-characters/', 'kenney-car-kit/'];

/** sha256 over the sprite code, the character and car model files, and the three.js version. */
export function spriteSourceHash(root) {
  const shipped = JSON.parse(fs.readFileSync(path.join(root, 'grafana-plugin/assets-manifest.json'), 'utf8')).files;
  const files = [...CODE, ...shipped.filter((f) => PACKS.some((p) => f.startsWith(p))).map((f) => `assets/${f}`)].sort();
  const h = crypto.createHash('sha256');
  h.update(`three@${JSON.parse(fs.readFileSync(path.join(root, 'node_modules/three/package.json'), 'utf8')).version}\n`);
  for (const f of files) {
    h.update(`${f}\n`);
    h.update(fs.readFileSync(path.join(root, f)));
  }
  return h.digest('hex');
}
