import type { EffectivePower } from '@city/app/power';
import type { CityOptions } from '../types';

/** Caps low power puts on the performance options; the saved options stay untouched. */
export const LOW_POWER_CAPS = { pixelRatio: 1, maxWalkers: 30, particleBudget: 300, cars: 6 } as const;

export function effectiveOptions(options: CityOptions, power: EffectivePower): CityOptions {
  if (power === 'full') {
    return options;
  }
  return {
    ...options,
    pixelRatio: Math.min(options.pixelRatio, LOW_POWER_CAPS.pixelRatio),
    maxWalkers: Math.min(options.maxWalkers, LOW_POWER_CAPS.maxWalkers),
    particleBudget: Math.min(options.particleBudget, LOW_POWER_CAPS.particleBudget),
    cars: Math.min(options.cars, LOW_POWER_CAPS.cars),
    shadowQuality: 'off',
    walkerShadows: false,
  };
}
