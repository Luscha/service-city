import * as THREE from 'three';
import { WALK_Y } from '../layout/grid';
import type { GroundPatch } from '../layout/types';
import { hashInts, unit } from '../util/hash';

/** Colours sampled from the Kenney road colormap so sidewalks continue the road curbs. */
export const PALETTE = {
  curbTop: '#bdc6ee',
  curbSide: '#9da4c4',
  pavement: '#aab1d0',
  concrete: '#a4a6b4',
  grass: '#79c98a',
  grassSide: '#5ea56d',
  path: '#dccca4',
  water: '#64b9e6',
  waterDeep: '#3f8fc4',
  asphalt: '#666b80',
};

type Kind = GroundPatch['kind'];
const TOP: Record<Kind, string> = {
  sidewalk: PALETTE.curbTop,
  pavement: PALETTE.pavement,
  concrete: PALETTE.concrete,
  grass: PALETTE.grass,
  median: PALETTE.grass,
  path: PALETTE.path,
  water: PALETTE.water,
  asphalt: PALETTE.asphalt,
  line: '#e8ebf5',
};
const SIDE: Record<Kind, string> = {
  sidewalk: PALETTE.curbSide,
  pavement: PALETTE.curbSide,
  concrete: PALETTE.curbSide,
  grass: PALETTE.grassSide,
  median: PALETTE.curbSide,
  path: PALETTE.path,
  water: PALETTE.water,
  asphalt: PALETTE.curbSide,
  line: '#e8ebf5',
};
/** How far below its top surface each patch starts. */
const DEPTH: Record<Kind, number> = { sidewalk: WALK_Y, median: WALK_Y, pavement: 0.012, concrete: 0.012, grass: 0.012, asphalt: 0.012, line: 0.002, path: 0.006, water: 0.004 };

class Builder {
  pos: number[] = [];
  nrm: number[] = [];
  col: number[] = [];
  private c = new THREE.Color();

  quad(a: number[], b: number[], c: number[], d: number[], n: number[], color: THREE.Color): void {
    for (const p of [a, b, c, a, c, d]) {
      this.pos.push(p[0], p[1], p[2]);
      this.nrm.push(n[0], n[1], n[2]);
      this.col.push(color.r, color.g, color.b);
    }
  }

  box(x0: number, z0: number, x1: number, z1: number, y0: number, y1: number, top: THREE.Color, side: THREE.Color): void {
    this.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [0, 1, 0], top);
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], side);
    this.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], side);
    this.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], side);
    this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], side);
  }

  ellipse(cx: number, cz: number, rx: number, rz: number, y: number, color: THREE.Color, rim: THREE.Color): void {
    const n = 28;
    for (let k = 0; k < n; k++) {
      const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
      const p0 = [cx + Math.cos(a0) * rx, y, cz + Math.sin(a0) * rz];
      const p1 = [cx + Math.cos(a1) * rx, y, cz + Math.sin(a1) * rz];
      const i0 = [cx + Math.cos(a0) * rx * 0.62, y, cz + Math.sin(a0) * rz * 0.62];
      const i1 = [cx + Math.cos(a1) * rx * 0.62, y, cz + Math.sin(a1) * rz * 0.62];
      this.quad(i0, i1, p1, p0, [0, 1, 0], rim);
      for (const p of [[cx, y, cz], i1, i0]) {
        this.pos.push(p[0], p[1], p[2]);
        this.nrm.push(0, 1, 0);
        this.col.push(color.r, color.g, color.b);
      }
    }
  }

  color(hex: string, jitter = 0, h = 0): THREE.Color {
    this.c.set(hex);
    if (jitter) this.c.offsetHSL(0, 0, (unit(h) - 0.5) * jitter);
    return this.c.clone();
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeBoundingSphere();
    return g;
  }
}

/** All flat city ground (sidewalk slabs, lots, medians, ponds) as one vertex-coloured mesh. */
export function buildGround(patches: GroundPatch[]): THREE.Mesh {
  const b = new Builder();
  for (const p of patches) {
    const h = hashInts(Math.round(p.x0 * 8), Math.round(p.z0 * 8), 3);
    if (p.kind === 'water') {
      b.ellipse((p.x0 + p.x1) / 2, (p.z0 + p.z1) / 2, (p.x1 - p.x0) / 2, (p.z1 - p.z0) / 2, p.y, b.color(PALETTE.waterDeep), b.color(PALETTE.water));
      continue;
    }
    const grassy = p.kind === 'grass' || p.kind === 'median';
    b.box(p.x0, p.z0, p.x1, p.z1, p.y - DEPTH[p.kind], p.y, b.color(TOP[p.kind], grassy ? 0.05 : 0.015, h), b.color(SIDE[p.kind]));
  }
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
  const mesh = new THREE.Mesh(b.geometry(), mat);
  mesh.receiveShadow = true;
  mesh.name = 'ground';
  return mesh;
}
