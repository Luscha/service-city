import { hash32, mulberry32, unit } from '../util/hash';
import type { DistrictStyle } from './types';

/** Layout seed used when none is given: the city every viewer sees out of the box. */
export const DEFAULT_LAYOUT_SEED = '1';

/** Seeds are compared as trimmed strings, so 7 and "7" lay out the same city. */
export function normalizeSeed(seed?: number | string | null): string {
  const s = seed === undefined || seed === null ? '' : String(seed).trim();
  return s || DEFAULT_LAYOUT_SEED;
}

/** Interior side of the central park slot, fixed whatever the seed. */
export const PARK_SIZE = 11;
const SLOT_MIN = 10;
const SLOT_SPAN = 4;

export interface Rect {
  x0: number;
  z0: number;
  w: number;
  d: number;
}

/**
 * The city's coarse grid. Slots are the land between grid lines; a line is an avenue (lane,
 * median, lane) or a single street. Slot sizes and which lines are avenues depend only on the seed,
 * never on what is built, so growing the city cannot move anything already placed.
 */
export class Lattice {
  readonly h: number;
  private starts: [Map<number, number>, Map<number, number>] = [new Map([[0, 1]]), new Map([[0, 1]])];
  private period: [number, number];
  private phase: [number, number];

  constructor(readonly seed: string) {
    this.h = hash32(seed, 0x5eed);
    this.period = [0, 1].map((a) => 2 + (hash32(`period${a}`, this.h) % 2)) as [number, number];
    this.phase = [0, 1].map((a) => hash32(`phase${a}`, this.h) % this.period[a]) as [number, number];
  }

  hash(key: string): number {
    return hash32(key, this.h);
  }

  rng(key: string): () => number {
    return mulberry32(this.hash(key));
  }

  unit(key: string): number {
    return unit(this.hash(key));
  }

  /** Interior tiles of slot s along an axis (0: x, 1: z). */
  width(axis: 0 | 1, s: number): number {
    return s === 0 ? PARK_SIZE : SLOT_MIN + (this.hash(`w${axis}:${s}`) % SLOT_SPAN);
  }

  /** Line k runs between slots k-1 and k. The two lines framing the park are always avenues. */
  avenue(axis: 0 | 1, k: number): boolean {
    const dist = k >= 1 ? k - 1 : -k;
    return dist === 0 || (dist + this.phase[axis]) % this.period[axis] === 0;
  }

  lineWidth(axis: 0 | 1, k: number): number {
    return this.avenue(axis, k) ? 3 : 1;
  }

  /** First interior tile of slot s. */
  start(axis: 0 | 1, s: number): number {
    const memo = this.starts[axis];
    const hit = memo.get(s);
    if (hit !== undefined) return hit;
    let v: number;
    if (s > 0) v = this.start(axis, s - 1) + this.width(axis, s - 1) + this.lineWidth(axis, s);
    else v = this.start(axis, s + 1) - this.lineWidth(axis, s + 1) - this.width(axis, s);
    memo.set(s, v);
    return v;
  }

  slot(sx: number, sz: number): Rect {
    return { x0: this.start(0, sx), z0: this.start(1, sz), w: this.width(0, sx), d: this.width(1, sz) };
  }

  /** Column of the median of line k (only meaningful for avenues). */
  median(axis: 0 | 1, k: number): number {
    return this.start(axis, k) - 2;
  }
}

interface SplitRule {
  /** Least block side a street may leave on either side of it. */
  minSeg: number;
  /** Blocks with a longer short side (or long side) must be split. */
  maxShort: number;
  maxLong: number;
  /** Chance to keep a block whole when it need not be split: big lots. */
  stop: number;
  /** Chance a street stops one tile short of the next one, leaving a footpath. */
  deadEnd: number;
  /** Chance, per block, that one small block of the slot is left as a pocket park or plaza. */
  park: number;
}

/**
 * Street pattern per district style: downtown is a grid of small square blocks, residential long
 * thin blocks of houses, commercial in between and industrial a few big yards.
 */
const SPLIT: Record<DistrictStyle, SplitRule> = {
  downtown: { minSeg: 4, maxShort: 6, maxLong: 7, stop: 0, deadEnd: 0, park: 0.08 },
  commercial: { minSeg: 5, maxShort: 6, maxLong: 13, stop: 0.55, deadEnd: 0.15, park: 0.06 },
  residential: { minSeg: 4, maxShort: 6, maxLong: 13, stop: 0.45, deadEnd: 0.45, park: 0.1 },
  industrial: { minSeg: 5, maxShort: 13, maxLong: 13, stop: 0.5, deadEnd: 0.3, park: 0 },
};

export interface Leaf extends Rect {
  park: boolean;
}

export interface SlotPlan {
  leaves: Leaf[];
  /** Interior street tiles (the ring around the slot is not included). */
  streets: [number, number][];
  /** Footpath tiles where a street ends short of the next one. */
  paths: [number, number][];
}

/** Least block side on either side of a slot's first street, whatever the style. */
const FIRST_SEG = 5;
const FIRST_DEAD_END = 0.25;

/**
 * Street cuts through a slot, a pure function of seed, slot and style. The first street depends on
 * the slot alone and is all a slot without a district gets (`style` null), so giving the slot to a
 * district later only adds streets. Each side is then cut further by the style's rule.
 */
export function planSlot(lat: Lattice, sx: number, sz: number, style: DistrictStyle | null): SlotPlan {
  const rule = style ? SPLIT[style] : null;
  const rnd = lat.rng(`slot:${sx},${sz}:${style}`);
  const leaves: Leaf[] = [];
  const streets: [number, number][] = [];
  const paths: [number, number][] = [];

  const cut = (r: Rect, axis: 0 | 1, off: number, dead: boolean, end: number): [Rect, Rect] => {
    const span = axis === 0 ? r.d : r.w;
    const deadAt = dead ? (end < 0.5 ? 0 : span - 1) : -1;
    for (let t = 0; t < span; t++) {
      const tile: [number, number] = axis === 0 ? [r.x0 + off, r.z0 + t] : [r.x0 + t, r.z0 + off];
      (t === deadAt ? paths : streets).push(tile);
    }
    return axis === 0
      ? [{ x0: r.x0, z0: r.z0, w: off, d: r.d }, { x0: r.x0 + off + 1, z0: r.z0, w: r.w - off - 1, d: r.d }]
      : [{ x0: r.x0, z0: r.z0, w: r.w, d: off }, { x0: r.x0, z0: r.z0 + off + 1, w: r.w, d: r.d - off - 1 }];
  };

  const split = (r: Rect) => {
    if (!rule) {
      leaves.push({ ...r, park: false });
      return;
    }
    const long = Math.max(r.w, r.d), short = Math.min(r.w, r.d);
    const must = short > rule.maxShort || long > rule.maxLong;
    const can = (n: number) => n >= 2 * rule.minSeg + 1;
    const keep = !must && rnd() < rule.stop;
    let axis: 0 | 1 | -1 = -1;
    if (!keep) {
      if (r.w === r.d) axis = can(r.w) ? (rnd() < 0.5 ? 0 : 1) : -1;
      else {
        const longer: 0 | 1 = r.w > r.d ? 0 : 1;
        const len = (a: 0 | 1) => (a === 0 ? r.w : r.d);
        axis = can(len(longer)) ? longer : can(len((1 - longer) as 0 | 1)) ? ((1 - longer) as 0 | 1) : -1;
      }
    }
    if (axis === -1) {
      leaves.push({ ...r, park: false });
      return;
    }
    const L = axis === 0 ? r.w : r.d;
    const lo = rule.minSeg, hi = L - rule.minSeg - 1;
    const off = lo + Math.floor(rnd() * (hi - lo + 1));
    const [a, b] = cut(r, axis, off, rnd() < rule.deadEnd, rnd());
    split(a);
    split(b);
  };

  const slot = lat.slot(sx, sz);
  const first = lat.rng(`first:${sx},${sz}`);
  const axis: 0 | 1 = slot.w === slot.d ? (first() < 0.5 ? 0 : 1) : slot.w > slot.d ? 0 : 1;
  const L = axis === 0 ? slot.w : slot.d;
  // Same offset all along a column (row) of slots, so first streets line up into through streets.
  const off = FIRST_SEG + Math.floor(lat.unit(axis === 0 ? `firstx:${sx}` : `firstz:${sz}`) * (L - 2 * FIRST_SEG));
  const [a, b] = cut(slot, axis, off, first() < FIRST_DEAD_END, first());
  split(a);
  split(b);

  // At most one green block per slot, and never the only block.
  if (rule && leaves.length > 2) {
    const k = Math.floor(rnd() * leaves.length);
    leaves[k].park = Math.max(leaves[k].w, leaves[k].d) <= 7 && rnd() < rule.park * leaves.length;
  }
  return { leaves, streets, paths };
}
