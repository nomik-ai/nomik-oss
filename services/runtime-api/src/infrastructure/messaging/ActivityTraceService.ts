// 🟡 INFRASTRUCTURE LAYER — AGENT_ACTIVITY read paths.
//
// Post-R12 follow-up extraction (WS-CONTAINER PR8h). The AGENT_ACTIVITY
// stream is a durable "watch it think" feed — every per-turn event the
// worker emits gets persisted there. The read paths in this file power
// the operator UI's live trace + the message-trace reconstruction the
// channel-page renderer uses to backfill agent-authored messages that
// lack an embedded trace (DMs, pre-feature messages).
//
// 2 public methods (getAgentActivity, getEvents) + 3 private helpers
// (fetchActivityRaw, getAgentTurns, attachReconstructedTraces). ~115
// LOC of pure JetStream READ paths. Pure extraction; zero behavior
// change.

import { DeliverPolicy } from 'nats';
import {
  activitySubject as buildActivitySubject,
  subjAnyWs,
} from '@nomik/platform';
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import { makeActivityChannelFilter } from './activityChannelFilter';
import {
  WorkerEvent,
  parseActivityLine,
  toAgentEvent,
  groupTurns,
  isLiveOnlyEvent,
} from './ActivityTrace';
import { AgentEvent, ActivityQuery, MessageTrace } from '../../domain/messaging/AgentEvent';
import { ChannelMessage, ChatMessage } from '../../domain/messaging/Channel';

import { ACTIVITY_STREAM } from './agentStreams';
import { appEnv } from '../config/environment';

const ACTIVITY_SCAN_CAP = appEnv.activityScanCap;

export interface ActivityTraceDeps {
  wsId: () => string;
  wsIdFor: (agentId: string) => string;
  isHuman: (id: string) => boolean;
}

export class ActivityTraceService {
  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly deps: ActivityTraceDeps,
  ) {}

  // Read raw worker events from the durable stream. Global reads use a sequence
  // window (exact last-N); per-agent reads use the subject count (or a time window).
  private async fetchActivityRaw(filter: string, opts: { limit: number; sinceISO?: string }): Promise<WorkerEvent[]> {
    const ws = await this.pool.get(this.deps.wsId());
    const jsm = ws.manager();
    const js = ws.jetstream();
    const sc = ws.sc;
    const sinfo = await jsm.streams.info(ACTIVITY_STREAM).catch(() => null);
    if (!sinfo) return [];
    const state: any = sinfo.state ?? {};
    const first = state.first_seq ?? 0;
    const last = state.last_seq ?? 0;
    if (!last || last < first) return [];

    // Two fast paths. Both deliver an EXACT message count so fetch never blocks on its
    // `expires` timer. NB: setting deliver_policy:All on an ordered consumer hangs the
    // pull in nats 2.29 — so the per-agent path leaves deliver_policy at its default
    // ("all" from the beginning) and we filter/tail in JS instead of a time-based start.
    const isWildcard = filter.endsWith('>');
    // R11 — every call here creates a fresh ephemeral ordered consumer on the broker
    // (live audit found 26 stacked on one agent's subject). Default reaper is 5min;
    // we complete the fetch in <3s, so 10s is generous slack. Cuts steady-state
    // consumer count ~30× without changing read behavior.
    const cfg: any = { filterSubjects: [filter], inactive_threshold: 10_000_000_000 };
    let want: number;
    if (isWildcard) {
      // Global: the last `limit` by stream sequence (every message matches the wildcard).
      const startSeq = Math.max(first, last - opts.limit + 1);
      cfg.deliver_policy = DeliverPolicy.StartSequence;
      cfg.opt_start_seq = startSeq;
      want = last - startSeq + 1;
    } else {
      // Per-agent: exact subject — read all of this agent's events (bounded by retention),
      // then apply `sinceISO`/`limit` in JS. Subject count gives an exact, non-blocking want.
      const sub = await jsm.streams.info(ACTIVITY_STREAM, { subjects_filter: filter }).catch(() => null);
      const count = (sub?.state.subjects ?? {})[filter] ?? 0;
      if (!count) return [];
      want = Math.min(count, ACTIVITY_SCAN_CAP);
    }
    if (want <= 0) return [];

    const out: WorkerEvent[] = [];
    try {
      const consumer = await js.consumers.get(ACTIVITY_STREAM, cfg);
      const iter = await consumer.fetch({ max_messages: want, expires: 3000 });
      for await (const m of iter) {
        const we = parseActivityLine(sc.decode(m.data));
        if (we) out.push(we);
        if (out.length >= want) break;
      }
    } catch { /* transient — return what we have */ }

    let result = out;
    if (opts.sinceISO) result = result.filter((e) => e.t >= opts.sinceISO!);
    if (result.length > opts.limit) result = result.slice(result.length - opts.limit);
    return result;
  }

  async getAgentActivity(agentId: string, opts: { limit?: number; sinceISO?: string } = {}): Promise<AgentEvent[]> {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const raw = await this.fetchActivityRaw(buildActivitySubject(this.deps.wsIdFor(agentId), agentId), { limit, sinceISO: opts.sinceISO });
    return raw.filter((e) => !isLiveOnlyEvent(e.event)).map(toAgentEvent);
  }

  // Raw NDJSON replay for the activity WebSocket's backfill-on-connect. Returns
  // the durable lines in the SAME shape the worker published (and the live tap
  // forwards), so a reconnecting client sees one continuous replay-then-tail
  // stream and what it was watching survives a refresh (AGENT-NATS-PROTOCOL
  // App D.1 — the data was always durable; the socket just wasn't reading it).
  async getAgentActivityReplay(agentId: string, opts: { limit?: number; sinceISO?: string } = {}): Promise<string[]> {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const raw = await this.fetchActivityRaw(buildActivitySubject(this.deps.wsIdFor(agentId), agentId), { limit, sinceISO: opts.sinceISO });
    return raw.map((e) => JSON.stringify(e));
  }

  // Wave D — workspace-wide replay filtered by channel. Reads from the same
  // durable AGENT_ACTIVITY stream but subscribes to the workspace-wide subject
  // wildcard, then applies the SAME `channel`-field filter as the live tap
  // (`makeActivityChannelFilter` — single source of truth). Over-fetches by
  // 5× so the channel-filtered slice still has the requested `limit` items
  // even if most of the workspace's recent activity was for OTHER channels.
  async getChannelActivityReplay(
    workspaceId: string,
    channelId: string,
    opts: { limit?: number; sinceISO?: string } = {},
  ): Promise<string[]> {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    const filter = `t.${workspaceId}.agents.activity.>`;
    const raw = await this.fetchActivityRaw(filter, {
      limit: Math.min(ACTIVITY_SCAN_CAP, limit * 5),
      sinceISO: opts.sinceISO,
    });
    const passes = makeActivityChannelFilter(channelId);
    const out: string[] = [];
    for (const e of raw) {
      const line = JSON.stringify(e);
      if (passes(line)) out.push(line);
    }
    return out.length > limit ? out.slice(out.length - limit) : out;
  }

  // Workspace for a per-agent subject inside a request: prefer the operator-context workspace
  // (always present on an authed HTTP request and consistent with the pool fetchActivityRaw keys
  // on), falling back to the WS1 resolver for non-request callers. Avoids the cold-start race where
  // the resolver isn't populated yet — wsId() is.
  private wsForAgentInRequest(agentId: string): string {
    try {
      return this.deps.wsId();
    } catch {
      return this.deps.wsIdFor(agentId);
    }
  }

  async getEvents(query: ActivityQuery): Promise<AgentEvent[]> {
    const limit = Math.min(Math.max(query.limit ?? 300, 1), 2000);
    // Cross-workspace tap for the global trace; per-agent path scopes to the agent's workspace.
    // getEvents only runs inside an authed HTTP request, so scope to the requesting operator's
    // workspace (ALS) — this both avoids the cold-start race where the panel backfills before the
    // agent registers with AGENT_WORKSPACE_RESOLVER, and keeps the query tenant-scoped (the resolver
    // would return the agent's real workspace, leaking activity if the agent is from another tenant).
    // Fall back to the resolver only outside a request context.
    const filter = query.agentId
      ? buildActivitySubject(this.wsForAgentInRequest(query.agentId), query.agentId)
      : subjAnyWs('activity');
    // Feed-anchoring (App D.2): every ActivityEvent carries `thread`, so over-fetch
    // then filter to the requested thread before trimming to the limit — the
    // thread's events are interleaved with the rest of the agent/workspace stream.
    const fetchLimit = query.thread ? Math.min(ACTIVITY_SCAN_CAP, limit * 10) : limit;
    const raw = await this.fetchActivityRaw(filter, { limit: fetchLimit, sinceISO: query.sinceISO });
    const scoped = (query.thread ? raw.filter((e) => e.thread === query.thread) : raw)
      .filter((e) => !isLiveOnlyEvent(e.event)); // deltas are live-only (D-RFS-1) — not in the normalized trace
    const trimmed = scoped.length > limit ? scoped.slice(scoped.length - limit) : scoped;
    return trimmed.map(toAgentEvent);
  }

  // Grouped-by-turn view of an agent's stream — used internally to reconstruct the
  // trace for messages that lack an embedded one (DMs, pre-feature messages).
  private async getAgentTurns(agentId: string, opts: { limit?: number; sinceISO?: string } = {}): Promise<MessageTrace[]> {
    const raw = await this.fetchActivityRaw(buildActivitySubject(this.deps.wsIdFor(agentId), agentId), {
      limit: Math.min(Math.max(opts.limit ?? 1000, 1), ACTIVITY_SCAN_CAP),
      sinceISO: opts.sinceISO,
    });
    return groupTurns(raw);
  }

  // Best-effort: fill in `trace` for agent-authored messages that have none (DMs, any message
  // that predates trace embedding) OR whose embedded trace is missing `costUsd` (the gateway
  // snapshots mid-send, before turn_result fires, so the embedded trace usually has lines but no
  // cost — on reload, we backfill the full turn with cost from AGENT_ACTIVITY).
  // System rows (member added/removed/title/policy/archived) are passed through untouched —
  // they carry no `from`/`runId`/`trace` and never need turn reconstruction.
  async attachReconstructedTraces(messages: ChannelMessage[]): Promise<ChannelMessage[]> {
    const need = messages.filter(
      (m): m is ChatMessage =>
        m.kind !== 'system' &&
        (!m.trace || m.trace.costUsd === undefined) &&
        !this.deps.isHuman(m.from) &&
        !m.from.startsWith('channel.'),
    );
    if (need.length === 0) return messages;

    const bySender = new Map<string, ChatMessage[]>();
    for (const m of need) {
      const arr = bySender.get(m.from) ?? [];
      arr.push(m);
      bySender.set(m.from, arr);
    }

    for (const [agentId, msgs] of bySender) {
      msgs.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      const earliest = new Date(msgs[0].timestamp).getTime() - 120_000; // 2-min lead
      // Best-effort: an agent that isn't currently registered with the workspace resolver
      // (stale/stopped fleet, or not yet re-announced after a restart) makes wsIdFor throw.
      // A failed trace backfill must never fail the whole transcript read — skip this sender.
      let turns: MessageTrace[];
      try {
        turns = await this.getAgentTurns(agentId, { sinceISO: new Date(earliest).toISOString() });
      } catch {
        continue;
      }
      if (turns.length === 0) continue;
      // Exact binding: a turn and its reply message share a runId (AGENT-TURN-AND-ORDERING.md §4).
      // Index turns by runId so a message with a runId binds to ITS turn — no timestamp guessing,
      // correct even when clocks drift or two turns overlap. Timestamp matching stays only as the
      // fallback for legacy messages (no runId) and pre-runId activity.
      const byRun = new Map<string, MessageTrace>();
      for (const t of turns) if (t.runId) byRun.set(t.runId, t);
      for (const m of msgs) {
        if (m.runId) {
          const exact = byRun.get(m.runId);
          if (exact) { m.trace = exact; continue; }
        }
        const tms = new Date(m.timestamp).getTime();
        // Prefer the turn whose window contains the message (reply is sent mid-turn).
        let best = turns.find((t) => {
          const s = t.startedAt ? new Date(t.startedAt).getTime() : -Infinity;
          const e = t.endedAt ? new Date(t.endedAt).getTime() : Infinity;
          return tms >= s - 2000 && tms <= e + 5000;
        });
        if (!best) {
          // Fall back to the latest turn that started before the message.
          for (const t of turns) {
            const s = t.startedAt ? new Date(t.startedAt).getTime() : -Infinity;
            if (s <= tms) best = t;
            else break;
          }
        }
        if (best) m.trace = best;
      }
    }
    return messages;
  }
}
