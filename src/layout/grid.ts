import type { Dir, DistrictStyle } from './types';
import { hash32 } from '../util/hash';

/**
 * Cell = one district slot of 2x2 blocks. Along each axis a cell is
 *   road | block(5) | road | block(5) | road | median
 * so neighbouring cells share an avenue (road, median, road).
 */
export const CELL = 14;
export const ROAD_LOCAL = [0, 6, 12] as const;
export const BLOCK_LOCAL = [1, 7] as const;
export const MEDIAN_LOCAL = 13;
export const BLOCK = 5;
export const PLOT = 2;

/** Top surfaces. Kenney road tiles are 0.02 thick at y=0. */
export const ROAD_Y = 0.02;
export const WALK_Y = 0.05;
export const PLOT_Y = 0.06;
/** Flat overlays on a plot (forecourts, paths, ponds); far enough above to never z-fight. */
export const OVERLAY_Y = PLOT_Y + 0.008;

/** Walkers follow the sidewalk centre line, this far inside the block edge. */
export const RING_INSET = 0.25;
/** Street furniture stands on the curb side of the sidewalk. */
export const CURB_INSET = 0.085;

export const key = (a: number, b: number): string => `${a},${b}`;

/** Square spiral around the origin: 0:(0,0) 1:(1,0) 2:(1,1) 3:(0,1) 4:(-1,1) ... */
const spiralCache: [number, number][] = [[0, 0]];
export function spiral(index: number): [number, number] {
  while (spiralCache.length <= index) {
    let [x, z] = spiralCache[spiralCache.length - 1];
    const ring = Math.max(Math.abs(x), Math.abs(z));
    if (x === ring && z === -ring) x++;
    else if (x === ring && z < ring) z++;
    else if (z === ring && x > -ring) x--;
    else if (x === -ring && z > -ring) z--;
    else x++;
    spiralCache.push([x, z]);
  }
  return spiralCache[index];
}

/** Rotate a ground vector by quarter turns the way three.js rotation.y = q*PI/2 does. */
export function rotQ(x: number, z: number, q: number): [number, number] {
  switch (q & 3) {
    case 0: return [x, z];
    case 1: return [z, -x];
    case 2: return [-x, -z];
    default: return [-z, x];
  }
}

/** Quarter turns that make a model facing +Z (S) face `d`. */
export const facingRot = (d: Dir): 0 | 1 | 2 | 3 => (((2 - d) % 4 + 4) % 4) as 0 | 1 | 2 | 3;

const STYLE_BY_NAME: Record<string, DistrictStyle> = {
  core: 'downtown',
  auth: 'downtown',
  web: 'commercial',
  content: 'commercial',
  mobility: 'residential',
  ingestion: 'industrial',
  billing: 'downtown',
  notify: 'residential',
};

const KEYWORDS: [RegExp, DistrictStyle][] = [
  [/ingest|etl|stream|queue|batch|data|pipeline|collector|log|metric|telemetry/, 'industrial'],
  [/web|ui|front|portal|shop|store|content|media|cms/, 'commercial'],
  [/core|platform|auth|identity|gateway|api|billing|payment/, 'downtown'],
];

/** Fixed name table, then keywords, then a hash: a namespace never changes style. */
export function styleForNamespace(ns: string): DistrictStyle {
  const n = ns.toLowerCase();
  if (STYLE_BY_NAME[n]) return STYLE_BY_NAME[n];
  for (const [re, style] of KEYWORDS) if (re.test(n)) return style;
  const fallback: DistrictStyle[] = ['residential', 'commercial', 'residential', 'downtown', 'industrial'];
  return fallback[hash32(n, 17) % fallback.length];
}
