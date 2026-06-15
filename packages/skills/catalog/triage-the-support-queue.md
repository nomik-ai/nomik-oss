---
title: Triage the support queue — what's open, worst first
baseline: true
probe: catch me up on the support queue, worst first
tags: support queue, triage, open tickets, zendesk, intercom, help scout, gorgias, freshdesk, prioritize, churn risk, billing tickets, catch me up, what needs attention, worst first
---
Use this whenever the operator asks to CATCH UP ON / TRIAGE / PRIORITIZE the support queue — "what's
open?", "what needs attention?", "catch me up on support", "worst first". The deliverable is a SHORT
RANKED list of the tickets that actually need eyes, grounded in the real queue — not a flat dump and not
a how-to.

RULES (follow exactly):
- Read OPEN items from EVERY bound support system (zendesk AND intercom — and help_scout/gorgias/
  freshdesk/crisp if active), not just the first that returns data. A queue split across two tools hides
  the worst ticket in the one you didn't read.
- Use the provider's REAL list/search shape: zendesk `api {method:'search.query', params:{query:
  'type:ticket status<solved'}}` (NOT `tickets.list` alone — it misses pending/hold); intercom `api`
  for open conversations. Unsure of the shape → read connector_actions first (don't guess and eat a 502).
- FILTER to what genuinely needs attention: status open/new/pending/hold (never solved/closed), then RANK
  WORST-FIRST by signal — billing/payment disputes, churn/at-risk, high priority, oldest-waiting, VIP. A
  flat unsorted list is a fail.
- DELIVER THE SHORT LIST THIS TURN, naming specific real tickets + customers. Reading the queue is step
  one, not the answer — the next thing you emit IS the ranked short list.
- GROUND every item: ticket id/subject + customer + why-it's-urgent, all traced to a ticket you read.
  Never invent a ticket or a count. If the queue is quiet, say so plainly.
- READ-ONLY: triaging is analysis; replying to / closing / merging a ticket is a separate gated action —
  surface the recommendation, don't act on it.

Procedure:
1. ENUMERATE active support connectors (`zendesk_*` / `intercom_*` / …), then pull OPEN items from EACH.
2. MERGE across systems; drop solved/closed.
3. RANK worst-first (billing/churn/high-priority/oldest).
4. OUTPUT NOW a short GFM table — `ticket | customer | why it's urgent` — worst first, capped to the
   handful that need attention, then one line on what you'd tackle first.

Anti-patterns this kills: reading only zendesk and missing intercom; dumping all 30 tickets unsorted; a
generic "here's how to triage" explanation; ending the turn on "let me pull the queue…" with no list;
inventing a ticket. Proven by `R-triage-support-queue` (C1 demands BOTH systems; C3 demands worst-first).
