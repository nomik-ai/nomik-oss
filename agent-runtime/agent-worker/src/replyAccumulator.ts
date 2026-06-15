// Reply-text accumulator (D-RFS-2 leak fix, 2026-06-14). Peer to replyGate.ts: replyGate decides
// WHETHER a turn's text posts; this decides WHAT text is the turn's durable reply.
//
// INCIDENT (live trace 2026-06-14, ws c244c6f7 run b0f72fbb, deepseek-v4-flash): the durable channel
// message accumulated EVERY assistant_text block across the WHOLE tool loop, so a weak model's
// inter-iteration narration ("Let me orient." / "Now I see the full picture" / "Let me take my best
// swing") leaked into the posted reply ahead of the actual answer. The narration is legitimate to
// STREAM (activity feed) and to keep in the transcript, but it is NOT the reply.
//
// CONTRACT: the durable reply is the assistant text of the TERMINAL iteration — the text emitted
// AFTER the last tool_use. Consecutive text blocks within one iteration join with a blank line; a
// tool_use resets the accumulator (everything said before a tool was narration, not the answer). If
// the terminal iteration emits no text, the reply is '' and the post is suppressed by isNoReply.
//
// The worker applies this incrementally over the live event stream (append on assistant_text, reset
// on tool_use). `reduceTurnReply` is the same contract in batch form — it IS the worker's logic, used
// to lock the behavior in a unit test against the real leak-shaped trajectory.

/** Join a new assistant_text block onto the current iteration's reply. Empty/whitespace text is a
 *  no-op (matches the worker's `ev.text?.trim()` guard). Blank-line separated, like the worker's
 *  legacy `+=` join, so the rare multi-block iteration reads as one coherent message. */
export function appendReplyText(prev: string, next: string | undefined | null): string {
  if (!next || !next.trim()) return prev;
  return prev ? `${prev}\n\n${next}` : next;
}

/** Batch form of the worker's streaming reply accumulator — the lockable contract. Given the turn's
 *  ordered text/tool events, returns the durable reply: the text after the LAST tool_use only. */
export function reduceTurnReply(
  events: ReadonlyArray<{ kind: 'text'; text: string } | { kind: 'tool' }>,
): string {
  let reply = '';
  for (const ev of events) {
    if (ev.kind === 'tool') reply = '';            // narration before a tool is not the reply
    else reply = appendReplyText(reply, ev.text);  // append this iteration's text
  }
  return reply;
}
