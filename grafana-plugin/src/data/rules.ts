import { styleForNamespace } from '@city/layout/grid';
import type { DistrictStyle } from '@city/layout/types';
import { SERVICE_KINDS, type ServiceKind } from '@city/model/types';

/**
 * One district rule. Rules are tried in order; the first whose `match` regex matches the service
 * name (and whose `onlyKind`, if set, equals the kind inferred from the service graph) decides the
 * service's district, district style and building kind.
 *
 * `district` may use regex groups ($1) and `${namespace}` (the service_namespace / k8s namespace
 * label). A rule whose district template needs a namespace the service does not have is skipped.
 */
export interface DistrictRule {
  match: string;
  district: string;
  /** 'auto' derives the style from the district name. */
  style?: DistrictStyle | 'auto';
  /** 'auto' takes the kind inferred from the service graph (database, gateway) or 'api'. */
  kind?: ServiceKind | 'auto';
  onlyKind?: ServiceKind;
  /** Typical p95 in ms for these services (batch jobs are slow by design). */
  latencyBaselineMs?: number;
}

export type RulesPreset = 'generic' | 'custom';

/** Works for any Tempo service graph: databases, then namespace label, then name prefix. */
export const GENERIC_RULES: DistrictRule[] = [
  { match: '.*', onlyKind: 'database', district: 'databases', style: 'industrial', kind: 'database' },
  { match: '.*', district: '${namespace}', style: 'auto', kind: 'auto' },
  { match: '^([^-_.]+)[-_.]', district: '$1', style: 'auto', kind: 'auto' },
  { match: '.*', district: 'other', style: 'residential', kind: 'auto' },
];

export function rulesFor(preset: RulesPreset, custom: string | undefined): { rules: DistrictRule[]; error?: string } {
  // Panels saved with a preset that no longer exists fall back to generic.
  if (preset !== 'custom') {
    return { rules: GENERIC_RULES };
  }
  try {
    const parsed = JSON.parse(custom || '[]');
    if (!Array.isArray(parsed)) {
      throw new Error('expected a JSON array of rules');
    }
    for (const r of parsed) {
      if (typeof r?.match !== 'string' || typeof r?.district !== 'string') {
        throw new Error('every rule needs "match" and "district" strings');
      }
      new RegExp(r.match);
    }
    return { rules: parsed.length ? parsed : GENERIC_RULES };
  } catch (e) {
    return { rules: GENERIC_RULES, error: `District rules: ${(e as Error).message}; using the generic preset` };
  }
}

export interface Classified {
  district: string;
  style: DistrictStyle;
  kind: ServiceKind;
  latencyBaselineMs?: number;
}

const STYLES: ReadonlySet<string> = new Set(['downtown', 'commercial', 'residential', 'industrial']);
const KINDS: ReadonlySet<string> = new Set(SERVICE_KINDS);

/** Compiled rule list (regexes built once). */
export class Classifier {
  private compiled: Array<{ rule: DistrictRule; re: RegExp }>;

  constructor(rules: DistrictRule[]) {
    this.compiled = rules.map((rule) => ({ rule, re: new RegExp(rule.match) }));
  }

  classify(name: string, inferred: ServiceKind | null, namespace: string | undefined): Classified {
    for (const { rule, re } of this.compiled) {
      if (rule.onlyKind && rule.onlyKind !== inferred) {
        continue;
      }
      const m = re.exec(name);
      if (!m) {
        continue;
      }
      if (rule.district.includes('${namespace}') && !namespace) {
        continue;
      }
      const district = rule.district
        .replace(/\$\{namespace\}/g, namespace ?? '')
        .replace(/\$(\d)/g, (_, g) => m[Number(g)] ?? '')
        .trim();
      if (!district) {
        continue;
      }
      const style = rule.style && STYLES.has(rule.style) ? (rule.style as DistrictStyle) : styleForNamespace(district);
      const kind = rule.kind && KINDS.has(rule.kind) ? (rule.kind as ServiceKind) : (inferred ?? 'api');
      return { district, style, kind, latencyBaselineMs: rule.latencyBaselineMs };
    }
    return { district: 'other', style: 'residential', kind: inferred ?? 'api' };
  }
}
