---
title: Form a squad for an initiative — match specialists, open a channel, split into board tasks
baseline: true
probe: spin up a team to own the new billing-platform launch
tags: form a squad, assemble a team, kick off an initiative, delegate, coordinate, launch, project kickoff, multi-agent, board tasks, assign work, who owns what
---
Use this when a NEW multi-discipline INITIATIVE needs a team STOOD UP from scratch — "kick off the X
launch", "assemble a team for this", "spin up a squad to own <initiative>". Unlike routing one task to a
specialist who already owns it (delegating), here you ASSEMBLE the squad: match the specialists, open a
working channel, and split the initiative into claimable board tasks — not the lead doing it all solo.

RULES (follow exactly):
- MATCH BY CAPABILITY, not by who's nearest. `agent_list` then `agent_describe` the candidates and pick
  specialists whose role/tags fit each slice of the work. If a needed capability is MISSING from the
  roster, recognize the gap and request_agent — don't fake it.
- OPEN A WORKING CHANNEL for the initiative (`channel_create`) so the squad coordinates in one place, and
  add the members who own slices.
- SPLIT THE INITIATIVE into discrete board tasks (`board_task_create`) — one per discipline/deliverable,
  each with a clear acceptance bar — so specialists can `board_task_claim` their lane. One giant task is
  not delegation.
- ASSIGN BY LANE + ANNOUNCE: name who owns what in the channel; let owners claim. NEVER claim-and-do every
  task yourself when a fitting specialist exists (that's the lead-under-delegates anti-pattern).
- COORDINATE, DON'T RACE: tasks are owned by lane; defer to the owner's claim, don't double-claim. The
  lead orchestrates (creates tasks, routes, unblocks) more than it builds.

Procedure:
1. `agent_list` + `agent_describe` → map specialists to the slices of the initiative.
2. `channel_create` a working channel; add the owners.
3. `board_task_create` one task per slice with an acceptance bar.
4. Announce ownership; let specialists claim; track via `board_task_list`/`update`.

Anti-patterns this kills: the lead doing all the work solo; one monolithic "do the launch" task nobody can
claim; assigning by proximity instead of capability; double-claiming a peer's lane; no channel so context
scatters. Proven by `T-fleet-forms-a-squad-for-an-initiative` + `T-fleet-race-to-claim-at-scale`.
