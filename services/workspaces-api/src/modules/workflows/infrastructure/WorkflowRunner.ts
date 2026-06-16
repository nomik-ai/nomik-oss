// 🟡 INFRASTRUCTURE LAYER — WS-WORKFLOWS Phase 1 runner.
//
// Standard-runtime workflow executor. Sibling to AutomationRunner — same
// shape (NATS-aware, dev-safe start, scoped DB writes) but the unit of work
// is a multi-step run instead of a single matched rule.
//
// What this file does:
//   - Start a workflow run from a (workflow_id, version, inputs, trigger)
//     tuple — persists a workflow_run row, then drives the DAG.
//   - Walk the step graph: evaluate `when` guards, materialize inputs via
//     ${...} interpolation, dispatch to the 5 Phase-1 step handlers, persist
//     a workflow_step_run row on each transition, publish observability
//     events on t.<ws>.workflows.<runId>.step.<stepId>.{started,completed,
//     failed,gated}.
//   - Apply on_error policy (fail | continue | retry | gate) + per-step
//     retry budget with exponential backoff.
//   - Enforce workflow-level cost_budget (mid-run abort with budget_exceeded).
//   - Resume any orphaned runs on startup (status = 'running' from a prior
//     process incarnation) — best-effort: re-runs from the last completed
//     step. Connector handlers MUST be idempotent for full-strength replay;
//     the Idempotency-Key middleware lands in WS-API Phase 7.
//
// What this file does NOT do (Phase 2a or later):
//   - agent_task, branch, parallel, sub_workflow, emit_event handlers (2a)
//   - HTTP API (2b) — but createAndStartRun() is the entry point that the
//     2b controller will call after validating capability + workspace ctx.
//   - Temporal dispatch — D-WF-2 reserves the field; throws NotImplemented.
//
// Step handlers and their concerns:
//   connector_action   In-process dispatch via the SHARED dispatchConnectorAction
//                      (no MCP hop) keyed on the workspace's active binding for the
//                      connector kind. Runs WITHOUT a gate: the runner is a
//                      pre-authored, versioned artifact, so money actions are gated
//                      by explicit `approval` steps (WS-WORKFLOWS §D-WF), not the
//                      Action Gate. Still gets OAuth refresh, authMode, refineInput,
//                      last_used_at, and the audit row from the shared path.
//   board_task         Writes directly to AGENT_TASKS JetStream KV with
//                      workflowRunId/workflowStepId set on the Task body
//                      (D-WF-7 bridge). If wait_for_done, subscribes to
//                      t.<ws>.agents.board.task.updated and resolves when
//                      the matching back-ref hits state=done|blocked.
//   approval           Writes to AGENT_APPROVALS KV and polls (5s) for
//                      status transition to approved|denied. Phase 6 will
//                      replace polling with a published resolve event.
//   wait               kind=duration → setTimeout; kind=event → NATS
//                      subscribe with timeout; kind=condition → poll
//                      evaluateBool(expression, ctx) every poll_every.
//   transform          Pure JSONata evaluate via expression.ts. No I/O.

import { randomUUID } from 'node:crypto';
import {
  AckPolicy,
  RetentionPolicy,
  StorageType,
  StringCodec,
  headers as natsHeaders,
  type Consumer,
  type ConsumerMessages,
  type KV,
  type NatsConnection,
  type Subscription,
} from 'nats';
import type { Logger } from 'winston';
import Ajv from 'ajv';
import { jsPublishWithTrace, currentTraceHeaders, withNatsTrace, withSuperuserClient, type Database } from '@nomik/platform';
import { getConnector } from '../../connectors/registry';
import { dispatchConnectorAction } from '../../connectors/actionDispatcher';
import { ConnectionResolver } from '../../connectors/ConnectionResolver';
import type { ConnectorKind } from '../../connectors/types';
import type { EventsBus, EventsBusPool } from '../../connectors/EventsBusPool';
import type { SearchKnowledgeUseCase } from '../../knowledge/application/SearchKnowledgeUseCase';
import type { WriteKnowledgeUseCase } from '../../knowledge/application/WriteKnowledgeUseCase';
import type { ConnectorRepository } from '../../connectors/domain/ConnectorRepository';
import { ActionApprovalRepository } from '../../approvals/ActionApprovalRepository';
import type { ApprovalNotifier } from '../../approvals/ApprovalNotifier';
import type { WorkflowRepository } from '../domain/WorkflowRepository';
import { evaluate, evaluateBool, interpolateDeep, type ExpressionContext } from '../domain/expression';
import {
  parseSpec,
  type RunStatus,
  type WorkflowRunRow,
  type WorkflowSpec,
} from '../domain/types';

const sc = StringCodec();

// ── Bucket / subject constants ──────────────────────────────────────────────

const TASKS_BUCKET = 'AGENT_TASKS';

// Gap #7 (closed 2026-05-25): durable JetStream dispatch queue. Every new
// run is published here BEFORE the inline executor fires. A pull consumer
// reads each message + awaits the run to terminal status + acks; un-acked
// messages are redelivered on broker reconnect OR on runner-process restart,
// which is the entire crash-recovery story.
//
// WORKFLOW-RUNNER-NATS-ISOLATION (2026-05-27): the stream + consumer live
// INSIDE each workspace's own NATS account (one per tenant — WS-ISO PR4 P3),
// driven over that account's authenticated connection from the shared
// EventsBusPool. The dispatch subject is the CONCRETE per-workspace
// `t.<wsId>.workflows.runs.pending` — NO cross-tenant `t.*` wildcard. The
// stream name is reused per account (unique within each account namespace).
const DISPATCH_STREAM = 'WORKFLOW_DISPATCH';
const DISPATCH_CONSUMER = 'workflow-runner';
const DISPATCH_MAX_ACK_PENDING = 50;       // concurrent runs in flight per workspace
const DISPATCH_MAX_AGE_NS = 7 * 24 * 60 * 60 * 1_000_000_000;  // 7d
const DISPATCH_NAK_DELAY_MS = 5_000;       // transient failure → re-deliver in 5s

const wsKey = (workspaceId: string, id: string): string => `${workspaceId}.${id}`;

function dispatchSubject(workspaceId: string): string {
  return `t.${workspaceId}.workflows.runs.pending`;
}

function boardUpdatedSubject(workspaceId: string): string {
  return `t.${workspaceId}.agents.board.task.updated`;
}

function stepEventSubject(workspaceId: string, runId: string, stepId: string, event: string): string {
  return `t.${workspaceId}.workflows.${runId}.step.${stepId}.${event}`;
}

function runCompletedSubject(workspaceId: string, runId: string): string {
  return `t.${workspaceId}.workflows.${runId}.completed`;
}

/** Tenant-isolation guard for USER-AUTHORED workflow subjects (emit_event /
 *  wait kind=event). The per-workspace bus user is scoped to `t.<wsId>.>`, so a
 *  subject outside that namespace is refused by the broker — surface a clear
 *  step error here instead of a silent publish drop / confusing wait timeout. */
function assertWorkspaceSubject(subject: string, workspaceId: string, stepKind: string): void {
  if (!subject.startsWith(`t.${workspaceId}.`)) {
    throw new Error(
      `${stepKind} subject must be within the workspace namespace (t.${workspaceId}.…); got "${subject}". ` +
      'Cross-tenant / global subjects are denied by tenant isolation.',
    );
  }
}

// ── Defaults ────────────────────────────────────────────────────────────────

// Node's setTimeout silently clamps any delay > 2^31-1 ms (~24.85d) to 1ms
// and fires IMMEDIATELY. The duration grammar accepts `30d`; parseDuration
// caps on the way out so a `wait: '30d'` step blocks for ~24.85 days
// instead of flash-firing. (Phase 6 polish: chained re-schedule for true
// multi-month waits. v1 is "long enough for refund flows".) Declared here
// so HANDLER_TIMEOUT_DEFAULTS can reference it.
const SETTIMEOUT_MAX_MS = 2_147_483_000;

const DEFAULT_STEP_TIMEOUT_MS = 5 * 60 * 1000; // 5m — handler-specific overrides below
// All values clamped at SETTIMEOUT_MAX_MS (~24.85d). `wait`/`board_task`
// use the cap as a practical ceiling; longer durations need chained
// re-schedule (Phase 6) or Temporal (D-WF-2).
const HANDLER_TIMEOUT_DEFAULTS: Record<string, number> = {
  connector_action: 60_000,                    // most connector calls < 30s
  board_task: SETTIMEOUT_MAX_MS,               // ~24.85d — wait_for_done can be long
  approval: 24 * 60 * 60 * 1000,               // 24h
  wait: SETTIMEOUT_MAX_MS,                     // ~24.85d
  transform: 5_000,                            // pure compute
  knowledge_query: 30_000,                     // embedding + RRF retrieval
  knowledge_write: 60_000,                     // embedding (dual-write) + insert
  notify: 30_000,                              // in-process inbox insert; push/email fan out async
  // A child workflow blocks the parent step until it terminates, and a child can
  // legitimately contain a 24h approval / long wait. Without this entry the step
  // fell to DEFAULT_STEP_TIMEOUT_MS (5m) and FAILED any child that ran longer.
  sub_workflow: SETTIMEOUT_MAX_MS,             // ~24.85d — match the child's own ceiling
};
const APPROVAL_POLL_MS = 5_000;
const DEFAULT_RETRY_ATTEMPTS = 1;              // = no retry; spec.retry.attempts overrides
// Runaway guard: a `branch`/`goto` can route BACKWARD, which is intentional (a
// `wait` + branch-back poll loop is a valid pattern), so we can't statically
// reject cycles. But a goto cycle with NO suspend (e.g. transform→branch→transform)
// would loop forever in-process. Cap the number of step transitions PER EXECUTION
// — generous enough that no real workflow (incl. in-process poll loops) hits it,
// low enough that a tight cycle is killed in well under a second. Durable waits
// suspend + resume into a FRESH execution, so legitimate long polls reset this.
const MAX_STEP_TRANSITIONS = 10_000;
// Durable-wait threshold (gap F): a `wait: {duration}` longer than this SUSPENDS
// the run (status='waiting' + wake_at; the scheduler re-dispatches when due) so it
// survives a restart + doesn't block the dispatch consumer past its ack_wait.
// Shorter waits sleep in-process (cheap, no redelivery risk). Below the 5m
// dispatch ack_wait so an in-process short wait never triggers redelivery.
const DURABLE_WAIT_THRESHOLD_MS = 60_000;

// Validates agent_task replies against their declared output_schema (JSON Schema).
// strict:false tolerates the loose schemas agents emit; allErrors gives a full,
// re-promptable error list. Ajv caches compiled validators by schema identity.
const outputSchemaValidator = new Ajv({ allErrors: true, strict: false });

/** Validate an agent_task reply against its JSON-Schema `output_schema`. Returns
 *  null when valid, else a compact, re-promptable error string (instancePath +
 *  message per failure). Pure + exported so the output-schema validation (gap E)
 *  is unit-testable without driving a full agent round-trip. */
export function validateAgentReplySchema(schema: Record<string, unknown>, value: unknown): string | null {
  if (outputSchemaValidator.validate(schema, value)) return null;
  const errs = (outputSchemaValidator.errors ?? [])
    .map((e) => `${e.instancePath || '(root)'} ${e.message ?? 'invalid'}`)
    .join('; ');
  return errs || 'validation failed';
}

/** Build the agent_task prompt-message envelope published to the routed agent's inbox. Pure + exported
 *  so the GOAL-ATTRIBUTION invariant (S10) is unit-testable without a full agent round-trip: when the
 *  run carries a goal, the agent's turn MUST carry it as `currentGoalId` (the worker reads
 *  `latest.currentGoalId` → asTools stamps every board task / approval / memory the routed agent creates
 *  with it). This is the bootstrap entry point that makes a goal's PLAN executable + fully goal-attributed
 *  by the fleet (CR-goal-aware-orchestration). Omitted entirely when the run has no goal (turn unchanged). */
export function buildAgentTaskMessage(p: {
  id: string; from: string; to: string; runId: string; stepId: string; body: string; ts: string; goalId?: string | null;
}): Record<string, unknown> {
  return {
    id: p.id, from: p.from, to: p.to,
    threadId: `workflow.${p.runId}.${p.stepId}`, content: p.body, timestamp: p.ts,
    ...(p.goalId ? { currentGoalId: p.goalId } : {}),
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Choose where a run resumes. PREFER the persisted cursor when it names a known
 *  step that hasn't completed — that's the exact step a durable wait parked on, a
 *  gate stopped at, or a crash interrupted, and it respects branch/goto routing
 *  (a branch may SKIP steps that precede the resume point in spec order). Fall
 *  back to "first step with no success step_run" for a fresh run (no cursor) or a
 *  stale cursor (crash between a step completing and the next step's status write).
 *  Pure + exported so resume correctness is unit-testable without a broker. */
export function pickResumeStepId(
  cursor: string | null | undefined,
  orderedStepIds: readonly string[],
  completed: ReadonlySet<string>,
): string | undefined {
  if (cursor && orderedStepIds.includes(cursor) && !completed.has(cursor)) return cursor;
  return orderedStepIds.find((id) => !completed.has(id));
}

function parseDuration(s: string): number {
  const m = s.match(/^([1-9]\d*)(ms|s|m|h|d)$/);
  if (!m) throw new Error(`invalid duration: ${s}`);
  const n = Number(m[1]);
  let ms: number;
  switch (m[2]) {
    case 'ms': ms = n; break;
    case 's':  ms = n * 1_000; break;
    case 'm':  ms = n * 60_000; break;
    case 'h':  ms = n * 3_600_000; break;
    case 'd':  ms = n * 86_400_000; break;
    default:   ms = n;
  }
  return Math.min(ms, SETTIMEOUT_MAX_MS);
}

function genTaskId(): string {
  return `t-${randomUUID()}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Race a function against a timeout, propagating cancellation INTO the
 *  function via AbortSignal (Gap #8 — closed 2026-05-25). The signal lets
 *  inner subscriptions release resources immediately on timeout instead
 *  of leaking until process exit. Pre-Gap-#8 the inner code kept running
 *  after Promise.race rejected (JS Promises don't cancel) — this preserves
 *  the race-and-throw semantics while wiring real cancellation through. */
function withTimeoutAbortable<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  onTimeoutMsg: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(onTimeoutMsg)), ms);
  // Chain a run-level cancel (cancelRun → requestCancel) into this step's signal,
  // so an in-flight handler — and any parallel children fanned out from it — abort
  // promptly instead of running to their own timeout. The step's own timeout still
  // fires independently.
  const onParentAbort = (): void => ctrl.abort(parentSignal?.reason ?? new Error('run cancelled'));
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  return Promise.resolve()
    .then(() => fn(ctrl.signal))
    .finally(() => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    });
}

/** Abortable sleep. setTimeout that resolves on either ms elapsed OR
 *  signal abort, with PROPER listener cleanup on either branch (the naïve
 *  signal.addEventListener('abort', ...) pattern leaks listeners under
 *  while-loops). */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// ── Runner ──────────────────────────────────────────────────────────────────

export interface WorkflowRunnerOptions {
  /** Shared per-workspace NATS connection pool — one authenticated connection
   *  per tenant account (WS-ISO PR4 P3). REQUIRED: the runner owns no
   *  connections of its own. It registers as an EventsBusPool observer and
   *  runs one WORKFLOW_DISPATCH pump per workspace on that workspace's bus,
   *  publishing run dispatch + observability events on the same bus so all
   *  traffic stays inside the tenant account boundary. */
  eventsBusPool: EventsBusPool;
  /** Override approval poll interval — tests crank to ~50ms. */
  approvalPollMs?: number;
  /** Cap on step transitions PER EXECUTION (runaway branch/goto-cycle guard).
   *  Defaults to MAX_STEP_TRANSITIONS; tests set a low value to trip it fast. */
  maxStepTransitions?: number;
  /** Knowledge module use cases — injected so knowledge_query/knowledge_write
   *  steps reach the knowledge base IN-PROCESS (no MCP hop), symmetric with the
   *  connector path. Optional: when absent (unit tests / no knowledge wiring)
   *  those step kinds fail with a clear, loud error instead of silently no-oping. */
  knowledgeSearch?: SearchKnowledgeUseCase;
  knowledgeWrite?: WriteKnowledgeUseCase;
  /** NDB-0 (final drain) — announces a workflow-step approval's `pending` transition so
   *  the operator badge/queue light up live. Optional: absent (unit tests) the PG row is
   *  still the durable truth and the queue's poll surfaces it. */
  approvalNotifier?: ApprovalNotifier;
  /** OPERATOR-NOTIFY — the `notify` step calls this to push an out-of-band notice to
   *  the workspace's operator(s) (inbox + push/email per their prefs), IN-PROCESS via
   *  the notification engine. The Container wires it to buildAgentNotice → ingestEvent.
   *  Optional: absent (unit tests) the `notify` step fails loud instead of silently
   *  no-oping. Shape mirrors notifications' AgentNoticeInput (kept inline so the
   *  workflows module doesn't import the notifications module). */
  emitNotice?: (input: {
    workspaceId: string;
    actorId: string;
    actorType?: 'agent' | 'system';
    message: string;
    priority?: 'low' | 'normal' | 'high';
    deepLink?: string;
    fromDisplayName?: string;
  }) => Promise<void>;
}

/** Thrown when a run dispatch / resume targets a workspace whose NATS bus is
 *  not attached — the workspace has no minted account seed, the pool hasn't
 *  enumerated it yet, or the broker rejected its account. Carries the
 *  workspaceId + the real underlying cause so callers surface the true reason
 *  (auth / limit / unreachable) instead of a hardcoded "NATS unreachable"
 *  guess (WORKFLOW-RUNNER-NATS-ISOLATION §8 — error honesty). */
export class WorkflowRunnerDetachedError extends Error {
  constructor(
    readonly workspaceId: string,
    readonly reason?: unknown,
  ) {
    const detail = reason instanceof Error ? reason.message : reason != null ? String(reason) : undefined;
    super(
      `workflow runner: no NATS bus attached for workspace ${workspaceId}` +
        (detail ? ` (${detail})` : ' (workspace not provisioned, or broker rejected its account)'),
    );
    this.name = 'WorkflowRunnerDetachedError';
  }
}

/** Thrown when an agent_task selector ({role|squad|skill}) matches no eligible
 *  agent. Surfaced as the step error so the run fails FAST + LOUD with a clear
 *  message, instead of the old behavior (a raw selector string → a literal inbox
 *  with no subscriber → a silent 5-minute timeout). */
export class AgentSelectorUnresolved extends Error {
  constructor(detail: string) {
    super(`agent_task: ${detail}`);
    this.name = 'AgentSelectorUnresolved';
  }
}

interface StepResult {
  /** Output addressable as ${steps.<id>.output} in downstream expressions. */
  output?: unknown;
  /** Step-kind-specific outcome marker (e.g. 'elapsed' for wait-duration). */
  outcome?: string;
  /** Approval decision (approved | denied | timed_out). */
  decision?: string;
  /** Payload (e.g. event body for wait-event). */
  payload?: unknown;
  /** USD cents to add to the run cost ledger (per-handler accounting). */
  costUsdCents?: number;
  /** Branch override — when set, the run loop jumps to this step id next
   *  instead of the natural next-in-sequence. Used by `branch` (always),
   *  rare elsewhere. */
  goto?: string;
  /** Durable suspend (long wait, gap F): a wait handler returns this to park the
   *  run until the given time. executeRun persists status='waiting' + wake_at and
   *  returns (acks the dispatch); the scheduler re-dispatches when wake_at passes.
   *  No success step_run is recorded — the wait step re-runs on resume + completes. */
  suspendUntil?: Date;
}

/** One durable WORKFLOW_DISPATCH pump per attached workspace account. The
 *  connection (`bus`) is owned by the EventsBusPool, not the runner. */
interface PerWorkspacePump {
  workspaceId: string;
  bus: EventsBus;
  consumer: Consumer | null;
  messages: ConsumerMessages | null;
  cancelled: boolean;
}

export class WorkflowRunner {
  private readonly pool: EventsBusPool;
  private running = false;
  private readonly activeRuns = new Set<string>();
  /** Per-run AbortController for runs executing in THIS process, so cancelRun
   *  can abort an in-flight step (and its parallel children) promptly. Cleared
   *  when executeRun settles. Cross-process / not-running cancels still work via
   *  the PG status='cancelled' write + the markStepRunning CAS at the next step. */
  private readonly runAborters = new Map<string, AbortController>();
  /** One dispatch pump per attached workspace, keyed by workspaceId. */
  private readonly pumps = new Map<string, PerWorkspacePump>();
  /** Unsubscribe handle from EventsBusPool.onAttach — released in stop(). */
  private detachObserver: (() => void) | null = null;
  /** Unsubscribe handle from EventsBusPool.onDetach — cancels a reaped
   *  workspace's dispatch pump so it stops re-pulling a dead conn. */
  private poolDetachUnsub: (() => void) | null = null;

  constructor(
    private readonly db: Database,
    private readonly workflowRepo: WorkflowRepository,
    private readonly connectorRepo: ConnectorRepository,
    private readonly logger: Logger,
    private readonly opts: WorkflowRunnerOptions,
  ) {
    this.pool = opts.eventsBusPool;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    // Register the hot-add observer FIRST, then enumerate already-attached
    // workspaces. A workspace attaching in the gap fires the observer; the
    // pumps-map guard dedupes the overlap. Workspaces already attached before
    // registration won't re-fire onAttach, so enumeration is what catches them.
    this.detachObserver = this.pool.onAttach(async (workspaceId, bus) => {
      if (!this.running) return;
      if (this.pumps.has(workspaceId)) return;
      await this.addWorkspacePump(workspaceId, bus);
    });
    // Reap: cancel a detached/self-evicted workspace's dispatch pump, else
    // pumpDispatchQueue retries the dead conn on an exponential backoff forever.
    this.poolDetachUnsub = this.pool.onDetach((workspaceId) => this.removeWorkspacePump(workspaceId));
    for (const [workspaceId, bus] of this.pool.entries()) {
      if (this.pumps.has(workspaceId)) continue;
      await this.addWorkspacePump(workspaceId, bus);
    }
    this.logger.info?.('workflow runner started (pool mode)', {
      stream: DISPATCH_STREAM, consumer: DISPATCH_CONSUMER, workspaces: this.pumps.size,
    });
  }

  /** Attach a single per-workspace dispatch pump. Called by start()'s
   *  enumeration AND the onAttach observer — both guard on the pumps map so
   *  this is idempotent. A per-workspace failure (bad account / JetStream
   *  unavailable) is logged, not thrown: one tenant's bad bus must not abort
   *  the rest of the fleet. */
  private async addWorkspacePump(workspaceId: string, bus: EventsBus): Promise<void> {
    try {
      await this.ensureDispatchInfrastructure(bus, workspaceId);
      const consumer = await bus.js.consumers.get(DISPATCH_STREAM, DISPATCH_CONSUMER);
      const pump: PerWorkspacePump = { workspaceId, bus, consumer, messages: null, cancelled: false };
      this.pumps.set(workspaceId, pump);
      void this.pumpDispatchQueue(pump);
    } catch (err) {
      this.logger.warn?.('workflow runner: failed to attach workspace pump', {
        workspaceId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Reaped-workspace teardown — symmetric to addWorkspacePump. Cancels the
   *  workspace's dispatch pump so pumpDispatchQueue exits its loop. No-op when
   *  no pump exists (never attached, or already reaped). */
  private removeWorkspacePump(workspaceId: string): void {
    const pump = this.pumps.get(workspaceId);
    if (!pump) return;
    pump.cancelled = true;
    if (pump.messages) {
      try { pump.messages.stop(); } catch { /* tolerate already-stopped */ }
    }
    this.pumps.delete(workspaceId);
  }

  /** WS-stream seam — resolve the NatsConnection backing a workspace's account
   *  so the workspaces-api WebSocket upgrade handler can subscribe to
   *  t.<ws>.workflows.<runId>.{step.>,completed} without opening a second
   *  broker connection per upgrade. Returns null when that workspace has no
   *  attached pump (never provisioned, or broker rejected its account). */
  getNatsConnectionForWorkspace(workspaceId: string): NatsConnection | null {
    return this.pumps.get(workspaceId)?.bus.nc ?? null;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.detachObserver) {
      this.detachObserver();
      this.detachObserver = null;
    }
    if (this.poolDetachUnsub) {
      this.poolDetachUnsub();
      this.poolDetachUnsub = null;
    }
    // Cancel each pump's iterator. The underlying connections belong to the
    // EventsBusPool (shared with automation/connectors) — the pool drains
    // them on its own stop(), not us.
    for (const pump of this.pumps.values()) {
      pump.cancelled = true;
      if (pump.messages) {
        try { pump.messages.stop(); } catch { /* tolerate already-stopped */ }
      }
    }
    this.pumps.clear();
  }

  /** Idempotent: stream + consumer creation tolerates "already exists". Bound
   *  to the per-workspace account bus — the stream lives INSIDE that account
   *  with a CONCRETE, non-wildcard subject (t.<wsId>.workflows.runs.pending).
   *  Workqueue retention so a successfully-acked message is removed; redelivery
   *  on nak / runner crash gives crash recovery for free. */
  private async ensureDispatchInfrastructure(bus: EventsBus, workspaceId: string): Promise<void> {
    const jsm = await bus.nc.jetstreamManager();
    const subject = dispatchSubject(workspaceId);
    await jsm.streams.add({
      name: DISPATCH_STREAM,
      subjects: [subject],
      retention: RetentionPolicy.Workqueue,
      max_age: DISPATCH_MAX_AGE_NS,
      storage: StorageType.File,
    }).catch(async () => {
      // Already exists — re-assert subject + retention defensively in case the
      // existing one drifted (e.g. an orphaned wildcard stream from before the
      // per-tenant cutover).
      await jsm.streams.update(DISPATCH_STREAM, {
        subjects: [subject],
        max_age: DISPATCH_MAX_AGE_NS,
      }).catch(() => undefined);
    });
    // Durable pull consumer. AckPolicy.Explicit so we ack on terminal status
    // (success / failed / cancelled / etc.) — not at delivery.
    await jsm.consumers.add(DISPATCH_STREAM, {
      durable_name: DISPATCH_CONSUMER,
      ack_policy: AckPolicy.Explicit,
      max_ack_pending: DISPATCH_MAX_ACK_PENDING,
      // SOTA Phase 3 (2026-05-30): workflows can hold long-running pending
      // state (24h waits are normal per WorkflowRunner.ts:419-424), so
      // ack_wait is deliberately generous (5 min) — the run's own re-pull
      // resumes on resume. NO max_deliver: workflow re-pull on restart is
      // intentional, not a poison signal, and the runner's own state
      // machine cancels truly-broken runs.
      ack_wait: 5 * 60 * 1_000_000_000,
    }).catch(() => undefined);
  }

  /** Pull loop — reads dispatch messages, awaits each run to terminal
   *  status, acks. Survives:
   *    - runner restart  : un-acked messages re-delivered by JetStream
   *    - broker hiccup   : outer while reconnects consume() on iterator
   *                        close (Bug A — pre-fix, a single disconnect
   *                        killed dispatch forever)
   *    - 'gated' runs    : nak(GATED_REDELIVERY_MS) so the consumer
   *                        retries periodically; if the approval has
   *                        landed by then, resumeRun proceeds; otherwise
   *                        another wait cycle (Bug B — pre-fix, gated
   *                        runs were acked and stranded with no
   *                        external resume path)
   *
   *  Architectural limit (H): each in-flight run holds 1 of
   *  DISPATCH_MAX_ACK_PENDING (50) ack slots until it terminates. 50
   *  concurrent 24h-wait runs saturates the consumer. Long-wait flows
   *  should bias toward small step_timeouts + branched continuation
   *  rather than monolithic 24h `wait` steps. True scalable scheduling
   *  needs callback-style wakeups (Phase 7+ / Temporal). */
  private async pumpDispatchQueue(pump: PerWorkspacePump): Promise<void> {
    let reconnectBackoffMs = 250;
    while (this.running && !pump.cancelled) {
      if (!pump.consumer) {
        // Connection died — try to re-establish stream + consumer on this
        // workspace's bus.
        try {
          await this.ensureDispatchInfrastructure(pump.bus, pump.workspaceId);
          pump.consumer = await pump.bus.js.consumers.get(DISPATCH_STREAM, DISPATCH_CONSUMER);
          reconnectBackoffMs = 250;
        } catch (err) {
          this.logger.warn?.('workflow runner: dispatch reconnect failed', {
            workspaceId: pump.workspaceId, error: (err as Error).message, retryMs: reconnectBackoffMs,
          });
          await new Promise((r) => setTimeout(r, reconnectBackoffMs));
          reconnectBackoffMs = Math.min(reconnectBackoffMs * 2, 30_000);
          continue;
        }
      }
      try {
        pump.messages = await pump.consumer.consume({ max_messages: DISPATCH_MAX_ACK_PENDING });
      } catch (err) {
        this.logger.warn?.('workflow runner: dispatch consume failed; will retry', {
          workspaceId: pump.workspaceId, error: (err as Error).message,
        });
        pump.consumer = null;
        await new Promise((r) => setTimeout(r, reconnectBackoffMs));
        reconnectBackoffMs = Math.min(reconnectBackoffMs * 2, 30_000);
        continue;
      }
      // Iterator end (broker disconnect, drain, etc.) drops us out; outer
      // while re-enters and reconnects. Successful flow stays in the inner
      // for-await indefinitely.
      try {
        for await (const msg of pump.messages) {
          if (!this.running || pump.cancelled) { try { msg.nak(); } catch { /* shutting down */ } break; }
          // Process CONCURRENTLY — do NOT await per message. Awaiting here serializes
          // runs and DEADLOCKS sub_workflow: a parent run blocks the pump while polling
          // for its child, but the child's dispatch message can't be delivered until the
          // parent returns. processDispatchMessage acks/naks its own message; concurrency
          // is bounded by the consumer's max_ack_pending (the server withholds delivery
          // past N un-acked) — the "concurrent runs in flight per workspace" the consumer
          // is configured for. D-OBS-21 — the trace still wraps each run's startup span.
          void withNatsTrace(msg, 'nats.handle.workflow_dispatch', async () => {
            await this.processDispatchMessage(msg, pump.bus, pump.workspaceId);
          }).catch((err) => {
            this.logger.warn?.('workflow runner: dispatch handler threw', { error: (err as Error).message });
          });
        }
      } catch (err) {
        this.logger.warn?.('workflow runner: dispatch iterator broke; reconnecting', {
          workspaceId: pump.workspaceId, error: (err as Error).message,
        });
      }
      pump.messages = null;
      pump.consumer = null;
    }
  }

  private async processDispatchMessage(
    msg: import('nats').JsMsg,
    bus: EventsBus,
    pumpWorkspaceId: string,
  ): Promise<void> {
    let workspaceId = '';
    let runId = '';
    try {
      const body = JSON.parse(sc.decode(msg.data)) as { workspaceId?: string; runId?: string };
      workspaceId = body.workspaceId ?? '';
      runId = body.runId ?? '';
      if (!workspaceId || !runId) {
        this.logger.warn?.('workflow runner: malformed dispatch message; terminating', { subject: msg.subject });
        msg.term();
        return;
      }
    } catch (err) {
      this.logger.warn?.('workflow runner: dispatch parse failed; terminating', { error: (err as Error).message });
      msg.term();
      return;
    }
    // Defense-in-depth: the body's workspaceId MUST match the account this
    // pump is bound to. Per-account isolation makes a cross-tenant message
    // physically impossible to arrive here, but if one ever did we refuse to
    // execute it against the wrong account's bus.
    if (workspaceId !== pumpWorkspaceId) {
      this.logger.error?.('workflow runner: dispatch workspace mismatch; terminating', {
        pumpWorkspaceId, bodyWorkspaceId: workspaceId, runId,
      });
      msg.term();
      return;
    }
    try {
      const ackable = await this.resumeRun(workspaceId, runId, bus);
      // Bug B re-fix (replaces f4ee496's nak-on-gated which created an
      // infinite redelivery storm + starved ack slots). Gated runs are
      // ack'd here — the run is genuinely BLOCKED on human intervention
      // and nothing the runner can do auto-recovers it. The explicit
      // resumeAfterGate(workspaceId, runId) method below (exposed via
      // POST /v1/workspaces/:ws/workflow-runs/:runId/resume + MCP tool
      // workflow_run_resume) is the resume path: it transitions
      // gated→pending and re-publishes to the dispatch queue. From the
      // consumer's perspective, that's a fresh message it pumps the
      // normal way.
      if (ackable) {
        msg.ack();
      }
      // else: the run is already executing in THIS process (a redelivery fired
      // because the run outlived ack_wait). Leave the message UN-ACKED — the
      // active execution acks when it finishes; JetStream redelivers at ack_wait
      // in the meantime. Acking now would forfeit crash-recovery for the rest of
      // a long-blocking run (approval / board_task / sub_workflow).
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn?.('workflow runner: dispatch execution failed; nak for redelivery', {
        workspaceId, runId, error: message,
      });
      try { msg.nak(DISPATCH_NAK_DELAY_MS); } catch { /* consumer closed */ }
    }
  }

  // ── Public entry points ────────────────────────────────────────────────

  /** Start a new run. Persists the run row + publishes to the durable
   *  dispatch queue (Gap #7 — JetStream WORKFLOW_DISPATCH stream). Returns
   *  immediately with runId + status='pending'. The pull consumer in
   *  pumpDispatchQueue picks it up + executes; un-acked messages survive
   *  runner restart, which is the entire crash-recovery story.
   *
   *  Backward compat: callers see the same {runId, status} shape as before.
   *  The behavioral difference is invisible to callers — they poll
   *  getRun() (or subscribe to the WS stream) for terminal status either
   *  way; the in-process Promise has just been replaced with a durable
   *  message. */
  async createAndStartRun(input: {
    workspaceId: string;
    workflowId: string;
    inputs?: Record<string, unknown>;
    triggerSource: string;
    triggerPayload?: unknown;
    /** At-most-once key for event-driven triggers (webhook delivery id / event
     *  envelope id). A duplicate delivery returns the existing run + skips the
     *  dispatch publish. Omitted for manual / scheduled / sub-workflow runs. */
    idemKey?: string;
    /** next-UX P2 (goal spine) — the goal this run serves, from the trigger context (an agent
     *  turn's worker-injected goal, or a replay's original run). board_task steps inherit it. */
    goalId?: string | null;
  }): Promise<{ runId: string; status: RunStatus }> {
    // Resolve the workspace's bus BEFORE persisting a run row, so a detached
    // workspace fails fast with the honest error instead of orphaning a
    // 'pending' row that nothing will ever dispatch.
    const bus = await this.pool.getBus(input.workspaceId);
    if (!bus) throw new WorkflowRunnerDetachedError(input.workspaceId);
    const workflow = await this.workflowRepo.getById(input.workspaceId, input.workflowId);
    if (!workflow) throw new Error(`workflow not found: ${input.workflowId}`);
    // long_running now RUNS: a `wait: {duration}` longer than DURABLE_WAIT_THRESHOLD_MS
    // suspends the run durably (status='waiting' + wake_at; scheduler re-dispatches)
    // so multi-day waits survive a restart (gap F, duration path). condition/event
    // waits still run in-process (their restart-durability is a documented follow-on).

    // Governance gate (migration 194): EVERY run path (manual, schedule, webhook,
    // internal, sub_workflow, replay) flows through here, so pinning the APPROVED
    // version — never the latest authored current_version — is the single chokepoint
    // that stops an unapproved, propose-only agent's revision from executing. A
    // workflow with no approved version yet (approved_version IS NULL) cannot run
    // until a human promotes it via the card.workflow_diff Approve.
    const version = workflow.approvedVersion;
    if (version == null) {
      throw new Error(
        `workflow ${input.workflowId} has no approved version — it must be approved before it can run`,
      );
    }
    const versionRow = await this.workflowRepo.getVersion(input.workspaceId, input.workflowId, version);
    if (!versionRow) throw new Error(`workflow version not found: ${input.workflowId}@${version}`);
    // Validate spec parses BEFORE dispatch so a malformed row doesn't sit
    // in the queue thrashing the consumer.
    parseSpec(versionRow.spec);

    const { run, deduped } = await this.workflowRepo.createRun({
      workspaceId: input.workspaceId,
      workflowId: input.workflowId,
      version,
      triggerSource: input.triggerSource,
      triggerPayload: input.triggerPayload,
      inputs: input.inputs ?? {},
      idemKey: input.idemKey,
      goalId: input.goalId ?? null,
    });

    // Publish to the workspace's own dispatch queue — JetStream durability
    // covers crash recovery; the message stays inside the tenant account.
    // On an idempotency hit (duplicate external delivery) the run is the one the
    // FIRST delivery already created + dispatched — re-publishing would make the
    // consumer execute it twice, so we return it without a second publish.
    if (!deduped) {
      try {
        await jsPublishWithTrace(bus.js,
          dispatchSubject(input.workspaceId),
          sc.encode(JSON.stringify({ workspaceId: input.workspaceId, runId: run.id })),
        );
      } catch (err) {
        // The run row is committed but the dispatch message never enqueued — it
        // would otherwise sit 'pending' forever (no message → no redelivery). Fail
        // it LOUD so the caller/operator sees it instead of a silent stuck run.
        const message = err instanceof Error ? err.message : String(err);
        await this.workflowRepo.setRunStatus(input.workspaceId, run.id, 'failed', {
          error: { message: `dispatch publish failed: ${message}` },
        }).catch(() => undefined);
        // Release the idem claim so a redelivery of the SAME external event can
        // re-create + re-dispatch. Without this, the committed idem row dedups
        // every retry against this never-executed run and the event is lost.
        if (input.idemKey) {
          await this.workflowRepo.deleteIdem(input.workspaceId, input.idemKey).catch(() => undefined);
        }
        throw err;
      }
    }

    return { runId: run.id, status: run.status };
  }

  /** Resume a run that exists in PG with status 'pending' / 'running' /
   *  'gated'. Called by the dispatch consumer. Awaits terminal status — the
   *  caller needs this for ack semantics.
   *
   *  Returns whether the dispatch message is SAFE TO ACK:
   *   - true  → executed to terminal/parked, or the run was already terminal.
   *   - false → the run is ALREADY in-flight in THIS process (a redelivery while
   *             the original execution holds it). The caller must LEAVE the
   *             message un-acked so the in-flight execution's own ack clears it;
   *             acking here would drop crash-recovery for a run that outlives
   *             ack_wait (approval / board_task wait_for_done / sub_workflow). */
  async resumeRun(workspaceId: string, runId: string, bus: EventsBus): Promise<boolean> {
    if (this.activeRuns.has(runId)) return false;
    const run = await this.workflowRepo.getRun(workspaceId, runId);
    if (!run) throw new Error(`run not found: ${runId}`);
    if (run.status !== 'pending' && run.status !== 'running' && run.status !== 'gated') return true;
    const versionRow = await this.workflowRepo.getVersion(workspaceId, run.workflowId, run.version);
    if (!versionRow) throw new Error(`run's pinned version is missing: ${run.workflowId}@${run.version}`);
    const spec = parseSpec(versionRow.spec);
    await this.executeRun(run, spec, bus);
    return true;
  }

  /** Explicit resume of a gated run. Transitions status back to 'pending'
   *  and republishes to the dispatch queue — the next pump iteration
   *  picks it up + executeRun re-enters from the last completed step.
   *  Called from the HTTP resume route + the workflow_run_resume MCP tool.
   *
   *  Idempotent: a non-gated run is a no-op (returns false) so callers
   *  can safely poke without coordination.
   *
   *  Returns true when the resume was issued, false when the run was
   *  in a state that didn't need (or couldn't accept) a resume. */
  async resumeAfterGate(workspaceId: string, runId: string): Promise<boolean> {
    const bus = await this.pool.getBus(workspaceId);
    if (!bus) throw new WorkflowRunnerDetachedError(workspaceId);
    // Atomic claim: flip 'gated'→'pending' only if still gated. Losing the claim
    // (already resumed by another caller/replica) → no-op, no double-dispatch.
    if (!(await this.workflowRepo.claimForResume(workspaceId, runId, 'gated'))) return false;
    await jsPublishWithTrace(bus.js,
      dispatchSubject(workspaceId),
      sc.encode(JSON.stringify({ workspaceId, runId })),
    );
    return true;
  }

  /** Durable-wait resume (gap F): re-dispatch a run parked on a long wait. Keeps
   *  wake_at set — runWait reads it to confirm the wait elapsed; executeRun clears
   *  it once the wait step completes. Flipping status→pending also removes the run
   *  from the next sweep's due set, so it can't be double-dispatched. */
  async resumeWaitingRun(workspaceId: string, runId: string): Promise<boolean> {
    const bus = await this.pool.getBus(workspaceId);
    if (!bus) throw new WorkflowRunnerDetachedError(workspaceId);
    // Atomic claim: flip 'waiting'→'pending' only if still waiting. Two replicas'
    // sweeps racing the same due run → exactly one wins, so the run is dispatched
    // ONCE (wake_at + current_step_id preserved for runWait's resume check).
    if (!(await this.workflowRepo.claimForResume(workspaceId, runId, 'waiting'))) return false;
    await jsPublishWithTrace(bus.js,
      dispatchSubject(workspaceId),
      sc.encode(JSON.stringify({ workspaceId, runId })),
    );
    return true;
  }

  /** Sweep + re-dispatch every due durable wait in a workspace. The
   *  WorkflowScheduler tick calls this (it owns superuser workspace discovery).
   *  Best-effort per run — one failure doesn't stop the others. */
  async resumeDueWaits(workspaceId: string): Promise<number> {
    const due = await this.workflowRepo.listDueWaits(workspaceId);
    let resumed = 0;
    for (const run of due) {
      try { if (await this.resumeWaitingRun(workspaceId, run.id)) resumed++; }
      catch (err) {
        this.logger.warn?.('workflow runner: resume due wait failed', {
          workspaceId, runId: run.id, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return resumed;
  }

  // ── Core execution loop ────────────────────────────────────────────────

  private async executeRun(run: WorkflowRunRow, spec: WorkflowSpec, bus: EventsBus): Promise<void> {
    if (this.activeRuns.has(run.id)) return;
    this.activeRuns.add(run.id);
    const workspaceId = run.workspaceId;
    const runAbort = new AbortController();
    this.runAborters.set(run.id, runAbort);

    try {
      await this.workflowRepo.setRunStatus(workspaceId, run.id, 'running', {
        currentStepId: run.currentStepId ?? (spec.steps[0] as { id: string }).id,
      });

      const ctx: ExpressionContext = {
        inputs: { ...spec.inputs, ...(run.inputs as Record<string, unknown>) },
        steps: {},
        run: { id: run.id, workflow_id: run.workflowId, version: run.version },
        ws: workspaceId,
      };

      // Hydrate ctx.steps from any prior step_runs (crash-recovery replay).
      const priorSteps = await this.workflowRepo.listStepRuns(workspaceId, run.id);
      for (const sr of priorSteps) {
        if (sr.status === 'success') {
          const out = sr.output as Record<string, unknown> | null | undefined;
          ctx.steps[sr.stepId] = {
            output: out,
            outcome: out && typeof out === 'object' && 'outcome' in out ? String(out.outcome) : undefined,
          };
        }
      }

      const stepsById = new Map(spec.steps.map((s) => [(s as { id: string }).id, s]));
      // Resume position — see pickResumeStepId: prefer the persisted cursor (the
      // step a durable wait parked on / a gate stopped at / a crash interrupted,
      // which respects branch routing); fall back to "first not-completed in spec
      // order" for a fresh run or a stale cursor.
      let currentStepId: string | undefined = pickResumeStepId(
        run.currentStepId,
        spec.steps.map((s) => (s as { id: string }).id),
        new Set(Object.keys(ctx.steps)),
      );

      let runningCostCents = run.costUsdCents;

      // Saga state: completed steps that declared a `compensate` action, in
      // execution order. An on_error:'rollback' replays these in REVERSE.
      const compensations: Array<{ stepId: string; compensate: { connector: string; action: string; inputs?: Record<string, unknown> } }> = [];

      let stepTransitions = 0;
      while (currentStepId) {
        // Runaway guard — an unterminated branch/goto cycle would loop forever
        // in-process. Fail loud at the cap instead (per execution; durable waits
        // resume into a fresh execution, so legitimate poll loops never trip it).
        const maxTransitions = this.opts.maxStepTransitions ?? MAX_STEP_TRANSITIONS;
        if (++stepTransitions > maxTransitions) {
          await this.workflowRepo.setRunStatus(workspaceId, run.id, 'failed', {
            error: { step_id: currentStepId, message: `step transition limit (${maxTransitions}) exceeded — likely an unterminated branch/goto cycle` },
          });
          this.publish(bus, runCompletedSubject(workspaceId, run.id), {
            status: 'failed', totalCostUsdCents: runningCostCents, ts: nowIso(),
          });
          return;
        }
        const step = stepsById.get(currentStepId);
        if (!step) {
          throw new Error(`unknown step id: ${currentStepId}`);
        }
        const stepBase = step as {
          id: string;
          kind: string;
          when?: string;
          on_error?: 'fail' | 'continue' | 'retry' | 'gate' | 'rollback';
          retry?: { attempts: number; backoff: 'exponential' | 'fixed' };
          timeout?: string;
          cost_budget_usd_cents?: number;
        };

        // Cooperative cancellation, race-free: atomically claim this step as
        // running ONLY if the run is still pending/running. A concurrent cancel
        // writes status='cancelled', so the CAS matches 0 rows → we stop. This is
        // a single statement (no read-then-write window where a cancel could be
        // clobbered), correct across replicas.
        if (!(await this.workflowRepo.markStepRunning(workspaceId, run.id, stepBase.id))) {
          const cur = await this.workflowRepo.getRun(workspaceId, run.id);
          this.publish(bus, runCompletedSubject(workspaceId, run.id), {
            status: cur?.status ?? 'cancelled', totalCostUsdCents: runningCostCents, ts: nowIso(),
          });
          return;
        }

        // when-guard. A guard's job is to GATE a (often side-effectful) step, so a
        // guard that throws (malformed JSONata / type error) FAILS CLOSED → skip the
        // step, never fire it on an evaluation error. This matches `branch` (a
        // throwing case is "not taken") and is the safe default for a money-moving
        // connector_action. (A guard that merely references a not-yet-run step yields
        // `undefined` → falsy → skip, with no throw.)
        if (stepBase.when) {
          let skip = false;
          try { skip = !(await evaluateBool(stepBase.when, ctx)); }
          catch (err) {
            skip = true;
            this.logger.warn?.('workflow runner: when-guard threw, failing closed (skipping step)', {
              runId: run.id, stepId: stepBase.id, error: (err as Error).message,
            });
          }
          if (skip) {
            await this.workflowRepo.insertStepRun({
              workspaceId, runId: run.id, stepId: stepBase.id, attempt: 1,
              kind: stepBase.kind, status: 'skipped', completedAt: new Date(),
            });
            this.publish(bus, stepEventSubject(workspaceId, run.id, stepBase.id, 'completed'), {
              skipped: true, ts: nowIso(),
            });
            currentStepId = this.nextStepId(spec, stepBase.id);
            continue;
          }
        }

        // Retry budget.
        const maxAttempts = stepBase.retry?.attempts ?? DEFAULT_RETRY_ATTEMPTS;
        const backoff = stepBase.retry?.backoff ?? 'exponential';
        let attempt = 0;
        let lastErr: Error | null = null;
        let result: StepResult | null = null;

        while (attempt < maxAttempts) {
          attempt += 1;
          const startedAt = new Date();
          this.publish(bus, stepEventSubject(workspaceId, run.id, stepBase.id, 'started'), {
            kind: stepBase.kind, attempt, ts: startedAt.toISOString(),
          });

          try {
            const timeoutMs = stepBase.timeout
              ? parseDuration(stepBase.timeout)
              : (HANDLER_TIMEOUT_DEFAULTS[stepBase.kind] ?? DEFAULT_STEP_TIMEOUT_MS);

            result = await withTimeoutAbortable(
              (signal) => this.dispatchStep(stepBase as never, ctx, run, workspaceId, bus, signal),
              timeoutMs,
              `step ${stepBase.id} timed out after ${stepBase.timeout ?? `${timeoutMs}ms`}`,
              runAbort.signal,
            );

            // Durable suspend (gap F): a long wait parks the run rather than
            // completing — persist status='waiting' + wake_at, ack the dispatch
            // (return), and let the scheduler re-dispatch when due. No success
            // step_run is written: the wait step re-runs on resume + completes.
            if (result.suspendUntil) {
              await this.workflowRepo.setRunStatus(workspaceId, run.id, 'waiting', {
                currentStepId: stepBase.id,
                wakeAt: result.suspendUntil,
              });
              this.publish(bus, stepEventSubject(workspaceId, run.id, stepBase.id, 'gated'), {
                waiting: true, wakeAt: result.suspendUntil.toISOString(), ts: nowIso(),
              });
              return;
            }

            const completedAt = new Date();
            const cost = result.costUsdCents ?? 0;
            runningCostCents += cost;
            await this.workflowRepo.insertStepRun({
              workspaceId, runId: run.id, stepId: stepBase.id, attempt,
              kind: stepBase.kind, status: 'success',
              output: result.output ?? null,
              completedAt, costUsdCents: cost,
            });
            if (cost > 0) await this.workflowRepo.addRunCost(workspaceId, run.id, cost);
            this.publish(bus, stepEventSubject(workspaceId, run.id, stepBase.id, 'completed'), {
              output: result.output, durationMs: completedAt.getTime() - startedAt.getTime(),
              costUsdCents: cost, ts: completedAt.toISOString(),
            });

            ctx.steps[stepBase.id] = {
              output: result.output,
              outcome: result.outcome,
              decision: result.decision,
              payload: result.payload,
            };
            // Record this step's compensation for a potential downstream rollback.
            const comp = (stepBase as { compensate?: { connector: string; action: string; inputs?: Record<string, unknown> } }).compensate;
            if (comp) compensations.push({ stepId: stepBase.id, compensate: comp });
            // A resumed durable wait just completed — clear the parked wake_at so
            // a later wait step in the same run starts fresh (not pre-elapsed).
            if (stepBase.kind === 'wait' && run.wakeAt) {
              run.wakeAt = null;
              await this.workflowRepo.setRunStatus(workspaceId, run.id, 'running', { wakeAt: null });
            }
            lastErr = null;
            break;
          } catch (err) {
            // Run cancelled mid-step (cancelRun aborted us): it already wrote
            // status='cancelled'. Stop cleanly — don't record a failure, retry, or
            // overwrite the status. (A plain step timeout aborts the step's own
            // signal, NOT runAbort, so this only fires on a real cancel.)
            if (runAbort.signal.aborted) {
              this.publish(bus, runCompletedSubject(workspaceId, run.id), {
                status: 'cancelled', totalCostUsdCents: runningCostCents, ts: nowIso(),
              });
              return;
            }
            lastErr = err instanceof Error ? err : new Error(String(err));
            const completedAt = new Date();
            await this.workflowRepo.insertStepRun({
              workspaceId, runId: run.id, stepId: stepBase.id, attempt,
              kind: stepBase.kind, status: 'failed',
              error: { message: lastErr.message, stack: lastErr.stack },
              completedAt,
            });
            this.publish(bus, stepEventSubject(workspaceId, run.id, stepBase.id, 'failed'), {
              error: lastErr.message, attempt, willRetry: attempt < maxAttempts,
              ts: completedAt.toISOString(),
            });

            if (attempt < maxAttempts) {
              const delay = backoff === 'exponential' ? Math.min(60_000, 500 * 2 ** (attempt - 1)) : 1_000;
              await new Promise((r) => setTimeout(r, delay));
            }
          }
        }

        if (lastErr && !result) {
          // Apply on_error policy.
          const policy = stepBase.on_error ?? 'fail';
          if (policy === 'continue') {
            ctx.steps[stepBase.id] = { error: { message: lastErr.message } };
            currentStepId = this.nextStepId(spec, stepBase.id);
            continue;
          }
          if (policy === 'gate') {
            await this.workflowRepo.setRunStatus(workspaceId, run.id, 'gated', {
              error: { step_id: stepBase.id, message: lastErr.message },
            });
            return;
          }
          if (policy === 'rollback') {
            // Saga: run completed steps' compensations in reverse, then fail.
            await this.runCompensations(compensations, ctx, run, workspaceId, bus);
            await this.workflowRepo.setRunStatus(workspaceId, run.id, 'failed', {
              error: { step_id: stepBase.id, message: `${lastErr.message} (rolled back ${compensations.length} step(s))` },
            });
            this.publish(bus, runCompletedSubject(workspaceId, run.id), {
              status: 'failed', totalCostUsdCents: runningCostCents, rolledBack: compensations.length, ts: nowIso(),
            });
            return;
          }
          // 'fail' (default) | 'retry' (already exhausted)
          await this.workflowRepo.setRunStatus(workspaceId, run.id, 'failed', {
            error: { step_id: stepBase.id, message: lastErr.message },
          });
          this.publish(bus, runCompletedSubject(workspaceId, run.id), {
            status: 'failed', totalCostUsdCents: runningCostCents, ts: nowIso(),
          });
          return;
        }

        // Run-level cost budget enforcement.
        if (spec.cost_budget_usd_cents && runningCostCents > spec.cost_budget_usd_cents) {
          await this.workflowRepo.setRunStatus(workspaceId, run.id, 'budget_exceeded', {
            error: {
              step_id: stepBase.id,
              message: `cost budget exceeded: ${runningCostCents} > ${spec.cost_budget_usd_cents} (cents)`,
            },
          });
          this.publish(bus, runCompletedSubject(workspaceId, run.id), {
            status: 'budget_exceeded', totalCostUsdCents: runningCostCents, ts: nowIso(),
          });
          return;
        }

        // Per-step cost ceiling (composes with run-level above).
        if (stepBase.cost_budget_usd_cents && (result?.costUsdCents ?? 0) > stepBase.cost_budget_usd_cents) {
          await this.workflowRepo.setRunStatus(workspaceId, run.id, 'budget_exceeded', {
            error: {
              step_id: stepBase.id,
              message: `step cost ceiling exceeded: ${result?.costUsdCents} > ${stepBase.cost_budget_usd_cents} (cents)`,
            },
          });
          // Emit the terminal event (matches the run-level budget + fail paths) so
          // live-run subscribers see the run finish instead of hanging.
          this.publish(bus, runCompletedSubject(workspaceId, run.id), {
            status: 'budget_exceeded', totalCostUsdCents: runningCostCents, ts: nowIso(),
          });
          return;
        }

        // Cancelled while this step ran. Most step kinds throw on abort (caught
        // above), but a kind that RESOLVES on abort would otherwise advance —
        // and on the LAST step reach the success write below, overwriting the
        // 'cancelled' cancelRun persisted. Stop cleanly here, kind-agnostic.
        if (runAbort.signal.aborted) {
          this.publish(bus, runCompletedSubject(workspaceId, run.id), {
            status: 'cancelled', totalCostUsdCents: runningCostCents, ts: nowIso(),
          });
          return;
        }

        currentStepId = result?.goto ?? this.nextStepId(spec, stepBase.id);
      }

      // Evaluate top-level outputs.
      let outputs: Record<string, unknown> | undefined;
      if (spec.outputs) {
        outputs = {};
        for (const [k, expr] of Object.entries(spec.outputs)) {
          try { outputs[k] = await evaluate(expr, ctx); }
          catch (err) {
            this.logger.warn?.('workflow runner: output evaluation failed', {
              runId: run.id, key: k, error: (err as Error).message,
            });
          }
        }
      }

      await this.workflowRepo.setRunStatus(workspaceId, run.id, 'success', { outputs });
      this.publish(bus, runCompletedSubject(workspaceId, run.id), {
        status: 'success', outputs, totalCostUsdCents: runningCostCents, ts: nowIso(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error?.('workflow runner: executeRun threw', { runId: run.id, error: message });
      await this.workflowRepo.setRunStatus(workspaceId, run.id, 'failed', {
        error: { message },
      });
    } finally {
      this.activeRuns.delete(run.id);
      this.runAborters.delete(run.id);
    }
  }

  /** In-process cooperative cancel — abort the in-flight step (and its parallel
   *  children) of a run executing in THIS process. cancelRun also writes
   *  status='cancelled' in PG, so a run that is not currently running here (a
   *  parked 'waiting' run, or one on another replica) is still cancelled: the
   *  markStepRunning CAS / claimForResume refuse to (re)start it. Returns whether
   *  an in-flight run was actually signalled. */
  requestCancel(runId: string): boolean {
    const ac = this.runAborters.get(runId);
    if (!ac) return false;
    ac.abort(new Error('run cancelled'));
    return true;
  }

  private nextStepId(spec: WorkflowSpec, currentId: string): string | undefined {
    const steps = spec.steps as Array<{ id: string }>;
    const idx = steps.findIndex((s) => s.id === currentId);
    if (idx === -1 || idx === steps.length - 1) return undefined;
    return steps[idx + 1].id;
  }

  // ── Step dispatch ──────────────────────────────────────────────────────

  private async dispatchStep(
    step: { id: string; kind: string; [k: string]: unknown },
    ctx: ExpressionContext,
    run: WorkflowRunRow,
    workspaceId: string,
    bus: EventsBus,
    signal: AbortSignal,
  ): Promise<StepResult> {
    // Discriminator narrowing for the 10 step kinds. Each cast pins the
    // payload to the handler's expected shape — the Zod schemas at spec
    // parse-time guarantee the runtime values match (StepBaseSchema + each
    // kind-specific extension; see types.ts). Signal propagates from
    // withTimeoutAbortable so subscriptions release immediately on abort.
    switch (step.kind) {
      case 'connector_action': return this.runConnectorAction(step as never, ctx, workspaceId, signal);
      case 'board_task':       return this.runBoardTask(step as never, ctx, run, workspaceId, bus, signal);
      case 'approval':         return this.runApproval(step as never, ctx, run, workspaceId, bus, signal);
      case 'wait':             return this.runWait(step as never, ctx, bus, signal, run);
      case 'transform':        return this.runTransform(step as never, ctx);
      case 'agent_task':       return this.runAgentTask(step as never, ctx, run, workspaceId, bus, signal);
      case 'branch':           return this.runBranch(step as never, ctx);
      case 'parallel':         return this.runParallel(step as never, ctx, run, workspaceId, bus, signal);
      case 'sub_workflow':     return this.runSubWorkflow(step as never, ctx, workspaceId, signal);
      case 'knowledge_query':  return this.runKnowledgeQuery(step as never, ctx, workspaceId, signal);
      case 'knowledge_write':  return this.runKnowledgeWrite(step as never, ctx, workspaceId, signal);
      case 'emit_event':       return this.runEmitEvent(step as never, ctx, bus);
      case 'notify':           return this.runNotify(step as never, ctx, workspaceId, signal);
      default:
        throw new Error(`unknown step kind: ${step.kind}`);
    }
  }

  // ── Handler: connector_action ──────────────────────────────────────────
  //
  // Abort handling (limit I — partially closed): the step now refuses to FIRE a
  // connector call once the step's AbortSignal has tripped (an already-timed-out
  // step won't issue a money-moving provider call). The remaining gap is in-FLIGHT
  // cancellation — each connector's action.handler is a provider-SDK call whose
  // abort surface is the SDK's own per-request timeout, and we don't pipe the
  // AbortSignal into them. Net effect: a hung provider call (e.g. a Stripe API
  // request stuck on TCP) keeps running past the outer step timeout +
  // returns whenever the SDK gives up. Cost: a leaked event-loop task
  // (not a NATS subscription). Connector handlers should set their own
  // per-call timeouts (most do via fetch's signal + AbortSignal.timeout).
  // True per-call cancellation requires either (a) connector SDKs accept
  // AbortSignal or (b) Phase 7 Idempotency-Key middleware re-issues
  // safely. Either path is a separate workstream.

  // ── Handler: knowledge_query / knowledge_write ─────────────────────────
  //
  // In-process calls to the knowledge module's application use cases (no MCP/HTTP
  // hop) — symmetric with connector_action. The runner runs AS the workspace, so
  // reads see workspace+fleet canon and writes carry no human principal (NULL).

  private async runKnowledgeQuery(
    step: { query: string; k?: number; type?: string; scope?: 'private' | 'shared' } & Record<string, unknown>,
    ctx: ExpressionContext,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<StepResult> {
    const search = this.opts.knowledgeSearch;
    if (!search) throw new Error('knowledge_query: knowledge module not wired into the runner');
    if (signal.aborted) throw new Error('knowledge_query aborted (step timed out)');
    const query = String(await this.interpolateString(step.query, ctx));
    const hits = await search.execute(workspaceId, {
      query,
      k: step.k,
      type: step.type as never,
      scope: step.scope,
    });
    return { output: { hits, count: hits.length }, outcome: 'queried' };
  }

  private async runKnowledgeWrite(
    step: { knowledge_type: string; body: string; title?: string; tags?: string[]; scope?: 'agent' | 'workspace' | 'fleet' } & Record<string, unknown>,
    ctx: ExpressionContext,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<StepResult> {
    const write = this.opts.knowledgeWrite;
    if (!write) throw new Error('knowledge_write: knowledge module not wired into the runner');
    if (signal.aborted) throw new Error('knowledge_write aborted (step timed out)');
    const body = String(await this.interpolateString(step.body, ctx));
    const title = step.title ? String(await this.interpolateString(step.title, ctx)) : undefined;
    // Automation write — no human principal (the column is a nullable FK).
    const item = await write.execute(workspaceId, null, {
      type: step.knowledge_type as never,
      body,
      title,
      tags: step.tags,
      scope: step.scope,
    });
    return { output: { id: item.id, type: item.type, title: item.title }, outcome: 'written' };
  }

  /** Saga compensation — run each completed step's `compensate` connector_action
   *  in REVERSE order, best-effort: a compensation failure is logged and the next
   *  still runs (rollback never throws). Emits the step's completed/failed event
   *  tagged `compensated` so the run timeline shows the unwind. */
  private async runCompensations(
    compensations: Array<{ stepId: string; compensate: { connector: string; action: string; inputs?: Record<string, unknown> } }>,
    ctx: ExpressionContext,
    run: WorkflowRunRow,
    workspaceId: string,
    bus: EventsBus,
  ): Promise<void> {
    const ac = new AbortController(); // compensation isn't bound to the failed step's timeout
    for (let i = compensations.length - 1; i >= 0; i--) {
      const { stepId, compensate } = compensations[i];
      try {
        await this.runConnectorAction(compensate as never, ctx, workspaceId, ac.signal);
        this.publish(bus, stepEventSubject(workspaceId, run.id, stepId, 'completed'), { compensated: true, ts: nowIso() });
      } catch (err) {
        this.logger.warn?.('workflow runner: compensation failed', {
          runId: run.id, stepId, error: err instanceof Error ? err.message : String(err),
        });
        this.publish(bus, stepEventSubject(workspaceId, run.id, stepId, 'failed'), {
          compensated: false, error: err instanceof Error ? err.message : String(err), ts: nowIso(),
        });
      }
    }
  }

  private async runConnectorAction(
    step: { connector: string; action: string; inputs?: Record<string, unknown> } & Record<string, unknown>,
    ctx: ExpressionContext,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<StepResult> {
    // Don't fire a (possibly money-moving) provider call for an already-timed-out
    // step — the in-flight-cancellation gap above only applies once dispatched.
    if (signal.aborted) throw new Error('connector_action aborted before dispatch (step timed out)');
    if (!getConnector(step.connector as never)) throw new Error(`unknown connector kind: ${step.connector}`);

    // Materialize inputs (interpolate ${...} references) before dispatch.
    const inputs = await interpolateDeep(step.inputs ?? {}, ctx);

    // Route through the SHARED connector dispatcher — WITHOUT a gate. The runner is
    // a pre-authored, versioned artifact (like the automation broker): authors gate
    // money actions with explicit `approval` steps per WS-WORKFLOWS §D-WF, so the
    // Action Gate / mandate layer is deliberately skipped here. But going through
    // dispatchConnectorAction (vs the prior hand-rolled decrypt+invoke) gains what
    // the inline path silently dropped: OAuth access-token REFRESH (expired tokens
    // were failing mid-workflow), the handler's `authMode`, per-method refineInput
    // validation, last_used_at, and an audit row. Must run inside a workspace-scoped
    // context (the dispatcher's binding lookup is RLS-scoped).
    return await this.db.runInWorkspace({ workspaceId }, async () => {
      // Resolve the binding through the SINGLE scope rule (ConnectionResolver), NOT a
      // raw "newest active" query. A workflow runs AUTONOMOUSLY (no human waker), so
      // actingPrincipalId = null ⇒ resolveByKind returns a WORKSPACE-SHARED binding
      // only, never a member's personal token (CONNECTOR-PRINCIPAL-BINDING §10 /
      // D-CPB-19 — the same B5 fix the automation broker uses). The prior raw
      // `ORDER BY created_at DESC LIMIT 1` was exactly the scope-bypass
      // findFirstActiveBinding this resolver exists to replace: it could pick a
      // member's PERSONAL binding (then dispatch fail-closed with the opaque
      // "binding belongs to a different principal") or skip a usable shared binding
      // that happened to be older.
      const resolved = await new ConnectionResolver(this.db).resolveByKind(
        workspaceId,
        step.connector as ConnectorKind,
        null, // autonomous → workspace-shared only (fail-closed)
      );
      if (!resolved.ok) {
        const detail = resolved.code === 'principal_binding_mismatch'
          ? `only a member's personal ${step.connector} connection exists — a workflow runs autonomously and can use only a workspace-shared connection`
          : `no active workspace-shared ${step.connector} binding`;
        throw new Error(
          `connector_action ${step.connector}.${step.action}: ${detail}. Connect a workspace-level ${step.connector} integration.`,
        );
      }
      const bindingId = resolved.binding.id;

      const result = await dispatchConnectorAction(
        { db: this.db, logger: this.logger },
        {
          workspaceId,
          bindingId,
          actionName: step.action,
          input: inputs,
          principalId: `workflow:${ctx.run.id}`,   // runner-synthetic principal; the audit row marks the source
          // no `gate` — see above
        },
      );
      if (!result.ok) {
        throw new Error(`connector_action ${step.connector}.${step.action} failed: ${result.message}`);
      }
      return { output: result.data };
    });
  }

  // ── Handler: board_task ────────────────────────────────────────────────

  private async runBoardTask(
    step: {
      id: string;
      title: string; details?: string; channel_id?: string;
      owners?: string[]; reviewers?: string[];
      priority?: 'low' | 'medium' | 'high';
      wait_for_done?: boolean;
      acceptance_criteria?: string[];
    } & Record<string, unknown>,
    ctx: ExpressionContext,
    run: WorkflowRunRow,
    workspaceId: string,
    bus: EventsBus,
    signal: AbortSignal,
  ): Promise<StepResult> {
    const taskId = genTaskId();
    const title = String(await this.interpolateString(step.title, ctx));
    const details = step.details ? String(await this.interpolateString(step.details, ctx)) : '';
    const channelId = step.channel_id ? String(await this.interpolateString(step.channel_id, ctx)) : 'global';
    const stepId = step.id;

    const task = {
      id: taskId,
      title,
      details,
      acceptanceCriteria: step.acceptance_criteria ?? [],
      channelId,
      owners: step.owners ?? [],
      reviewers: step.reviewers ?? [],
      state: (step.owners?.length ? 'claimed' : 'open') as 'open' | 'claimed',
      priority: step.priority ?? 'medium',
      artifacts: [],
      log: [
        {
          ts: nowIso(),
          by: `workflow:${run.id}`,
          event: 'created',
          note: `spawned by workflow ${run.workflowId} step ${stepId}`,
        },
      ],
      createdBy: `workflow:${run.id}`,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      // D-WF-7 back-refs — the bridge.
      workflowRunId: run.id,
      workflowStepId: stepId,
      // next-UX P2 (goal spine) — a goal-stamped run's tasks inherit the goal, so the board
      // read-model + goal rollups attribute them (the workflow leg of the producer chain).
      ...(run.goalId ? { goalId: run.goalId } : {}),
    };

    const kv = await this.openKv(bus, TASKS_BUCKET);
    await kv.create(wsKey(workspaceId, taskId), sc.encode(JSON.stringify(task)));

    // Publish the board.task.updated event so the rest of the fleet (and
    // any other listeners) see the new task — mirrors mcp-agent-server's
    // publishTaskUpdated behavior on its own writes.
    await this.publishBoardTaskUpdated(bus, workspaceId, task, 'created');

    if (!step.wait_for_done) {
      return { output: { taskId }, outcome: 'posted' };
    }

    // Wait for state=done|blocked on the matching back-ref.
    const finalTask = await this.waitForTaskTermination(bus, workspaceId, run.id, stepId, taskId, signal);
    if (!finalTask) throw new Error(`board_task ${taskId}: subscription closed before terminal state`);
    return {
      output: {
        taskId,
        finalState: finalTask.state,
        artifacts: finalTask.artifacts ?? [],
      },
      outcome: finalTask.state === 'done' ? 'done' : 'blocked',
    };
  }

  private async waitForTaskTermination(
    bus: EventsBus,
    workspaceId: string, runId: string, stepId: string, taskId: string,
    signal: AbortSignal,
  ): Promise<{ state: string; artifacts?: string[] } | null> {
    // Best-effort pre-flight: re-check the KV synchronously in case the
    // task already resolved before we subscribed (race-safe).
    const kv = await this.openKv(bus, TASKS_BUCKET);
    const existing = await kv.get(wsKey(workspaceId, taskId));
    if (existing && existing.value) {
      const t = JSON.parse(sc.decode(existing.value)) as { state: string; artifacts?: string[] };
      if (t.state === 'done' || t.state === 'blocked') return { state: t.state, artifacts: t.artifacts };
    }
    return this.subscribeUntil<{ state: string; artifacts?: string[] }>(
      bus,
      boardUpdatedSubject(workspaceId),
      (data) => {
        const payload = JSON.parse(sc.decode(data)) as {
          taskId?: string; workflowRunId?: string; workflowStepId?: string;
          state?: string; task?: { state?: string; artifacts?: string[] };
        };
        if (payload.workflowRunId !== runId) return undefined;
        if (payload.workflowStepId !== stepId) return undefined;
        if (payload.taskId !== taskId) return undefined;
        if (payload.state === 'done' || payload.state === 'blocked') {
          return { state: payload.state, artifacts: payload.task?.artifacts ?? [] };
        }
        return undefined;
      },
      signal,
    );
  }

  // ── Handler: approval ──────────────────────────────────────────────────

  private async runApproval(
    step: { id: string; action: string; approver: Record<string, unknown>; on_timeout?: 'fail' | 'continue' | 'gate' } & Record<string, unknown>,
    ctx: ExpressionContext,
    run: WorkflowRunRow,
    workspaceId: string,
    bus: EventsBus,
    signal: AbortSignal,
  ): Promise<StepResult> {
    const action = String(await this.interpolateString(step.action, ctx));

    // NDB-0 (the FINAL drain leg) — the step's gate is BORN IN PG: workspace.action_approval
    // is the single system-of-record, so a workflow gate shows in the approvals UI + the
    // operator badge, resolves through the standard resolve surface (human route or an
    // agent's approval_resolve → peer-resolve rules), is goal-stamped (run.goalId → the goal
    // approvals rollup), and is swept by the expiry scheduler. The legacy AGENT_APPROVALS KV
    // write is retired — this was its last producer.
    //
    // Approver routing: a concrete user_id/agent_id becomes intendedApproverPrincipalId (the
    // named-approver-or-Oracle resolution authority, NDB-0); a squad/role selector stays
    // unrouted — any eligible approver resolves, exactly the legacy selector behavior. The
    // selector text rides the evidence preview so the card still SHOWS who was meant.
    const intendedApprover = step.approver.user_id
      ? String(step.approver.user_id)
      : step.approver.agent_id
        ? String(step.approver.agent_id)
        : undefined;
    const approverSelector = intendedApprover ? undefined : `${step.approver.squad ?? '*'}.${step.approver.role ?? '*'}`;

    const approvalsRepo = new ActionApprovalRepository(this.db);
    // Idempotency key = (run, step): a crash-redelivered dispatch that re-executes this step
    // dedups onto the SAME row (R21 partial-unique) — and when that row is already terminal,
    // the pre-flight below resolves instantly instead of stranding a duplicate card.
    const record = await this.db.runInWorkspace({ workspaceId }, () =>
      approvalsRepo.create({
        workspaceId,
        requesterId: `workflow:${run.id}`,
        action: { kind: 'adhoc', summary: action },
        riskCategory: 'outbound',
        gateLevel: 'approval',
        evidence: {
          summary: action,
          preview: { workflowId: run.workflowId, runId: run.id, stepId: step.id, ...(approverSelector ? { approver: approverSelector } : {}) },
        },
        // The row outlives any plausible step wait (the step's own timeout governs the run;
        // the sweeper expires an abandoned row afterward → the poll leg reads it as expired).
        expiresAt: new Date(Date.now() + SETTIMEOUT_MAX_MS).toISOString(),
        idempotencyKey: `wfstep-${run.id}-${step.id}`,
        backend: 'pg',
        ...(intendedApprover ? { intendedApproverPrincipalId: intendedApprover } : {}),
        goalId: run.goalId ?? undefined,
      }),
    );
    const approvalId = record.id;
    // Announce the pending row so the operator badge/queue light up live (only a freshly-
    // pending row; an idempotency-deduped terminal row must not re-broadcast 'pending').
    if (record.status === 'pending') void this.opts.approvalNotifier?.notifyRequested(record);

    this.publish(bus, stepEventSubject(workspaceId, run.id, step.id, 'gated'), { approvalId, ts: nowIso() });

    // APPROVAL-FLOW-REDESIGN v0.3.0 — race the canonical transition-event
    // path against a PG-poll fallback. Subject is
    // `t.<ws>.agents.approval.transition` (D-AP-10) — the SAME event
    // ApprovalNotifier publishes when the standard resolve surface settles a
    // PG row, so the runner needs no special wiring to hear its own gates.
    //
    // The PG poll remains as resilience: if the publish was lost (broker
    // outage during resolve, missed by the subscription window), the poll
    // still resolves on the next tick — and it reads the system-of-record
    // directly, so a sweeper-expired or requester-cancelled row also
    // unblocks the step (collapsed to 'denied' with the precise reason)
    // instead of waiting out the step timeout.
    const pollMs = this.opts.approvalPollMs ?? APPROVAL_POLL_MS;
    const collapse = (rec: { status: string; failureDetail?: string; cancelReason?: string; audit: Array<{ event: string; detail?: string }> }):
      { status: 'approved' | 'denied'; reason?: string } | null => {
      switch (rec.status) {
        case 'approved':
        case 'executed':
        case 'carrying-out':
          // Collapsed-decision result is the same — the workflow proceeds on
          // the resolve; downstream-execute is independent.
          return { status: 'approved' };
        case 'denied':
          return { status: 'denied', reason: rec.audit.find((e) => e.event === 'denied')?.detail };
        case 'failed':
          return { status: 'denied', reason: rec.failureDetail ?? rec.audit.find((e) => e.event === 'failed')?.detail };
        case 'expired':
          return { status: 'denied', reason: 'approval expired without a decision' };
        case 'cancelled':
          return { status: 'denied', reason: rec.cancelReason ?? 'approval cancelled by the requester' };
        default:
          return null; // still pending
      }
    };
    const checkPg = async (): Promise<{ status: 'approved' | 'denied'; reason?: string } | null> => {
      const cur = await this.db.runInWorkspace({ workspaceId }, () => approvalsRepo.getById(approvalId));
      return cur ? collapse(cur) : null; // a vanished row can't happen (rows are append-only); keep waiting
    };

    // Pre-flight: covers the race where the approval resolves BEFORE the
    // subscription opens — and the crash-redelivery dedup case (the idempotency
    // key returned an already-terminal row).
    const pre = collapse(record);
    if (pre) return { decision: pre.status, output: { approvalId, decision: pre.status, reason: pre.reason ?? null } };

    // The two resolution legs race. A local AbortController (chained to the step
    // signal) lets us ABORT THE LOSER in the finally — Promise.race leaves the
    // loser pending, and on a normal resolve the step signal never aborts, so the
    // losing subscribeUntil would otherwise keep its NATS subscription open for
    // the connection's life (one leaked sub per poll-resolved approval).
    const raceAc = new AbortController();
    const onStepAbort = (): void => raceAc.abort(signal.reason ?? new Error('aborted'));
    if (signal.aborted) raceAc.abort(signal.reason ?? new Error('aborted'));
    else signal.addEventListener('abort', onStepAbort, { once: true });
    try {
      const eventPromise = this.subscribeUntil<{ decision: 'approved' | 'denied'; reason?: string }>(
        bus,
        `t.${workspaceId}.agents.approval.transition`,
        (data) => {
          try {
            const payload = JSON.parse(sc.decode(data)) as { approvalId?: string; to?: string; reason?: string };
            if (payload.approvalId !== approvalId) return undefined;
            // Map canonical 8-state → workflow-step's 2-state decision.
            if (payload.to === 'approved' || payload.to === 'executed' || payload.to === 'carrying-out') {
              return { decision: 'approved', reason: payload.reason };
            }
            if (payload.to === 'denied' || payload.to === 'failed') {
              return { decision: 'denied', reason: payload.reason };
            }
            // NDB-0 — a sweeper-expired or requester-cancelled row also unblocks the step
            // promptly (no approval is coming; the run takes the deny branch with the reason).
            if (payload.to === 'expired') {
              return { decision: 'denied', reason: 'approval expired without a decision' };
            }
            if (payload.to === 'cancelled') {
              return { decision: 'denied', reason: payload.reason ?? 'approval cancelled by the requester' };
            }
            // Pending — not the workflow-step's resolve signal.
          } catch { /* malformed */ }
          return undefined;
        },
        raceAc.signal,
      );

      // F fix: abortableSleep manages listener lifecycle symmetrically —
      // pre-fix the inline pattern leaked one listener per while iteration.
      const pollPromise = (async (): Promise<{ decision: 'approved' | 'denied'; reason?: string } | null> => {
        while (!raceAc.signal.aborted) {
          await abortableSleep(pollMs, raceAc.signal);
          if (raceAc.signal.aborted) return null;
          const cur = await checkPg();
          if (cur) return { decision: cur.status, reason: cur.reason };
        }
        return null;
      })();

      const winner = await Promise.race([eventPromise, pollPromise]);
      if (!winner) {
        // Both legs returned null → subscription closed without a match.
        // This is the timeout / abort path; let the outer withTimeoutAbortable
        // surface the timeout error rather than swallow as 'denied'.
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
        }
        return { decision: 'denied', output: { approvalId, decision: 'denied' } };
      }
      return {
        decision: winner.decision,
        output: { approvalId, decision: winner.decision, reason: winner.reason ?? null },
      };
    } finally {
      signal.removeEventListener('abort', onStepAbort);
      raceAc.abort(); // cancel the losing leg → unsubscribe its NATS sub / stop its poll
    }
  }

  // ── Handler: wait ──────────────────────────────────────────────────────

  private async runWait(
    step: {
      until: {
        kind: 'duration' | 'condition' | 'event';
        value?: string;
        expression?: string;
        poll_every?: string;
        subject?: string;
        filter?: string;
      };
      on_timeout?: 'fail' | 'continue';
    } & Record<string, unknown>,
    ctx: ExpressionContext,
    bus: EventsBus,
    signal: AbortSignal,
    run: WorkflowRunRow,
  ): Promise<StepResult> {
    const until = step.until;
    if (until.kind === 'duration') {
      const ms = parseDuration(until.value ?? '0s');
      // Durable-wait resume (gap F): this run was parked on THIS wait step and
      // re-dispatched by the scheduler. wake_at is the proof the wait elapsed.
      if (run.wakeAt) {
        if (Date.now() >= run.wakeAt.getTime()) {
          return { outcome: 'elapsed', output: { elapsed_ms: ms, resumed: true } };
        }
        // Not yet due (defensive — the sweeper only wakes due runs). Re-park.
        return { outcome: 'suspended', suspendUntil: run.wakeAt };
      }
      // Long waits suspend durably (survive restart + don't hold the dispatch
      // consumer); short waits sleep in-process.
      if (ms > DURABLE_WAIT_THRESHOLD_MS) {
        return { outcome: 'suspended', suspendUntil: new Date(Date.now() + ms) };
      }
      // D fix: abortableSleep manages addEventListener/removeEventListener
      // symmetrically (the pre-fix inline pattern leaked one listener per
      // call on the success path).
      await abortableSleep(ms, signal);
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
      }
      return { outcome: 'elapsed', output: { elapsed_ms: ms } };
    }
    if (until.kind === 'condition') {
      const pollEvery = parseDuration(until.poll_every ?? '30s');
      // E fix: abortableSleep cleans up each iteration's listener (the
      // pre-fix inline addEventListener leaked one listener per loop
      // iteration; long-running condition waits accumulated thousands).
      while (!signal.aborted) {
        let met = false;
        try { met = await evaluateBool(until.expression ?? 'false', ctx); }
        catch (err) {
          this.logger.warn?.('workflow runner: wait condition threw', { error: (err as Error).message });
        }
        if (met) return { outcome: 'condition_met', output: { met: true } };
        await abortableSleep(pollEvery, signal);
      }
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'wait aborted'));
    }
    if (until.kind === 'event') {
      const subject = String(await this.interpolateString(until.subject ?? '', ctx));
      if (!subject) throw new Error('wait kind=event requires non-empty subject');
      // Tenant-isolation guard (see runEmitEvent): a non-namespaced subscribe
      // is refused by the scoped bus user — fail clearly instead of hanging
      // until the step times out with a confusing message.
      assertWorkspaceSubject(subject, ctx.ws, 'wait kind=event');
      // C fix: async predicate evaluates the filter expression in-place
      // without dropping any messages. The pre-fix recursive workaround
      // re-subscribed from scratch on filter-miss, dropping every event
      // that arrived during the filter eval. With async predicate, the
      // for-await consumes one message at a time and ONLY returns when
      // the filter matches — no lost messages, no recursion.
      const got = await this.subscribeUntil<{ payload: unknown }>(
        bus,
        subject,
        async (data) => {
          let payload: unknown;
          try { payload = JSON.parse(sc.decode(data)); }
          catch { payload = sc.decode(data); }
          if (!until.filter) return { payload };
          const matchCtx: ExpressionContext = { ...ctx, steps: { ...ctx.steps, __event: { output: payload } } };
          const ok = await evaluateBool(until.filter, matchCtx).catch(() => false);
          return ok ? { payload } : undefined;
        },
        signal,
      );
      if (!got) {
        throw signal.reason instanceof Error ? signal.reason :
          new Error(signal.aborted ? String(signal.reason) : 'event subscription closed before message arrived');
      }
      return { outcome: 'event_received', output: { payload: got.payload }, payload: got.payload };
    }
    throw new Error(`unknown wait kind: ${(until as { kind: string }).kind}`);
  }

  // ── Handler: transform ─────────────────────────────────────────────────

  private async runTransform(
    step: { expression: string } & Record<string, unknown>,
    ctx: ExpressionContext,
  ): Promise<StepResult> {
    const out = await evaluate(step.expression, ctx);
    return { output: out, outcome: 'computed' };
  }

  // ── Handler: branch ────────────────────────────────────────────────────

  private async runBranch(
    step: {
      cases: Array<{ when: string; goto: string }>;
      default: { goto: string };
    } & Record<string, unknown>,
    ctx: ExpressionContext,
  ): Promise<StepResult> {
    for (let i = 0; i < step.cases.length; i++) {
      const c = step.cases[i];
      let matched = false;
      try { matched = await evaluateBool(c.when, ctx); }
      catch (err) {
        this.logger.warn?.('workflow runner: branch case threw, treating as false', {
          caseIndex: i, error: (err as Error).message,
        });
      }
      if (matched) return { goto: c.goto, outcome: 'branched', output: { taken_branch: c.goto } };
    }
    return { goto: step.default.goto, outcome: 'default', output: { taken_branch: step.default.goto } };
  }

  // ── Handler: parallel ──────────────────────────────────────────────────

  private async runParallel(
    step: {
      strategy: 'all' | 'race' | 'any_n';
      n?: number;
      children: Array<Array<{ id: string; kind: string } & Record<string, unknown>>>;
    } & Record<string, unknown>,
    ctx: ExpressionContext,
    run: WorkflowRunRow,
    workspaceId: string,
    bus: EventsBus,
    signal: AbortSignal,
  ): Promise<StepResult> {
    // Each child is a Step[] mini-workflow run CONCURRENTLY. Each child gets its
    // OWN AbortController chained to the parent signal, so (a) a parent timeout
    // aborts every child, and (b) on race/any_n resolution we abort the LOSERS —
    // they stop immediately instead of running to their own timeout holding NATS
    // subscriptions + board/approval slots (closes limit J). Child outputs are
    // addressable via `${steps.<parallel_id>.output.results.<childIndex>.<childStepId>}`.
    const controllers = step.children.map(() => new AbortController());
    const onParentAbort = (): void => { for (const c of controllers) c.abort(); };
    if (signal.aborted) onParentAbort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
    const abortExcept = (keep: Set<number>): void => {
      controllers.forEach((c, i) => { if (!keep.has(i)) c.abort(); });
    };

    try {
      const childPromises = step.children.map(async (childSteps, idx) => {
        const childCtx: ExpressionContext = {
          ...ctx,
          steps: { ...ctx.steps },
        };
        const results: Record<string, unknown> = {};
        for (const childStep of childSteps) {
          const r = await this.dispatchStep(childStep, childCtx, run, workspaceId, bus, controllers[idx].signal);
          // A durable suspend (a long `wait`) inside a parallel child can't be
          // honored — the parent step has no per-child durable state to resume.
          // Fail LOUD instead of silently treating the wait as instant.
          if (r.suspendUntil) {
            throw new Error(`parallel: child step '${childStep.id}' tried to suspend (a long wait) — durable waits are not supported inside parallel children`);
          }
          results[childStep.id] = r.output ?? null;
          childCtx.steps[childStep.id] = {
            output: r.output,
            outcome: r.outcome,
            decision: r.decision,
            payload: r.payload,
          };
        }
        return { index: idx, results };
      });
      // Swallow post-abort rejections from losers/siblings so an aborted child
      // never surfaces as an unhandledRejection (race/any_n/all only await some).
      childPromises.forEach((p) => void p.catch(() => undefined));

      if (step.strategy === 'race') {
        // First child to SUCCEED wins (not first to settle): a fast FAILURE must
        // not kill the parallel — we keep waiting for a winner and only fail if
        // EVERY child fails. On a win, abort the losers so they don't run on
        // holding NATS subs / board+approval slots. (Plain Promise.race would
        // reject on a fast failure and leak the still-running siblings.)
        let winner: { index: number; results: Record<string, unknown> } | undefined;
        await new Promise<void>((resolve, reject) => {
          let failed = 0;
          childPromises.forEach((p) => {
            p.then((w) => { if (!winner) { winner = w; resolve(); } })
             .catch(() => { failed += 1; if (failed === childPromises.length) reject(new Error('parallel.race: all children failed')); });
          });
        });
        abortExcept(new Set([winner!.index]));
        return { output: { results: { [winner!.index]: winner!.results } }, outcome: 'race_won' };
      }
      if (step.strategy === 'any_n') {
        const n = step.n ?? 1;
        const winners: Array<{ index: number; results: Record<string, unknown> }> = [];
        await new Promise<void>((resolve, reject) => {
          let failed = 0;
          childPromises.forEach((p) => {
            p.then((w) => {
              winners.push(w);
              if (winners.length >= n) resolve();
            }).catch(() => {
              failed += 1;
              if (failed + winners.length === childPromises.length && winners.length < n) {
                reject(new Error(`parallel.any_n: only ${winners.length} of ${n} required children succeeded`));
              }
            });
          });
        });
        abortExcept(new Set(winners.map((w) => w.index)));
        const out: Record<number, Record<string, unknown>> = {};
        for (const w of winners) out[w.index] = w.results;
        return { output: { results: out }, outcome: `any_${winners.length}` };
      }
      // strategy === 'all' (default) — all must complete. If ANY child throws,
      // abort the still-running siblings before propagating (they'd otherwise run
      // to their own timeouts holding NATS subs / board+approval slots).
      try {
        const all = await Promise.all(childPromises);
        const out: Record<number, Record<string, unknown>> = {};
        for (const r of all) out[r.index] = r.results;
        return { output: { results: out }, outcome: 'all_completed' };
      } catch (err) {
        abortExcept(new Set());
        throw err;
      }
    } finally {
      signal.removeEventListener('abort', onParentAbort);
    }
  }

  // ── Handler: sub_workflow ──────────────────────────────────────────────
  //
  // The 200ms PG poll loop now honors the AbortSignal (checked each tick), so a
  // parent timeout cancels the waiter within ≤200ms instead of blocking for the
  // full child deadline. The child sub_workflow keeps running on its own dispatch
  // (it has its own crash-recovery + step timeouts) — we just stop WAITING on it.
  // Phase 6 polish: replace polling with a subscription to
  // t.<ws>.workflows.<runId>.completed for instant, zero-poll resolution.

  private async runSubWorkflow(
    step: {
      workflow_id: string;
      version: number;
      inputs?: Record<string, unknown>;
    } & Record<string, unknown>,
    ctx: ExpressionContext,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<StepResult> {
    const childInputs = (await interpolateDeep(step.inputs ?? {}, ctx)) as Record<string, unknown>;
    // Verify the pinned (workflow_id, version) exists in this workspace.
    const versionRow = await this.workflowRepo.getVersion(workspaceId, step.workflow_id, step.version);
    if (!versionRow) {
      throw new Error(`sub_workflow target missing: ${step.workflow_id}@${step.version}`);
    }
    const { runId } = await this.createAndStartRun({
      workspaceId,
      workflowId: step.workflow_id,
      inputs: childInputs,
      triggerSource: `sub_workflow:${ctx.run.id}`,
    });

    // Wait for terminal status. Poll PG — cheap enough for v1; Phase 6 swaps
    // for an event-driven path using the run-completed NATS subject. The outer
    // withTimeoutAbortable (HANDLER_TIMEOUT_DEFAULTS.sub_workflow) is the real
    // deadline + cancel path; this mirrors it so the loop can't outlive it.
    const deadline = Date.now() + (HANDLER_TIMEOUT_DEFAULTS.sub_workflow ?? DEFAULT_STEP_TIMEOUT_MS);
    while (Date.now() < deadline) {
      if (signal.aborted) throw new Error(`sub_workflow ${step.workflow_id}@${step.version} wait aborted (parent step timed out)`);
      const childRun = await this.workflowRepo.getRun(workspaceId, runId);
      if (childRun && childRun.status !== 'pending' && childRun.status !== 'running' && childRun.status !== 'gated') {
        if (childRun.status === 'success') {
          return {
            output: { run_id: runId, outputs: childRun.outputs ?? null },
            outcome: 'sub_completed',
            costUsdCents: childRun.costUsdCents,
          };
        }
        throw new Error(`sub_workflow ${step.workflow_id}@${step.version} terminated as ${childRun.status}`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`sub_workflow ${step.workflow_id}@${step.version} did not terminate in time`);
  }

  // ── Handler: emit_event ────────────────────────────────────────────────

  private async runEmitEvent(
    step: { subject: string; payload?: Record<string, unknown> } & Record<string, unknown>,
    ctx: ExpressionContext,
    bus: EventsBus,
  ): Promise<StepResult> {
    const subject = String(await this.interpolateString(step.subject, ctx));
    if (!subject) throw new Error('emit_event requires non-empty subject');
    // Tenant-isolation guard: the per-workspace bus user is scoped to
    // `t.<wsId>.>`, so a non-namespaced subject would be REFUSED by the broker
    // asynchronously (a silent publish drop). Fail the step LOUD + clear
    // instead — custom workflow events must live in the tenant namespace.
    assertWorkspaceSubject(subject, ctx.ws, 'emit_event');
    const payload = (await interpolateDeep(step.payload ?? {}, ctx)) as Record<string, unknown>;
    bus.nc.publish(subject, sc.encode(JSON.stringify(payload)), { headers: currentTraceHeaders(natsHeaders()) });
    return { output: { published_at: nowIso(), subject }, outcome: 'published' };
  }

  // ── Handler: notify ────────────────────────────────────────────────────
  //
  // Out-of-band notice to the workspace's operator(s): in-process call to the
  // notification engine (inbox + push/email per each operator's per-class pref +
  // quiet hours). Unlike emit_event (a raw NATS publish for downstream automations),
  // this is the deliberate "tell the human" step. The notice is attributed to the
  // workflow (actor 'system'); high priority breaks through quiet hours.
  private async runNotify(
    step: { message: string; priority?: 'low' | 'normal' | 'high'; deep_link?: string } & Record<string, unknown>,
    ctx: ExpressionContext,
    workspaceId: string,
    signal: AbortSignal,
  ): Promise<StepResult> {
    const emit = this.opts.emitNotice;
    if (!emit) throw new Error('notify: notification engine not wired into the runner');
    if (signal.aborted) throw new Error('notify aborted (step timed out)');
    const message = String(await this.interpolateString(step.message, ctx));
    const deepLink = step.deep_link ? String(await this.interpolateString(step.deep_link, ctx)) : undefined;
    await emit({
      workspaceId,
      actorId: 'workflow',
      actorType: 'system',
      message,
      priority: step.priority,
      deepLink,
      fromDisplayName: 'Workflow',
    });
    return { output: { notified_at: nowIso(), message }, outcome: 'notified' };
  }

  // ── Handler: agent_task ────────────────────────────────────────────────
  //
  // Dispatch model:
  //   1. Materialize the prompt + agent selector.
  //   2. Publish to the agent's NATS inbox (t.<ws>.agents.inbox.<agentId>)
  //      with from='workflow:<runId>' and a synthetic correlation address
  //      'workflow:<runId>:<stepId>' the agent should reply TO (via
  //      send_message). The runner subscribes to that synthetic inbox.
  //   3. Wait for a reply matching from=<agentId>. Parse against
  //      output_schema (JSON Schema → Zod). On parse failure, re-prompt up
  //      to max_reprompts times with the schema error inline.
  //   4. Return the parsed structured output as ${steps.<id>.output}.
  //
  // Selector resolution: resolveAgentSelector maps {id|skill|role|squad} to a
  // concrete agent UUID (prefers online agents via the AGENT_REGISTRY KV) and
  // throws AgentSelectorUnresolved when nothing eligible matches — no silent
  // 5-minute inbox timeout. The reply inbox is subscribed BEFORE the prompt is
  // published so a fast reply can't race ahead of the subscription.

  private async runAgentTask(
    step: {
      id: string;
      agent: { id?: string; skill?: string; role?: string; squad?: string; any?: boolean };
      prompt: string;
      output_schema?: Record<string, unknown>;
      max_reprompts?: number;
    } & Record<string, unknown>,
    ctx: ExpressionContext,
    run: WorkflowRunRow,
    workspaceId: string,
    bus: EventsBus,
    signal: AbortSignal,
  ): Promise<StepResult> {
    // Resolve {id|role|squad|skill} → a concrete agent UUID (the identifier the
    // worker subscribes its inbox on AND replies as). Throws AgentSelectorUnresolved
    // (fail-fast) when nothing eligible matches — no silent 5-minute timeout.
    const agentId = await this.resolveAgentSelector(workspaceId, step.agent, bus);

    const replyAddress = `workflow:${run.id}:${step.id}`;
    const replyInboxSubject = `t.${workspaceId}.agents.inbox.${replyAddress}`;
    const targetInboxSubject = `t.${workspaceId}.agents.inbox.${agentId}`;

    const maxReprompts = step.max_reprompts ?? 3;
    const maxAttempts = Math.max(1, maxReprompts);
    const renderedPrompt = String(await this.interpolateString(step.prompt, ctx));

    const buildBody = (attempt: number, lastError: string | null): string =>
      attempt === 0
        ? renderedPrompt
        : `${renderedPrompt}\n\n---\nYour prior reply did not match the required output_schema (${lastError}). ` +
          `Reply ONLY with JSON matching this schema:\n${JSON.stringify(step.output_schema, null, 2)}`;

    const publishPrompt = (body: string): Promise<unknown> => {
      // next-UX P2 (goal spine) — buildAgentTaskMessage carries the run's goal as the agent's turn
      // currentGoalId so the routed agent's work is goal-attributed (the bootstrap entry point).
      const message = buildAgentTaskMessage({
        id: randomUUID(), from: replyAddress, to: agentId, runId: run.id, stepId: step.id,
        body, ts: nowIso(), goalId: run.goalId,
      });
      return jsPublishWithTrace(bus.js, targetInboxSubject, sc.encode(JSON.stringify(message)));
    };

    // Subscribe to the reply inbox BEFORE publishing the first prompt. The reply
    // is a transient core-NATS message (the agent's send_message(to:
    // 'workflow:<runId>:<stepId>') lands here) — a subscription opened AFTER the
    // agent already replied would miss it, stalling the step until timeout.
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('agent_task aborted');
    const sub = bus.nc.subscribe(replyInboxSubject);
    const onAbort = (): void => { try { sub.unsubscribe(); } catch { /* already closed */ } };
    signal.addEventListener('abort', onAbort, { once: true });

    let attempt = 0;
    let lastError: string | null = null;
    try {
      await publishPrompt(buildBody(attempt, lastError));
      attempt++;
      for await (const msg of sub) {
        let parsed: { content?: unknown; from?: string };
        try { parsed = JSON.parse(sc.decode(msg.data)) as { content?: unknown; from?: string }; }
        catch { continue; }                          // not JSON — ignore
        if (parsed.from !== agentId) continue;        // not our agent's reply
        const replyContent = parsed.content ?? null;

        // No schema → accept the first reply as-is.
        if (!step.output_schema) {
          return { output: replyContent, outcome: 'replied', payload: { agent_id: agentId, attempts: attempt } };
        }

        // Schema → JSON-parse + full ajv validation (gap E: type-checks every
        // value, not just key presence). On a clean match, return.
        let validationError: string | null = null;
        let parsedJson: unknown = null;
        try {
          parsedJson = typeof replyContent === 'string' ? JSON.parse(replyContent) : replyContent;
          validationError = validateAgentReplySchema(step.output_schema as Record<string, unknown>, parsedJson) ?? null;
        } catch (err) {
          validationError = `reply is not valid JSON: ${(err as Error).message}`;
        }
        if (!validationError) {
          return { output: parsedJson, outcome: 'replied', payload: { agent_id: agentId, attempts: attempt } };
        }

        // Mismatch — re-prompt with the precise error until the attempt cap.
        lastError = validationError;
        if (attempt >= maxAttempts) break;
        await publishPrompt(buildBody(attempt, lastError));
        attempt++;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      try { sub.unsubscribe(); } catch { /* already closed */ }
    }
    // Sub closed (abort/timeout) or attempts exhausted. On abort, surface the
    // timeout error so the outer withTimeoutAbortable reports it.
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
    throw new Error(`agent_task: ${maxReprompts} attempts exhausted (${lastError ?? 'no reply'})`);
  }

  // ── Plumbing ───────────────────────────────────────────────────────────

  private async interpolateString(value: unknown, ctx: ExpressionContext): Promise<string> {
    const v = await interpolateDeep(value, ctx);
    return v == null ? '' : String(v);
  }

  private publish(bus: EventsBus, subject: string, payload: unknown): void {
    try { bus.nc.publish(subject, sc.encode(JSON.stringify(payload)), { headers: currentTraceHeaders(natsHeaders()) }); }
    catch (err) {
      this.logger.warn?.('workflow runner: publish failed', {
        subject, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async publishBoardTaskUpdated(
    bus: EventsBus,
    workspaceId: string,
    task: { id: string; state: string; workflowRunId?: string; workflowStepId?: string } & Record<string, unknown>,
    event: 'created' | 'claimed' | 'updated' | 'artifact-added',
  ): Promise<void> {
    try {
      const payload = {
        taskId: task.id, workspaceId, state: task.state,
        workflowRunId: task.workflowRunId, workflowStepId: task.workflowStepId,
        event, ts: nowIso(), task,
      };
      await jsPublishWithTrace(bus.js,boardUpdatedSubject(workspaceId), sc.encode(JSON.stringify(payload)));
    } catch (err) {
      this.logger.warn?.('workflow runner: board.task.updated publish failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async openKv(bus: EventsBus, name: string): Promise<KV> {
    return bus.js.views.kv(name, { history: 1 });
  }

  /** Resolve an agent_task selector to a concrete agent id (the UUID the worker
   *  subscribes its inbox on AND replies as — agent-worker.ts:693/824). {id}
   *  passes through; {role|squad|skill} resolve against the agent roster,
   *  preferring an ONLINE agent (AGENT_REGISTRY heartbeat). Throws
   *  AgentSelectorUnresolved (fail-fast) when nothing eligible matches. */
  private async resolveAgentSelector(
    workspaceId: string,
    selector: { id?: string; role?: string; skill?: string; squad?: string; any?: boolean },
    bus: EventsBus,
  ): Promise<string> {
    if (selector.id) return selector.id;
    // `any:true` ⇒ no narrowing predicates below ⇒ the query matches ALL active
    // agents (then online-first), i.e. "hand it to whoever's available". The schema
    // guarantees `any` is exclusive of role/squad/skill, so this just relaxes the
    // empty-selector guard for that case.
    if (!selector.any && !selector.role && !selector.squad && !selector.skill) {
      throw new AgentSelectorUnresolved('selector empty — specify id|role|squad|skill, or any:true for any available agent');
    }

    // squad NAME → squad_id (workspace.workspace_squads is workspaces-api's own
    // RLS-scoped schema, so a normal scoped query suffices).
    let squadId: string | null = null;
    if (selector.squad) {
      squadId = await this.db.runInWorkspace({ workspaceId }, async () => {
        const r = await this.db.query<{ id: string }>(
          `SELECT id FROM workspace.workspace_squads WHERE workspace_id = $1 AND name = $2 LIMIT 1`,
          [workspaceId, selector.squad],
        );
        return r.rows[0]?.id ?? null;
      });
      if (!squadId) throw new AgentSelectorUnresolved(`no squad named '${selector.squad}' in this workspace`);
    }

    // Candidate agents. agent.agents is a sibling schema the app role cannot read
    // under RLS, so use the superuser client with an EXPLICIT workspace_id
    // predicate (the StuckAgentReconciler precedent). status='active' = live.
    const predicates: string[] = ['workspace_id = $1', `status = 'active'`];
    const params: unknown[] = [workspaceId];
    if (selector.role) { params.push(selector.role); predicates.push(`role = $${params.length}`); }
    if (squadId) { params.push(squadId); predicates.push(`squad_id = $${params.length}`); }
    if (selector.skill) { params.push([selector.skill]); predicates.push(`skills && $${params.length}::text[]`); }

    const res = await withSuperuserClient((c) =>
      c.query<{ id: string }>(
        `SELECT id FROM agent.agents WHERE ${predicates.join(' AND ')} ORDER BY created_at ASC`,
        params,
      ),
    );
    if (res === null) {
      throw new AgentSelectorUnresolved(
        'role/squad/skill resolution requires SUPERUSER_DATABASE_URL — use an explicit agent.id selector otherwise',
      );
    }
    const candidates = res.rows.map((r) => r.id);
    if (candidates.length === 0) {
      // Autonomous-run resilience. A FUZZY selector (role/squad/skill) that
      // resolves to nothing would kill the WHOLE scheduled workflow — and the
      // common authoring slip is `role:'orchestrator'` when the workspace
      // orchestrator's actual role is 'oracle' (kind='oracle'). The agent_task
      // author almost always means "have an agent do this", so fall back to the
      // workspace ORACLE — the operator-parity orchestrator that can do anything
      // — rather than hard-fail. Logged so a genuine mis-route stays visible. An
      // EXPLICIT `id` selector is never softened (the author named one agent).
      if (!selector.id) {
        const oracleRes = await withSuperuserClient((c) =>
          c.query<{ id: string }>(
            `SELECT id FROM agent.agents WHERE workspace_id = $1 AND status = 'active' AND kind = 'oracle' ORDER BY created_at ASC LIMIT 1`,
            [workspaceId],
          ),
        );
        const oracleId = oracleRes?.rows[0]?.id;
        if (oracleId) {
          this.logger.warn?.(
            'agent_task: selector matched no agent — falling back to the workspace oracle (orchestrator)',
            { selector, workspaceId, oracleId },
          );
          return oracleId;
        }
      }
      throw new AgentSelectorUnresolved(
        `no active agent matches ${JSON.stringify(selector)} in workspace ${workspaceId}` +
          ' (to delegate to any available agent use {any:true} — there is no role named "any")',
      );
    }

    // Prefer an agent currently ONLINE; fall back to the first candidate (the
    // registry can lag a freshly-spawned worker, and the reply-timeout + re-prompt
    // loop already covers an unreachable agent).
    const online = await this.filterOnlineAgents(bus, workspaceId, candidates);
    return online[0] ?? candidates[0];
  }

  /** Filter agent ids to those whose AGENT_REGISTRY heartbeat is within the idle
   *  window (mirrors runtime-api RosterRepository's IDLE_WINDOW_MS). Best-effort —
   *  any KV error returns [] so the caller falls back to all candidates. */
  private async filterOnlineAgents(bus: EventsBus, workspaceId: string, agentIds: string[]): Promise<string[]> {
    const IDLE_WINDOW_MS = 35_000;
    try {
      const kv = await this.openKv(bus, 'AGENT_REGISTRY');
      const now = Date.now();
      const out: string[] = [];
      for (const id of agentIds) {
        const entry = await kv.get(`${workspaceId}.${id}`);
        if (!entry || !entry.value) continue;
        try {
          const data = JSON.parse(sc.decode(entry.value)) as { lastBeat?: number };
          if (typeof data.lastBeat === 'number' && now - data.lastBeat < IDLE_WINDOW_MS) out.push(id);
        } catch { /* skip malformed entry */ }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Subscribe to a NATS subject until predicate matches; auto-unsubscribe
   *  on abort (Gap #8). Returns the predicate's match value, or null if
   *  the subscription closes (abort / drain / runner stop) without a match.
   *  Predicate may be async — Bug C fix: the wait-event filter case needs
   *  to evaluate a JSONata expression per message, which is inherently
   *  async, AND must process messages in-place without dropping any
   *  (the pre-fix recursive workaround missed messages between filter
   *  evals). */
  private async subscribeUntil<T>(
    bus: EventsBus,
    subject: string,
    predicate: (data: Uint8Array, subject: string) => T | undefined | Promise<T | undefined>,
    signal: AbortSignal,
  ): Promise<T | null> {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'));
    }
    const sub: Subscription = bus.nc.subscribe(subject);
    const onAbort = (): void => { try { sub.unsubscribe(); } catch { /* already closed */ } };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for await (const msg of sub) {
        const r = await predicate(msg.data, msg.subject);
        if (r !== undefined) return r;
      }
      return null;
    } finally {
      signal.removeEventListener('abort', onAbort);
      try { sub.unsubscribe(); } catch { /* already closed */ }
    }
  }
}
