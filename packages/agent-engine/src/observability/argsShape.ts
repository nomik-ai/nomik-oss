// 🟦 OBSERVABILITY HELPER — Phase 3.5 LEARNING extension (§0.9.C).
//
// Compute a 16-hex-char SHA-256 of the SORTED KEY SET of a tool args object.
// Lets the backoffice cluster "called X with shape A vs B" without ever
// exposing the actual values (preserves the PII bytes-only contract).
//
// Pure function — no side effects, no I/O, sub-µs cost for typical args
// objects (under 50 keys). Called from each engine at the analytics_tool_event
// yield site.

import { createHash } from 'node:crypto';

export function computeArgsShapeSha(args: unknown): string {
  // Recursive key collection — for a nested object {a:{b:1, c:2}, d:3}
  // we produce 'a.b|a.c|d' (alphabetized) — captures structure not values.
  const keys: string[] = [];
  collectKeys(args, '', keys);
  if (keys.length === 0) return '0000000000000000';
  keys.sort();
  return createHash('sha256').update(keys.join('|')).digest('hex').slice(0, 16);
}

function collectKeys(v: unknown, prefix: string, acc: string[]): void {
  if (v === null || v === undefined) return;
  if (typeof v !== 'object') return;
  if (Array.isArray(v)) {
    // Arrays — capture as "prefix[]" once (not per index, which would explode
    // the shape on length variations).
    if (v.length > 0) {
      acc.push(prefix + '[]');
      collectKeys(v[0], prefix + '[]', acc);
    }
    return;
  }
  for (const k of Object.keys(v as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${k}` : k;
    acc.push(full);
    collectKeys((v as Record<string, unknown>)[k], full, acc);
  }
}
