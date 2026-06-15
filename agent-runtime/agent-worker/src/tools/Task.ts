// Phase 9 (AGENT-TOOL-PLANE.md §9) — sub-agent lifecycle supervision tools. TaskStop kills a
// running Agent({async:true}) spawn; TaskOutput reads its accumulated/final result. Together with
// Agent's new async mode (Agent.ts), these mirror Claude's TaskStop/TaskOutput surface so the
// LLM arrives competent.
//
// NOTE — naming hazard (§9.1): Claude has a SEPARATE TaskCreate/TaskUpdate/TaskList/TaskGet
// family for PRIVATE planning (replaces TodoWrite). Those are NOT in this file — that rename is
// tracked as a follow-up since TodoWrite is heavily wired in tests/persona. TaskStop/TaskOutput
// here apply ONLY to sub-agent tasks (those spawned via Agent in async mode), not to TODO items.

import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { getSubagentTask, stopSubagentTask } from './subagentTaskRegistry';

interface TaskStopInput { taskId: string; reason?: string }
interface TaskOutputInput { taskId: string; tail?: number; wait?: boolean; timeout_ms?: number }

// Blocking-collect bound (L-taskoutput-polling-churn): when wait:true, poll the in-memory registry
// internally until the task is terminal instead of bouncing a fresh tool turn per check. 250ms is
// well under any sub-agent's runtime; the 60s default / 120s cap keep one collect call from holding
// the parent turn unboundedly (the agent re-calls if a task is still running at timeout).
const WAIT_POLL_MS = 250;
const WAIT_DEFAULT_MS = 60_000;
const WAIT_CAP_MS = 120_000;

export const TaskStopTool: Tool = {
  name: 'TaskStop',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    "Stop a running sub-agent task spawned via Agent({async: true}). Idempotent: stopping a",
    "finished task returns its terminal state without error. Use when downstream conditions make",
    "the investigation moot (e.g. the user changed direction, the spawned scope is no longer",
    "relevant). The sub-agent's session is aborted; any partial output captured to that point is",
    "still readable via TaskOutput.",
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      taskId: { type: 'string', description: 'taskId returned by Agent({async:true})' },
      reason: { type: 'string', description: 'Optional short note recorded with the stop event.' },
    },
    required: ['taskId'],
  },
  async execute(rawInput, _ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as TaskStopInput;
    if (!input?.taskId) return errorResult('TaskStop: taskId is required');
    const result = stopSubagentTask(input.taskId);
    // tsconfig strict:false — explicit cast on the failure branch.
    if (!result.ok) return errorResult(`[not_found] TaskStop: ${(result as { ok: false; error: string }).error}`);
    return textResult(`Stopped sub-agent task ${input.taskId} (final state: ${(result as { ok: true; status: string }).status}).`);
  },
};

export const TaskOutputTool: Tool = {
  name: 'TaskOutput',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: [
    "Read the accumulated or final output of a sub-agent task spawned via Agent({async: true}).",
    "Returns: status (running|done|stopped|failed), the final assistant text (if terminal), the",
    "spawn time, and any captured error. PREFER `wait: true` to BLOCK until the task finishes and",
    "get its final output in ONE call — don't busy-poll. (Without wait it returns immediately with",
    "whatever's available, so you'd have to call again while it's still running.) Pass `tail: N` to",
    "return only the last N chars (useful for very long outputs).",
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      taskId: { type: 'string', description: 'taskId returned by Agent({async:true})' },
      wait: { type: 'boolean', description: 'Block until the task reaches a terminal state (done/failed/stopped) or timeout_ms elapses, then return its final output — instead of returning the current partial state. Collapses a poll loop into one call. Default false.' },
      timeout_ms: { type: 'number', description: 'Max ms to wait when wait:true (default 60000, capped 120000). On timeout, returns the latest still-running state so you can decide to wait again.' },
      tail: { type: 'number', description: 'Optional: return only the last N chars of output (default: full)' },
    },
    required: ['taskId'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as TaskOutputInput;
    if (!input?.taskId) return errorResult('TaskOutput: taskId is required');
    const task = getSubagentTask(input.taskId);
    if (!task) return errorResult(`[not_found] TaskOutput: unknown taskId ${input.taskId}`);
    // wait:true — block (bounded) until terminal, so one call replaces a busy-poll loop.
    if (input.wait && task.status === 'running') {
      const budget = Math.min(Math.max(Number(input.timeout_ms) || WAIT_DEFAULT_MS, 1_000), WAIT_CAP_MS);
      const deadline = Date.now() + budget;
      while (task.status === 'running' && Date.now() < deadline && !ctx?.signal?.aborted) {
        await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
      }
    }
    const out = typeof input.tail === 'number' && input.tail > 0
      ? task.output.slice(-input.tail)
      : task.output;
    const durationMs = (task.doneAt ?? Date.now()) - task.spawnedAt;
    const lines = [
      `Status: ${task.status}`,
      `Agent type: ${task.agentType}`,
      `Spawned at: ${new Date(task.spawnedAt).toISOString()}`,
      `Duration: ${durationMs}ms`,
    ];
    if (task.costUsd !== null) lines.push(`Cost: $${task.costUsd.toFixed(4)}`);
    if (task.errorMessage) lines.push(`Error: ${task.errorMessage}`);
    if (out) {
      lines.push('');
      lines.push(out);
    } else if (task.status === 'running') {
      lines.push('');
      lines.push('(no output yet — sub-agent still running; poll again)');
    }
    return textResult(lines.join('\n'));
  },
};
