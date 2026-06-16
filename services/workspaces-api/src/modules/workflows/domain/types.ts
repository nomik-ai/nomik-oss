// WS-WORKFLOWS Phase 0 — the workflow primitive's typed contracts.
//
// The whole module is parsed at controller / agent / runner boundaries against
// these schemas. Static TS types are derived via z.infer so wire shape and
// compile-time shape can never drift.
//
// Locked design points (see docs/specs/WS-WORKFLOWS-platform.md):
//   D-WF-1  symmetric authoring → same spec for agents (MCP) and humans (UI)
//   D-WF-2  durability ∈ {standard, long_running} → runtime dispatches
//   D-WF-3  feature-pipeline is a built-in workflow, not a separate primitive
//   D-WF-4  visibility = 'private' (v1)
//   D-WF-5  spec + run state in PG; step transitions on NATS
//   D-WF-6  every external call goes through a `connector_action` step
//   D-WF-7  board_task step kind is the bridge; board adds 2 optional fields

import { z } from 'zod';
import { Cron } from 'croner';
import { connectorRiskForCall } from '@nomik/platform';
import { CONNECTOR_KINDS } from '../../connectors/types';

// ── Shared primitives ────────────────────────────────────────────────────────

/** Duration grammar: `30s` | `5m` | `24h` | `7d`. Runner parses to milliseconds.
 *  Cap is 30d — anything longer goes to `durability: 'long_running'` (Temporal). */
export const DURATION_REGEX = /^([1-9]\d*)(ms|s|m|h|d)$/;
export const DurationSchema = z.string().regex(DURATION_REGEX, 'expected e.g. "5m" or "24h"');
export type Duration = z.infer<typeof DurationSchema>;

/** JSONata expression — sandbox-evaluated at runtime. We only structurally
 *  validate non-empty here; jsonata.parse() catches bad grammar in the runner. */
export const ExpressionSchema = z.string().min(1, 'expression cannot be empty');
export type Expression = z.infer<typeof ExpressionSchema>;

/** Stable id (snake_case, 1..64 chars). Used for step ids, output keys, and
 *  variable names — these are referenced verbatim inside JSONata `${steps.x.y}`
 *  expressions, where a hyphen parses as subtraction and a dot as a path break,
 *  so only letters/digits/underscores are allowed (NO kebab/dash, despite how
 *  natural `fetch-overdue` reads). The message names the rule + the fix so an
 *  agent that guesses kebab-case self-corrects on the first failure. */
export const IdentifierSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]{0,63}$/i,
    'must be snake_case — a letter then letters/digits/underscores, no hyphens/spaces/dots (e.g. "fetch_overdue", not "fetch-overdue")',
  );

/** Step-level error policy. `gate` escalates to a synthetic approval; `rollback`
 *  runs the `compensate` action of every already-completed step in REVERSE order
 *  (saga compensation) and then fails the run. */
export const OnErrorPolicySchema = z.enum(['fail', 'continue', 'retry', 'gate', 'rollback']);
export type OnErrorPolicy = z.infer<typeof OnErrorPolicySchema>;

/** Retry knob — exponential is the default; `fixed` is the only alternative. */
export const RetrySchema = z
  .object({
    attempts: z.number().int().min(1).max(10),
    backoff: z.enum(['exponential', 'fixed']).default('exponential'),
  })
  .strict();
export type Retry = z.infer<typeof RetrySchema>;

/** Step universals (every step kind merges these). */
export const StepBaseSchema = z.object({
  id: IdentifierSchema,
  name: z.string().min(1).max(120).optional(),
  when: ExpressionSchema.optional(),                       // guard — skip if false
  on_error: OnErrorPolicySchema.optional(),                // default 'fail'
  retry: RetrySchema.optional(),
  timeout: DurationSchema.optional(),                      // per-step ceiling (kind defaults applied at runtime)
  cost_budget_usd_cents: z.number().int().min(0).optional(), // composes with run-level budget
  // Saga compensation (paired with on_error:'rollback' on a LATER step): an undo
  // connector_action run for THIS step, in reverse order, if a downstream step
  // triggers a rollback. Only steps that already completed successfully are
  // compensated. e.g. a 'charge' step compensates with stripe.refund.
  compensate: z
    .object({
      connector: z.string().min(1),
      action: z.string().min(1),
      inputs: z.record(z.string(), z.unknown()).optional(),
    })
    .strict()
    .optional(),
});

// ── Step kinds (the 10) ──────────────────────────────────────────────────────

// 1. connector_action — call a Connector Action via in-process registry.
//    Runner: connectorRegistry.getAction(step.connector, step.action)
//                              .handler(step.inputs, vault.derive(...), ctx)
//    (No MCP hop — see WS-WORKFLOWS §7 and the WS-CONNECTORS Phase 1C
//     scaffold note. Direct-call is the correct path for an in-process
//     orchestrator; MCP hot-load is for AGENTS calling actions.)
export const ConnectorActionStepSchema = StepBaseSchema.extend({
  kind: z.literal('connector_action'),
  connector: z.enum(CONNECTOR_KINDS),
  action: IdentifierSchema,                                // 'refund_invoice', 'post_message', ...
  inputs: z.record(z.string(), z.unknown()).default({}),
}).strict();

// 2. agent_task — delegate to an agent; await a structured reply.
//    On output_schema parse failure, runner re-prompts up to 3 attempts
//    (locked 2026-05-24, see [[project-ws-workflows-spec]]). After that
//    the step fails and the step's on_error policy applies.
export const AgentSelectorSchema = z
  .object({
    id: z.string().optional(),                             // specific agent id
    skill: z.string().optional(),                          // 'support_classification'
    role: z.string().optional(),                           // 'lead' | 'member' | 'orchestrator'
    squad: z.string().optional(),                          // 'finance' | 'engineering' | ...
    any: z.boolean().optional(),                            // true = ANY available agent (online-first). Use this for
                                                            // "hand it to whoever's free" — NOT role:'any' (no such role).
  })
  .strict()
  .refine((s) => s.id || s.skill || s.role || s.squad || s.any, {
    message: 'agent selector must specify id, skill, role, squad, or any:true',
  })
  .refine((s) => !s.any || (!s.id && !s.skill && !s.role && !s.squad), {
    // any:true already means "any available agent" — combining it with a narrower
    // field is contradictory, so reject it rather than silently ignore one side.
    message: 'agent selector `any:true` cannot be combined with id/skill/role/squad',
  });

export const AgentTaskStepSchema = StepBaseSchema.extend({
  kind: z.literal('agent_task'),
  agent: AgentSelectorSchema,
  prompt: z.string().min(1).max(8000),
  output_schema: z.record(z.string(), z.unknown()).optional(), // JSON Schema (zod-converted at runtime); absent = free-text accepted
  max_reprompts: z.number().int().min(0).max(5).default(3),
}).strict();

// 3. board_task — post a Task to the Board; optionally WAIT for state=done.
//    Uses the D-WF-7 bridge: the runner sets workflow_run_id +
//    workflow_step_id on the Task, then subscribes to
//    t.<ws>.agents.board.task.updated for the matching back-ref to advance.
export const BoardTaskStepSchema = StepBaseSchema.extend({
  kind: z.literal('board_task'),
  title: z.string().min(1).max(200),
  details: z.string().max(8000).optional(),
  channel_id: z.string().optional(),                       // defaults to workflow's channel
  owners: z.array(z.string()).optional(),                  // agent ids; empty = unclaimed
  reviewers: z.array(z.string()).optional(),
  priority: z.enum(['low', 'medium', 'high']).default('medium'),
  wait_for_done: z.boolean().default(false),
  acceptance_criteria: z.array(z.string()).optional(),
}).strict();

// 4. approval — emit an Approval gate. Born in PG (workspace.action_approval — NDB-0
//    final drain): visible in the approvals UI, resolved via the standard surface,
//    goal-stamped, swept on expiry. The legacy AGENT_APPROVALS KV write is retired.
export const ApprovalTargetSchema = z
  .object({
    user_id: z.string().optional(),
    agent_id: z.string().optional(),
    squad: z.string().optional(),
    role: z.string().optional(),
  })
  .strict()
  .refine((t) => t.user_id || t.agent_id || t.squad || t.role, {
    message: 'approval target must specify user_id, agent_id, squad, or role',
  });

export const ApprovalStepSchema = StepBaseSchema.extend({
  kind: z.literal('approval'),
  action: z.string().min(1).max(200),                      // human-readable description
  approver: ApprovalTargetSchema,
  on_timeout: z.enum(['fail', 'continue', 'gate']).default('fail'),
}).strict();

// 5. wait — sleep, until-condition, or until-event.
export const WaitUntilSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('duration'), value: DurationSchema }).strict(),
  z.object({ kind: z.literal('condition'), expression: ExpressionSchema, poll_every: DurationSchema.default('30s') }).strict(),
  z.object({ kind: z.literal('event'), subject: z.string().min(1), filter: ExpressionSchema.optional() }).strict(),
]);

export const WaitStepSchema = StepBaseSchema.extend({
  kind: z.literal('wait'),
  until: WaitUntilSchema,
  on_timeout: z.enum(['fail', 'continue']).default('continue'),
}).strict();

// 6. branch — conditional routing. Cases evaluated in order; default required.
export const BranchCaseSchema = z
  .object({
    when: ExpressionSchema,
    goto: IdentifierSchema,
  })
  .strict();

export const BranchStepSchema = StepBaseSchema.extend({
  kind: z.literal('branch'),
  cases: z.array(BranchCaseSchema).min(1),
  default: z.object({ goto: IdentifierSchema }).strict(),
}).strict();

// 7. parallel — fan-out child step groups. `all` waits for all to terminate.
//    Children are recursive Step arrays; the runner spawns child coroutines.
//    Using z.lazy because StepSchema references StepKindSchema (which contains
//    this Schema) — classic recursive Zod pattern.
export const ParallelStepSchema: z.ZodType<unknown> = StepBaseSchema.extend({
  kind: z.literal('parallel'),
  strategy: z.enum(['all', 'race', 'any_n']).default('all'),
  n: z.number().int().min(1).optional(),                   // required when strategy === 'any_n'
  children: z.lazy(() => z.array(z.array(StepSchema)).min(1)),
}).strict() as z.ZodType<unknown>;

// 8. sub_workflow — invoke another workflow. Pinned to exact version at save.
export const SubWorkflowStepSchema = StepBaseSchema.extend({
  kind: z.literal('sub_workflow'),
  workflow_id: z.string().min(1),
  version: z.number().int().min(1),
  inputs: z.record(z.string(), z.unknown()).default({}),
}).strict();

// 9. transform — pure JSONata expression. No I/O, no side effects.
export const TransformStepSchema = StepBaseSchema.extend({
  kind: z.literal('transform'),
  expression: ExpressionSchema,
}).strict();

// 10. emit_event — publish to NATS. Fire-and-forget for downstream consumers.
export const EmitEventStepSchema = StepBaseSchema.extend({
  kind: z.literal('emit_event'),
  subject: z.string().min(1).max(200),                     // 't.${ws}.workflows.refund.dismissed' etc.
  payload: z.record(z.string(), z.unknown()).default({}),
}).strict();

// 11. knowledge_query — hybrid (RRF) retrieval over the workspace knowledge base,
//     in-process (no MCP hop), symmetric with connector_action. Output:
//     ${steps.<id>.output.hits} (array of {item, score}) + .count.
export const KnowledgeQueryStepSchema = StepBaseSchema.extend({
  kind: z.literal('knowledge_query'),
  query: z.string().min(1).max(2000),                      // interpolated before search
  k: z.number().int().min(1).max(50).default(10),
  type: z.enum(['memory', 'learning', 'gotcha', 'skill', 'standard', 'retro']).optional(),
  scope: z.enum(['private', 'shared']).optional(),         // omit = workspace+fleet visible
}).strict();

// 12. knowledge_write — persist a learned/discovered item to the knowledge base.
//     Written with no human principal (createdByPrincipalId = NULL). 'standard'
//     is excluded — those only land via the promotion-approval path.
export const KnowledgeWriteStepSchema = StepBaseSchema.extend({
  kind: z.literal('knowledge_write'),
  knowledge_type: z.enum(['memory', 'learning', 'gotcha', 'skill', 'retro']),
  body: z.string().min(1).max(8000),                       // interpolated before write
  title: z.string().min(1).max(200).optional(),
  tags: z.array(z.string()).max(20).optional(),
  scope: z.enum(['agent', 'workspace', 'fleet']).default('workspace'),
}).strict();

// 13. notify — send an out-of-band notification to the workspace's operator(s).
//     In-process call to the notification engine: persists to the inbox + fans out
//     push/email per each operator's per-class ('mention') pref + quiet hours. The
//     deliberate "the workflow needs to tell you something" step (vs `emit_event`,
//     which is a raw fire-and-forget NATS publish for other automations to consume).
export const NotifyStepSchema = StepBaseSchema.extend({
  kind: z.literal('notify'),
  message: z.string().min(1).max(500),                     // interpolated before send
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  deep_link: z.string().max(500).optional(),               // in-app path to open
}).strict();

/** Discriminated union of all 13 step kinds — exhaustive. */
export const StepSchema: z.ZodType<unknown> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    ConnectorActionStepSchema,
    AgentTaskStepSchema,
    BoardTaskStepSchema,
    ApprovalStepSchema,
    WaitStepSchema,
    BranchStepSchema,
    ParallelStepSchema as never,                           // 'never' silences the inferred recursive type
    SubWorkflowStepSchema,
    TransformStepSchema,
    KnowledgeQueryStepSchema,
    KnowledgeWriteStepSchema,
    EmitEventStepSchema,
    NotifyStepSchema,
  ]),
);

// ── Trigger config ───────────────────────────────────────────────────────────

export const TriggerKindSchema = z.enum(['manual', 'webhook', 'schedule', 'internal', 'agent_invoked']);
export type TriggerKind = z.infer<typeof TriggerKindSchema>;

export const TriggerConfigSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual') }).strict(),
  z
    .object({
      kind: z.literal('webhook'),
      source: z.string().min(1),                           // 'stripe.invoice.payment_failed'
      filter: z
        .object({
          payloadEquals: z.object({ key: z.string(), values: z.array(z.unknown()) }).optional(),
          payloadGte: z.object({ key: z.string(), threshold: z.number() }).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('schedule'),
      cron: z.string().min(1),                             // '0 9 * * *' (validated at runtime via a cron lib)
      timezone: z.string().default('UTC'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('internal'),
      subject: z.string().min(1),                          // 't.<ws>.workflows.refund.dismissed'
    })
    .strict(),
  z.object({ kind: z.literal('agent_invoked') }).strict(),
]);

// ── Input typing ─────────────────────────────────────────────────────────────

/** Per-input type tag. Mirrors a subset of JSON Schema we care about.
 *  Runtime coercion + validation against this when a run is started. */
export const InputTypeSchema = z.enum(['string', 'int', 'number', 'bool', 'object', 'array']);
export type InputType = z.infer<typeof InputTypeSchema>;

export const InputSpecSchema = z.union([
  InputTypeSchema,                                          // shorthand: `customer_email: string`
  z
    .object({
      type: InputTypeSchema,
      default: z.unknown().optional(),
      required: z.boolean().default(true),
      description: z.string().optional(),
    })
    .strict(),
]);

// ── The Workflow spec (the whole document) ───────────────────────────────────

export const DurabilitySchema = z.enum(['standard', 'long_running']);
export const VisibilitySchema = z.enum(['private']);       // D-WF-4: v1 only
export const AuthorKindSchema = z.enum(['agent', 'human']);

// ── Forgiving normalizer (F2 fix — INCIDENT-2026-05-31-workflow-propose-schema) ──
// Agents (esp. on smaller models) naturally produce step shapes the strict schema
// rejects one error at a time, causing a multi-attempt propose spiral. This coerces
// the common shorthands into the strict shape so a well-formed INTENT is accepted on
// the first try. Safe + idempotent: only fills missing ids + renames known agent
// shorthands; never overwrites a valid value. Runs as a z.preprocess on the spec
// schema so EVERY validation path (parseSpec / safeParseSpec / the controller body
// schema) gets it for free.
export function normalizeWorkflowSpec(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const spec: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  if (Array.isArray(spec.steps)) {
    spec.steps = spec.steps.map((raw: unknown, i: number) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
      const step: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
      // 1) Auto step id — agents routinely omit it; uniqueness is all the runner needs.
      if (step.id == null || step.id === '') step.id = `step_${i + 1}`;
      // 2) Agent selector shorthand: agentId:"x" OR agent:"x" → agent:{id:"x"}.
      if (step.agent == null && typeof step.agentId === 'string') step.agent = { id: step.agentId };
      if ('agentId' in step) delete step.agentId;
      if (typeof step.agent === 'string') step.agent = { id: step.agent };
      return step;
    });
  }
  return spec;
}

const WorkflowSpecObjectSchema = z
  .object({
    /** Stable id — `wf_<slug>` for built-ins, `wf_<uuid>` for user workflows.
     *  OPTIONAL on the wire: omit it and the server mints one (genWorkflowId);
     *  pass an existing id to propose a new VERSION. Validated only when present
     *  so an agent never has to guess the `wf_` shape (D-WF / training incident
     *  2026-05-31 — workflow_propose rejected agent-supplied UUIDs). */
    id: z.string().regex(/^wf_[a-z0-9_-]+$/i, 'id must look like wf_<slug>; omit it to let the server assign one').optional(),
    /** Monotonic — set by the server; client sends 0 / omitted for first save. */
    version: z.number().int().min(1).optional(),
    /** Workspace binding — set by the server from the auth context, not the client. */
    workspace_id: z.string().uuid().optional(),
    name: z.string().min(1).max(120),
    description: z.string().max(2000).optional(),

    author: z
      .object({
        kind: AuthorKindSchema,
        id: z.string().min(1),
      })
      .strict()
      .optional(),                                          // server-derived at save time

    durability: DurabilitySchema.default('standard'),
    visibility: VisibilitySchema.default('private'),

    trigger: TriggerConfigSchema,
    inputs: z.record(IdentifierSchema, InputSpecSchema).default({}),

    steps: z.array(StepSchema).min(1),                      // empty workflows make no sense

    /** Workflow-level cost ceiling. Per-step `cost_budget_usd_cents` composes. */
    cost_budget_usd_cents: z.number().int().min(0).optional(),

    /** Named outputs — expressions over inputs + step outputs. */
    outputs: z.record(IdentifierSchema, ExpressionSchema).optional(),
  })
  .strict();

/** The wire schema: normalize agent-natural shorthands, THEN validate strictly. */
export const WorkflowSpecSchema = z.preprocess(normalizeWorkflowSpec, WorkflowSpecObjectSchema);

export type WorkflowSpec = z.infer<typeof WorkflowSpecObjectSchema>;

// ── Run state ────────────────────────────────────────────────────────────────

export const RunStatusSchema = z.enum([
  'pending',                                                // queued, runner hasn't picked up
  'running',                                                // currently executing
  'success',                                                // terminal — all steps done
  'failed',                                                 // terminal — a step failed (after retries) with on_error='fail'
  'gated',                                                  // blocked on a pending approval
  'timed_out',                                              // terminal — a step exceeded its timeout
  'budget_exceeded',                                        // terminal — cost_budget tripped
  'cancelled',                                              // terminal — operator/agent called cancel
  'waiting',                                                // non-terminal — parked on a durable long wait (wake_at); the scheduler re-dispatches when due
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const StepRunStatusSchema = z.enum(['running', 'success', 'failed', 'skipped', 'gated']);
export type StepRunStatus = z.infer<typeof StepRunStatusSchema>;

/** Persisted shape of a workflow row (camelCase mirror of the SQL columns). */
export interface WorkflowRow {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  currentVersion: number;
  /** The LIVE/approved version — every trigger + manual run pins this, not
   *  currentVersion (governance gate, migration 194). NULL = nothing approved
   *  yet (inert: never fires, cannot be manually run) until a human promotes. */
  approvedVersion: number | null;
  visibility: 'private';
  durability: 'standard' | 'long_running';
  triggerKind: TriggerKind;
  triggerConfig: unknown;
  /** When the scheduler will next fire a `schedule`-triggered workflow (the
   *  atomically-advanced claim time). NULL for non-schedule triggers, an
   *  un-armed schedule, or before the first tick. Surfaced to the card UI so
   *  "Schedule" isn't an opaque badge with no when. */
  nextRunAt: Date | null;
  /** Run aggregates for the card ("12 runs · 10 ✓ · 2 ✗ · last 2h ago").
   *  Populated only on the LIST path (LATERAL join over workflow_run);
   *  undefined on single-row reads. */
  runStats?: {
    total: number;
    success: number;
    failed: number;
    lastRunAt: Date | null;
    lastStatus: RunStatus | null;
  };
  authorKind: 'agent' | 'human';
  authorId: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
}

export interface WorkflowVersionRow {
  workflowId: string;
  version: number;
  workspaceId: string;
  spec: WorkflowSpec;
  specHash: string;
  createdBy: string;
  createdAt: Date;
}

/** A registered trigger (migration 174). For `kind:'webhook'` this is a public
 *  signed hook URL (token + vault-encrypted HMAC secret) bound to one workflow;
 *  for `kind:'internal'` it carries a NATS subject in match_source. The secret
 *  ciphertext is never returned to clients — only at create time, once. */
export interface WorkflowTriggerRow {
  id: string;
  workspaceId: string;
  workflowId: string;
  kind: 'webhook' | 'internal';
  matchSource: string | null;
  matchFilter: unknown;
  webhookToken: string | null;
  enabled: boolean;
  createdBy: string | null;
  createdAt: Date;
}

export interface WorkflowRunRow {
  id: string;
  workspaceId: string;
  workflowId: string;
  version: number;
  status: RunStatus;
  triggerSource: string;
  triggerPayload: unknown;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown> | null;
  currentStepId: string | null;
  costUsdCents: number;
  startedAt: Date;
  completedAt: Date | null;
  /** When a run parked on a durable long wait (status='waiting') becomes due.
   *  NULL otherwise. The scheduler re-dispatches the run when now >= wakeAt. */
  wakeAt: Date | null;
  error: { step_id?: string; message: string; stack?: string } | null;
  /** next-UX P2 (goal spine) — the goal this run serves (NULL = unattributed). */
  goalId: string | null;
}

export interface WorkflowStepRunRow {
  id: string;                                               // bigint as string
  workspaceId: string;
  runId: string;
  stepId: string;
  attempt: number;
  kind: string;                                             // one of the 10 — kept as TEXT to allow runtime additions
  status: StepRunStatus;
  inputs: unknown;
  output: unknown;
  error: { message: string; stack?: string } | null;
  startedAt: Date;
  completedAt: Date | null;
  costUsdCents: number;
}

// ── Capability constants (mirrors @nomik/platform/capabilities) ──────────────
// Re-exported for in-module call-sites; the platform catalog is the SoT.
export const WORKFLOW_CAPABILITIES = [
  'workflows.read',
  'workflows.write',
  'workflows.propose',
  'workflows.run',
] as const;
export type WorkflowCapability = (typeof WORKFLOW_CAPABILITIES)[number];

// ── Structural validation helpers ────────────────────────────────────────────

/** Throws ZodError on failure. Use at controllers + MCP boundaries. */
export function parseSpec(input: unknown): WorkflowSpec {
  return WorkflowSpecSchema.parse(input);
}

/** Soft validator — returns { ok, errors? } so the propose flow can render
 *  errors inline in the Block Kit diff widget without throwing. */
export function safeParseSpec(
  input: unknown,
): { ok: true; spec: WorkflowSpec } | { ok: false; errors: string[] } {
  const r = WorkflowSpecSchema.safeParse(input);
  if (r.success) return { ok: true, spec: r.data };
  return {
    ok: false,
    errors: r.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
  };
}

/** Structural lint beyond Zod: every `goto` target resolves to a TOP-LEVEL step,
 *  branch defaults exist, parallel.strategy='any_n' has n set, sub_workflow
 *  doesn't point at itself, schedule cron parses. NOTE: goto CYCLES are NOT
 *  rejected — a `wait` + branch-back poll loop is a valid pattern, and a static
 *  check can't tell a legitimate loop from a runaway. The runner bounds them at
 *  runtime via MAX_STEP_TRANSITIONS instead. */
export function lintSpec(spec: WorkflowSpec): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  const collect = (steps: unknown[]): void => {
    for (const s of steps) {
      const step = s as { id: string; kind: string; children?: unknown[][] };
      if (ids.has(step.id)) errors.push(`duplicate step id: ${step.id}`);
      ids.add(step.id);
      if (step.kind === 'parallel' && Array.isArray(step.children)) {
        for (const branch of step.children) collect(branch);
      }
    }
  };
  collect(spec.steps);

  // goto targets must be TOP-LEVEL steps. The runner walks `spec.steps` and sets
  // `currentStepId = result.goto`, resolving it against a map built from top-level
  // steps ONLY — a goto into a step nested inside a `parallel` child would throw
  // "unknown step id" at runtime. Validate against top-level ids so that bad spec
  // is rejected at author time, not mid-run. (Child-step ids are still in `ids`
  // for duplicate detection, just not valid jump targets.)
  const topLevelIds = new Set((spec.steps as Array<{ id: string }>).map((s) => s.id));
  const checkGoto = (steps: unknown[]): void => {
    for (const s of steps) {
      const step = s as { kind: string; cases?: Array<{ goto: string }>; default?: { goto: string }; children?: unknown[][] };
      if (step.kind === 'branch') {
        for (const c of step.cases ?? []) if (!topLevelIds.has(c.goto)) errors.push(`branch goto unknown (not a top-level step): ${c.goto}`);
        if (step.default && !topLevelIds.has(step.default.goto)) errors.push(`branch default goto unknown (not a top-level step): ${step.default.goto}`);
      }
      if (step.kind === 'parallel' && Array.isArray(step.children)) {
        for (const branch of step.children) checkGoto(branch);
      }
    }
  };
  checkGoto(spec.steps);

  // parallel any_n requires n
  const checkAnyN = (steps: unknown[]): void => {
    for (const s of steps) {
      const step = s as { kind: string; strategy?: string; n?: number; children?: unknown[][] };
      if (step.kind === 'parallel') {
        if (step.strategy === 'any_n' && (!step.n || step.n < 1)) {
          errors.push('parallel.any_n requires n >= 1');
        }
        if (Array.isArray(step.children)) for (const branch of step.children) checkAnyN(branch);
      }
    }
  };
  checkAnyN(spec.steps);

  // sub_workflow cannot reference its own id (deeper cycle checks require
  // cross-spec resolution — out of scope here; the runner will detect at dispatch)
  const checkSelfRef = (steps: unknown[]): void => {
    for (const s of steps) {
      const step = s as { kind: string; workflow_id?: string; children?: unknown[][] };
      if (step.kind === 'sub_workflow' && step.workflow_id === spec.id) {
        errors.push(`sub_workflow cannot reference its own workflow_id (${spec.id})`);
      }
      if (step.kind === 'parallel' && Array.isArray(step.children)) {
        for (const branch of step.children) checkSelfRef(branch);
      }
    }
  };
  checkSelfRef(spec.steps);

  // schedule trigger — the cron must be parseable (the scheduler can't fire an
  // unparseable expression). Validated here so a bad cron is rejected at author
  // time (lintSpec gates create/update) rather than silently never firing.
  if (spec.trigger.kind === 'schedule') {
    try {
      new Cron(spec.trigger.cron, { timezone: spec.trigger.timezone });
    } catch (e) {
      errors.push(`invalid schedule cron "${spec.trigger.cron}": ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // SECURITY (WS-WORKFLOWS §D-WF / ACTION-APPROVAL-GATE): the runner dispatches
  // connector_action steps WITHOUT the per-call Action Gate, on the premise that
  // a workflow is a pre-authored, versioned artifact whose money-moving steps are
  // gated by EXPLICIT `approval` steps. Nothing enforced that premise: a
  // member-authored, manual/webhook-triggered workflow could carry a money or
  // destructive connector_action with no approval step and fire it on every
  // trigger with no human on the loop. Require a PRECEDING `approval` step (in
  // top-level spec order) for any money/destructive connector_action that WRITES.
  //
  // Risk is resolved by connectorRiskForCall(kind, step.inputs) — the SAME
  // kind+method floor the live dispatcher gate uses (connectors/risk.ts's
  // resolveRiskCategory delegates to it). So a pure READ on a money connector (a
  // passthrough step whose inputs.method/path is a read verb — `invoices.list`,
  // `*.get`, `*.retrieve`, `*.search`) downgrades to 'data' and needs no approval,
  // exactly as the dispatcher runs it ungated; only WRITES/spends (`invoices.create`,
  // `refunds.create`, …) keep the kind-default money/destructive risk and require
  // the approval gate. This keeps the compensating control where it belongs (the
  // ungated WorkflowRunner can move money only behind an explicit approval) while
  // no longer rejecting the natural read→branch→act workflow shape. Before this,
  // the lint over-gated reads by KIND only, so authors routed around it by hiding
  // the fan-out in one opaque agent_task (the C2 hazard).
  const topLevel = spec.steps as Array<{ kind: string; id: string; connector?: string; children?: unknown[][] }>;
  const stepHasMoneyDestructive = (s: { kind: string; connector?: string; inputs?: unknown; children?: unknown[][] }): string | null => {
    if (s.kind === 'connector_action' && s.connector) {
      const risk = connectorRiskForCall(s.connector, s.inputs);
      if (risk === 'money' || risk === 'destructive') return risk;
    }
    // A money/destructive action nested inside a parallel branch is just as ungated.
    if (s.kind === 'parallel' && Array.isArray(s.children)) {
      for (const branch of s.children) {
        for (const child of branch as Array<{ kind: string; connector?: string; inputs?: unknown; children?: unknown[][] }>) {
          const nested = stepHasMoneyDestructive(child);
          if (nested) return nested;
        }
      }
    }
    return null;
  };
  let approvalSeen = false;
  for (const step of topLevel) {
    const risk = stepHasMoneyDestructive(step);
    if (risk && !approvalSeen) {
      errors.push(
        `connector_action step "${step.id}" is ${risk}-risk and has no preceding approval step — a money/destructive workflow action must be gated by an explicit \`approval\` step upstream`,
      );
    }
    // Mark AFTER the money-check so the approval must come strictly BEFORE the step.
    if (step.kind === 'approval') approvalSeen = true;
  }

  return errors;
}

// ── Repository write-input shapes (W9 — moved here so the domain repo interface
//    can reference them without importing the infrastructure impl) ──────────────

export interface CreateWorkflowInput {
  workspaceId: string;
  spec: WorkflowSpec;
  authorKind: 'agent' | 'human';
  authorId: string;
  /** Governance gate (migration 194): when true the write is auto-promoted live
   *  (approved_version moves to the new version) — the author holds workflows.write
   *  (oracle/admin) or it's a human-direct write. When false (a propose-only agent)
   *  the new version lands as PENDING: current_version bumps but approved_version +
   *  the live trigger config stay put, so the prior approved spec keeps running
   *  until a human promotes it via the card.workflow_diff Approve. */
  approved: boolean;
}

export interface CreateRunInput {
  workspaceId: string;
  workflowId: string;
  version: number;
  triggerSource: string;
  triggerPayload?: unknown;
  inputs?: Record<string, unknown>;
  /** At-most-once-per-external-event key (webhook delivery id / event envelope
   *  id). When set, createRun INSERTs workflow_run_idem as the lock; a duplicate
   *  delivery maps to the SAME run instead of creating a second one. */
  idemKey?: string;
  /** next-UX P2 (goal spine) — the goal this run serves (workflow_run.goal_id, mig 207).
   *  Threaded from the trigger context (agent turn / replay's original run); the runner's
   *  board_task steps inherit it onto their tasks. NULL = goal-unattributed. */
  goalId?: string | null;
}

/** Result of createRun. `deduped` is true when an `idemKey` collided with an
 *  earlier delivery — the returned run is the EXISTING one and the caller MUST
 *  NOT re-publish it to the dispatch queue (it's already in flight). */
export interface CreateRunResult {
  run: WorkflowRunRow;
  deduped: boolean;
}
