// Phase 9 §3.6 (operator's SOTA pick) — TaskCreate / TaskUpdate / TaskList / TaskGet mirror
// Claude's canonical private-task surface. Shares storage with TodoWrite (the bulk-replace
// shortcut) — same per-thread `${memDir}/sessions/<threadId>.todos.json` file. The model can
// use either family interchangeably; TaskCreate-family is the canonical incremental surface,
// TodoWrite is the bulk-replace surface for cases where the agent wants to rewrite the whole list.
//
// NOTE — naming distinction (AGENT-TOOL-PLANE.md §9.1): these are PRIVATE planning tasks (this
// agent's own kanban). NOT to be confused with `board_task_*` (SHARED team work, CAS-coordinated
// on the workspace board) or `TaskStop`/`TaskOutput` (sub-agent lifecycle, see Task.ts).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';

type TaskStatus = 'pending' | 'in_progress' | 'completed';

interface PrivateTask {
  id: string;
  subject: string;
  description?: string;
  /** Present-continuous form shown in the agent's spinner / UI when status='in_progress'. */
  activeForm?: string;
  status: TaskStatus;
  /** ms epoch. */
  createdAt: number;
  updatedAt: number;
}

// ── storage helpers (shared with TodoWrite) ──────────────────────────────────
function tasksPath(ctx: ToolCtx): string {
  const safe = ctx.threadId.replace(/[^A-Za-z0-9_.-]/g, '_');
  return join(ctx.memDir, 'sessions', `${safe}.todos.json`);
}

async function loadTasks(ctx: ToolCtx): Promise<PrivateTask[]> {
  try {
    const raw = await readFile(tasksPath(ctx), 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Migrate legacy TodoWrite items (no id/createdAt) — assign ids so they're addressable.
    let dirty = false;
    const migrated = parsed.map((t: any) => {
      if (t && typeof t === 'object' && !t.id) {
        dirty = true;
        return {
          id: `task-${randomUUID().slice(0, 12)}`,
          subject: t.content ?? t.subject ?? '',
          description: t.description,
          activeForm: t.activeForm,
          status: t.status ?? 'pending',
          createdAt: t.createdAt ?? Date.now(),
          updatedAt: t.updatedAt ?? Date.now(),
        } as PrivateTask;
      }
      return t as PrivateTask;
    });
    if (dirty) await saveTasks(ctx, migrated).catch(() => { /* best-effort */ });
    return migrated;
  } catch {
    return [];
  }
}

async function saveTasks(ctx: ToolCtx, tasks: PrivateTask[]): Promise<void> {
  const path = tasksPath(ctx);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(tasks, null, 2), 'utf8');
}

function fmtTask(t: PrivateTask): string {
  const status = t.status === 'in_progress' ? '🔵 in progress' : t.status === 'completed' ? '✅ done' : '⏳ pending';
  const af = t.status === 'in_progress' && t.activeForm ? ` (${t.activeForm})` : '';
  return `${t.id}  ${status}  ${t.subject}${af}${t.description ? `\n    ${t.description}` : ''}`;
}

// ── TaskCreate ────────────────────────────────────────────────────────────────
interface TaskCreateInput { subject: string; description?: string; activeForm?: string }

export const TaskCreateTool: Tool = {
  name: 'TaskCreate',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description: [
    "Add one task to YOUR PRIVATE planning list (per-thread kanban; not visible to peers). Returns",
    "the new taskId. Use for breaking complex multi-step work into trackable units. For SHARED team",
    "work peers can see/claim use board_task_create instead. Bulk-rewrite the whole list with TodoWrite.",
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      subject: { type: 'string', minLength: 1, description: 'Brief imperative title (e.g. "Fix auth bug")' },
      description: { type: 'string', description: 'Optional longer detail / acceptance' },
      activeForm: { type: 'string', description: "Present-continuous form shown in spinner when in_progress (e.g. 'Fixing auth bug')" },
    },
    required: ['subject'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as TaskCreateInput;
    if (!input?.subject) return errorResult('TaskCreate: subject is required');
    const tasks = await loadTasks(ctx);
    const now = Date.now();
    const task: PrivateTask = {
      id: `task-${randomUUID().slice(0, 12)}`,
      subject: input.subject,
      description: input.description,
      activeForm: input.activeForm,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };
    tasks.push(task);
    await saveTasks(ctx, tasks);
    return textResult(`Created ${task.id}: ${task.subject}`);
  },
};

// ── TaskUpdate ────────────────────────────────────────────────────────────────
interface TaskUpdateInput { taskId: string; status?: TaskStatus; subject?: string; description?: string | null; activeForm?: string | null }

export const TaskUpdateTool: Tool = {
  name: 'TaskUpdate',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    "Update one task in your PRIVATE list. Set `status` to mark progress ('pending'|'in_progress'|",
    "'completed'). Mark each task completed as soon as it's done — don't batch. To delete a field",
    "pass null (description/activeForm). For the SHARED team board use board_task_update.",
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      taskId: { type: 'string', description: 'The taskId from TaskCreate or TaskList' },
      status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
      subject: { type: 'string', minLength: 1 },
      description: { type: ['string', 'null'] },
      activeForm: { type: ['string', 'null'] },
    },
    required: ['taskId'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as TaskUpdateInput;
    if (!input?.taskId) return errorResult('TaskUpdate: taskId is required');
    const tasks = await loadTasks(ctx);
    const idx = tasks.findIndex((t) => t.id === input.taskId);
    if (idx < 0) return errorResult(`[not_found] TaskUpdate: no task with id ${input.taskId}`);
    const t = tasks[idx];
    if (input.status !== undefined) t.status = input.status;
    if (input.subject !== undefined) t.subject = input.subject;
    if (input.description !== undefined) t.description = input.description === null ? undefined : input.description;
    if (input.activeForm !== undefined) t.activeForm = input.activeForm === null ? undefined : input.activeForm;
    t.updatedAt = Date.now();
    await saveTasks(ctx, tasks);
    return textResult(`Updated ${t.id}: status=${t.status}${input.subject ? `, subject="${t.subject}"` : ''}`);
  },
};

// ── TaskList ──────────────────────────────────────────────────────────────────
export const TaskListTool: Tool = {
  name: 'TaskList',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    "List YOUR PRIVATE tasks. Returns id, status, subject for each. For SHARED team work use",
    "board_task_list. Combine with TaskGet(taskId) for detail.",
  ].join(' '),
  inputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
  async execute(_rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const tasks = await loadTasks(ctx);
    if (tasks.length === 0) return textResult('No private tasks.');
    const counts = { pending: 0, in_progress: 0, completed: 0 } as Record<TaskStatus, number>;
    for (const t of tasks) counts[t.status]++;
    const lines = tasks.map(fmtTask).join('\n');
    return textResult(
      `Private tasks (${tasks.length} total: ${counts.pending} pending, ${counts.in_progress} in progress, ${counts.completed} completed):\n${lines}`,
    );
  },
};

// ── TaskGet ───────────────────────────────────────────────────────────────────
interface TaskGetInput { taskId: string }

export const TaskGetTool: Tool = {
  name: 'TaskGet',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: 'Read one task by id from your PRIVATE list. For shared board tasks use board_task_get.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { taskId: { type: 'string' } },
    required: ['taskId'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as TaskGetInput;
    if (!input?.taskId) return errorResult('TaskGet: taskId is required');
    const tasks = await loadTasks(ctx);
    const t = tasks.find((x) => x.id === input.taskId);
    if (!t) return errorResult(`[not_found] TaskGet: no task with id ${input.taskId}`);
    return textResult(fmtTask(t));
  },
};
