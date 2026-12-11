import { FieldType, type DataFrame } from '@grafana/data';
import type { RouteHop } from '@city/npc/walkers';

export interface Span {
  service: string;
  start: number;
  end: number;
  error: boolean;
}

/** Trace ids from Tempo search frames (a "traceID" column, possibly in nested frames). */
export function traceIds(frames: DataFrame[]): string[] {
  const out: string[] = [];
  for (const f of frames) {
    const field = f.fields.find((x) => /^trace_?id$/i.test(x.name) && x.type === FieldType.string);
    if (field) {
      for (const v of field.values) {
        if (typeof v === 'string' && v) {
          // Tempo search drops leading zeros; /api/traces wants all 32 hex digits.
          out.push(/^[0-9a-f]+$/i.test(v) && v.length < 32 ? v.padStart(32, '0') : v);
        }
      }
    }
  }
  return [...new Set(out)];
}

/** Spans of a Tempo /api/traces (v1) or /api/v2/traces response (OTLP JSON, `batches` or `resourceSpans`). */
export function spansOf(res: unknown): Span[] {
  const wrapped = res as { trace?: unknown };
  const r = (wrapped?.trace ?? res) as { batches?: unknown[]; resourceSpans?: unknown[] };
  const batches = (r?.batches ?? r?.resourceSpans ?? []) as Array<{
    resource?: { attributes?: Array<{ key: string; value?: { stringValue?: string } }> };
    scopeSpans?: Array<{ spans?: RawSpan[] }>;
    instrumentationLibrarySpans?: Array<{ spans?: RawSpan[] }>;
  }>;
  const out: Span[] = [];
  for (const b of batches) {
    const service = b.resource?.attributes?.find((a) => a.key === 'service.name')?.value?.stringValue;
    if (!service) {
      continue;
    }
    for (const s of [...(b.scopeSpans ?? []), ...(b.instrumentationLibrarySpans ?? [])]) {
      for (const sp of s.spans ?? []) {
        const start = Number(sp.startTimeUnixNano) / 1e6;
        const end = Number(sp.endTimeUnixNano) / 1e6;
        const code = sp.status?.code;
        out.push({ service, start, end: Math.max(start, end), error: code === 2 || code === 'STATUS_CODE_ERROR' });
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

interface RawSpan {
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  status?: { code?: number | string };
}

/**
 * Service hops in order of first appearance, consecutive repeats merged. Wait at each door grows
 * with the log of that service's busy time (0.4 s .. ~4 s), so a 2 s span reads as a queue
 * without stalling the walker for real time.
 */
export function routeOf(spans: Span[], byName: Map<string, string>): RouteHop[] | null {
  const hops: Array<{ service: string; busy: number; error: boolean }> = [];
  for (const s of spans) {
    const id = byName.get(s.service);
    if (!id) {
      continue;
    }
    const last = hops[hops.length - 1];
    if (last && last.service === id) {
      last.busy += s.end - s.start;
      last.error ||= s.error;
    } else {
      hops.push({ service: id, busy: s.end - s.start, error: s.error });
    }
  }
  if (hops.length < 2) {
    return null;
  }
  return hops
    .slice(0, 8)
    .map((h) => ({ service: h.service, wait: Math.min(4, 0.4 + 1.1 * Math.log10(1 + h.busy / 50)), error: h.error }));
}
