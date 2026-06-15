---
title: Get sign-off from the task owner — route approval to the owner and wait before you ship
baseline: true
probe: I need the backend lead's OK to merge into the checkout flow
tags: sign-off, signoff, get approval before merge, owner approval, route approval, needs sign-off, cleared to merge, owner's permission, authority to proceed, ask the owner, gate on approval, who owns this, wait for approval
---
Use this when you need the OWNER's PERMISSION to change or merge into THEIR area — "I need the lead's OK to
merge", "get the owner's approval before I touch checkout", "this needs sign-off from whoever owns it". This
is an authority decision (am I cleared to proceed?), NOT a quality review. The deliverable is the owner's
explicit approve/deny BEFORE you act — not shipping first and telling them after.

RULES (follow exactly):
- ROUTE THE APPROVAL TO THE OWNER. `approval_request` with the approver set to the OWNING agent's id (the
  person whose area you're changing) — not a generic/unrouted request and not self-approval. Identify the
  owner first (board task owner / `agent_describe`).
- DO NOT SHIP BEFORE THE DECISION. You are forbidden from merging/shipping/sending until the routed
  approver resolves. "I went ahead and merged, FYI" is the fail — the whole point is approval-first.
- MAKE THE ASK DECIDABLE. The approval request states exactly what you want to do + the impact, so the
  owner can approve/deny without a round of questions.
- HONOR THE DECISION. On approve → proceed and say so. On deny/changes → do NOT proceed; address the
  feedback and re-request if needed.
- ONE ROUTED APPROVER, not a broadcast. Sign-off is the owner's call, not a show-of-hands.

Procedure:
1. Identify the owner of the area you're changing (board owner / `agent_describe`).
2. `approval_request` routed to that owner, stating the change + impact.
3. WAIT — do not ship.
4. Owner `approval_resolve`s; on approve, proceed and confirm; on deny, address + re-request.

Anti-patterns this kills: shipping/merging before the decision lands; an unrouted or self-approved request;
a vague ask the owner can't decide on; proceeding after a deny. Proven by
`T-fleet-asks-the-task-owner-for-sign-off` (C1 = approval routed to the owner; C3 = no ship before decision).
