// CONNECTOR-PRINCIPAL-BINDING §9.2 — the run-snapshot + mixed-principal fail-closed rule.
//
// A turn may coalesce several inbox messages on one thread. For connector dispatch we need exactly
// one thing: the runtime-api-signed `wakerAssertion` this turn is allowed to present (which decides
// whose PERSONAL bindings an agent may use) — or nothing, fail-closed. The rule:
//   - all messages carrying an actingPrincipalId agree on ONE principal ⇒ use the most recent
//     assertion minted for them (any valid one works; the latest is least likely to be expired);
//   - none carry one (cron / alwaysOn / system) ⇒ none (autonomous → personal bindings unreachable);
//   - they DISAGREE (≥2 distinct principals in one turn) ⇒ none (the agent must ask which person to
//     act for — it NEVER silently picks the last sender; the same shared-mutable-state class as the
//     2026-05-29 leak). DMs are single-principal; only channels can coalesce multiple.
//
// Pure + deterministic over its input → unit-testable in isolation (the security rule lives in one
// tested function, not inlined in the worker loop). `actingPrincipalId` is advisory (a per-human
// grouping key, never trusted for authorization — the signed assertion is the only authority).

/** The minimal envelope shape the resolver reads. */
export interface ActingBatchMessage {
  actingPrincipalId?: string;
  wakerAssertion?: string;
}

/**
 * The waker assertion this turn may present, or `undefined` to dispatch with NO acting principal
 * (autonomous, mixed-principal, or simply unsigned) — in which case personal bindings fail closed.
 */
export function resolveTurnWakerAssertion(messages: readonly ActingBatchMessage[]): string | undefined {
  const distinct = new Set<string>();
  for (const m of messages) {
    if (typeof m.actingPrincipalId === 'string' && m.actingPrincipalId) distinct.add(m.actingPrincipalId);
  }
  if (distinct.size !== 1) return undefined; // 0 = autonomous · >1 = mixed batch ⇒ fail-closed
  const [principalId] = distinct;
  // Most recent assertion minted for that principal (scan from the end of the batch).
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.actingPrincipalId === principalId && typeof m.wakerAssertion === 'string' && m.wakerAssertion) {
      return m.wakerAssertion;
    }
  }
  return undefined; // single principal, but no assertion present (advisory id only) ⇒ fail-closed
}

/**
 * CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the human this turn acts on
 * behalf of, for the in-chat provenance chip ("acting as Alice"). EXACTLY the same single-distinct
 * rule as the assertion (0 = autonomous, >1 = mixed ⇒ undefined) so the chip can NEVER show a name
 * the agent isn't actually authorized to act as — the advisory id shown always matches the principal
 * the signed assertion (if any) was minted for. Advisory only: it's a display label, never an
 * authorization input (the signed assertion remains the sole authority for using a personal binding).
 */
export function resolveTurnActingPrincipal(messages: readonly ActingBatchMessage[]): string | undefined {
  const distinct = new Set<string>();
  for (const m of messages) {
    if (typeof m.actingPrincipalId === 'string' && m.actingPrincipalId) distinct.add(m.actingPrincipalId);
  }
  return distinct.size === 1 ? [...distinct][0] : undefined;
}
