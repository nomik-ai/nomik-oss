// Pure routing classifier — event envelope → "should this become a notification
// + via which channels?". No I/O, no DB, no presence (server-side presence is
// DEFERRED per WS8 §132). The inline-first rule lives here:
//
//   needs_judgment === false  →  drop (browse-only inbox would be a firehose)
//   needs_judgment === true   →  persist as in-app inbox entry
//
// Per-user channel routing (the per_class pref) layers on top in the repo; the
// classifier just decides "persist Y/N + default channels". Day 1 default
// channel set is ['inapp'] — email/push/Slack/WhatsApp are WS4-deferred.

import type { EventEnvelope } from '@nomik/platform/events';
import type { RoutingDecision } from './types';

export function classify(event: EventEnvelope): RoutingDecision {
  // Routine progress (cost.recorded, agent chatter) — never pings.
  // §27 ping policy table line "Routine task progress, agent chatter → browse only".
  if (event.class === 'routine' || event.needs_judgment === false) {
    return {
      persist: false,
      reason: event.class === 'routine'
        ? `class=routine (browse-only by definition)`
        : `needs_judgment=false (no human decision required)`,
    };
  }

  // Everything that genuinely needs a human decision lands in the inbox. The
  // out-of-band channels (push/email) are decided per-recipient by DeliveryDispatcher.
  return {
    persist: true,
    reason: `class=${event.class} priority=${event.priority} needs_judgment=true`,
  };
}
