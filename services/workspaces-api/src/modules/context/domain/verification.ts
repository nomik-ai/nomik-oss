// 🟢 DOMAIN LAYER — P3/G adversarial verification of the high-stakes facts. The comprehension can be
// confidently wrong about money / a deadline / a commitment — and those drive the money rollup AND the
// gated chase, so a hallucinated amount is the costliest error. Before such a fact is surfaced or
// projected, a cheap REFUTE pass re-checks it against the thread text; an unsupported claim is dropped.
//
// Pure: the claim extraction, the prune, and the zod + JSON tool-schema the refuter is constrained to. No I/O.

import { z } from 'zod';
import type { ThreadComprehension } from './comprehension';

/** A verifiable, high-stakes claim pulled from a comprehension — the only facts worth a refute pass. */
export interface FactClaim { kind: 'money' | 'deadline' | 'commitment'; text: string }

/** The claims to verify, in a STABLE order (money · each deadline · each commitment) so verdicts align. */
export function claimsOf(c: ThreadComprehension): FactClaim[] {
  const out: FactClaim[] = [];
  if (c.money) out.push({ kind: 'money', text: `${c.money.currency} ${c.money.amount} (${c.money.direction}) — ${c.money.what}` });
  for (const d of c.deadlines ?? []) out.push({ kind: 'deadline', text: `${d.date}${d.what ? ` — ${d.what}` : ''}` });
  for (const cm of c.commitments ?? []) out.push({ kind: 'commitment', text: `${cm.who}: ${cm.what}` });
  return out;
}

/** Apply the refute verdicts (aligned to claimsOf order) → a comprehension with the UNSUPPORTED money /
 *  deadlines / commitments removed. A short verdict list (model under-answered) keeps the unjudged claims
 *  (fail-OPEN on the verifier, not the facts — we never invent, but we don't silently drop on a flaky check). */
export function pruneUnsupported(c: ThreadComprehension, supported: readonly boolean[]): ThreadComprehension {
  const ok = (i: number): boolean => (i < supported.length ? supported[i] : true);
  let i = 0;
  const money = c.money ? (ok(i++) ? c.money : null) : null;
  const deadlines = (c.deadlines ?? []).filter(() => ok(i++));
  const commitments = (c.commitments ?? []).filter(() => ok(i++));
  return { ...c, money, deadlines, commitments };
}

/** zod contract for the refuter's structured reply — one verdict per claim, in order. */
export const VerificationSchema = z.object({
  verdicts: z.array(z.object({ index: z.number(), supported: z.boolean(), why: z.string().optional() })),
});
export type Verification = z.infer<typeof VerificationSchema>;

/** The JSON Schema the refuter's forced tool is constrained to (lock-step with VerificationSchema). */
export const VERIFICATION_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      description: 'One verdict per numbered claim, in the same order.',
      items: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'The claim number (0-based) being judged.' },
          supported: { type: 'boolean', description: 'true only if the thread text clearly supports the claim; false if absent, vague, or invented.' },
          why: { type: 'string' },
        },
        required: ['index', 'supported'],
      },
    },
  },
  required: ['verdicts'],
} as const;

/** Fold the verdict list (possibly out of order / partial) into a supported[] aligned to claimsOf order. */
export function supportedFlags(claimCount: number, v: Verification): boolean[] {
  const flags = new Array<boolean>(claimCount).fill(true); // fail-open per claim (verifier flakiness ≠ drop)
  for (const verdict of v.verdicts) if (verdict.index >= 0 && verdict.index < claimCount) flags[verdict.index] = verdict.supported;
  return flags;
}
