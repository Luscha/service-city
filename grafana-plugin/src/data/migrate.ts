import type { PanelModel } from '@grafana/data';
import {
  DEFAULT_LINK_ERRORS,
  DEFAULT_LINK_RATE,
  LEGACY_LINK_ERRORS,
  LEGACY_LINK_RATE,
  type CityOptions,
} from '../types';

/** Saved panels keep the link queries they were saved with; old defaults become the new ones, custom ones stay. */
export function migrateOptions(panel: PanelModel<Partial<CityOptions>>): Partial<CityOptions> {
  const o = { ...(panel.options ?? {}) };
  if (o.linkRateQuery === LEGACY_LINK_RATE) {
    o.linkRateQuery = DEFAULT_LINK_RATE;
  }
  if (o.linkErrorQuery === LEGACY_LINK_ERRORS) {
    o.linkErrorQuery = DEFAULT_LINK_ERRORS;
  }
  return o;
}
