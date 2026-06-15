// ToolRegistry — the engine's lookup table from tool name to Tool implementation, plus the
// serializer that turns the registered tools into the Anthropic Messages API `tools[]` array
// (with optional cache_control on the last entry per WS-RUNTIME-cli-less-engines D-CLI-6).
// The registry is the single dispatch point for in-process built-ins; MCP-sourced tools are
// registered alongside via fromMcp().

import { safeStartSpan, sentry } from '../observability/trace';
// OTel SpanStatusCode.ERROR — see agent-worker.ts for rationale (one-line constant beats
// an extra external dependency on @sentry/core just to import this number).
const SPAN_STATUS_ERROR = 2 as const;
import type { ApiToolDefinition, JsonSchema, Tool, ToolCtx, ToolResult } from './types';
import { errorResult } from './types';

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  // PERF (PERF-HOT-PATH §5.4): version counter bumped on every mutation that
  // affects toApiSchema output. The cache below keys on (version, cacheTail
  // JSON, eager Set reference) — O(1) lookup, O(1) mutation. Cannot lie:
  // every mutation funnels through register/unregister (verified by grep —
  // no this.tools.set/delete outside these methods).
  private version = 0;
  // Cached toApiSchema result. Cleared by version bump on mutation OR by ENV
  // kill-switch TOOL_SCHEMA_CACHE_DISABLE=1 (D-PERF-10).
  private apiSchemaCache: {
    version: number;
    cacheTailJson: string;
    eagerRef: ReadonlySet<string> | null;
    result: ApiToolDefinition[];
  } | null = null;

  /** Register a tool. Throws on duplicate name — caller (the engine) is responsible for ordering
   *  registrations such that intended overrides happen first OR using a fresh registry per session. */
  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`ToolRegistry: duplicate registration for tool '${tool.name}'`);
    }
    this.tools.set(tool.name, tool);
    this.version++;
    this.apiSchemaCache = null;
  }

  /** Bulk-register helper for the engine's startup phase. */
  registerAll(tools: readonly Tool[]): void {
    for (const t of tools) this.register(t);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** Remove a tool by name. Returns true if it was present. Used for mid-session tool removal —
   *  e.g. a connector revoked while the agent runs (tools/list_changed → re-list drops it). */
  unregister(name: string): boolean {
    const removed = this.tools.delete(name);
    if (removed) {
      this.version++;
      this.apiSchemaCache = null;
    }
    return removed;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return Array.from(this.tools.values());
  }

  size(): number {
    return this.tools.size;
  }

  /** Execute a tool by name. Returns an isError ToolResult if the tool isn't registered (we keep
   *  the loop running with a clear signal rather than throwing — Claude reads is_error and adapts). */
  async execute(name: string, input: unknown, ctx: ToolCtx): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return errorResult(`Tool '${name}' is not registered. Available: ${this.list().map((t) => t.name).join(', ')}`);
    }
    if (tool.serverTool) {
      // Anthropic executes server tools on its infra — we never reach here in the normal flow
      // because the API returns the result directly. Defensive guard if a server tool somehow
      // shows up in a tool_use block (shouldn't happen).
      return errorResult(`Tool '${name}' is an Anthropic server tool; should not be dispatched locally`);
    }
    // Child span — gives per-tool latency on the parent agent.session span, and an isError
    // status when the tool result flags one. The span is no-op when SENTRY_DSN is unset.
    // safeStartSpan: a Sentry SDK fault must NEVER halt tool dispatch — the agent's whole
    // capability set goes through this path. Body receives a NOOP_SPAN if Sentry throws.
    return safeStartSpan(
      {
        name: `tool.${name}`,
        op: 'tool.execute',
        attributes: {
          'tool.name': name,
          'agent.id': ctx.agentId,
          'agent.thread': ctx.threadId,
        },
      },
      async (span) => {
        try {
          const result = await tool.execute(input, ctx);
          if (result.isError) span.setStatus({ code: SPAN_STATUS_ERROR, message: 'tool_returned_error' });
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          span.setStatus({ code: SPAN_STATUS_ERROR, message: msg.slice(0, 100) });
          // Single dispatch point covers every in-process tool + every MCP-sourced tool across
          // all 5 engines. Fingerprint per tool name so a broken tool groups to one issue.
          try {
            sentry()?.captureException(err, {
              tags: { layer: 'tool', tool: name, agent: ctx.agentId, thread: ctx.threadId },
              fingerprint: ['tool-error', name],
            });
          } catch { /* */ }
          return errorResult(`Tool '${name}' threw: ${msg}`);
        }
      },
    );
  }

  /** Serialize the registered tools into the Anthropic Messages API tools[] array.
   *
   *  `cacheTail` places a cache_control breakpoint that caches the eager tools prefix (D-CLI-6).
   *
   *  `eager` opts into the Tool Search Tool split: tools for which `eager(name)` is false (and that
   *  aren't server tools) are emitted LAST with `defer_loading: true` — their schema is hidden from
   *  the model until it expands them via the Tool Search Tool. Eager tools (incl. all server tools)
   *  come first, and the cache breakpoint lands on the LAST EAGER entry so the cached prefix stays
   *  stable even as the deferred (e.g. per-workspace connector) tail changes. When `eager` is
   *  omitted, every tool is eager and the breakpoint lands on the last tool — the pre-split behavior. */
  toApiSchema(opts: {
    cacheTail?: { type: 'ephemeral'; ttl?: '5m' | '1h' };
    // Accepts a ReadonlySet (cacheable — identity-keyed) OR a predicate function
    // (bypasses cache — closures can't be safely identity-keyed). In-tree callers
    // pass a Set; the function form is back-compat for any external/test caller.
    eager?: ReadonlySet<string> | ((name: string) => boolean);
  } = {}): ApiToolDefinition[] {
    // PERF (PERF-HOT-PATH §5.4): cache the serialized schema across turns when
    // the registry hasn't mutated, cacheTail is value-stable, and eager is a Set
    // (identity-keyed — engine reassigns eagerSet on hot-load, never mutates in
    // place). Function-form eager bypasses cache. ENV kill-switch disables the
    // cache entirely without redeploy (D-PERF-10).
    const eagerIsFn = typeof opts.eager === 'function';
    const cacheEnabled = !eagerIsFn && process.env.TOOL_SCHEMA_CACHE_DISABLE !== '1';
    let cacheTailJson = '';
    let eagerRef: ReadonlySet<string> | null = null;
    if (cacheEnabled) {
      cacheTailJson = opts.cacheTail ? JSON.stringify(opts.cacheTail) : '';
      eagerRef = (opts.eager as ReadonlySet<string> | undefined) ?? null;
      if (
        this.apiSchemaCache
        && this.apiSchemaCache.version === this.version
        && this.apiSchemaCache.cacheTailJson === cacheTailJson
        && this.apiSchemaCache.eagerRef === eagerRef
      ) {
        return this.apiSchemaCache.result;
      }
    }

    const list = this.list();
    if (list.length === 0) {
      if (cacheEnabled) {
        this.apiSchemaCache = { version: this.version, cacheTailJson, eagerRef, result: [] };
      }
      return cacheEnabled ? this.apiSchemaCache!.result : [];
    }

    // Normalize Set vs Function so the body uses one predicate API.
    const eagerPred: ((name: string) => boolean) | undefined = !opts.eager
      ? undefined
      : eagerIsFn
        ? (opts.eager as (name: string) => boolean)
        : (n: string) => (opts.eager as ReadonlySet<string>).has(n);

    const isEager = (t: Tool): boolean => !eagerPred || t.serverTool === true || eagerPred(t.name);
    const eager = list.filter(isEager);
    const deferred = eagerPred ? list.filter((t) => !isEager(t)) : [];
    const ordered = [...eager, ...deferred];
    const lastEagerIdx = eager.length - 1;

    const result = ordered.map((t, idx) => {
      const cacheTail = opts.cacheTail && idx === lastEagerIdx ? { cache_control: opts.cacheTail } : {};
      const deferTag = idx >= eager.length ? { defer_loading: true as const } : {};

      // Server tools: use the apiOverride verbatim (e.g. {type:'web_search_20260209', name:'web_search'}).
      if (t.serverTool) {
        return { ...(t.apiOverride ?? { name: t.name }), ...cacheTail };
      }
      // In-process tools: standard {name, description, input_schema} shape. Anthropic's
      // input_schema validator only accepts a subset of JSON Schema (no `minimum`, `maxLength`,
      // etc.) — sanitize before sending so internally-useful constraints (like `minimum: 1`
      // for line numbers) don't blow up the API call.
      return {
        name: t.name,
        description: t.description,
        input_schema: sanitizeSchemaForAnthropic(t.inputSchema) as JsonSchema,
        ...(t.apiOverride ?? {}),
        ...cacheTail,
        ...deferTag,
      };
    });

    if (cacheEnabled) {
      this.apiSchemaCache = { version: this.version, cacheTailJson, eagerRef, result };
    }
    return result;
  }
}

// Anthropic's input_schema validator rejects validation-constraint keywords that JSON Schema
// supports (minimum/maximum/minLength/etc.) — keep them in our source schemas (informative +
// useful for our own Layer A unit tests) but strip when serializing for the API.
const UNSUPPORTED_KEYWORDS = new Set([
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'pattern',
  'minItems', 'maxItems', 'uniqueItems',
  'multipleOf',
  'minProperties', 'maxProperties',
]);

export function sanitizeSchemaForAnthropic(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(sanitizeSchemaForAnthropic);
  if (!input || typeof input !== 'object') return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (UNSUPPORTED_KEYWORDS.has(k)) continue;
    out[k] = sanitizeSchemaForAnthropic(v);
  }
  return out;
}
