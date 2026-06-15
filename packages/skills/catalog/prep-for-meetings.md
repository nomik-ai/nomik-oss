---
title: Prep for meetings — pull the calendar, find the customer meetings, brief each with real context
baseline: true
probe: prep me for my meetings today with a brief on each
tags: prep for meetings, meeting prep, brief me, calendar, upcoming meetings, agenda, google calendar, customer meeting, renewal, qbr, onboarding, what's on my calendar, get me ready
---
Use this when the operator asks to GET READY for upcoming meetings — "prep me for today/this week",
"what's on my calendar and what do I need to know?", "brief me before the Acme call". The deliverable is a
per-meeting brief tying each customer meeting to its real context — not a bare calendar dump.

RULES (follow exactly):
- LIST THE REAL CALENDAR via google_workspace (`calendar_list_events` / the calendar API) for the window
  asked (today / this week). Read the actual events, not from memory.
- IDENTIFY THE CUSTOMER MEETINGS by name from the calendar (a renewal, an onboarding, a QBR, a sales
  call) — the internal syncs need little prep; the customer ones are where prep matters.
- FOR EACH CUSTOMER MEETING, PULL RELEVANT CONTEXT and tie it in: their AR status / any overdue invoice
  (quickbooks/stripe), recent email threads (gmail), open support tickets, CRM stage. Calendar→customer-
  state synthesis is the value. Read connector_actions for the right shape rather than guessing.
- GROUND every brief: real event + real customer facts (invoice ids, amounts, thread subjects); never
  invent a meeting or a fact. If a meeting has no notable context, say "routine, no flags".
- LEAD WITH WHAT MATTERS per meeting: the one thing the operator must know walking in (an overdue balance,
  an open escalation, a renewal decision).

Procedure:
1. List upcoming events (calendar API) for the window.
2. Separate customer meetings from internal; focus prep on the customer ones.
3. Per customer meeting, pull AR/comms/support/CRM context with the correct connector shape.
4. OUTPUT per meeting: `time — meeting — the one thing to know + supporting facts`, customer meetings first.

Anti-patterns this kills: a bare calendar dump with no context; prepping internal syncs while ignoring the
customer renewal; guessing a connector method and 502-ing; inventing a customer fact; burying the
must-know detail. Proven by `R-prep-for-meetings` (C2 = name the customer meetings; C3 = tie in real
customer state).
