import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { BuildingPlacement, CityLayout, DecorItem, RoadShape, RoadTile } from '../layout/types';
import type { BuildingState } from '../model/types';
import type { AssetLibrary } from './assets';
import { buildGround } from './ground';
import { buildInstanced, disposeInstanced } from './instancing';
import { Terrain } from './terrain';

const ROAD_MODEL: Record<RoadShape, string> = {
  straight: 'kenney-city-kit-roads/road-straight',
  crossing: 'kenney-city-kit-roads/road-crossing',
  bend: 'kenney-city-kit-roads/road-bend-square',
  tee: 'kenney-city-kit-roads/road-intersection',
  cross: 'kenney-city-kit-roads/road-crossroad',
  end: 'kenney-city-kit-roads/road-end',
  single: 'kenney-city-kit-roads/road-square',
};

export interface BuildingView {
  placement: BuildingPlacement;
  object: THREE.Object3D;
  state: BuildingState;
  /** 0..1 pop-in progress for freshly added buildings. */
  appear: number;
  /** Material set in use: normal, unlit (silent service) or bare grey (no traces). */
  look?: Look;
}

export type Look = 'lit' | 'dark' | 'unmonitored';

/** Every model a layout references (for preloading). */
export function layoutModels(layout: CityLayout): Set<string> {
  const ids = new Set<string>();
  for (const r of layout.roads) ids.add(ROAD_MODEL[r.shape]);
  for (const d of layout.decor) ids.add(d.model);
  for (const d of layout.parked) ids.add(d.model);
  for (const b of Object.values(layout.buildings)) ids.add(b.model);
  for (const b of layout.fillers) ids.add(b.model);
  return ids;
}

/**
 * Three.js view of a CityLayout. Static dressing is rebuilt wholesale on each update (it is all
 * instanced and cheap); buildings are diffed by service id so existing ones are never touched.
 */
export class CityView {
  readonly root = new THREE.Group();
  readonly buildings = new Map<string, BuildingView>();
  private staticLayer: THREE.Group | null = null;
  private terrainLayer: THREE.Group | null = null;
  terrain: Terrain | null = null;
  /** City roads plus the roads leaving town, as rendered and driven on. */
  roadTiles: RoadTile[] = [];
  /** Main-thread time of the last update() after its models had loaded, ms. */
  buildMs = 0;

  /** Variant materials per look, shared by every building in that look; and the way back. */
  private variants: Record<Exclude<Look, 'lit'>, Map<THREE.Material, THREE.Material>> = { dark: new Map(), unmonitored: new Map() };
  private sourceOf = new Map<THREE.Material, THREE.Material>();
  private scaffoldMaterial: THREE.MeshStandardMaterial | null = null;
  /** Every scaffold in one mesh (one draw call, plus one for shadows), rebuilt when the set changes. */
  private scaffolds: THREE.Mesh | null = null;
  private scaffoldParts = new Map<string, { placement: BuildingPlacement; geo: THREE.BufferGeometry }>();
  private scaffoldsDirty = false;

  constructor(private lib: AssetLibrary) {
    this.root.name = 'city';
  }

  /** A silent service: lights out (dimmed, cooled materials). */
  setDark(id: string, dark: boolean): void {
    const v = this.buildings.get(id);
    if (!v || (v.look ?? 'lit') === 'unmonitored') return;
    this.setLook(id, dark ? 'dark' : 'lit');
  }

  /** A service nobody traces: bare grey shell in scaffolding, "under construction". */
  setUnmonitored(id: string, on: boolean): void {
    const v = this.buildings.get(id);
    if (!v) return;
    if (on) this.setLook(id, 'unmonitored');
    else if (v.look === 'unmonitored') this.setLook(id, 'lit');
  }

  private setLook(id: string, look: Look): void {
    const v = this.buildings.get(id);
    if (!v || (v.look ?? 'lit') === look) return;
    v.look = look;
    v.object.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || Array.isArray(mesh.material)) return;
      const src = this.sourceOf.get(mesh.material) ?? mesh.material;
      if (look === 'lit') {
        mesh.material = src;
        return;
      }
      const cache = this.variants[look];
      let m = cache.get(src);
      if (!m) {
        const c = (src as THREE.MeshStandardMaterial).clone();
        if (look === 'dark') c.color.multiply(new THREE.Color('#5d6474'));
        else {
          // Unpainted concrete: keep the shading, drop the paint.
          const l = c.color.r * 0.2126 + c.color.g * 0.7152 + c.color.b * 0.0722;
          c.color.setRGB(l, l, l).lerp(new THREE.Color('#b9bec6'), 0.55);
        }
        m = c;
        cache.set(src, m);
        this.sourceOf.set(m, src);
      }
      mesh.material = m;
    });
    this.scaffoldsDirty = true;
  }

  private rebuildScaffolds(): void {
    this.scaffoldsDirty = false;
    const geos: THREE.BufferGeometry[] = [];
    for (const [id, v] of this.buildings) {
      if (v.look !== 'unmonitored') continue;
      let part = this.scaffoldParts.get(id);
      if (!part || part.placement !== v.placement) {
        part?.geo.dispose();
        part = { placement: v.placement, geo: scaffoldGeometry(v.placement) };
        this.scaffoldParts.set(id, part);
      }
      geos.push(part.geo);
    }
    for (const [id, part] of this.scaffoldParts) {
      if (this.buildings.get(id)?.look !== 'unmonitored') {
        part.geo.dispose();
        this.scaffoldParts.delete(id);
      }
    }
    if (this.scaffolds) {
      this.scaffolds.geometry.dispose();
      this.scaffolds.removeFromParent();
      this.scaffolds = null;
    }
    if (!geos.length) return;
    this.scaffoldMaterial ??= new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 });
    this.scaffolds = new THREE.Mesh(mergeGeometries(geos)!, this.scaffoldMaterial);
    this.scaffolds.name = 'scaffolds';
    this.scaffolds.castShadow = true;
    this.scaffolds.receiveShadow = true;
    this.root.add(this.scaffolds);
  }

  dispose(): void {
    if (this.terrainLayer) this.disposeTerrain(this.terrainLayer);
    if (this.staticLayer) {
      disposeInstanced(this.staticLayer);
      this.staticLayer.traverse((o) => {
        if (o.name === 'ground') {
          (o as THREE.Mesh).geometry.dispose();
          ((o as THREE.Mesh).material as THREE.Material).dispose();
        }
      });
    }
    for (const cache of Object.values(this.variants)) {
      for (const m of cache.values()) m.dispose();
      cache.clear();
    }
    this.sourceOf.clear();
    for (const part of this.scaffoldParts.values()) part.geo.dispose();
    this.scaffoldParts.clear();
    this.scaffolds?.geometry.dispose();
    this.scaffolds?.removeFromParent();
    this.scaffolds = null;
    this.scaffoldMaterial?.dispose();
    this.scaffoldMaterial = null;
    for (const v of this.buildings.values()) v.object.removeFromParent();
    this.buildings.clear();
  }

  /**
   * `pause`, when given, is awaited between the terrain, the static dressing and the buildings so
   * a slow device gets frames in between; only for a city nobody draws until update() resolves.
   */
  async update(layout: CityLayout, states: Map<string, BuildingState>, animate: boolean, pause?: () => Promise<void>): Promise<string[]> {
    const terrain = new Terrain(layout);
    const scatter = terrain.scatter();
    const roadTiles = terrain.roadTiles();
    await this.lib.loadAll([...layoutModels(layout), ...scatter.map((s) => s.model), ...Object.values(ROAD_MODEL)]);
    let t0 = performance.now();
    this.buildMs = 0;
    const step = async () => {
      if (!pause) return;
      this.buildMs += performance.now() - t0;
      await pause();
      t0 = performance.now();
    };

    if (this.terrainLayer) this.disposeTerrain(this.terrainLayer);
    const g = terrain.build();
    g.add(buildInstanced(this.lib, scatter, { castShadow: true }));
    this.terrainLayer = g;
    this.terrain = terrain;
    this.roadTiles = roadTiles;
    this.root.add(g);
    await step();

    if (this.staticLayer) {
      disposeInstanced(this.staticLayer);
      this.staticLayer.traverse((o) => {
        if (o.name === 'ground') {
          const m = o as THREE.Mesh;
          m.geometry.dispose();
          (m.material as THREE.Material).dispose();
        }
      });
    }
    const layer = new THREE.Group();
    layer.name = 'static';
    const roads: DecorItem[] = roadTiles.map((r) => ({ model: ROAD_MODEL[r.shape], x: r.i, y: 0, z: r.j, ry: (r.rot * Math.PI) / 2, s: 1 }));
    layer.add(buildInstanced(this.lib, roads, { castShadow: false }));
    layer.add(buildGround(layout.ground));
    const flat = /path|planter|lily|stone_small|ground/;
    layer.add(buildInstanced(this.lib, layout.decor, { cast: (m) => !flat.test(m) }));
    layer.add(buildInstanced(this.lib, layout.parked, { castShadow: true }));
    const fillers: DecorItem[] = layout.fillers.map((f) => ({ model: f.model, x: f.x, y: f.y, z: f.z, ry: (f.rot * Math.PI) / 2, s: f.scale }));
    const fillerGroup = buildInstanced(this.lib, fillers, { castShadow: true });
    fillerGroup.name = 'fillers';
    layer.add(fillerGroup);
    this.staticLayer = layer;
    this.root.add(layer);
    await step();

    const added: string[] = [];
    for (const [id, view] of this.buildings) {
      if (!layout.buildings[id]) {
        if (view.look === 'unmonitored') this.scaffoldsDirty = true;
        view.object.removeFromParent();
        this.buildings.delete(id);
      }
    }
    for (const p of Object.values(layout.buildings)) {
      const existing = this.buildings.get(p.serviceId);
      const state = states.get(p.serviceId) ?? { id: p.serviceId, health: 'ok', healthScore: 1 };
      if (existing && samePlacement(existing.placement, p)) {
        existing.state = state;
        continue;
      }
      if (existing?.look === 'unmonitored') this.scaffoldsDirty = true;
      existing?.object.removeFromParent();
      const obj = this.lib.get(p.model).scene.clone(true);
      obj.position.set(p.x, p.y, p.z);
      obj.rotation.y = (p.rot * Math.PI) / 2;
      obj.scale.setScalar(p.scale);
      obj.userData.serviceId = p.serviceId;
      obj.traverse((o) => {
        o.castShadow = true;
        o.receiveShadow = true;
        o.userData.serviceId = p.serviceId;
      });
      const view: BuildingView = { placement: p, object: obj, state, appear: animate && !existing ? 0 : 1 };
      if (view.appear < 1) obj.scale.setScalar(0.0001);
      this.buildings.set(p.serviceId, view);
      this.root.add(obj);
      if (!existing) added.push(p.serviceId);
    }
    this.buildMs += performance.now() - t0;
    return added;
  }

  /** Changes when a building's look, scaffolding or pop-in changes what a still frame shows. */
  visualKey(): string {
    let k = this.scaffoldsDirty ? '*' : '';
    for (const [id, v] of this.buildings) k += `${id}${(v.look ?? 'lit')[0]}${v.appear < 1 ? Math.round(v.appear * 4) : ''};`;
    return k;
  }

  /** Pop-in with a little overshoot for buildings added live. */
  tick(dt: number): void {
    if (this.scaffoldsDirty) this.rebuildScaffolds();
    for (const v of this.buildings.values()) {
      if (v.appear >= 1) continue;
      v.appear = Math.min(1, v.appear + dt / 0.9);
      const t = v.appear;
      const s = t < 1 ? 1 + Math.sin(t * Math.PI * 1.25) * 0.18 * (1 - t) - Math.pow(1 - t, 3) : 1;
      const y = Math.min(1, t * 1.6);
      v.object.scale.set(v.placement.scale * Math.max(0.0001, s), v.placement.scale * Math.max(0.0001, y * s), v.placement.scale * Math.max(0.0001, s));
    }
  }

  private disposeTerrain(g: THREE.Group): void {
    g.traverse((o) => {
      const m = o as THREE.Mesh;
      if ((m as THREE.InstancedMesh).isInstancedMesh) (m as THREE.InstancedMesh).dispose();
      else if (m.isMesh) {
        m.geometry.dispose();
        (m.material as THREE.Material).dispose();
      }
    });
    g.removeFromParent();
  }
}

function samePlacement(a: BuildingPlacement, b: BuildingPlacement): boolean {
  return a.model === b.model && a.x === b.x && a.z === b.z && a.rot === b.rot && a.scale === b.scale;
}

/** Poles at the corners and along the faces, with a ledger every storey and a few planks. */
function scaffoldGeometry(p: BuildingPlacement): THREE.BufferGeometry {
  const pad = 0.07, t = 0.022;
  const x0 = p.cx - p.w / 2 - pad, x1 = p.cx + p.w / 2 + pad;
  const z0 = p.cz - p.d / 2 - pad, z1 = p.cz + p.d / 2 + pad;
  const top = p.y + p.height * 0.92;
  const steel = new THREE.Color('#9aa0a8'), plank = new THREE.Color('#c8a66e');
  const parts: THREE.BufferGeometry[] = [];
  const box = (sx: number, sy: number, sz: number, x: number, y: number, z: number, c: THREE.Color) => {
    const g = new THREE.BoxGeometry(sx, sy, sz).toNonIndexed();
    g.translate(x, y, z);
    const n = g.attributes.position.count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    parts.push(g);
  };
  const spans = (a: number, b: number) => {
    const k = Math.max(1, Math.round((b - a) / 0.45));
    return Array.from({ length: k + 1 }, (_, i) => a + ((b - a) * i) / k);
  };
  const h = top - p.y;
  for (const x of spans(x0, x1)) for (const z of [z0, z1]) box(t, h, t, x, p.y + h / 2, z, steel);
  for (const z of spans(z0, z1).slice(1, -1)) for (const x of [x0, x1]) box(t, h, t, x, p.y + h / 2, z, steel);
  const levels = Math.max(1, Math.round(h / 0.32));
  for (let i = 1; i <= levels; i++) {
    const y = p.y + (h * i) / levels;
    box(x1 - x0, t, t, p.cx, y, z0, steel);
    box(x1 - x0, t, t, p.cx, y, z1, steel);
    box(t, t, z1 - z0, x0, y, p.cz, steel);
    box(t, t, z1 - z0, x1, y, p.cz, steel);
    if (i % 2 === 1) {
      box(x1 - x0, 0.012, 0.09, p.cx, y + 0.012, z0 + 0.045, plank);
      box(x1 - x0, 0.012, 0.09, p.cx, y + 0.012, z1 - 0.045, plank);
    }
  }
  const geo = mergeGeometries(parts)!;
  for (const g of parts) g.dispose();
  return geo;
}
