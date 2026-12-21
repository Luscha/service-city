import type { Dir, DistrictStyle } from './types';
import { hash32 } from '../util/hash';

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
