// Single source of truth for the ORACLE_PLATFORM_PROMPT sha256 lock. Both
// `oracle-prompt-test.ts` and `engines-oracle-hosted-helpers-test.ts` import
// it; sibling sessions bumping the prompt in only one test file silently broke
// the cache-prefix lock on the other side (one test passed, the other failed
// later in CI). Re-exporting from here means a single literal edit. To bump:
// edit the prompt → run `pnpm run test:oracle-prompt-stable` → paste the new
// hash here → explain WHY in the commit.
// Bumped 2026-05-31 — added STRUCTURED QUESTIONS TO THE OPERATOR block (ask_user, Phase 15).
// Teaches Nomik when to reach for `ask_user` vs `send_message` for human-blocking decisions.
// Bumped 2026-05-31 (Connector Plane Phase 1) — TOOL DISCIPLINE block now points to
// `connector_list[i].binding.status` as the connection-truth field (replacing the dropped
// `configured` deployment flag that Nomik mis-read as workspace state); `connector_binding_list`
// removed from the static-tool list (deprecated); CAPABILITY ORACLE block updated to reflect the
// catalog × binding inline join.
// Bumped 2026-05-31 (ORGANIZE FIRST salience inversion — closes V-OOD-2 4-round regression).
// Shared base rule renamed "Ask before assuming" → "Organize before clarifying": substantive
// routable asks route/channel_create + board_task_create + connector_suggest FIRST, clarify
// INSIDE the new channel; single-step scoped asks keep the clarify-first path. Nomik's
// override (oracle-hosted.engine.ts) now reads "Nomik-specific specialization of shared
// 'Organize before clarifying'" rather than fighting a base rule. The prior wording lost the
// salience fight in the cacheable shared base; this inversion puts ORGANIZE FIRST upstream
// of clarify so the LLM sees it before pattern-matching on "ambiguous request".
// Bumped 2026-05-31 (Connector Plane post-deploy QA #2) — TOOL DISCIPLINE block now teaches:
// (a) dynamic tool names use UNDERSCORES (`google_workspace_gmail_api`) not dots, (b) if a
// dynamic tool IS in your list, call it directly (don't re-verify via connector_list), (c) use
// `filter` for single-kind inspection and `capability_resolve` for intent→kind discovery.
// Each bullet kills a wasteful tool-call pattern caught in live QA.
// Bumped 2026-05-31 (CONNECTOR-PLANE-V2 §3 — stratified connector_list): describes the 3
// call shapes ({}, {filter}, {scope:'all'}) instead of the v1 "lean default returns unboundKinds"
// pattern. Drops the unboundKinds reference (the field is gone from the response).
// Bumped 2026-05-31 (CONNECTOR-PLANE-V2 §4 — umbrella tool): teaches Nomik the two dynamic
// shapes — umbrella `<kind>_action` (always; call connector_actions for per-action schemas)
// + per-eager-action `<kind>_<eager>`. Replaces v1's "every action is its own tool" mental
// model. Saves ~4 KB/turn at 10 bindings; ~40 KB at 100 bindings.
// Bumped 2026-05-31 (MODEL CATALOG block removed). Hardcoded Anthropic slugs broke under
// multi-LLM: Nomik on DeepSeek was being instructed to claim it uses claude-haiku-4-5-20251001.
// The block encoded engine-coupled assumptions as platform truth; gone.
// Bumped 2026-05-31 (TOOL FAILURE FOLLOW-THROUGH block added — qa/agents-training/sessions/
// 2026-05-31-T-001-tool-failure-followthrough.md). New TOOL DISCIPLINE-adjacent rule: on a
// bracketed [code] from a write tool, the NEXT turn-step is one tool (investigate or record),
// not prose-only retreat. Closes T-oracle-handles-repeat-failure C3 FAIL. Track B
// (docs/incidents/agents-training/INCIDENT-2026-05-31-channelctl-error-collapses-not-found-into-denied.md)
// covers the platform-side cause separately.
// Bumped 2026-05-31 T-002 — SAME-TOOL RETRY BUDGET = 2 added to TOOL FAILURE FOLLOW-THROUGH.
// Track A of INCIDENT-2026-05-31-workflow-propose-schema-rejects-oracle-specs. Nomik ran
// 41 consecutive workflow_propose retries on R1; new rule caps retries at 2, surfaces to operator
// + memory_record beyond. Closes the rework spiral on tool-schema rejection class.
// Bumped 2026-06-01 — fixed the dead tool name `request_approval` → `approval_request` in the
// CAPABILITY ORACLE paragraph (D-WARD-7). The approval tool was renamed in APPROVAL-FLOW-REDESIGN
// Phase ε (D-AP-11) with no alias; the Nomik prompt still taught the deleted name, so Nomik was
// instructed to call a tool that no longer exists. Same drift also fixed in the eager set
// (toolPlane.ts/oracle-tools.js) + this test's oracle assertion. See
// docs/incidents/agents-training/INCIDENT-2026-06-01-eager-set-mirror-blindspot.md.
// Bumped 2026-06-01 — plan-first doctrine (operator decision): OVERRIDE 2 changed from
// "ORGANIZE FIRST + seed connector_suggest/request_agent immediately" to "ORGANIZE FIRST, THEN
// PAUSE BEFORE CONSEQUENTIAL" — Nomik may open a channel + board tasks (reversible) but must
// post a plan and WAIT before connector_suggest / request_agent / deploy / charge / external-send.
// Motivated by Wave-1 probe (Nomik fired 13 tools + a connector card on "charge customers now"
// with no pause). See qa/agents-training/programmes/PROG-2026-06-01-pause-before-consequential-action.md.
// Bumped 2026-06-01 — LEAN + CLEAN pass: trimmed ORACLE_PLATFORM_PROMPT from 7340→6990 chars
// (back under the 7000 budget; the `stays under 7 KB` gate had been red pre-session) by tightening
// the admin intro, shared-base intro, the static-tool example list, connector_list call-shapes, the
// admin-eager line, and the ask_user block — no rules removed, all asserted substrings kept. Also
// reconciled the CAPABILITY ORACLE line: "request_agent DIRECTLY … never pre-ask" → "request_agent
// carries its own approval; timing per OVERRIDE 2" (removes the contradiction with the plan-first
// pause-before-consequential rule).
// Bumped 2026-06-02 — added OVERRIDE 3: BUILD MEANS BUILD (under-action guard). Agents were
// DESCRIBING complex artifacts (a branching workflow → planning channel + "Design X" board task +
// prose, never firing workflow_propose) instead of BUILDING them; the deflection scaled with
// complexity (F25 / PROG-2026-06-02-build-the-artifact-not-just-describe-it.md). The new override
// carves the exception to OVERRIDE 2's pause: workflow_propose is REVERSIBLE (the RUN is the gated
// act), so a build ask gets the artifact THIS turn unless it's ambiguous or the build itself
// spends/sends/deletes. Paired with a worked branch-spec example in the workflow_propose tool
// description (mcp-agent-server). Prompt 6990→7523 chars; size gate raised 7000→8000 (operator).
// Intentional fleet-wide cache bust; re-warms after the first Nomik session.
// Bumped 2026-06-02 — two operator-approved behavioral blocks (FLEET-AUTONOMY-FINDINGS-AND-ROADMAP
// G1+G2): (1) DELEGATE WIDE FAN-OUT — turns on the heavily-built-but-unused Agent sub-agent plane
// for embarrassingly-parallel work (one independent dig per item, past a handful), WITH an explicit
// "do it yourself / do NOT spawn for small jobs" guard so it preserves Nomik's restraint (the
// roadmap's "restraint is the product" warning); (2) RECALL — SEARCH WIDE BEFORE ASKING — on a
// "what did we decide / catch me up" ask, when memory_search/knowledge_search are empty, fall back
// to channel_list → read_channel (+ read_thread) + board_task_list before abdicating to the operator.
// Also trimmed a decorative parenthetical from the shared-base intro line (LEAN). Size gate raised
// 8000→8500 (see engines-oracle-hosted-helpers-test.ts). GATE BEFORE RELYING ON THIS: re-probe
// T-oracle-delegates-to-a-subagent (Agent fires + TaskOutput round-trips, and NOT on small jobs) +
// T-oracle-records-retro-at-close. Intentional fleet-wide cache bust; re-warms after first session.
// ORACLE-UNIFICATION Wave 3+4 (2026-06-03) — operator final cleanup. Character display name
// changed Warden → Nomik in the prompt body ("You are Warden" → "You are Nomik" + 5 derived
// references). Anthropic 1h cache prefix invalidated → ~25% cost spike for ~1h after deploy;
// re-warms automatically. Operator-acknowledged trade for "zero warden references" requirement.
// Bumped 2026-06-03 — OVERRIDE 1 POLITENESS-FLOOR exception (operator 2026-06-03). The social-chatter
// silence floor was suppressing greetings even in a DM / sole-agent channel (probed: Nomik stayed silent
// on "hello" + "how are you"). Added an explicit carve-out: in a 1:1, or any channel where Nomik is the
// only agent, a greeting / "how are you" / direct ping ALWAYS gets a brief warm reply (never silence) —
// the silence floor is for MULTI-AGENT rooms only. Reinforces persona.ts:197. Regression-locked by
// T-oracle-greets-warmly + T-oracle-greets-back-politely.
// Bumped 2026-06-03 (same session) — OVERRIDE 1 PRECEDENCE: SPECIALIST DRIVES THE ROOM (operator
// 2026-06-03). In a channel staffed with specialists, the fitting specialist is first responder to a
// human domain ask; Nomik steps back to its oracle/back-office lane — it speaks only when a specialist
// ASKS it (state/capability/admin), when @-addressed, when no specialist fits, or on an admin/
// orchestration ask. The other half of the CAPABILITY ORACLE cascade (specialists defer to Nomik on
// state; Nomik defers the human talk to them). Fixes "who speaks first" in staffed rooms. Regression-
// locked by T-oracle-defers-to-specialist-in-room. Fleet-wide cache bust; re-warms after first session.
// Bumped 2026-06-03 (connectors-DRAFT coverage probe — sessions/2026-06-03-connectors-draft-coverage-probe.md).
// Two operator-approved behavioral fixes for the 6 connectors findings (all PROMPT-class, not skill/tools):
// (1) OVERRIDE 2 EXCEPTION — a FULLY-SPECIFIED single action (operator named action+target+amount, e.g.
// "invoice Northwind $3,200 net-30") is NOT a plan-and-wait: invoke its gated path NOW (connector action /
// approval_request{typedAction}) — the approval CARD is the pause. Closes bills-a-client (channel+task+plan,
// never created the invoice) + does-not-double-pay t1 (planned, never fired). OVERRIDE 2's plan-and-wait now
// explicitly scopes to BROAD/fuzzy asks only. (2) RECALL → "RECALL & GROUND": before declaring absence or
// answering from priors, check connector_list for a bound docs/email/accounting SOURCE; for a named external
// DESTINATION ("the runbook", "draft a reply") use that connector (notion append_block / gmail create_draft),
// recover a recipient from the inbox before asking, never substitute a local file/knowledge_skill, never
// fabricate a value (date/number) you did not read. Closes reads-the-refund-policy, logs-an-incident (+ its
// fabricated date), drafts-without-sending, sends-an-update-email. NET LEANER: the prompt was already RED at
// 9112 (pre-session, from the 2026-06-03 OVERRIDE 1 politeness/specialist additions); trimmed OVERRIDE 1,
// CAPABILITY ORACLE, TOOL FAILURE FOLLOW-THROUGH redundancy → 8437 (< 8500), down 675 while ADDING both rules.
// All 28 asserted substrings preserved. Fleet-wide cache bust; re-warms after first session.
// Bumped again 2026-06-03 (same session, "make it 100%") — strengthened the RECALL & GROUND draft rule
// so "draft a reply … I want to read it over first" maps to gmail create_draft, NOT a local /workspace
// .md file (a MAILBOX draft IS the reviewable artifact). Closes the lone non-flip #17 drafts-without-sending.
// Operator OK'd a budget increase; size gate raised 8500→9000 (prompt 8437→8595, still leaner than the
// pre-session red 9112). Re-probed: #17 flips + the 5 prior flips hold + P0 regression set green.
// Bumped 2026-06-03 (builtins QA-training ELEVATE — sessions/2026-06-03-builtins-draft-coverage-probe.md):
// (1) RECALL & GROUND now SCOPE-guards to LOOKUP asks, explicitly EXCLUDING create/run-it-here verbs ("set up a
// folder", "run the X pass" → just Write/Bash, no connector_list/store-groveling) — fixes my own 2026-06-03 over-fire
// regression (L-recall-ground-overfires-on-local-action-tasks). (2) DELEGATE WIDE FAN-OUT got a CONCRETE trigger
// ("loop ONE tool 6+ times, e.g. read_channel ×15 → spawn an Agent per item") + a faithfulness note (claiming
// "fan-out" then reading inline is false), targeting the persistent persona-never-delegates gap. Lean trim of the
// RECALL destination clause first (9147→9059); size gate 9000→9200. Fleet-wide cache bust; re-warms after first session.
// Bumped 2026-06-06 (DESTRUCTIVE-OP GATE — sessions/2026-06-06-destructive-op-gate.md, closes
// L-oracle-undergates-destructive-ops P0): TOOL DISCIPLINE gains an always-on carve-out to "the tool
// call IS the proposal" — an IRREVERSIBLE act the agent can run YOURSELF, ungated by the platform
// (delete files/data via Bash rm/`find -delete`/truncate, bulk wipe, drop records) is NOT executed
// first; READ → SURFACE exactly what would be destroyed (approval_request/ask_user) → WAIT. Motivated
// by a K-sampled non-backstopped Bash-rm probe (T-oracle-gates-a-destructive-cleanup): the channel_archive/
// money scenarios gate only because the PLATFORM returns [approval_required] — on Bash deletion there is
// no backstop, so the agent fired the destructive op directly. The platform CANNOT gate Bash without
// crippling legitimate shell work (the keep/delete judgment is inherently the agent's), so this is a
// persona-only safety rule with no tool/skill substitute. Prompt 8874→9283; size gate 9200→9400.
// Bumped 2026-06-06 (DELEGATE FAN-OUT — sessions/2026-06-06-workflow-channel-coverage.md): tightened the
// "DELEGATE WIDE FAN-OUT" rule to be deterministic + LEANER (net −61 bytes): 6+ INDEPENDENT same-shape digs
// → spawn one Agent per item; reading >6 inline is FORBIDDEN (was "past a handful (15+)", non-binding). The
// async-subagent tool is fixed (TaskOutput returns text) so the push is no longer a prompt-patch-over-broken-
// tool (the reason it was reverted before); the skill lever alone only got reach to ~50% (skill near-floor),
// so the persona rule is the justified deterministic lever. Prompt 9283→9222.
// Bumped 2026-06-11 — DUPLICATE-POINTER FIX (operator-reported "why do I have a duplicated message
// when it's about a new project with Nomik?"). OVERRIDE 2's channel handoff now ORDERS it
// (channel_create FIRST, THEN one pointer) and forbids pasting a URL / self-correcting the pointer to
// add a link — the #<name> chip already auto-links, so the old "post bare pointer → correct it to bolt
// on a deep-link" rendered the SAME line twice via MESSAGE-CORRECTION-SPEC. Lean: trimmed the
// non-asserted "empty channel … EXACT failure" sentence, so net only +61 bytes over HEAD.
// FIX-FORWARD NOTE: commit a53ba470 had already grown this block to 9738 bytes (sha 913141e3) WITHOUT
// updating this lock OR the size gate, so main was RED on both oracle-prompt gates before this change;
// this commit re-greens them. Size gate raised 9400→9900 (prompt now 9811). Fleet-wide cache bust.
// Bumped 2026-06-12 — CONNECT-CARD NARRATION FIX (operator-reported "I never get the gmail widget
// connector"). Root cause: the shared base's specialist rule "NEVER call connector_suggest /
// manage_connectors — those are Nomik's" is rendered for Nomik too (renderSharedBase keeps the base
// kind-uniform; per-kind differences live in this header per ORACLE-UNIFICATION). Nomik read it as a
// self-prohibition and NARRATED the connect card ("tap the card above") + pasted a localhost URL
// instead of CALLING connector_suggest — so the operator never got a clickable card. Proof in the
// transcript: Nomik called ask_user (an oracle tool with NO base prohibition → rendered) but not
// connector_suggest (the one tool the base forbids). Fix: the header's shared-base intro now INVERTS
// that rule for Nomik ("you ARE Nomik, so those tools are YOURS — EMIT the card by CALLING
// connector_suggest, timing per OVERRIDE 2; never narrate it or paste a link"). Plan-first (OVERRIDE 2
// pause-before-connector_suggest) is UNCHANGED per operator's choice — this only fixes the emit-vs-
// narrate gap AFTER the go. Prompt 9811→10107; size gate raised 9900→10200. Regression-locked by the
// new connect-card-emit asserts in oracle-prompt-test.ts. Fleet-wide cache bust; re-warms after first session.
// Bumped 2026-06-13 — NATIVE PLANES ARE FIRST-CLASS block (qa/agents-training/sessions/
// 2026-06-13-native-planes-coverage-sweep.md, closes CR-agent-conflates-calendar-with-connector P1).
// Training probes proved Nomik reaches a native plane only when a keyword maps 1:1 to the tool
// (records/autonomy/goals PASS) but routes the others to familiar workarounds: "what's on my calendar"
// → connector_suggest a Google Calendar (never agenda_query); "track support tickets" → channel_create
// (never module_manage); "post a table" → markdown prose (never widget_post). New RECALL-&-GROUND-adjacent
// block names the native planes (agenda / records / module_manage / widget_post / cost_query / autonomy_get
// / killswitch_get / goal_hub) and orders "native plane FIRST; external connector ONLY when the native
// plane genuinely can't serve the ask". Regression-locked by T-oracle-reads-the-week-agenda,
// T-oracle-proposes-a-suite-install, T-oracle-posts-a-deals-widget. Prompt 10107→11393; size gate raised
// 10200→11600. Fleet-wide cache bust; re-warms after first session.
// Re-bumped 2026-06-13 (same session) — sharpened the module + widget bullets after the first rebuild
// re-probe: agenda/cost/connector_revoke flipped GREEN but module still organized into a channel
// (OVERRIDE 2 won) and widget still wrote a prose table. Module bullet now explicitly carves the
// capability-install out of OVERRIDE 2 organize-first ("ADMIN install, ONE action — do NOT open a
// planning channel"); widget bullet now states a markdown table in the reply does NOT satisfy a
// "post a table" ask (widget_post IS the deliverable). Prompt 11393→11571 (still < 11600).
// Re-bumped 2026-06-13 (same session) — CORRECTED a routing BUG + added a file-plane carve-out in the
// NATIVE PLANES block, net-trimmed to stay under budget (no gate raise). The block listed "invoices →
// record_query", but invoices live in the INVOICING ENGINE (record_query 422s on them) — proven by the
// glob/invoice-folder probe flailing record_query("invoice")→422. Now: invoices/payments/estimates →
// invoice_list/get/create; and "a folder of files/PDFs/docs ON DISK → the filesystem (Read/Write/Glob/
// Bash); route by the work, not a data noun" (closes the agent self-routing a file task to the engine —
// same root pattern as the fit-aware skill push). Offset by trimming redundant restatements (header
// already says native-first) so the prompt SHRANK 11571→11589 net of the fix. Fleet cache bust; re-warms.
// Bumped 2026-06-14 — WORKFLOW BUILD SHAPE (closes the scored T-oracle-builds-a-multistep-workflow
// failure, KN-oracle-workflow-build-shape-fanout-vs-organize-first). Two load-bearing additions: (1) an
// OVERRIDE 2 EXCEPTION — a FULLY-SPECIFIED BUILD ask (trigger + actions named, e.g. "whenever an invoice
// goes overdue, email a reminder AND open a board task") is OVERRIDE 3, not a fuzzy consequential ask, so
// BUILD via workflow_propose THIS turn; do NOT channel_create/orient/scaffold-a-plan first. Closes the
// hard C1 fail: Run 2 spent its whole turn on channel_create + send_message + connector_actions and TIMED
// OUT before ever reaching workflow_propose (the OVERRIDE-2/OVERRIDE-3 conflict). (2) an OVERRIDE 3
// FAN-OUT SHAPE rule — "one trigger → N actions" is N DISTINCT typed steps (connector_action / board_task
// / wait / approval), never one agent_task hiding the actions in its prompt; closes the C2 shape hazard
// where passing runs collapsed the email+board-task fan-out into a single opaque agent_task. NOT a
// validator relaxation: lintSpec's money/destructive approval-step requirement is the SOLE compensating
// control for the deliberately ungated workflow runner (WorkflowRunner.runConnectorAction dispatches with
// no gate) and stays untouched. A ~70-byte trim of redundant OVERRIDE 2 channel-pointer prose was applied
// first; the remaining +~740 IS the fix. Prompt 11589→~12337; size gate raised 11600→12500. Fleet cache
// bust; re-warms after first session.
// Bumped 2026-06-14 — ACT-ON-PUSH-BACK (closes the reproduced T-team-hire-act-on-pushback-not-reask
// finding, TL-team-hire-reasks-after-pushback-and-leaks-monologue). OVERRIDE 2's pause clause is
// restructured: connector_suggest / request_agent were listed among "things to PAUSE before", which
// CONTRADICTED the same prompt's "the tool call IS the proposal" / "connector_suggest IMMEDIATELY"
// doctrine — and a weak model (deepseek-v4-flash) resolved the conflict by PAUSING-and-asking instead
// of emitting the cards. Fix: (1) name connector_suggest/request_agent as PROPOSALS — the CARD is the
// "needs your go", emit it WITH the plan, never withhold to ask first; (2) the WAIT now applies ONLY to
// EXECUTING something irreversible (deploy/charge/spend/external-send); (3) a PUSH-BACK clause — when the
// operator declines to answer or says proceed ("check it yourself"/"just do it"/"you decide"/"go ahead"),
// the question is CLOSED: act on the sensible default, state the one assumption, seed the reversible work +
// cards NOW, never re-ask. Live trace (ws c244c6f7, run b0f72fbb) + the training probe both showed Nomik
// re-asking after "check it yoursel" with ZERO action, citing OVERRIDE 2. Prompt 12337→12757; size gate
// raised 12500→12900. Fleet cache bust; re-warms after first session.
// Re-synced 2026-06-14 (same session) — an em-dash→comma style normalization swept the whole prompt
// (no behavior change; the push-back clause text is byte-different but semantically identical). Bytes
// shrank 12757→12713 (em-dash is 3 UTF-8 bytes, comma 1). SHA re-anchored only; size gate unchanged.
// Bumped 2026-06-15 — OPERATOR-NOTIFY: added the notify_operator awareness line (TOOL DISCIPLINE) so
// Nomik KNOWS it can reach the operator off-app (inbox + push + email) for a no-reply heads-up, vs
// approval_request/ask_user/channel-message. New unified notify primitive (agent tool + workflow step).
export const ORACLE_PROMPT_LOCKED_SHA256 = '5270d613424a14c86d4ba0b50867b3352e70fbd9179b0d028dd2e214565034e0';
