// 🟢 DOMAIN — next-UX P1 scoped messages: the per-viewer read-redaction (wiring/03 S2–S4).
//
// ONE stored copy of each message; visibility is filter-on-read. Every FE-facing read seam
// (S2 history, S3 live WS, S4 thread) maps its rows through this single function so the collapsed-
// placeholder shape lives in EXACTLY ONE place — a missed field on one seam can't re-leak. The
// platform `canViewMessage` predicate is the visibility rule; this is the redaction that rides it.
//
// Agent reads (S5) and inbox/wake fan-out (S6) OMIT rather than placeholder — an agent or a wake
// target simply never sees a row it can't view, so they use `canViewMessage` directly (a placeholder
// is a UI affordance only). The sidebar/firehose egresses (S10) strip differently (body-only) and
// have their own seam edits.

import { canViewMessage } from '@nomik/platform';
import type { ChannelMessage } from '../../domain/messaging/Channel';

/** The collapsed placeholder a NON-recipient sees for a scoped message: timeline position + author
 *  (dimmed-avatar affordance) preserved; body, mentions, widget, trace, thread structure, and the
 *  REAL recipient set all stripped. The audience is redacted to a bare scoped marker so the FE
 *  renders the `--scoped` collapsed row (its own canViewMessage returns false on visibleTo:[]) while
 *  learning NOTHING about who can see it. */
function scopedPlaceholder(msg: Extract<ChannelMessage, { kind?: 'chat' }>): ChannelMessage {
  return {
    kind: 'chat',
    id: msg.id,
    channelId: msg.channelId,
    from: msg.from,
    ...(msg.fromAlias ? { fromAlias: msg.fromAlias } : {}),
    mentions: [],
    content: '',
    timestamp: msg.timestamp,
    ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
    audience: { mode: 'scoped', visibleTo: [], reason: '' },
  };
}

/** Map one channel row to what `viewerPrincipalId` is allowed to see.
 *   - system rows: never scoped → passthrough.
 *   - channel-wide / pre-P1 rows: passthrough (canViewMessage is true).
 *   - scoped + viewer is a recipient (or the author): passthrough WITH the real audience (so the
 *     FE shows the lockbar reason).
 *   - scoped + viewer is NOT a recipient: the collapsed placeholder.
 *  `viewerPrincipalId` is the VIEWER's identity.principals.id (undefined ⇒ anonymous ⇒ sees only
 *  channel-wide rows). Pure + total — safe to call on every row of every page. */
export function redactChannelMessageForViewer(
  msg: ChannelMessage,
  viewerPrincipalId: string | undefined,
): ChannelMessage {
  if (msg.kind === 'system') return msg;
  if (canViewMessage(viewerPrincipalId, msg)) return msg;
  return scopedPlaceholder(msg);
}
