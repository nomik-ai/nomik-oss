// EngineHost — the one host-binding surface of the shared engine package.
// (docs/specs/AGENT-ENGINE-PACKAGE.md §2 — the EngineDeps contract, realized as a module-level
// binding configured ONCE at host boot rather than threaded through every openSession call.
// Rationale: per-call forwarding is the exact bug-class behind TL-async-subagents-return-empty-
// output (a forgotten opts.baseURL forward); a boot-time binding can't be forgotten per-call,
// and it mirrors the proven setAgentSpawner registration pattern the engines already used.)
//
// The two hosts:
//   • agent-runtime/agent-worker — builtinTools: BUILT_IN_TOOLS, makeHooks: defaultHooks,
//     skills: { buildTurnHints, refreshWorkspaceSkills }, registerSpawner: setAgentSpawner.
//   • nomik-local — builtinTools: gate-wrapped ToolSpecs (runGated inside execute), makeHooks
//     omitted (no hooks), skills omitted, registerSpawner: its own sub-agent spawner sink.
//
// Everything else the engines need (MCP wiring, resilience, session persistence, server tools,
// run context) lives IN the package — only the genuinely host-specific seams appear here.

import type { Tool, ToolCtx } from './tools/types';
import type { HookEvent, HookMatcher } from './hooks/types';

/** Sub-agent spawn request — the contract between an engine's recursive spawner and the host's
 *  Agent tool. (Type moved here from the worker's tools/Agent.ts so both sides share it.) */
export interface AgentSpawnRequest {
  readonly agentType: string;
  readonly prompt: string;
  readonly allowedTools?: readonly string[];
  /** Parent's tool_use_id — forwarded to SubagentStart/SubagentStop hooks so observers can
   *  correlate the sub-agent's events back to the parent turn. */
  readonly parentToolUseId: string;
  /** Engine spawners that support async cancellation respect this AbortSignal (wired to the
   *  SDK stream); when TaskStop fires, the spawner's Promise rejects with AbortError. */
  readonly abortSignal?: AbortSignal;
}

// ctx is OPTIONAL: the engines' own spawner closures ignore it (they capture the session's
// openSession + opts directly); only the worker's Agent tool passes a real ToolCtx through. A host
// that drives the spawner itself (nomik-local) omits it — no fake-ctx cast at the call site.
export type AgentSpawner = (req: AgentSpawnRequest, ctx?: ToolCtx) => Promise<string>;

export interface EngineHost {
  /** Host tool set registered into every session's ToolRegistry (the worker's BUILT_IN_TOOLS;
   *  nomik-local's gate-wrapped specs). Server tools are package-internal and NOT included here. */
  builtinTools: readonly Tool[];
  /** Per-session lifecycle hooks (the worker's defaultHooks: audit + path-guard + bash-sanity).
   *  Default: no hooks. */
  makeHooks: (memDir: string) => Array<{ event: HookEvent; hook: HookMatcher<HookEvent> }>;
  /** Workspace-skills context (worker-only): per-turn connector/skill hint lines + background
   *  catalog refresh. Hosts without a skills source omit it — engines degrade to empty hints. */
  skills?: {
    // `appliedSkills` is the set the influence path inline-pushed for THIS turn (governing skills the
    // agent follows by construction). Engines yield a `skill_applied` event per entry so the chat reply
    // can attribute "skill used" even when no visible skill_load tool call was made.
    // `opts.trustedAsk` (provenance) gates the INFLUENCE force-push: true only when the turn traces to
    // human-authored intent (operator message / workflow step). When false (peer delegation, system
    // event, self-continuation) a strong match is downgraded to discovery, severing the confabulation
    // feedback loop (TL-skill-influence-push-confabulation-feedback-loop). Omitted ⇒ true (unchanged).
    buildTurnHints(toolNames: readonly string[], userText: string, opts?: { trustedAsk?: boolean }): Promise<{ connectorLine: string; skillLine: string; appliedSkills: Array<{ name: string; title: string }> }>;
    refreshWorkspaceSkills(): Promise<void>;
  };
  /** Sink the engines register their recursive sub-agent spawner into (the worker passes its
   *  Agent-tool setAgentSpawner; nomik-local passes its own). Hosts without a sub-agent surface
   *  omit it — registration becomes a no-op. */
  registerSpawner?: (spawner: AgentSpawner | null) => void;
  /** The eager/deferred tool-projection POLICY. Given the session's available tool names + an
   *  opaque kind hint, return the set to keep EAGER (full schema every request); the rest defer
   *  behind the Tool Search Tool. The engine owns the defer MECHANISM; the host owns which named
   *  tools are eager (the platform's tier policy lives in agent-worker; nomik-local omits this).
   *  Omitted ⇒ every available tool is eager — the correct default for a small local surface. */
  eagerPolicy?: (available: readonly string[], kindHint?: string) => Set<string>;
  /** Inner-elicitation config: the MCP elicitation handler answers a server's `elicitation/create`
   *  with a tight model call. The host supplies the key + (optionally) the model — the package
   *  never reads a platform env var. Omitted (or no apiKey) ⇒ elicitation soft-declines. */
  elicitConfig?: { apiKey?: string; model?: string };
}

const defaultHost: EngineHost = {
  builtinTools: [],
  makeHooks: () => [],
};

let host: EngineHost = defaultHost;

/** Configure the host bindings ONCE at boot, before the first openSession. Partial: omitted
 *  fields keep their inert defaults (empty tools, no hooks, no skills, no spawner sink). */
export function configureEngineHost(h: Partial<EngineHost>): void {
  host = { ...defaultHost, ...h };
}

/** Read the current host bindings (engine-internal). */
export function engineHost(): EngineHost {
  return host;
}
