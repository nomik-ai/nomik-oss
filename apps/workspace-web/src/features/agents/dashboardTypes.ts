// Read-models for the Agent Dashboard (mirror runtime-api domain/messaging/AgentProfile.ts).

export interface InboxStats {
  pending: number
  ackPending: number
  redelivered: number
  waiting: number
}

// AGENT-RUNTIME-IMAGE-VERSIONING.md §3 — five-field runtime image identity.
export interface ImageIdentity {
  semver: string
  gitSha: string
  builtAt: string
  digest: string
  ref: string
}

export interface AgentProfile {
  id: string
  alias?: string
  status: string
  autonomous: boolean
  model?: string
  persona?: Record<string, unknown>
  runtime: {
    containerId?: string
    containerStatus?: string
    ipAddress?: string
    ports?: number[]
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.3 — what this sandbox is running. Immutable for sandbox lifetime.
    image?: ImageIdentity
    // §8 — what a freshly-created sandbox would run right now (drift target).
    latestImage?: ImageIdentity
    // §8 — `image.digest === latestImage.digest`.
    isLatest?: boolean
  }
  inbox: InboxStats
  lastActivityAt?: string
  lastHeartbeatAt?: string
  skills?: string[]
  systemPrompt?: string
}

export interface ContextBySource {
  overhead: number
  messages: number
  toolResults: number
  thinking: number
}

export interface AgentMetrics {
  resource: { cpuPct: number; memBytes: number; netRxBytes: number; netTxBytes: number } | null
  disk: { totalBytes: number; transcriptsBytes: number; sessionsBytes: number; logBytes: number }
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number; total: number; liveWindow: number }
  cost: { lifetimeUsd: number; estimated: boolean }
  inbox: InboxStats
  sessions: { durable: number; largestWindow: number }
  turns: number
  contextWindow: ContextWindowSnapshot | null
}

export interface ContextWindowSnapshot {
  model: string
  max: number
  used: number
  free: number
  pctUsed: number
  bySource: ContextBySource
}

export interface SessionSummary {
  tid: string
  sessionId: string
  label: string
  title?: string
  model?: string
  state: 'live' | 'idle' | 'durable' | 'stale'
  lastAt?: string
  turns: number
  toolCalls: number
  tokensTotal: number
  bySource: ContextBySource
  transcriptBytes: number
}

export interface LedgerEntry {
  ts: string
  kind: string
  payload?: unknown
}

export interface ContextTurn {
  id: string
  ts?: string
  role: 'user' | 'assistant'
  kind: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'compact'
  tokens: number
  toolName?: string
  preview: string
  body: string
  durationMs?: number
}

export interface ContextModel {
  sessionId: string
  tid: string
  label: string
  title?: string
  model?: string
  createdAt?: string
  lastAt?: string
  turns: number
  toolCalls: number
  window: { tokensTotal: number; bySource: ContextBySource }
  timeline: ContextTurn[]
  files: string[]
  tools: string[]
}
