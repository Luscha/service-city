import { severityParts, type Condition, type IncidentThresholds } from '../model/incidents';
import type { Service } from '../model/types';

/** Request rate with sensible precision from 0.0003 to thousands of req/s. */
export function fmtRate(r: number): string {
  if (!(r > 0)) return '0 req/s';
  if (r >= 100) return `${Math.round(r)} req/s`;
  if (r >= 1) return `${r.toFixed(1)} req/s`;
  if (r >= 0.01) return `${r.toFixed(2)} req/s`;
  return `${r.toPrecision(1)} req/s`;
}

export function fmtErr(e: number): string {
  if (!(e > 0)) return '0% err';
  return `${e >= 0.1 ? (e * 100).toFixed(0) : e >= 0.01 ? (e * 100).toFixed(1) : (e * 100).toFixed(2)}% err`;
}

export function fmtMs(ms: number): string {
  if (!(ms > 0)) return 'p95 –';
  if (ms >= 60000) return `p95 ${(ms / 60000).toFixed(1)} min`;
  if (ms >= 1000) return `p95 ${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)} s`;
  return `p95 ${Math.round(ms)} ms`;
}

export const CONDITION_LABEL: Record<Condition, string> = {
  healthy: 'healthy',
  warning: 'degraded',
  burning: 'burning',
  burnt: 'burnt out',
  dark: 'silent',
  unmonitored: 'no traces',
};

/** The RED value behind a building's state, e.g. "err 12%" for a fire caused by errors. */
export function trigger(s: Service, condition: Condition, th: IncidentThresholds): string {
  if (condition === 'dark') return 'no traffic';
  if (condition === 'unmonitored') return 'not instrumented';
  if (condition === 'healthy') return fmtRate(s.requestRate);
  const { err, lat } = severityParts(s, th);
  return err >= lat ? fmtErr(s.errorRate) : fmtMs(s.p95ms);
}
