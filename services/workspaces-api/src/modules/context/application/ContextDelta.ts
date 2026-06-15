// 🔵 APPLICATION LAYER — B4 Context Genesis: the living-context delta (05c CM4). A standing daily sweep
// re-discovers the world and diffs it against the persisted contexts: a context is BORN (new), GROWS
// (more members/cohesion), SUPERSEDES (its identity sharpened — same people, new dominant label), or
// DECAYS (idle → dormant; recoverable, never deleted). Each delta streams as a gentle tick, never a
// blocking re-scan. Pure compute + an apply step that persists through a small store port (testable
// without a DB). The bi-temporal FACT supersession (a single-valued fact closing with a date) is F2's
// edge-level concern; this is the CONTEXT-level lifecycle.

import type { ContextRow, ContextPerson, ContextSignature, DiscoveredContext } from '../domain/types';
import type { CreateContextInput, UpdateContextPatch } from '../domain/ContextRepository';

export type ContextDeltaType = 'born' | 'grows' | 'supersedes' | 'decays';

export interface ContextDelta {
  type: ContextDeltaType;
  label: string;
  detail: string;
  contextId?: string;           // the existing context (grows / supersedes / decays)
  proposed?: DiscoveredContext; // the fresh discovered context (born → create; grows/supersedes → refresh its inside)
  newLabel?: string;            // supersedes → the sharpened label
  sizeWas?: number;
  sizeNow?: number;
}

/** The discovery metadata we stamp on a context so the daily diff can compare it (size · recency · who) and
 *  the card can render its inside (resolved people + topic signature), never just raw emails. */
export interface ContextDiscoveryMeta {
  size?: number;
  lastSeen?: number;
  emails?: string[];
  people?: ContextPerson[];     // resolved participants (name+email+domain) — the legible card body
  members?: string[];           // display names (genesis-sweep rows store this; people supersedes it)
  signature?: ContextSignature; // domains/topics/humanShare — the topic chips + the multi-org spread
}

/** The slice of the context repository the apply step needs — keeps the delta engine unit-testable. */
export interface ContextStorePort {
  createContext(input: CreateContextInput): Promise<ContextRow>;
  updateContext(id: string, patch: UpdateContextPatch): Promise<ContextRow | null>;
  closeContext(id: string, to: 'dormant' | 'archived'): Promise<ContextRow | null>;
}

export interface DeltaOptions {
  dormancyDays?: number;   // idle longer than this → decays to dormant (default 365)
  overlapThreshold?: number; // member-email overlap fraction to call two contexts "the same" (default 0.5)
}

const DAY_MS = 86_400_000;
const norm = (s: string): string => s.trim().toLowerCase();
const meta = (c: ContextRow): ContextDiscoveryMeta => (c.discovery ?? {}) as ContextDiscoveryMeta;

function overlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b.map(norm));
  const shared = a.filter((x) => setB.has(norm(x))).length;
  return shared / Math.min(a.length, b.length);
}

/** Diff freshly-discovered contexts against the persisted active set → the four lifecycle deltas. */
export function computeContextDeltas(existing: ContextRow[], fresh: DiscoveredContext[], now: number, opts: DeltaOptions = {}): ContextDelta[] {
  const dormancyMs = (opts.dormancyDays ?? 365) * DAY_MS;
  const threshold = opts.overlapThreshold ?? 0.5;
  const live = existing.filter((c) => c.status === 'active' || c.status === 'proposed');
  const byLabel = new Map(live.map((c) => [norm(c.label), c]));
  const matched = new Set<string>();
  const deltas: ContextDelta[] = [];

  for (const f of fresh) {
    const labelMatch = byLabel.get(norm(f.label));
    if (labelMatch) {
      matched.add(labelMatch.id);
      const was = meta(labelMatch).size ?? 0;
      if (f.size > was) deltas.push({ type: 'grows', label: f.label, contextId: labelMatch.id, proposed: f, detail: `${was} → ${f.size} members`, sizeWas: was, sizeNow: f.size });
      continue; // same label, same-or-smaller size → sharpened but no surfaced delta
    }
    // no label match — is it the SAME context under a sharpened label (member overlap)?
    const overlapMatch = live.find((c) => !matched.has(c.id) && overlap(f.emails, meta(c).emails ?? []) >= threshold);
    if (overlapMatch) {
      matched.add(overlapMatch.id);
      deltas.push({ type: 'supersedes', label: overlapMatch.label, contextId: overlapMatch.id, proposed: f, newLabel: f.label, detail: `"${overlapMatch.label}" → "${f.label}" (kept in history)` });
      continue;
    }
    deltas.push({ type: 'born', label: f.label, detail: `${f.size} members · ${f.kind}`, proposed: f });
  }

  // existing live contexts no fresh evidence touched AND idle past the dormancy window → decay.
  // Recency = the stamped discovery.lastSeen if present, else the row's own updated_at (a context the
  // daily sweep matched gets updated → fresh updated_at; one no sweep has touched in a year is idle).
  // Without the updated_at fallback, decay would never fire in production (nothing stamps lastSeen).
  for (const c of live) {
    if (matched.has(c.id)) continue;
    const lastSeen = meta(c).lastSeen ?? (c.updatedAt ? Date.parse(c.updatedAt) : NaN);
    if (Number.isFinite(lastSeen) && now - lastSeen > dormancyMs) {
      deltas.push({ type: 'decays', label: c.label, contextId: c.id, detail: `idle ${Math.round((now - lastSeen) / DAY_MS)}d → dormant (recoverable)` });
    }
  }
  return deltas;
}

/** The flywheel (CM4 §1): connecting a tool ENRICHES its context — "Stripe connected → live MRR". A
 *  connect is a `grows` delta on the matched context (deeper re-run queued). Pure; applied via the store. */
export function connectEnrichmentDelta(context: ContextRow, connectorKind: string): ContextDelta {
  return { type: 'grows', label: context.label, contextId: context.id, detail: `${connectorKind} connected → richer context, deeper re-run queued`, sizeNow: ((context.discovery ?? {}) as ContextDiscoveryMeta).size };
}

/** Persist the deltas through the store (born→create · grows/supersedes→update · decays→close dormant).
 *  Idempotent-ish: each delta maps to exactly one write. Returns the deltas that were applied. */
export async function applyDeltas(deltas: ContextDelta[], store: ContextStorePort, opts: { ownerPrincipalId?: string | null } = {}): Promise<ContextDelta[]> {
  const applied: ContextDelta[] = [];
  for (const d of deltas) {
    try {
      if (d.type === 'born' && d.proposed) {
        await store.createContext({
          kind: d.proposed.kind, label: d.proposed.label, status: 'proposed', confidence: d.proposed.confidence,
          ownerPrincipalId: opts.ownerPrincipalId ?? null,
          // Persist the resolved people + signature, not just emails — so the born card is legible (names +
          // topics + the org spread) on the very first open, before any confirm (the UI rule).
          discovery: freshDiscovery(d.proposed),
        });
      } else if (d.type === 'grows' && d.contextId) {
        // Sharpen confidence AND refresh the inside (people/topics) when the re-sweep carried fresh discovery.
        await store.updateContext(d.contextId, { confidence: clamp01(sizeConfidence(d.sizeNow)), ...(d.proposed ? { discovery: freshDiscovery(d.proposed) } : {}) });
      } else if (d.type === 'supersedes' && d.contextId && d.newLabel) {
        await store.updateContext(d.contextId, { label: d.newLabel, ...(d.proposed ? { discovery: freshDiscovery(d.proposed) } : {}) });
      } else if (d.type === 'decays' && d.contextId) {
        await store.closeContext(d.contextId, 'dormant');
      } else {
        continue;
      }
      applied.push(d);
    } catch {
      // one bad write never aborts the rest of the daily delta — the tick is best-effort + resumes tomorrow
    }
  }
  return applied;
}

/** The discovery blob persisted from a fresh re-sweep — the resolved people + topic signature the card
 *  renders, not just raw emails. One shape for born + grows + supersedes (the verbs that write); a context
 *  matched unchanged keeps its prior inside until it next grows or is superseded.
 *  (No `lastSeen`: decay reads `updated_at` as the recency fallback, and a re-swept row is freshly updated.) */
function freshDiscovery(f: DiscoveredContext): Record<string, unknown> {
  return { size: f.size, emails: f.emails, people: f.people, signature: f.signature, source: 'daily-sweep' };
}

function sizeConfidence(size?: number): number {
  // more members → higher (still proposed, < 1) confidence as the cluster sharpens
  return 0.4 + Math.min(0.5, (size ?? 0) * 0.02);
}
function clamp01(n: number): number {
  return Math.max(0, Math.min(0.95, n));
}
