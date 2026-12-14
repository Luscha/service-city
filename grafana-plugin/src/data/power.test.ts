import { DEFAULT_OPTIONS } from '../types';
import { effectiveOptions } from './power';

describe('effectiveOptions', () => {
  it('full mode passes the options through unchanged', () => {
    expect(effectiveOptions(DEFAULT_OPTIONS, 'full')).toBe(DEFAULT_OPTIONS);
  });

  it('low mode caps the heavy options without touching the rest', () => {
    const o = { ...DEFAULT_OPTIONS, walkerShadows: true, shadowQuality: 'high' as const };
    const low = effectiveOptions(o, 'low');
    expect(low).toMatchObject({
      pixelRatio: 1,
      maxWalkers: 30,
      particleBudget: 300,
      cars: 6,
      shadowQuality: 'off',
      walkerShadows: false,
    });
    expect(low.animHz).toBe(o.animHz);
    expect(o.maxWalkers).toBe(DEFAULT_OPTIONS.maxWalkers);
  });

  it('keeps user values already below the caps', () => {
    const low = effectiveOptions({ ...DEFAULT_OPTIONS, maxWalkers: 10, cars: 0, pixelRatio: 0.75 }, 'low');
    expect(low).toMatchObject({ maxWalkers: 10, cars: 0, pixelRatio: 0.75 });
  });
});
