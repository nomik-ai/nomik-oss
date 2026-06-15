// IN-SANDBOX MIRROR of @nomik/platform `canViewMessage` (packages/platform/src/events/messaging.ts).
//
// The in-container services (mcp-agent-server, agent-worker) do NOT depend on @nomik/platform — they
// share logic via this `agent-runtime/shared/` module instead. This is a verbatim mirror of the
// canonical scoped-message visibility predicate; KEEP THE TWO IN LOCKSTEP. Same security edges:
//   - absent / mode!=='scoped'  ⇒ visible (every pre-P1 row — back-compat).
//   - scoped + no viewer        ⇒ NOT visible.
//   - scoped + viewer in visibleTo (or the author) ⇒ visible.
//   - corrupt scoped (missing/non-array/empty visibleTo) ⇒ NOT visible (fail closed).
//
// Both sides have a matrix test: packages/platform/test/can-view-message-test.mjs (canonical) +
// agent-runtime/mcp-agent-server/test/message-audience-mirror-test.ts (this mirror).

export interface AudienceLike {
  mode?: string;
  visibleTo?: unknown;
}
export interface ScopableMessage {
  from?: string;
  audience?: AudienceLike | null;
}

/** THE in-sandbox visibility predicate — the rule the agent read seams (S5) apply. `principalId`
 *  is the viewer's identity id (an agent passes `this.agentId`); pass undefined for no viewer. */
export function canViewMessage(principalId: string | undefined | null, msg: ScopableMessage | null | undefined): boolean {
  const audience = msg?.audience;
  if (!audience || audience.mode !== 'scoped') return true;
  if (!principalId) return false;
  const visibleTo = Array.isArray(audience.visibleTo) ? audience.visibleTo : [];
  if (visibleTo.includes(principalId)) return true;
  return !!msg?.from && msg.from === principalId;
}
