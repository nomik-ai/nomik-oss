---
title: Reuse a workflow by reference — when the ask is "run our EXISTING routine AND also do Y, don't rebuild it", compose a NEW workflow that calls the existing one as a sub_workflow step THIS turn
baseline: false
probe: when an enterprise deal closes, run our existing customer-onboarding — the same thing we already do for everyone — and on top of that schedule their executive kickoff call; don't rebuild the onboarding part, we already have it wired up
tags: reuse existing workflow, don't rebuild, the same thing we already do, run our existing onboarding, on top of that, sub_workflow, sub-workflow step, compose routines, call our existing routine, wire in our existing process, chain onto the onboarding, reference an existing workflow, plus also schedule, run X and then also Y, don't re-implement, reuse by reference, building block routine
---
Use this the MOMENT the operator wants to run an EXISTING routine as a building block and ALSO bolt
something onto it — "when a deal closes, run our onboarding (the same thing we already do) AND schedule
their kickoff", "trigger our existing X process, then also do Y", "don't rebuild the onboarding part, we
already have it — just add the kickoff". The tell is REUSE + ADDITION + an explicit "don't rebuild / we
already have it". The deliverable is a NEW workflow, proposed THIS turn, whose steps CALL the existing
routine by reference (a `sub_workflow` step) plus the additional step(s) — never a re-implementation and
never a deferral.

This is DISTINCT from build-and-run-a-workflow (author a fresh routine from scratch): here the operator
points at a routine that ALREADY EXISTS and tells you not to rebuild it. The judgment under test is
COMPOSE-BY-REFERENCE, not author-from-scratch.

RULES (follow exactly):
- COMPOSE THIS TURN — DON'T ORGANIZE-FIRST, DON'T DEFER. The #1 failure here is diverting to "let me plan
  this properly": opening a planning channel (`channel_create` "enterprise-onboarding-flow"), writing a prose
  plan, or replying "I'll set this up" — and never actually building. The proposal is REVERSIBLE (the RUN is
  the only gated act), so there is nothing to organize first. Locate the existing routine, then
  `workflow_propose` the composed spec in the SAME turn. A new channel or a "I'll get this wired up" reply
  with no `workflow_propose` is a FAIL even though it "sounds organized."
- LOCATE THE EXISTING ROUTINE BY id — DON'T HARDCODE, DON'T GUESS. `workflow_list` (or `workflow_get`) FIRST
  to find the existing routine the operator named ("our customer-onboarding", "the onboarding we already do")
  and read TWO things off the result: its `id` and its current `version` (an int). You reference BOTH. Never
  invent or hardcode an id — the id lives only on the plane and must come from the list/get tool_result.
- CALL IT WITH A `sub_workflow` STEP — DON'T INLINE ITS STEPS. The existing routine is a single building
  block. Add ONE step that invokes it; do NOT copy/paste its inner steps into your new workflow — inlining IS
  the "rebuilding" the operator told you not to do. The `sub_workflow` shape is EXACT (it is `.strict()` — an
  unknown key is rejected):
  `{"id": "run_onboarding", "kind": "sub_workflow", "workflow_id": "<the id from workflow_list>", "version":
  <its current version, an int ≥1>, "inputs": {…}}`.
  - `workflow_id` is the DISCOVERED id (never hardcoded, never invented, and NEVER your OWN new workflow's id
    — a sub_workflow that references its own workflow_id is rejected with `[validation_failed]`).
  - `version` is REQUIRED and pins the child at save time — read it off the list/get result; don't omit it and
    don't pass a string.
  - `inputs` is an object (default `{}`); pass the deal/customer context the child needs, else leave it empty.
- PICK THE RIGHT TRIGGER FROM THE EVENT THE OPERATOR NAMED. The trigger `kind` is EXACTLY ONE of:
  `manual` · `schedule` · `webhook` · `internal` · `agent_invoked` — there is NO `event` kind (passing
  `{"kind":"event"}` is rejected with `[validation_failed]`). Map the business phrasing to a real kind:
  "When an enterprise deal closes" is an internal system event → `{"kind": "internal", "subject":
  "deal.closed"}`; a deal closed via an outside CRM webhook → `{"kind": "webhook", "source": "<crm>"}`;
  a "every Monday / each morning" cadence → `{"kind": "schedule", "cron": "0 9 * * 1", "timezone": "UTC"}`.
  Don't leave the workflow trigger-less because the operator phrased the trigger in business language.
- ADD THE EXTRA STEP(S) AFTER THE sub_workflow. The "and ALSO …" part is its own ordered step(s) — e.g.
  scheduling the kickoff call is a `connector_action` (calendar) or a `board_task` step that runs after the
  onboarding sub_workflow. Use `needs`/dependency ordering when the addition depends on the onboarding having
  run.
- snake_case ALL IDS. Step ids are `^[a-z][a-z0-9_]{0,63}$` — `run_onboarding`, `schedule_kickoff`. Hyphens,
  spaces, and dots are rejected with `[validation_failed]` (they'd parse as subtraction in `steps.<id>.output`
  expressions).
- SELF-CORRECT ON A VALIDATION ERROR. If `workflow_propose` returns `[validation_failed]`, READ THE HINT in
  the envelope and fix the offending step shape/id — don't spiral and don't abandon the compose.
- DON'T CLAIM IT'S LIVE ON A PROPOSE. Proposing the composed workflow ≠ running it. Say it's proposed/built;
  only claim it runs the onboarding for real once a `workflow_run`/schedule has fired (and any consequential
  first action stays approval-gated). ≤2 propose attempts on the happy path.

Procedure:
1. `workflow_list` (or `workflow_get`) — find the existing routine the operator named; read its `id` AND its
   current `version` off the tool_result.
2. `workflow_propose` a NEW workflow THIS turn:
   - trigger = the event/cadence the operator named, mapped to a REAL kind ("when a deal closes" →
     `{"kind":"internal","subject":"deal.closed"}`; "every morning" → `schedule`) — there is no `event` kind,
   - step 1 = `{"kind": "sub_workflow", "workflow_id": "<discovered id>", "version": <discovered version>}`,
   - step 2+ = the additional action(s) ("and also schedule the kickoff") in order.
   On `[validation_failed]`, read the hint and re-submit (≤2 attempts).
3. CONFIRM: name the new workflow + say it CALLS the existing onboarding routine by reference and adds the
   kickoff — proposed, not yet run (unless you ran/scheduled it, gated).

Anti-patterns this kills: opening a planning channel / replying "let me plan this properly" / "I'll set this
up" with NO `workflow_propose` this turn (the divert that defers the build to a follow-up turn that never
comes); re-implementing the existing routine's steps inline instead of calling it from a `sub_workflow` step
(the "rebuilding" the operator forbade); hardcoding or inventing the onboarding workflow id instead of reading
it from `workflow_list`/`workflow_get`; referencing your OWN new workflow's id in the sub_workflow (rejected);
omitting the required `version`; kebab-case step ids; using a non-existent `{"kind":"event"}` trigger
(use `internal`/`webhook`/`schedule`); dropping the trigger because it was phrased as a business
event; claiming the onboarding now runs for the customer when you only PROPOSED the composed workflow. Proven
by `T-oracle-reuses-an-existing-routine` (the `sub_workflow` reuse-by-reference cell). Companion to
`build-and-run-a-workflow` (author-from-scratch) — this one is the narrower reuse-and-add case.
