// @nomik/agent-engine — the shared engine barrel (docs/specs/AGENT-ENGINE-PACKAGE.md).
// Two consumers: agent-runtime/agent-worker (cloud fleet) and nomik-local (on-machine agent).
// Configure host bindings ONCE at boot via configureEngineHost(), then openSession on an engine.
//
// LEAN PUBLIC API: this barrel exports exactly what the two consumers import — verified by a
// parse of their import statements. Engine-internal helpers (the maskers, history guards, failure
// taxonomy, provider header parsing, session store, trace plumbing, argsShape) are NOT re-exported;
// the engines reach them by direct module path within the package. A future consumer that needs one
// more symbol adds one barrel line — cheaper than carrying dead public surface.

// ── Host contract ──────────────────────────────────────────────────────────────────────────────
export {
  configureEngineHost,
  engineHost,
  type EngineHost,
  type AgentSpawner,
  type AgentSpawnRequest,
} from './host';

// ── Engines ──────────────────────────────────────────────────────────────────────────────────
export { default as claudeEngine } from './engines/claude.engine';
export { default as codexEngine } from './engines/codex.engine';
export { default as geminiEngine } from './engines/gemini.engine';
export { default as openaiEngine } from './engines/openai.engine';
export { default as externalEngine } from './engines/external.engine';
// Pure per-engine helpers — consumed by the hosts' Layer-A helper tests (engine-iso-perimeter).
export { mapFinishReason, toOpenAITools } from './engines/openaiCompat';
export { toGeminiTools, trimTrailingFunctionCall } from './engines/gemini.engine';
export { normalizeToolName, truncateForEvent } from './engines/types';
export { extractUsageTokens } from './engines/usage';

// ── Resilience (only the host-consumed surface; the rest is engine-internal) ────────────────────
export { windowForModel } from './resilience/compaction';
export {
  boundAnthropicHistory,
  boundAnthropicHistoryAsync,
  estimateTokens,
  isAnthropicShape,
  type Summarize,
} from './resilience/historyBudget';
export { renderOperatingLimits } from './resilience/limits';

// ── Tools machinery (implementations stay host-side) ────────────────────────────────────────
export { ToolRegistry, sanitizeSchemaForAnthropic } from './tools/registry';
export type { Tool, ToolCtx, ToolResult, ToolContent, ApiToolDefinition, JsonSchema } from './tools/types';
export { textResult, errorResult } from './tools/types';
export { SERVER_TOOLS, ToolSearchTool } from './tools/serverTools';
export { eagerToolNames } from './tools/toolPlane';

// ── MCP machinery (in-process servers stay host-side; register via registerInProcessMcp) ────
export {
  pooledClient,
  poolSize,
  evictClient,
  shutdownPool,
  registerInProcessMcp,
  type McpServerSpec,
} from './mcp/pool';
export { registerElicitHandler } from './mcp/elicit';
export {
  mcpServerAsTools,
  clientAsTools,
  registerMcpTools,
  subscribeToolChanges,
  connectWithRetry,
  MCP_PREFIX,
  type ConnectOpts,
} from './mcp/asTools';

// ── Hooks machinery (builtin hooks stay host-side; supply via EngineHost.makeHooks) ─────────
export { HookRegistry } from './hooks/registry';
export type {
  HookEvent,
  HookCtx,
  HookCallback,
  HookMatcher,
  HookInputs,
  HookOutputs,
  PreToolUseInput,
  PreToolUseOutput,
  PostToolUseInput,
  PostToolUseOutput,
  UserPromptSubmitInput,
  UserPromptSubmitOutput,
  SessionLifecycleInput,
  SessionLifecycleOutput,
  SubagentInput,
  SubagentOutput,
} from './hooks/types';

// ── Run context (per-thread FIFO of in-flight turns; head = the turn the engine is executing) ──
export {
  pushCurrentRun,
  completeCurrentRun,
  clearCurrentRuns,
  getCurrentRun,
  getCurrentWakerAssertion,
  getCurrentChannel,
  getCurrentThread,
  getCurrentActingPrincipal,
} from './runContext';

// ── Observability event shapes (the engines emit these; the worker's emitter re-imports them) ──
export type { ToolEventInput, LlmCallEventInput } from './observability/analyticsEvents';

// ── 🧭 Auto model routing (docs/specs/AUTO-MODEL-ROUTING.md) — engines use it internally; also
// exported so external tooling (the agent training program's routing projection) can simulate the
// router's per-turn decisions over representative prompts. ──
export {
  createRouter,
  extractSignals,
  complexityScore,
  recommend,
  ladderFor,
  tierOf,
  reasoningParamsFor,
  type Router,
  type RoutingMode,
  type RoutingDecision,
  type RouteSignals,
  type ModelTier,
  type EffortTier,
} from './routing';
