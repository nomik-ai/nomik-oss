// 🟢 DOMAIN LAYER — pure field-delta for the §2.4 'updated' timeline event.
//
// `next` is a FULL replacement of the record's fields (PATCH semantics), so a key present in prev but not
// in next counts as cleared (to: undefined). JSON-equality is used so a re-serialized identical value
// isn't a false change, and false/0/"" stay real values (never collapsed). Keys keep a stable order (prev
// first, then new). The `delta` (before→after per changed key) is what the review/revoke feed renders and
// what a compensating write reads to revert — RECORDS-GOVERNANCE-SPEC.md §2.1. No I/O — unit-tested in
// test/records-field-delta-test.ts.

export interface FieldDelta {
  /** Keys whose value changed (added / removed / edited), in stable order. */
  changed: string[];
  /** Per changed key, the before→after values — the diff + the revoke (compensating-write) source. */
  delta: Record<string, { from: unknown; to: unknown }>;
}

export function fieldDelta(prev: Record<string, unknown>, next: Record<string, unknown>): FieldDelta {
  const p = prev ?? {};
  const n = next ?? {};
  const keys = new Set<string>([...Object.keys(p), ...Object.keys(n)]);
  const changed: string[] = [];
  const delta: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of keys) {
    if (JSON.stringify(p[k]) !== JSON.stringify(n[k])) {
      changed.push(k);
      delta[k] = { from: p[k], to: n[k] };
    }
  }
  return { changed, delta };
}

/** The compensating update for a revoke (RECORDS-GOVERNANCE-SPEC.md §2.3): revert each delta key to its
 *  `from` — but ONLY when the record's CURRENT value still equals the event's `to`, so an edit made SINCE
 *  the event is never silently clobbered (E7 "value changed since"). Returns the full next fields map plus
 *  which keys reverted vs were skipped. Pure — unit-tested alongside fieldDelta. */
export function computeRevert(
  current: Record<string, unknown>,
  delta: Record<string, { from: unknown; to: unknown }>,
): { next: Record<string, unknown>; reverted: string[]; skipped: string[] } {
  const cur = current ?? {};
  const next: Record<string, unknown> = { ...cur };
  const reverted: string[] = [];
  const skipped: string[] = [];
  for (const [key, { from, to }] of Object.entries(delta ?? {})) {
    if (JSON.stringify(cur[key]) !== JSON.stringify(to)) { skipped.push(key); continue; } // changed since → leave it
    if (from === undefined) delete next[key]; else next[key] = from;
    reverted.push(key);
  }
  return { next, reverted, skipped };
}
