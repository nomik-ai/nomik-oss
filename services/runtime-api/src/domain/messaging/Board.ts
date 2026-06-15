// 🔵 DOMAIN LAYER - Shared work-board models.
//
// The blackboard that turns a multi-agent CHAT into a multi-agent WORKFLOW. These shapes are the
// CONTRACT shared by two independent codebases — the in-container MCP server (plain CJS, writer)
// and this host gateway (reader/watcher). Both open the same JetStream KV buckets:
//   AGENT_TASKS     key t-<uuid> → Task
//   AGENT_APPROVALS key a-<uuid> → Approval
//   AGENT_FLOOR     key <channelId> → FloorToken (TTL-expiring)
// See MULTI-AGENT-ORCHESTRATION-DESIGN.md §6C.3. A drift on either side breaks the board.

export type TaskState = 'open' | 'claimed' | 'in_progress' | 'in_review' | 'done' | 'blocked';

export interface TaskLogEntry {
  ts: string;
  by: string;
  event: string;
  note?: string;
}

export interface Task {
  id: string; // "t-<uuid>"
  title: string;
  details: string;
  acceptanceCriteria: string[];
  channelId: string; // which BOARD it belongs to (the scope): 'global' (org-wide) | grp.* (a squad/project room) | dm.*
  parentTaskId?: string; // sub-task linkage — DECOMPOSITION within ONE board (epic → children share this task's channelId)
  // Cross-board DEPENDENCY (distinct from parentTaskId): task ids — often on ANOTHER board — that must
  // reach 'done' before THIS task may be marked done. "Blocked by." Enforced as a hard INTEGRITY rail in
  // the writer (board_task_update rejects state:'done' while any dependsOn task is still open), so a 'done'
  // task can never have open blockers. This is the coherent way to span boards without fragmenting the
  // parent/child hierarchy across channel-scoped views.
  dependsOn?: string[];
  owners?: string[]; // agents accountable/working it (0/1/many). "Keep it to one DRI" is a guidance norm, not a schema constraint.
  reviewers?: string[]; // agents reviewing (0/1/many)
  state: TaskState;
  priority: 'low' | 'medium' | 'high';
  artifacts: string[]; // canonical /workspace/projects/... paths
  log: TaskLogEntry[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  // ── D-WF-7 — Workflow back-reference (WS-WORKFLOWS-platform.md) ─────────
  // Set by the WorkflowRunner when a workflow's `board_task` step creates
  // this task. The runner subscribes to t.<ws>.agents.board.task.updated
  // and, when it sees an update whose workflowRunId matches one of its
  // open step waiters AND state ∈ {done, blocked}, resolves the waiter and
  // advances the workflow. Standalone tasks (created via board_task_create
  // without these fields) carry undefined here — behavior is unchanged.
  workflowRunId?: string;
  workflowStepId?: string;
  // ── next-UX P2 NDB-1 — goal back-reference (goal spine) ──────────────────
  // CONTEXT-STAMPED by the writer (mcp-agent-server's createTask, from the turn's
  // currentGoalId via the worker's asTools injection) — never a model-settable tool
  // arg (invariant #4). The BoardTaskProjector maps it into workspace.board_task.goal_id,
  // which the goal rollups (tasks done/total) and the board/fleet UIs read. Tasks
  // created outside a goal turn carry undefined — behavior unchanged.
  goalId?: string;
}

/** Subject the WorkflowRunner subscribes to for D-WF-7 bridge events.
 *  Payload shape: BoardTaskUpdatedEvent. Published by mcp-agent-server after
 *  every successful tasks.create / tasks.update on AGENT_TASKS, and by the
 *  WorkflowRunner itself after its own board_task step writes. */
export const BOARD_TASK_UPDATED_SUBJECT = (workspaceId: string): string =>
  `t.${workspaceId}.agents.board.task.updated`;

/** Wire shape of the board.task.updated event. The runner only needs id +
 *  state + back-refs to make a routing decision; the full task is included
 *  for UI subscribers and observability. */
export interface BoardTaskUpdatedEvent {
  taskId: string;
  workspaceId: string;
  state: TaskState;
  workflowRunId?: string;
  workflowStepId?: string;
  event: 'created' | 'claimed' | 'updated' | 'artifact-added';
  ts: string;
  task: Task;
}

// β2c — the legacy `Approval` interface that lived here is DELETED.
// All callers now consume the canonical `Approval` type from `@nomik/platform`
// (the v0.2 canonical shape with `requesterId`/`typedAction`/`riskCategory`/
// `gateLevel`/`evidence`/`audit`/`expiresAt`/8-status enum + the full
// transition timestamps). Single source of truth across the codebase.
//
// Frontend wire shape (the legacy `{action: string, requester, approver,
// resolvedAt, threadRootId}` projection the workspace-web React app currently
// consumes) lives in the controllers' response projection — Phase ζ migrates
// the frontend to canonical and the projector goes away.

// Knowledge promotion was a NATS-KV + filesystem-copy flow (AGENT_PROMOTIONS
// bucket → host-mediated copy of /workspace/agent/<id>/.memory/skills/<name>
// into /workspace/shared/knowledge). WS6 Phase 2 retired both: promotions are
// now rows in workspace.knowledge_promotion (workspaces-api/knowledge module)
// and an approve flips the originating knowledge_item.type to 'standard' —
// no NATS KV, no filesystem copy, no host mediation.

export interface FloorToken {
  channelId: string;
  holder: string;
  intent: string;
  expiresAt: string;
}

// ── Read-side normalizers (pure, byte-equivalent to the mcp-agent-server side) ──────────────────
// Tasks are stored with array `owners` / `reviewers`, but legacy KV rows may still carry the old
// scalar `owner` / `reviewer`. These folders return the canonical array view so callers don't have
// to repeat the legacy-shape check at every read site.

/** Canonical owners list for a task — folds the legacy scalar `owner` shape into the array view. */
export function taskOwners(t: Task): string[] {
  return t.owners ?? ((t as { owner?: string }).owner ? [(t as { owner?: string }).owner as string] : []);
}

/** Canonical reviewers list for a task — folds the legacy scalar `reviewer` shape into the array view. */
export function taskReviewers(t: Task): string[] {
  return t.reviewers ?? ((t as { reviewer?: string }).reviewer ? [(t as { reviewer?: string }).reviewer as string] : []);
}

// ── Dependency integrity (pure, unit-tested in test/board-deps-test.ts) ──────────────────────────
// These two functions ARE the board integrity rail. The MCP writer mirrors them inline (the board
// contract is duplicated across the two codebases by design — see the file header); keep them byte-
// equivalent. Tested once here (the canonical copy); the MCP side is contract-guarded by
// agent-worker/test/mcp-squad-integration-test.ts asserting board_task_create declares `dependsOn`.

/** Ids in `deps` whose task is known AND not yet 'done' — the OPEN blockers. A missing/unknown dep
 *  counts as satisfied (never brick on a ghost). The done-hard-block rejects completion while this is
 *  non-empty, so a 'done' task can never carry open blockers. */
export function openDependencyBlockers(deps: readonly string[] | undefined, byId: ReadonlyMap<string, { state: TaskState }>): string[] {
  if (!deps?.length) return [];
  const open: string[] = [];
  for (const id of deps) { const t = byId.get(id); if (t && t.state !== 'done') open.push(id); }
  return open;
}

/** True if making `taskId` depend on `newDeps` would create a cycle (A→…→A), given the current dep
 *  edges. Pure DFS; `taskId`'s existing edges are replaced by `newDeps`, so it catches a self-dep and
 *  any back-path. Writers reject such an edge — without this, A↔B would deadlock both forever (neither
 *  could satisfy the done-hard-block). Only the UPDATE paths need it: a brand-new task has no incoming
 *  edges, so its deps can't close a loop. */
export function wouldFormDependencyCycle(taskId: string, newDeps: readonly string[], byId: ReadonlyMap<string, { dependsOn?: string[] }>): boolean {
  const seen = new Set<string>();
  const stack = [...newDeps];
  while (stack.length) {
    const cur = stack.pop() as string;
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const t = byId.get(cur);
    if (t?.dependsOn) for (const d of t.dependsOn) stack.push(d);
  }
  return false;
}

export const TASKS_BUCKET = 'AGENT_TASKS';
// APPROVAL-SOTA ⑤ — the AGENT_APPROVALS KV bucket is retired (PG is the sole approval ledger).
export const FLOOR_BUCKET = 'AGENT_FLOOR';
export const FLOOR_TTL_MS = 120_000;
// W-5 — living agent-authored widgets (widget_post/widget_update). Persistent (no TTL);
// the canonical store the FE hydrates from on load and BoardService watches for liveness.
export const WIDGETS_BUCKET = 'AGENT_WIDGETS';

// Two-way binding Phase 1 — EPHEMERAL in-progress widget input (the operator's draft, captured as
// they fill a form/stepper, debounced from the FE). The agent reads it on its NEXT turn via the
// `widget_draft_get` MCP tool — capture is free (no LLM turn per keystroke). TTL'd so abandoned
// drafts decay; the durable answer still rides the submit path (ask/answer), this is just the live
// peek. Keyed `<wsId>.<widgetId>`, value `{ widgetId, fields, updatedAt }`.
export const WIDGET_DRAFTS_BUCKET = 'AGENT_WIDGET_DRAFTS';
export const WIDGET_DRAFT_TTL_MS = 10 * 60_000;

/** Synthetic sender for board/approval notifications delivered to an agent's inbox. */
export const SYSTEM_BOARD_SENDER = 'system.board';
