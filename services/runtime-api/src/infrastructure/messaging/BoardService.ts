// 🟡 INFRASTRUCTURE LAYER — work-board (tasks · approvals · feature-pipeline workflows) over JetStream KV.
//
// Carved out of NatsAgentMessagingGateway per MESSAGING-INFRASTRUCTURE-CLEANUP.md §7 G-MSG-E7.
// The gateway keeps a 1-line delegator per public method so the AgentMessagingGateway interface
// surface is unchanged; SopSweeper reads tasks/approvals through this service too (via
// `readTasks` + `collect`), so the alive-aware KV scan has a single owner.
//
// Why a port for hireFlow — the HireFlowCoordinator is constructed AFTER this service today
// (setter-injected pre-Phase-6 boundary tightening). A lazy `() => HireFlowPort | undefined`
// provider lets `resolveApproval` resolve it at call time without a construction-order trap.

import { promises as fs } from 'fs';
import { appEnv } from '../config/environment';
import type { EventEmitter } from 'events';
import { StringCodec, DeliverPolicy, KvWatchInclude, type KV, type KvEntry } from 'nats';
import { consumeJetStream } from './consumeJetStream';
import { v4 as uuidv4 } from 'uuid';
import {
  kvKey,
  kvPrefix,
  parseKvKey,
  createLogger,
  isAliveKvEntry,
  type Approval,
} from '@nomik/platform';
import {
  Task,
  BoardTaskUpdatedEvent,
  BOARD_TASK_UPDATED_SUBJECT,
  TASKS_BUCKET,
  FLOOR_BUCKET,
  FLOOR_TTL_MS,
  WIDGETS_BUCKET,
  SYSTEM_BOARD_SENDER,
  openDependencyBlockers,
  wouldFormDependencyCycle,
  taskOwners,
  taskReviewers,
} from '../../domain/messaging/Board';
import {
  Workflow,
  WorkflowStage,
  DEFAULT_PIPELINE,
  PipelineStage,
} from '../../domain/messaging/Workflow';
import { GLOBAL_CHANNEL_ID } from '../../domain/messaging/Channel';
import type { AgentEvent } from '../../domain/messaging/AgentEvent';
import { requireOperator } from './operatorContext';
import type { KvBucketFactory } from './KvBucketFactory';
import type { WorkspaceNats } from './NatsConnectionProvider';
import type { HireFlowPort } from '../../application/hire/HireFlowCoordinator';
import { onLoopDeath } from './loopDeath';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'BoardService' });

export interface BoardIdentity {
  wsId(): string;
  aliasOf(id: string): string;
}

export interface BoardDeps {
  /** Phase γ — `envelopeOverlay` carries typed inbox-envelope fields
   *  (`type:'approval_resolved'` + `approvalId` + `decision` + ...) so the
   *  resolved-approval wake reaches the agent as STRUCTURED state, not prose.
   *  Optional; legacy callers (task notices, hire notes) keep prose-only. */
  notifyBoard: (
    to: string,
    content: string,
    channelId?: string,
    envelopeOverlay?: Record<string, unknown>,
  ) => Promise<void>;
  postToChannel: (channelId: string, from: string, content: string) => Promise<unknown>;
  hireFlow: () => HireFlowPort | undefined;
  /** Phase γ — per-workspace JetStream publish for the canonical approval
   *  transition event (D-AP-10). Closes R2 (operator KV-resolve previously
   *  didn't publish; the WorkflowRunner had to poll on a 5s timer).
   *  Best-effort: a publish failure is logged + swallowed (the KV resolve
   *  already committed; the subscriber's next poll catches up). Subject:
   *    - `t.<ws>.agents.approval.transition`
   */
  publishApprovalEvent?: (subject: string, payload: Record<string, unknown>) => Promise<void>;
  /** next-UX P3 — per-workspace JetStream publish of the canonical `board.task.updated` event onto the
   *  AGENT_BOARD bus. Symmetric with the in-container MCP writer + WorkflowRunner: it lets a HOST-side
   *  task write (operator drag-to-move / seed) reach the workspaces-api BoardTaskProjector → the
   *  workspace.board_task read-model the Board surface polls. Best-effort — KV is the durable truth. */
  publishBoardEvent?: (subject: string, payload: BoardTaskUpdatedEvent) => Promise<void>;
}

export class BoardService {
  private readonly sc = StringCodec();

  constructor(
    private readonly kv: KvBucketFactory,
    private readonly emitter: EventEmitter,
    private readonly identity: BoardIdentity,
    private readonly deps: BoardDeps,
  ) {}

  private async kvCollect<T>(kv: KV, wsId: string): Promise<T[]> {
    const sc = this.sc;
    const prefix = kvPrefix(wsId);
    const keys: string[] = [];
    try { const iter = await kv.keys(); for await (const k of iter) if (k.startsWith(prefix)) keys.push(k); } catch { return []; }
    const out: T[] = [];
    for (const k of keys) {
      try {
        const e = await kv.get(k);
        if (isAliveKvEntry(e)) out.push(JSON.parse(sc.decode(e.value)) as T);
      } catch { /* skip bad/removed entry */ }
    }
    return out;
  }

  // Fold a (possibly legacy-scalar) KV row into the canonical array shape so the API + prompt only ever
  // see owners[]/reviewers[]. Old rows carrying scalar owner/reviewer/assignees are migrated in place.
  private normalizeTask(t: Task): Task {
    t.owners = taskOwners(t);
    t.reviewers = taskReviewers(t);
    const legacy = t as Task & { owner?: string; reviewer?: string; assignees?: string[] };
    delete legacy.owner; delete legacy.reviewer; delete legacy.assignees;
    return t;
  }

  // ── read paths ─────────────────────────────────────────────────────────────
  async listTasks(): Promise<Task[]> {
    const wsId = this.identity.wsId();
    const tasks = await this.kvCollect<Task>(await this.kv.tasks(wsId), wsId);
    return tasks.map((t) => this.normalizeTask(t)).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  // Public so SopSweeper (sweepStalledTasks) + DeliveryService (situation-header readTasks dep) can use it.
  async readTasks(wsId: string): Promise<Task[]> {
    return (await this.kvCollect<Task>(await this.kv.tasks(wsId), wsId)).map((t) => this.normalizeTask(t));
  }

  async listApprovals(): Promise<Approval[]> {
    // APPROVAL-SOTA ⑤ — ONE ledger. The operator board reads approvals from PG only.
    // Connector / workflow / adhoc approvals reach the FE via the workspaces-api PG poll
    // (useUnifiedApprovals) + the board_approval_fanout transition push; the only thing
    // this runtime-api board GET still contributes is the PENDING hire queue, re-derived
    // from the durable hire_requests aggregate (no KV read — that ledger is retired).
    const wsId = this.identity.wsId();
    try {
      return (await this.deps.hireFlow()?.listOpenHireApprovals(wsId)) ?? [];
    } catch (e) {
      logger.warn('listApprovals: durable hire-approval projection failed', e);
      return [];
    }
  }

  // SopSweeper.sweepPendingApprovals enumerates approvals through the same alive-aware collector;
  // expose the helper publicly so the sweeper doesn't need to duplicate the prefix/keys walk.
  collect<T>(kv: KV, wsId: string): Promise<T[]> {
    return this.kvCollect<T>(kv, wsId);
  }

  // ── dependency graph ───────────────────────────────────────────────────────
  /** Ids among `deps` whose task is still open (not 'done'). A missing/deleted dep counts as satisfied.
   *  The board integrity rail (SELF-ORCHESTRATION-PROTOCOL §board): used to block marking a task 'done'
   *  while it has open cross-board blockers, on every done-write path (operator update + auto roll-up). */
  private async openDependencies(wsId: string, deps?: string[]): Promise<string[]> {
    if (!deps?.length) return [];
    const byId = new Map((await this.readTasks(wsId)).map((t) => [t.id, t] as const));
    return openDependencyBlockers(deps, byId).map((id) => `${id} (${byId.get(id)?.state})`);
  }

  /** True if setting `taskId`.dependsOn = `newDeps` would close a dependency cycle (would deadlock the
   *  done-hard-block). Writers reject it. Only meaningful on UPDATE — a new task has no dependents. */
  private async wouldCycleDepend(wsId: string, taskId: string, newDeps: string[]): Promise<boolean> {
    if (!newDeps.length) return false;
    const byId = new Map((await this.readTasks(wsId)).map((t) => [t.id, t] as const));
    return wouldFormDependencyCycle(taskId, newDeps, byId);
  }

  /** When every child of a parent task is done, mark the parent done too (idempotent). */
  private async rollUpParent(wsId: string, parentId: string): Promise<void> {
    const sc = this.sc;
    const tasksKv = await this.kv.tasks(wsId);
    const all = await this.readTasks(wsId);
    const children = all.filter((t) => t.parentTaskId === parentId);
    if (children.length === 0 || !children.every((c) => c.state === 'done')) return;
    const e = await tasksKv.get(kvKey(wsId, parentId));
    if (!isAliveKvEntry(e)) return;
    const parent: Task = JSON.parse(sc.decode(e.value));
    if (parent.state === 'done') return; // idempotent (writing the parent re-fires the watch → recurses up)
    // Integrity rail: don't auto-done an epic that still has open cross-board blockers, even if all its
    // sub-tasks are done — its dependsOn must clear first (same rule as the explicit done paths).
    if ((await this.openDependencies(wsId, parent.dependsOn)).length) return;
    const now = new Date().toISOString();
    parent.state = 'done';
    parent.updatedAt = now;
    parent.log.push({ ts: now, by: SYSTEM_BOARD_SENDER, event: 'auto_done', note: 'all sub-tasks done' });
    await tasksKv.update(kvKey(wsId, parentId), sc.encode(JSON.stringify(parent)), e.revision);
  }

  // ── mutations ──────────────────────────────────────────────────────────────
  // APPROVAL-SOTA ④/⑤ — BoardService.resolveApproval is REMOVED. There is ONE resolve
  // endpoint, on workspaces-api (the PG system-of-record); the hire half is driven
  // synchronously by HireApprovalResolver → /_s2s/hire/provision. No KV resolve path.

  /**
   * Operator (human-in-the-loop) edit of a task: move it between states (drag-drop) or change fields.
   * Revision-checked so it never silently clobbers a concurrent agent write. Appends a `by:operator`
   * log entry, posts a notice into the task's linked channel, and pings the owning agent's inbox.
   */
  async updateTask(
    id: string,
    patch: Partial<Pick<Task, 'state' | 'title' | 'details' | 'priority' | 'owners' | 'reviewers' | 'dependsOn'>>,
    by: string,
  ): Promise<Task> {
    const sc = this.sc;
    const wsId = this.identity.wsId();
    const tasksKv = await this.kv.tasks(wsId);
    const e = await tasksKv.get(kvKey(wsId, id));
    if (!isAliveKvEntry(e)) throw new Error(`No task ${id}`);
    const task: Task = JSON.parse(sc.decode(e.value));

    // Integrity rail (same as the agent path, SELF-ORCHESTRATION-PROTOCOL §board): an epic/task can't be
    // marked done while a cross-board blocker it depends-on is still open — so 'done' never lies, on the
    // operator path too. Uses the EFFECTIVE deps (the ones set in THIS patch, else the current set).
    if (patch.state === 'done') {
      const open = await this.openDependencies(wsId, patch.dependsOn ?? task.dependsOn);
      if (open.length) throw new Error(`[blocked] task ${id} depends on still-open task(s): ${open.join(', ')} — finish or unlink them before marking it done.`);
    }

    const aliases = (ids: string[]) => (ids.length ? ids.map((x) => '@' + this.identity.aliasOf(x)).join(',') : 'none');
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    const changes: string[] = [];
    if (patch.state && patch.state !== task.state) { changes.push(`${task.state} → ${patch.state}`); task.state = patch.state; }
    if (patch.priority && patch.priority !== task.priority) { changes.push(`priority → ${patch.priority}`); task.priority = patch.priority; }
    if (patch.title !== undefined && patch.title.trim() && patch.title !== task.title) { changes.push('title'); task.title = patch.title.trim(); }
    if (patch.details !== undefined && patch.details !== task.details) { changes.push('details'); task.details = patch.details; }
    if (patch.owners !== undefined && !sameSet(patch.owners, taskOwners(task))) { task.owners = patch.owners; delete (task as Task & { owner?: string }).owner; changes.push(`owners → ${aliases(patch.owners)}`); }
    if (patch.reviewers !== undefined && !sameSet(patch.reviewers, taskReviewers(task))) { task.reviewers = patch.reviewers; delete (task as Task & { reviewer?: string }).reviewer; changes.push(`reviewers → ${aliases(patch.reviewers)}`); }
    if (patch.dependsOn !== undefined && !sameSet(patch.dependsOn, task.dependsOn ?? [])) {
      if (await this.wouldCycleDepend(wsId, id, patch.dependsOn)) throw new Error(`[blocked] setting dependsOn on ${id} would create a dependency cycle — pick non-circular blockers.`);
      task.dependsOn = patch.dependsOn; changes.push(`dependsOn → ${patch.dependsOn.join(',') || 'none'}`);
    }
    if (changes.length === 0) return task; // no-op — nothing to write or announce

    const now = new Date().toISOString();
    task.updatedAt = now;
    task.log.push({ ts: now, by, event: 'operator_update', note: changes.join('; ') });
    await tasksKv.update(kvKey(wsId, id), sc.encode(JSON.stringify(task)), e.revision);
    await this.publishTaskUpdated(task, 'updated'); // mirror the read-model so the Board surface reflects the move

    // Notify the channel this task is linked to (visible in its timeline) + ping the owning agents' inboxes.
    const summary = `📋 Operator updated task "${task.title}" (${id}): ${changes.join('; ')}.`;
    try { await this.deps.postToChannel(task.channelId, requireOperator().principalId, summary); } catch (err) { logger.warn(`task-update channel notify failed for ${task.channelId}`, err); }
    for (const owner of taskOwners(task)) { try { await this.deps.notifyBoard(owner, summary, task.channelId); } catch { /* best effort */ } }
    return task;
  }

  /** Publish the canonical `board.task.updated` event (Board.ts contract) onto this workspace's
   *  AGENT_BOARD bus so the workspaces-api BoardTaskProjector mirrors a HOST-side write into the
   *  workspace.board_task read-model — the source the next-UX Board surface polls. Without it, a host
   *  write reached KV + the live events-WS but never the read-model, so a human drag-to-move would
   *  snap back on the next poll. Best-effort: KV is the durable truth; a miss self-heals on next write. */
  private async publishTaskUpdated(task: Task, event: BoardTaskUpdatedEvent['event']): Promise<void> {
    const publish = this.deps.publishBoardEvent;
    if (!publish) return;
    const wsId = this.identity.wsId();
    const payload: BoardTaskUpdatedEvent = {
      taskId: task.id,
      workspaceId: wsId,
      state: task.state,
      event,
      ts: task.updatedAt,
      task,
      ...(task.workflowRunId ? { workflowRunId: task.workflowRunId } : {}),
      ...(task.workflowStepId ? { workflowStepId: task.workflowStepId } : {}),
    };
    await publish(BOARD_TASK_UPDATED_SUBJECT(wsId), payload).catch(() => { /* best-effort; KV already committed */ });
  }

  // ── P4: feature pipeline (claim-based scaffolding over the board) ──────────
  /** Active pipeline: SQUAD_PIPELINE_JSON (inline) or SQUAD_PIPELINE_FILE (mounted), else the built-in
   *  default. The env/fs read lives here in infrastructure — the domain (Workflow.ts) stays pure (P8). */
  private async loadPipeline(): Promise<PipelineStage[]> {
    try { if (appEnv.squad.pipelineJson) return JSON.parse(appEnv.squad.pipelineJson); } catch { /* fall through */ }
    try { if (appEnv.squad.pipelineFile) return JSON.parse(await fs.readFile(appEnv.squad.pipelineFile, 'utf8')); } catch { /* fall through */ }
    return DEFAULT_PIPELINE;
  }

  // Create a board task from the supervisor (system.board) and notify the assignee. Mirrors the
  // in-container MCP board_task_create so both writers honor the Board.ts contract.
  private async createBoardTask(input: {
    title: string; details: string; acceptance: string[]; channelId: string; owner?: string; parentTaskId?: string;
    dependsOn?: string[]; createdBy?: string;
    priority?: 'low' | 'medium' | 'high'; goalId?: string;
  }): Promise<Task> {
    const sc = this.sc;
    const wsId = this.identity.wsId();
    const tasksKv = await this.kv.tasks(wsId);
    const id = `t-${uuidv4()}`;
    const now = new Date().toISOString();
    const task: Task = {
      id, title: input.title, details: input.details, acceptanceCriteria: input.acceptance,
      channelId: input.channelId, parentTaskId: input.parentTaskId, dependsOn: input.dependsOn,
      ...(input.goalId ? { goalId: input.goalId } : {}), // goal spine — rides KV → board_task.goal_id
      owners: input.owner ? [input.owner] : [], reviewers: [],
      state: input.owner ? 'claimed' : 'open', priority: input.priority ?? 'medium', artifacts: [],
      log: [{ ts: now, by: SYSTEM_BOARD_SENDER, event: 'created', note: input.owner ? `assigned to ${input.owner}` : 'pipeline stage' }],
      createdBy: input.createdBy ?? SYSTEM_BOARD_SENDER, createdAt: now, updatedAt: now,
    };
    await tasksKv.create(kvKey(wsId, id), sc.encode(JSON.stringify(task)));
    await this.publishTaskUpdated(task, 'created'); // surface host-seeded tasks on the board read-model
    if (input.owner) {
      await this.deps.notifyBoard(input.owner, `Pipeline stage assigned: task ${id} "${task.title}". Acceptance: ${input.acceptance.join('; ') || '(none)'}. Claim and complete it (board_task_update → done) to advance the pipeline.`, input.channelId);
    }
    return task;
  }

  // Operator seeds a board task/epic (HITL, D-SOP board): reuses the createBoardTask writer with the
  // operator as createdBy; channelId defaults to the GLOBAL board. The board KV watcher relays it to the
  // UI live. The fleet then decomposes + claims (seed-anywhere → whoever-claims-decomposes, backstopped
  // by stall escalation D-SOP-3 if it sits unclaimed).
  async createTask(input: { title: string; details?: string; acceptance?: string[]; channelId?: string; priority?: 'low' | 'medium' | 'high'; parentTaskId?: string; dependsOn?: string[]; goalId?: string }, by: string): Promise<Task> {
    return this.createBoardTask({
      title: input.title, details: input.details ?? '', acceptance: input.acceptance ?? [],
      channelId: input.channelId || GLOBAL_CHANNEL_ID, priority: input.priority,
      parentTaskId: input.parentTaskId, dependsOn: input.dependsOn, createdBy: by, goalId: input.goalId,
    });
  }

  // Open stage `i`: create the stage task UNCLAIMED + announce it to the channel so the right specialist
  // CLAIMS it (the host scaffolds the sequence; the agents own who/how — P2.1). Mark the stage active.
  private async openStage(wsId: string, wf: Workflow, i: number): Promise<void> {
    const meta = (await this.loadPipeline())[i];
    const task = await this.createBoardTask({
      title: `${meta.titlePrefix}: ${wf.title}`,
      details: `${wf.details}\n\n(Stage ${i + 1}/${wf.stages.length} — ${meta.name} — of pipeline ${wf.id}. ` +
        `Best fit: a ${meta.name} specialist — claim it with board_task_claim if that's you.)`,
      acceptance: meta.acceptance.map((s) => s.replace(/\{title\}/g, wf.title)),
      channelId: wf.channelId, priority: 'high', // owner omitted → state:'open' (unclaimed)
    });
    await this.deps.postToChannel(wf.channelId, SYSTEM_BOARD_SENDER,
      `📋 Pipeline "${wf.title}" — stage ${i + 1}/${wf.stages.length} (${meta.name}) is OPEN on the board (${task.id}). A ${meta.name} specialist: claim it.`)
      .catch((e) => logger.warn('stage announce failed', e));
    wf.stages[i].taskId = task.id;
    wf.stages[i].state = 'active';
    wf.currentStage = i;
    wf.updatedAt = new Date().toISOString();
  }

  async startWorkflow(input: { title: string; details?: string; channelId?: string }): Promise<Workflow> {
    const id = `wf-${uuidv4()}`;
    const now = new Date().toISOString();
    const stages: WorkflowStage[] = (await this.loadPipeline()).map((s) => ({ name: s.name, roleMatch: s.roleMatch, state: 'pending' as const }));
    const wf: Workflow = {
      id, title: input.title.trim(), details: (input.details ?? '').trim(),
      channelId: input.channelId || GLOBAL_CHANNEL_ID, stages, currentStage: 0, state: 'running', createdAt: now, updatedAt: now,
    };
    const wsId = this.identity.wsId();
    await this.openStage(wsId, wf, 0); // create + assign the spec task
    const workflowsKv = await this.kv.workflows(wsId);
    await workflowsKv.create(kvKey(wsId, id), this.sc.encode(JSON.stringify(wf)));
    this.emitWorkflowEvent(wf, 'started');
    return wf;
  }

  async listWorkflows(): Promise<Workflow[]> {
    const wsId = this.identity.wsId();
    const wfs = await this.kvCollect<Workflow>(await this.kv.workflows(wsId), wsId);
    return wfs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }

  // A stage task reached `done` → mark the stage done and either open the next stage or finish.
  private async advanceWorkflows(wsId: string, task: Task): Promise<void> {
    if (task.state !== 'done') return;
    const workflowsKv = await this.kv.workflows(wsId);
    const wfs = await this.kvCollect<Workflow>(workflowsKv, wsId);
    for (const wf of wfs) {
      if (wf.state !== 'running') continue;
      const i = wf.currentStage;
      const stage = wf.stages[i];
      if (!stage || stage.taskId !== task.id || stage.state === 'done') continue;
      stage.state = 'done';
      if (i + 1 < wf.stages.length) {
        await this.openStage(wsId, wf, i + 1);
        this.emitWorkflowEvent(wf, `${stage.name}→${wf.stages[i + 1].name}`);
      } else {
        wf.state = 'done';
        wf.updatedAt = new Date().toISOString();
        this.emitWorkflowEvent(wf, 'completed');
      }
      const e = await workflowsKv.get(kvKey(wsId, wf.id));
      // Workflow deleted concurrently between the kvCollect iteration above and this re-read → nothing
      // to CAS-update; bail out cleanly. Surfaced by tsc strict-null after KvBucketFactory got typed
      // (round-5 cleanup); pre-typing this null-deref would throw + terminate the watch loop.
      if (!e) return;
      await workflowsKv.update(kvKey(wsId, wf.id), this.sc.encode(JSON.stringify(wf)), e.revision).catch(() => {});
      return; // a task belongs to at most one workflow stage
    }
  }

  private emitWorkflowEvent(wf: Workflow, event: string): void {
    this.emitter.emit('event', {
      ts: wf.updatedAt,
      kind: 'workflow',
      channelId: wf.channelId,
      event,
      detail: { workflow: wf },
    } as AgentEvent);
  }

  // ── KV watcher ─────────────────────────────────────────────────────────────
  // Watch this workspace's KV buckets and fan changes out as normalized AgentEvents (reusing the
  // existing events WS). Registered once per workspace from the pool bootstrap. The frontend
  // renders #board / approval prompt / raised-hand chip from these. Each KV is workspace-account-
  // scoped, so a watch event here belongs to THIS workspace by construction; parseKvKey still
  // strips the legacy `<wsId>.<id>` prefix that the agent writers stamp on the key (kvKey helper).
  async watchBoard(ws: WorkspaceNats): Promise<void> {
    const wsId = ws.workspaceId;
    const sc = ws.sc;
    const js = ws.jetstream();
    const tasksKv = await js.views.kv(TASKS_BUCKET, { history: 1 });
    const floorKv = await js.views.kv(FLOOR_BUCKET, { history: 1, ttl: FLOOR_TTL_MS });
    const widgetsKv = await js.views.kv(WIDGETS_BUCKET, { history: 1 });
    const parse = <T>(e: KvEntry | null | undefined): T | null => {
      try { return isAliveKvEntry(e) ? (JSON.parse(sc.decode(e.value)) as T) : null; } catch { return null; }
    };

    (async () => {
      const w = await tasksKv.watch();
      for await (const e of w) {
        const parsed = parseKvKey(e?.key ?? '');
        if (!parsed) continue;
        const t = parse<Task>(e);
        if (!t) continue;
        const owners = taskOwners(t);
        this.emitter.emit('event', {
          ts: t.updatedAt || new Date().toISOString(),
          kind: 'board',
          workspaceId: wsId, // direct filter, no resolver round-trip
          agentId: owners[0],
          channelId: t.channelId,
          event: t.state,
          detail: t,
        } as AgentEvent);
        // P4 supervisor: a stage task reaching `done` advances its feature pipeline.
        if (t.state === 'done') this.advanceWorkflows(parsed.wsId, t).catch(() => {});
        // Decomposition: a child reaching `done` may auto-complete its parent (all siblings done).
        if (t.state === 'done' && t.parentTaskId) void this.rollUpParent(parsed.wsId, t.parentTaskId);
      }
    })().catch(onLoopDeath('watchBoard.tasks', { wsId }));

    // APPROVAL-SOTA ⑤ — the legacy KV approval read-shadow watch is RETIRED. The board's
    // live approval fan-out is now PG-only via the board_approval_fanout consumer below.

    // NDB-0 (approval KV→PG drain) — the steady-state approval fan-out: PG-born approvals
    // announce on the canonical transition bus (AGENT_APPROVAL_EVENTS) with the FULL record
    // attached (ApprovalNotifier), so the operator badge/card updates live without polling.
    // The KV watch above stays for ONE release as the read-shadow; a backfilled row may emit
    // on both paths — harmless for a UI fan-out. Events without `record` (WorkflowRunner's
    // own publishes) are skipped: the FE's PG poll covers them.
    await consumeJetStream({
      ws,
      stream: 'AGENT_APPROVAL_EVENTS',
      durable: 'board_approval_fanout',
      filterSubject: `t.${wsId}.agents.approval.transition`,
      deliverPolicy: DeliverPolicy.New,
      label: 'boardApprovalFanout',
      handleMessage: async (m) => {
        let ev: any = null;
        try { ev = JSON.parse(sc.decode(m.data)); } catch { return; } // malformed — ack
        const ap = ev?.record;
        if (!ap?.id) return;
        this.emitter.emit('event', {
          ts: ap.decidedAt || ap.createdAt || new Date().toISOString(),
          kind: 'approval',
          workspaceId: wsId,
          agentId: ap.requesterId,
          event: ap.status,
          detail: ap,
        } as AgentEvent);
      },
    });

    // W-5 — living-widget liveness. widget_post/widget_update write the canonical doc into the
    // per-workspace AGENT_WIDGETS KV; an UPDATE (version ≥ 2) fans out here as a normalized
    // `kind:'widget'` AgentEvent so the FE overlays the rendered surface in place by widget id
    // (preserve seq/position; never rewrite the durable channel message). The v1 SEED is skipped:
    // it already reaches the FE via the durable channel message (widget_post → deliverToInbox) and
    // is hydrated on reload via `getWidget`, so this bus carries deltas only. `UpdatesOnly` skips the
    // boot-time replay of the whole (persistent) bucket. This is the generalization of the shipped
    // approval-transition push: same watch→emit→events-WS lane, a second `kind` alongside `approval`.
    (async () => {
      const w = await widgetsKv.watch({ include: KvWatchInclude.UpdatesOnly });
      for await (const e of w) {
        if (!parseKvKey(e?.key ?? '')) continue;
        const entry = parse<{ widgetId?: string; version?: number; doc?: unknown }>(e);
        if (!entry?.widgetId || !entry.doc) continue; // DEL/PURGE or malformed → not a liveness update
        if ((entry.version ?? 1) <= 1) continue; // v1 seed rides the durable message + hydrate, not this bus
        this.emitter.emit('event', {
          ts: new Date().toISOString(),
          kind: 'widget',
          workspaceId: wsId, // direct filter, no resolver round-trip (PR4 events-WS contract)
          detail: { id: entry.widgetId, version: entry.version, doc: entry.doc },
        } as AgentEvent);
      }
    })().catch(onLoopDeath('watchBoard.widgets', { wsId }));

    // Connector Plane — push connector activation/revocation to the FE so in-chat connect cards flip
    // from the SOURCE OF TRUTH (the workspace bindings) instantly, with NO agent / widget-KV path.
    // workspaces-api publishes core pub/sub `t.<ws>.connector.{activated,revoked}` on this account
    // (ConnectorActivation/RevocationPublisher); we re-emit a normalized `kind:'connector'` AgentEvent
    // that the FE's useConnectorActivationSync turns into a bindings-query invalidation. Core sub is
    // at-most-once — a reconnect-flap miss is covered by the FE's bounded poll-while-connecting.
    (async () => {
      const sub = ws.connection().subscribe(`t.${wsId}.connector.*`);
      for await (const m of sub) {
        const status = m.subject.split('.').pop(); // activated | revoked | (other connector.* subjects)
        if (status !== 'activated' && status !== 'revoked') continue;
        let kindName: string | undefined;
        try { kindName = (JSON.parse(sc.decode(m.data)) as { kind?: string })?.kind; } catch { /* malformed → still signal a refetch */ }
        this.emitter.emit('event', {
          ts: new Date().toISOString(),
          kind: 'connector',
          workspaceId: wsId, // direct filter, no resolver round-trip (PR4 events-WS contract)
          event: status,
          detail: { kind: kindName, status },
        } as AgentEvent);
      }
    })().catch(onLoopDeath('watchBoard.connectors', { wsId }));

    // Records Plane — push a membership-BLIND liveness signal so every open record view refetches live
    // (RECORDS-NOTION-GRADE-SPEC §7.4). workspaces-api core-publishes `t.<ws>.records.changed` with IDS ONLY
    // ({ objectType, recordId, op }); we re-emit a normalized `kind:'record'` AgentEvent the FE turns into a
    // records-list query invalidation. Core sub = at-most-once; a flap miss is covered by the FE refetch cadence.
    (async () => {
      const sub = ws.connection().subscribe(`t.${wsId}.records.changed`);
      for await (const m of sub) {
        let payload: { objectType?: string; recordId?: string; op?: string } = {};
        try { payload = JSON.parse(sc.decode(m.data)); } catch { /* malformed → still signal a refetch */ }
        if (!payload.objectType) continue;
        this.emitter.emit('event', {
          ts: new Date().toISOString(),
          kind: 'record',
          workspaceId: wsId, // direct filter, no resolver round-trip (events-WS contract)
          event: payload.op,
          detail: { objectType: payload.objectType, recordId: payload.recordId },
        } as AgentEvent);
      }
    })().catch(onLoopDeath('watchBoard.records', { wsId }));

    (async () => {
      const w = await floorKv.watch();
      for await (const e of w) {
        const parsed = parseKvKey(e?.key ?? '');
        if (!parsed) continue;
        if (!isAliveKvEntry(e)) {
          // DEL/PURGE/TTL-expiry → the floor for this channel was released. The `key`
          // we expose downstream is the post-prefix `<channelId>` part.
          this.emitter.emit('event', {
            ts: new Date().toISOString(), kind: 'floor',
            workspaceId: wsId,
            channelId: parsed.id,
            event: 'released',
          } as AgentEvent);
          continue;
        }
        const token = parse<{ channelId: string; holder: string; intent: string; expiresAt: string }>(e);
        if (!token) continue;
        this.emitter.emit('event', {
          ts: new Date().toISOString(), kind: 'floor',
          workspaceId: wsId,
          agentId: token.holder, channelId: token.channelId,
          event: 'raised', detail: token,
        } as AgentEvent);
      }
    })().catch(onLoopDeath('watchBoard.floor', { wsId }));

    logger.debug(`watchBoard installed for ws=${wsId}`);
  }
}
