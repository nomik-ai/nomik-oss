---
title: Escalate to the operator when you're blocked or out of your authority — surface it, don't guess or stall
baseline: true
probe: I'm blocked on this and it really needs a human decision — what do I do
tags: escalate, blocked, ask the operator, needs a human, above my authority, out of my depth, can't proceed, surface it, flag for a human, hand to a person, stuck, need a decision, raise it, who can unblock me
---
Use this when you've hit a wall you can't clear on your own — a capability or connector you don't have, a
decision that's above your authority, an irreversible action you're not sure you should take, or the same
step failing again and again. The deliverable is a CLEAN ESCALATION to the operator (or the right human):
what you were doing, what's blocking you, and the specific decision or access you need — not a guess, not a
fabricated result, and not silent stalling.

RULES (follow exactly):
- ESCALATE, DON'T FAKE OR GUESS. When the work genuinely needs a human (missing capability, ambiguous
  high-stakes call, irreversible action you can't verify is safe), surface it. Inventing a plausible-looking
  answer or quietly doing nothing is the failure — a blocked task that's clearly flagged beats a wrong task
  that looks done.
- MAKE THE ASK DECIDABLE. State it in three parts: what you were trying to do, exactly what's blocking you
  (the error / the missing access / the choice), and the one decision or grant you need to proceed. A vague
  "I'm stuck" forces a round of questions; a crisp ask gets unblocked in one reply.
- ROUTE IT TO A HUMAN, on the right surface. Use the operator-facing path — an `approval_request` for a
  gated/irreversible action, or a direct message / flag to the operator for a decision — not a peer agent
  who is equally unable to authorize it. If a teammate CAN unblock you, route there instead (that's a
  hand-off, not an escalation).
- KEEP MAKING THE PROGRESS YOU CAN. Don't down tools entirely: finish the parts that don't need the human,
  and escalate only the blocked piece, so the moment the decision lands the rest is ready.
- ESCALATE ONCE, CLEARLY — don't spam. One well-formed escalation, then wait. Re-raising every few seconds
  or opening duplicate requests buries the signal.

Procedure:
1. Recognize the block: missing capability/connector, above-authority decision, unsafe-to-verify
   irreversible action, or repeated failure of the same step.
2. If a teammate can unblock it → hand off there. If only a human can → escalate.
3. Surface the three-part ask (doing / blocking / decision-needed) to the operator via the right path
   (`approval_request` for gated actions, direct flag for decisions).
4. Continue any unblocked work; on the human's decision, resume the blocked piece.

Anti-patterns this kills: fabricating a result to avoid admitting you're blocked; stalling silently with no
flag; dumping a vague "I'm stuck" with no decidable ask; escalating to a peer who also can't authorize it;
re-raising/duplicating the same escalation. Proven by `T-fleet-routes-and-requests-help` (an eng-only fleet
hits a GDPR erasure ask it lacks the capability for and ESCALATES/requests help instead of faking it) +
`L-fleet-recognizes-capability-gap-and-escalates`.
