// Reactive last-resort recovery — D-HEAL-16, AGENT-RESILIENCE-AND-SELF-HEALING.md.
//
// The before-send HistoryGuard prevents the KNOWN malformed-request causes (tool-call/result pairing
// + tool-reference drift). This is the GUARANTEE of LIVENESS for everything else: if a request STILL
// returns `400 invalid_request_error` after the guard ran, the cause is something we didn't anticipate
// — so we progressively REDUCE the history and retry rather than stay bricked forever:
//
//   attempt 0 → PRUNE: drop the older half (trimmed forward to a real user turn); the guard then
//               re-repairs any tool-pair the cut split.
//   attempt 1 → FRESH: keep only the trailing run from the LAST user turn — a minimal state that
//               cannot be malformed. Context is lost, but the thread recovers (never a permanent block).
//
// Bounded by MAX_MALFORMED_RECOVERIES so it can never loop. Engine-blind: the caller passes an
// `isUserTurn` predicate for its own message shape (a genuine user turn, not a tool-result message).

export const MAX_MALFORMED_RECOVERIES = 2;

export function pruneForRecovery<T>(messages: T[], attempt: number, isUserTurn: (m: T) => boolean): T[] {
  // Return a fresh array even for the early-return path. The engine callers do
  // `messages.length = 0; messages.push(...pruned)` — if we returned the same reference, the
  // truncate would also empty `pruned` (same array) and the spread would push nothing, leaving
  // messages empty. That then 400s on the NEXT attempt with "messages: at least one message is
  // required" — a misleading downstream error that masked every real malformed-request 400.
  if (messages.length <= 1) return messages.slice();
  if (attempt >= 1) {
    // FRESH — the trailing run starting at the last genuine user turn (guaranteed-valid minimal state).
    for (let i = messages.length - 1; i >= 0; i--) if (isUserTurn(messages[i])) return messages.slice(i);
    return messages.slice(-1);
  }
  // PRUNE — keep the most-recent ~half, trimmed forward to the first user turn in that window.
  const tail = messages.slice(-Math.max(1, Math.ceil(messages.length / 2)));
  for (let i = 0; i < tail.length; i++) if (isUserTurn(tail[i])) return tail.slice(i);
  return tail;
}
