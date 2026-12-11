import { describe, expect, it } from 'vitest';
import { IncidentTracker, severityOf, DEFAULT_THRESHOLDS } from './incidents';
import type { Service } from './types';

const svc = (errorRate: number, requestRate = 10): Service => ({ name: 'a', namespace: 'n', kind: 'api', requestRate, errorRate, p95ms: 100 });

describe('incidents', () => {
  it('maps error rate onto the warning and burning thresholds', () => {
    expect(severityOf(svc(0), DEFAULT_THRESHOLDS)).toBeLessThan(0.5);
    expect(severityOf(svc(0.03), DEFAULT_THRESHOLDS)).toBeGreaterThanOrEqual(0.5);
    expect(severityOf(svc(0.1), DEFAULT_THRESHOLDS)).toBeGreaterThanOrEqual(1);
  });

  it('steps up at once but only steps down after a calm period (no flicker)', () => {
    const t = new IncidentTracker();
    t.update([svc(0.1)], 0.1);
    expect(t.incidents.get('n/a')!.condition).toBe('burning');
    for (let k = 0; k < 10; k++) t.update([svc(k % 2 ? 0.1 : 0.0)], 0.2);
    expect(t.incidents.get('n/a')!.condition).toBe('burning');
    for (let k = 0; k < 30; k++) t.update([svc(0)], 0.2);
    expect(t.incidents.get('n/a')!.condition).toBe('healthy');
  });

  it('burns out without traffic and after sustained failure', () => {
    const t = new IncidentTracker();
    t.update([svc(0.5, 0)], 0.1);
    expect(t.incidents.get('n/a')!.condition).toBe('burnt');
    const u = new IncidentTracker();
    for (let k = 0; k < 500; k++) u.update([svc(0.5)], 0.1);
    expect(u.incidents.get('n/a')!.condition).toBe('burnt');
  });

  it('a silent service goes dark and never burns; a slow one burns but never burns out', () => {
    const t = new IncidentTracker();
    const silent: Service = { ...svc(0, 0), name: 'quiet', silent: true };
    const slow: Service = { ...svc(0, 0.003), name: 'slow', p95ms: 250 * 20 };
    for (let k = 0; k < 600; k++) t.update([silent, slow], 0.1);
    expect(t.incidents.get('n/quiet')!.condition).toBe('dark');
    expect(t.incidents.get('n/slow')!.condition).toBe('burning');
  });

  it('low but non-zero traffic with errors burns instead of burning out at once', () => {
    const t = new IncidentTracker();
    t.update([svc(0.5, 0.003)], 0.1);
    expect(t.incidents.get('n/a')!.condition).toBe('burning');
  });
});
