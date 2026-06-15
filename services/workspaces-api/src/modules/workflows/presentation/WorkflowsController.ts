// 🔴 PRESENTATION LAYER — WS-WORKFLOWS Phase 2b HTTP surface.
//
// All routes mount under /v1/workspaces/:workspaceId/{workflows,workflow-runs}.
// Workspace context is bound by workspaceContext middleware (URL param IS the
// workspace — same pattern as connectorRoutes). Body validation via Zod;
// responses use ApiResponse envelope; errors via problem+json.

import type { Response } from 'express';
import { randomBytes } from 'node:crypto';
import { ApiResponse, IDENTITY_ERROR_CODES, can, encryptSecret, CONNECTOR_RISK, type AuthzRequest, type Database } from '@nomik/platform';
import { z } from 'zod';
import type { WorkflowRepository } from '../domain/WorkflowRepository';
import { WorkflowRunnerDetachedError, type WorkflowRunner } from '../infrastructure/WorkflowRunner';
import { loadBuiltInTemplateSpec } from '../application/BuiltInWorkflowInstaller';
import appConfig from '@config/environment';

// Body for POST /workflows/:id/triggers — register a webhook (public signed URL)
// or internal (NATS subject) trigger. The `filter` mirrors TriggerConfig.filter.
const TriggerFilterSchema = z
  .object({
    payloadEquals: z.object({ key: z.string(), values: z.array(z.unknown()) }).optional(),
    payloadGte: z.object({ key: z.string(), threshold: z.number() }).optional(),
  })
  .strict()
  .optional();
const CreateTriggerBodySchema = z
  .object({
    kind: z.enum(['webhook', 'internal']),
    source: z.string().min(1).optional(), // required for internal (NATS subject)
    filter: TriggerFilterSchema,
  })
  .strict();
import {
  WorkflowSpecSchema,
  lintSpec,
  type WorkflowSpec,
  ConnectorActionStepSchema,
  AgentTaskStepSchema,
  BoardTaskStepSchema,
  ApprovalStepSchema,
  WaitStepSchema,
  BranchStepSchema,
  ParallelStepSchema,
  SubWorkflowStepSchema,
  TransformStepSchema,
  KnowledgeQueryStepSchema,
  KnowledgeWriteStepSchema,
  EmitEventStepSchema,
} from '../domain/types';

// Turn a ZodError into a compact, agent-readable hint instead of the raw issue
// dump. The dump (`error.message` is a JSON array of zod issues) made agents —
// notably Nomik — re-submit the same mistake because they can't infer the fix
// from a serialized array (training incident 2026-05-31: 41 rejected
// workflow_propose calls). One `field: reason` line per distinct issue, with the
// allowed values spelled out for discriminated unions (e.g. trigger.kind).
function formatSpecIssues(error: z.ZodError): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const issue of error.issues) {
    const path = issue.path.join('.') || '(root)';
    const reason =
      issue.code === z.ZodIssueCode.invalid_union_discriminator
        ? `must be one of: ${issue.options.map(String).join(', ')}`
        : issue.message;
    const line = `${path}: ${reason}`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join('; ');
}

// ── Body schemas ─────────────────────────────────────────────────────────────

const CreateWorkflowBodySchema = z.object({
  spec: WorkflowSpecSchema,
}).strict();

const CreateRunBodySchema = z.object({
  workflowId: z.string().min(1),
  inputs: z.record(z.string(), z.unknown()).optional(),
  triggerSource: z.string().min(1).optional(),
  triggerPayload: z.unknown().optional(),
  // next-UX P2 (goal spine) — advisory goal correlation: the MCP path injects it worker-side
  // (context-stamped); a direct caller's value is mis-attribution risk only, never authz.
  goalId: z.string().uuid().optional(),
}).strict();

// Per-kind Zod schema + display label, in the canonical palette order. The
// schemas are .extend()ed on StepBaseSchema; the controller strips the base
// fields when emitting JSON Schema so the editor's auto-form only renders the
// kind-specific body (id/name/when/on_error/retry/timeout/cost_budget live in
// the common-fields panel).
const STEP_KIND_DEFINITIONS: ReadonlyArray<{ kind: string; schema: z.ZodTypeAny }> = [
  { kind: 'connector_action', schema: ConnectorActionStepSchema },
  { kind: 'agent_task',       schema: AgentTaskStepSchema },
  { kind: 'board_task',       schema: BoardTaskStepSchema },
  { kind: 'approval',         schema: ApprovalStepSchema },
  { kind: 'wait',             schema: WaitStepSchema },
  { kind: 'branch',           schema: BranchStepSchema },
  { kind: 'parallel',         schema: ParallelStepSchema as z.ZodTypeAny },
  { kind: 'sub_workflow',     schema: SubWorkflowStepSchema },
  { kind: 'transform',        schema: TransformStepSchema },
  { kind: 'knowledge_query',  schema: KnowledgeQueryStepSchema },
  { kind: 'knowledge_write',  schema: KnowledgeWriteStepSchema },
  { kind: 'emit_event',       schema: EmitEventStepSchema },
];

const STEP_BASE_KEYS = new Set([
  'id', 'name', 'when', 'on_error', 'retry', 'timeout', 'cost_budget_usd_cents', 'kind',
  // `compensate` is a StepBase field (saga rollback) present on EVERY kind's
  // schema — strip it too, else the per-kind auto-form renders a spurious
  // "Compensate" object section on every step. It's an advanced field authored
  // via YAML, not the visual per-kind form.
  'compensate',
]);

export class WorkflowsController {
  constructor(
    private readonly db: Database,
    private readonly workflowRepo: WorkflowRepository,
    private readonly runnerProvider: () => WorkflowRunner | null,
  ) {}

  /** GET /v1/workspaces/:wsId/workflows/step-kinds/schemas
   *
   *  Returns the body-schema (JSON Schema 7) for every step kind so the
   *  workflow editor can render a typed auto-form for ALL kinds, not just
   *  connector_action. The common fields (id/name/when/on_error/retry/
   *  timeout/cost_budget_usd_cents) plus the kind discriminator are stripped
   *  here — the editor renders those in a fixed panel above the auto-form.
   *
   *  Static contract (no workspace-specific data), but mounted under the
   *  workspace tree so it shares auth + URL conventions with the rest of
   *  the workflows surface. Member-floor read. */
  listStepKindSchemas(req: AuthzRequest, res: Response): void {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    // Lazy-require for the same reason as ConnectorsController.listConnectorActions:
    // zod-to-json-schema's generic signature combined with Zod's recursive types
    // trips TS2589 ("type instantiation excessively deep") on union-of-actions.
    // The runtime conversion is unaffected.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { zodToJsonSchema } = require('zod-to-json-schema') as {
      zodToJsonSchema: (schema: unknown, opts?: unknown) => unknown;
    };
    const kinds = STEP_KIND_DEFINITIONS.map(({ kind, schema }) => {
      // $refStrategy: 'none' inlines refs but stops on detected recursion (the
      // ParallelStepSchema's children: Step[][] is the only recursive case;
      // zod-to-json-schema emits an empty object at the recursion break, which
      // the editor's JsonSchemaForm renders as a raw JSON textarea — a
      // graceful fallback for the one kind the visual form can't model).
      const raw = zodToJsonSchema(schema, { target: 'jsonSchema7', $refStrategy: 'none' }) as
        { properties?: Record<string, unknown>; required?: string[] };
      const body: Record<string, unknown> = { type: 'object', additionalProperties: false };
      if (raw.properties && typeof raw.properties === 'object') {
        const stripped: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(raw.properties)) {
          if (!STEP_BASE_KEYS.has(key)) stripped[key] = value;
        }
        body.properties = stripped;
      }
      if (Array.isArray(raw.required)) {
        const required = raw.required.filter((k) => !STEP_BASE_KEYS.has(k));
        if (required.length > 0) body.required = required;
      }
      return { kind, inputSchema: body };
    });
    res.json(ApiResponse.success({ kinds }));
  }

  // ── Workflows ──────────────────────────────────────────────────────────

  async listWorkflows(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const includeArchived = req.query.includeArchived === 'true';
    const rows = await this.workflowRepo.listByWorkspace(req.ctx.workspaceId, { includeArchived });
    res.json(ApiResponse.success({
      workflows: rows.map((r) => ({
        id: r.id, name: r.name, description: r.description,
        currentVersion: r.currentVersion, approvedVersion: r.approvedVersion,
        durability: r.durability,
        triggerKind: r.triggerKind,
        // The card needs the WHEN, not just "Schedule": cron lives in
        // triggerConfig, the computed next fire in nextRunAt, and the run
        // history (counts + last run) in runStats.
        triggerConfig: r.triggerConfig,
        nextRunAt: r.nextRunAt,
        runStats: r.runStats ?? null,
        authorKind: r.authorKind, authorId: r.authorId,
        createdAt: r.createdAt, updatedAt: r.updatedAt,
        archivedAt: r.archivedAt,
      })),
    }));
  }

  async getWorkflow(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    const row = await this.workflowRepo.getById(req.ctx.workspaceId, id);
    if (!row) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} not found`, req.path)); return; }
    const version = await this.workflowRepo.getVersion(req.ctx.workspaceId, id, row.currentVersion);
    res.json(ApiResponse.success({
      workflow: row,
      spec: version?.spec ?? null,
    }));
  }

  async createWorkflow(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    // Class C: route mounts requireHuman() so principal.type is narrowed to 'human'.
    const parsed = CreateWorkflowBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Bad Request', 422, `workflow spec invalid — ${formatSpecIssues(parsed.error)}`, req.path, { code: 'validation_failed' })); return;
    }
    const spec: WorkflowSpec = parsed.data.spec;
    const lintErrors = lintSpec(spec);
    if (lintErrors.length > 0) {
      res.status(422).json(ApiResponse.problemDetails('workflow-lint-failed', 'Bad Request', 422, lintErrors.join('; '), req.path, { code: 'validation_failed' })); return;
    }
    // long_running is supported: long duration-waits suspend durably (gap F).
    try {
      const { workflow, version } = await this.workflowRepo.create({
        workspaceId: req.ctx.workspaceId,
        spec,
        authorKind: 'human',
        authorId: req.principal.id,
        // Human-direct create (admin + requireHuman route) is auto-promoted live.
        approved: true,
      });
      res.status(201).json(ApiResponse.success({ workflow, version }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json(ApiResponse.problemDetails('workflow-create-failed', 'Internal Server Error', 500, message, req.path));
    }
  }

  // Agent-callable counterpart to createWorkflow — same lint + repo write, but reads identity
  // from `req.principal` (set by requireRole for both humans + agents) so the MCP server's
  // workflow_propose can write its proposal without needing workspace-admin. The HTTP-direct
  // /workflows route stays admin-only "per the human contract" (see workflowRoutes.ts). Human
  // approval of the proposal is enforced OUTSIDE this method — the MCP handler posts a
  // card.workflow_diff widget that gates the FIRST RUN behind a human Approve click.
  async proposeWorkflow(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const parsed = CreateWorkflowBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Bad Request', 422, `workflow spec invalid — ${formatSpecIssues(parsed.error)}`, req.path, { code: 'validation_failed' })); return;
    }
    const spec: WorkflowSpec = parsed.data.spec;
    const lintErrors = lintSpec(spec);
    if (lintErrors.length > 0) {
      res.status(422).json(ApiResponse.problemDetails('workflow-lint-failed', 'Bad Request', 422, lintErrors.join('; '), req.path, { code: 'validation_failed' })); return;
    }
    // long_running is supported: long duration-waits suspend durably (gap F).
    try {
      // UPSERT — the agent's only update path (the PATCH /workflows/:id route is human-only). If the
      // spec names an EXISTING workflow, propose a new VERSION (workflowRepo.update bumps current_version
      // + is idempotent on spec_hash) instead of erroring on the create dup-key. Without this, an agent
      // (e.g. Nomik) calling workflow_propose to revise a workflow hit a duplicate-key 500 and concluded
      // it could only create — even though this tool's contract is "propose a NEW workflow OR a new
      // version of an existing one".
      //
      // GOVERNANCE GATE (migration 194 — closes 02-workflow.md §0): does THIS author need human approval
      // before the revision goes live? An agent holding workflows.write (the oracle) — or a human admin —
      // is gateClass:'free' (PRIMITIVES['workflows.write']); a propose-only specialist is
      // gateClass:'approval'. `approved = !gated` is threaded INTO the write: an approved write promotes
      // the new version live (approved_version moves to it); a gated write lands the version as PENDING
      // (current_version bumps but approved_version + the live trigger config stay put), so a propose-only
      // agent's edit is INERT — the prior approved spec keeps running, and triggered runs never execute the
      // unapproved revision — until a human Approves the card.workflow_diff (→ POST .../versions/:v/promote).
      // The can()-path is DB-free for agents; the human path is membership-cached.
      const lacksWriteCap = !(await can(this.db, req.principal, 'workflows.write', req.ctx));
      // MONEY FLOOR (D4/D16) — the money/destructive floor the direct connector-action gate enforces
      // ALSO binds this approve-live path. An AGENT (even the Oracle holding workflows.write) cannot
      // promote a workflow that moves money / does a destructive connector action live; it lands
      // PENDING for a human to approve (→ promoteVersion). Without this, an agent could self-author +
      // self-approve + run an ungated money workflow, bypassing the floor that holds everywhere else.
      const agentMoneyFloor = req.principal.type === 'agent' && this.specHasFlooredConnectorStep(spec);
      const approved = !lacksWriteCap && !agentMoneyFloor;
      const gated = !approved;   // not-live → the agent's tool surfaces the human-approval card
      const authorKind = req.principal.type === 'agent' ? 'agent' : 'human';
      const existing = spec.id ? await this.workflowRepo.getById(req.ctx.workspaceId, spec.id) : null;
      const { workflow, version } = existing
        ? await this.workflowRepo.update({ workspaceId: req.ctx.workspaceId, spec, authorKind, authorId: req.principal.id, approved })
        : await this.workflowRepo.create({ workspaceId: req.ctx.workspaceId, spec, authorKind, authorId: req.principal.id, approved });
      res.status(existing ? 200 : 201).json(ApiResponse.success({ workflow, version, mode: existing ? 'update' : 'create', gated }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json(ApiResponse.problemDetails('workflow-propose-failed', 'Internal Server Error', 500, message, req.path));
    }
  }

  async updateWorkflow(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    const parsed = CreateWorkflowBodySchema.safeParse(req.body);
    if (!parsed.success) { res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Bad Request', 422, `workflow spec invalid — ${formatSpecIssues(parsed.error)}`, req.path, { code: 'validation_failed' })); return; }
    const spec: WorkflowSpec = { ...parsed.data.spec, id };
    const lintErrors = lintSpec(spec);
    if (lintErrors.length > 0) {
      res.status(422).json(ApiResponse.problemDetails('workflow-lint-failed', 'Bad Request', 422, lintErrors.join('; '), req.path)); return;
    }
    try {
      const result = await this.workflowRepo.update({
        workspaceId: req.ctx.workspaceId,
        spec,
        authorKind: 'human',
        authorId: req.principal.id,
        // Human-direct PATCH (admin + requireHuman route) is auto-promoted live.
        approved: true,
      });
      res.json(ApiResponse.success(result));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = /not found/i.test(message) ? 404 : 500;
      res.status(status).json(ApiResponse.problemDetails('workflow-update-failed', 'Update Failed', status, message, req.path));
    }
  }

  /** GET /v1/workspaces/:wsId/workflows/:id/versions
   *
   *  Returns every workflow_version row for this workflow (DESC by version)
   *  so the editor can render a Versions tab with diff selection. The spec
   *  body rides on each row; the frontend uses @codemirror/merge to render
   *  side-by-side YAML for two picked versions. Member-floor read — same as
   *  getWorkflow itself. */
  async listVersions(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    const exists = await this.workflowRepo.getById(req.ctx.workspaceId, id);
    if (!exists) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} not found`, req.path)); return; }
    const versions = await this.workflowRepo.listVersions(req.ctx.workspaceId, id);
    res.json(ApiResponse.success({ versions }));
  }

  // Archive a workflow (soft-delete → archived_at = now()). The route is member
  // floor; the REAL gate is the canonical can() decision (D8 — the same one
  // knowledge.promote and the oracle surfaces use), against PRIMITIVES['workflows.write']
  // (actors: ['human','oracle'], minRole admin):
  //   • agent → checked against its JWT capability set (+ humanOnly + workspace
  //     guard). The ORACLE holds workflows.write (listCapabilitiesForActor('oracle'));
  //     a specialist (propose/run only) does not. This is what lets the oracle retire
  //     workflow clutter: without an agent path it hit agent_forbidden on the
  //     human-direct route and concluded it was stuck (same incident class as the
  //     propose 403 — see workflows-propose-controller-test.ts).
  //   • human → membership + minRole (admin) — archiving is a workspace-wide change.
  // Authorize at the principal level BEFORE touching the row so an unauthorized
  // caller can't probe a workflow's existence (403 before 404).
  async archiveWorkflow(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    if (!(await can(this.db, req.principal, 'workflows.write', req.ctx))) {
      // Mirror the denial source (workflows.write is not humanOnly): an agent lacking
      // the capability → capability_missing; a human below admin → role_insufficient
      // (preserves the contract the route's prior requireRole('admin') returned).
      const code = req.principal.type === 'agent'
        ? IDENTITY_ERROR_CODES.CAPABILITY_MISSING
        : IDENTITY_ERROR_CODES.ROLE_INSUFFICIENT;
      res.status(403).json(ApiResponse.problemDetails('workflow-archive-forbidden', 'Forbidden', 403,
        'archiving a workflow requires workflows.write — the admin role, or an agent that holds the capability', req.path, { code }));
      return;
    }
    const ok = await this.workflowRepo.archive(req.ctx.workspaceId, id);
    if (!ok) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} not found or already archived`, req.path)); return; }
    res.json(ApiResponse.success({ archived: true }));
  }

  // ── Approve / Reject a proposed version (governance gate, migration 194) ──
  // These are what the card.workflow_diff Approve/Reject buttons hit. Authorization
  // mirrors archiveWorkflow EXACTLY — the canonical can(db, principal, 'workflows.write')
  // decision (human-admin OR an agent holding the capability), the same control that
  // governs who may promote a spec live. A propose-only specialist authors versions but
  // cannot approve its own (the whole point of the gate).
  /** MONEY FLOOR — true if the spec contains a `connector_action` step on a money or
   *  destructive connector (CONNECTOR_RISK ∈ the AUTONOMY_FLOOR set the direct gate enforces).
   *  Recurses into `parallel` branches (the only step kind that nests inline steps; branch/
   *  sub_workflow reference by id). Conservative + connector-level: a money-connector workflow
   *  is human-only to approve-live regardless of the specific action, mirroring the gate floor. */
  private specHasFlooredConnectorStep(spec: WorkflowSpec): boolean {
    const floored = (c: unknown): boolean =>
      typeof c === 'string' && (CONNECTOR_RISK[c] === 'money' || CONNECTOR_RISK[c] === 'destructive');
    const walk = (steps: readonly unknown[]): boolean => {
      for (const s of steps as Array<Record<string, unknown>>) {
        if (s?.kind === 'connector_action' && floored(s.connector)) return true;
        if (s?.kind === 'parallel' && Array.isArray(s.children)) {
          for (const branch of s.children as unknown[][]) {
            if (Array.isArray(branch) && walk(branch)) return true;
          }
        }
      }
      return false;
    };
    return Array.isArray(spec.steps) ? walk(spec.steps) : false;
  }

  private async assertCanApprove(req: AuthzRequest, res: Response): Promise<boolean> {
    if (!(await can(this.db, req.principal!, 'workflows.write', req.ctx!))) {
      const code = req.principal!.type === 'agent'
        ? IDENTITY_ERROR_CODES.CAPABILITY_MISSING
        : IDENTITY_ERROR_CODES.ROLE_INSUFFICIENT;
      res.status(403).json(ApiResponse.problemDetails('workflow-approve-forbidden', 'Forbidden', 403,
        'approving a workflow requires workflows.write — the admin role, or an agent that holds the capability', req.path, { code }));
      return false;
    }
    return true;
  }

  /** POST /v1/workspaces/:wsId/workflows/:id/versions/:version/promote — Approve.
   *  Promotes the pending version live (approved_version → version, live trigger
   *  config rewritten, schedule re-armed). Works for EVERY trigger kind (the old
   *  Approve→/workflow-runs target 409'd for schedule/webhook/internal). Idempotent. */
  async promoteVersion(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    const version = Number.parseInt(String(req.params.version || ''), 10);
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    if (!Number.isInteger(version) || version < 1) { res.status(400).json(ApiResponse.problemDetails('version-required', 'Bad Request', 400, 'valid version required', req.path)); return; }
    if (!(await this.assertCanApprove(req, res))) return;
    // MONEY FLOOR — an agent (even one holding workflows.write) cannot APPROVE-LIVE a money/
    // destructive workflow; a human must promote it (mirrors the propose-time floor + the direct
    // connector-action AUTONOMY_FLOOR). Closes the self-author→self-promote→ungated-money bypass.
    if (req.principal.type === 'agent') {
      const ver = await this.workflowRepo.getVersion(req.ctx.workspaceId, id, version);
      if (ver && this.specHasFlooredConnectorStep(ver.spec)) {
        res.status(403).json(ApiResponse.problemDetails('workflow-money-human-only', 'Forbidden', 403,
          'promoting a workflow that moves money or performs a destructive connector action requires a human', req.path, { code: IDENTITY_ERROR_CODES.AGENT_FORBIDDEN }));
        return;
      }
    }
    const updated = await this.workflowRepo.promote(req.ctx.workspaceId, id, version);
    if (!updated) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} v${version} not found or archived`, req.path)); return; }
    res.json(ApiResponse.success({ promoted: true, approvedVersion: updated.approvedVersion, workflow: updated }));
  }

  /** POST /v1/workspaces/:wsId/workflows/:id/versions/:version/reject — Reject.
   *  Never-approved workflow (approved_version IS NULL — a brand-new propose-only
   *  create): ARCHIVE the inert draft. Pending EDIT to an already-approved workflow:
   *  keep-prior no-op — the approved version was never displaced, so the workflow
   *  keeps running it and the rejected version stays in history (NOT the old
   *  destructive "archive the whole workflow" behavior). */
  async rejectVersion(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    if (!(await this.assertCanApprove(req, res))) return;
    const wf = await this.workflowRepo.getById(req.ctx.workspaceId, id);
    if (!wf) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} not found`, req.path)); return; }
    if (wf.approvedVersion == null) {
      const archived = await this.workflowRepo.archive(req.ctx.workspaceId, id);
      return void res.json(ApiResponse.success({ rejected: true, archived }));
    }
    res.json(ApiResponse.success({ rejected: true, archived: false, keptVersion: wf.approvedVersion }));
  }

  // ── Triggers (public hook URLs + internal subjects, migration 174) ───────

  /** Register a trigger for a workflow. For `kind:'webhook'` this mints a public
   *  signed hook URL: a random 32-byte token (the URL path) + a random HMAC
   *  secret (vault-encrypted at rest). The plaintext secret is returned ONCE —
   *  it is never persisted in the clear nor echoed again. For `kind:'internal'`
   *  it stores the NATS subject in match_source. */
  async createTrigger(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    const parsed = CreateTriggerBodySchema.safeParse(req.body);
    if (!parsed.success) { res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Bad Request', 422, formatSpecIssues(parsed.error), req.path, { code: 'validation_failed' })); return; }
    const wf = await this.workflowRepo.getById(req.ctx.workspaceId, id);
    if (!wf) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} not found`, req.path)); return; }

    try {
      if (parsed.data.kind === 'webhook') {
        // base64url token (no padding) — URL-safe, ~32 chars, 24 bytes entropy.
        const token = randomBytes(24).toString('base64url');
        const secret = randomBytes(32).toString('hex');
        const ciphertext = encryptSecret(secret, req.ctx.workspaceId);
        const trigger = await this.workflowRepo.createTrigger({
          workspaceId: req.ctx.workspaceId,
          workflowId: id,
          kind: 'webhook',
          matchFilter: parsed.data.filter ?? null,
          webhookToken: token,
          webhookSecretCiphertext: ciphertext,
          createdBy: req.principal.id,
        });
        const base = (appConfig.publicApiBaseUrl ?? `${req.protocol}://${req.get('host') ?? 'localhost:3103'}`).replace(/\/$/, '');
        return void res.status(201).json(ApiResponse.success({
          triggerId: trigger.id,
          webhookUrl: `${base}/v1/hooks/wf/${token}`,
          // Shown ONCE — store it now; we keep only the ciphertext.
          secret,
          signing: {
            scheme: 'HMAC-SHA256 hex over `${timestamp}.${rawBody}`',
            signatureHeader: 'X-Nomik-Signature',
            timestampHeader: 'X-Nomik-Timestamp (unix seconds, 5-min replay window)',
            deliveryHeader: 'X-Nomik-Delivery (optional idempotency key)',
          },
        }));
      }
      // internal
      if (!parsed.data.source) { res.status(400).json(ApiResponse.problemDetails('source-required', 'Bad Request', 400, 'internal triggers require a `source` (NATS subject)', req.path)); return; }
      const trigger = await this.workflowRepo.createTrigger({
        workspaceId: req.ctx.workspaceId,
        workflowId: id,
        kind: 'internal',
        matchSource: parsed.data.source,
        matchFilter: parsed.data.filter ?? null,
        createdBy: req.principal.id,
      });
      res.status(201).json(ApiResponse.success({ triggerId: trigger.id }));
    } catch (err) {
      res.status(500).json(ApiResponse.problemDetails('trigger-create-failed', 'Internal Server Error', 500, err instanceof Error ? err.message : String(err), req.path));
    }
  }

  /** Return a built-in workflow template's validated spec by id. Powers the
   *  recipes gallery "Start → instantiate workflow" flow (the frontend POSTs this
   *  spec to createWorkflow) and the template "fork" action. Member-read. */
  async getWorkflowTemplate(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const templateId = String(req.params.templateId || '');
    if (!templateId) { res.status(400).json(ApiResponse.problemDetails('template-required', 'Bad Request', 400, 'template id required', req.path)); return; }
    const spec = await loadBuiltInTemplateSpec(templateId);
    if (!spec) { res.status(404).json(ApiResponse.problemDetails('template-not-found', 'Not Found', 404, `no built-in workflow template '${templateId}'`, req.path)); return; }
    // Serve for FORKING: drop the built-in's stable id so createWorkflow mints a
    // fresh wf_<hex>. The built-in id is already taken (auto-installed into every
    // workspace), so keeping it would collide on the PK (no ON CONFLICT) → 500.
    const { id: _builtInId, ...forkable } = spec as Record<string, unknown>;
    res.json(ApiResponse.success({ spec: forkable }));
  }

  /** List a workflow's triggers (no secrets — those are write-once at create). */
  async listTriggers(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    const exists = await this.workflowRepo.getById(req.ctx.workspaceId, id);
    if (!exists) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} not found`, req.path)); return; }
    const triggers = await this.workflowRepo.listTriggersForWorkflow(req.ctx.workspaceId, id);
    res.json(ApiResponse.success({ triggers }));
  }

  async deleteTrigger(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const id = String(req.params.id || '');
    const triggerId = String(req.params.triggerId || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('workflow-required', 'Bad Request', 400, 'workflow id required', req.path)); return; }
    if (!triggerId) { res.status(400).json(ApiResponse.problemDetails('trigger-required', 'Bad Request', 400, 'trigger id required', req.path)); return; }
    const exists = await this.workflowRepo.getById(req.ctx.workspaceId, id);
    if (!exists) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${id} not found`, req.path)); return; }
    const removed = await this.workflowRepo.deleteTrigger(req.ctx.workspaceId, id, triggerId);
    if (!removed) { res.status(404).json(ApiResponse.problemDetails('trigger-not-found', 'Not Found', 404, `trigger ${triggerId} not found`, req.path)); return; }
    res.json(ApiResponse.success({ deleted: true }));
  }

  // ── Runs ───────────────────────────────────────────────────────────────

  async createRun(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const parsed = CreateRunBodySchema.safeParse(req.body);
    if (!parsed.success) { res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Bad Request', 422, parsed.error.message, req.path)); return; }
    const runner = this.runnerProvider();
    if (!runner) {
      res.status(503).json(ApiResponse.problemDetails('runner-unavailable', 'Service Unavailable', 503,
        'workflow runner not started — no per-workspace NATS bus pool (NATS_OPERATOR_SEED unset)', req.path)); return;
    }
    // Honor trigger_kind (§2.B / DoD): webhook/schedule/internal workflows fire
    // via their OWN ingress (the public hook URL → WorkflowEventTrigger, the
    // scheduler, or an internal-subject publish). A manual "run now" POST is
    // only valid for manual + agent_invoked kinds — otherwise the workflow would
    // run on two paths and double-fire. 409 tells the caller to use the trigger.
    const wf = await this.workflowRepo.getById(req.ctx.workspaceId, parsed.data.workflowId);
    if (!wf) { res.status(404).json(ApiResponse.problemDetails('workflow-not-found', 'Not Found', 404, `workflow ${parsed.data.workflowId} not found`, req.path)); return; }
    if (wf.triggerKind !== 'manual' && wf.triggerKind !== 'agent_invoked') {
      res.status(409).json(ApiResponse.problemDetails('trigger-kind-mismatch', 'Conflict', 409,
        `workflow ${parsed.data.workflowId} has trigger_kind '${wf.triggerKind}' — it fires via its ${wf.triggerKind} trigger, not a manual run.`, req.path)); return;
    }
    // Governance gate (migration 194): a workflow proposed by a propose-only agent
    // is INERT until a human promotes it (approved_version IS NULL). Refuse the
    // manual run with a clear 409 instead of letting the runner throw a 500.
    if (wf.approvedVersion == null) {
      res.status(409).json(ApiResponse.problemDetails('workflow-not-approved', 'Conflict', 409,
        `workflow ${parsed.data.workflowId} has no approved version yet — approve it before running.`, req.path)); return;
    }
    try {
      const { runId, status } = await runner.createAndStartRun({
        workspaceId: req.ctx.workspaceId,
        workflowId: parsed.data.workflowId,
        inputs: parsed.data.inputs,
        triggerSource: parsed.data.triggerSource ?? `${req.principal.type}:${req.principal.id}`,
        triggerPayload: parsed.data.triggerPayload,
        goalId: parsed.data.goalId ?? null,
      });
      res.status(202).json(ApiResponse.success({ runId, status }));
    } catch (err) {
      if (err instanceof WorkflowRunnerDetachedError) {
        res.status(503).json(ApiResponse.problemDetails('runner-unavailable', 'Service Unavailable', 503, err.message, req.path)); return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const code = /not found/i.test(message) ? 404 : /long_running|Temporal/i.test(message) ? 501 : 500;
      res.status(code).json(ApiResponse.problemDetails('run-dispatch-failed', 'Dispatch Failed', code, message, req.path));
    }
  }

  async getRun(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const runId = String(req.params.runId || '');
    if (!runId) { res.status(400).json(ApiResponse.problemDetails('run-required', 'Bad Request', 400, 'run id required', req.path)); return; }
    const row = await this.workflowRepo.getRun(req.ctx.workspaceId, runId);
    if (!row) { res.status(404).json(ApiResponse.problemDetails('run-not-found', 'Not Found', 404, `run ${runId} not found`, req.path)); return; }
    res.json(ApiResponse.success({ run: row }));
  }

  async listRuns(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const workflowId = req.query.workflowId ? String(req.query.workflowId) : undefined;
    const status = req.query.status ? String(req.query.status) : undefined;
    const limit = req.query.limit ? Math.min(200, Math.max(1, parseInt(String(req.query.limit), 10) || 50)) : 50;
    const rows = await this.workflowRepo.listRunsByWorkspace(req.ctx.workspaceId, {
      workflowId, status: status as never, limit,
    });
    res.json(ApiResponse.success({ runs: rows }));
  }

  async listSteps(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const runId = String(req.params.runId || '');
    if (!runId) { res.status(400).json(ApiResponse.problemDetails('run-required', 'Bad Request', 400, 'run id required', req.path)); return; }
    const rows = await this.workflowRepo.listStepRuns(req.ctx.workspaceId, runId);
    res.json(ApiResponse.success({ steps: rows }));
  }

  async resumeRun(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const runId = String(req.params.runId || '');
    if (!runId) { res.status(400).json(ApiResponse.problemDetails('run-required', 'Bad Request', 400, 'run id required', req.path)); return; }
    const runner = this.runnerProvider();
    if (!runner) {
      res.status(503).json(ApiResponse.problemDetails('runner-unavailable', 'Service Unavailable', 503,
        'workflow runner not started — no per-workspace NATS bus pool (NATS_OPERATOR_SEED unset)', req.path)); return;
    }
    try {
      const issued = await runner.resumeAfterGate(req.ctx.workspaceId, runId);
      if (!issued) {
        res.status(409).json(ApiResponse.problemDetails('run-not-gated', 'Conflict', 409,
          'resume only applies to runs in status=gated', req.path)); return;
      }
      res.json(ApiResponse.success({ resumed: true }));
    } catch (err) {
      if (err instanceof WorkflowRunnerDetachedError) {
        res.status(503).json(ApiResponse.problemDetails('runner-unavailable', 'Service Unavailable', 503, err.message, req.path)); return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const code = /not found/i.test(message) ? 404 : 500;
      res.status(code).json(ApiResponse.problemDetails('resume-failed', 'Resume Failed', code, message, req.path));
    }
  }

  /** POST /v1/workspaces/:wsId/workflow-runs/:runId/replay-from/:stepId
   *
   *  Dispatches a NEW run of the same workflow, with triggerPayload tagged
   *  so the audit trail links the replay to its source. v1 semantics:
   *  the new run walks the workflow from scratch — actual reuse of prior
   *  step outputs is deferred (requires WorkflowRunner support for a
   *  `replay_anchor` skip-ahead, which isn't wired yet). The annotation
   *  in triggerPayload + triggerSource is still high-value for debugging
   *  long workflows because the operator can re-run + watch a single
   *  problem step's behavior end-to-end without a full manual setup. */
  async replayFromStep(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const runId = String(req.params.runId || '');
    const stepId = String(req.params.stepId || '');
    if (!runId) { res.status(400).json(ApiResponse.problemDetails('run-required', 'Bad Request', 400, 'run id required', req.path)); return; }
    if (!stepId) { res.status(400).json(ApiResponse.problemDetails('step-required', 'Bad Request', 400, 'step id required', req.path)); return; }
    const original = await this.workflowRepo.getRun(req.ctx.workspaceId, runId);
    if (!original) { res.status(404).json(ApiResponse.problemDetails('run-not-found', 'Not Found', 404, `run ${runId} not found`, req.path)); return; }
    const runner = this.runnerProvider();
    if (!runner) {
      res.status(503).json(ApiResponse.problemDetails('runner-unavailable', 'Service Unavailable', 503,
        'workflow runner not started — no per-workspace NATS bus pool (NATS_OPERATOR_SEED unset)', req.path)); return;
    }
    try {
      const { runId: newRunId, status } = await runner.createAndStartRun({
        workspaceId: req.ctx.workspaceId,
        workflowId: original.workflowId,
        inputs: original.inputs,
        // Goal spine — a replay serves the same goal the original run did.
        goalId: original.goalId,
        triggerSource: `replay:${req.principal.id}`,
        triggerPayload: {
          replay_anchor: stepId,
          source_run_id: runId,
          // Marker for the runner / future replay-aware execution path. v1
          // ignores this; the runner walks the spec from the start.
          // Documented in the controller's replay-from-step doc.
        },
      });
      res.status(202).json(ApiResponse.success({ runId: newRunId, status, sourceRunId: runId, replayAnchor: stepId }));
    } catch (err) {
      if (err instanceof WorkflowRunnerDetachedError) {
        res.status(503).json(ApiResponse.problemDetails('runner-unavailable', 'Service Unavailable', 503, err.message, req.path)); return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = /not found/i.test(message) ? 404 : 500;
      res.status(status).json(ApiResponse.problemDetails('replay-dispatch-failed', 'Replay Failed', status, message, req.path));
    }
  }

  async cancelRun(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const runId = String(req.params.runId || '');
    if (!runId) { res.status(400).json(ApiResponse.problemDetails('run-required', 'Bad Request', 400, 'run id required', req.path)); return; }
    const row = await this.workflowRepo.getRun(req.ctx.workspaceId, runId);
    if (!row) { res.status(404).json(ApiResponse.problemDetails('run-not-found', 'Not Found', 404, `run ${runId} not found`, req.path)); return; }
    if (row.status === 'success' || row.status === 'failed' || row.status === 'cancelled' || row.status === 'timed_out' || row.status === 'budget_exceeded') {
      res.status(409).json(ApiResponse.problemDetails('run-terminal', 'Conflict', 409, `run is already ${row.status}`, req.path)); return;
    }
    await this.workflowRepo.setRunStatus(req.ctx.workspaceId, runId, 'cancelled', {
      error: { message: `cancelled by ${req.principal.id}` },
    });
    // Abort the in-flight step (+ any parallel children) if the run is executing
    // in this process — makes the cancel responsive instead of waiting for the
    // current step to finish. A run not running here is already cancelled by the
    // PG write above (markStepRunning / claimForResume refuse to (re)start it).
    this.runnerProvider()?.requestCancel(runId);
    res.json(ApiResponse.success({ cancelled: true }));
  }
}
