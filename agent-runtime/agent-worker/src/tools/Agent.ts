// Agent (sub-agent) tool — the in-process equivalent of the Claude CLI's `Task` / `Agent` tool.
// Spawns a FRESH session with its own context window + own message array; returns ONLY the
// sub-agent's final assistant text to the parent (intermediate tool_use/tool_result stays inside
// the sub-agent). Same pattern the leaked Claude Code source uses internally.
//
// Implementation note: this tool's execute() needs to spawn a session, but engines can't be
// statically imported here (circular: engine → tools/registry → tools/Agent → engine). Instead,
// the engine registers a spawn() callback via `setAgentSpawner` at session creation. If no
// spawner is set, Agent returns isError with a clear message.
//
// Phase 9 (AGENT-TOOL-PLANE.md §9) — `async: true` mode. Default is blocking (parent awaits the
// sub-agent's final text). With `async: true`, Agent returns `{taskId}` IMMEDIATELY and the
// sub-agent runs in the background; the parent reads progress via TaskOutput(taskId) and may
// cancel with TaskStop(taskId). The spawner's AbortSignal is wired so TaskStop actually aborts
// the running session. Task state lives in subagentTaskRegistry (LRU+TTL, per-worker-process).

import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult, textResult } from './types';
import { createSubagentTask, markDone, markFailed } from './subagentTaskRegistry';
// The spawn-request contract moved to @nomik/agent-engine (the engines author the spawner
// closure; this tool consumes it) — re-exported here so existing import sites keep working.
import type { AgentSpawnRequest, AgentSpawner } from '@nomik/agent-engine';

export type { AgentSpawnRequest, AgentSpawner };

let activeSpawner: AgentSpawner | null = null;

/** Engine registration — call once during openSession to wire the spawn callback. The closure
 *  captures the engine's openSession reference, so each engine controls how sub-agents start. */
export function setAgentSpawner(spawner: AgentSpawner | null): void {
  activeSpawner = spawner;
}

interface AgentInput {
  agentType?: string;
  prompt: string;
  allowedTools?: string[];
  /** Phase 9 — when true, returns `{taskId}` immediately and the sub-agent runs in the background.
   *  Read progress via TaskOutput(taskId); cancel via TaskStop(taskId). Default (false): blocking
   *  spawn-and-return-text. */
  async?: boolean;
}

export const AgentTool: Tool = {
  name: 'Agent',  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description: [
    'Spawn a focused SUB-AGENT with its own context window. Use for delegated research,',
    'exploration, or analysis where the sub-agent\'s intermediate reasoning would clutter your',
    'main thread. The sub-agent starts with EMPTY context — include every file path, error',
    'message, and decision the sub-agent needs in the `prompt`. You receive only the sub-agent\'s',
    'final text, not its tool calls.',
    '',
    'Pass `async: true` to spawn-and-return-task-id immediately (the sub-agent runs in the',
    'background while you continue). Poll its progress with TaskOutput(taskId); cancel with',
    'TaskStop(taskId). Default is BLOCKING — you wait for the final text.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      agentType: {
        type: 'string',
        description: 'Persona key (e.g. "code-reviewer"). Default: "general-purpose"',
      },
      prompt: {
        type: 'string',
        minLength: 1,
        description: 'The full task. Sub-agent starts with no context — include everything it needs.',
      },
      allowedTools: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional whitelist; default = the parent\'s tool set minus the Agent tool itself',
      },
      async: {
        type: 'boolean',
        description: 'When true, returns {taskId} immediately and the sub-agent runs in the background. Collect its result with TaskOutput(taskId, wait:true) (blocks until it finishes — one call, no busy-polling); cancel with TaskStop(taskId). Default: false (blocking).',
      },
    },
    required: ['prompt'],
  },
  async execute(rawInput, ctx: ToolCtx): Promise<ToolResult> {
    const input = rawInput as AgentInput;
    if (!input?.prompt || typeof input.prompt !== 'string') {
      return errorResult('Agent: prompt is required (non-empty string)');
    }
    if (!activeSpawner) {
      return errorResult('Agent: no spawner registered (engine hasn\'t wired sub-agent support)');
    }

    // Phase 9 — async mode: register task, fire-and-forget spawner, return taskId immediately.
    if (input.async === true) {
      const task = createSubagentTask(input.agentType ?? 'general-purpose', ctx.toolUseId);
      // Background driver — never awaited from execute(); failures land in markFailed.
      void (async () => {
        try {
          const finalText = await activeSpawner!(
            {
              agentType: task.agentType,
              prompt: input.prompt,
              allowedTools: input.allowedTools,
              parentToolUseId: task.parentToolUseId,
              abortSignal: task.abort.signal,
            },
            ctx,
          );
          // A sub-agent that finishes producing NO assistant text is a failure for the parent's
          // purpose (the parent spawned it FOR its final text). Silently markDone('') let the parent
          // poll TaskOutput, see "done" with empty body, and assume that's normal — so it re-did the
          // work inline and delegation never paid off (TL-async-subagents-return-empty-output). Surface
          // it as a failure so the parent's TOOL FAILURE FOLLOW-THROUGH fires instead of a silent fall-back.
          if (!finalText || !finalText.trim()) {
            markFailed(task.id, 'sub-agent produced no output (no final assistant text) — likely a sub-session error; do not assume the work was done.');
          } else {
            markDone(task.id, finalText);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // AbortError from a TaskStop is the expected "stopped" terminal state — not a failure.
          if (task.abort.signal.aborted) return; // status was already set to 'stopped' by stopSubagentTask
          markFailed(task.id, msg);
        }
      })();
      return textResult(`Spawned sub-agent (async). taskId: ${task.id}. Collect its result with TaskOutput("${task.id}", wait:true) (blocks until done — one call, don't busy-poll) or cancel with TaskStop("${task.id}").`);
    }

    // Default — blocking spawn-and-return-text (unchanged behavior).
    try {
      const finalText = await activeSpawner(
        {
          agentType: input.agentType ?? 'general-purpose',
          prompt: input.prompt,
          allowedTools: input.allowedTools,
          parentToolUseId: ctx.toolUseId,
        },
        ctx,
      );
      // Same empty-output guard as the async path: a blocking sub-agent that returns no text did NOT
      // do the work — surface it so the parent reacts instead of treating '' as a valid result.
      if (!finalText || !finalText.trim()) {
        return errorResult('Agent: sub-agent produced no output (no final assistant text) — likely a sub-session error; the work was NOT done. (TL-async-subagents-return-empty-output)');
      }
      return textResult(finalText);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(`Agent: sub-agent failed: ${msg}`);
    }
  },
};
