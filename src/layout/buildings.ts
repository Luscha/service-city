import type { ServiceKind } from '../model/types';
import type { DistrictStyle } from './types';

const com = (n: string) => `kenney-city-kit-commercial/building-${n}`;
const ind = (n: string) => `kenney-city-kit-industrial/building-${n}`;
const sub = (n: string) => `kenney-city-kit-suburban/building-type-${n}`;
const list = (f: (n: string) => string, s: string) => s.split('').map(f);

export const HOUSES = list(sub, 'abcdefghijklmnopqrstu');
const SHOP = list(com, 'ce');
const MID_LOW = list(com, 'abdh');
const MID_HIGH = list(com, 'fgijk');
const TALL = list(com, 'lmn');
const SKY_LOW = [com('skyscraper-a'), com('l'), com('m')];
const SKY = ['b', 'c', 'd', 'e'].map((x) => com(`skyscraper-${x}`));
const IND_SMALL = list(ind, 'hijkpst');
const IND_MID = list(ind, 'abcdegmq');
const IND_TALL = list(ind, 'flnr');
const IND_CHIMNEY = list(ind, 'efno');

/** log10 tiers: <1, <10, <100, <1000, >=1000 req/s. */
export function tierOf(requestRate: number): number {
  if (!(requestRate > 0)) return 0;
  return Math.max(0, Math.min(4, Math.floor(Math.log10(requestRate)) + 1));
}

export function buildingPool(kind: ServiceKind, style: DistrictStyle, tier: number): string[] {
  switch (kind) {
    case 'database':
      return tier <= 1 ? IND_SMALL : tier === 2 ? IND_MID : IND_TALL;
    case 'worker':
      return tier <= 1 ? IND_SMALL : IND_CHIMNEY;
    case 'collector':
      return tier <= 2 ? IND_MID : IND_TALL;
    case 'gateway':
      // Only downtown gateways become skyscrapers, so the skyline peaks at the centre.
      return style === 'downtown' ? (tier >= 4 ? SKY : [...SKY_LOW, ...SKY]) : style === 'commercial' ? TALL : MID_HIGH;
    default:
      break;
  }
  switch (style) {
    case 'residential':
      return [HOUSES, HOUSES, HOUSES, MID_LOW, MID_HIGH][tier];
    case 'commercial':
      return [SHOP, [...SHOP, ...MID_LOW], [...MID_LOW, ...MID_HIGH], [...MID_HIGH, ...TALL], [...TALL, ...SKY_LOW]][tier];
    case 'downtown':
      return [MID_LOW, MID_HIGH, TALL, SKY_LOW, SKY][tier];
    case 'industrial':
      return [IND_SMALL, IND_SMALL, IND_MID, MID_HIGH, TALL][tier];
  }
}

/**
 * Background buildings for plots no service uses, graded by distance (tiles) from the central park
 * so the skyline peaks downtown and falls off towards houses and sheds at the edge.
 */
export function fillerPool(style: DistrictStyle, dist: number, h: number): string[] {
  const near = dist < 15, mid = dist < 27;
  switch (style) {
    case 'industrial':
      return h % 3 === 0 ? IND_MID : IND_SMALL;
    case 'residential':
      return mid && h % 3 === 0 ? MID_LOW : HOUSES;
    case 'commercial':
      return near ? [...MID_HIGH, ...TALL] : mid ? [...MID_LOW, ...MID_HIGH, ...SHOP] : [...SHOP, ...MID_LOW, ...HOUSES];
    case 'downtown':
      return near ? [...TALL, ...SKY_LOW, ...SKY] : mid ? [...MID_HIGH, ...TALL] : [...MID_LOW, ...MID_HIGH];
  }
}
