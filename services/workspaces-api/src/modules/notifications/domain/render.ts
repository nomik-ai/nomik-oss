// Per-event-type title/body rendering. The envelope alone (type/class/priority)
// produces a useful generic title, but each known type has a structured payload
// (defined in @nomik/platform/events) we can mine for a concrete one-liner.
//
// Renderer is pure: envelope + raw payload object → {title, body?}. Unknown types
// fall back to a humanised envelope (event.type as title). Adding a new event
// schema only requires extending this switch — the consumer never has to.

import type { EventEnvelope } from '@nomik/platform/events';

export interface Rendered {
  title: string;
  body?: string;
}

// Whole numbers render decimal-less ($50 not $50.00); fractional values keep
// two places ($1.50). Matches the notifications-test acceptance expectations.
const fmtUsd = (n: number): string =>
  `$${Number.isInteger(n) ? n.toFixed(0) : n.toFixed(2)}`;

// Loose accessor — payloads arrive un-typed from the trust boundary (parseEvent
// strips type info when we widen back to EventEnvelope for the classifier path).
function field<T = unknown>(p: unknown, key: string): T | undefined {
  return p && typeof p === 'object' ? (p as Record<string, unknown>)[key] as T : undefined;
}

export function render(event: EventEnvelope, payload?: unknown): Rendered {
  switch (event.type) {
    case 'cost.cap.hard': {
      const scope = field<string>(payload, 'scope');
      const scopeId = field<string>(payload, 'scopeId');
      const window = field<string>(payload, 'window');
      const limit = field<number>(payload, 'limitUsd');
      const actual = field<number>(payload, 'actualUsd');
      if (scope && scopeId && window && typeof limit === 'number' && typeof actual === 'number') {
        return {
          title: `Hard cap hit — ${scope} ${scopeId} used ${fmtUsd(actual)} / ${fmtUsd(limit)} (${window})`,
          body: 'Budget pause engaged. Resume or raise the cap to unblock.',
        };
      }
      return { title: 'Hard cap hit' };
    }
    case 'cost.cap.soft': {
      const scope = field<string>(payload, 'scope');
      const scopeId = field<string>(payload, 'scopeId');
      const window = field<string>(payload, 'window');
      const pct = field<number>(payload, 'percentage');
      if (scope && scopeId && window && typeof pct === 'number') {
        return {
          title: `Approaching cap — ${scope} ${scopeId} at ${Math.round(pct)}% (${window})`,
        };
      }
      return { title: 'Approaching cap' };
    }
    case 'gate.needs_approval': {
      const who = field<string>(payload, 'agentDisplayName') ?? 'An agent';
      const what = field<string>(payload, 'tool') ?? 'an action';
      const approvalId = field<string>(payload, 'approvalId');
      // Stash approvalId in the body (JSON, like mention.received's channelId) so a
      // snooze/reminder re-delivery — which reconstructs the event from the stored row,
      // not the original NATS payload — can recover it to re-deep-link + re-mint an
      // action token. Push/email sanitize JSON bodies, so it's never shown raw.
      return {
        title: `${who} requested approval for ${what}`,
        body: approvalId ? JSON.stringify({ approvalId }) : undefined,
      };
    }
    case 'mention.received': {
      const who = field<string>(payload, 'fromDisplayName') ?? 'Someone';
      const where = field<string>(payload, 'channel');
      const channelId = field<string>(payload, 'channelId');
      // Stash channelId in the body as JSON when producers carry it — lets the
      // frontend toast-suppress when the operator is already viewing that
      // channel (legacy "skip if viewing" behavior, restored over the wire).
      return {
        title: where ? `${who} mentioned you in #${where}` : `${who} mentioned you`,
        body: channelId ? JSON.stringify({ channelId }) : undefined,
      };
    }
    case 'channel.member_added': {
      // CHANNEL-INVITE — an agent opened a channel and added you to it (operator-reported
      // "I never get invited to this channel", 2026-06-11). Emitted as class='mention' so the
      // operator toast + bell + "Open" click-through fire for free (useOperatorNotifications
      // routes every mention-class entry that way). Body carries channelId for the jump — same
      // contract as mention.received.
      const who = field<string>(payload, 'addedByDisplayName') ?? 'An agent';
      const where = field<string>(payload, 'channelTitle');
      const channelId = field<string>(payload, 'channelId');
      return {
        title: where ? `${who} added you to #${where}` : `${who} added you to a channel`,
        body: channelId ? JSON.stringify({ channelId }) : undefined,
      };
    }
    case 'money.spent': {
      const amount = field<number>(payload, 'amount');
      const currency = field<string>(payload, 'currency');
      const payee = field<string>(payload, 'payee');
      const kind = field<string>(payload, 'connectorKind');
      if (typeof amount === 'number') {
        const money = `${currency ? currency + ' ' : ''}${amount.toFixed(2)}`;
        const to = payee ? ` to ${payee}` : '';
        const via = kind ? ` via ${kind}` : '';
        return {
          title: `An agent paid ${money}${to}${via}`,
          body: 'Autonomous payment under a signed mandate. Review or revoke the mandate in Autonomy.',
        };
      }
      return { title: 'An agent made a payment under a mandate' };
    }
    case 'money.reservation_stale': {
      const amount = field<number>(payload, 'amount');
      const currency = field<string>(payload, 'currency');
      const payee = field<string>(payload, 'payee');
      const kind = field<string>(payload, 'connectorKind');
      const money = typeof amount === 'number' ? `${currency ? currency + ' ' : ''}${amount.toFixed(2)}` : 'a payment';
      const to = payee ? ` to ${payee}` : '';
      const via = kind ? ` via ${kind}` : '';
      return {
        title: `Unconfirmed payment — ${money}${to}${via}`,
        body: 'An agent reserved this spend under a mandate but the action never confirmed (likely a crash mid-payment). The budget is held. Verify at the provider whether it went through, then revoke or adjust the mandate.',
      };
    }
    case 'connector.needs_auth': {
      // An agent needs an integration you haven't connected yet (or its access
      // was never granted). Body carries the connector kind so the push deep-links
      // straight to the OAuth start. NOTIFICATION-ENGINE.md §4 (actionable).
      const kind = field<string>(payload, 'connectorKind') ?? field<string>(payload, 'kind');
      const who = field<string>(payload, 'agentDisplayName') ?? 'An agent';
      const reason = field<string>(payload, 'reason');
      return {
        title: kind ? `${who} needs you to connect ${kind}` : `${who} needs an integration connected`,
        body: JSON.stringify({ connectorKind: kind, reason: reason ?? null }),
      };
    }
    case 'connector.revoked': {
      // A previously-working binding stopped authenticating (token expired,
      // revoked at the provider, app uninstalled). Proactive re-auth prompt so
      // actions stop silently failing.
      const kind = field<string>(payload, 'connectorKind') ?? field<string>(payload, 'kind');
      return {
        title: kind ? `Reconnect ${kind} — access expired` : 'A connector needs to be reconnected',
        body: JSON.stringify({ connectorKind: kind, reason: field<string>(payload, 'reason') ?? 'credential-refresh-failed' }),
      };
    }
    case 'hire.blocked': {
      // A new agent was approved but can't start — usually no active AI provider
      // in the workspace. The workspace owner has to connect one to unblock.
      const role = field<string>(payload, 'role') ?? field<string>(payload, 'agentDisplayName') ?? 'A new agent';
      const reason = field<string>(payload, 'reason');
      return {
        title: `${role} is hired but waiting to start`,
        body: reason ?? 'Connect an AI provider so the new agent has a model to run on.',
      };
    }
    case 'agent.notice': {
      // A deliberate notice an agent or a workflow sent the operator (notify_operator
      // tool / workflow `notify` step). The message IS the title; the optional deepLink
      // rides in the body (JSON, like mention.received's channelId) so push/email
      // sanitize it and the in-app toast can deep-link.
      const message = field<string>(payload, 'message') ?? 'You have a new notification';
      const who = field<string>(payload, 'fromDisplayName');
      const deepLink = field<string>(payload, 'deepLink');
      return {
        title: who ? `${who}: ${message}` : message,
        body: deepLink ? JSON.stringify({ deepLink }) : undefined,
      };
    }
    default:
      return { title: event.type };
  }
}
