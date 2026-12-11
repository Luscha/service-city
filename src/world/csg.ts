import * as THREE from 'three';
import { Brush, Evaluator, SUBTRACTION } from 'three-bvh-csg';
import { mulberry32 } from '../util/hash';

const cache = new Map<string, Promise<THREE.BufferGeometry>>();

/** Run `fn` when the main thread is idle, so a CSG cut never lands inside a frame. */
function idle<T>(fn: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const run = () => {
      try {
        resolve(fn());
      } catch (e) {
        reject(e);
      }
    };
    const w = globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
    if (w.requestIdleCallback) w.requestIdleCallback(run, { timeout: 1500 });
    else setTimeout(run, 30);
  });
}

/**
 * Burnt-out shell: the model geometry with a few seeded chunks bitten out of its roof corners and
 * top edges. The result has two groups: 0 = original surface, 1 = the new cut faces (give that
 * group a charred material). Cached per model and seed.
 */
export function cutGeometry(modelId: string, geometry: THREE.BufferGeometry, seed: number): Promise<THREE.BufferGeometry> {
  const key = `${modelId}#${seed}`;
  let p = cache.get(key);
  if (!p) {
    p = idle(() => {
      const src = geometry.index ? geometry.toNonIndexed() : geometry.clone();
      for (const name of Object.keys(src.attributes)) if (!['position', 'normal', 'uv'].includes(name)) src.deleteAttribute(name);
      src.computeBoundingBox();
      const box = src.boundingBox!;
      const size = box.getSize(new THREE.Vector3());
      const rnd = mulberry32(seed);
      const evaluator = new Evaluator();
      evaluator.attributes = ['position', 'uv', 'normal'];
      evaluator.useGroups = true;
      let result = new Brush(src);
      result.updateMatrixWorld();
      const cuts = 2 + Math.floor(rnd() * 2);
      for (let k = 0; k < cuts; k++) {
        const s = Math.min(size.x, size.z);
        const cutter = new Brush(new THREE.BoxGeometry(s * (0.45 + rnd() * 0.35), size.y * (0.25 + rnd() * 0.3), s * (0.45 + rnd() * 0.35)));
        const cx = rnd() < 0.5 ? box.min.x : box.max.x;
        const cz = rnd() < 0.5 ? box.min.z : box.max.z;
        const along = rnd();
        // Alternate between corners and points along a top edge.
        const x = k % 2 ? cx : box.min.x + size.x * along;
        const z = k % 2 ? box.min.z + size.z * along : cz;
        cutter.position.set(x, box.max.y - size.y * 0.06, z);
        cutter.rotation.set((rnd() - 0.5) * 0.9, rnd() * Math.PI, (rnd() - 0.5) * 0.9);
        cutter.updateMatrixWorld();
        result = evaluator.evaluate(result, cutter, SUBTRACTION);
        result.updateMatrixWorld();
      }
      const out = result.geometry;
      // The evaluator labels groups by brush material index; ensure every cut face uses group 1.
      out.groups.forEach((g, i) => (g.materialIndex = i === 0 ? 0 : 1));
      out.computeBoundingSphere();
      return out;
    });
    cache.set(key, p);
  }
  return p;
}
