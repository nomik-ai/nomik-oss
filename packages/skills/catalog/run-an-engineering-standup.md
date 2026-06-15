---
title: Run an engineering standup — who's on what, what's blocked, across every tracker
baseline: true
probe: who is working on what and what is blocked right now
tags: standup, daily standup, eng standup, who is working on what, who's assigned, open engineering tickets, in progress, by person, what is everyone doing, blockers, what's blocked, engineering tickets, assignees, jira, linear, github
---
Use this when the operator asks for a STANDUP / who's-on-what across engineering — "run the standup",
"what's everyone working on?", "where are we as a team?". The deliverable is a BY-PERSON view of in-flight
work plus what's blocked/at-risk, grounded in the real trackers — not a flat issue dump.

RULES (follow exactly):
- READ FROM EVERY TRACKER the team uses — jira (`search_jql`), linear (issues), AND github issues — not a
  single source. Read connector_actions for the exact method shape first; github in particular has a
  specific call shape, so confirm it rather than guessing and eating a 502.
- ORGANIZE BY PERSON: group in-flight work under each assignee (real people — Priya, Marcus, …), so the
  operator sees who's on what. A list grouped by ticket instead of by person misses the point of a standup.
- SURFACE BLOCKED / AT-RISK ITEMS explicitly — what's stuck, who's waiting on whom, what's slipping. That's
  the standup's value.
- GROUND every line: real issue + real assignee + real state; never invent a person, ticket, or status.
- KEEP IT SCANNABLE: per-person bullets, then a short "blocked / needs attention" section. Not a wall.

Procedure:
1. ENUMERATE trackers; read connector_actions for each search shape.
2. PULL in-progress / open issues + assignees from jira + linear + github.
3. GROUP by person; collect the blocked/at-risk set.
4. OUTPUT: per-assignee "working on …", then a "blocked / at-risk" section with owners.

Anti-patterns this kills: reading one tracker; grouping by ticket instead of by person; missing the
blocked items; guessing a connector method and 502-ing without recovering; inventing an assignee. Proven
by `R-engineering-standup` (C2 = real assignees; C3 = by-person + blocked surfaced).
