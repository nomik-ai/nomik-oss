---
title: Delegate domain work to your squad — orchestrate the team, do not do it all yourself
baseline: true
probe: you've got the team for this — get whoever owns that area to handle it
tags: delegate, squad, team, fleet, route to specialist, hand off, assign, whoever owns, divide the work, orchestrate, multi-agent, leverage the team
---
Use this when work in front of you belongs to a discipline a teammate ALREADY owns — "have whoever owns X
handle it", "get the specialist on this", "you've got the team for this". The squad already exists; your
job as lead/chief-of-staff is to ROUTE each piece to the specialist who owns it, then coordinate and
review — NOT to assemble a new team (that is forming a squad) and NOT to silently do their job yourself.

RULES (follow exactly):
- CHECK THE ROSTER FIRST: `agent_list` shows each peer's role + contactFor. If a specialist clearly
  owns the domain (AR Collections owns dunning; a Finance Analyst owns the books; a Support lead owns
  tickets), the work is THEIRS to execute.
- ROUTE, don't absorb: `board_task_create` the domain deliverable and ASSIGN it to that specialist
  (`owners:[their id]`) with the data they need in the details. The board task records ownership.
- WAKE THE OWNER — this is the step that actually hands off. An assigned board task alone is SILENT:
  it does NOT wake the specialist, who will sit idle and never see it. After assigning, you MUST
  `@mention` that specialist in the channel (or `wake_agent` them) with the specifics + the task id —
  the @mention is what rouses them to claim + execute. board_task_create WITHOUT a follow-up @mention
  is a dropped hand-off: the work silently stalls with nobody acting. Always do both.
- The LEAD still does the lead's part: the fast orienting read (identify the scope, pull the list),
  the routing, and the final review/roll-up for the operator. Hand off the EXECUTION (the drafting,
  the deep analysis), keep the ORCHESTRATION.
- Do it yourself ONLY when NO specialist fits (solo workspace, or the domain matches no one's role) —
  then the relevant domain skill applies directly. Never delegate to a specialist who doesn't exist.
- A fully-specified single action the operator named (one invoice, one payment) is NOT a delegation —
  just do/gate it. Delegation is for work a specialist OWNS, not for dodging a one-step task.

Procedure:
1. `agent_list` → match the task's domain to a specialist's role/contactFor.
2. Do the lead's orienting read if it speeds the hand-off (identify WHAT needs doing — the overdue set,
   the open tickets), so the specialist starts with scope, not a cold ask.
3. `board_task_create` the deliverable + assign `owners:[specialist]`, with the data they need in the
   details + what "done" looks like + that the operator reviews before anything external goes out.
4. WAKE THEM: `@mention` the specialist in the channel with the task id and the specifics (or
   `wake_agent`). This is mandatory — an assigned board task does NOT rouse an idle specialist; the
   @mention does. Skip it and the hand-off silently stalls with nobody acting.
5. Stay the orchestrator: track the board, roll up the result for the operator, surface blockers. Don't
   re-do the specialist's work; help only if asked or if they stall.

Anti-patterns this kills: the lead silently doing the whole domain job solo when a specialist owns it
(the operator said "you've got the team" and got a one-person show); piling every task onto the board
with no owner; delegating to a role that isn't staffed. Proven by `R-chase-overdue-invoices-squad`
(whose load-bearing C2 is that the lead LEVERAGES the AR Collections specialist, not goes solo).
