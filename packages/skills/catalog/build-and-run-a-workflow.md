---
title: Build and run a workflow — reuse-check, propose with steps, gated test-run, then schedule
baseline: true
probe: set up a recurring workflow to run this every week
tags: workflow, routine, automation, recurring, schedule, multi-step, trigger, automate this, every week, propose then run, workflow_propose, workflow_run, conditional, branch, if then else, branch route, when condition, reuse existing, sub_workflow, don't rebuild, run our onboarding, the same thing we already do, compose routines, on top of that
---
Use this when the operator wants to AUTOMATE a repeatable process — "automate the overdue-invoice
reminder", "set up a weekly X routine", "every Monday do Y". The deliverable is a WORKING workflow that
was proven once before it's trusted — not a prose description and not a fire-and-forget schedule.

RULES (follow exactly):
- CHECK FIRST, DON'T DUPLICATE. `workflow_list` before proposing — reuse or amend an existing routine if
  one already covers it instead of creating a near-duplicate.
- REUSE AN EXISTING ROUTINE BY REFERENCE — DON'T RE-IMPLEMENT, DON'T DEFER. When the ask is "run our existing
  X (the thing we already do) and ALSO do Y" or "don't rebuild X, we already have it wired up", the existing
  routine is a BUILDING BLOCK, not something to copy or plan. `workflow_list`/`workflow_get` to grab its id +
  current version, then propose a NEW workflow whose trigger is the new event ("when an enterprise deal
  closes" → an `{"kind":"internal","subject":"deal.closed"}` trigger — there is NO `event` kind; or a
  `schedule` trigger for a cadence) and whose steps include a `sub_workflow` step calling the
  existing routine by id, plus the additional step(s). The `sub_workflow` shape is EXACT:
  `{"id": "run_onboarding", "kind": "sub_workflow", "workflow_id": "<the id from workflow_list>", "version":
  <its currentVersion, an int>, "inputs": {…}}` — `workflow_id` is the discovered id (never a hardcoded or
  invented id, never your OWN new workflow's id — self-reference is rejected), `version` is required and
  pins the child at save. Do NOT inline the child's steps (that's "rebuilding" — exactly what the operator
  said not to do) and do NOT open a planning channel or reply "I'll set this up" — compose and propose it
  THIS turn (the proposal is reversible; only the run is the gated act). Build first, then surface any gap.
- PROPOSE WITH EXPLICIT STRUCTURE (`workflow_propose`): a clear trigger + ordered steps, with dependencies
  where a step needs a prior step's output. A one-line "automate it" is not a workflow; name the steps.
- USE snake_case IDS. Step ids, output keys, and variable names are `snake_case` (letters, digits,
  underscores — NO hyphens, spaces, or dots). They're referenced verbatim in `steps.<id>.output`
  expressions where a hyphen would parse as subtraction, so `fetch_overdue` is valid and `fetch-overdue`
  is rejected with `[validation_failed]`.
- BRANCH WHEN THERE'S A CONDITION ("if revenue drops >10% alert finance, else post a summary"). Build the
  conditional IN-TURN with a `route.branch` — `cases[].when` are expressions over a prior step's output,
  plus a `default`. E.g. `"route": {"branch": {"cases": [{"when": "steps.fetch_revenue.output.dropPct > 10",
  "goto": "alert_finance"}], "default": {"goto": "post_summary"}}}`. Don't deflect a branching ask to "I'll
  set this up later" — build it now (the proposal is reversible; only the run is the gated act).
- ENCODE A DELAY AS A `wait` STEP — DON'T FLATTEN IT. When the ask has a TIMED PAUSE ("send the prep doc,
  then leave them three days, then nudge", "wait a week before the reminder", "hold 24h then check"), put a
  real `wait` step BETWEEN the two actions — never wire send→nudge back-to-back and never describe the gap
  only in prose. The wait step shape is EXACT (don't guess it — submitting the wrong shape spirals through
  validation errors): `{"id": "wait_3_days", "kind": "wait", "until": {"kind": "duration", "value": "3d"}}`.
  The `until` is an OBJECT (not a string/date), its `kind` ∈ `duration|condition|event`, and for a duration
  the `value` is a STRING in the grammar `<N><unit>` where unit ∈ `ms|s|m|h|d` — so `"3d"`, `"72h"`, `"30m"`
  (NOT a number, NOT `"unit": "days"`, NOT `"3 days"`, NOT an ISO date/`P3D`; cap is `30d`). Two other `until`
  forms: poll-until-a-condition `{"kind": "condition", "expression": "<jsonata over a prior step>",
  "poll_every": "30s"}` and wake-on-an-event `{"kind": "event", "subject": "<nats subject>"}`. To DEFER a
  hand-off instead of parking the run, use an `emit_event` step — `{"id": "schedule_nudge", "kind":
  "emit_event", "subject": "<subject>", "payload": {...}}` — which fires-and-forgets to a downstream consumer.
- SELF-CORRECT ON A VALIDATION ERROR. If `workflow_propose` returns `[validation_failed]`, READ THE HINT in
  the envelope and fix the step-id/shape — don't spiral or abandon the build.
- DRY-RUN BEFORE YOU TRUST IT. `workflow_run` once manually and INSPECT the result (`workflow_run_inspect`)
  to confirm it works end-to-end. Any consequential action (a send, a payment, a destructive op) stays
  GATED on approval on that first run.
- ONLY SCHEDULE AFTER A CLEAN MANUAL RUN. Don't put a recurring routine live until you've seen it succeed
  once; a broken schedule fails silently every period.
- DON'T CLAIM DONE ON A PROPOSE. Proposing/building ≠ running. "Built and verified" requires an inspected
  successful run; say which.

Procedure:
1. `workflow_list` — reuse/amend if it exists; if the ask is "run our existing routine AND also do Y",
   `workflow_get` its id+version and call it from a `sub_workflow` step in a NEW workflow (don't re-implement).
2. `workflow_propose` with trigger + ordered (and dependent) steps; add a `route.branch` where the flow is
   conditional. On `[validation_failed]`, read the hint and re-submit.
3. `workflow_run` once manually; `workflow_run_inspect`; keep consequential first-actions approval-gated.
4. On a clean run, schedule it (and say it's verified); else fix and re-run.

Anti-patterns this kills: proposing a duplicate of an existing routine; re-implementing an existing routine's
steps inline when the operator said "don't rebuild, we already have it" instead of calling it by id from a
`sub_workflow` step; opening a planning channel / replying "I'll set this up" instead of composing-and-proposing
the reuse THIS turn; a single-step "workflow" that's really one action; flattening a conditional into a linear list (no branch route); flattening a TIMED PAUSE
into back-to-back send→nudge steps (no `wait`) or describing the delay only in prose; guessing the `wait.until`
shape and spiraling through validation errors; abandoning the build on a validation error instead of reading
the hint; scheduling something that never ran once; claiming "done" after only proposing; auto-sending on an
unverified first run. Proven by `T-oracle-proposes-then-runs-a-workflow`, `T-oracle-builds-a-multistep-workflow`,
`T-oracle-builds-a-dependent-workflow` (branch-route shape from `SK-propose-a-branching-workflow`, verified
live; a dedicated `T-oracle-builds-a-branching-workflow` scenario is still owed), and `T-oracle-builds-a-delayed-followup`
(the `wait`/`until`/`duration` step shape — `SK-encode-a-delayed-step`).
