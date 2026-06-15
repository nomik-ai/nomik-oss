// 🟢 INFRASTRUCTURE LAYER — Channel-scope predicate for the activity stream.
//
// Pure function. Used by AgentChannelActivityWebSocketService (live tail), ActivityTraceService
// (durable replay), and NatsAgentMessagingGateway (channel-filtered subscribe). Centralizing the
// rule here keeps the live tail + replay + filter in sync — a divergence between them was the
// load-bearing bug fixed by D-ACT-ADMIN-TURN (2026-05-27).
//
// Extracted from AgentActivityWebSocketService when that service was deleted (2026-05-29) — the
// per-agent activity WS had zero remaining clients after Wave D's per-channel multiplex shipped,
// but this filter was still load-bearing. Same semantics, same fast-path: substring match against
// the NDJSON line, not JSON.parse (~100× cheaper at ~50 deltas/sec per connected client).

/**
 * Channel-scope filter predicate for an agent's activity NDJSON stream.
 * `undefined channelId` → always-pass (no filter).
 * Otherwise forward iff one of:
 *   (a) `channel === channelId` → PASS (this channel's turn — including a system-triggered
 *       `kind: 'admin'` turn scoped HERE, e.g. an agent reacting to a hire/approval/board
 *       notification that pertains to this channel; operators want that activity visible).
 *   (b) `channel` is some OTHER channel → DROP (another channel's turn leaking through).
 *   (c) no `channel` field + NOT admin → PASS (agent-global lifecycle: worker_start /
 *       persona_* / runtime_identity / control).
 *   (d) no `channel` field + `kind: 'admin'` → DROP (global board chatter with no home
 *       channel — would otherwise leak into every channel view).
 * Unparseable lines pass so a parser regression here can't silently blackhole the live stream.
 */
export function makeActivityChannelFilter(channelId?: string): (line: string) => boolean {
  if (!channelId) return () => true;
  // Hot path: this fires for every assistant_delta frame on every connected WS. The previous
  // implementation JSON.parse'd the full payload (~800 bytes) to read 2 fields — ~5µs per call.
  // Substring matching against the JSON.stringify'd shape is ~100x faster and safe because:
  //   1. Top-level keys serialize as the literal `"<key>":` (no whitespace).
  //   2. Nested string values are escape-quoted, so a `text` containing `"channel":"x"` shows up
  //      as `\"channel\":\"x\"` — the marker below (unescaped `"channel":"`) never collides.
  // Semantics identical to the prior parse-based filter: see JSDoc above.
  const CHANNEL_KEY = '"channel":"';
  const targetChannelMarker = `"channel":"${channelId}"`;
  const ADMIN_KIND_MARKER = '"kind":"admin"';
  return (line: string) => {
    const idx = line.indexOf(CHANNEL_KEY);
    if (idx === -1) {
      // No top-level `channel` field — agent-global lifecycle event. Drop if it's an admin
      // (global board chatter with no home channel); pass otherwise (worker_start / persona_* / etc.).
      return line.indexOf(ADMIN_KIND_MARKER) === -1;
    }
    // Has a channel field — pass iff it matches THIS channel.
    return line.indexOf(targetChannelMarker, idx) !== -1;
  };
}
