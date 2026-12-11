import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MODELS } from '../layout/models.gen';

export interface Part {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  /** Mesh transform relative to the model root. */
  matrix: THREE.Matrix4;
}

export interface Proto {
  id: string;
  scene: THREE.Object3D;
  parts: Part[];
  animations: THREE.AnimationClip[];
}

/**
 * Loads models by catalog id (e.g. "kenney-city-kit-roads/road-straight") relative to `baseUrl`,
 * once each. Kenney materials are shared per file, so instancing per part keeps draw calls low.
 */
export class AssetLibrary {
  private loader = new GLTFLoader();
  private cache = new Map<string, Promise<Proto>>();
  private ready = new Map<string, Proto>();

  constructor(private baseUrl: string, private maxAnisotropy = 4) {}

  url(id: string): string {
    const info = MODELS[id];
    const file = info ? info.file : `${id}.glb`;
    return `${this.baseUrl.replace(/\/$/, '')}/${file}`;
  }

  load(id: string): Promise<Proto> {
    let p = this.cache.get(id);
    if (!p) {
      p = this.loader.loadAsync(this.url(id)).then((gltf) => {
        const proto = this.prepare(id, gltf);
        this.ready.set(id, proto);
        return proto;
      });
      this.cache.set(id, p);
    }
    return p;
  }

  async loadAll(ids: Iterable<string>): Promise<void> {
    await Promise.all([...new Set(ids)].map((id) => this.load(id)));
  }

  get(id: string): Proto {
    const p = this.ready.get(id);
    if (!p) throw new Error(`asset not loaded: ${id}`);
    return p;
  }

  has(id: string): boolean {
    return this.ready.has(id);
  }

  /** Frees every loaded model's geometry, materials and textures (building clones share them). */
  dispose(): void {
    const textures = new Set<THREE.Texture>();
    for (const proto of this.ready.values()) {
      proto.scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry.dispose();
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          for (const v of Object.values(m)) if ((v as THREE.Texture)?.isTexture) textures.add(v as THREE.Texture);
          m.dispose();
        }
      });
    }
    for (const t of textures) t.dispose();
    this.ready.clear();
    this.cache.clear();
  }

  private prepare(id: string, gltf: GLTF): Proto {
    const scene = gltf.scene;
    scene.updateMatrixWorld(true);
    const parts: Part[] = [];
    scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) this.tuneMaterial(m);
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) return;
      parts.push({ geometry: mesh.geometry, material: mats[0], matrix: mesh.matrixWorld.clone() });
    });
    return { id, scene, parts, animations: gltf.animations };
  }

  private tuneMaterial(m: THREE.Material): void {
    const sm = m as THREE.MeshStandardMaterial;
    if (sm.map) {
      sm.map.anisotropy = this.maxAnisotropy;
      sm.map.colorSpace = THREE.SRGBColorSpace;
    }
    if ('metalness' in sm) {
      sm.metalness = 0;
      sm.roughness = Math.max(sm.roughness, 0.85);
    }
  }
}
