// 🟡 INFRASTRUCTURE LAYER — Agent dashboard read paths.
//
// Post-R12 follow-up extraction (WS-CONTAINER PR8f). The operator-UI read
// surface (profile / sessions / context / metrics / ledger / clearSession)
// is pure file-system + container-stats reads — has nothing to do with NATS
// messaging, just historically lumped onto the gateway because it WAS the
// god class. Carving it out leaves the gateway focused on messaging again.
//
// 7 public methods + 6 private helpers, ~200 LOC. No external API change —
// the gateway keeps the public methods as 1-line delegators (controllers
// still wire to `AgentMessagingGateway`). Pure extraction; zero behavior
// change.

import { promises as fs } from 'fs';
import { createLogger } from '@nomik/platform';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { SHARED_WORKSPACE_CONFIG } from '../../config/SharedWorkspaceConfig';
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import type { RosterRepository } from './RosterRepository';
import type { ContainerService } from '../../domain/services/ContainerService';
import type { SandboxRepository } from '../../domain/repositories/SandboxRepository';
import type { ImageIdentity } from '../../domain/messaging/AgentProfile';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'AgentDashboardService' });

/** Best-effort cleanup — see AgentLifecycleService for full rationale. Logged at DEBUG. */
const silentTeardown = (op: string) => (err: unknown) => {
  logger.debug(`${op} failed during teardown (ignored)`, {
    err: err instanceof Error ? err.message : String(err),
  });
};

/**
 * Minimal contract for the drift-detection service (AGENT-RUNTIME-IMAGE-VERSIONING.md §8).
 * Implemented by `infrastructure/runtime/RuntimeBuildService` (P4); the dashboard only
 * needs the read shape, so we declare it locally to keep this file independent of
 * the build-service implementation.
 */
export interface LatestImageProvider {
  getLatestImage(): ImageIdentity | undefined;
}
import {
  AgentProfile,
  AgentMetrics,
  SessionSummary,
  ContextModel,
  InboxStats,
  AgentRuntimeInfo,
  LedgerEntry,
} from '../../domain/messaging/AgentProfile';
import { AgentSummary } from '../../domain/messaging/AgentMessage';
import { parseTranscript, findTranscript, dirSize } from './contextParser';
import { windowForModel } from '../../domain/messaging/modelContextWindow';

import { INBOX_STREAM } from './agentStreams';

export interface AgentDashboardDeps {
  wsIdFor: (agentId: string) => string;
  aliasOf: (id: string) => string;
  isHuman: (id: string) => boolean;
  listAgents: () => Promise<AgentSummary[]>;
}

export class AgentDashboardService {
  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly roster: RosterRepository,
    private readonly containerService: ContainerService,
    private readonly deps: AgentDashboardDeps,
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.3 — persisted per-sandbox identity
    // lookup. Optional so legacy test wiring (which never reads imageIdentity)
    // doesn't break; production wiring (DIContainer) passes it.
    private readonly sandboxRepository?: SandboxRepository,
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §8 — drift surface. Optional for the
    // same reason; when absent, the profile renders only `runtime.image` and
    // omits `latestImage`/`isLatest`. Wired in P4.
    private readonly latestImageProvider?: LatestImageProvider,
  ) {}

  // FIX-2 F-HIGH-1: sync resolver lookup that throws on miss (no flat-path fallback).
  // Boot hydration warms the resolver cache from agent.agents, but agents created
  // POST-boot (via console-web AgentForm) aren't in it — `requireSync` would throw
  // for those. Use the async `getOrLoad` so the cache hydrates from PG on miss.
  // Boot hydration becomes a perf optimization, not a correctness requirement.
  private async agentMemDir(agentId: string): Promise<string> {
    const ws = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
    return `${SHARED_WORKSPACE_CONFIG.getAgentPath(agentId, ws)}/workspace/.memory`;
  }
  private inboxDurable(agentId: string): string {
    return 'worker-' + agentId.replace(/[^A-Za-z0-9_]/g, '_');
  }
  private async inboxStats(agentId: string): Promise<InboxStats> {
    try {
      const ws = await this.pool.get(this.deps.wsIdFor(agentId));
      const info = await ws.manager().consumers.info(INBOX_STREAM, this.inboxDurable(agentId));
      return { pending: info.num_pending ?? 0, ackPending: info.num_ack_pending ?? 0, redelivered: info.num_redelivered ?? 0, waiting: info.num_waiting ?? 0 };
    } catch {
      return { pending: 0, ackPending: 0, redelivered: 0, waiting: 0 };
    }
  }
  // Best-effort human label for a session key (tid): channel / thread / DM / board.
  // CHAT-LEAK fix: post-Phase-2 the group title lookup would need to be async
  // (store.getGroup(wsId, cid) hits NATS KV). Since this is a display-only
  // path on the agent-session view, we render the cid slice instead of the
  // title to keep the call sync. Follow-up: thread a wsId-keyed title cache
  // through bootstrapWorkspace if the agent-session view needs prettier labels.
  private tidLabel(tid: string): string {
    if (tid.includes('system.board')) return 'Board notifications';
    const ci = tid.indexOf('channel.');
    if (ci >= 0) {
      const after = tid.slice(ci + 'channel.'.length);
      if (after.includes('.t.')) {
        const cid = after.split('.t.')[0];
        return `Thread · #${cid.slice(0, 14)}…`;
      }
      const cid = after.replace(/\.[0-9a-f-]{8,}$/i, '').replace(/\.operator$/, '');
      return `#${cid.slice(0, 14)}…`;
    }
    const parts = tid.split('.').filter(Boolean);
    if (parts.length === 2) {
      const peer = parts.find((p) => !this.deps.isHuman(p)) ?? parts[0];
      return `DM · ${this.deps.aliasOf(peer)}`;
    }
    return tid.length > 40 ? tid.slice(0, 40) + '…' : tid;
  }
  private sidFileName(tid: string): string {
    return `${tid.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`;
  }

  async getAgentProfile(agentId: string): Promise<AgentProfile> {
    const s = (await this.deps.listAgents()).find((a) => a.id === agentId);
    // The roster is workspace-scoped post-§7.5; resolve the agent's home wsId
    // via the resolver. Cross-workspace access is blocked at the controller
    // boundary (§7.4) rather than re-checked here.
    const persona = this.roster.personaOf(this.deps.wsIdFor(agentId), agentId);
    const runtime: AgentRuntimeInfo = {};
    if (s?.containerId) {
      const info = await this.containerService.inspectContainer(s.containerId).catch(() => null);
      if (info) { runtime.containerId = info.containerId; runtime.containerStatus = info.status; runtime.ipAddress = info.ipAddress; runtime.ports = info.ports; }
      else runtime.containerId = s.containerId;
    }
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.3 + §8 — project the per-sandbox
    // image identity (captured at session create, persisted on the sandbox row)
    // alongside the host-wide latestImage so workspace-web can render version
    // + drift in one read. Sandboxes are keyed by sandboxId, not agentId, but
    // the AgentSummary surfaces containerId — and DockerContainerService.createContainer
    // names containers `sandbox-<sandboxId>`. We look the sandbox up by container
    // id via the repo's findByAgentId helper which already exists.
    if (this.sandboxRepository) {
      try {
        const sandboxes = await this.sandboxRepository.findByAgentId(agentId);
        // Most recent first (findByAgentId orders by created_at DESC); pick the one
        // matching the live containerId, else the newest.
        const sandbox = (s?.containerId && sandboxes.find((sb) => sb.containerId === s.containerId)) || sandboxes[0];
        if (sandbox?.imageIdentity) {
          runtime.image = sandbox.imageIdentity;
        }
      } catch (error) {
        logger.warn('agent.profile.sandbox_lookup.failed', {
          agentId,
          err: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (this.latestImageProvider) {
      const latest = this.latestImageProvider.getLatestImage();
      if (latest) {
        runtime.latestImage = latest;
        if (runtime.image) {
          runtime.isLatest = runtime.image.digest === latest.digest;
        }
      }
    }
    // Foundational context: the agent's AGENTS.md (the same context the worker runs with) + its skills.
    // AGENTS.md is the canonical cross-tool file; fall back to CLAUDE.md for agents not yet recreated.
    let systemPrompt: string | undefined;
    const ctxBaseWs = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
    const ctxBase = `${SHARED_WORKSPACE_CONFIG.getAgentPath(agentId, ctxBaseWs)}/workspace`;
    try { systemPrompt = await fs.readFile(`${ctxBase}/AGENTS.md`, 'utf8'); }
    catch { try { systemPrompt = await fs.readFile(`${ctxBase}/CLAUDE.md`, 'utf8'); } catch { /* */ } }
    return {
      id: agentId,
      alias: this.deps.aliasOf(agentId),
      status: s?.status ?? 'offline',
      autonomous: s?.autonomous ?? false,
      model: persona?.model,
      persona: persona as Record<string, unknown> | undefined,
      runtime,
      inbox: await this.inboxStats(agentId),
      lastActivityAt: s?.lastActivityAt,
      lastHeartbeatAt: s?.lastHeartbeatAt,
      skills: Array.isArray(persona?.skills) ? persona.skills : undefined,
      systemPrompt,
    };
  }

  private async listSessionFiles(memDir: string): Promise<Array<{ sessionId: string; tid: string }>> {
    const byTid = new Map<string, string>(); // tid → sessionId
    let files: string[] = [];
    try { files = await fs.readdir(`${memDir}/sessions`); } catch { return []; }
    // sidPath files (claude native id / codex thread id). Exclude gemini's <tid>.history.json (no sessionId).
    for (const f of files) {
      if (!f.endsWith('.json') || f.endsWith('.history.json')) continue;
      try {
        const j = JSON.parse(await fs.readFile(`${memDir}/sessions/${f}`, 'utf8'));
        if (j.sessionId) byTid.set(j.tid ?? f.replace(/\.json$/, ''), j.sessionId);
      } catch { /* skip */ }
    }
    // Non-Claude engines: a normalized transcript exists per tid even with no sidPath sessionId (gemini).
    // Use the tid itself as a synthetic sessionId — findTranscript resolves it by tid.
    for (const f of files) {
      if (!f.endsWith('.transcript.jsonl')) continue;
      const tid = f.replace(/\.transcript\.jsonl$/, '');
      if (!byTid.has(tid)) byTid.set(tid, tid);
    }
    return [...byTid].map(([tid, sessionId]) => ({ sessionId, tid }));
  }

  async getAgentSessions(agentId: string): Promise<SessionSummary[]> {
    const memDir = await this.agentMemDir(agentId);
    const now = Date.now();
    const out: SessionSummary[] = [];
    for (const { sessionId, tid } of await this.listSessionFiles(memDir)) {
      const label = this.tidLabel(tid);
      const tpath = await findTranscript(memDir, sessionId, tid);
      if (!tpath) {
        out.push({ tid, sessionId, label, state: 'durable', turns: 0, toolCalls: 0, tokensTotal: 0, bySource: { overhead: 0, messages: 0, toolResults: 0, thinking: 0 }, transcriptBytes: 0 });
        continue;
      }
      const parsed = await parseTranscript(tpath, { tid, sessionId, label });
      if (!parsed) continue;
      const m = parsed.model;
      const lastMs = m.lastAt ? Date.parse(m.lastAt) : 0;
      const state: SessionSummary['state'] = lastMs && now - lastMs > 24 * 3600 * 1000 ? 'stale' : 'durable';
      out.push({ tid, sessionId, label, title: m.title, model: m.model, state, lastAt: m.lastAt, turns: m.turns, toolCalls: m.toolCalls, tokensTotal: m.window.tokensTotal, bySource: m.window.bySource, transcriptBytes: parsed.bytes });
    }
    out.sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''));
    return out;
  }

  async getSessionContext(agentId: string, tid: string): Promise<ContextModel | null> {
    const memDir = await this.agentMemDir(agentId);
    let sessionId: string | undefined;
    try { sessionId = JSON.parse(await fs.readFile(`${memDir}/sessions/${this.sidFileName(tid)}`, 'utf8')).sessionId; } catch { /* */ }
    // No sessionId for gemini (host-transcript resume) — still resolvable via the normalized transcript by tid.
    const tpath = await findTranscript(memDir, sessionId ?? '', tid);
    if (!tpath) return null;
    return (await parseTranscript(tpath, { tid, sessionId: sessionId ?? tid, label: this.tidLabel(tid) }))?.model ?? null;
  }

  async getAgentMetrics(agentId: string): Promise<AgentMetrics> {
    const memDir = await this.agentMemDir(agentId);
    let resource: AgentMetrics['resource'] = null;
    const containerId = (await this.deps.listAgents()).find((a) => a.id === agentId)?.containerId;
    if (containerId) {
      const m = await this.containerService.getContainerMetrics(containerId).catch(() => null);
      if (m) resource = { cpuPct: m.cpuUsage, memBytes: m.memoryUsage, netRxBytes: m.networkRx, netTxBytes: m.networkTx };
    }
    const transcriptsBytes = await dirSize(`${memDir}/claude-projects`);
    const sessionsBytes = await dirSize(`${memDir}/sessions`);
    let logBytes = 0; try { logBytes = (await fs.stat(`${memDir}/worker.log`)).size; } catch { /* */ }
    const totalBytes = await dirSize(memDir);

    const tok = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
    let turns = 0, largestWindow = 0, durable = 0;
    let largestBySource: { overhead: number; messages: number; toolResults: number; thinking: number } | null = null;
    for (const { sessionId, tid } of await this.listSessionFiles(memDir)) {
      durable++;
      const tpath = await findTranscript(memDir, sessionId, tid); if (!tpath) continue;
      const parsed = await parseTranscript(tpath, { tid, sessionId, label: '' }); if (!parsed) continue;
      tok.input += parsed.accumulated.input; tok.output += parsed.accumulated.output;
      tok.cacheRead += parsed.accumulated.cacheRead; tok.cacheCreation += parsed.accumulated.cacheCreation;
      turns += parsed.model.turns;
      if (parsed.model.window.tokensTotal > largestWindow) {
        largestWindow = parsed.model.window.tokensTotal;
        largestBySource = parsed.model.window.bySource;
      }
    }
    const total = tok.input + tok.output + tok.cacheRead + tok.cacheCreation;
    // Live context-window snapshot: the most-loaded session is the one closest to compaction.
    // Model source = the agent's PROVISIONED model from the persona roster (source of truth) — the
    // transcript's `msg.model` is unreliable when routing through compat endpoints (e.g. DeepSeek's
    // Anthropic-format proxy returns "claude-haiku-*" while the real model is "deepseek-v4-*";
    // see _oracle-prompt-lock.ts:36). Falls back to the parsed model only when persona has none.
    let contextWindow: AgentMetrics['contextWindow'] = null;
    if (largestBySource && largestWindow > 0) {
      const personaModel = this.roster.personaOf(this.deps.wsIdFor(agentId), agentId)?.model as string | undefined;
      const model = personaModel || 'unknown';
      const max = windowForModel(model);
      const used = Math.min(largestWindow, max);
      contextWindow = {
        model,
        max,
        used,
        free: Math.max(0, max - used),
        pctUsed: max > 0 ? used / max : 0,
        bySource: largestBySource,
      };
    }
    // WS3 retired metrics.json (locked decision §219). Lifetime cost truth lives
    // in the workspaces-api ledger (workspace.cost_event); GET /v1/api/usage
    // returns the rollup. The dashboard pulls the authoritative number from
    // there; this gateway path returns the token-derived estimate so callers
    // that haven't migrated still see a (clearly flagged) figure.
    const lifetimeUsd = (tok.input / 1e6) * 3 + (tok.output / 1e6) * 15 + (tok.cacheRead / 1e6) * 0.3 + (tok.cacheCreation / 1e6) * 3.75;
    const estimated = true;
    return {
      resource,
      disk: { totalBytes, transcriptsBytes, sessionsBytes, logBytes },
      tokens: { ...tok, total, liveWindow: largestWindow },
      cost: { lifetimeUsd, estimated },
      inbox: await this.inboxStats(agentId),
      sessions: { durable, largestWindow },
      turns,
      contextWindow,
    };
  }

  // The agent's decision ledger (.memory/decisions/ledger.ndjson): newest-first, capped.
  async getAgentLedger(agentId: string, limit = 300): Promise<LedgerEntry[]> {
    let raw: string;
    try {
      const memDir = await this.agentMemDir(agentId);
      raw = await fs.readFile(`${memDir}/decisions/ledger.ndjson`, 'utf8');
    } catch { return []; }
    const out: LedgerEntry[] = [];
    for (const ln of raw.split('\n')) {
      if (!ln.trim()) continue;
      try { const e = JSON.parse(ln); if (e && typeof e.kind === 'string') out.push({ ts: e.ts, kind: e.kind, payload: e.payload }); } catch { /* skip bad line */ }
    }
    return out.reverse().slice(0, limit);
  }

  // Clear one session's durable context: drop its resume id + transcript so the thread starts fresh
  // next time it's served. (A live in-memory session continues until it ends; this affects the resume.)
  async clearSession(agentId: string, tid: string): Promise<void> {
    const memDir = await this.agentMemDir(agentId);
    const sidFile = `${memDir}/sessions/${this.sidFileName(tid)}`;
    let sessionId: string | undefined;
    try { sessionId = JSON.parse(await fs.readFile(sidFile, 'utf8')).sessionId; } catch { /* */ }
    await fs.rm(sidFile, { force: true }).catch(silentTeardown('fs.rm sidFile'));
    if (sessionId) {
      const tpath = await findTranscript(memDir, sessionId);
      if (tpath) await fs.rm(tpath, { force: true }).catch(silentTeardown('fs.rm transcript'));
    }
  }
}
