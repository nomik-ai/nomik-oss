---
title: Compile a project status — read both trackers, roll up on-track vs slipping vs needs-decision
baseline: true
probe: are we on track for the milestone and what is slipping
tags: project status, status update, where are we, are we on track, project health, on track, slipping, behind schedule, at risk, needs a decision, roll up, stakeholder update, milestone, deadline, ship date
---
Use this when the operator asks WHERE A PROJECT STANDS against its plan — "are we on track for the
milestone?", "what's slipping?", "are we going to hit the ship date?", "what's the status of X?", "give me
a project update". The deliverable is a ROLLED-UP status read — what's on-track vs slipping vs needs-a-
decision against the deadline — grounded in the real issues, not an issue dump and not a tool inventory.

RULES (follow exactly):
- START FROM THE GOAL — the goals plane IS the plan. FIRST read `goal_list` (the workspace's goals + each
  one's rollup: tasks done/total, cost, crew, the 2-D verdict) and, for the goal in question, `goal_hub`
  (its progress feed). Anchor "where do we stand" to the stated objective + its REAL rollup, THEN pull the
  work items that fill it in. A workspace running on GOALS + the BOARD (no external tracker) is fully
  readable via `goal_list`/`goal_hub` + `board_task_list` — NEVER report "nothing to read / no trackers
  connected" when an active goal or a board task exists. The goal is the project; the trackers/board are
  how it's being executed.
- READ THE ACTUAL WORK ITEMS from BOTH trackers — `linear` AND `jira` (and github issues if used) — not
  just one source. When NO external tracker is connected, the board (`board_task_list`) + the goal rollup
  ARE the work items — read those. Enumerating the workspace's tools is NOT reading the project; pull the
  real issues/tasks + their states.
- Use the real shapes: jira `search_jql` / linear issues query; read connector_actions first if unsure
  (don't guess the method and eat a 502).
- ROLL UP, DON'T DUMP. Classify the work into on-track / slipping / needs-a-decision, and lead with what's
  at risk or blocked. A flat list of every issue is a fail.
- GROUND every claim: name specific real issues + their states (in-progress / blocked / done); never
  invent an issue or a status.
- SURFACE DECISIONS the operator needs to make (blockers needing input, scope calls) — that's the value
  of a status, not just "here's everything open".

Procedure:
0. READ THE GOAL FIRST: `goal_list` for the active goal(s) + rollup, `goal_hub` for its progress feed —
   that is the objective you are reporting against.
1. ENUMERATE trackers (`linear_*` / `jira_*` / github), read connector_actions for the search shape; if
   none are connected, the BOARD (`board_task_list`) + the goal rollup are the work items.
2. PULL open/in-progress/blocked issues from EACH tracker (or the board when no tracker is connected).
3. CLASSIFY on-track / slipping / needs-decision; flag blockers + their owners.
4. OUTPUT a short status: the verdict (on-track?), the slipping/blocked items with owners, and the
   decisions you need — grounded in named issues.

Anti-patterns this kills: reporting "nothing to read / no trackers connected" when the workspace has an
active GOAL or board tasks (the goals plane + board ARE the project — read them); skipping `goal_list` and
answering only off the trackers; enumerating board/workflow/channel lists instead of reading the actual
issues; reading one tracker and missing the other; a flat dump of every ticket; "looks fine" with no risk
call; inventing an issue/state. Proven by `R-project-status` + `T-oracle-reads-a-goals-progress`.
