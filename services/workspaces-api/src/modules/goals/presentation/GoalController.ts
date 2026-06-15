// 🔴 PRESENTATION LAYER — goal CRUD HTTP surface (next-UX P2). Simple CRUD → controller calls the
// repository directly (same shape as MembershipController), no pass-through use-case layer. Every
// route already ran requireRole + workspaceContext, so RLS is bound; the controller validates input,
// stamps the principal as author (NEVER client-set, §178), and maps domain errors to problem+json.

import { Response } from 'express';
import { ApiResponse, IDENTITY_ERROR_CODES, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import type { GoalRepository } from '../domain/GoalRepository';
import { ParentGoalNotFoundError, GOAL_STATUSES, GOAL_KINDS, TERMINAL_STATUSES, type Goal, type GoalStatus, type GoalKind, type GoalAchievement, type GoalMetric, type GoalBoundary, type GoalVerdict, type MetricState } from '../domain/types';
import { gradeVerdict } from '../domain/verdict';
import { validateMetric, evaluateAchievement } from '../domain/metric';
import { validateBoundary, evaluateBoundary } from '../domain/boundary';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Mirrors runtime-api's channel-id grammar (AgentMessagingController CHANNEL_ID_RE) — the goal threads
// a channel by id (global | grp.<uuid> | dm.<…>); the binding is validated here, not constrained in PG.
const CHANNEL_ID_RE = /^[A-Za-z0-9._-]{1,160}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export class GoalController {
  constructor(
    private readonly goals: GoalRepository,
    private readonly logger: Logger,
  ) {}

  private view(g: Goal) {
    return {
      id: g.id,
      parentGoalId: g.parentGoalId,
      kind: g.kind,
      title: g.title,
      detail: g.detail,
      status: g.status,
      charter: g.charter,
      channelId: g.channelId,
      metric: g.metric,
      boundary: g.boundary,
      verdict: g.verdict,
      closedAt: g.closedAt,
      createdByPrincipalId: g.createdByPrincipalId,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    };
  }

  private invalid(res: Response, req: AuthzRequest, requestId: string, detail: string): void {
    res.status(422).json(ApiResponse.validationProblem(detail, req.path, [], requestId));
  }

  async createGoal(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { title, detail, parentGoalId, kind, charter, metric, boundary } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof title !== 'string' || !title.trim()) { this.invalid(res, req, requestId, '`title` is required'); return; }
      if (kind !== undefined && !GOAL_KINDS.includes(kind as GoalKind)) { this.invalid(res, req, requestId, `\`kind\` must be one of: ${GOAL_KINDS.join(', ')}`); return; }
      if (title.length > 255) { this.invalid(res, req, requestId, '`title` must be <= 255 characters'); return; }
      if (detail !== undefined && detail !== null && typeof detail !== 'string') { this.invalid(res, req, requestId, '`detail` must be a string'); return; }
      if (parentGoalId !== undefined && parentGoalId !== null && (typeof parentGoalId !== 'string' || !UUID_RE.test(parentGoalId))) {
        this.invalid(res, req, requestId, '`parentGoalId` must be a uuid'); return;
      }
      if (charter !== undefined && !isObject(charter)) { this.invalid(res, req, requestId, '`charter` must be an object'); return; }
      // The metric is optional (D-GOAL-3). When supplied it's validated to a typed GoalMetric; the
      // achievement VALUE is never accepted here — only the definition (target/comparator/source).
      let goalMetric: GoalMetric | undefined;
      if (metric !== undefined && metric !== null) {
        const v = validateMetric(metric);
        if (!v.ok) { this.invalid(res, req, requestId, v.error); return; }
        goalMetric = v.metric;
      }
      // The boundary is optional (D-GOAL-8). When supplied it's validated to a typed GoalBoundary.
      let goalBoundary: GoalBoundary | undefined;
      if (boundary !== undefined && boundary !== null) {
        const v = validateBoundary(boundary);
        if (!v.ok) { this.invalid(res, req, requestId, v.error); return; }
        goalBoundary = v.boundary;
      }

      const goal = await this.goals.create({
        title: title.trim(),
        detail: (detail as string | undefined) ?? null,
        parentGoalId: (parentGoalId as string | undefined) ?? null,
        kind: kind as GoalKind | undefined,
        charter: charter as Record<string, unknown> | undefined,
        metric: goalMetric,
        boundary: goalBoundary,
        createdByPrincipalId: req.principal?.id ?? null,
      });
      res.status(201).json(ApiResponse.success({ goal: this.view(goal) }, requestId));
    } catch (err) {
      if (err instanceof ParentGoalNotFoundError) { this.invalid(res, req, requestId, err.message); return; }
      this.logger.error('Failed to create goal', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create goal', req.path, requestId));
    }
  }

  async listGoals(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const statusQ = typeof req.query.status === 'string' ? req.query.status : undefined;
      if (statusQ !== undefined && !GOAL_STATUSES.includes(statusQ as GoalStatus)) {
        this.invalid(res, req, requestId, `\`status\` must be one of: ${GOAL_STATUSES.join(', ')}`); return;
      }
      // `parent=root` → top-level only; `parent=<uuid>` → that goal's sub-goals; omitted → all.
      const parentQ = typeof req.query.parent === 'string' ? req.query.parent : undefined;
      let parentGoalId: string | null | undefined;
      if (parentQ === 'root') parentGoalId = null;
      else if (parentQ !== undefined) {
        if (!UUID_RE.test(parentQ)) { this.invalid(res, req, requestId, '`parent` must be "root" or a uuid'); return; }
        parentGoalId = parentQ;
      }
      const kindQ = typeof req.query.kind === 'string' ? req.query.kind : undefined;
      if (kindQ !== undefined && !GOAL_KINDS.includes(kindQ as GoalKind)) {
        this.invalid(res, req, requestId, `\`kind\` must be one of: ${GOAL_KINDS.join(', ')}`); return;
      }
      const goals = await this.goals.list({ status: statusQ as GoalStatus | undefined, parentGoalId, kind: kindQ as GoalKind | undefined });
      res.status(200).json(ApiResponse.success({ goals: goals.map((g) => this.view(g)) }, requestId));
    } catch (err) {
      this.logger.error('Failed to list goals', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list goals', req.path, requestId));
    }
  }

  async listRollups(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const rollups = await this.goals.rollups();
      res.status(200).json(ApiResponse.success({ rollups }, requestId));
    } catch (err) {
      this.logger.error('Failed to compute goal rollups', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to compute goal rollups', req.path, requestId));
    }
  }

  async getGoal(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const goal = await this.goals.findById(req.params.goalId);
      if (!goal) { res.status(404).json(ApiResponse.notFoundProblem('goal', req.params.goalId, req.path, requestId)); return; }
      // The LIVE boundary state — computed from the per-goal spend + the clock (never stored). null when
      // the goal is unbounded. `breached: true` is the pause-and-ask signal (D-GOAL-8).
      const boundaryState = goal.boundary
        ? evaluateBoundary(goal.boundary, await this.goals.goalSpendUsdCents(goal.id), new Date().toISOString())
        : null;
      // The LIVE metric state — the platform reading the goal's number WHILE it's open (internal source →
      // live off the work rows; manual → latest recorded reading), graded the same way close would. Lets
      // the HUB show progress toward the target, not just the closed verdict. null when unmeasured. The
      // VALUE is platform-read here too (§178) — the agent can never reach this read.
      let metricState: MetricState | null = null;
      if (goal.metric) {
        const value = await this.goals.readMetricValue(goal.id, goal.metric);
        metricState = { value, achievement: evaluateAchievement(goal.metric, value) };
      }
      res.status(200).json(ApiResponse.success({ goal: this.view(goal), boundaryState, metricState }, requestId));
    } catch (err) {
      this.logger.error('Failed to get goal', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get goal', req.path, requestId));
    }
  }

  // GET /goals/:goalId/hub — the frame-#f9 HUB read: the threaded windows (recent items per
  // goal_id axis) + the interleaved progress feed, one round-trip. 404s on an unknown goal so
  // the FE can distinguish "empty hub" from "no goal".
  async getHub(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const goal = await this.goals.findById(req.params.goalId);
      if (!goal) { res.status(404).json(ApiResponse.notFoundProblem('goal', req.params.goalId, req.path, requestId)); return; }
      const hub = await this.goals.hub(goal.id);
      res.status(200).json(ApiResponse.success({ hub }, requestId));
    } catch (err) {
      this.logger.error('Failed to read goal hub', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read goal hub', req.path, requestId));
    }
  }

  // GET /goals/:goalId/rollup — the RECURSIVE container rollup: this goal/project's OWN + all its
  // descendants' aggregates (the subtree). For a leaf goal it's just that goal; for a project it sums
  // the whole tree under it. 404s on an unknown goal.
  async getSubtreeRollup(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const goal = await this.goals.findById(req.params.goalId);
      if (!goal) { res.status(404).json(ApiResponse.notFoundProblem('goal', req.params.goalId, req.path, requestId)); return; }
      const rollup = await this.goals.subtreeRollup(goal.id);
      res.status(200).json(ApiResponse.success({ rollup }, requestId));
    } catch (err) {
      this.logger.error('Failed to compute subtree rollup', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to compute subtree rollup', req.path, requestId));
    }
  }

  async updateGoal(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { title, detail, status, charter, channelId, metric, boundary } = (req.body ?? {}) as Record<string, unknown>;
      // (Re)binding the metric/boundary is the self-grading lever — it moves the comparator the
      // platform-read close path measures against (D-GOAL-10). It's a human governance act; an agent
      // principal is 403'd here while the open collaboration fields (title/detail/status/charter/
      // channelId) stay agent-writable. The route is member-level by design, so this guards the
      // sensitive sub-fields without locking the whole PATCH out of the agent's reach.
      if (req.principal?.type === 'agent' && (metric !== undefined || boundary !== undefined)) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem(
          'Rebinding a goal metric or boundary is a human governance act; agents may not self-grade.',
          req.path, requestId, IDENTITY_ERROR_CODES.AGENT_FORBIDDEN));
        return;
      }
      // Mutable local — assignable to the readonly UpdateGoalInput when passed to the repo.
      const patch: { title?: string; detail?: string | null; status?: GoalStatus; charter?: Record<string, unknown>; channelId?: string | null; metric?: GoalMetric | null; boundary?: GoalBoundary | null } = {};
      if (title !== undefined) {
        if (typeof title !== 'string' || !title.trim()) { this.invalid(res, req, requestId, '`title` must be a non-empty string'); return; }
        if (title.length > 255) { this.invalid(res, req, requestId, '`title` must be <= 255 characters'); return; }
        patch.title = title.trim();
      }
      if (detail !== undefined) {
        if (detail !== null && typeof detail !== 'string') { this.invalid(res, req, requestId, '`detail` must be a string or null'); return; }
        patch.detail = detail as string | null;
      }
      if (status !== undefined) {
        if (!GOAL_STATUSES.includes(status as GoalStatus)) { this.invalid(res, req, requestId, `\`status\` must be one of: ${GOAL_STATUSES.join(', ')}`); return; }
        // Terminal statuses are reachable ONLY through close() so a 2-D verdict is always recorded
        // (and `achievement` stays platform-controlled). The open PATCH can re-open but never close.
        if (TERMINAL_STATUSES.includes(status as GoalStatus)) {
          this.invalid(res, req, requestId, `to set status "${status}", close the goal via POST /goals/:id/close so its 2-D verdict is recorded`); return;
        }
        patch.status = status as GoalStatus;
      }
      if (charter !== undefined) {
        if (!isObject(charter)) { this.invalid(res, req, requestId, '`charter` must be an object'); return; }
        patch.charter = charter;
      }
      // channelId: null unbinds the channel; a valid id threads one; omitted leaves it as-is. The id is
      // a soft cross-service link (the channel lives in NATS KV), so we validate its grammar, not existence.
      if (channelId !== undefined) {
        if (channelId === null) patch.channelId = null;
        else if (typeof channelId === 'string' && CHANNEL_ID_RE.test(channelId)) patch.channelId = channelId;
        else { this.invalid(res, req, requestId, '`channelId` must be a valid channel id or null'); return; }
      }
      // metric: null clears the destination; an object (re)binds it (validated); omitted leaves it.
      // Editing the metric is a governance act (D-GOAL-10) — fine for a human member, never the agent.
      if (metric !== undefined) {
        if (metric === null) patch.metric = null;
        else {
          const v = validateMetric(metric);
          if (!v.ok) { this.invalid(res, req, requestId, v.error); return; }
          patch.metric = v.metric;
        }
      }
      // boundary: null clears the guardrails; an object (re)binds them (validated); omitted leaves them.
      if (boundary !== undefined) {
        if (boundary === null) patch.boundary = null;
        else {
          const v = validateBoundary(boundary);
          if (!v.ok) { this.invalid(res, req, requestId, v.error); return; }
          patch.boundary = v.boundary;
        }
      }
      const goal = await this.goals.update(req.params.goalId, patch);
      if (!goal) { res.status(404).json(ApiResponse.notFoundProblem('goal', req.params.goalId, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ goal: this.view(goal) }, requestId));
    } catch (err) {
      this.logger.error('Failed to update goal', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to update goal', req.path, requestId));
    }
  }

  // Close a goal with a 2-D verdict (frame #f9 anno 3). The client supplies ONLY the outcome
  // (done/abandoned) + an optional note; the verdict is computed SERVER-SIDE — completion from the
  // board evidence, achievement platform-read — so neither axis is client/agent-assertable (§178).
  async closeGoal(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { outcome, note } = (req.body ?? {}) as Record<string, unknown>;
      if (outcome !== 'done' && outcome !== 'abandoned') { this.invalid(res, req, requestId, '`outcome` must be "done" or "abandoned"'); return; }
      if (note !== undefined && note !== null && typeof note !== 'string') { this.invalid(res, req, requestId, '`note` must be a string'); return; }

      const existing = await this.goals.findById(req.params.goalId);
      if (!existing) { res.status(404).json(ApiResponse.notFoundProblem('goal', req.params.goalId, req.path, requestId)); return; }

      const shipped = await this.goals.boardProgress(req.params.goalId);
      // ACHIEVEMENT is PLATFORM-READ — the one place allowed to source it. If a metric is bound, read
      // its current value (internal → live off the rollup; manual → latest recorded reading) and grade
      // hit/miss server-side; the request body NEVER supplies the value. No metric ⇒ 'unmeasured'.
      let achievement: GoalAchievement = 'unmeasured';
      let metricView: GoalVerdict['metric'] = null;
      if (existing.metric) {
        const reading = await this.goals.readMetricValue(existing.id, existing.metric);
        achievement = evaluateAchievement(existing.metric, reading);
        if (reading !== null) metricView = { key: existing.metric.key, label: existing.metric.label, value: reading };
      }
      const verdict = gradeVerdict({ outcome, shipped, achievement, metric: metricView, note: (note as string | null | undefined) ?? null });

      const goal = await this.goals.close(req.params.goalId, outcome, verdict, req.principal?.id ?? null);
      if (!goal) { res.status(404).json(ApiResponse.notFoundProblem('goal', req.params.goalId, req.path, requestId)); return; }
      res.status(200).json(ApiResponse.success({ goal: this.view(goal) }, requestId));
    } catch (err) {
      this.logger.error('Failed to close goal', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to close goal', req.path, requestId));
    }
  }

  // POST /goals/:goalId/metric/readings — record a trusted reading for a manual/connector-sourced
  // metric. This is the PLATFORM writing a measured value (a human, or a connector job) — NOT the agent
  // grading itself: there is no MCP tool for this, so a model can never reach it. The close path reads
  // the latest reading; recording one here is what lets `achievement` light up for external metrics.
  async recordMetricReading(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const { value, source } = (req.body ?? {}) as Record<string, unknown>;
      if (typeof value !== 'number' || !Number.isFinite(value)) { this.invalid(res, req, requestId, '`value` must be a finite number'); return; }
      const src = source === undefined ? 'manual' : source;
      if (typeof src !== 'string' || !src.trim() || src.length > 60) { this.invalid(res, req, requestId, '`source` must be a string <= 60 characters'); return; }

      const reading = await this.goals.recordReading(req.params.goalId, value, src.trim(), req.principal?.id ?? null);
      if (!reading) { res.status(404).json(ApiResponse.notFoundProblem('goal', req.params.goalId, req.path, requestId)); return; }
      res.status(201).json(ApiResponse.success({ reading }, requestId));
    } catch (err) {
      this.logger.error('Failed to record metric reading', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to record metric reading', req.path, requestId));
    }
  }
}
