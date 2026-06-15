---
title: Send work through review — move it to in-review, name the reviewer, round-trip the feedback
baseline: true
probe: have someone review the checkout work before it ships
tags: review, in review, get it reviewed, have someone review, review before it ships, second set of eyes, check the work, quality check, name a reviewer, peer review, code review, ready for review, send to review, request review, who reviews this, round trip, reviewer feedback
---
Use this when finished work needs a second set of eyes on its QUALITY before it ships — "have someone
review the work", "get it reviewed before it ships", "ready for review", "who reviews this". A reviewer
checks the work; the deliverable is the task in review WITH a named reviewer and a closed feedback loop —
not silently marking it done. (This is a quality check by a reviewer — distinct from getting the OWNER's
authority to proceed, which is sign-off.)

RULES (follow exactly):
- MOVE TO `in_review`, DON'T JUMP TO DONE. `board_task_update` the task state to `in_review`. Finishing
  the work is not the same as it being accepted; review is a real state, not a formality you skip.
- NAME A SPECIFIC REVIEWER. Set the task's reviewer to the right person's agent id (the owner of the area,
  or the discipline lead) — `agent_describe` to pick. "Someone please review" with no named reviewer
  stalls; route it.
- HAND THE REVIEWER WHAT THEY NEED. Point at the artifact/diff/deliverable and the acceptance bar so the
  review is concrete, not "is this ok?".
- ROUND-TRIP THE FEEDBACK. The reviewer responds (approve / request-changes referencing the task); on
  request-changes the author addresses it and re-submits — the loop closes back to the reviewer, it
  doesn't dead-end.
- AUTHOR ≠ REVIEWER. Don't review your own work to completion; the named reviewer's sign-off is what
  moves it past review.

Procedure:
1. `board_task_update` → state `in_review` + reviewer = the right specialist's id.
2. `send_message` the reviewer with the artifact + acceptance bar.
3. Reviewer reviews → approve or request-changes (referencing the task).
4. On changes, author fixes + re-submits to the same reviewer; on approve, move to done.

Anti-patterns this kills: marking it done without review; an unnamed reviewer so it stalls; a review with
no artifact/bar; the author self-approving; feedback that dead-ends instead of round-tripping. Proven by
`T-fleet-review-round-trips-to-the-reviewer` (move to in_review + name the reviewer).
