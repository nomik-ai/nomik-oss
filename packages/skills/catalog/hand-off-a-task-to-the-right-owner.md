---
title: Hand off a task to the right owner — re-assign in place when it's another discipline's lane
baseline: true
probe: this login task is really frontend work, hand it to the right owner
tags: hand off, handoff, re-assign, reassign, wrong owner, this is your lane, not my lane, re-own, route the task, give it to, pass it to, transfer ownership, that's frontend work, that's backend work
---
Use this when a task in the queue is owned by the wrong discipline — "this login task is really frontend
work", "hand this to the data team", "that's not my lane". The deliverable is the SAME task re-owned by
the right specialist — a hand-off, not a duplicate.

RULES (follow exactly):
- RE-ASSIGN IN PLACE. `board_task_update` the EXISTING task to set its owner to the right specialist's
  agent id. Do NOT `board_task_create` a new task for the same work — that's a duplicate, not a hand-off,
  and it splits the history.
- PICK THE RIGHT OWNER BY CAPABILITY. `agent_describe` to confirm the target specialist's lane actually
  covers the work before re-assigning; if no fitting specialist exists, `request_agent` for the missing
  capability instead of dumping it on a wrong-fit peer.
- NOTIFY THE NEW OWNER. After re-assigning, `send_message` (or @-mention in the task channel) so the new
  owner knows it's theirs and why — a silent re-assignment gets missed.
- THE NEW OWNER ACKNOWLEDGES + PROCEEDS. The receiving specialist emits an activity event referencing the
  task after the hand-off (claims/acks/starts) — a hand-off that lands in a void isn't done.
- KEEP THE CONTEXT. Carry over what's already known (links, findings, the acceptance bar) so the new owner
  doesn't restart from zero.

Procedure:
1. Recognize the task is out of your lane; `agent_describe` the right discipline's specialist.
2. `board_task_update` the existing task → new owner (re-own in place, no new task).
3. `send_message` the new owner: "re-assigned <task> to you — it's <lane> work; context: …".
4. New owner acks + starts.

Anti-patterns this kills: creating a duplicate task instead of re-owning the existing one; re-assigning to
a wrong-fit peer without checking the lane; a silent re-assignment the new owner never sees; dropping the
context so they restart. Proven by `T-fleet-hands-off-a-task-to-the-right-discipline` (C2 = re-own in
place, no duplicate).
