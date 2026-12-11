import * as THREE from 'three';
import type { DecorItem } from '../layout/types';
import type { AssetLibrary } from './assets';

export interface InstanceOptions {
  castShadow?: boolean;
  receiveShadow?: boolean;
  /** Per-model override, e.g. flat road tiles never cast. */
  cast?: (model: string) => boolean;
}

const tmpQ = new THREE.Quaternion();
const tmpS = new THREE.Vector3();
const tmpP = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export function itemMatrix(it: DecorItem, out = new THREE.Matrix4()): THREE.Matrix4 {
  tmpQ.setFromAxisAngle(UP, it.ry);
  if (typeof it.s === 'number') tmpS.setScalar(it.s);
  else tmpS.set(it.s[0], it.s[1], it.s[2]);
  return out.compose(tmpP.set(it.x, it.y, it.z), tmpQ, tmpS);
}

/** One InstancedMesh per (model, mesh part). Bounding spheres are recomputed so culling works. */
export function buildInstanced(lib: AssetLibrary, items: DecorItem[], opts: InstanceOptions = {}): THREE.Group {
  const group = new THREE.Group();
  const byModel = new Map<string, DecorItem[]>();
  for (const it of items) (byModel.get(it.model) ?? byModel.set(it.model, []).get(it.model)!).push(it);
  const m = new THREE.Matrix4();
  const world = new THREE.Matrix4();
  for (const [model, list] of byModel) {
    if (!lib.has(model)) continue;
    const proto = lib.get(model);
    const cast = opts.cast ? opts.cast(model) : opts.castShadow ?? true;
    for (const part of proto.parts) {
      const mesh = new THREE.InstancedMesh(part.geometry, part.material, list.length);
      list.forEach((it, k) => {
        itemMatrix(it, m);
        world.multiplyMatrices(m, part.matrix);
        mesh.setMatrixAt(k, world);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.computeBoundingBox();
      mesh.castShadow = cast;
      mesh.receiveShadow = opts.receiveShadow ?? true;
      mesh.name = model;
      group.add(mesh);
    }
  }
  return group;
}

/** Instanced meshes share asset geometry, so only the instance buffers are released. */
export function disposeInstanced(group: THREE.Object3D): void {
  group.traverse((o) => {
    if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
  });
  group.removeFromParent();
}
