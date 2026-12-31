import { FieldType, type DataFrame } from '@grafana/data';

export interface Row {
  labels: Record<string, string>;
  value: number;
}

/**
 * Label/value rows from a Prometheus frame in any of the shapes Grafana produces: one frame per
 * series (labels on the value field, range or instant) or a table (labels as string columns,
 * one "Value" column). Range series contribute their last non-null value. A frame without rows
 * (how Prometheus answers an empty result: the fields, no values) gives no rows.
 */
export function frameRows(frame: DataFrame): Row[] {
  const nums = frame.fields.filter((f) => f.type === FieldType.number && f.values.length > 0);
  const strs = frame.fields.filter((f) => f.type === FieldType.string);
  if (!nums.length) {
    return [];
  }
  if (strs.length) {
    const value = nums[nums.length - 1];
    const out: Row[] = [];
    for (let i = 0; i < frame.length; i++) {
      const labels: Record<string, string> = { ...(value.labels ?? {}) };
      for (const s of strs) {
        labels[s.name] = String(s.values[i] ?? '');
      }
      out.push({ labels, value: toNum(value.values[i]) });
    }
    return out;
  }
  return nums.map((f) => {
    let v = NaN;
    for (let i = f.values.length - 1; i >= 0; i--) {
      const x = f.values[i];
      if (x !== null && x !== undefined && !Number.isNaN(Number(x))) {
        v = Number(x);
        break;
      }
    }
    return { labels: { ...(f.labels ?? {}) }, value: toNum(v) };
  });
}

function toNum(x: unknown): number {
  const n = Number(x);
  return Number.isFinite(n) ? n : NaN;
}
