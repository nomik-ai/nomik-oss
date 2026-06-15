// Hook contract — parity with the Claude Agent SDK's lifecycle hook surface (PreToolUse,
// PostToolUse, Stop, SessionStart, SessionEnd, UserPromptSubmit, SubagentStart, SubagentStop).
// Typed per event so an IDE catches mis-shapes at compile time.
//
// Engine usage:
//   const hooks = new HookRegistry();
//   hooks.register('PreToolUse', { matcher: /^(Write|Edit)$/, fn: pathGuard });
//   const decision = await hooks.fire('PreToolUse', { toolName: 'Write', toolInput: {...} }, ctx);
//   if (decision.permissionDecision === 'deny') return errorResult(decision.reason ?? 'denied');
//
// Hooks unlock the tenant-isolation enforcement boundary per [[reference-mcp-and-agent-addons-2026]]
// (PreToolUse for vault-read guards) + the audit-log surface + per-workspace policy enforcement.

import type { ToolResult } from '../tools/types';

export type HookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'SessionStart'
  | 'SessionEnd'
  | 'UserPromptSubmit'
  | 'SubagentStart'
  | 'SubagentStop';

/** Per-hook context — the engine threads this through to every fire() call. */
export interface HookCtx {
  readonly agentId: string;
  readonly threadId: string;
  readonly workspaceId: string;
  readonly sessionId?: string;
  /** Provider/engine name when available (claude / codex / gemini / openai). */
  readonly engine?: string;
}

// ── Per-event input/output shapes ────────────────────────────────────────────────────────────

export interface PreToolUseInput {
  readonly toolName: string;
  readonly toolInput: unknown;
}
export interface PreToolUseOutput {
  /** 'allow' is the default (omit the field). 'deny' STOPS the tool call. */
  permissionDecision?: 'allow' | 'deny';
  reason?: string;
  /** When set, replaces the toolInput for the actual tool execution. Subsequent hooks see this. */
  transformedInput?: unknown;
}

export interface PostToolUseInput {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolResult: ToolResult;
}
export interface PostToolUseOutput {
  /** When set, replaces the toolResult before it's threaded back into the next user turn.
   *  Subsequent hooks see this. */
  transformedResult?: ToolResult;
}

export interface UserPromptSubmitInput {
  readonly userText: string;
}
export interface UserPromptSubmitOutput {
  /** When true, the engine STOPS — the user prompt is rejected. */
  block?: boolean;
  reason?: string;
  /** Optional system-context injection appended to the system prompt for this turn. */
  injectedContext?: string;
}

export interface SessionLifecycleInput {
  /** Set on SessionEnd; omitted on SessionStart and Stop. */
  readonly finalCostUsd?: number;
}
export interface SessionLifecycleOutput {
  // Side-effect hooks; no decisions returned. Future: structured events.
}

export interface SubagentInput {
  readonly parentToolUseId: string;
  /** Set on SubagentStop. */
  readonly finalText?: string;
}
export interface SubagentOutput {
  // Side-effect hooks; no decisions returned.
}

// ── Type maps — keyed by event, used by the generic registry below. ─────────────────────────

export interface HookInputs {
  PreToolUse: PreToolUseInput;
  PostToolUse: PostToolUseInput;
  Stop: SessionLifecycleInput;
  SessionStart: SessionLifecycleInput;
  SessionEnd: SessionLifecycleInput;
  UserPromptSubmit: UserPromptSubmitInput;
  SubagentStart: SubagentInput;
  SubagentStop: SubagentInput;
}

export interface HookOutputs {
  PreToolUse: PreToolUseOutput;
  PostToolUse: PostToolUseOutput;
  Stop: SessionLifecycleOutput;
  SessionStart: SessionLifecycleOutput;
  SessionEnd: SessionLifecycleOutput;
  UserPromptSubmit: UserPromptSubmitOutput;
  SubagentStart: SubagentOutput;
  SubagentStop: SubagentOutput;
}

export type HookCallback<E extends HookEvent> = (
  input: HookInputs[E],
  ctx: HookCtx,
) => Promise<HookOutputs[E]> | HookOutputs[E];

export interface HookMatcher<E extends HookEvent> {
  /** Optional matcher for tool-targeted events (PreToolUse, PostToolUse). String = exact match;
   *  RegExp = regex test against toolName. Omit to match every invocation. */
  readonly matcher?: string | RegExp;
  readonly fn: HookCallback<E>;
}
