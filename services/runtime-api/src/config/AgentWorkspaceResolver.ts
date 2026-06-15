// Maps agentId → workspaceId so the four host-side path consumers (container bind, file API,
// fs watcher, NATS gateway) compute the SAME workspace-scoped path the container mounts.
//
// FIX-2 F-HIGH-1: Postgres is the source of truth (agent.agents.workspace_id, set-once at
// agent-create). This module caches the mapping in memory so the hot paths don't take a
// per-call DB hit. Because workspace_id is SET-ONCE and never mutates, a cached entry can
// never go stale — so the cache is PERMANENT (no TTL). An earlier 60s TTL meant boot-
// hydrated entries expired, after which the sync paths (`get`/`requireSync`, e.g. the NATS
// gateway's `wsIdFor`) threw "not registered with AGENT_WORKSPACE_RESOLVER" for any agent
// that hadn't been touched in the last 60s — a production 400 on channel sends >60s after
// a runtime-api boot. Boot hydration walks the entire `agent.agents` table, and `set()`
// covers agents created after boot, so once a mapping is cached it stays correct forever.
// (agentIds are UUIDs, never reused, so a deleted agent's stale entry is harmless.)
//
// CRITICAL contract change: a missing workspaceId is now an ERROR (not a fallback to the
// flat <base>/agents/<id> layout). Before this fix, the legacy fallback let agent X in
// workspace A read agent X's files in workspace B for the same agentId — see
// docs/qa-reports/api/runtime-api.md F-HIGH-1. Callers MUST use `getOrLoad` (async, PG-
// backed) or `requireSync` (sync, cache-only, throws on miss). The sync helper exists for
// the NATS gateway internals where async conversion would ripple through dozens of bus
// handlers — boot hydration covers every agent there, so a sync miss is genuinely a bug
// (deleted agent or unscoped legacy id) and the throw surfaces it.

import type { Database } from '@nomik/platform';

export class AgentWorkspaceUnresolvableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentWorkspaceUnresolvableError';
  }
}

interface CacheEntry {
  workspaceId: string;
  expiresAt: number;
}

// Permanent by default (workspace_id is immutable — see header). Tests may pass a
// finite ttl to exercise the expiry branch; production uses the no-expiry singleton.
const DEFAULT_TTL_MS = Infinity;

export class AgentWorkspaceResolver {
  private readonly cache = new Map<string, CacheEntry>();
  private db: Database | null = null;
  private readonly ttlMs: number;

  constructor(ttlMs = DEFAULT_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  /** Wire the PG handle used by `getOrLoad` for cache-miss lookups. Called once from
   *  the DIContainer at boot. Without it, `getOrLoad` falls back to whatever's
   *  already cached and throws if absent. */
  setDatabase(db: Database): void {
    this.db = db;
  }

  /** Cache-only synchronous lookup. Returns undefined for a stale or missing entry.
   *  Callers that need a guaranteed answer must use `getOrLoad` (async) or
   *  `requireSync` (sync but throws on miss). */
  get(agentId: string): string | undefined {
    const entry = this.cache.get(agentId);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      // expired — drop and force a refresh on the next async call
      this.cache.delete(agentId);
      return undefined;
    }
    return entry.workspaceId;
  }

  /** Sync cache-only lookup that throws on miss. Use this from sync paths where boot
   *  hydration is expected to have populated the cache (NATS gateway internals); the
   *  throw beats a silent bleed when the assumption breaks. */
  requireSync(agentId: string): string {
    const v = this.get(agentId);
    if (!v) {
      throw new AgentWorkspaceUnresolvableError(
        `agent ${agentId} not in resolver cache — boot hydration missed it or the agent was deleted`,
      );
    }
    return v;
  }

  /** Async resolve with PG fallback. Returns cached value when fresh, otherwise queries
   *  `agent.workspace_for_agent($id)` and caches the result. The helper is a SECURITY
   *  DEFINER PL/pgSQL function (agents-api migration 010) that bypasses FORCEd RLS
   *  on `agent.agents` — required because the resolver runs from outside any per-
   *  request workspace context (boot hydration + cold-start path). Throws
   *  AgentWorkspaceUnresolvableError when no row exists. NEVER falls back to a
   *  flat-unscoped layout. */
  async getOrLoad(agentId: string): Promise<string> {
    const cached = this.get(agentId);
    if (cached) return cached;
    if (!this.db) {
      throw new AgentWorkspaceUnresolvableError(
        `agent ${agentId} not in resolver cache and no DB available for lookup (call setDatabase at boot)`,
      );
    }
    const r = await this.db.query<{ wid: string | null }>(
      'SELECT agent.workspace_for_agent($1) AS wid',
      [agentId],
    );
    const wid = r.rows[0]?.wid;
    if (!wid) {
      throw new AgentWorkspaceUnresolvableError(
        `agent ${agentId} has no workspace mapping in agent.agents`,
      );
    }
    this.set(agentId, wid);
    return wid;
  }

  /** Cache an authoritative mapping (set-once at agent or session create). */
  set(agentId: string, workspaceId: string): void {
    if (!agentId || !workspaceId) return;
    const expiresAt = this.ttlMs === Infinity ? Infinity : Date.now() + this.ttlMs;
    this.cache.set(agentId, { workspaceId, expiresAt });
  }

  bulkLoad(links: ReadonlyArray<{ agentId: string; workspaceId: string }>): void {
    for (const { agentId, workspaceId } of links) this.set(agentId, workspaceId);
  }

  /** Distinct workspace ids currently mapped (any cached agent → its workspace). Boot hydration
   *  walks the whole `agent.agents` table, so this covers every workspace that has an agent.
   *  Used by background sweeps that iterate workspaces (e.g. the gateway's self-orchestration
   *  timer), which intersect this with the NATS pool's live set so no inactive tenant is touched.
   *  Stale entries are tolerated — callers gate on `pool.has(wsId)`. */
  workspaceIds(): string[] {
    return [...new Set([...this.cache.values()].map((e) => e.workspaceId))];
  }

  /** Test-only — clear the cache between cases. */
  clear(): void {
    this.cache.clear();
  }
}

export const AGENT_WORKSPACE_RESOLVER = new AgentWorkspaceResolver();
