import type { DistrictStyle } from '../layout/types';

export type ServiceKind = 'api' | 'gateway' | 'database' | 'worker' | 'collector' | 'frontend';

export const SERVICE_KINDS: readonly ServiceKind[] = ['api', 'gateway', 'database', 'worker', 'collector', 'frontend'];

export interface Service {
  name: string;
  namespace: string;
  kind: ServiceKind;
  /** req/s */
  requestRate: number;
  /** 0..1 */
  errorRate: number;
  p95ms: number;
  /**
   * Creation time (ms epoch, e.g. a Deployment's creationTimestamp). Optional, but when present it is
   * the layout's placement priority, which makes cold-start layouts append-only.
   */
  createdAt?: number;
  /** Building tier 0..4; when absent the layout derives it from requestRate on a fixed log scale. */
  tier?: number;
  /** Seen before but without traffic now: the building goes dark instead of burning. */
  silent?: boolean;
  /** Known only from an inventory (e.g. Kubernetes workloads), never seen in traces. Never burns. */
  unmonitored?: boolean;
  /** Typical p95 (ms) for this service; overrides the kind's baseline for latency severity. */
  latencyBaselineMs?: number;
}

export interface Edge {
  /** serviceId of caller */
  from: string;
  /** serviceId of callee */
  to: string;
  /** req/s */
  rate: number;
}

export interface Dataset {
  services: Service[];
  edges: Edge[];
  /** District style per namespace; unlisted namespaces fall back to the name heuristics. */
  styles?: Record<string, DistrictStyle>;
}

export const serviceId = (s: Pick<Service, 'namespace' | 'name'>): string => `${s.namespace}/${s.name}`;

export type Health = 'ok' | 'degraded' | 'critical';

/** Per-building runtime state; the visual layer reads it, the data layer writes it. */
export interface BuildingState {
  id: string;
  health: Health;
  /** 1 = healthy, 0 = down */
  healthScore: number;
}

export function healthOf(s: Service): BuildingState {
  const latencyPenalty = Math.max(0, Math.min(1, (s.p95ms - 300) / 1700));
  const errorPenalty = Math.max(0, Math.min(1, s.errorRate / 0.1));
  const score = 1 - Math.max(errorPenalty, latencyPenalty * 0.6);
  const health: Health = score > 0.8 ? 'ok' : score > 0.4 ? 'degraded' : 'critical';
  return { id: serviceId(s), health, healthScore: score };
}
