import type { ServiceKind } from '../model/types';

/** Compass directions on the ground plane; N is -Z, E is +X (three.js / Kenney convention). */
export type Dir = 0 | 1 | 2 | 3;
export const N: Dir = 0, E: Dir = 1, S: Dir = 2, W: Dir = 3;
export const DIR_VEC: readonly [number, number][] = [[0, -1], [1, 0], [0, 1], [-1, 0]];

export type DistrictStyle = 'downtown' | 'commercial' | 'residential' | 'industrial';

export interface District {
  namespace: string;
  style: DistrictStyle;
  /** Ids of the claimed blocks in claim order (the first is where the district was born). */
  blocks: string[];
}

export type TileKind = 'grass' | 'road' | 'block' | 'median' | 'island' | 'park' | 'plaza' | 'path';

export type RoadShape = 'straight' | 'crossing' | 'bend' | 'tee' | 'cross' | 'end' | 'single';

export interface RoadTile {
  i: number;
  j: number;
  shape: RoadShape;
  /** Quarter turns applied to the base model (three.js rotation.y = rot * PI/2). */
  rot: 0 | 1 | 2 | 3;
  /** Open sides, bit d set when the tile connects towards Dir d. */
  open: number;
}

export interface Block {
  id: string;
  /** First tile of the block; it covers x in [i0-0.5, i0+w-0.5] and z in [j0-0.5, j0+d-0.5]. */
  i0: number;
  j0: number;
  /** Size in tiles along x and z. */
  w: number;
  d: number;
  /** Central park, pocket park or plaza: no plots. */
  park: boolean;
  /** No district owns it: background buildings only. */
  filler: boolean;
  namespace: string;
  style: DistrictStyle;
  /** Courtyard [x0, z0, x1, z1] left in the middle of a deep block. */
  court?: [number, number, number, number];
}

export type PlotGround = 'pavement' | 'grass' | 'concrete' | 'asphalt';

export interface Plot {
  id: string;
  blockId: string;
  namespace: string;
  style: DistrictStyle;
  /** Plot centre and size along x and z (world units). */
  x: number;
  z: number;
  w: number;
  d: number;
  /** Sides of the plot on the block edge, i.e. facing a street. */
  streets: Dir[];
}

export interface BuildingPlacement {
  serviceId: string;
  namespace: string;
  kind: ServiceKind;
  plotId: string;
  model: string;
  /** Position of the model origin. */
  x: number;
  y: number;
  z: number;
  rot: 0 | 1 | 2 | 3;
  scale: number;
  tier: number;
  facing: Dir;
  /** Height after scaling, for labels/effects. */
  height: number;
  /** Footprint centre and its x/z extent after rotation and scaling. */
  cx: number;
  cz: number;
  w: number;
  d: number;
  /** Building front door (walkers appear/disappear here). */
  door: [number, number, number];
}

export interface DecorItem {
  model: string;
  x: number;
  y: number;
  z: number;
  /** Radians around Y. */
  ry: number;
  /** Uniform scale, or [x, y, z]. */
  s: number | [number, number, number];
}

/** Flat ground patch drawn by the world (plots, medians, sidewalks). */
export interface GroundPatch {
  kind: 'sidewalk' | PlotGround | 'median' | 'water' | 'path' | 'line';
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  /** Top surface height. */
  y: number;
}

export type NavNodeKind = 'walk' | 'door' | 'bench' | 'crossing';

export interface NavNode {
  x: number;
  y: number;
  z: number;
  kind: NavNodeKind;
  /** Bench facing (radians) for sitters. */
  ry?: number;
}

export interface NavGraph {
  nodes: NavNode[];
  /** Undirected adjacency lists. */
  adj: number[][];
  /** serviceId -> door node */
  doors: Record<string, number>;
  benches: number[];
}

export interface Bounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export interface CityLayout {
  /** Seed the street grid and block patterns were drawn from. */
  seed: string;
  /** Slots with a street pattern, and the style that drew it; kept as the city grows. */
  zones: [number, number, DistrictStyle][];
  districts: District[];
  blocks: Block[];
  plots: Plot[];
  /** serviceId -> placement */
  buildings: Record<string, BuildingPlacement>;
  /** Background buildings on plots no service uses (yet); a service taking the plot replaces it. */
  fillers: BuildingPlacement[];
  roads: RoadTile[];
  ground: GroundPatch[];
  decor: DecorItem[];
  /** Parked vehicles, separate from decor so the world can colour/animate them later. */
  parked: DecorItem[];
  nav: NavGraph;
  /** Tile-space bounds of everything built (roads and blocks). */
  bounds: Bounds;
  /** Park cells (the central park). */
  parks: [number, number][];
}
