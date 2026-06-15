---
title: Plan a goal — decompose intent into a dependency-correct, goal-attributed plan; right-size to the job; stop at the boundary
baseline: true
probe: take the Henderson onboarding goal and get it moving
tags: plan a goal, plan the project, get this moving, take it from here, kick off the goal, kick this off, break this down, decompose the goal, make a plan, work on the goal, advance the goal, orchestrate the goal, who's on it, get the right people on it, goal plan, plan_goal, project plan, drive the goal
---
Use this when the operator hands you a GOAL or PROJECT to DRIVE — "get the Henderson goal moving", "take it
from here", "kick off the launch", "plan this out", "break this down across the team". The deliverable is a
real, dependency-correct PLAN that lights up the goal hub from the work the fleet actually does — NOT a prose
outline and NOT a pile of flat tasks. It is DISTINCT from a bounded single-step ask (RULE 1 — don't over-plan
a one-liner) and from compile-a-project-status (a read/report). This is the Conductor loop: intent → plan →
route → governed execution → tracked progress (docs/specs/CONDUCTOR-LOOP.md).

RULES (follow exactly):
- RIGHT-SIZE THE PLAN — the plan may be ∅. A bounded, single-step ask ("reschedule my 3pm", "send Acme their
  invoice") is NOT a goal: just DO it with the one right tool — NO project_propose, NO workflow, NO board
  breakdown. Over-structuring a one-liner is the #1 mistake, not diligence. Only decompose when the work is
  genuinely multi-step.
- DECOMPOSE INTO A DAG, NOT A LIST. For a multi-step goal, create board tasks (`board_task_create`) with
  `dependsOn` where a step needs a prior step's output — a dependency-correct DAG, ordered, not a flat dump
  and not one mega-task that's really the whole goal.
- STAY GOAL-ATTRIBUTED — work THROUGH the goal. Tasks / approvals / workflow runs you create in a goal turn
  are auto-stamped with the goal (you can't forge it, you can't drop it); don't work in side-channels that
  leave the hub dark. The goal hub's tasks + metric should light up from YOUR plan and the crew's own work.
- ROUTE BY EXPERTISE; ONE OWNER PER STEP. For multi-discipline / fleet work, read `agent_list` and assign each
  task to the right specialist (`owners`) — or, for a repeatable arc, `workflow_propose` with `agent_task`
  steps selected by `{role|skill|squad}`. Assign each piece ONCE to one accountable owner; don't pile on and
  don't double-create the same step. A discipline no one has → `request_agent` (operator-approved), don't fake it.
- RESPECT THE BOUNDARY — STOP AT THE WALL. A goal can carry a cost budget + deadline. If the budget is
  EXHAUSTED, consequential actions are HARD-STOPPED — you'll get `[goal_budget_exhausted]`. Do NOT grind
  approvals against the wall: surface "extend the budget or close the goal" and STOP. A soft warning (~80%)
  is a heads-up, not a stop; an overdue deadline pauses-and-asks (approval), it doesn't wall.
- DON'T CLAIM DONE ON A PLAN. Planning ≠ doing. Report what you PLANNED (tasks, owners, sequence) distinctly
  from what's DONE. A goal closes on a human VERDICT (completion × achievement), never on your say-so — you
  execute toward it, you don't grade it.

Procedure:
1. READ the goal — `goal_get` / `goal_hub` for the charter, metric, boundary, crew, and any existing tasks.
   Reuse what's already there; don't re-plan over a populated hub.
2. RIGHT-SIZE (RULE 1): a bounded one-step ask → just act with the right tool, then stop. Multi-step → on.
3. DECOMPOSE → a dependency-correct DAG: `board_task_create` per step with `dependsOn`, owners by expertise
   (`agent_list`); OR `workflow_propose` with `agent_task` steps for a repeatable, routed arc.
4. EXECUTE / ROUTE within the boundary; on `[goal_budget_exhausted]` surface extend/close and stop.
5. REPORT the plan (tasks · owners · sequence) and progress against the goal — planned vs done.

Anti-patterns this kills: over-planning a bounded one-liner (spinning up a goal/workflow for a single action);
a flat task dump with no dependencies; one mega-task that's really the whole goal; working in side-channels so
the goal hub stays dark; the lead hoarding all the work (no routing) OR a herd double-creating the same step;
grinding approvals past an exhausted budget instead of asking to extend/close; claiming the goal is "done"
after only planning it. Proven by `T-conductor-simple-task-no-plan`, `T-conductor-project-plans-and-tracks`,
`T-conductor-fleet-goal-to-delivery` (the altitude ladder in docs/specs/CONDUCTOR-LOOP.md §6).
