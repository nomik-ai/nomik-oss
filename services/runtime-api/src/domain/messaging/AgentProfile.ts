// 🔵 DOMAIN LAYER - Agent dashboard read-models (host-side observability).
//
// Built by the gateway from data that already exists: AgentSummary (status), the container
// (docker stats), the JetStream inbox consumer (backlog), and the durable per-agent transcripts
// (.memory/sessions/<tid>.json + claude-projects/**/<sessionId>.jsonl → the ContextModel).
// See AGENT-PROFILE-AND-SESSIONS-DESIGN.md.

export interface InboxStats {
  pending: number; // queued, not yet pulled
  ackPending: number; // pulled, awaiting ack (in-flight)
  redelivered: number; // retry churn — high = stuck/looping
  waiting: number; // pull requests waiting
}

/**
 * Identity of the sandbox runtime image (AGENT-RUNTIME-IMAGE-VERSIONING.md §3).
 *
 * Five orthogonal fields:
 *  - `semver` — `agent-runtime/package.json` version baked at build time.
 *  - `gitSha`  — short SHA of the source the image was built from.
 *  - `builtAt` — ISO-8601 UTC timestamp of the build.
 *  - `digest`  — content-addressed Docker digest (`sha256:…`). Ground truth.
 *  - `ref`     — Docker tag the sandbox was started with (e.g. `…/sandbox:latest`).
 *
 * Captured host-side from OCI labels (`org.opencontainers.image.*`) at session
 * create time, then asserted against the worker's self-reported envelope.
 */
export interface ImageIdentity {
  semver: string;
  gitSha: string;
  builtAt: string;
  digest: string;
  ref: string;
}

export interface AgentRuntimeInfo {
  containerId?: string;
  containerStatus?: string;
  ipAddress?: string;
  ports?: number[];
  /** What THIS sandbox runs (immutable for the sandbox lifetime). §6. */
  image?: ImageIdentity;
  /** What a freshly-created sandbox would run right now. §8. */
  latestImage?: ImageIdentity;
  /** `image.digest === latestImage.digest`. §8 drift surface. */
  isLatest?: boolean;
}

export interface AgentProfile {
  id: string;
  alias?: string;
  status: string; // 'working' | 'online' | 'connecting' | 'offline'
  autonomous: boolean;
  model?: string;
  persona?: Record<string, unknown>;
  runtime: AgentRuntimeInfo;
  inbox: InboxStats;
  lastActivityAt?: string;
  lastHeartbeatAt?: string;
  /** The agent's foundational context: skills it carries + its full system prompt (CLAUDE.md). */
  skills?: string[];
  systemPrompt?: string;
}

/** Where the tokens in a context window go (estimated from the transcript; `overhead` = system + tool schema). */
export interface ContextBySource {
  overhead: number;
  messages: number;
  toolResults: number;
  thinking: number;
}

export interface AgentMetrics {
  resource: { cpuPct: number; memBytes: number; netRxBytes: number; netTxBytes: number } | null;
  disk: { totalBytes: number; transcriptsBytes: number; sessionsBytes: number; logBytes: number };
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number; total: number; liveWindow: number };
  cost: { lifetimeUsd: number; estimated: boolean };
  inbox: InboxStats;
  sessions: { durable: number; largestWindow: number };
  turns: number;
  /** Live context-window snapshot for the agent's largest session — what's near the cap, what's free. */
  contextWindow: ContextWindowSnapshot | null;
}

/** Snapshot of the largest live context window for an agent. `used` reflects the most-loaded session
 *  (the one closest to compaction); `max` comes from the model registry; `bySource` is that session's
 *  attribution from the transcript parser. `null` when there is no usable session yet. */
export interface ContextWindowSnapshot {
  model: string;
  max: number;
  used: number;
  free: number;
  pctUsed: number; // 0–1
  bySource: ContextBySource;
}

export interface ContextTurn {
  id: string;
  ts?: string;
  role: 'user' | 'assistant';
  kind: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'compact';
  tokens: number; // estimated tokens of this block
  toolName?: string;
  preview: string; // first ~200 chars (list density)
  body: string; // full content, capped (drill-down); truncated marker appended if clipped
  durationMs?: number; // wall-clock gap since the previous turn (latency surfacing)
}

export interface ContextModel {
  sessionId: string;
  tid: string;
  label: string;
  title?: string;
  model?: string;
  createdAt?: string;
  lastAt?: string;
  turns: number;
  toolCalls: number;
  window: { tokensTotal: number; bySource: ContextBySource };
  timeline: ContextTurn[];
  /** Files this session loaded into context (from Read/Write/Edit tool calls). */
  files: string[];
  /** Tools the agent actually invoked in this session (the active tool surface). */
  tools: string[];
}

export interface SessionSummary {
  tid: string;
  sessionId: string;
  label: string;
  title?: string;
  model?: string;
  state: 'live' | 'idle' | 'durable' | 'stale';
  lastAt?: string;
  turns: number;
  toolCalls: number;
  tokensTotal: number;
  bySource: ContextBySource;
  transcriptBytes: number;
}

/** One entry in an agent's decision ledger (.memory/decisions/ledger.ndjson). */
export interface LedgerEntry {
  ts: string;
  kind: string;
  payload?: unknown;
}

/** Lifetime token totals summed across a transcript (for §6.3 metrics). */
export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}
