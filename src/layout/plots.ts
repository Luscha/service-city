import { E, N, S, W, type Block, type Dir, type DistrictStyle, type Plot } from './types';

interface PlotRule {
  /** Target street frontage of a plot, tiles. */
  frontage: number;
  /** Deepest a plot gets; deeper blocks keep a courtyard in the middle. */
  depth: number;
}

/** Downtown towers and houses on about 2x2, shops a little wider, industrial yards about 3x5. */
const PLOT: Record<DistrictStyle, PlotRule> = {
  downtown: { frontage: 2, depth: 2.5 },
  residential: { frontage: 2, depth: 2.5 },
  commercial: { frontage: 2.6, depth: 3 },
  industrial: { frontage: 3.4, depth: 5 },
};

/** Thinnest courtyard worth keeping; anything less goes to the plots on either side. */
const MIN_COURT = 2;

export interface BlockPlots {
  plots: Plot[];
  /** Courtyard extents [x0, z0, x1, z1] left over in the middle of deep blocks. */
  court: [number, number, number, number] | null;
}

/**
 * Plots along the edge of a block, so every plot fronts a street: two rows along the long sides,
 * and in deep blocks two more along the short sides around a courtyard. `geometry` picks the plot
 * sizes; `style` is what the plots report (the owning district's).
 */
export function blockPlots(b: Block, geometry: DistrictStyle, style: DistrictStyle = b.style): BlockPlots {
  const rule = PLOT[geometry];
  const x0 = b.i0, z0 = b.j0, x1 = b.i0 + b.w - 1, z1 = b.j0 + b.d - 1;
  const aw = x1 - x0, ad = z1 - z0;
  const alongX = aw >= ad;
  const across = alongX ? ad : aw;
  const other = alongX ? aw : ad;
  // A block no deeper than one plot gets a single row, reaching from street to street.
  const single = across <= rule.depth;
  const rowDepth = single ? across : across - 2 * rule.depth < MIN_COURT ? across / 2 : rule.depth;
  const mid = across - 2 * rowDepth;
  const colDepth = mid > 1e-6 ? Math.min(rule.depth, other / 2) : 0;

  const out: Plot[] = [];
  const add = (cx: number, cz: number, w: number, d: number, streets: Dir[]) =>
    out.push({ id: `p:${b.id}:${out.length}`, blockId: b.id, namespace: b.namespace, style, x: r3(cx), z: r3(cz), w: r3(w), d: r3(d), streets });
  const row = (len: number, from: number, emit: (c: number, size: number, first: boolean, last: boolean) => void) => {
    const n = Math.max(1, Math.round(len / rule.frontage));
    for (let k = 0; k < n; k++) emit(from + (len / n) * (k + 0.5), len / n, k === 0, k === n - 1);
  };

  if (alongX) {
    const rows: [number, Dir[]][] = single ? [[(z0 + z1) / 2, [N, S]]] : [[z0 + rowDepth / 2, [N]], [z1 - rowDepth / 2, [S]]];
    for (const [z, sides] of rows) {
      row(aw, x0, (c, size, first, last) => add(c, z, size, rowDepth, [...sides, ...(first ? [W] : []), ...(last ? [E] : [])]));
    }
    if (mid > 1e-6) {
      for (const [x, side] of [[x0 + colDepth / 2, W], [x1 - colDepth / 2, E]] as const) row(mid, z0 + rowDepth, (c, size) => add(x, c, colDepth, size, [side]));
    }
  } else {
    const rows: [number, Dir[]][] = single ? [[(x0 + x1) / 2, [W, E]]] : [[x0 + rowDepth / 2, [W]], [x1 - rowDepth / 2, [E]]];
    for (const [x, sides] of rows) {
      row(ad, z0, (c, size, first, last) => add(x, c, rowDepth, size, [...sides, ...(first ? [N] : []), ...(last ? [S] : [])]));
    }
    if (mid > 1e-6) {
      for (const [z, side] of [[z0 + colDepth / 2, N], [z1 - colDepth / 2, S]] as const) row(mid, x0 + rowDepth, (c, size) => add(c, z, size, colDepth, [side]));
    }
  }
  const court: BlockPlots['court'] =
    mid > 1e-6 && other - 2 * colDepth > 1e-6
      ? alongX
        ? [x0 + colDepth, z0 + rowDepth, x1 - colDepth, z1 - rowDepth]
        : [x0 + rowDepth, z0 + colDepth, x1 - rowDepth, z1 - colDepth]
      : null;
  return { plots: out, court };
}

const r3 = (v: number) => Math.round(v * 1000) / 1000;
