// TodoWrite tool — per-thread durable todo list. The Claude CLI built-in's surface: the agent
// sends the FULL list each call (not deltas), and the implementation replaces the stored list
// verbatim. Persisted to `${memDir}/sessions/<threadId>.todos.json` so it survives container
// recreation (the durable per-agent memory dir is host-bind-mounted).

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';

type TodoStatus = 'pending' | 'in_progress' | 'completed';

interface Todo {
  content: string;
  status: TodoStatus;
  /** Present-continuous form shown in the agent's spinner / UI when status='in_progress'. Optional. */
  activeForm?: string;
}

interface TodoWriteInput {
  todos: Todo[];
}

const VALID_STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed'];

export const TodoWriteTool: Tool = {
  name: 'TodoWrite',  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description: [
    'Manage the agent\'s PRIVATE per-thread todo list. Send the FULL list every call — the stored',
    'list is replaced verbatim. Each item: { content: string, status: "pending" | "in_progress" |',
    '"completed", activeForm?: string }. Use this for breaking complex multi-step work into trackable',
    'units in YOUR OWN scratchpad (peers don\'t see it — coordinate shared work via the board tools',
    'instead). Persists across turns + container restarts.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      todos: {
        type: 'array',
        description: 'The full todo list (REPLACES the stored list)',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['content', 'status'],
          properties: {
            content: { type: 'string', minLength: 1 },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            activeForm: { type: 'string' },
          },
        },
      },
    },
    required: ['todos'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as TodoWriteInput;
    if (!input || !Array.isArray(input.todos)) {
      return errorResult('TodoWrite: todos must be an array');
    }

    for (let i = 0; i < input.todos.length; i++) {
      const t = input.todos[i];
      if (!t || typeof t.content !== 'string' || t.content.length === 0) {
        return errorResult(`TodoWrite: todos[${i}].content must be a non-empty string`);
      }
      if (!VALID_STATUSES.includes(t.status)) {
        return errorResult(`TodoWrite: todos[${i}].status must be one of: ${VALID_STATUSES.join(', ')}`);
      }
      if (t.activeForm !== undefined && typeof t.activeForm !== 'string') {
        return errorResult(`TodoWrite: todos[${i}].activeForm must be a string when present`);
      }
    }

    const path = todosPath(ctx);
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(input.todos, null, 2), 'utf8');
    } catch (err) {
      return errorResult(`TodoWrite: write failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const counts = countByStatus(input.todos);
    return textResult(
      `Todos updated for thread ${ctx.threadId} (${input.todos.length} total: ${counts.pending} pending, ${counts.in_progress} in progress, ${counts.completed} completed)`,
    );
  },
};

/** Helper: read the persisted list for a thread. Used by the engine on session resume to surface
 *  the prior list in the system context. Returns [] if no file exists yet. */
export async function readTodos(ctx: ToolCtx): Promise<Todo[]> {
  try {
    const raw = await readFile(todosPath(ctx), 'utf8');
    return JSON.parse(raw) as Todo[];
  } catch {
    return [];
  }
}

function todosPath(ctx: ToolCtx): string {
  // Filesystem-safe tid mirrors agent-worker.ts's sidPath()/histPath() pattern.
  const safe = ctx.threadId.replace(/[^A-Za-z0-9_.-]/g, '_');
  return join(ctx.memDir, 'sessions', `${safe}.todos.json`);
}

function countByStatus(todos: Todo[]): Record<TodoStatus, number> {
  const c: Record<TodoStatus, number> = { pending: 0, in_progress: 0, completed: 0 };
  for (const t of todos) c[t.status]++;
  return c;
}
