import { serviceId, type Service, type ServiceKind } from './types';

/**
 * `dark`: a known service without traffic. Idle is not failing, so it never burns.
 * `unmonitored`: listed by an inventory but never seen in traces; there is nothing to judge it by.
 */
export type Condition = 'healthy' | 'warning' | 'burning' | 'burnt' | 'dark' | 'unmonitored';

export interface IncidentThresholds {
  /** Error rate (0..1) at which smoke starts. */
  warnError: number;
  /** Error rate at which the building catches fire. */
  burnError: number;
  /** p95 as a multiple of the kind's baseline at which smoke starts / fire starts. */
  warnLatency: number;
  burnLatency: number;
  /** Seconds of uninterrupted error-driven burning after which a building is burnt out. */
  burnoutSeconds: number;
  /** Seconds a building stays at a lower severity before it is allowed to step down. */
  calmSeconds: number;
}

export const DEFAULT_THRESHOLDS: IncidentThresholds = {
  warnError: 0.02,
  burnError: 0.08,
  warnLatency: 2.5,
  burnLatency: 6,
  burnoutSeconds: 45,
  calmSeconds: 3,
};

/** Typical p95 per kind; latency severity is relative to it. */
export const LATENCY_BASELINE: Record<ServiceKind, number> = {
  api: 250,
  gateway: 150,
  frontend: 400,
  database: 40,
  worker: 3000,
  collector: 300,
};

/** Smoothed visual state of one building; every channel is 0..1. */
export interface Incident {
  condition: Condition;
  /** Severity from the metrics, before hysteresis. */
  severity: number;
  fire: number;
  smoke: number;
  /** Char/damage: grows while burning, fades slowly once recovered. */
  char: number;
  burningFor: number;
  calmFor: number;
}

/**
 * 0 = fine, 0.5 = warning threshold, 1 = burning threshold (and above). Error rate and latency
 * are each mapped piecewise-linearly between their thresholds; the worse one wins.
 */
export function severityOf(s: Service, th: IncidentThresholds): number {
  const { err, lat } = severityParts(s, th);
  return Math.min(1.5, Math.max(err, lat));
}

/** Error and latency severity separately (same 0 / 0.5 / 1 scale as severityOf). */
export function severityParts(s: Service, th: IncidentThresholds): { err: number; lat: number } {
  const ramp = (v: number, warn: number, burn: number) => (v <= warn ? (v / warn) * 0.5 : 0.5 + ((v - warn) / (burn - warn)) * 0.5);
  const err = ramp(Math.max(0, s.errorRate || 0), th.warnError, th.burnError);
  const base = s.latencyBaselineMs ?? LATENCY_BASELINE[s.kind];
  const lat = s.p95ms > 0 ? ramp(s.p95ms / base, th.warnLatency, th.burnLatency) : 0;
  return { err, lat };
}

const RANK: Record<Condition, number> = { dark: 0, unmonitored: 0, healthy: 0, warning: 1, burning: 2, burnt: 3 };

/**
 * Turns service metrics into building conditions with hysteresis: stepping up is immediate,
 * stepping down needs the severity to stay below the lower band for `calmSeconds`. Visual channels
 * ease towards their targets so fire dies down and charring fades instead of popping.
 */
export class IncidentTracker {
  readonly incidents = new Map<string, Incident>();
  thresholds: IncidentThresholds = { ...DEFAULT_THRESHOLDS };

  /** Jump straight to the steady state (initial load, so screenshots don't start mid-transition). */
  settle(services: Service[]): void {
    this.update(services, 0);
    for (const inc of this.incidents.values()) {
      const t = this.targets(inc);
      inc.fire = t.fire;
      inc.smoke = t.smoke;
      inc.char = inc.condition === 'burnt' ? 1 : inc.condition === 'burning' ? 0.45 : 0;
    }
  }

  update(services: Service[], dt: number): void {
    const th = this.thresholds;
    const seen = new Set<string>();
    for (const s of services) {
      const id = serviceId(s);
      seen.add(id);
      let inc = this.incidents.get(id);
      if (!inc) {
        inc = { condition: 'healthy', severity: 0, fire: 0, smoke: 0, char: 0, burningFor: 0, calmFor: 0 };
        this.incidents.set(id, inc);
      }
      const { err, lat } = severityParts(s, th);
      const quiet = s.silent || s.unmonitored;
      const sev = quiet ? 0 : Math.min(1.5, Math.max(err, lat));
      inc.severity = sev;
      // Burnt out means failing: errors at the fire threshold that lasted, or errors with every
      // request gone. A slow service keeps burning; a silent one goes dark.
      const failing = err >= 1;
      const collapsed = failing && !(s.requestRate > 0);
      let want: Condition = s.unmonitored ? 'unmonitored' : s.silent ? 'dark' : sev >= 1 ? 'burning' : sev >= 0.5 ? 'warning' : 'healthy';
      if (want === 'burning' && failing && (collapsed || inc.burningFor >= th.burnoutSeconds || inc.condition === 'burnt')) want = 'burnt';
      // Bands for stepping down sit below the stepping-up thresholds.
      const down: Record<Condition, number> = { dark: 0, unmonitored: 0, healthy: 0, warning: 0.4, burning: 0.85, burnt: 0.85 };
      const calm = (c: Condition) => c === 'dark' || c === 'unmonitored';
      if (calm(want) || calm(inc.condition) || RANK[want] >= RANK[inc.condition]) {
        if (want !== inc.condition) inc.calmFor = 0;
        inc.condition = want;
      } else if (sev < down[inc.condition]) {
        inc.calmFor += dt;
        if (inc.calmFor >= th.calmSeconds) {
          inc.condition = want;
          inc.calmFor = 0;
        }
      } else {
        inc.calmFor = 0;
      }
      inc.burningFor = inc.condition === 'burning' ? inc.burningFor + dt : 0;

      const t = this.targets(inc);
      const ease = (v: number, target: number, up: number, downRate: number) => v + (target - v) * Math.min(1, dt * (target > v ? up : downRate));
      inc.fire = ease(inc.fire, t.fire, 0.8, 0.35);
      inc.smoke = ease(inc.smoke, t.smoke, 0.6, 0.25);
      const charTarget = inc.condition === 'burnt' ? 1 : inc.condition === 'burning' ? Math.min(0.85, inc.char + dt * 0.03) : 0;
      inc.char = ease(inc.char, charTarget, 0.5, 0.05);
    }
    for (const id of this.incidents.keys()) if (!seen.has(id)) this.incidents.delete(id);
  }

  private targets(inc: Incident): { fire: number; smoke: number } {
    switch (inc.condition) {
      case 'dark':
      case 'unmonitored':
      case 'healthy':
        return { fire: 0, smoke: 0 };
      case 'warning':
        return { fire: 0, smoke: 0.25 + Math.min(0.3, (inc.severity - 0.5) * 0.6) };
      case 'burning':
        return { fire: Math.min(1, 0.65 + (inc.severity - 1) * 0.7), smoke: 1 };
      case 'burnt':
        return { fire: 0.12, smoke: 0.45 };
    }
  }
}
