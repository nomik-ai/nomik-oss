// Phase 9 (AGENT-TOOL-PLANE.md §9) — sub-agent task registry. Tracks Agent({async:true}) spawns
// so the parent can poll output (TaskOutput) or kill them mid-run (TaskStop). Per-worker-process
// in-memory Map; LRU at 256 entries; 1h TTL on terminal states. Worker restart wipes the registry
// — orphaned sub-agent sessions die with the parent. See §9.3 for the design rationale.

import { randomUUID } from 'node:crypto';

export type SubagentTaskStatus = 'running' | 'done' | 'stopped' | 'failed';

export interface SubagentTask {
  /** Opaque id returned to the spawning agent. */
  readonly id: string;
  /** Per-§9.2 lifecycle state machine. */
  status: SubagentTaskStatus;
  /** Agent type the sub-agent was spawned as (e.g. 'general-purpose', 'code-reviewer'). */
  readonly agentType: string;
  /** Parent's tool_use_id at spawn time — useful for correlating in traces. */
  readonly parentToolUseId: string;
  /** Captured final assistant text, populated once status transitions to 'done'. */
  output: string;
  /** Optional error message when status='failed'. */
  errorMessage: string | null;
  /** ms epoch at spawn. */
  readonly spawnedAt: number;
  /** ms epoch at terminal-state transition; null while running. */
  doneAt: number | null;
  /** Optional cost in USD when known (the engine reports this at session-end). */
  costUsd: number | null;
  /** AbortController fired by TaskStop to cancel the running sub-agent session. */
  abort: AbortController;
}

const REGISTRY_MAX = Number(process.env.AGENT_SUBAGENT_REGISTRY_MAX || 256);
const TERMINAL_TTL_MS = Number(process.env.AGENT_SUBAGENT_TERMINAL_TTL_MS || 60 * 60_000); // 1h

const tasks = new Map<string, SubagentTask>();

/** Register a new sub-agent task. Returns the assigned taskId. The caller (Agent.ts execute path
 *  in async mode) must drive the lifecycle via markDone/markFailed/markStopped + setOutput. */
export function createSubagentTask(agentType: string, parentToolUseId: string): SubagentTask {
  enforceLruBound();
  const task: SubagentTask = {
    id: `subagent-${randomUUID().slice(0, 12)}`,
    status: 'running',
    agentType,
    parentToolUseId,
    output: '',
    errorMessage: null,
    spawnedAt: Date.now(),
    doneAt: null,
    costUsd: null,
    abort: new AbortController(),
  };
  tasks.set(task.id, task);
  return task;
}

export function getSubagentTask(id: string): SubagentTask | undefined {
  return tasks.get(id);
}

/** TaskStop semantics. Idempotent: stopping a finished task is a no-op (returns current state). */
export function stopSubagentTask(id: string): { ok: true; status: SubagentTaskStatus } | { ok: false; error: string } {
  const t = tasks.get(id);
  if (!t) return { ok: false, error: `unknown taskId ${id}` };
  if (t.status === 'running') {
    try { t.abort.abort('TaskStop'); } catch { /* AbortController throws is harmless */ }
    t.status = 'stopped';
    t.doneAt = Date.now();
  }
  return { ok: true, status: t.status };
}

export function markDone(id: string, finalText: string, costUsd: number | null = null): void {
  const t = tasks.get(id);
  if (!t || t.status !== 'running') return; // already terminal — keep first terminal state
  t.status = 'done';
  t.output = finalText;
  t.costUsd = costUsd;
  t.doneAt = Date.now();
}

export function markFailed(id: string, error: string): void {
  const t = tasks.get(id);
  if (!t || t.status !== 'running') return;
  t.status = 'failed';
  t.errorMessage = error;
  t.doneAt = Date.now();
}

/** LRU + TTL eviction. Removes terminal tasks past TERMINAL_TTL_MS; if still over cap, drops the
 *  oldest-spawned terminal tasks until under cap. Running tasks are never evicted. */
function enforceLruBound(): void {
  const now = Date.now();
  // First pass: TTL-evict terminal tasks past the window.
  for (const [id, t] of tasks) {
    if (t.status !== 'running' && t.doneAt !== null && now - t.doneAt > TERMINAL_TTL_MS) {
      tasks.delete(id);
    }
  }
  // Second pass: if still over cap, evict oldest terminal tasks.
  if (tasks.size < REGISTRY_MAX) return;
  const evictable = [...tasks.entries()]
    .filter(([, t]) => t.status !== 'running')
    .sort((a, b) => (a[1].doneAt ?? 0) - (b[1].doneAt ?? 0));
  while (tasks.size >= REGISTRY_MAX && evictable.length > 0) {
    const [oldestId] = evictable.shift()!;
    tasks.delete(oldestId);
  }
}

/** TEST helper — clear all tasks (use in beforeEach). */
export function _resetSubagentRegistryForTests(): void {
  tasks.clear();
}

/** TEST helper — current registry size. */
export function _subagentRegistrySizeForTests(): number {
  return tasks.size;
}
