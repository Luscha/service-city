const REF = /\$\{(\w+)(?::[^}]*)?\}|\[\[(\w+)(?::[^\]]*)?\]\]|\$(\w+)/g;

/**
 * The dashboard variables the panel's queries use, with their current values, as one stable
 * string ('' when the queries use none). Services remembered without data belong to the scope they
 * were seen in, so switching e.g. $namespace does not keep the old namespace as dark buildings.
 * Grafana's own $__ variables (range, interval) are not part of it.
 */
export function scopeOf(
  targets: unknown[] | undefined,
  variables: string[],
  interpolate: (v: string) => string
): string {
  if (!targets?.length || !variables.length) {
    return '';
  }
  const known = new Set(variables);
  const used = new Set<string>();
  const text = JSON.stringify(targets);
  for (const m of text.matchAll(REF)) {
    const name = m[1] ?? m[2] ?? m[3];
    if (name && !name.startsWith('__') && known.has(name)) {
      used.add(name);
    }
  }
  return [...used]
    .sort()
    .map((n) => `${n}=${interpolate('${' + n + '}')}`)
    .join('&');
}

/** Short, stable tag of a scope for storage (FNV-1a). */
export function scopeTag(scope: string): string {
  if (!scope) {
    return '';
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < scope.length; i++) {
    h ^= scope.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}
