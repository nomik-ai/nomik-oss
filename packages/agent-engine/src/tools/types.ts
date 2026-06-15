// Tool contract — the in-process replacement for the Claude/codex CLI's built-in tool registry
// (WS-RUNTIME-cli-less-engines §2.3). Every built-in tool (Read/Write/Edit/Bash/Glob/Grep/...) and
// the sub-agent (Agent) tool implements this shape. The Tool interface is the central abstraction
// per the leaked Claude Code architecture analysis — one handler per tool, uniform schema, the
// engines call execute() against a registry that holds them all.

/** JSON Schema for tool inputs. Strict-mode at registration (Anthropic API accepts `strict: true`
 *  on tool definitions for guaranteed schema conformance — see platform.claude.com tool-use docs). */
export type JsonSchema = Record<string, unknown>;

/** Per-call context the engine threads through to every Tool.execute. Mirrors the Claude Agent SDK's
 *  ToolUseContext shape but in-process — no IPC, just a direct object reference. */
export interface ToolCtx {
  /** The agent's id (uuid). Used by tools that need to scope state (TodoWrite path, Agent sub-spawn id). */
  readonly agentId: string;
  /** The conversation thread id (channel.id or DM `from.to`). Used for per-thread state (e.g. TodoWrite). */
  readonly threadId: string;
  /** The workspace id. Used for vault lookups, audit log scoping, ALS binding. */
  readonly workspaceId: string;
  /** The tool_use_id from the assistant turn — the matching tool_result must use the same id. */
  readonly toolUseId: string;
  /** Working directory for file ops. Defaults to /workspace inside the sandbox container. */
  readonly cwd: string;
  /** Per-agent durable memory dir. Defaults to /workspace/agent/workspace/.memory. */
  readonly memDir: string;
  /** Aborted if the host cancels this turn (operator interrupt, MAX_TURNS hit, cost cap). */
  readonly signal?: AbortSignal;
}

/** Anthropic tool_result content block shape. Returned by Tool.execute and inlined into the
 *  next user-turn by the engine loop. */
export type ToolContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string } }
    >;

/** What execute returns. The engine wraps this into a `{type:'tool_result', tool_use_id, content, is_error?}`
 *  block. `isError: true` signals to Claude that the tool failed (vs success-but-empty-output); the model
 *  reads this and adapts (e.g. re-tries with different args, asks the user, gives up). */
export interface ToolResult {
  readonly content: ToolContent;
  readonly isError?: boolean;
  /** Optional cache_control on the tool_result block — useful for very large results we want to cache
   *  (e.g. a 100KB Read on the same file across multiple turns). Most calls leave this undefined. */
  readonly cacheControl?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
  /** Phase 6.5 (AGENT-TOOL-PLANE.md §10) — MCP 2025-06-18 structured-output payload. Tools may
   *  return a typed JSON object here alongside the human-readable text content blocks. Forwarded
   *  by `mcpResultToToolResult` from the MCP server's `structuredContent` field. Engines that
   *  understand structured outputs (future Claude API versions, frontend widgets) can render
   *  directly; the text content is the back-compat fallback for current Anthropic tool_result. */
  readonly structuredContent?: unknown;
}

/** A single Tool. Pure data + one execute fn. Stateless across calls (state lives in ToolCtx + the
 *  filesystem). Tools should be safe to call concurrently from parallel tool_use blocks within one turn. */
export interface Tool {
  /** Canonical tool name as Anthropic sees it. Must be unique per registry. PascalCase by convention
   *  for built-ins (Read, Write, Edit) to match the CLI's surface; snake_case for MCP-style tools. */
  readonly name: string;
  /** One-paragraph description Claude reads to decide WHEN to call this tool. The CLI uses ~50-200
   *  words per tool — terse, action-oriented, with examples. Keep it tight: token cost matters. */
  readonly description: string;
  /** JSON Schema for the tool's input object. Anthropic enforces this when `strict: true` is set
   *  on the API tool definition (see ToolRegistry.toApiSchema). */
  readonly inputSchema: JsonSchema;
  /** MCP tool annotations (Phase 5 — AGENT-TOOL-PLANE.md §3.5 + §10.2). Tell engines + UIs how to
   *  handle the tool: render confirmation prompts on destructive ops, skip retry on non-idempotent
   *  failures, badge cost for openWorld effects. All 4 fields are REQUIRED on every tool — CI gate
   *  `test:tool-annotations-coverage` enforces. See CONTRIBUTING-A-TOOL.md §3.5 for definitions.
   *  Marked optional in the type for back-compat during the Phase 5 rollout; the CI gate makes them
   *  effectively required at merge time. */
  readonly annotations?: {
    /** True when the tool only reads state. No side effects, no cost beyond LLM tokens. */
    readonly readOnlyHint: boolean;
    /** True when the tool deletes, overwrites, or removes data that can't be trivially reconstructed. */
    readonly destructiveHint: boolean;
    /** True when calling N times === calling once (modulo timing). Reads + scope-set-style writes. */
    readonly idempotentHint: boolean;
    /** True when the tool's effects reach OUTSIDE the workspace (Bash, send_message + broadcast,
     *  web_fetch, connector actions that hit external APIs, operator-visible UI cards). */
    readonly openWorldHint: boolean;
  };
  /** Anthropic-hosted server tools (web_search_20260209, web_fetch_20251128) — we declare them in the
   *  tools[] array but Anthropic executes them. Marked here so the registry skips local execute()
   *  dispatch for them. */
  readonly serverTool?: boolean;
  /** Override the default request/response shape used in the tools[] array. For server tools, this
   *  IS the entry (`{ type: 'web_search_20260209', name: 'web_search' }`) — no schema/description
   *  needed. */
  readonly apiOverride?: Record<string, unknown>;
  execute(input: unknown, ctx: ToolCtx): Promise<ToolResult>;
}

/** Anthropic Messages API tool definition shape after serialization. The registry's toApiSchema()
 *  produces an array of these for the `tools` request parameter. */
export interface ApiToolDefinition {
  readonly name?: string;
  readonly description?: string;
  readonly input_schema?: JsonSchema;
  readonly type?: string; // for server tools
  readonly strict?: boolean;
  readonly cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
  // Server-tool params (e.g. web_search has `max_uses`, `user_location`) flow through apiOverride.
  readonly [key: string]: unknown;
}

/** Helper to build a plain text ToolResult — the 90% case. */
export function textResult(text: string, opts: { isError?: boolean } = {}): ToolResult {
  return { content: [{ type: 'text', text }], isError: opts.isError };
}

/** Helper to build an error ToolResult — keeps the call sites short and consistent. */
export function errorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}
