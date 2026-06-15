// 🟡 INFRASTRUCTURE LAYER - Worker-activity parsing, normalization & turn grouping.
//
// The worker emits NDJSON lines on agents.activity.<id> (also stored durably in the
// AGENT_ACTIVITY stream). This module turns those lines into:
//   - normalized AgentEvent envelopes (global trace + trace channels), and
//   - MessageTrace turns (the inline "thought · N tools · $cost" bound to a message).
// Pure functions + a small per-agent live tracker; no NATS/IO here.

import { AgentEvent, MessageTrace, SkillRef, TraceLine, RUNTIME_IMAGE_EVENT } from '../../domain/messaging/AgentEvent';

/** A raw parsed worker activity line. Fields are sparse and depend on `event`. */
export interface WorkerEvent {
  t: string;
  agent: string;
  event: string;
  thread?: string; // conversation thread key (feed-anchoring filter)
  run?: string; // turn runId (AGENT-TURN-AND-ORDERING.md §4) — links a turn to its reply message
  seq?: number; // D-RFS-1 — per-turn assistant_delta sequence (guards NATS at-least-once reordering)
  emit_ms?: number; // REPLY-FEEL P0 — wall-clock ms at worker publish, for client-side wire-jitter analysis
  channel?: string; // D-ACT-CHANNEL-SCOPE — channel id of the in-flight turn; lets per-agent activity WS consumers filter by channel server-side
  kind?: 'admin'; // D-ACT-ADMIN-TURN — system-sender turn (board/approval/system.*); WS channel-filter drops these
  from?: string;
  content?: string;
  session?: string;
  tools?: number;
  text?: string;
  tool?: string;
  input?: unknown;
  ok?: boolean; // tool_result outcome
  structuredContent?: unknown; // tool_result — typed payload per MCP spec (preferred over content for rendering)
  // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the human a connector tool_use
  // acts on behalf of (advisory display id, from the worker's run snapshot). The FE resolves it to a
  // name against its own roster (per the detail comment below) to render "acting as Alice".
  actingPrincipalId?: string;
  // `skill_applied` (influence path) — the governing team skill's slug + human title.
  skill?: string;
  title?: string;
  subtype?: string;
  cost_usd?: number;
  // Reliability telemetry — rides `turn_result` only (M3/M8/M9). Wire-side is snake_case
  // to match the worker's NDJSON emit (agent-worker.ts:513–520).
  latency_ms?: number;
  ttft_ms?: number;
  cache_hit_rate?: number;
  // REPLY-FEEL P0 streaming-smoothness aggregates (per turn, from streamReplyTurn).
  delta_gap_p50_ms?: number;
  delta_gap_p95_ms?: number;
  delta_gap_p99_ms?: number;
  chars_per_sec?: number;
  reason?: string;
  resume?: boolean;
  detail?: string;
  by?: string; // who roused/rested the agent (standby/wake events)
  // AGENT-RUNTIME-IMAGE-VERSIONING.md §5 — worker's runtime_identity self-report.
  sandboxId?: string;
  semver?: string;
  gitSha?: string;
  builtAt?: string;
}

export function parseActivityLine(line: string): WorkerEvent | null {
  try {
    const o = JSON.parse(line);
    if (o && typeof o.event === 'string' && typeof o.t === 'string') return o as WorkerEvent;
  } catch {
    /* not JSON */
  }
  return null;
}

function trunc(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export function toAgentEvent(e: WorkerEvent): AgentEvent {
  // Pass structured fields in `detail` — the frontend renders the one-liner against its own
  // roster (multi-tenant correct + per-viewer rendering). No pre-rendered text on the wire.
  const detail =
    e.event === 'tool_use' ? { tool: e.tool, input: e.input, ...(e.actingPrincipalId ? { actingPrincipalId: e.actingPrincipalId } : {}) }
    : e.event === 'tool_result' ? { tool: e.tool, ok: e.ok, content: e.content, structuredContent: e.structuredContent }
    : e.event === 'thinking' ? e.text
    : e.event === 'assistant_text' ? e.text
    : e.event === 'inbox_recv' ? { from: e.from, content: e.content }
    : e.event === 'inbox_skip' ? { from: e.from, reason: e.reason }
    : e.event === 'turn_result' ? { subtype: e.subtype }
    : e.event === 'session_init' ? { session: e.session, tools: e.tools }
    : e.event === 'resume_failed' ? { detail: e.detail }
    : e.event === 'standby' ? { reason: e.reason, by: e.by }
    : e.event === 'wake' ? { by: e.by }
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §7.1 — runtime_identity rides the global
    // event stream so workspace-web can invalidate the profile query the instant
    // an agent comes up on a new image. Same payload shape as the worker's NDJSON.
    : e.event === RUNTIME_IMAGE_EVENT.IDENTITY ? { semver: e.semver, gitSha: e.gitSha, builtAt: e.builtAt }
    : e.event === 'skill_applied' ? { skill: e.skill, title: e.title }
    : undefined;
  return {
    ts: e.t,
    kind: 'activity',
    agentId: e.agent,
    event: e.event,
    detail,
    costUsd: e.event === 'turn_result' ? e.cost_usd : undefined,
    ...(e.run ? { run: e.run } : {}),
  };
}

// Live-only events ride the activity WS tail to drive the in-flight UI (the chat bubble typing out /
// voice TTS) but are EXCLUDED from the normalized event trace — they'd flood it token-by-token — and
// from durable turn reconstruction (feed/groupTurns ignore them via `default`; the committed
// send_message is the record). D-RFS-1.
export function isLiveOnlyEvent(event: string): boolean {
  return event === 'assistant_delta';
}

// Messaging-send tools ARE the chat message — they must not appear as a trace step
// (they only duplicate the bubble as raw JSON).
const MESSAGING_TOOLS = /(?:^|__)(send_message|broadcast|delegate_task)$/;

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

// A skill is read from the catalog by its slug (`catch-up-on-the-inbox`); render it as a human title
// when no explicit title rode the event. Keep in sync with the frontend mirror in humanizeTool.ts.
export function titleizeSkill(slug: string): string {
  const s = (slug || '').replace(/[-_]+/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

// Bare tool name (strip the mcp__<server>__ prefix) — used to single out the skill_* tools.
function bareTool(tool: string): string {
  return tool.includes('__') ? (tool.split('__').pop() as string) : tool;
}

/** The skill a single activity event applied to its turn, or null. Covers the influence path
 *  (`skill_applied`) and the pull path (a `skill_load` tool_use). skill_list is browsing, not use. */
function skillRefFor(e: WorkerEvent): SkillRef | null {
  if (e.event === 'skill_applied' && e.skill) {
    return { name: e.skill, title: (e.title && e.title.trim()) || titleizeSkill(e.skill) };
  }
  if (e.event === 'tool_use' && bareTool(e.tool ?? '') === 'skill_load') {
    const name = e.input && typeof (e.input as Record<string, unknown>).name === 'string'
      ? ((e.input as Record<string, unknown>).name as string)
      : '';
    if (name) return { name, title: titleizeSkill(name) };
  }
  return null;
}

/** Record an applied skill on a turn, deduped by slug (first-wins). The influence push (`skill_applied`,
 *  which carries the real title) is yielded at turn assembly — always before the agent's `skill_load`
 *  (slug-only) tool call — so the real title is always recorded first and a later skill_load for the
 *  same skill simply collapses into the existing chip. */
function recordSkill(turn: MessageTrace, ref: SkillRef): void {
  if (!turn.skills) turn.skills = [];
  if (!turn.skills.some((s) => s.name === ref.name)) turn.skills.push(ref);
}

/** Turn a raw tool call into one human-readable step. When `full`, generic-tool inputs
 *  pretty-print as multi-line JSON (frontend renders with whitespace-pre-wrap), and
 *  long-arg branches keep their full value. Keep in sync with the frontend mirror in
 *  apps/workspace-web/src/features/agents/lib/humanizeTool.ts. */
function humanizeTool(tool: string, input: unknown, opts: { full?: boolean } = {}): string {
  const t = tool.includes('__') ? (tool.split('__').pop() as string) : tool;
  const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const cut = (s: string, n: number) => (opts.full ? s : trunc(s, n));
  switch (t) {
    case 'Read': return `Read ${baseName(str(inp.file_path)) || 'a file'}`;
    case 'Edit': case 'MultiEdit': return `Edited ${baseName(str(inp.file_path)) || 'a file'}`;
    case 'Write': return `Wrote ${baseName(str(inp.file_path)) || 'a file'}`;
    case 'Bash': return `Ran: ${cut(str(inp.command), 80)}`;
    case 'Grep': return `Searched for "${cut(str(inp.pattern), 60)}"`;
    case 'Glob': return `Listed files ${cut(str(inp.pattern), 60)}`;
    case 'WebSearch': return `Searched the web: "${cut(str(inp.query), 60)}"`;
    case 'WebFetch': { try { return `Fetched ${new URL(str(inp.url)).host}`; } catch { return 'Fetched a page'; } }
    case 'TodoWrite': return 'Updated the task list';
    case 'Task': return 'Ran a subtask';
    case 'agent_list': return 'Checked who is online';
    case 'get_conversation': return 'Read the conversation history';
    case 'skill_load': return `Loaded skill "${titleizeSkill(str(inp.name))}"`;
    case 'skill_list': return 'Browsed available skills';
    default: {
      if (input == null) return t;
      const raw = typeof input === 'string' ? input :
                  opts.full ? JSON.stringify(input, null, 2) : JSON.stringify(input);
      if (!raw) return t;
      // Non-full mode keeps the historical 200→80 char bound (avoids unbounded labels in
      // legacy callers); full mode renders verbatim so the operator can read multi-key payloads.
      const bounded = opts.full ? raw : (raw.length > 200 ? raw.slice(0, 200) + '…' : raw);
      return `${t} · ${cut(bounded, 80)}`;
    }
  }
}

/** Render a tool_result line — prefers structuredContent (typed MCP payload) over content text.
 *  Keep in sync with the frontend mirror in apps/workspace-web/src/features/agents/lib/humanizeTool.ts. */
function resultLabel(tool: string, ok: boolean | undefined, content: unknown, structuredContent: unknown): string {
  const t = tool.includes('__') ? (tool.split('__').pop() as string) : tool;
  const src = structuredContent !== undefined ? structuredContent : content;
  const body = src == null || src === '' ? '' : typeof src === 'string' ? src : JSON.stringify(src, null, 2);
  const arrow = ok === false ? '✗' : '↳';
  return body ? `${arrow} ${t} · ${body}` : `${arrow} ${t}`;
}

function lineFor(e: WorkerEvent): TraceLine | null {
  // INFLUENCE path — a team skill's RULES were inline-pushed into the turn (no visible tool call).
  if (e.event === 'skill_applied') {
    const ref = skillRefFor(e);
    return ref ? { kind: 'skill', label: `Applied skill "${ref.title}"` } : null;
  }
  if (e.event === 'tool_use') {
    const tool = e.tool ?? 'tool';
    if (MESSAGING_TOOLS.test(tool)) return null; // the message itself is shown as the bubble
    // skill_load loads a full team skill — render it as a 'skill' line (distinct dot color), not a
    // generic tool step. CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — carry the
    // acting human onto the DURABLE/reconstructed trace line (both groupTurns-reconstruct +
    // LiveTurnTracker→clone funnel through here) so the "acting as {name}" chip survives a refresh.
    const kind: TraceLine['kind'] = bareTool(tool) === 'skill_load' ? 'skill' : 'tool';
    return { kind, label: humanizeTool(tool, e.input, { full: true }), ...(e.actingPrincipalId ? { actingPrincipalId: e.actingPrincipalId } : {}) };
  }
  if (e.event === 'tool_result') {
    const tool = e.tool ?? 'tool';
    if (MESSAGING_TOOLS.test(tool)) return null; // messaging-send produces no separate reply line
    return { kind: 'result', label: resultLabel(tool, e.ok, e.content, e.structuredContent), ok: e.ok };
  }
  if (e.event === 'assistant_text' && e.text?.trim()) return { kind: 'text', label: e.text };
  return null;
}

/**
 * Split one agent's chronological events into turns. A turn starts at inbox_recv
 * (or session_init when there is no recv) and ends at turn_result. Returns turns that
 * produced visible work (≥1 line) OR booked a cost — a pure messaging-tool turn has 0
 * lines (the send is the bubble) but still costs the operator, and that fact is what
 * MessageRow surfaces in the per-message cost chip.
 */
export function groupTurns(events: WorkerEvent[]): MessageTrace[] {
  const turns: MessageTrace[] = [];
  let cur: MessageTrace | null = null;
  const ensure = (ts: string): MessageTrace => {
    if (!cur) cur = { lines: [], tools: 0, startedAt: ts };
    return cur;
  };
  for (const e of events) {
    switch (e.event) {
      case 'inbox_recv':
        if (cur) turns.push(cur);
        cur = { lines: [], tools: 0, startedAt: e.t };
        break;
      case 'session_init':
        ensure(e.t);
        break;
      case 'tool_use': {
        const c = ensure(e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) { c.lines.push(l); c.tools++; } // count only visible tools (messaging tools are hidden)
        const sk = skillRefFor(e);
        if (sk) recordSkill(c, sk); // a skill_load is a tool AND records "skill used"
        break;
      }
      case 'skill_applied': {
        // INFLUENCE path — no tool call; add the skill line + record it for the chip, but don't count it
        // as a tool in the summary (it's framing the agent followed, not an executed step).
        const c = ensure(e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) c.lines.push(l);
        const sk = skillRefFor(e);
        if (sk) recordSkill(c, sk);
        break;
      }
      case 'tool_result': {
        const c = ensure(e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) c.lines.push(l); // pair the result under the call; do NOT increment c.tools (already counted on tool_use)
        break;
      }
      case 'assistant_text': {
        const c = ensure(e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) c.lines.push(l);
        break;
      }
      case 'turn_result': {
        const c = ensure(e.t);
        if (e.run) c.runId = e.run;
        c.costUsd = e.cost_usd ?? 0;
        c.endedAt = e.t;
        if (e.latency_ms !== undefined) c.latencyMs = e.latency_ms;
        if (e.ttft_ms !== undefined) c.ttftMs = e.ttft_ms;
        if (e.cache_hit_rate !== undefined) c.cacheHitRate = e.cache_hit_rate;
        turns.push(c);
        cur = null;
        break;
      }
      default:
        break;
    }
  }
  if (cur) turns.push(cur);
  return turns.filter((t) => t.lines.length > 0 || (t.costUsd ?? 0) > 0 || (t.skills?.length ?? 0) > 0);
}

/**
 * Per-agent live turn accumulator fed off the gateway's activity tap. Lets the bridge
 * embed the in-progress turn's trace into a channel reply at relay time (the reply is
 * sent mid-turn, before turn_result), and keeps a small ring of finished turns as a
 * fallback for replies that arrive just after turn_result.
 */
export class LiveTurnTracker {
  // D-ACT-TRACE-PERTHREAD (2026-05-26): keyed by (agentId, threadId) — was (agentId)-only, which
  // raced when an agent ran concurrent turns. Repro: agent calls request_approval naming itself the
  // approver → that triggers a system-thread inbox → the system inbox_recv resets the agent's
  // shared `current` map → the user-thread's in-flight tool_use lines are LOST → snapshot falls
  // back to the prior turn's trace from the ring → wrong trace embedded on the user's reply.
  // Per-thread keying eliminates the race entirely; each turn accumulates on its own slot.
  private current = new Map<string, Map<string, MessageTrace>>();
  private recent = new Map<string, Map<string, MessageTrace[]>>();
  private static readonly RING = 4;

  feed(e: WorkerEvent): void {
    const id = e.agent;
    const tid = e.thread;
    if (!id) return;
    // Events without a thread are agent-global lifecycle (worker_start / persona_* /
    // runtime_identity). They never participate in turn tracking — silently ignored.
    if (!tid) return;
    switch (e.event) {
      case 'inbox_recv':
        this.threadCurrent(id).set(tid, { lines: [], tools: 0, startedAt: e.t });
        break;
      case 'session_init':
        if (!this.threadCurrent(id).has(tid)) {
          this.threadCurrent(id).set(tid, { lines: [], tools: 0, startedAt: e.t });
        }
        break;
      case 'tool_use': {
        const c = this.ensure(id, tid, e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) { c.lines.push(l); c.tools++; } // count only visible tools (messaging tools are hidden)
        const sk = skillRefFor(e);
        if (sk) recordSkill(c, sk); // a skill_load is a tool AND records "skill used"
        break;
      }
      case 'skill_applied': {
        // INFLUENCE path — record the skill + its line for the in-flight turn so a reply emitted mid-turn
        // carries "skill used"; not counted as a tool (it's framing the agent followed, not an executed step).
        const c = this.ensure(id, tid, e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) c.lines.push(l);
        const sk = skillRefFor(e);
        if (sk) recordSkill(c, sk);
        break;
      }
      case 'tool_result': {
        const c = this.ensure(id, tid, e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) c.lines.push(l); // pair the result under the call; tools count already incremented on tool_use
        break;
      }
      case 'assistant_text': {
        const c = this.ensure(id, tid, e.t);
        if (e.run) c.runId = e.run;
        const l = lineFor(e);
        if (l) c.lines.push(l);
        break;
      }
      case 'turn_result': {
        const c = this.threadCurrent(id).get(tid);
        if (c) {
          if (e.run) c.runId = e.run;
          c.costUsd = e.cost_usd ?? 0;
          c.endedAt = e.t;
          if (e.latency_ms !== undefined) c.latencyMs = e.latency_ms;
          if (e.ttft_ms !== undefined) c.ttftMs = e.ttft_ms;
          if (e.cache_hit_rate !== undefined) c.cacheHitRate = e.cache_hit_rate;
          const ring = this.threadRecent(id).get(tid) ?? [];
          ring.push(c);
          while (ring.length > LiveTurnTracker.RING) ring.shift();
          this.threadRecent(id).set(tid, ring);
          this.threadCurrent(id).delete(tid);
        }
        break;
      }
      default:
        break;
    }
  }

  /** Snapshot the trace to bind to a reply just emitted by `agentId` on `threadId` (deep-copied).
   *  When `threadId` is omitted (legacy caller — should be updated): scans EVERY thread for this
   *  agent and returns the first non-empty live turn, or the most recent finished one. This
   *  fallback is the BEST-EFFORT path; concurrent turns may still misbind in that mode. New
   *  callers must pass threadId. */
  snapshot(agentId: string, threadId?: string): MessageTrace | undefined {
    const hasContent = (t: MessageTrace) => t.lines.length > 0 || (t.costUsd ?? 0) > 0;
    if (threadId) {
      const live = this.threadCurrent(agentId).get(threadId);
      if (live && hasContent(live)) return this.clone(live);
      const ring = this.threadRecent(agentId).get(threadId);
      const last = ring && ring.length ? ring[ring.length - 1] : undefined;
      return last && hasContent(last) ? this.clone(last) : undefined;
    }
    // Legacy fallback — kept ONLY for callers not yet updated. Picks any live turn with content,
    // or the most-recent finished turn across any thread. Liable to mis-attribute under concurrent
    // turns; callers should pass threadId for correctness.
    for (const live of this.threadCurrent(agentId).values()) {
      if (hasContent(live)) return this.clone(live);
    }
    let bestEndedAt: string | undefined;
    let best: MessageTrace | undefined;
    for (const ring of this.threadRecent(agentId).values()) {
      const last = ring[ring.length - 1];
      if (last && hasContent(last) && (!bestEndedAt || (last.endedAt ?? '') > bestEndedAt)) {
        best = last; bestEndedAt = last.endedAt;
      }
    }
    return best ? this.clone(best) : undefined;
  }

  private threadCurrent(agentId: string): Map<string, MessageTrace> {
    let m = this.current.get(agentId);
    if (!m) { m = new Map(); this.current.set(agentId, m); }
    return m;
  }
  private threadRecent(agentId: string): Map<string, MessageTrace[]> {
    let m = this.recent.get(agentId);
    if (!m) { m = new Map(); this.recent.set(agentId, m); }
    return m;
  }

  private ensure(id: string, tid: string, ts: string): MessageTrace {
    const m = this.threadCurrent(id);
    let c = m.get(tid);
    if (!c) {
      c = { lines: [], tools: 0, startedAt: ts };
      m.set(tid, c);
    }
    return c;
  }

  private clone(t: MessageTrace): MessageTrace {
    // Every nullable field on MessageTrace MUST be listed here — `clone()` is the embedded-trace
    // copy path (snapshot → handleAgentChannelReply embeds the trace on the relayed message), so a
    // missing field silently strips it from every durably-bound trace. F6 metrics were
    // dropping out here until this was widened. Keep this in sync with the interface in
    // `domain/messaging/AgentEvent.ts:17`.
    return {
      lines: t.lines.map((l) => ({ ...l })),
      tools: t.tools,
      costUsd: t.costUsd,
      startedAt: t.startedAt,
      endedAt: t.endedAt,
      runId: t.runId,
      latencyMs: t.latencyMs,
      ttftMs: t.ttftMs,
      cacheHitRate: t.cacheHitRate,
      skills: t.skills ? t.skills.map((s) => ({ ...s })) : undefined,
    };
  }
}
