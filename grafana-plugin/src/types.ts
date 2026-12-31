import type { LabelMode } from '@city/app/labels';
import type { EffectivePower, PowerMode } from '@city/app/power';
import { DEFAULT_LAYOUT_SEED } from '@city/layout/lattice';
import { DEFAULT_THRESHOLDS } from '@city/model/incidents';
import type { ShadowQuality } from '@city/world/environment';
import type { TierScale } from './data/mapping';
import { GENERIC_RULES, type RulesPreset } from './data/rules';

export interface CityOptions {
  rulesPreset: RulesPreset;
  /** JSON array of DistrictRule, used when rulesPreset is 'custom'. */
  rules: string;
  tierScale: TierScale;
  tierMin: number;
  tierMax: number;
  latencyUnit: 's' | 'ms';
  /** refIds (comma-separated) of the queries that play each role (empty: refIds named like the role, then A..F). */
  roleRate: string;
  roleErrors: string;
  roleP95: string;
  roleEdges: string;
  roleEdgeErrors: string;
  roleTraces: string;
  roleInventory: string;
  /** Inventory refIds whose services are known to have traces (empty: refIds mentioning trace/span). */
  inventoryTraced: string;

  warnError: number;
  burnError: number;
  warnLatency: number;
  burnLatency: number;
  burnoutSeconds: number;
  calmSeconds: number;

  /** Seed of the street grid, block sizes and district sites; any number or word. */
  layoutSeed: string;
  /** Frozen first-seen registry (JSON). Empty: each browser keeps its own in localStorage. */
  registry: string;

  tracesDatasource: string;
  metricsDatasource: string;
  linkRateQuery: string;
  linkErrorQuery: string;
  serviceVariable: string;

  labels: LabelMode;
  autoCamera: boolean;
  autoResume: number;
  timeMode: 'fixed' | 'clock';
  hour: number;

  /** Low overrides the performance options below for weak GPUs; auto picks it from the GPU. */
  powerMode: PowerMode;
  /** Still city: least seconds between redraws caused by fire, damage or look changes. */
  redrawInterval: number;
  /** Still city: sprite frame rate. */
  overlayFps: number;
  maxWalkers: number;
  animHz: number;
  lodNear: number;
  lodFar: number;
  walkerShadows: boolean;
  particleBudget: number;
  shadowQuality: ShadowQuality;
  cars: number;
  pixelRatio: number;

  traceWalkers: boolean;
  traceSample: number;
}

/** Own spans as the dashboard queries count them: what the service serves, not what it calls. */
const OWN = 'span_kind=~"SPAN_KIND_SERVER|SPAN_KIND_CONSUMER"';

export const DEFAULT_LINK_RATE = `sum(rate(traces_spanmetrics_calls_total{service="\${service}", ${OWN}}[$__rate_interval])) or sum(rate(traces_service_graph_request_total{server="\${service}"}[$__rate_interval]))`;
/**
 * A building's error rate is the worse of its own spans' error ratio and the failed share of the
 * calls into it (service graph), so the link shows both.
 */
export const DEFAULT_LINK_ERRORS = `label_replace((sum(rate(traces_spanmetrics_calls_total{service="\${service}", ${OWN}, status_code="STATUS_CODE_ERROR"}[$__rate_interval])) or vector(0)) / sum(rate(traces_spanmetrics_calls_total{service="\${service}", ${OWN}}[$__rate_interval])), "ratio", "own spans", "", "") or label_replace((sum(rate(traces_service_graph_request_failed_total{server="\${service}"}[$__rate_interval])) or vector(0)) / sum(rate(traces_service_graph_request_total{server="\${service}"}[$__rate_interval])), "ratio", "calls into it", "", "")`;

/** Link defaults of 1.4.0 and earlier: panels saved with them get the new defaults. */
export const LEGACY_LINK_RATE =
  'sum(rate(traces_spanmetrics_calls_total{service="${service}"}[$__rate_interval])) or sum(rate(traces_service_graph_request_total{server="${service}"}[$__rate_interval]))';
export const LEGACY_LINK_ERRORS =
  '(sum(rate(traces_spanmetrics_calls_total{service="${service}", status_code="STATUS_CODE_ERROR"}[$__rate_interval])) or vector(0)) / sum(rate(traces_spanmetrics_calls_total{service="${service}"}[$__rate_interval]))';

export const DEFAULT_OPTIONS: CityOptions = {
  rulesPreset: 'generic',
  rules: JSON.stringify(GENERIC_RULES, null, 2),
  tierScale: 'auto',
  tierMin: 0.01,
  tierMax: 1000,
  latencyUnit: 's',
  roleRate: '',
  roleErrors: '',
  roleP95: '',
  roleEdges: '',
  roleEdgeErrors: '',
  roleTraces: '',
  roleInventory: '',
  inventoryTraced: '',
  ...DEFAULT_THRESHOLDS,
  layoutSeed: DEFAULT_LAYOUT_SEED,
  registry: '',
  tracesDatasource: '',
  metricsDatasource: '',
  linkRateQuery: DEFAULT_LINK_RATE,
  linkErrorQuery: DEFAULT_LINK_ERRORS,
  serviceVariable: 'service',
  labels: 'incidents',
  autoCamera: false,
  autoResume: 30,
  timeMode: 'fixed',
  hour: 10.5,
  powerMode: 'auto',
  redrawInterval: 2,
  overlayFps: 24,
  maxWalkers: 160,
  animHz: 30,
  lodNear: 18,
  lodFar: 55,
  walkerShadows: false,
  particleBudget: 2500,
  shadowQuality: 'medium',
  cars: 24,
  pixelRatio: 1.5,
  traceWalkers: false,
  traceSample: 12,
};

/** State the panel shares with its options editor (Grafana's panel instance state). */
export interface CityInstanceState {
  registry: string;
  services: number;
  districts: string[];
  /** Effective render mode and why (the option, or what auto detected). */
  power?: { mode: EffectivePower; reason: string };
}
