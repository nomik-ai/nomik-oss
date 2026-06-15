#!/usr/bin/env node
/**
 * Autonomous Agent Worker
 *
 * One Claude Agent SDK session PER CONVERSATION THREAD (P4). The worker consumes this agent's
 * JetStream inbox (agents.inbox.<AGENT_ID>) and routes each message to its thread's session, so the
 * agent can progress multiple channels concurrently with no cross-channel context bleed (each thread
 * resumes its own transcript). Every step is streamed to $AGENT_MEMORY/worker.log and the NATS subject
 * agents.activity.<AGENT_ID> for live observability. Within a thread, turns serialize (drain-to-latest).
 */

import { connect, StringCodec, AckPolicy, DeliverPolicy, credsAuthenticator, headers as natsHeaders, type JsMsg } from 'nats';
import { withNatsTrace, jsPublishWithTrace, currentTraceHeaders, safeStartSpan, safeWithIsolationScope } from '../../shared/sentryTrace';
import { readFileSync, writeFileSync, writeSync, appendFileSync, mkdirSync, symlinkSync, existsSync, unlinkSync, createWriteStream, renameSync, WriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as Sentry from '@sentry/node';
// OTel SpanStatusCode.ERROR — re-exported from @sentry/core but inlined here to avoid an extra
// tsup external dep just for one numeric constant. Value is part of the OTel spec; won't drift.
const SPAN_STATUS_ERROR = 2 as const;
import { loadPersona, renderAgentContext, renderSharedBase, derivePersonaStandby, loadSeenFromFile } from './persona';
import './engineHost'; // engine-package host bindings — MUST precede the first openSession
import { pushCurrentRun, completeCurrentRun, clearCurrentRuns, getCurrentActingPrincipal } from '@nomik/agent-engine';
import { setPreviewPublisher, buildPreviewWidget, recordUrlsFromText } from './tools';
import { isNoReply } from './replyGate';
import { appendReplyText } from './replyAccumulator';
import { loadContextPrefsSync, loadContextPrefsHttp } from './contextPrefs';
import { extractUsageTokens } from '@nomik/agent-engine';
import { boundAnthropicHistory, boundAnthropicHistoryAsync, estimateTokens, isAnthropicShape } from '@nomik/agent-engine';
import { makeSummarizer } from './resilience/llmSummarize';
import { makeMemoryOffloader } from './resilience/memoryOffload';
import { windowForModel } from '@nomik/agent-engine';
import { getAgentToken } from '../../shared/agentToken';
// D-RFS-2 (2026-05-28) — shared inbox-envelope contract. When the agent's reply arrives as a model
// text block (the new typewriter path) and no cross-channel send_message was invoked, the worker
// posts the text DIRECTLY using the same wire shape mcp-agent-server's send_message uses, so
// DM/thread/wake/mention routing stays one source of truth. See ../../shared/inboxEnvelope.ts.
import { publishInbox } from '../../shared/inboxEnvelope';
import { stripEmDashes } from '../../shared/messageStyle';
import { resolveTurnWakerAssertion, resolveTurnActingPrincipal } from '../../shared/runPrincipal';
// SECURITY — inbox-authority verification (anti-impersonation). A prompt-injected peer can publish
// to this inbox but cannot mint a trusted-service signature; before the worker acts on ANY privileged
// envelope field (from:system.* / operator / wakeAuthorized / typed approval/user_answer) we verify
// the bound-claim s2s signature and STRIP the privilege on absent/invalid (fail-closed to untrusted
// prose). See ../../shared/inboxAuthority.ts.
import { assertsInboxAuthority, verifyInboxAuthority } from '../../shared/inboxAuthority';

// B1b — observed 2026-05-30: a child MCP process hitting an unhandled EPIPE
// during teardown can propagate as an uncaughtException in this worker, killing it.
// s6 restarts the worker, but the ~1-3s outage stalls the JetStream inbox queue, so
// messages that landed during the gap settle as `stale:true` and Nomik replies with
// "truncated — please resend" instead of actually answering. EPIPE / ECONNRESET from
// detached subprocess pipes are recoverable — log and continue (the pool already evicts
// the dead client via transport.onerror in mcp/pool.ts). For any other uncaughtException
// keep the original crash semantics so genuine bugs still surface.
process.on('uncaughtException', (err: any) => {
  const code = err?.code;
  const recoverable = code === 'EPIPE' || code === 'ECONNRESET' || code === 'EAGAIN';
  if (recoverable) {
    try {
      // Logged via console.error (writeable even if our log stream is the cause); structured
      // worker.log emit happens via the regular activity stream where higher layers see retries.
      console.error(`[worker] uncaughtException (recoverable): ${code} — ${err?.message || err}`);
    } catch { /* */ }
    return; // keep the worker alive
  }
  console.error('[worker] uncaughtException (fatal):', err?.stack || err);
  try {
    Sentry.captureException(err, { tags: { layer: 'process-uncaught', engine: process.env.AGENT_ENGINE || 'unknown' }, level: 'fatal' });
  } catch { /* */ }
  // Match prior implicit-default semantics: fatal → exit so s6 restarts cleanly.
  process.exit(1);
});

// Pluggable engine (AGENT-MULTI-SDK-ENGINE-DESIGN.md): the host loop below is engine-blind; the engine does
// inference + the agentic tool loop + MCP. Default 'claude' = byte-equivalent to the pre-refactor worker.
import { SQUAD_MCP, SKILLS_MCP, WORKSPACE_MCP, SENTRY_MCP } from './engines/mcp';
// PR4b — static-import every engine so esbuild can statically resolve the bundle.
// The previous `await import(\`./engines/${ENGINE_NAME}.engine.mjs\`)` pattern was
// fine for unbundled .mjs but is unfriendly to single-file bundling. All five
// engines are tiny modules; loading them at startup costs nothing.
import { claudeEngine, codexEngine, geminiEngine, openaiEngine, externalEngine } from '@nomik/agent-engine';
import { oracleAugmentOpts, resolveOracleConfig } from './engines/oraclePrep';
// TOOL-ECONOMICS Phase 3 — analytics emit. See docs/specs/TOOL-ECONOMICS.md §0.5 + §0.8.
import * as analytics from './observability/emitAnalytics';
const ENGINES: Record<string, any> = {
  claude: claudeEngine,
  codex: codexEngine,
  gemini: geminiEngine,
  openai: openaiEngine,
  // next-UX P4 frame 22 (A2) — external-brain agents (engine='external'); runtime-api sets
  // AGENT_ENGINE=external + EXTERNAL_AGENT_URL on provision (A3). Same in-sandbox tool loop + gate.
  external: externalEngine,
};
// The Oracle (kind='oracle', the Oracle persona) picks its engine via NOMIK_ORACLE_ENGINE (default
// 'claude') so the operator can swap SDK + provider with one .env edit. Specialist sessions read
// AGENT_ENGINE as before. The previously-dedicated 'oracle-hosted' wrapper was dissolved 2026-05-31
// into oracleAugmentOpts (applied at openSession below when kind=oracle). Operator-facing env vars
// NOMIK_ORACLE_* INTENTIONALLY stay per D-ORC-7.
// ORACLE-UNIFICATION (2026-06-03 — §5 P4): AGENT_KIND is the canonical env. The AGENT_TIER
// fallback was dropped in P4; runtime-api always emits AGENT_KIND on every freshly-created
// container, and pre-P3 containers were recreated as part of the operator's rollout.
const _IS_ORACLE_BOOT = process.env.AGENT_KIND === 'oracle';
const ENGINE_NAME = _IS_ORACLE_BOOT
  ? ((process.env.NOMIK_ORACLE_ENGINE || 'claude').toLowerCase())
  : (process.env.AGENT_ENGINE || 'claude');

// WS5 V-27 — accepted vision frame types + a base64 size ceiling (defense-in-depth
// over the relay's own guard). A frame failing either is dropped to a text-only turn.
const VISION_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const MAX_VISION_B64 = 7_000_000;
// The Oracle's runtime model lives in NOMIK_ORACLE_* env (resolved by oraclePrep), NOT in
// AGENT_MODEL — the host's agent.agents.model is a seed-time placeholder. Reading
// AGENT_MODEL for an oracle produced stale cost_event / llm_call_event rows showing
// the seed model (e.g. claude-sonnet-4-6) while the engine actually called DeepSeek.
const MODEL = _IS_ORACLE_BOOT
  ? resolveOracleConfig().model
  : (process.env.AGENT_MODEL || process.env.ANTHROPIC_MODEL); // specialist — provider-neutral; ANTHROPIC_MODEL back-compat
// 🧭 AUTO MODEL ROUTING (docs/specs/AUTO-MODEL-ROUTING.md) — fleet-wide DEFAULT ON: the engine
// scales model + reasoning effort per turn within MODEL's provider lane. `AGENT_MODEL_MODE=fixed`
// (set by runtime-api when an agent opts out via persona.autoModel=false) pins to MODEL exactly.
// Requires an anchor model to fix the provider lane; if MODEL is unset, stay pinned.
const AGENT_MODEL_MODE_RAW = (process.env.AGENT_MODEL_MODE || 'auto').toLowerCase();
const AUTO_MODE = AGENT_MODEL_MODE_RAW !== 'fixed' && !!MODEL;
// 🧭 'eco' = cost-minimizing routing bias (cheapest model + lowest effort that still does the job);
// anything else that isn't 'fixed' is balanced 'auto'.
const ROUTING_MODE: 'auto' | 'eco' = AGENT_MODEL_MODE_RAW === 'eco' ? 'eco' : 'auto';
// An unknown/typo'd engine must NOT crash-loop the worker — fall back to claude with a clear log.
let engine = ENGINES[ENGINE_NAME];
if (!engine) {
  console.error(`[WORKER] engine '${ENGINE_NAME}' unknown (have: ${Object.keys(ENGINES).join(', ')}); falling back to claude`);
  engine = claudeEngine;
}

const AGENT_ID = process.env.AGENT_ID;
// The human operator = the authenticated control-plane user (their JWT id), injected at session
// create. Operator messages bypass the rate cap and rouse a self-rested agent. No fallback alias.
const OPERATOR_PRINCIPAL_ID = process.env.OPERATOR_USER_ID;
const WORKSPACE_ID = process.env.WORKSPACE_ID;
if (!AGENT_ID || !OPERATOR_PRINCIPAL_ID || !WORKSPACE_ID) {
  throw new Error('agent-worker: AGENT_ID, OPERATOR_USER_ID and WORKSPACE_ID are required');
}
// ORACLE_AGENT-AS-ORACLE D-WARD-1 + identity-collapse Phase 1 (agents-api mig 020 + workspaces-api
// mig 156): tier is the tool-plane label, kind is the schema-canonical type discriminator;
// invariantly aligned. Absorbed from persistent-daemon when its KV-registry duty merged into
// the worker (SANDBOX-MEMORY-DIET Phase 1, 2026-05-30).
// ORACLE-UNIFICATION (2026-06-03 — §5 P3+P4): AGENT_KIND is the canonical env. AGENT_TIER was
// dropped in P4.
const AGENT_KIND: 'oracle' | 'specialist' = _IS_ORACLE_BOOT ? 'oracle' : 'specialist';
const NATS_URL = process.env.NATS_URL || 'nats://nats:4222';
// PR4 P3 phase 2b: per-principal user creds signed by the workspace's account
// (minted by runtime-api at session-create, injected as NATS_CREDS env). The
// broker is in operator mode — no token auth — so an unset NATS_CREDS = no boot.
const NATS_CREDS = process.env.NATS_CREDS;
if (!NATS_CREDS) {
  throw new Error('agent-worker: NATS_CREDS env required (broker is in operator/resolver mode since PR4 P3 phase 2c)');
}
const NATS_CREDS_BYTES = new TextEncoder().encode(NATS_CREDS);

// NATS connection hygiene — mirrors @nomik/platform `natsConnectionDefaults` so the
// SAME operator env knobs tune host services AND in-sandbox workers identically.
// Inlined (not imported) to keep agent-runtime dependency-light + the sandbox image
// lean (importing @nomik/platform would pull pg/ioredis/express in). Defaults match
// the platform loader; see docs/specs/CONNECTION-POOLING.md.
const NATS_PING_INTERVAL_MS = Number(process.env.NATS_PING_INTERVAL_MS || 20_000);
const NATS_MAX_PING_OUT = Number(process.env.NATS_MAX_PING_OUT || 3);
const NATS_RECONNECT_TIME_WAIT_MS = Number(process.env.NATS_RECONNECT_TIME_WAIT_MS || 2_000);
const NATS_RECONNECT_JITTER_MS = Number(process.env.NATS_RECONNECT_JITTER_MS || 500);
const NATS_CONNECT_TIMEOUT_MS = Number(process.env.NATS_CONNECT_TIMEOUT_MS || 10_000);
// Inter-service HTTP read timeout (persona/context loads from workspaces-api). Without
// it a hung peer would stall the worker boot/turn; bounded + retried. Env-tunable.
const S2S_FETCH_TIMEOUT_MS = Number(process.env.S2S_FETCH_TIMEOUT_MS || 10_000);
const INBOX_STREAM = 'AGENT_INBOX';
const MEM = process.env.AGENT_MEMORY || '/workspace/agent/workspace/.memory';
const LOG_FILE = `${MEM}/worker.log`;
// R16 — persistent append-stream for worker.log. `appendFileSync` does open+write+close
// PER CALL (3 syscalls per line) AND blocks the event loop. A persistent stream keeps the
// FD open across writes (1 syscall per line, queued + flushed by libuv off the main thread).
// At 5-10 log lines per turn × N concurrent turns, this was a measurable per-turn cost. The
// stream is lazily created on first use (MEM may be ro in tests) and silently no-ops if
// the open fails — preserves the prior fail-soft semantics. Order is preserved within this
// process (Node serializes writes on a single stream).
let LOG_STREAM: WriteStream | null = null;
function ensureLogStream(): WriteStream | null {
  if (LOG_STREAM) return LOG_STREAM;
  try {
    LOG_STREAM = createWriteStream(LOG_FILE, { flags: 'a' });
    // Swallow stream errors (disk full, etc.) so a log-write hiccup never crashes the worker.
    LOG_STREAM.on('error', () => { LOG_STREAM = null; });
  } catch { /* MEM may be ro in tests — leave LOG_STREAM null, writes become no-ops */ }
  return LOG_STREAM;
}
// Per-thread RATE limit: at most THREAD_RATE turns per THREAD_WINDOW_MS. A runaway agent↔agent loop
// fires turns far faster than this and gets throttled; paced collaboration stays under it. The window
// slides, so a throttled thread AUTO-RECOVERS once it cools down — no operator action needed.
let THREAD_RATE = Number(process.env.WORKER_THREAD_RATE || 20); // mutable: operator can adjust live (P6.3)
const THREAD_WINDOW_MS = Number(process.env.WORKER_THREAD_WINDOW_MS || 60_000);
// MAX_TURNS — hard cap on agentic round-trips per session segment, a backstop against tool-call loops (NOT a
// spend cap). Recovered transparently if hit: the session self-heals (drops + resumes). Per-turn cost is
// emitted as `cost.recorded.<workspaceId>` (see emitCostEvent below); the workspaces-api cost module
// inserts the ledger row and (Step 4) drives the existing budget-pause control on cap breach.
const MAX_TURNS = Number(process.env.WORKER_MAX_TURNS || 100);
// SDK supports concurrent query() per process; docs recommend 3–10 (a MaxListeners fix landed ~11+).
const MAX_SESSIONS = Number(process.env.WORKER_MAX_SESSIONS || 8);
// Self-standby (AGENT-STANDBY-AND-WAKE-DESIGN.md): after this long with no turn AND no open commitment,
// the agent rests its own attention — it stays connected (heartbeat) but stops turning ordinary chatter
// into LLM turns until an authority/operator wakes it (or it gets an operator message). 0 disables.
// D-STBY-1..3 (AGENT-RUNTIME-REFERENCE.md §17.5): per-agent standby attributes ride the persona
// payload (D-PERS-1..3 delivery). Env keeps acting as fallback so existing deployments without
// the persona keys behave identically. Worker reads:
//   * `persona.neverSleep === true` (canonical) OR `persona.alwaysOn === true` (legacy alias on
//     Nomik since migration 007) → STANDBY_ENABLED=false (no auto-rest, ever).
//   * `persona.standbyIdleMinutes` (positive integer) → overrides the host idle window for THIS
//     agent. Falls back to AGENT_STANDBY_IDLE_MS env (default 5 min).
// The host env regex STANDBY_EXEMPT_RE stays as a back-compat fallback: an agent whose persona has
// neither key but whose `role` matches the regex still skips standby (preserves today's behavior).
const ENV_STANDBY_IDLE_MS = Number(process.env.AGENT_STANDBY_IDLE_MS || 300_000);
const STANDBY_EXEMPT_RE = new RegExp(process.env.AGENT_STANDBY_EXEMPT_ROLES || 'manager|orchestrator|principal|lead', 'i');
// D-SOP-8 (SO-PRO-7) — self-start. An awake, idle, uncommitted, REST-ELIGIBLE agent fires ONE cheap
// self-check turn to look for board work before it rests (docs/specs/AGENT-RUNTIME/SELF-ORCHESTRATION-PROTOCOL.md §13).
// Default ON for any agent that can auto-rest (STANDBY_ENABLED=true). Agents that never sleep
// (alwaysOn / neverSleep / structure role — derivePersonaStandby returns enabled=false) are EXEMPT:
// they have no "before sleep" moment, so a self-check loop would fire forever and spend ~$200/mo/ws
// on idle Nomik alone (cached system+tools at the 1.25×/0.1× rates). They stay reachable via inbox.
// Cost-gated additionally by committed() and !dormant + a per-agent min-gap. Disable for everyone
// with SELF_START_ENABLED=false.
//
// 🚨 Identity-collapse Phase 5 (operator: ultra-aggressive in isolated dev): MIN_GAP shortened from
// 600s (10 min) to 300s (5 min) so the fleet self-orchestrates every ~5 min when idle. This is the
// philosophical bet — "agents self-orchestrate with no central boss." Worst case ≈ (#awake-non-
// committed agents × 12) LLM turns/hour per workspace with no human ask. cost.cap.hard.<ws> is
// the existential floor that pauses ALL agents in the workspace if it runs away. Measure on the
// next idle-fleet observation window; ratchet UP via env if the bill is too aggressive.
const SELF_START_ENABLED = process.env.SELF_START_ENABLED !== 'false';
const SELF_START_AFTER_MS = Number(process.env.SELF_START_AFTER_MS || 120_000);
const SELF_START_MIN_GAP_MS = Number(process.env.SELF_START_MIN_GAP_MS || 300_000);

const sc = StringCodec();
// D-NLD-2 (AGENT-NATS-PROTOCOL §14) — exactly-once processing across restart/recreate.
//   * `durableSeen` — message ids of FULLY-PROCESSED turns; loaded from $MEM/seen.jsonl on boot,
//     appended on each `turn_result`. Survives crash/recreate so a redelivery never reruns a
//     turn that already completed.
//   * `inflight` — message ids of turns currently in this process's session queue. Cleared on
//     `turn_result` (id moves to durableSeen) or on `session_error` (id removed, NOT acked, so
//     JetStream's 5-min ack_wait redelivers and we reprocess).
//   The dispatch loop skips an id present in EITHER (both = "we've seen this, don't reprocess").
const SEEN_FILE = `${MEM}/seen.jsonl`;
const SEEN_CAP = 5000;          // soft cap on in-memory + file growth before rotation
const durableSeen = new Set<string>();
const inflight = new Set<string>();
function loadDurableSeen(): void {
  for (const id of loadSeenFromFile(SEEN_FILE)) durableSeen.add(id);
  // Cap the in-memory side; older ids stay on disk but won't dedup (the producer never reuses ids).
  if (durableSeen.size > SEEN_CAP) {
    const trimmed = [...durableSeen].slice(-SEEN_CAP);
    durableSeen.clear(); for (const s of trimmed) durableSeen.add(s);
  }
}
function persistSeen(id: string): void {
  durableSeen.add(id);
  try { appendFileSync(SEEN_FILE, id + '\n'); } catch { /* MEM may be ro in tests */ }
  // Rotate when the in-memory set is well past the cap (file grew unbounded). Cheap: keep latest
  // half, rewrite the file. Old ids drop out — fine, JetStream's 7d retention is the upper bound.
  if (durableSeen.size > SEEN_CAP * 2) {
    const half = [...durableSeen].slice(-SEEN_CAP);
    durableSeen.clear(); for (const s of half) durableSeen.add(s);
    try { writeFileSync(SEEN_FILE, half.join('\n') + '\n'); } catch { /* */ }
  }
}
// ── Graceful lifecycle (docs/specs/AGENT-RUNTIME/AGENT-GRACEFUL-LIFECYCLE.md) ────────────────────
// `draining`/`activated` gate the dispatch loop. s6-supervise sends SIGTERM to THIS process directly
// on container stop / `s6-svc -d`; runtime-api sends `{action:'drain'}` for a recreate/upgrade. Both
// converge on beginDrain (defined in main, closing over the live `sessions`). Bounded by the deadline;
// an over-deadline turn stays unacked → JetStream redelivers to the next container (no loss).
const DRAIN_DEADLINE_MS = Number(process.env.DRAIN_DEADLINE_MS || 120_000);
let draining = false;
let drainStarted = false;
// MESSAGING-DELIVERY-AUDIT §F1 — killswitch pause flag, seeded at boot + driven live by the
// AGENT_KILLSWITCH KV watch (below in main). The dispatch loop's `paused` gate is the ONE authoritative
// chokepoint: it holds ALL intake (channel/DM/agent↔agent/board) + skips self-check, boot-independent.
let paused = false;
// WS3 cost-cap pause (separate from the killswitch above): a per-window HALT seeded + watched on the
// same AGENT_KILLSWITCH bucket's `cost_paused` key — the value is the epoch-ms until which to pause
// (the cap window's end). The dispatch gate refuses turns while `Date.now() < costPausedUntil`, so a
// capped workspace stops spending but **self-resumes when the window rolls** (the loop re-checks each
// iteration — no server sweep, no permanent mute). A `cost_paused='0'` write clears it early
// (operator raises the cap). 'lifetime' caps write a far-future stamp = paused until cleared.
let costPausedUntil = 0;
// Activation gate (make-before-break, D-DRAIN-15): a NEW worker in a make-before-break swap boots
// GATED — NATS up, consumer bound, persona loaded — but does NOT pull the inbox until `activate`.
// The fresh-create default (env unset) is activated=true: zero added latency, today's behavior.
let activated = process.env.WORKER_ACTIVATION !== 'gated';

// Readiness signal — three consumers, one call: (1) s6 notification-fd=3 → s6-supervise marks the
// service "up and ready"; (2) /tmp marker → the Docker healthcheck; (3) the `worker_ready` activity
// event below → runtime-api's cross-container make-before-break gate (§8.2). fd 3 is only open under
// s6; the writes soft-fail elsewhere (dev/tests/non-s6).
function signalReady(): void {
  try { writeSync(3, '\n'); } catch { /* fd 3 only open under s6 */ }
  try { writeFileSync('/tmp/agent-worker.ready', new Date().toISOString()); } catch { /* */ }
}

const threadHits = {}; // tid -> recent turn timestamps (sliding-window rate limit)
const throttleNoticeAt = {}; // tid -> last time we posted a "throttled" notice (D-SOP-5/SO-ORG-8: once per window)
// Prune timestamps outside the window and return the live array for `tid` (mutates threadHits[tid]).
const recentHits = (tid) => (threadHits[tid] = (threadHits[tid] ?? []).filter((t) => t >= Date.now() - THREAD_WINDOW_MS));
let nc;
// Workspace-scoped activity subject (PR4 P2). WORKSPACE_ID is the boot invariant.
const ACTIVITY = `t.${WORKSPACE_ID}.agents.activity.${AGENT_ID}`;

function log(obj) {
  const line = JSON.stringify({ t: new Date().toISOString(), agent: AGENT_ID, ...obj });
  // R16 — non-blocking append via persistent stream. `write()` returns immediately (libuv
  // queues the actual fd-write off-thread); a backpressure return value of false is fine
  // for our low-volume log (let libuv drain naturally).
  try { ensureLogStream()?.write(line + '\n'); } catch { /* fail-soft */ }
  console.log(line);
  try { nc && !nc.isClosed() && nc.publish(ACTIVITY, sc.encode(line), { headers: currentTraceHeaders(natsHeaders()) }); } catch { /* */ }
  // Two Sentry sinks:
  //   1. Breadcrumb — attaches the last ~100 log lines to the next captured exception.
  //   2. Structured log (Sentry.logger.*) — searchable in the Logs explorer, joined to the
  //      active span by trace_id. Cap at INFO+ to avoid blowing the 5GB/mo free quota.
  const isError = /error|failed|crash/i.test(obj?.event ?? '');
  // `drain_timeout` (in-flight turn cut off → redelivery/redo) and `drain_escalate` (forced second-
  // signal exit) are DEGRADED graceful-lifecycle outcomes → WARNING so they're alertable. The clean
  // `draining`/`drained`/`activated`/`worker_ready` events stay INFO (matched by neither pattern).
  const isWarn = /warn|throttled|muted|standby|stale|drain_timeout|drain_escalate|repair/i.test(obj?.event ?? '');
  const level: 'error' | 'warning' | 'info' = isError ? 'error' : isWarn ? 'warning' : 'info';
  try {
    Sentry.addBreadcrumb({ category: 'worker.log', level, message: obj?.event ?? 'log', data: obj });
  } catch { /* */ }
  try {
    const logFn = level === 'error' ? Sentry.logger?.error
                : level === 'warning' ? Sentry.logger?.warn
                : Sentry.logger?.info;
    logFn?.(obj?.event ?? 'log', obj);
  } catch { /* */ }
}

// 🔥 Hot-path log variant — fan-out to the UI via NATS only. NO sync disk write, NO
// console, NO Sentry sinks. Use for high-rate streaming events (`assistant_delta`):
// 20 deltas/sec × N agents would saturate the event loop with `appendFileSync` if
// they went through the full `log()`. The activity stream and the UI never wanted
// those deltas in disk/Sentry anyway — they're per-frame, recoverable from the
// committed `assistant_text` at turn_result, and Sentry's free quota would burn in
// hours. Errors (`*_failed`/`*_error`) MUST still go through full `log()`.
function logHot(obj) {
  if (!nc || nc.isClosed?.()) return;
  const line = JSON.stringify({ t: new Date().toISOString(), agent: AGENT_ID, ...obj });
  try { nc.publish(ACTIVITY, sc.encode(line), { headers: currentTraceHeaders(natsHeaders()) }); } catch { /* */ }
}

// Per-THREAD resume ids (P4): each thread's session resumes its own transcript across restart/recreate,
// keyed by a filesystem-safe tid. The transcripts themselves live under ~/.claude/projects (symlinked to
// the durable memory store), so `resume` survives recreation.
// Persist dormancy to a marker the heartbeat daemon (separate process) reads each beat, so the gateway
// roster reflects standby and survives a gateway restart (AGENT-STANDBY-AND-WAKE-DESIGN.md §3).
const STANDBY_MARKER = `${MEM}/standby.json`;
const writeStandbyMarker = (dormant) => { try { writeFileSync(STANDBY_MARKER, JSON.stringify({ dormant, at: Date.now() })); } catch { /* MEM may be ro in tests */ } };

// WS3 step 1: $AGENT_MEMORY/metrics.json is RETIRED (per locked decision §219).
// The ledger (workspaces-api/modules/cost) is the only cost truth — durable,
// per-turn, per-workspace, per-model. Per-turn cost is emitted as a structured
// `cost.recorded.<workspaceId>` JetStream event (CostRecordedSchema from
// @nomik/platform/events); the workspaces-api cost module subscribes + inserts.
// Lifetime totals derive from SUM(cost_usd) views on the ledger (Step 2).
//
// `emitCostEvent` builds the camelCase wire shape (matches CostRecordedSchema)
// and publishes to JetStream at `cost.recorded.<workspaceId>`. BYOK is the
// default mode (the env-injected provider key — fleet env today; WS4 vault in
// Step 6); local engines flip to mode='local' (cost_usd=0). Soft-fail at the
// caller — a publish drop must not break the agent loop.
const KNOWN_MODES = new Set(['byok', 'managed', 'local']);
// 'external' (next-UX P4 frame 22) — the brain bills itself (BYO), so cost_usd=0 / mode='local', same
// as the local-server lane; the externalEngine's priced:false already emits mode='local' per turn.
const COST_MODE = KNOWN_MODES.has(String(process.env.AGENT_MODE || '')) ? String(process.env.AGENT_MODE) : ((ENGINE_NAME === 'openai' || ENGINE_NAME === 'external') ? 'local' : 'byok');
// TOOL-ECONOMICS Phase 3.5+ — sandbox region for cross-region latency analysis. Falls
// back to common deploy-platform envs so operators don't have to hand-set AGENT_REGION
// per sandbox. Read once at boot; trimmed + capped at 64 chars to match the wire schema.
const AGENT_REGION = (
  process.env.AGENT_REGION ||
  process.env.COOLIFY_REGION ||
  process.env.FLY_REGION ||
  process.env.AWS_REGION ||
  process.env.GCP_REGION ||
  process.env.RAILWAY_REGION ||
  ''
).trim().slice(0, 64) || undefined;
// TOOL-ECONOMICS Phase 0 — emitCostEvent extended with 22 OPTIONAL analytics-v1 fields
// (docs/specs/TOOL-ECONOMICS.md §0.9). Every new field is populated from values ALREADY
// in scope at the call site (turn_result handler at line ~886) — no new computation on the
// hot path per §0.5 zero-UX-latency invariant. Older engines and engines that don't yet
// emit a given field pass undefined; the wire schema accepts the field as optional and the
// DB column stores NULL.
// INTERACTION-TRACE Phase 1 — parentRunId rides the cost payload's `z.string().uuid()` field, so
// a non-uuid would make the consumer's zod parse REJECT THE WHOLE cost event (ZodError → skipped).
// Guard with this before forwarding: a malformed inbound runId becomes a root turn, never a drop.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Explicit shape — every field optional, lets the call site fail typecheck on typos
// (e.g. bytesCatlog) instead of silently writing undefined into the payload.
interface EmitCostEventArgs {
  tid?: string | null;
  costUsd?: number;
  usage?: unknown;
  runId?: string;
  cacheHitRate?: number;
  latencyMs?: number;
  ttftMs?: number;
  bytesCatalog?: number;
  bytesHistory?: number;
  bytesSystem?: number;
  bytesTurn?: number;
  toolCallsCount?: number;
  llmCallsCount?: number;
  apiCallsCount?: number;
  toolErrorsCount?: number;
  retriesCount?: number;
  iterCount?: number;
  ceremonyRatio?: number;
  assemblyContextPct?: number;
  promptSha?: string;
  toolsCatalogSha?: string;
  agentRole?: string;
  turnInterrupted?: boolean;
  historyRepairedCount?: number;
  budgetNoteEmitted?: boolean;
  // Phase 3.5 learning extensions
  runOutcome?: 'success' | 'partial' | 'failed' | 'interrupted' | 'tool_loop_max';
  personaVersion?: number;
  // next-UX P2 (goal spine) — the goal this turn served (cost-by-goal attribution)
  goalId?: string;
  // 🧭 AUTO MODEL ROUTING — the model THIS turn actually ran on (the engine's per-turn routed
  // model, captured from the turn's llm_call events). Overrides the boot-fixed MODEL so the cost
  // ledger attributes each turn's spend to the real model (Haiku vs Opus vs DeepSeek-pro). The
  // priced costUsd is already computed by the engine against this same routed model.
  model?: string;
  // ── INTERACTION-TRACE Phase 1 — the saga span spine (docs/specs/INTERACTION-TRACE.md §1) ──
  // traceId = the saga key (sess.traceId — propagated cross-hop on the inbox envelope);
  // parentRunId = the runId of the turn that caused THIS one (delegation/mention; the inbound
  // envelope's runId); triggeredByMessageIds = the inbound message ids this turn consumed.
  traceId?: string;
  parentRunId?: string;
  triggeredByMessageIds?: string[];
}
function emitCostEvent(args: EmitCostEventArgs = {}) {
  const {
    tid, costUsd, usage,
    // Phase 0 analytics extensions (all optional)
    runId, cacheHitRate, latencyMs, ttftMs,
    bytesCatalog, bytesHistory, bytesSystem, bytesTurn,
    toolCallsCount, llmCallsCount, apiCallsCount, toolErrorsCount, retriesCount, iterCount,
    ceremonyRatio, assemblyContextPct, promptSha, toolsCatalogSha,
    agentRole,
    turnInterrupted, historyRepairedCount, budgetNoteEmitted,
    // Phase 3.5 learning extensions
    runOutcome, personaVersion,
    // next-UX P2 (goal spine) — the goal this turn served (sess.currentGoalId at the call site)
    goalId,
    // 🧭 AUTO MODEL ROUTING — per-turn routed model (falls back to MODEL when absent).
    model: turnModel,
    // INTERACTION-TRACE Phase 1 — the saga span spine
    traceId, parentRunId, triggeredByMessageIds,
  } = args;
  if (!nc || nc.isClosed?.()) return; // pre-NATS or shutting down
  // extractUsageTokens understands every engine SDK's usage shape (Anthropic
  // snake_case, OpenAI nested *_details, Gemini camelCase). The prior inline
  // read missed Anthropic's snake_case, so Claude logged 0/0 every turn.
  const { tokensIn, tokensOut, tokensCacheRead, tokensCacheWrite, tokensReasoning } = extractUsageTokens(usage);
  // Map engine name to a CostRecordedSchema-valid enum value. The schema accepts
  // 'claude'|'codex'|'gemini'|'openai' — anything else falls back to the worker's
  // own engine literal which will be rejected at the consumer's zod parse (the
  // producer is broken — surface it).
  const engineId = (engine?.name) || ENGINE_NAME || 'claude';

  // Runtime provenance is read from env at emit time (microseconds — no new computation
  // beyond the env-read; falls through to undefined when the var is unset).
  const runtimeImageSha = process.env.AGENT_RUNTIME_GIT_SHA || undefined;

  const payload = {
    type: 'cost.recorded',
    class: 'routine',
    workspaceId: WORKSPACE_ID,
    actor: { type: 'agent', id: AGENT_ID },
    needs_judgment: false,
    priority: 'low',
    emittedAt: new Date().toISOString(),
    payload: {
      eventId: randomUUID(),
      agentId: AGENT_ID,
      threadId: tid || undefined,
      engine: engineId,
      // 🧭 AUTO MODEL ROUTING — the per-turn routed model (captured from this turn's llm_call
      // events) so cost rows attribute to the real model; MODEL is the anchor fallback.
      model: turnModel || MODEL || '',
      mode: COST_MODE,
      tokensIn,
      tokensOut,
      tokensCacheRead,
      tokensCacheWrite,
      tokensReasoning,
      costUsd: Number(costUsd || 0),
      // ── Phase 0 analytics carry-through (all optional) ───────────────────────
      ...(runId !== undefined && { runId }),
      ...(cacheHitRate !== undefined && { cacheHitRate }),
      ...(latencyMs !== undefined && { latencyMs }),
      ...(ttftMs !== undefined && { ttftMs }),
      ...(bytesCatalog !== undefined && { bytesCatalog }),
      ...(bytesHistory !== undefined && { bytesHistory }),
      ...(bytesSystem !== undefined && { bytesSystem }),
      ...(bytesTurn !== undefined && { bytesTurn }),
      ...(toolCallsCount !== undefined && { toolCallsCount }),
      ...(llmCallsCount !== undefined && { llmCallsCount }),
      ...(apiCallsCount !== undefined && { apiCallsCount }),
      ...(toolErrorsCount !== undefined && { toolErrorsCount }),
      ...(retriesCount !== undefined && { retriesCount }),
      ...(iterCount !== undefined && { iterCount }),
      ...(ceremonyRatio !== undefined && { ceremonyRatio }),
      ...(assemblyContextPct !== undefined && { assemblyContextPct }),
      ...(promptSha !== undefined && { promptSha }),
      ...(toolsCatalogSha !== undefined && { toolsCatalogSha }),
      ...(runtimeImageSha !== undefined && { runtimeImageSha }),
      ...(agentRole !== undefined && { agentRole }),
      // ORACLE-UNIFICATION (2026-06-03 — D-ORC-23, §5 P4): canonical agentKind only.
      agentKind: AGENT_KIND,
      ...(turnInterrupted !== undefined && { turnInterrupted }),
      ...(historyRepairedCount !== undefined && { historyRepairedCount }),
      ...(budgetNoteEmitted !== undefined && { budgetNoteEmitted }),
      // Phase 3.5 learning extensions — operator's biggest wins:
      //   runOutcome unlocks $/successful turn (the north-star metric)
      //   personaVersion lets the backoffice correlate persona edits with regressions
      ...(runOutcome !== undefined && { runOutcome }),
      ...(personaVersion !== undefined && { personaVersion }),
      // next-UX P2 (goal spine) — cost-by-goal attribution (context-stamped, never model-set).
      ...(goalId !== undefined && { goalId }),
      // INTERACTION-TRACE Phase 1 — the saga span spine (trace_id + causal edges). Each is
      // omitted when absent so root/self-start turns and older payloads round-trip unchanged.
      ...(traceId !== undefined && { traceId }),
      ...(parentRunId !== undefined && { parentRunId }),
      ...(triggeredByMessageIds !== undefined && triggeredByMessageIds.length > 0 && { triggeredByMessageIds }),
    }
  };
  // Workspace-scoped subject (matches subjectFor() in @nomik/platform/events).
  // JetStream publish via the same connection the agent uses for messaging;
  // the workspaces-api cost consumer's per-account creds let it subscribe.
  const subject = `cost.recorded.${WORKSPACE_ID}`;
  try {
    // jetstream() is synchronous; publish returns a Promise — soft-fail both.
    nc.jetstream().publish(subject, sc.encode(JSON.stringify(payload))).catch((e) => {
      log({ event: 'cost_publish_failed', subject, error: String(e?.message || e) });
    });
  } catch (e) {
    log({ event: 'cost_publish_failed', subject, error: String(e?.message || e) });
  }
}
const sidPath = (tid) => `${MEM}/sessions/${String(tid).replace(/[^A-Za-z0-9_.-]/g, '_')}.json`;
const loadSid = (tid) => { try { return JSON.parse(readFileSync(sidPath(tid), 'utf8')).sessionId; } catch { return undefined; } };
const saveSid = (tid, id) => { try { mkdirSync(`${MEM}/sessions`, { recursive: true }); writeFileSync(sidPath(tid), JSON.stringify({ sessionId: id, tid })); } catch { /* */ } };
const clearSid = (tid) => { try { unlinkSync(sidPath(tid)); } catch { /* */ } };
// Engines without a server-side session (gemini) resume from a host-kept transcript: persist the engine's
// own history shape after each turn, replay it on the next session build → context survives recreate/eviction
// just like native resume. Claude/codex ignore this (they resume by id); the file is engine-opaque JSON.
// The transcript is capped to a sliding window: gemini has NO server-side compaction, so an unbounded replay
// would grow cost every turn and eventually overflow the context — keep the most recent HIST_CAP entries,
// trimmed to start on a `user` turn (gemini requires history to begin with one).
const HIST_CAP = Number(process.env.WORKER_HISTORY_CAP || 60);
// Token budget for the CLAUDE (Anthropic-shaped) transcript — the fix for the deepseek-v4-flash
// overflow brick (resilience/historyBudget.ts). 0.7×window leaves headroom for system+tools+the
// new turn+completion under the real window. The strip alone usually keeps it far below this; the
// cap is a backstop. windowForModel now resolves deepseek-v4-flash→1M (was a 200K/128K split).
const HISTORY_BUDGET_TOKENS = Math.floor(windowForModel(MODEL) * Number(process.env.WORKER_HISTORY_BUDGET_FRACTION || 0.7));
// Tier-3 living-summary: when the cap evicts, an LLM (the agent's own cheap engine) condenses the evicted
// prefix into a dense identifier-preserving anchor (better than the deterministic head+tail). Default ON,
// FAIL-OPEN to the deterministic anchor (WORKER_HISTORY_LLM_SUMMARY=off disables). Only fires on actual
// eviction (thinking-heavy threads strip under budget and never reach it). `_summarizing` serializes the
// async consolidation per-thread so two turns can't race the same file.
const LLM_SUMMARY_ENABLED = process.env.WORKER_HISTORY_LLM_SUMMARY !== 'off';
const _summarizer = LLM_SUMMARY_ENABLED ? makeSummarizer() : null;
const _summarizing = new Set();
// Cross-thread memory offload: when an eviction's LLM summary is produced, also write it to the agent's
// durable knowledge store so the active-memory hook can recall it on FUTURE turns in ANY thread. Fail-open.
const _offloader = LLM_SUMMARY_ENABLED ? makeMemoryOffloader(log) : null;
// The autonomous self-check thread (__self__) is near-stateless — each tick re-scans the board via tools,
// so it needs no large replay window. A TIGHT budget keeps idle self-check ticks cheap (the thread that
// originally bricked CFO/Iris) and guarantees it can never bloat again. Channel/DM threads keep the full budget.
const SELF_BUDGET_TOKENS = Number(process.env.WORKER_SELF_HISTORY_BUDGET_TOKENS || 150_000);
const budgetFor = (tid) => (tid === '__self__' ? SELF_BUDGET_TOKENS : HISTORY_BUDGET_TOKENS);
const histPath = (tid) => `${MEM}/sessions/${String(tid).replace(/[^A-Za-z0-9_.-]/g, '_')}.history.json`;
const loadHist = (tid) => {
  try {
    const h = JSON.parse(readFileSync(histPath(tid), 'utf8'));
    if (!isAnthropicShape(h)) return h;
    const budget = budgetFor(tid);
    // Self-heal on load: a claude transcript that grew past budget (the live 5MB CFO/Iris files)
    // is stripped + capped here so a recreated container resumes UNDER the window instead of bricking.
    const bounded = boundAnthropicHistory(h, budget);
    // Cross-thread offload fires HERE (not saveHist): the eviction happens at load — by the time saveHist
    // runs the history is already under budget. When this load evicts a real channel/DM thread, fire an
    // async LLM-summarize + offload of the FULL pre-bound history to durable memory (fire-and-forget,
    // fail-open) so the active-memory hook can recall those facts in any future thread. Skip __self__.
    if (_offloader && _summarizer && tid !== '__self__' && estimateTokens(h) > budget) {
      void boundAnthropicHistoryAsync(h, budget, _summarizer, { onConsolidate: (s) => _offloader(s, tid) }).catch(() => {});
    }
    return bounded;
  } catch { return undefined; }
};
const isUserMessage = (e) => e?.role === 'user' && (e.parts || []).some((p) => p?.text !== undefined);
const saveHist = async (tid, hist) => {
  try {
    if (!Array.isArray(hist) || !hist.length) return;
    let h = hist;
    if (isAnthropicShape(h)) {
      // CLAUDE: strip prior-turn thinking (the ~85% bloat) + token-cap so the persisted transcript
      // can never grow into the brick. With the LLM summarizer (and no consolidation already in flight
      // for this thread) an eviction gets a dense identifier-preserving anchor (tier-3); else the
      // deterministic head+tail anchor (tier-2.5). The HIST_CAP trim below is gemini-only.
      if (_summarizer && !_summarizing.has(tid)) {
        _summarizing.add(tid);
        try { h = await boundAnthropicHistoryAsync(h, budgetFor(tid), _summarizer, { onConsolidate: _offloader ? (s) => _offloader(s, tid) : undefined }); }
        finally { _summarizing.delete(tid); }
      } else {
        h = boundAnthropicHistory(h, budgetFor(tid));
      }
    } else if (h.length > HIST_CAP) {
      // GEMINI: trim to a CLEAN boundary — a genuine user *message* (text), never a dangling `user
      // functionResponse` whose `model functionCall` was trimmed (gemini rejects an orphaned tool
      // result). Prefer the first such boundary within the cap window; if a long tool-only stretch
      // has none, fall back to the most recent one anywhere (slightly exceeds the cap, stays valid + fresh).
      const inWin = hist.slice(-HIST_CAP).findIndex(isUserMessage);
      const idx = inWin >= 0 ? hist.length - HIST_CAP + inWin : hist.findLastIndex(isUserMessage);
      if (idx > 0) h = hist.slice(idx);
    }
    mkdirSync(`${MEM}/sessions`, { recursive: true });
    writeFileSync(histPath(tid), JSON.stringify(h));
  } catch { /* */ }
};

// Context-explorer parity (pillar 6): Claude writes a native transcript (~/.claude/projects/*.jsonl) the
// gateway parses; non-Claude engines don't. Mirror the agentic timeline into a normalized .jsonl in Claude's
// shape so the operator's context tab works for EVERY engine. Claude is skipped (it writes its own).
const NATIVE_TRANSCRIPT = ENGINE_NAME === 'claude';
const transcriptPath = (tid) => `${MEM}/sessions/${String(tid).replace(/[^A-Za-z0-9_.-]/g, '_')}.transcript.jsonl`;
const appendTranscript = (tid, rec) => {
  if (NATIVE_TRANSCRIPT) return;
  try { mkdirSync(`${MEM}/sessions`, { recursive: true }); appendFileSync(transcriptPath(tid), JSON.stringify({ timestamp: new Date().toISOString(), ...rec }) + '\n'); } catch { /* */ }
};

// Keep Claude transcripts in the durable per-agent memory store (the host bind) so `resume`
// survives container recreation (not just restart). The boot init also creates this symlink so
// the interactive CLI's transcripts land here too; this is an idempotent guard for the worker.
function linkTranscripts() {
  try {
    const home = process.env.HOME || '/home/agent';
    const proj = `${home}/.claude/projects`;
    mkdirSync(MEM, { recursive: true });
    mkdirSync(`${MEM}/claude-projects`, { recursive: true });
    mkdirSync(`${home}/.claude`, { recursive: true });
    if (!existsSync(proj)) symlinkSync(`${MEM}/claude-projects`, proj);
  } catch { /* best effort */ }
}

// Persona + base rules + formatting + workspace, assembled from the SAME shared source the
// interactive `claude` CLI uses (persona → renderAgentContext), so the autonomous face and the
// interactive face run with byte-identical context and never drift.
// D-PERS-4 hot-reload — persona is MUTABLE (was const). On a NATS persona.updated event the worker
// re-fetches from workspaces-api, recomputes the derived state below, and disposes existing sessions
// so the next turn picks up the new system prompt. The initial value comes from disk if present;
// when disk is empty (the canonical "fresh container" case — render-persona phase 2 writes
// AGENTS.md, NOT persona.json), main() fetches from workspaces-api before deciding standby.
let persona = loadPersona(MEM);
// D-STBY-1..3 — derived state. Pure derivation lives in persona.ts (tested independently); these
// vars hold the current resolution and are recomputed on persona reload (D-PERS-4 hot-reload).
let STANDBY_IDLE_MS = ENV_STANDBY_IDLE_MS;
let STANDBY_ENABLED = false;
function recomputeStandbyFromPersona(): void {
  const { enabled, idleMs } = derivePersonaStandby(persona, ENV_STANDBY_IDLE_MS, STANDBY_EXEMPT_RE);
  STANDBY_ENABLED = enabled;
  STANDBY_IDLE_MS = idleMs;
}
recomputeStandbyFromPersona();

// D-PERS-1.5 (boot fetch) — pull persona from workspaces-api when the on-disk cache is empty.
// Lives at module scope so BOTH the boot path (main(), before standby is logged) and the hot-reload
// NATS path (reloadPersona) call the same function — no duplicate definitions, no drift.
// Why this exists: persona.json is written ONLY by reloadPersona on a NATS persona.updated event,
// which never fires at boot. Without this fetch, a fresh container always boots with persona=null,
// derivePersonaStandby falls to the default branch, and `alwaysOn`/`neverSleep` is silently ignored
// until the FIRST persona.updated event (which never comes for static rosters). Net symptom: Nomik
// auto-rests after 5 min idle despite alwaysOn=true. Retries because workspaces-api may not have
// settled the agent's session token when the container races ahead — 3 attempts × {200ms, 400ms,
// 800ms} ≈ 1.4s worst-case before falling back to whatever recompute() decided from null.
async function fetchPersonaFromApi(): Promise<Record<string, unknown> | null> {
  const apiUrl = process.env.WORKSPACES_API_URL;
  // G-SM-11 — read the CURRENT token (the daemon renews it in place); this fetch
  // also runs on persona hot-reload, which can fire long after the boot token expired.
  const token = getAgentToken();
  if (!apiUrl || !token) return null;
  const url = `${apiUrl}/v1/workspaces/${WORKSPACE_ID}/agents/${AGENT_ID}/persona`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(S2S_FETCH_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${getAgentToken()}`, 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: { persona?: Record<string, unknown> } };
        const p = body?.data?.persona;
        if (p && typeof p === 'object' && Object.keys(p).length > 0) return p;
      }
    } catch { /* network blip on cold-start — retry */ }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 200 * (attempt + 1) * (attempt + 1)));
  }
  return null;
}
// Operator's cognitive prefs (D14/D44/D45) — baked into the system prompt so EVERY reply on EVERY
// engine (claude/codex/gemini) honors them. Closes the "biggest hidden fiction" in
// docs/specs/SPEC-VS-CODE-GAP.md (prefs stored + UI + exported but never read by the agent).
// PR4b — moved the async prefs load into main() so the module has no top-level await
// (esbuild forbids top-level await in CJS bundles). SYSTEM_PROMPT is assigned before
// any session is created via makeSession() (closure capture).
let SYSTEM_PROMPT = '';
// D-PROMPT-1 — the shared, agent-agnostic base (renderSharedBase()). Static; passed to the engine
// SEPARATELY from SYSTEM_PROMPT so claude.engine can tag it as its own cross-agent 1h cache block
// (SYSTEM_PROMPT already contains it as its prefix; the two are byte-consistent). Computed at boot.
let SYSTEM_BASE = '';

async function main() {
  if (!AGENT_ID) throw new Error('AGENT_ID is required');
  // TOOL-ECONOMICS Phase 3 — register the analytics module's log callback so its
  // fire-and-forget POST failures show up in the worker log (never raised, only logged).
  analytics.registerLogger((entry) => log(entry));
  // D-NLD-2 — load the durable seen-set BEFORE we start consuming the inbox so a redelivered
  // already-processed message gets skipped at first sight, not after we've re-spent a turn on it.
  loadDurableSeen();
  // D-PERS-1.5 (canonical-source boot load):
  //
  // PG (via workspaces-api) is the SOURCE OF TRUTH for persona. The on-disk persona.json is a
  // best-effort cache — written by reloadPersona on each NATS persona.updated event AND by the
  // success branch below — but it CAN go stale across an offline window:
  //
  //   1. worker stops (operator pause, container churn, host restart)
  //   2. persona PATCHed via Nomik / curl / future UI — NATS event fires into the void
  //   3. worker starts again — same anonymous .memory volume, same stale persona.json
  //
  // Disk-first boot would silently use the stale persona. So: hit the API first, fall back to
  // disk only when the API is unreachable (transient blip) — the worker still comes up rather
  // than refusing to boot, and the next NATS event will correct the in-memory persona. The
  // `source` + `stale` fields on the boot event make this auditable.
  const apiPersona = await fetchPersonaFromApi();
  if (apiPersona) {
    persona = apiPersona;
    try { writeFileSync(`${MEM}/persona.json`, JSON.stringify(apiPersona, null, 2)); } catch { /* read-only MEM in tests */ }
    recomputeStandbyFromPersona();
    log({ event: 'persona_boot_loaded', source: 'api', standby: STANDBY_ENABLED });
  } else if (persona) {
    // API failed → keep the disk value loaded at module init (already in `persona`). Recompute
    // anyway in case STANDBY_EXEMPT_RE or ENV_STANDBY_IDLE_MS changed since the disk write.
    recomputeStandbyFromPersona();
    log({ event: 'persona_boot_loaded', source: 'disk-fallback', stale: true, standby: STANDBY_ENABLED });
  } else {
    // No persona anywhere — worker boots with the default standby branch. Operator-visible.
    log({ event: 'persona_boot_loaded', source: 'none', standby: STANDBY_ENABLED });
  }
  // Sync sources first (env JSON pre-injection / on-host file); HTTP only when
  // Session-1 wires the worker JWT. null ⇒ baseline system prompt (zero regression).
  const operatorPrefs = loadContextPrefsSync({ memory: MEM }) ?? (await loadContextPrefsHttp());
  // ORACLE-UNIFICATION P0 (2026-06-03): pass AGENT_KIND so oracle agents get the ORACLE_PLATFORM_PROMPT
  // prepended into the shared base (single source of truth in persona.renderSharedBase; engine-level
  // oracleAugmentOpts no longer prepends). Byte-identical to the pre-refactor assembly — gated by
  // test:oracle-prompt-assembly-byte-identical.
  SYSTEM_BASE = renderSharedBase(AGENT_KIND);
  SYSTEM_PROMPT = renderAgentContext({ agentId: AGENT_ID, persona, prefs: operatorPrefs, agentKind: AGENT_KIND });
  linkTranscripts();
  writeStandbyMarker(false); // a freshly (re)started worker is awake — reset any stale marker from a prior run

  nc = await connect({
    servers: NATS_URL,
    authenticator: credsAuthenticator(NATS_CREDS_BYTES),
    reconnect: true,
    maxReconnectAttempts: -1,
    reconnectTimeWait: NATS_RECONNECT_TIME_WAIT_MS,
    reconnectJitter: NATS_RECONNECT_JITTER_MS,
    pingInterval: NATS_PING_INTERVAL_MS,
    maxPingOut: NATS_MAX_PING_OUT,
    timeout: NATS_CONNECT_TIMEOUT_MS,
    // SOTA hygiene aligned with @nomik/platform.natsConnectionDefaults():
    // noEcho suppresses self-loop traffic (this worker doesn't subscribe to
    // its own publishes); waitOnFirstConnect ensures a slow auth failure
    // surfaces here instead of silently masquerading as connected.
    noEcho: true,
    waitOnFirstConnect: true,
  });
  const js = nc.jetstream();
  const jsm = await nc.jetstreamManager();

  // Preview cards (AGENT-PREVIEW-AND-SERVICE-EXPOSURE): the in-process `serve` tool calls this to
  // post an "Open preview" card into the channel the operator addressed. Core publish to the channel
  // inbox — mirrors HireBlockedHandler's card.connect emit (live channel delivery). No channel scope
  // (a DM turn) → skip the card; `serve` still returns the url in its text result.
  setPreviewPublisher((card, scope) => {
    const cid = scope.channelId;
    if (!cid) return;
    const to = cid.startsWith('channel.') ? cid : `channel.${cid}`;
    const subject = `t.${scope.workspaceId}.agents.inbox.${to}`;
    const msg = {
      id: randomUUID(),
      from: AGENT_ID,
      to,
      content: `🔗 Preview ready${card.name ? ` — ${card.name}` : ''}: ${card.url}`,
      widget: buildPreviewWidget(card),
      timestamp: new Date().toISOString(),
      ...(scope.thread ? { thread: scope.thread } : {}),
    };
    try { nc.publish(subject, sc.encode(JSON.stringify(msg)), { headers: currentTraceHeaders(natsHeaders()) }); }
    catch (e) { log({ event: 'preview_card_publish_failed', port: card.port, error: String(e?.message || e) }); }
  });

  // Stream is declared by services/runtime-api/nats-migrations/* — the worker only adds its own consumer.
  const durable = 'worker-' + AGENT_ID.replace(/[^A-Za-z0-9_]/g, '_');
  try {
    await jsm.consumers.add(INBOX_STREAM, {
      durable_name: durable,
      filter_subject: `t.${WORKSPACE_ID}.agents.inbox.${AGENT_ID}`,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      ack_wait: 5 * 60 * 1_000_000_000, // 5 min (ns) — turns can be long
      // SOTA Phase 3 (2026-05-30): bound poison-loop budget + in-flight
      // window. A malformed inbox envelope previously redelivered every 5min
      // forever, burning Anthropic billing on every retry. max_deliver: 8
      // gives plenty of room for transient infra blips while terminating
      // truly-poison events. max_ack_pending: 32 caps the worker's
      // concurrent-session window.
      max_deliver: 8,
      max_ack_pending: 32,
    });
  } catch { /* exists */ }
  const consumer = await js.consumers.get(INBOX_STREAM, durable);

  // One ENGINE session per conversation thread (tid) — engine-blind here. Each has its own input queue,
  // event loop, and resume id; they run concurrently. An LRU cap bounds memory — idle sessions are
  // interrupted + evicted over the cap. The engine (claude/codex/gemini) does inference + tools + MCP.
  const sessions = new Map(); // tid -> host session wrapper
  // Standby state (S2/S5): `dormant` gates whether ordinary chatter becomes a turn; `lastTurnAt` measures
  // idleness; `openTasks`/`handRaisedUntil` are this agent's own commitments (learned from its tool_use
  // stream, no board round-trip) — never auto-rest while committed or any session is busy.
  let dormant = false;
  let lastTurnAt = Date.now();
  let lastSelfCheckAt = 0; // D-SOP-8: last self-start check (0 = never); bounds self-checks to one per SELF_START_MIN_GAP_MS
  const openTasks = new Set();
  let handRaisedUntil = 0;
  const committed = () => openTasks.size > 0 || handRaisedUntil > Date.now() || [...sessions.values()].some((x) => x.busy);

  // ── AGENT_REGISTRY heartbeat — absorbed from persistent-daemon (SANDBOX-MEMORY-DIET Phase 1,
  // 2026-05-30). Was a separate Node process burning ~100 MiB to publish one KV entry every 20s.
  // Now rides the worker's existing NATS connection (libuv I/O thread, NOT V8 main, so a long
  // model call does not stall the heartbeat). Bucket has uniform 60s TTL (services/runtime-api/
  // nats-migrations/003_agent_registry_kv.mjs); worker crash → key auto-expires in ≤60s, same
  // semantics as the old daemon. Standby is now READ DIRECTLY from the live `dormant` variable
  // (fresher than the daemon's on-disk standby.json poll).
  const REGISTRY_BUCKET = 'AGENT_REGISTRY';
  const REGISTRY_KEY = `${WORKSPACE_ID}.${AGENT_ID}`;
  const REGISTRY_REFRESH_MS = 20_000;
  const registryKv = await js.views.kv(REGISTRY_BUCKET);
  const buildRegistryEntry = () => ({
    agentId: AGENT_ID,
    workspaceId: WORKSPACE_ID,
    persona,
    standby: dormant,
    kind: AGENT_KIND,
    lastBeat: Date.now(),
    sessionId: process.env.SESSION_ID || null,
    version: 1,
  });
  const publishRegistry = async (): Promise<void> => {
    try { await registryKv.put(REGISTRY_KEY, sc.encode(JSON.stringify(buildRegistryEntry()))); }
    catch (e: any) { log({ event: 'registry_put_failed', error: String(e?.message || e) }); }
  };
  await publishRegistry();
  log({ event: 'registry_registered', bucket: REGISTRY_BUCKET, key: REGISTRY_KEY });
  const registryTimer = setInterval(() => { void publishRegistry(); }, REGISTRY_REFRESH_MS);
  registryTimer.unref();

  // MESSAGING-DELIVERY-AUDIT §F1 (SOTA) — killswitch pause is a durable per-workspace KV the worker
  // SEEDS at boot (fixes the ephemeral-control boot-miss: drain-replace / fresh-create / s6
  // crash-restart all boot `active`) and WATCHES for live changes. The dispatch loop's `paused` gate is
  // then the ONE authoritative chokepoint — it holds ALL intake (channel/DM/agent↔agent/board) +
  // self-check, regardless of how this worker booted. Same proven pattern as the mcp-server's
  // AGENT_REGISTRY watcher; single-key get/watch only (the account rejects wildcard KV walks).
  // Fail-open on KV error: relay-side paused_drop still guards output, and the watch self-corrects.
  try {
    const ksKv = await js.views.kv('AGENT_KILLSWITCH', { history: 1 });
    try { paused = (await ksKv.get('paused'))?.string() === 'true'; } catch { paused = false; }
    if (paused) log({ event: 'paused', by: 'killswitch_boot' });
    void (async () => {
      for await (const e of await ksKv.watch({ key: 'paused' })) {
        const now = e.operation !== 'DEL' && e.string() === 'true';
        if (now && !paused) {
          paused = true; log({ event: 'paused', by: 'killswitch' });
          for (const s of sessions.values()) if (s.busy) { try { await s.interrupt(); } catch { /* */ } }
        } else if (!now && paused) {
          paused = false; lastTurnAt = Date.now(); log({ event: 'unpaused', by: 'killswitch' });
        }
      }
    })().catch((err) => log({ event: 'killswitch_watch_failed', error: String(err?.message || err) }));
    // WS3 cost-cap pause — same bucket, `cost_paused` key (epoch-ms until-stamp; '0'/missing = none).
    try { costPausedUntil = Number((await ksKv.get('cost_paused'))?.string() || '0') || 0; } catch { costPausedUntil = 0; }
    if (costPausedUntil > Date.now()) log({ event: 'cost_paused', by: 'cap_boot', until: costPausedUntil });
    void (async () => {
      for await (const e of await ksKv.watch({ key: 'cost_paused' })) {
        const next = e.operation !== 'DEL' ? (Number(e.string() || '0') || 0) : 0;
        if (next !== costPausedUntil) {
          costPausedUntil = next;
          log({ event: next > Date.now() ? 'cost_paused' : 'cost_unpaused', by: 'cap', until: next });
        }
      }
    })().catch((err) => log({ event: 'cost_pause_watch_failed', error: String(err?.message || err) }));
  } catch (err) {
    log({ event: 'killswitch_kv_unavailable', error: String((err as { message?: string })?.message || err) });
  }

  // ── Agent JWT renewal — absorbed from persistent-daemon (G-SM-11). Worker now owns the shared
  // tmpfs token file via the same NATS request/reply channel (t.<ws>.agents.jwtctl).
  const TOKEN_FILE_PATH = process.env.AGENT_API_TOKEN_FILE || '/run/agent/api-token';
  const TOKEN_CHECK_MS = Number(process.env.AGENT_TOKEN_CHECK_MS) || 60_000;
  const TOKEN_REFRESH_FRACTION = 0.25;
  const decodeExpIat = (token: string): { exp: number; iat: number } => {
    try {
      const seg = token.split('.')[1];
      const payload = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
      return { exp: Number(payload.exp) || 0, iat: Number(payload.iat) || 0 };
    } catch { return { exp: 0, iat: 0 }; }
  };
  const refreshTokenIfNeeded = async (): Promise<void> => {
    let current = '';
    try { current = readFileSync(TOKEN_FILE_PATH, 'utf8').trim(); }
    catch { current = process.env.AGENT_API_TOKEN || ''; }
    if (!current) return;
    const { exp, iat } = decodeExpIat(current);
    if (!exp) return;
    const total = exp - iat;
    const remaining = exp - Date.now() / 1000;
    if (total > 0 && remaining > total * TOKEN_REFRESH_FRACTION) return;
    try {
      const reply = await nc.request(
        `t.${WORKSPACE_ID}.agents.jwtctl`,
        sc.encode(JSON.stringify({ token: current })),
        { timeout: 10_000 },
      );
      const res = JSON.parse(sc.decode(reply.data));
      if (res?.ok && res?.token) {
        const tmp = `${TOKEN_FILE_PATH}.tmp`;
        writeFileSync(tmp, res.token, { mode: 0o600 });
        renameSync(tmp, TOKEN_FILE_PATH); // atomic
        log({ event: 'agent_token_renewed' });
      } else {
        log({ event: 'agent_token_refresh_refused', reason: String(res?.error || 'unknown') });
      }
    } catch (e: any) {
      log({ event: 'agent_token_refresh_failed', error: String(e?.message || e) });
    }
  };
  const tokenTimer = setInterval(() => { void refreshTokenIfNeeded(); }, TOKEN_CHECK_MS);
  tokenTimer.unref();

  // Turn a raw engine error into a short, operator-legible chat line. Common provider failures get friendly,
  // actionable text; anything else falls back to the raw message (capped).
  function friendlyError(raw) {
    const e = String(raw || '');
    const eng = engine.name;
    // D-HEAL-8: the circuit breaker opened after repeated failures — we already retried + backed off.
    if (/circuit_open|temporarily unavailable/i.test(e))
      return `⚠️ The ${eng} provider is overloaded right now — I retried with backoff and it's still failing. Try again in a minute or two.`;
    if (/429|RESOURCE_EXHAUSTED|prepayment credits|credit balance|insufficient|quota/i.test(e))
      return `⚠️ I couldn't respond — the ${eng} provider is out of credits/quota. Top up the provider account, then message me again.`;
    if (/rate.?limit|too many requests/i.test(e))
      return `⚠️ I'm being rate-limited by the ${eng} API right now. Try again in a moment.`;
    if (/max.?turns|error_max_turns/i.test(e))
      return `⚠️ I hit my per-turn step limit before finishing. Ask me to continue.`;
    if (/api key|authentication|unauthorized|401|403/i.test(e))
      return `⚠️ My ${eng} API key was rejected (auth error) — the operator needs to fix the provider key.`;
    // Malformed model output that survived the engine's bounded retry (classifyFailure 'malformed_response').
    if (/\bin JSON\b|is not valid JSON|Unexpected (?:token|end of JSON|non-whitespace)|Unterminated string/i.test(e))
      return `⚠️ The ${eng} model returned malformed output and I couldn't complete that reply — ask me to try again.`;
    return `⚠️ I couldn't respond due to an engine error (${eng}): ${e.slice(0, 200)}`;
  }

  // A FAILED turn never reaches the agent's own send_message, so the chat would go silent and the operator's
  // "working…" never clears. Post a durable failure marker into the SAME conversation that triggered the turn,
  // through the SAME path a normal reply uses: publishInbox routes a `channel.<id>` target through
  // bridge_channel_relay → AGENT_CHANNELS (durable + live), and a DM/peer target onto AGENT_MESSAGES + the
  // recipient inbox. The live token stream is EPHEMERAL — "we streamed a partial" is NOT "the operator was
  // told" — so this must produce a record that survives refresh (INCIDENT 2026-06-05: error-turn with
  // partial text committed nothing and surfaced nothing). We post the error marker, NOT the partial text:
  // an incomplete reply must never be promoted to a record as if the agent meant it.
  async function postErrorToChat(s, rawError) {
    // Channel turn → into the channel; DM/peer turn → reply to the sender. A ':t:<root>' scope suffix or an
    // explicit s.replyThread carries the marker onto the thread sub-subject, matching the live reply path.
    let to; let thread;
    if (s.channelId) {
      const parts = String(s.channelId).split(':t:');
      const bare = parts[0];
      to = bare.startsWith('channel.') ? bare : `channel.${bare}`;
      thread = parts[1] || (s.replyThread ? String(s.replyThread) : undefined);
    } else {
      to = s.replyTo;
      thread = s.replyThread ? String(s.replyThread) : undefined;
    }
    if (!to || to === AGENT_ID || String(to).startsWith('system.')) return; // nothing/no-one to reply to
    try {
      const env = await publishInbox(
        { js, enc: (str) => sc.encode(str), workspaceId: WORKSPACE_ID!, senderId: AGENT_ID!, ensureStream: async () => {} },
        to,
        stripEmDashes(friendlyError(rawError)),
        { ...(thread ? { thread } : {}), ...(s.runId ? { runId: s.runId } : {}), ...(s.traceId ? { traceId: s.traceId } : {}) },
      );
      log({ event: 'error_posted_to_chat', thread: s.tid, to, messageId: env.id, error: String(rawError).slice(0, 200), ...(s.channelId ? { channel: s.channelId } : {}) });
    } catch (e) { log({ event: 'error_post_failed', thread: s.tid, error: String(e?.message || e), ...(s.channelId ? { channel: s.channelId } : {}) }); }
  }

  // D-SOP-5 (SO-ORG-8): a rate-throttled thread used to silently ack+drop the sender's messages — they
  // just vanished, which reads as "the agent ignored me / went dark." Instead, ONCE per window, reply to
  // the sender (usually a peer agent in a fast loop) that we're pacing this thread, so they back off
  // rather than keep hammering. Mirrors postErrorToChat's durable-DM delivery. Bounded once-per-window
  // (throttleNoticeAt) so the notice itself can't amplify the loop.
  async function postThrottleNotice(triggerMsg) {
    const to = triggerMsg?.from;
    if (!to || to === AGENT_ID || String(to).startsWith('system.')) return; // no one to tell / system sender
    const secs = Math.round(THREAD_WINDOW_MS / 1000);
    const msg = {
      id: randomUUID(), from: AGENT_ID, to,
      threadId: [AGENT_ID, to].sort().join('.'),
      content: `⏳ This thread is moving faster than I can process — I'm pacing it for ~${secs}s and will pick up the latest once it cools down.`,
      timestamp: new Date().toISOString(),
      systemNotice: true, // hint for the gateway/UI to style it (harmless if ignored)
      ...(typeof triggerMsg.thread === 'string' ? { thread: triggerMsg.thread } : {}),
    };
    try {
      const payload = sc.encode(JSON.stringify(msg));
      if (!triggerMsg.thread) await jsPublishWithTrace(js, `t.${WORKSPACE_ID}.agents.dm.${msg.threadId}`, payload);
      await jsPublishWithTrace(js, `t.${WORKSPACE_ID}.agents.inbox.${to}`, payload);
      log({ event: 'throttle_notice', thread: triggerMsg.threadId, to });
    } catch (e) { log({ event: 'throttle_notice_failed', error: String(e?.message || e) }); }
  }

  // Engine-blind handler for the normalized EngineEvent stream — does ALL host bookkeeping (activity log,
  // commitment tracking, lifetime cost, resume-failure detection) identically for every engine.
  //
  // D-ACT-CHANNEL-SCOPE: every event below carries `channel: s.channelId` (when set by the inbox
  // dispatch above). This makes the per-agent activity WS server-side filterable by channel —
  // without it, a channel-scoped UI consuming this firehose sees the agent's work for ALL channels
  // it's currently active in, and the user sees prior thoughts from other channels leak in.
  // D-ACT-ADMIN-TURN: also carries `kind: 'admin'` for turns triggered by system-sender inboxes
  // so the WS filter drops them from channel subscribers entirely (no orphan "thought" cards
  // about board/approval handling leaking into a user's chat).
  function onEngineEvent(tid, s, ev) {
    const ch = { ...(s.channelId ? { channel: s.channelId } : {}), ...(s.kind ? { kind: s.kind } : {}) };
    if (ev.type === 'session_init') {
      s.gotInit = true; if (ev.sessionId) saveSid(tid, ev.sessionId);
      log({ event: 'session_init', thread: tid, session: ev.sessionId, model: ev.model, tools: ev.tools, ...ch });
    } else if (ev.type === 'history_repaired') {
      // D-HEAL-14: the before-send guard healed an orphan tool-call (an otherwise-bricked thread). log()
      // sinks to Sentry (breadcrumb + structured log) AND the per-agent activity NATS feed (UI), so the
      // self-heal is observable in both places — `warning` level (the regex below matches 'repaired').
      log({ event: 'history_repaired', thread: tid, run: s.runId, trace: s.traceId, repaired: ev.repaired, dropped: ev.dropped, reconciled: ev.reconciled, ...(ev.pruned ? { pruned: ev.pruned } : {}), ...ch });
    } else if (ev.type === 'compacted') {
      // D-HEAL-13: the engine masked old observations to free context. Surface the boundary + savings.
      log({ event: 'compacted', thread: tid, strategy: ev.strategy, preTokens: ev.preTokens, postTokens: ev.postTokens, maskedCount: ev.maskedCount, ...ch });
    } else if (ev.type === 'assistant_text') {
      if (ev.text?.trim()) {
        log({ event: 'assistant_text', thread: tid, run: s.runId, trace: s.traceId, text: ev.text, ...ch });
        appendTranscript(tid, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ev.text }] } });
        // D-RFS-2: accumulate text-block content as the turn's REPLY. The durable reply is the
        // TERMINAL iteration's text — appendReplyText joins consecutive blocks in this iteration; a
        // tool_use (below) resets the accumulator so pre-tool narration never leaks into the post
        // (replyAccumulator.ts). Posted as a single ChannelMessage at turn_result.
        s.replyText = appendReplyText(s.replyText, ev.text);
      }
    } else if (ev.type === 'assistant_delta') {
      // D-RFS-1 token streaming: incremental chars of the send_message reply, streamed live to the
      // per-agent activity bus so the chat bubble types out + voice TTS speaks the first sentence early
      // (REPLY-FEEL §2). NOT persisted to the transcript — the committed send_message is the record;
      // turn_result is the terminal/stop signal (cursor stop + voice {done}).
      // emit_ms (Phase 0 instrumentation): wall-clock ms at publish so the client can derive
       // wire-arrival jitter (recv_now - emit_ms gap distribution) separate from model burstiness.
      if (ev.text) logHot({ event: 'assistant_delta', thread: tid, run: s.runId, trace: s.traceId, seq: s.deltaSeq++, text: ev.text, emit_ms: Date.now(), ...ch });
    } else if (ev.type === 'tool_use') {
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — stamp the acting human on the
      // tool_use event so the in-chat provenance chip can render "acting as Alice" on connector actions.
      // Advisory display id (undefined ⇒ dropped by JSON.stringify); never an authorization input.
      log({ event: 'tool_use', thread: tid, run: s.runId, trace: s.traceId, tool: ev.tool, input: ev.input, actingPrincipalId: getCurrentActingPrincipal(tid), ...ch });
      // D-RFS-2 leak fix (2026-06-14): the durable reply is the TERMINAL turn's text — the assistant_text
      // emitted in the final iteration AFTER the last tool, not the running narration. A weak model
      // (deepseek-v4-flash live trace) emits "Let me orient." / "Now I see the full picture" as text
      // blocks BETWEEN tool calls; without this reset they accumulated into replyText (line ~1073) and
      // the orientation monologue leaked into the posted ChannelMessage. Reset on each tool_use so only
      // text after the LAST tool survives. The narration is NOT lost — it still streams to the activity
      // feed (assistant_text log above) and the transcript (appendTranscript). If the terminal iteration
      // emits no text, replyText is '' → isNoReply() suppresses the post (no empty message).
      s.replyText = '';
      appendTranscript(tid, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: ev.tool, input: ev.input }] } });
      // Track my own commitments so I don't rest mid-obligation (S2). `tool` is canonical (normalizeToolName).
      const taskId = ev.input?.taskId || ev.input?.id;
      if (ev.tool === 'mcp__squad__board_task_claim' && taskId) openTasks.add(taskId);
      else if (ev.tool === 'mcp__squad__board_task_update' && taskId && /done|complete|archiv|cancel/i.test(String(ev.input?.status || ''))) openTasks.delete(taskId);
      else if (ev.tool === 'mcp__squad__raise_hand') handRaisedUntil = Date.now() + STANDBY_IDLE_MS;
      // SEQUENTIAL-MESSAGES-SAY-TOOL.md — `say` posts a mid-turn message to the current channel. Mark
      // the turn "spoke" so an error-subtype turn doesn't post a spurious "I failed" line. Deliberately
      // do NOT set sentToCurrentChannel — the agent's trailing text reply should still commit as the
      // final message (say("1")…say("9") + text("10") = 10 messages).
      if (ev.tool === 'mcp__squad__say') s.sentThisTurn = true;
      if (ev.tool === 'mcp__squad__send_message') {
        s.sentThisTurn = true; // the agent spoke → no need to surface an error
        // D-RFS-2: per-channel send_message tracking. The D-RFS-2 text-reply path posts the model's
        // text block as a ChannelMessage on s.channelId at turn_result; if the agent ALSO called
        // send_message for THIS channel (legacy persona drift OR an explicit broadcast=true on the
        // current channel), we must NOT post the text — that would double-publish. A send_message
        // to a DIFFERENT channel (cross-channel routing, the persona's explicit use case) doesn't
        // suppress the text reply — they're separate destinations.
        //
        // Subject-prefix normalization: send_message's `to` arg is `channel.<id>` for channels
        // (mcp/asTools convention — agent-worker.ts:468), while s.channelId is the bare id (`grp.X`).
        // Strip the prefix on both sides before comparison; without this normalization the same-channel
        // case never matched → sentToCurrentChannel never flipped → DOUBLE POST when the persona
        // drifted back to calling send_message for the current channel.
        const stripChannel = (v: string) => v.startsWith('channel.') ? v.slice('channel.'.length) : v;
        const sendToBare = typeof ev.input?.to === 'string' ? stripChannel(ev.input.to) : '';
        const currentChannelBare = s.channelId ? s.channelId.split(':t:')[0] : '';
        if (sendToBare && currentChannelBare && sendToBare === currentChannelBare) {
          s.sentToCurrentChannel = true; // suppress the text-reply double-post regardless (the send IS the message)
          // D-RFS-2 Wave C: legacy persona drift surface. After 2026-05-28 the persona contract is
          // "reply as text; send_message ONLY for routing elsewhere". A same-channel call still
          // works (mcp-agent-server commits the message normally) but it reverts that reply to
          // bursty `input_json_delta` streaming — silent regression to pre-D-RFS-2 UX. We log it
          // structured so the dashboard / Sentry surfaces the drift; we do NOT block, to keep
          // backward compat during the transition.
          //
          // MESSAGE-CORRECTION-SPEC EXCEPTION: a same-channel send carrying `correctsId` is the
          // SANCTIONED self-correction path, not drift — a plain text reply cannot carry a
          // correctsId (it's the only way to link a fix to your own prior line in THIS channel).
          // Don't mislabel it as deprecated drift; only the no-correctsId case is genuine regression.
          if (!ev.input?.correctsId) {
            log({ event: 'deprecated_same_channel_send', thread: tid, run: s.runId, trace: s.traceId, channel: currentChannelBare, hint: 'D-RFS-2: same-channel reply should be plain text (auto-posted by host). send_message is for ROUTING ELSEWHERE.' });
          }
        }
        // D-ACT-CHANNEL-SCOPE follow-up: when this reply targets a thread, the conversation
        // moves there for the rest of the turn. Hand off the live trace: emit a scope_handoff
        // on the CURRENT (channel-level) scope so its UI drops the in-flight LiveRow cleanly,
        // then re-pin s.channelId to the thread's frontend scope key (`<channel>:t:<rootId>`)
        // so every subsequent tool_use / tool_result / turn_result event routes to the thread's
        // WS subscription instead of the channel's. The send_message tool_use we just logged
        // ABOVE already went out on the channel scope — that's the correct last frame on it.
        const threadRoot = typeof ev.input?.thread === 'string' ? ev.input.thread : '';
        if (threadRoot && s.channelId && !s.channelId.includes(':t:')) {
          const threadScope = `${s.channelId}:t:${threadRoot}`;
          log({ event: 'scope_handoff', thread: tid, run: s.runId, trace: s.traceId, to: threadScope, ...ch });
          s.channelId = threadScope;
          // A thread switch via send_message lands ON the thread — that committed message IS the
          // reply for the new scope. Suppress the text-post for the thread scope to avoid posting
          // the streamed text under the new (thread) scope as a duplicate.
          s.sentToCurrentChannel = true;
        }
      }
    } else if (ev.type === 'skill_applied') {
      // INFLUENCE-path skill surfacing — a team skill's RULES were inline-pushed into THIS turn, so the
      // agent follows it by construction (no visible skill_load tool call). Emit a structured activity
      // line (stamped with thread/run like tool_use) so the trace tracker records it on the turn and the
      // chat reply attributes "skill used". Not appended to the transcript — it's framing, not a model turn.
      log({ event: 'skill_applied', thread: tid, run: s.runId, trace: s.traceId, skill: ev.skill, ...(ev.title ? { title: ev.title } : {}), ...ch });
    } else if (ev.type === 'thinking') {
      // First-class reasoning event (§8) — "watch it think" + feed-anchorable on reload. Only
      // present when the engine surfaces thinking (Claude when enabled; Gemini includeThoughts).
      if (ev.text?.trim()) {
        log({ event: 'thinking', thread: tid, run: s.runId, trace: s.traceId, text: ev.text, ...(ev.tokens ? { tokens: ev.tokens } : {}), ...ch });
        appendTranscript(tid, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', text: ev.text }] } });
      }
    } else if (ev.type === 'tool_result') {
      // Tool OUTPUT (not just the call) — closes the §2.4 observability gap so the feed shows what
      // came back. Body is already truncated by the engine (Q3); the full result is in the transcript.
      // Phase 6.5 — MCP 2025-06-18 structuredContent rides side-channel for clients that can render
      // typed widgets (frontend cards, activity-tap introspection). Omitted when not present.
      log({ event: 'tool_result', thread: tid, run: s.runId, trace: s.traceId, tool: ev.tool, ok: ev.ok, content: ev.content, ...(ev.structuredContent !== undefined ? { structuredContent: ev.structuredContent } : {}), ...ch });
      appendTranscript(tid, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', name: ev.tool, ok: ev.ok, content: ev.content }] } });
    } else if (ev.type === 'analytics_tool_event') {
      // TOOL-ECONOMICS Phase 3 — append per-tool event to the turn-scoped buffer.
      // Worker overrides the engine-set engine/mode/turnSeq with authoritative values.
      const e = ev.entry;
      e.turnSeq = s.turnSeq ?? 0;
      e.engine = (ENGINE_NAME === 'codex' || ENGINE_NAME === 'gemini' || ENGINE_NAME === 'openai') ? ENGINE_NAME : 'claude';
      e.mode = COST_MODE as 'byok' | 'managed' | 'local';
      e.model = MODEL || e.model;
      analytics.appendToolEvent(s.runId, e);
    } else if (ev.type === 'analytics_llm_call_event') {
      // TOOL-ECONOMICS Phase 3 — append per-HTTP-call event to the turn-scoped buffer.
      const e = ev.entry;
      e.turnSeq = s.turnSeq ?? 0;
      e.engine = (ENGINE_NAME === 'codex' || ENGINE_NAME === 'gemini' || ENGINE_NAME === 'openai') ? ENGINE_NAME : 'claude';
      e.mode = COST_MODE as 'byok' | 'managed' | 'local';
      // 🧭 AUTO MODEL ROUTING — in auto mode the engine's per-turn routed model (e.model) is
      // authoritative; only fall back to the boot MODEL when the engine didn't set one. In pinned
      // mode keep the prior behavior (MODEL overrides — fixes the oracle stale-seed-model case).
      e.model = AUTO_MODE ? (e.model || MODEL || '') : (MODEL || e.model);
      // Capture the routed model + effort for THIS turn's cost row and the chat-message badge
      // (the message is committed at turn_result, after these llm_call events fire).
      if (e.model) s.lastModel = e.model;
      if (e.effort) s.lastEffort = e.effort;
      // Sandbox region — engine doesn't know this; only env does.
      if (AGENT_REGION && !e.agentRegion) e.agentRegion = AGENT_REGION;
      analytics.appendLlmCallEvent(s.runId, e);
    } else if (ev.type === 'turn_result') {
      lastTurnAt = Date.now();
      if (s.cancelRequested || ev.subtype === 'interrupt') { log({ event: 'cancelled', thread: tid, ...ch }); s.cancelRequested = false; }
      const turnCost = ev.costUsd || 0;
      // Reliability/quality telemetry (M3/M6/M7/M8/M9) rides the turn_result activity line so the
      // live feed + any consumer can compute tool-success, context-utilization, cache-hit, and
      // latency percentiles. Fields are undefined on engines that don't emit them yet → omitted.
      const metrics: Record<string, number> = {};
      if (ev.latencyMs !== undefined) metrics.latency_ms = ev.latencyMs;
      if (ev.ttftMs !== undefined) metrics.ttft_ms = ev.ttftMs;
      if (ev.apiCalls !== undefined) metrics.api_calls = ev.apiCalls;
      if (ev.toolCalls !== undefined) metrics.tool_calls = ev.toolCalls;
      if (ev.toolErrors !== undefined) metrics.tool_errors = ev.toolErrors;
      if (ev.contextTokens !== undefined) metrics.context_tokens = ev.contextTokens;
      if (ev.contextPct !== undefined) metrics.context_pct = ev.contextPct;
      if (ev.cacheHitRate !== undefined) metrics.cache_hit_rate = ev.cacheHitRate;
      // D-HEAL-14 recovery telemetry — make the otherwise-silent self-healing visible per turn.
      if (ev.retries) metrics.retries = ev.retries;
      if (ev.truncations) metrics.truncations = ev.truncations;
      // Streaming smoothness telemetry (Phase 0 of REPLY-FEEL instrumentation). Per-turn aggregates
       // from streamReplyTurn's coalescer-side gap histogram. Undefined for tool-only turns → omitted.
      if (ev.deltaGapP50Ms !== undefined) metrics.delta_gap_p50_ms = ev.deltaGapP50Ms;
      if (ev.deltaGapP95Ms !== undefined) metrics.delta_gap_p95_ms = ev.deltaGapP95Ms;
      if (ev.deltaGapP99Ms !== undefined) metrics.delta_gap_p99_ms = ev.deltaGapP99Ms;
      if (ev.charsPerSec !== undefined) metrics.chars_per_sec = ev.charsPerSec;
      // F3: turn_class lets cost dashboards split self-start spend from human-triggered work.
      // Undefined defaults to 'agent' (a peer-triggered turn) so older sessions stay categorized
      // even if the dispatch site somehow missed the assignment. P5 measurement layer.
      const turnClass = s.turnClass ?? 'agent';
      log({ event: 'turn_result', thread: tid, run: s.runId, trace: s.traceId, subtype: ev.subtype, cost_usd: turnCost, session_cost_usd: ev.sessionCostUsd ?? null, turn_class: turnClass, ...metrics, ...(ev.error ? { error: String(ev.error).slice(0, 500) } : {}), ...ch });
      // WS3 step 1 — emit the structured cost.recorded event to the workspaces-api
      // cost module (NATS-only ingest per locked decision §215). Emit only when the
      // turn actually consumed the model — `usage` present (the completed-inference
      // signal across engines) OR real spend — so cancel/empty turns don't write
      // zero-token rows. Soft-fail: a publish drop must not break the agent turn
      // loop; the gateway reconciles from worker.log on reconnect (spec §8).
      if (ev.usage || turnCost > 0) {
        try {
          // TOOL-ECONOMICS Phase 0: thread analytics-v1 fields from the engine's turn_result
          // event (ev.*) + worker session (s.*) + module scope (AGENT_KIND read inside emit).
          // Each field is undefined when the engine doesn't emit it; the wire schema accepts
          // optional + the DB stores NULL. No new computation on the hot path — every field
          // below is ALREADY in scope as part of the turn_result handler.
          emitCostEvent({
            tid,
            costUsd: turnCost,
            usage: ev.usage,
            // 🧭 AUTO MODEL ROUTING — attribute this turn's spend to the model it actually ran on.
            model: s.lastModel,
            // Identity + join key
            runId: s.runId,
            // next-UX P2 (goal spine) — attribute this turn's spend to the goal it served.
            goalId: s.currentGoalId,
            // Cache + perf (already computed/yielded by engine)
            cacheHitRate: ev.cacheHitRate,
            latencyMs: ev.latencyMs,
            ttftMs: ev.ttftMs,
            // Bytes decomposition — populated by claude.engine.ts iter===0 capture (Task 15)
            bytesCatalog: ev.bytesCatalog,
            bytesHistory: ev.bytesHistory,
            bytesSystem: ev.bytesSystem,
            bytesTurn: ev.bytesTurn,
            // Turn-level rollups (ev.toolCalls / ev.apiCalls / etc. already yielded)
            toolCallsCount: ev.toolCalls,
            llmCallsCount: ev.apiCalls,
            apiCallsCount: ev.apiCalls,
            toolErrorsCount: ev.toolErrors,
            retriesCount: ev.retries,
            iterCount: ev.iterCount,
            // Context economics (ev.contextPct already yielded as assemblyContextPct)
            ceremonyRatio: ev.ceremonyRatio,
            assemblyContextPct: ev.contextPct,
            promptSha: ev.promptSha,
            toolsCatalogSha: ev.toolsCatalogSha,
            // agentRole is undefined for now (persona-derived; populated in Phase 3)
            // agentKind read inside emitCostEvent from module-scope AGENT_KIND
            // Health signals (only available when engine emits them)
            turnInterrupted: s.cancelRequested || ev.subtype === 'interrupt',
            historyRepairedCount: ev.historyRepairedCount,
            budgetNoteEmitted: ev.budgetNoteEmitted,
            // ── Phase 3.5 LEARNING extensions ────────────────────────────────
            // Map engine subtype → run_outcome enum. ev.subtype values per the
            // engine event types: 'success' | 'error' | 'interrupt' | 'max_tokens'
            // | 'refusal' | 'pause_turn' | 'max_turns'.
            runOutcome:
              ev.subtype === 'success' ? 'success' :
              ev.subtype === 'error' ? 'failed' :
              ev.subtype === 'interrupt' ? 'interrupted' :
              ev.subtype === 'max_turns' ? 'tool_loop_max' :
              ev.subtype === 'max_tokens' || ev.subtype === 'refusal' || ev.subtype === 'pause_turn' ? 'partial' :
              undefined,
            // Persona version from the agent's loaded persona JSONB (in-scope at
            // module level via `persona` — set at boot + on every reload).
            // When persona is missing or has no version, pass undefined — DB stores
            // NULL and the backoffice persona-regression view skips this row.
            personaVersion: typeof (persona as { persona_version?: number })?.persona_version === 'number'
              ? (persona as { persona_version: number }).persona_version
              : undefined,
            // ── INTERACTION-TRACE Phase 1 — the saga span spine ──────────────────
            // Captured at dispatch (sess.*). traceId = the saga key; parentRunId = the
            // turn that caused this one; triggeredByMessageIds = the inbound set consumed.
            traceId: s.traceId,
            parentRunId: s.parentRunId,
            triggeredByMessageIds: s.triggeredByMessageIds,
          });
        } catch (e) { log({ event: 'cost_emit_failed', error: String(e?.message || e), ...ch }); }
      }

      // TOOL-ECONOMICS Phase 3 — flush the analytics buffer for this turn fire-and-forget.
      // Module is no-op when EMIT_ANALYTICS=off, when WORKSPACES_API_URL is missing, or when
      // the token supplier returns null. Empty buffers (turns that emitted nothing) silently skip.
      try {
        analytics.flushTurn(s.runId, {
          turnStartedAt: s.turnStartedAtIso ?? new Date().toISOString(),
          turnEndedAt: new Date().toISOString(),
          turnLatencyMs: ev.latencyMs ?? 0,
          turnTtftMs: ev.ttftMs,
          turnInterrupted: s.cancelRequested || ev.subtype === 'interrupt',
          toolCallsCount: ev.toolCalls ?? 0,
          llmCallsCount: ev.apiCalls ?? 0,
          apiCallsCount: ev.apiCalls ?? 0,
          toolErrorsCount: ev.toolErrors,
          retriesCount: ev.retries,
          iterCount: ev.iterCount,
          assemblyContextPct: ev.contextPct,
          ceremonyRatio: ev.ceremonyRatio,
          bytesCatalogFirst: ev.bytesCatalog,
          bytesHistoryFirst: ev.bytesHistory,
          bytesSystemFirst: ev.bytesSystem,
          bytesTurnFirst: ev.bytesTurn,
          historyRepaired: ev.historyRepairedCount !== undefined
            ? { repaired: ev.historyRepairedCount > 0, dropped: 0, reconciled: 0 }
            : undefined,
          budgetNoteEmitted: ev.budgetNoteEmitted,
          tokenSupplier: () => getAgentToken(),
        });
      } catch (e) { log({ event: 'analytics_flush_failed', error: String(e?.message || e), ...ch }); }

      saveHist(tid, s.getHistory?.()); // gemini: snapshot the transcript so the next session resumes (no-op for id-resume engines)
      // Resume failed (stale session id, e.g. container recreated). Clear the bad id AND tear down the session so
      // the next message rebuilds fresh (loadSid now misses → new session). Without dispose the broken engine
      // session would be reused and keep erroring. Engines may also self-heal internally (codex retries fresh).
      if (s.resumeId && !s.gotInit && /error/i.test(ev.subtype || '')) { clearSid(tid); log({ event: 'resume_failed', thread: tid, ...ch }); try { s.dispose?.(); } catch { /* */ } }
      // D-RFS-2 reply-as-text — post the model's text block as a ChannelMessage on the active
      // channel. Gates:
      //   - subtype must be 'success' (don't commit a partial on error/interrupt — operator
      //     already sees the streamed partial in the live Turn; we don't promote it to a record).
      //   - !sentToCurrentChannel (per-channel: a send_message that targeted THIS channel already
      //     committed via mcp-agent-server; ours would double-post. A send_message to a DIFFERENT
      //     channel doesn't block — that's the legitimate cross-channel routing case).
      //   - channelId pinned (system-self / DM-without-channel turns don't route here).
      //   - replyText non-empty.
      // Soft-fail: a publish drop must not break the turn loop. The live-streamed text remains
      // visible to the operator in the live Turn; only the durable commit is missed.
      // D-RFS-2 diagnostic — observable from worker.log to verify the gate evaluation per turn.
      // Remove after live verify locks the dedup contract.
      // A silence DECISION must produce zero channel output. The model marks a non-reply with a
      // visible aside (`*(silence…)*`, `Silence — …`, bare `...`); isNoReply recognizes those + any
      // empty/whitespace turn so the gate suppresses them (INCIDENT-2026-06-01-silence-decision-leaks).
      const noReply = isNoReply(s.replyText);
      log({ event: 'reply_post_gate', thread: tid, run: s.runId, trace: s.traceId,
        subtype: ev.subtype, sentToCurrentChannel: s.sentToCurrentChannel, sentThisTurn: s.sentThisTurn,
        channelId: s.channelId ?? null, replyLen: (s.replyText ?? '').length, noReply, ...ch });
      // Capture the length now — the `.then` for reply_posted resolves AFTER s.replyText is reset
      // to '' below (line ~773), so reading s.replyText.length inside the closure logs 0 (smoke
      // test 2026-05-28). Snapshot synchronously to log the real value.
      const replyLenSnapshot = s.replyText.length;
      if (ev.subtype === 'success' && !s.sentToCurrentChannel && s.channelId && !noReply) {
        // s.channelId is the BARE channel id (e.g. 'grp.X'), with an optional ':t:<root>' thread
        // suffix appended by the scope_handoff branch above. The bridge channel-relay subscribes to
        // `t.*.agents.inbox.channel.>` (NatsAgentMessagingGateway.startChannelRelay) and strips a
        // 'channel.' prefix to recover the channel id — so the inbox `to` MUST be prefixed for the
        // relay to persist it. Same convention as setPreviewPublisher (see above ~:468) and what
        // mcp-agent-server's send_message receives. WITHOUT the prefix the message flowed through
        // the live activity stream (operator saw the typewriter) but never reached the relay → no
        // durable ChannelMessage → vanished on hard refresh. Fixed 2026-05-28 post-live-verify.
        const parts = s.channelId.split(':t:');
        const bareChannel = parts[0]; const threadRoot = parts[1];
        const toChannel = bareChannel.startsWith('channel.') ? bareChannel : `channel.${bareChannel}`;
        publishInbox(
          { js, enc: (str) => sc.encode(str), workspaceId: WORKSPACE_ID!, senderId: AGENT_ID!, ensureStream: async () => {} },
          toChannel,
          stripEmDashes(s.replyText), // strip the AI-tell em-dash from the posted record (the live stream still flickered it; this is the durable copy)
          {
            ...(threadRoot ? { thread: threadRoot } : {}),
            ...(s.runId ? { runId: s.runId } : {}),
            ...(s.traceId ? { traceId: s.traceId } : {}),
            // NDB-2 — the direct text reply rides the turn's goal forward (cross-hop, like traceId).
            ...(s.currentGoalId ? { currentGoalId: s.currentGoalId } : {}),
            // 🧭 AUTO MODEL ROUTING — stamp the model + effort this reply was produced with so the
            // chat history shows which model wrote it (the relay carries it onto the ChatMessage).
            ...(s.lastModel ? { model: s.lastModel } : {}),
            ...(s.lastEffort ? { effort: s.lastEffort } : {}),
          },
        ).then((env) => log({ event: 'reply_posted', thread: tid, run: s.runId, trace: s.traceId, messageId: env.id, toChannel, len: replyLenSnapshot, ...ch }))
         .catch((e) => log({ event: 'reply_post_failed', error: String(e?.message || e), run: s.runId, ...ch }));
      }
      // The turn terminally FAILED (engine recovery exhausted) and the agent never sent a message → leave a
      // durable, visible failure marker so the channel reflects reality and the operator's "working…" clears.
      // This fires EVEN when partial text streamed live: the stream is ephemeral, so suppressing the marker on
      // non-empty replyText (the prior `!s.replyText.trim()` guard) silently lost the turn on refresh
      // (INCIDENT 2026-06-05). We post the error marker, never the uncommitted partial — promoting an
      // incomplete reply to a record would persist a half-answer as if the agent meant it.
      if (ev.subtype === 'error' && !s.sentThisTurn) postErrorToChat(s, ev.error).catch(() => {});
      // Engine-error single sink — every engine (claude/oracle/codex/gemini/openai) yields
      // subtype:'error' here on a failed turn, so this one captureException covers all 5.
      // Fingerprint groups identical provider failures (LLM 5xx storms collapse to one issue
      // per (engine, error-prefix)). Trim to first 80 chars so noisy stack-line variance doesn't
      // shatter the group.
      if (ev.subtype === 'error' && ev.error) {
        try {
          Sentry.captureException(new Error(String(ev.error)), {
            tags: { layer: 'engine', engine: ENGINE_NAME, thread: tid, run: s.runId ?? 'unknown' },
            contexts: { turn: { runId: s.runId, traceId: s.traceId, channelId: s.channelId, kind: s.kind } },
            fingerprint: ['engine-error', ENGINE_NAME, String(ev.error).slice(0, 80)],
          });
        } catch { /* */ }
      }
      s.sentThisTurn = false; // reset for the next turn on this session
      s.sentToCurrentChannel = false; // D-RFS-2: reset the per-channel send_message marker
      s.replyText = ''; // D-RFS-2: reset the per-turn text-reply accumulator
      // D-NLD-2: persist + ack the bucket for THIS turn. FIFO matches enqueue order (per-session
      // turns serialize through the engine queue). Cancel/interrupt/max_turns/refusal still ack —
      // the message WAS delivered; we just didn't produce the reply we'd planned. Only crashes
      // (session_error path below) leave the bucket unacked → JetStream redelivers in ack_wait.
      const bucket = s.pendingAck.shift() ?? [];
      for (const e of bucket) {
        try { inflight.delete(e.id); persistSeen(e.id); e.m.ack(); }
        catch (err) { log({ event: 'ack_failed', thread: tid, id: e.id, error: String(err?.message || err), ...ch }); }
      }
      // R3 — retire this turn's run context (FIFO-aligned with pendingAck.shift above). The next
      // queued turn on this thread becomes the in-flight head asTools reads. Fires for EVERY turn
      // (incl. self-checks, which never push a pendingAck bucket) — one turn_result per engine turn.
      completeCurrentRun(tid);
    }
  }

  function makeSession(tid) {
    const resumeId = loadSid(tid);
    // Claude/Codex have native file/shell via the in-process ToolRegistry (Read, Write, Edit,
    // Bash, ...) — loading WORKSPACE_MCP on top would duplicate those tools as
    // `mcp__filesystem__*`/`mcp__shell__*` aliases (collision-safe via mcp/asTools.ts but wasteful
    // of eager schemas + cache prefix). Engines without an in-process equivalent still get it.
    const hasNativeFileShell = ENGINE_NAME === 'claude' || ENGINE_NAME === 'codex';
    const mcpServers = [SQUAD_MCP, SKILLS_MCP, SENTRY_MCP, ...(hasNativeFileShell ? [] : WORKSPACE_MCP)].filter(Boolean);
    // Native provider server tools for the fleet — without them agents fumble web research (model
    // reaches for an unwired server tool, fails, falls back to Bash+curl: no citations, wasted call).
    // claude → web_search + web_fetch; gemini → google_search grounding + code_execution. Both
    // consume the serverTools flag. openai/codex reach their hosted tools only via the Responses API
    // (not Chat Completions) — see docs/specs/AGENT-RUNTIME/WS-OPENAI-RESPONSES-MIGRATION.md — and
    // their OpenSessionOpts doesn't declare serverTools, so we only pass it for the engines that do.
    // Compat-endpoint detection — when ANTHROPIC_BASE_URL is set and points away from
    // api.anthropic.com (e.g. DeepSeek's https://api.deepseek.com/anthropic), the
    // server-tool variants (web_fetch_20260309 / web_search_20260209) get rejected by
    // the compat endpoint's strict tool-type discriminator (live-verified 2026-05-31
    // against DeepSeek). Mirrors the oracle-tier check in oraclePrep.ts for specialists bound
    // through a workspace connector with baseURL override.
    const fleetBaseURLOverride = process.env.ANTHROPIC_BASE_URL || '';
    const isCompatEndpoint = !!fleetBaseURLOverride && !/api\.anthropic\.com/i.test(fleetBaseURLOverride);
    const wantsServerTools = (ENGINE_NAME === 'claude' || ENGINE_NAME === 'gemini') && !isCompatEndpoint;
    const baseOpts = {
      threadId: tid, systemPrompt: SYSTEM_PROMPT, systemBase: SYSTEM_BASE, model: MODEL, mcp: mcpServers,
      resumeId, history: loadHist(tid), maxTurns: MAX_TURNS,
      // Propagate baseURL for specialist sessions so claude.engine routes to the compat endpoint.
      // Oracle's oracleAugmentOpts handles the same for oracle-tier sessions further down.
      ...(fleetBaseURLOverride && AGENT_KIND !== 'oracle' ? { baseURL: fleetBaseURLOverride } : {}),
      ...(wantsServerTools ? { serverTools: true } : {}),
      // 🧭 AUTO MODEL ROUTING — engine scales model + effort per turn (claude/openaiCompat/gemini
      // honor it; external ignores it). Spread so engines whose opts predate `auto` don't type-error.
      ...(AUTO_MODE ? { auto: true, routingMode: ROUTING_MODE } : {}),
    };
    // For oracle tier (kind=oracle), augment with tier='oracle' + resolved model/apiKey/baseURL
    // from NOMIK_ORACLE_{ENGINE-or-PROVIDER}_*. Throws if the required key is missing so a
    // misconfigured deploy fails loud at first turn. The prompt prepend already happened in
    // persona.renderSharedBase('oracle') — opts arrive augmented.
    const openOpts = AGENT_KIND === 'oracle' ? oracleAugmentOpts(baseOpts) : baseOpts;
    const es = engine.openSession(openOpts);
    const s = {
      tid, es, resumeId, gotInit: false, cancelRequested: false,
      replyTo: null, replyThread: undefined, sentThisTurn: false, // who to reply to + did we already speak this turn (ANY send_message; used by error-handling)
      sentToCurrentChannel: false, // D-RFS-2: did a send_message TARGET s.channelId specifically? Distinct from sentThisTurn — a cross-channel send_message must NOT suppress the text reply for the CURRENT channel.
      runId: undefined as string | undefined, // this turn's runId (minted at dispatch; AGENT-TURN-AND-ORDERING.md §4)
      deltaSeq: 0, // D-RFS-1: per-turn assistant_delta sequence (reset at dispatch) — guards NATS at-least-once reordering
      replyText: '', // D-RFS-2: accumulated text-block content for THIS turn (reset at dispatch). Posted to s.channelId as a ChannelMessage at turn_result IFF no SAME-CHANNEL send_message fired (sentToCurrentChannel) — backward compat for legacy persona that still calls send_message for the current channel.
      // 🧭 AUTO MODEL ROUTING — the model + effort THIS turn ran on (captured from the turn's
      // llm_call events). Used for the cost row's model and the committed message's model badge.
      lastModel: undefined as string | undefined,
      lastEffort: undefined as string | undefined,
      traceId: undefined as string | undefined, // Q4 cross-hop traceId (propagated from inbound or minted)
      // INTERACTION-TRACE Phase 1 — the saga span spine, captured at dispatch + emitted on the
      // cost row. parentRunId = the runId of the turn that caused THIS one (delegation/mention,
      // from the inbound envelope); triggeredByMessageIds = the coalesced inbound message ids this
      // turn consumed. Both reset per turn at dispatch; undefined/empty = a root turn (human/self).
      parentRunId: undefined as string | undefined,
      triggeredByMessageIds: [] as string[],
      // next-UX P2 NDB-2 — the goal this turn serves (from the inbound envelope's currentGoalId;
      // latest-wins like channelId). Propagated on the direct text-reply path so a delegation
      // chain keeps attributing work to the originating goal. Undefined = goal-unattributed turn.
      currentGoalId: undefined as string | undefined,
      // D-ACT-CHANNEL-SCOPE — channel id of the current turn, set on inbox dispatch from the
      // gateway-stamped inbox payload. Echoed on every activity event of this turn so per-agent
      // activity WS consumers can filter by channel server-side.
      channelId: undefined as string | undefined,
      // D-ACT-ADMIN-TURN — turn classification: 'admin' for system-sender inboxes (board /
      // approval / future system.* notifications) so channel-scoped WS subscribers can drop
      // them. Undefined = ordinary channel/DM turn (default).
      kind: undefined as 'admin' | undefined,
      // D-NLD-2 — FIFO queue of message-bucket per enqueued-but-not-yet-completed turn. Pushed at
      // dispatch (one bucket = the coalesced set for that turn); shifted on turn_result (ack each
      // + persist to durableSeen). On session_error: clear inflight only (no ack → redelivery).
      pendingAck: [] as Array<Array<{ id: string; m: JsMsg }>>,
      get busy() { return es.busy; },
      get lastUsed() { return es.lastUsed; },
      enqueue(turn) { es.enqueue(turn); },
      interrupt() { return es.interrupt?.(); },
      getHistory() { return es.getHistory?.(); }, // gemini: host-kept transcript for resume (undefined for id-resume engines)
      dispose() { return es.dispose?.(); }, // ends the engine loop + closes its MCP client child procs (gemini/codex)
    };
    let crashed = false;
    // Per-session parent span (agent-runtime/AGENT-RUNTIME spec §SENTRY-INTEGRATION.md D-SEN-13).
    // OTel GenAI semconv: `gen_ai.invoke_agent` is the canonical op for a long-lived agent run.
    // Wrap the events() async generator from OUTSIDE because AsyncLocalStorage doesn't propagate
    // across `yield` boundaries (sentry-javascript#10772). setConversationId attaches the
    // thread id to every nested gen_ai.chat / tool.execute span (the AI Agents dashboard groups
    // by it). Running totals accumulate on the session span so Sentry shows lifetime cost.
    let sessionCostTotal = 0;
    let sessionTurnCount = 0;
    let sessionToolCalls = 0;
    (async () => {
      // withIsolationScope per session — keeps tags / conversation id / breadcrumbs scoped
      // to THIS thread. Without it, parallel sessions in the same Node process bleed state
      // through the global scope (forensic-audit finding 🟡-10).
      // FAIL-SAFE: safeWithIsolationScope + safeStartSpan ensure a Sentry SDK fault never
      // halts the session loop. A Sentry throw inside startSpan would otherwise prevent the
      // `for await (const ev of es.events())` below from ever running → agent dies silently.
      await safeWithIsolationScope(async () => {
        await safeStartSpan(
          {
            name: 'agent.session',
            op: 'gen_ai.invoke_agent',
            attributes: {
              'gen_ai.agent.id': AGENT_ID,
              'gen_ai.agent.name': AGENT_ID,
              'gen_ai.conversation.id': tid,
              'agent.thread': tid,
              'agent.engine': ENGINE_NAME,
              'agent.model': MODEL ?? '(engine default)',
              'workspace.id': WORKSPACE_ID,
            },
          },
          async (span) => {
            try { Sentry.setConversationId(tid); } catch { /* */ }
            for await (const ev of es.events()) {
              if (ev.type === 'turn_result') {
                sessionTurnCount++;
                if (typeof ev.costUsd === 'number') sessionCostTotal += ev.costUsd;
                if (typeof ev.toolCalls === 'number') sessionToolCalls += ev.toolCalls;
                span.setAttribute('agent.session.turn_count', sessionTurnCount);
                span.setAttribute('agent.session.cost_usd', sessionCostTotal);
                span.setAttribute('agent.session.tool_calls', sessionToolCalls);
                // SpanStatus: 'error' literal (string) is the canonical v10 API.
                // Hardcoded magic number 2 broke under enum reorders in older SDKs.
                if (ev.subtype === 'error') span.setStatus({ code: SPAN_STATUS_ERROR, message: 'turn_error' });

                // Per-turn telemetry → Sentry.logger.info structured entries. We previously routed
                // these through Sentry.metrics.{count,gauge,distribution} but the v10.53.1 API is
                // marked @experimental in the SDK source and uses a weight-based flush (800KB
                // threshold) that never trips at our metric volume — metrics buffered indefinitely
                // and never shipped. Logs DO ship reliably and are queryable in Sentry's Logs UI
                // by `message:metric.*` + filter by attribute. Trace-connected automatically via
                // the active span (logger auto-attaches trace_id/span_id). Span attributes above
                // give us the trace-explorer view; this gives us the logs explorer + alerts.
                try {
                  const baseAttrs: Record<string, string | number | boolean> = {
                    'metric.type': 'turn',
                    engine: ENGINE_NAME,
                    model: MODEL || '(default)',
                    subtype: ev.subtype || 'success',
                    thread: tid,
                  };
                  if (typeof ev.latencyMs === 'number') baseAttrs.latency_ms = ev.latencyMs;
                  if (typeof ev.ttftMs === 'number') baseAttrs.ttft_ms = ev.ttftMs;
                  if (typeof ev.apiCalls === 'number') baseAttrs.api_calls = ev.apiCalls;
                  if (typeof ev.toolCalls === 'number') baseAttrs.tool_calls = ev.toolCalls;
                  if (typeof ev.toolErrors === 'number') baseAttrs.tool_errors = ev.toolErrors;
                  if (typeof ev.cacheHitRate === 'number') baseAttrs.cache_hit_rate = ev.cacheHitRate;
                  if (typeof ev.contextPct === 'number') baseAttrs.context_pct = ev.contextPct;
                  if (typeof ev.costUsd === 'number') baseAttrs.cost_usd = ev.costUsd;
                  if (ev.usage) {
                    const { tokensIn, tokensOut, tokensCacheRead, tokensCacheWrite } = extractUsageTokens(ev.usage);
                    baseAttrs.tokens_in = tokensIn;
                    baseAttrs.tokens_out = tokensOut;
                    baseAttrs.tokens_cache_read = tokensCacheRead;
                    baseAttrs.tokens_cache_write = tokensCacheWrite;
                  }
                  Sentry.logger.info('metric.turn', baseAttrs);
                } catch { /* */ }
              }
              onEngineEvent(tid, s, ev);
            }
          },
        );
      });
    })()
      .catch((e) => {
        // The events() generator THREW (e.g. the engine couldn't even start a turn — bad API key, depleted
        // credits surfacing at chat-create, an MCP transport drop). This bypasses turn_result, so surface it
        // in the chat HERE too, or the conversation goes silent and "working…" never clears.
        crashed = true;
        const err = String(e?.message || e);
        log({ event: 'session_error', thread: tid, error: err, ...(s.channelId ? { channel: s.channelId } : {}) });
        try {
          Sentry.captureException(e, {
            tags: { layer: 'session', engine: ENGINE_NAME, thread: tid },
            contexts: { session: { channelId: s.channelId, runId: s.runId, traceId: s.traceId } },
            fingerprint: ['session-crash', ENGINE_NAME, err.slice(0, 80)],
          });
        } catch { /* */ }
        // D-NLD-2 crash path: clear inflight for all pending buckets but DO NOT ack — JetStream's
        // ack_wait (5 min) will redeliver after timeout and the next worker process (or a fresh
        // session here) will reprocess. durableSeen still skips fully-completed prior turns.
        for (const bucket of s.pendingAck) for (const e2 of bucket) inflight.delete(e2.id);
        s.pendingAck = [];
        if (!s.sentThisTurn) postErrorToChat(s, err).catch(() => {});
      })
      .finally(() => {
        // R3 — the engine session is being torn down; any turns still queued never produced a
        // turn_result, so their run contexts are stale. Drop them so a recreated session for this
        // thread starts clean (its re-enqueued pendings carry no waker assertion → fail-closed).
        clearCurrentRuns(tid);
        // The engine session ended — a cost cap, an error, an interrupt, or dispose. Close its MCP clients
        // (no-op for claude), drop it so the NEXT message rebuilds + RESUMES (loadSid/transcript restores
        // context; counters reset). Re-enqueue queued turns on a CLEAN end (none lost) — but NOT after a crash:
        // re-enqueueing into a session that just failed to start would rebuild→crash in a tight loop (and the
        // spawn storm itself causes cascading MCP "Connection closed"). On crash we've told the operator; drop.
        try { es.dispose?.(); } catch { /* */ }
        if (sessions.get(tid) === s) sessions.delete(tid);
        const pending = es.drainPending?.() ?? [];
        if (pending.length && !crashed) {
          const ns = makeSession(tid);
          for (const t of pending) {
            // R3 — keep the runContext FIFO 1:1 with engine turns. A re-enqueued turn still
            // produces a turn_result (→ completeCurrentRun); without a matching head, that
            // completeCurrentRun would retire a turn dispatched on this thread AFTER the teardown,
            // stealing its acting principal. So push a context-less run per re-enqueued turn (its
            // original waker assertion died with the torn-down session → personal bindings
            // fail-closed, the safe direction).
            pushCurrentRun(tid, randomUUID());
            ns.enqueue(t);
          }
        }
        else if (pending.length) log({ event: 'pending_dropped_after_crash', thread: tid, count: pending.length });
      });
    sessions.set(tid, s);
    if (sessions.size > MAX_SESSIONS) {
      const idle = [...sessions.values()].filter((x) => !x.busy).sort((a, b) => a.lastUsed - b.lastUsed);
      while (sessions.size > MAX_SESSIONS && idle.length) { const e = idle.shift(); try { e.interrupt?.(); e.dispose?.(); } catch { /* */ } sessions.delete(e.tid); log({ event: 'session_evicted', thread: e.tid }); }
    }
    return s;
  }
  const sessionFor = (tid) => sessions.get(tid) ?? makeSession(tid);

  // AGENT-RUNTIME-IMAGE-VERSIONING.md §5 — emit runtime_identity before any
  // session activity so runtime-api can equality-assert the in-container env
  // vs the host-side OCI labels (Invariant 2 + §6.2). The three env vars are
  // baked at image build time (Dockerfile vehicle 2); a build-arg-sentinel
  // value (0.0.0 / unknown / epoch) signals a broken build pipeline and is
  // reported as-is for runtime-api to flag. `sandboxId` lets the host-side
  // mismatch handler look up the EXACT sandbox row instead of "most recent
  // for agent" — correct under concurrent sandboxes for the same agent.
  const RUNTIME_SEMVER = process.env.AGENT_RUNTIME_SEMVER || '0.0.0';
  const RUNTIME_GIT_SHA = process.env.AGENT_RUNTIME_GIT_SHA || 'unknown';
  const RUNTIME_BUILT_AT = process.env.AGENT_RUNTIME_BUILT_AT || '1970-01-01T00:00:00Z';
  const RUNTIME_SANDBOX_ID = process.env.SANDBOX_ID || '';
  log({ event: 'runtime_identity', sandboxId: RUNTIME_SANDBOX_ID, semver: RUNTIME_SEMVER, gitSha: RUNTIME_GIT_SHA, builtAt: RUNTIME_BUILT_AT });

  log({ event: 'worker_start', engine: engine.name, model: MODEL || '(engine default)', threadRate: THREAD_RATE, windowMs: THREAD_WINDOW_MS, maxSessions: MAX_SESSIONS, maxTurns: MAX_TURNS, standby: STANDBY_ENABLED, standbyIdleMs: STANDBY_ENABLED ? STANDBY_IDLE_MS : 0 });

  // Boot signal — structured log entry (NOT a metric; the v10.53.1 Sentry.metrics.* API is
  // @experimental and never ships — see SENTRY-INTEGRATION.md v0.4 §28). Queryable in Sentry's
  // Logs explorer by `message:metric.worker.boot`. Carries engine + model + build identity.
  try {
    Sentry.logger.info('metric.worker.boot', {
      'metric.type': 'count',
      engine: engine.name,
      model: MODEL || '(engine default)',
      runtime_semver: RUNTIME_SEMVER,
      runtime_git_sha: RUNTIME_GIT_SHA,
    });
  } catch { /* */ }

  // Sentry cron heartbeat (frozen-agent detector — D-SEN-14). One Sentry monitor per agent;
  // misses surface as alerts in the operator's Sentry Crons view.
  //
  // OFF by default: a per-agent 60s "ok" check-in is a CONTINUOUS Sentry connection — for a
  // fleet of N agents that's N envelopes/min forever, the opposite of "touch Sentry only on
  // error/failure". Set SENTRY_CRON_HEARTBEAT=1 to restore frozen-agent alerting in Sentry Crons.
  // (captureCheckIn also no-ops when SENTRY_DSN is unset.) The graceful-shutdown Sentry.flush()
  // below stays UNCONDITIONAL so buffered ERROR events still ship on a quiet SIGTERM.
  //
  // Sentry monitor slug constraints: lowercase, alphanumeric, hyphens, ≤50 chars. AGENT_ID is
  // a UUID with hyphens (36 chars) so the full slug `agent-worker-${uuid}` is 49 chars — borderline.
  // Slugify defensively in case the format changes upstream.
  const heartbeatEnabled = process.env.SENTRY_CRON_HEARTBEAT === '1';
  const slugify = (s: string): string =>
    s.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const MONITOR_SLUG = slugify(`agent-worker-${AGENT_ID}`).slice(0, 50);
  const HEARTBEAT_MS = Number(process.env.SENTRY_HEARTBEAT_MS || 60_000);
  const heartbeatMonitor = {
    schedule: { type: 'interval' as const, value: 1, unit: 'minute' as const },
    checkinMargin: 2,
    maxRuntime: 5,
    timezone: 'UTC',
  };
  // .unref() so the interval never keeps the process alive past shutdown. 60s interval stays
  // well under Sentry's 6/min/monitor rate limit.
  const heartbeat = heartbeatEnabled
    ? setInterval(() => {
        try { Sentry.captureCheckIn({ monitorSlug: MONITOR_SLUG, status: 'ok' }, heartbeatMonitor); }
        catch { /* */ }
      }, HEARTBEAT_MS).unref()
    : undefined;
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    if (heartbeatEnabled) {
      try { Sentry.captureCheckIn({ monitorSlug: MONITOR_SLUG, status: 'ok' }); } catch { /* */ }
    }
    // Flush the logs + events buffer on graceful shutdown. Without this, a quiet SIGTERM loses
    // the last batch of error events. 2s timeout is well under the s6 timeout-kill grace.
    try { Sentry.flush(2000).catch(() => { /* */ }); } catch { /* */ }
  };

  // ── Graceful drain (AGENT-GRACEFUL-LIFECYCLE.md §5) ──────────────────────────────────────────
  // Lameduck: stop pulling new inbox messages (the dispatch loop checks `draining`), let the
  // in-flight execution tree — every concurrent thread session AND its nested sub-agents, covered
  // transitively because a parent stays `busy` until its sub-agent subtree resolves — finish to
  // `turn_result`, which acks its bucket (graduating it to durableSeen). NEVER interrupt: the cancel
  // path can't reach a nested sub-agent and would orphan it (D-DRAIN-13). Then nc.drain() flushes
  // buffered cost.recorded publishes + acks before closing (the durable consumer is NOT deleted —
  // it was pre-created), and we exit 0. Bounded by DRAIN_DEADLINE_MS; an over-deadline turn stays
  // unacked → JetStream redelivers it to the next container (no loss, at worst a redo).
  // R16 follow-up — explicit flush of the persistent LOG_STREAM before exit. write() is
  // async (libuv queues to disk off-thread); without an end(cb) await the final
  // `drained`/`drain_escalate`/`drain_timeout` line could be lost under SIGTERM with
  // stream backpressure. The kernel + 2s Sentry flush usually cover it on a healthy
  // host, but this is defense-in-depth + costs ~1ms in the normal path.
  async function flushLogStream(): Promise<void> {
    const s = LOG_STREAM;
    if (!s) return;
    LOG_STREAM = null; // prevent any concurrent log() from reopening mid-end
    await new Promise<void>((resolve) => { s.end(() => resolve()); });
  }

  async function beginDrain(reason: string): Promise<void> {
    if (drainStarted) { // D-DRAIN-12: a second signal escalates to an immediate best-effort exit
      log({ event: 'drain_escalate', reason });
      try { await nc?.drain?.(); } catch { /* */ }
      try { await flushLogStream(); } catch { /* */ }
      process.exit(0);
    }
    drainStarted = true;
    draining = true;
    const inFlight = [...sessions.values()].filter((s) => s.busy).length;
    const pendingBuckets = [...sessions.values()].reduce((n, s) => n + s.pendingAck.length, 0);
    log({ event: 'draining', reason, inFlight, pendingBuckets });
    stopHeartbeat();
    const deadline = Date.now() + DRAIN_DEADLINE_MS;
    while (Date.now() < deadline) {
      const busy = [...sessions.values()].some((s) => s.busy || s.pendingAck.length > 0);
      if (!busy) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const timedOut = [...sessions.values()].some((s) => s.busy || s.pendingAck.length > 0);
    log({ event: timedOut ? 'drain_timeout' : 'drained', reason });
    // Stop the absorbed-from-daemon timers + remove our AGENT_REGISTRY key proactively. TTL would
    // reap in ≤60s anyway, but explicit delete lets the host roster invalidate caches immediately.
    clearInterval(registryTimer);
    clearInterval(tokenTimer);
    try { await registryKv.delete(REGISTRY_KEY); } catch { /* TTL will reap */ }
    try { await nc?.drain?.(); } catch { /* */ }
    try { await Sentry.flush(2000); } catch { /* */ }
    try { await flushLogStream(); } catch { /* */ }
    process.exit(0);
  }

  // Activation gate (make-before-break, D-DRAIN-15/17): the gated NEW worker starts pulling the
  // shared durable consumer only on `activate`. Reload durableSeen first — the OLD worker just
  // finished writing seen.jsonl during its drain, so the in-memory set loaded at boot is stale.
  function activateNow(reason: string): void {
    if (activated) return; // idempotent
    loadDurableSeen();
    activated = true;
    lastTurnAt = Date.now();
    log({ event: 'activated', reason });
  }

  process.once('SIGTERM', () => { void beginDrain('sigterm'); });
  process.once('SIGINT', () => { void beginDrain('sigint'); });

  // ── D-PERS-4 / D-STBY-2 hot-reload (AGENT-RUNTIME-REFERENCE.md §17.4 + §17.5) ────────────────
  // Subscribe to t.<ws>.agents.persona.updated.<AGENT_ID> (core NATS, fire-and-forget signal from
  // the workspaces-api PATCH endpoint). On each event: re-fetch persona, recompute STANDBY_* + the
  // SYSTEM_PROMPT, and dispose all in-process sessions so the NEXT message on each thread rebuilds
  // with the updated context. In-flight turns finish with their old prompt — the engine session
  // captures systemPrompt at openSession; we don't mutate live sessions.
  // (fetchPersonaFromApi lives at module scope so the boot-fetch path uses the same retry impl.)
  async function reloadPersona(reason: string): Promise<void> {
    const fresh = await fetchPersonaFromApi();
    if (!fresh) { log({ event: 'persona_reload_skipped', reason: 'fetch-failed', trigger: reason }); return; }
    // `persona` is typed via loadPersona's return (the JSONB is free-shape); assignment is safe.
    persona = fresh;
    try { writeFileSync(`${MEM}/persona.json`, JSON.stringify(fresh, null, 2)); } catch { /* read-only MEM in tests */ }
    recomputeStandbyFromPersona();
    SYSTEM_PROMPT = renderAgentContext({ agentId: AGENT_ID, persona, prefs: operatorPrefs, agentKind: AGENT_KIND });
    // If the new persona says never-sleep, wake the agent immediately so the toggle is "live."
    if (!STANDBY_ENABLED && dormant) { dormant = false; writeStandbyMarker(false); lastTurnAt = Date.now(); }
    // Dispose all sessions so the next turn rebuilds with the new SYSTEM_PROMPT. In-flight turns
    // complete on their old prompt; the makeSession `.finally` re-enqueues pending turns into a
    // fresh session, so no inbox messages are lost.
    for (const s of [...sessions.values()]) { try { s.interrupt?.(); s.dispose?.(); } catch { /* */ } }
    sessions.clear();
    log({ event: 'persona_reload', trigger: reason, standby: STANDBY_ENABLED, standbyIdleMs: STANDBY_ENABLED ? STANDBY_IDLE_MS : 0 });
  }
  (async () => {
    try {
      for await (const _m of nc.subscribe(`t.${WORKSPACE_ID}.agents.persona.updated.${AGENT_ID}`)) {
        // D-OBS-21 — continue any trace propagated on the persona-update envelope.
        await withNatsTrace(_m, 'nats.handle.persona.updated', () =>
          reloadPersona('nats').catch((e) => log({ event: 'persona_reload_error', error: String(e?.message || e) })),
        );
      }
    } catch (e) { log({ event: 'persona_subscribe_error', error: String((e as Error)?.message || e) }); }
  })();

  // Control plane (core NATS, concurrent with the dispatch loop): cancel ALL busy sessions; adjust the
  // per-thread rate live; un-pause throttled threads.
  for (const subject of [`t.${WORKSPACE_ID}.agents.control.${AGENT_ID}`, `t.${WORKSPACE_ID}.agents.control.all`]) {
    (async () => {
      for await (const m of nc.subscribe(subject)) {
        // D-OBS-21 — continue any trace propagated on the control envelope.
        // Body extracted to an async callback; `continue` flow becomes `return`
        // inside the callback (function boundary — semantics preserved per iter).
        await withNatsTrace(m, 'nats.handle.control', async () => {
          let ctl; try { ctl = JSON.parse(sc.decode(m.data)); } catch { return; }
          if (ctl.action === 'set_thread_budget') {
            const n = Math.floor(Number(ctl.value));
            if (Number.isFinite(n) && n > 0) { THREAD_RATE = n; log({ event: 'thread_budget_set', from: ctl.from, limit: THREAD_RATE }); }
            return;
          }
          if (ctl.action === 'resume') { for (const k of Object.keys(threadHits)) threadHits[k] = []; log({ event: 'resumed', from: ctl.from }); return; }
          // Graceful lifecycle (AGENT-GRACEFUL-LIFECYCLE.md): `drain` = finish in-flight then shut down
          // (distinct from `cancel` = abort the turn); `activate` = a gated make-before-break worker
          // starts consuming the shared durable consumer. Neither is rate-capped or standby-gated.
          if (ctl.action === 'drain') { void beginDrain(`control:${ctl.from}`); return; }
          if (ctl.action === 'activate') { activateNow(`control:${ctl.from}`); return; }
          // Wake (S5): an authority/operator rouses this agent (authorized @mention, lead's wake_agent, or
          // operator force). Reset the idle clock so it doesn't immediately re-rest.
          if (ctl.action === 'wake') { if (dormant) { dormant = false; writeStandbyMarker(false); lastTurnAt = Date.now(); log({ event: 'wake', by: ctl.from }); } return; }
          // Forced rest by an authority (e.g. quiet a noisy agent) — bypasses the auto-rest exemption.
          if (ctl.action === 'standby') { if (!dormant) { dormant = true; writeStandbyMarker(true); log({ event: 'standby', reason: 'forced', by: ctl.from }); } return; }
          if (ctl.action !== 'cancel') return;
          let any = false;
          for (const s of sessions.values()) {
            if (s.busy) { s.cancelRequested = true; any = true; try { await s.interrupt(); } catch (e) { log({ event: 'cancel_error', thread: s.tid, error: String(e?.message || e) }); } }
          }
          log({ event: any ? 'cancel_requested' : 'cancel_noop', from: ctl.from, scope: subject.endsWith('.all') ? 'all' : 'agent' });
        });
      }
    })();
  }

  // Readiness (AGENT-GRACEFUL-LIFECYCLE.md §5.2) — signalled HERE, after the control-plane
  // subscription above is established, so "ready" implies "can receive an `activate` control." A
  // gated (make-before-break NEW) worker is READY but won't consume until `activate` — ready ≠
  // consuming. signalReady() notifies s6 (fd 3) + writes the Docker-healthcheck marker; the
  // `worker_ready` activity event is the cross-container gate runtime-api waits on before draining
  // the OLD worker (§8.2). Ordering matters: if we signalled ready before subscribing to control, a
  // fast `activate` (fire-and-forget core NATS, no retention) could arrive before we're listening and
  // be lost → the gated worker would never start consuming.
  signalReady();
  log({ event: 'worker_ready', activated, semver: RUNTIME_SEMVER, gitSha: RUNTIME_GIT_SHA });

  // Dispatch loop: pull the inbox → per-thread dedup/rate-limit/coalesce (drain-to-latest) → enqueue to
  // that thread's session. Ack on enqueue (the board is the source of truth; JetStream redelivery on a
  // crash is bounded). Sessions progress concurrently; turns within a thread serialize via its queue.
  // D-SOP-8 (SO-PRO-7): fire ONE self-check turn on the dedicated __self__ thread. The agent scans the
  // board with its OWN tools (no KV coupling) and picks up owned-incomplete or matching-unclaimed work,
  // or does nothing. kind:'admin' keeps it out of channel UIs; no inbox message → no ack/dedup needed.
  function fireSelfCheck() {
    const tid = '__self__';
    const sess = sessionFor(tid);
    sess.replyTo = 'system.self'; sess.replyThread = undefined; sess.sentThisTurn = false; sess.sentToCurrentChannel = false; sess.channelId = undefined; sess.kind = 'admin';
    // F3 cost telemetry: every self-start turn carries turn_class='self_start' on its
    // turn_result event so the cost ledger can isolate the self-start spend from
    // human-triggered or peer-triggered work (P5 measurement layer).
    sess.turnClass = 'self_start';
    sess.runId = randomUUID();
    sess.turnSeq = (sess.turnSeq ?? -1) + 1;
    sess.turnStartedAtIso = new Date().toISOString();
    sess.deltaSeq = 0; // D-RFS-1: reset the per-turn streaming-delta sequence
    sess.replyText = ''; // D-RFS-2: reset the per-turn text-reply accumulator
    sess.traceId = randomUUID();
    // INTERACTION-TRACE Phase 1 — a self-start turn is unambiguously a ROOT: no trigger message,
    // no causing turn. Reset explicitly so the invariant is local (the __self__ session is
    // dedicated and never handles channel turns, but a future reuse would otherwise leak stale edges).
    sess.parentRunId = undefined;
    sess.triggeredByMessageIds = [];
    pushCurrentRun(tid, sess.runId, sess.traceId, undefined, undefined);
    // TOOL-ECONOMICS Phase 3 — begin accumulating analytics events for this turn.
    analytics.beginTurn({ runId: sess.runId, sessionId: process.env.SESSION_ID || undefined, threadId: tid, turnSeq: sess.turnSeq });
    lastTurnAt = Date.now(); // a turn is starting — resets the idle clock
    log({ event: 'self_check', thread: tid });
    const content =
      `[self-check — no one messaged you; you've been idle] Look for work before you rest:\n` +
      `- board_task_list(owner=self): resume any task you own that is open / in_progress / blocked.\n` +
      `- board_task_list(state="open"): claim an UNCLAIMED task that clearly matches your expertise (board_task_claim), then do it.\n` +
      `If there is genuinely nothing actionable for you, do NOTHING — send no message, make no board change (you'll rest shortly). Never invent busy-work or post to look active.`;
    // A self-check is system-authored, not human intent → never force-push a skill's RULES here
    // (trustedAsk:false downgrades any strong match to discovery). See the channel-turn enqueue below.
    sess.enqueue({ type: 'user', message: { role: 'user', content }, trustedAsk: false });
  }

  // SECURITY — inbox-authority enforcement (anti-impersonation). The inbox is reachable by any
  // workspace peer (an agent must be able to DM here), so a prompt-injected agent could forge a
  // PRIVILEGED envelope — `from: system.*` (admin/board-turn + rate-limit reset), the operator id
  // (wake + rate-exempt + 'human' class), `wakeAuthorized` (rouse a dormant agent), or a typed
  // approval_resolved/expired/user_answer (fake a resolution / inject a forged answer). Only a
  // TRUSTED SERVICE (which holds SERVICE_S2S_PRIVATE_KEY) can mint the bound-claim `authoritySig`;
  // the agent (no private key) cannot. Before the message reaches the dispatch loop we verify: if it
  // ASSERTS authority but the signature is absent/invalid/expired/replayed, we DOWNGRADE it to an
  // untrusted prose message — `from` rewritten so it can't pose as system/operator, and every
  // privileged field stripped — so NO privileged branch (wake, admin-turn classification, rate-limit
  // reset, typed approval/user_answer handling) fires for it. The message still delivers as prose
  // (no crash): a forged privilege grants nothing, a missed producer degrades one flow (not delivery).
  function sanitizeInboxAuthority(msg: any): void {
    if (!msg || typeof msg !== 'object') return;
    if (!assertsInboxAuthority(msg, OPERATOR_PRINCIPAL_ID)) return; // ordinary prose — no signature needed
    if (verifyInboxAuthority(msg, WORKSPACE_ID)) return;            // trusted-service-signed — honor in full
    // Asserts authority but unsigned/forged → strip every privilege, keep as untrusted prose.
    const forgedFrom = typeof msg.from === 'string' ? msg.from : 'unknown';
    log({ event: 'inbox_authority_stripped', from: forgedFrom, to: msg.to, claimedType: msg.type, hadSig: typeof msg.authoritySig === 'string' });
    // Rewrite `from` so it can't match `system.*` or the operator id downstream (rate-exempt, wake,
    // admin classification, turnClass='human' all key off `from`). The `untrusted.` prefix is inert
    // to every privileged check; the original sender is preserved in the log line above.
    msg.from = forgedFrom.startsWith('system.') || forgedFrom === OPERATOR_PRINCIPAL_ID
      ? `untrusted.${forgedFrom}`
      : forgedFrom;
    delete msg.wakeAuthorized;        // no wake-from-standby
    delete msg.type;                  // no typed approval_resolved/expired/user_answer handling
    delete msg.askId; delete msg.value;
    delete msg.approvalId; delete msg.decision; delete msg.resolvedBy;
    delete msg.approvalReason; delete msg.result; delete msg.failureDetail; delete msg.expiredAt;
    delete msg.authoritySig;
  }

  let buffer = [];
  async function refill() {
    const batch = await consumer.fetch({ max_messages: 25, expires: 1000 });
    for await (const m of batch) {
      let msg; try { msg = JSON.parse(sc.decode(m.data)); } catch { m.ack(); continue; }
      sanitizeInboxAuthority(msg); // fail-closed: strip any unverified privilege before dispatch
      const tid = msg.threadId || [msg.from, msg.to].sort().join('.');
      buffer.push({ m, msg, tid });
    }
  }
  while (true) {
    // Lameduck (AGENT-GRACEFUL-LIFECYCLE.md §5): once draining, stop pulling new work. Fast-nak
    // anything buffered-but-unstarted so it redelivers to the next container immediately (no 5-min
    // ack_wait gap); beginDrain awaits the already-enqueued in-flight set. Owning the buffer-nak here
    // (not in beginDrain) keeps all `buffer` mutation in one place — no cross-context race.
    if (draining) {
      if (buffer.length) { for (const b of buffer) { try { b.m.nak(); } catch { /* */ } } buffer = []; }
      await new Promise((r) => setTimeout(r, 100)); continue;
    }
    // §F1 (D1/D2): a paused workspace HOLDS all intake. Pull consumer ⇒ not fetching = messages wait in
    // JetStream (no nak, no redelivery burn); the backlog drains on unpause (staleness-cap collapses
    // stale ones). In-flight turns were interrupted by the `pause` control handler; self-check/self-rest
    // are skipped because we never reach refill(). `draining` wins over `paused` (above) so a drain still
    // shuts a paused worker down cleanly.
    if (paused) { await new Promise((r) => setTimeout(r, 200)); continue; }
    // WS3 cost-cap pause — same intake-hold as killswitch, but auto-expiring: it lapses the instant the
    // cap window's end passes (the loop re-checks every iteration), so the workspace resumes on its own
    // when the window rolls. A stale stamp self-clears here without any control event.
    if (costPausedUntil > Date.now()) { await new Promise((r) => setTimeout(r, 200)); continue; }
    if (costPausedUntil) { costPausedUntil = 0; lastTurnAt = Date.now(); log({ event: 'cost_unpaused', by: 'window_expired' }); }
    // Activation gate (§5.2): a gated make-before-break NEW worker is hot (consumer bound) but does
    // not pull until `activate`, so it never competes with the OLD worker for the shared durable
    // consumer (D-DRAIN-8 exclusive consumption).
    if (!activated) { await new Promise((r) => setTimeout(r, 100)); continue; }
    await refill();
    if (buffer.length === 0) {
      // D-SOP-8 (SO-PRO-7) self-start: before resting, an awake + idle + uncommitted agent fires ONE
      // self-check to look for board work (own incomplete / matching unclaimed). Resting agents skip
      // (cost); capped at one per SELF_START_MIN_GAP_MS. Runs BEFORE the self-rest check so an idle
      // agent gets a chance to pick up work before it goes dormant. See PROTOCOL §13.
      //
      // Gate on STANDBY_ENABLED — semantically self-start is "before you go to sleep, look for work."
      // An agent that NEVER sleeps (alwaysOn / neverSleep / structure role — derivePersonaStandby
      // returns enabled=false) has no "before you sleep" moment, so this loop would fire every
      // SELF_START_MIN_GAP_MS forever. That bled ~$200/month/workspace through Nomik alone (idle
      // self-checks each pulling ~30-60K cached system+tools tokens through Sonnet 4.6 at the
      // 0.1×/1.25× cache rates). alwaysOn agents stay reachable on inbox events; they don't need
      // to autonomously scan the board.
      if (SELF_START_ENABLED && STANDBY_ENABLED && !dormant && !draining && !committed()
          && Date.now() - lastTurnAt >= SELF_START_AFTER_MS
          && Date.now() - lastSelfCheckAt >= SELF_START_MIN_GAP_MS) {
        lastSelfCheckAt = Date.now();
        fireSelfCheck();
      }
      // Self-rest (S2) once idle past the window with no open commitment. Stays connected (heartbeat keeps
      // it reachable); a 'wake' control or an operator message rouses it. Structure roles are exempt.
      if (STANDBY_ENABLED && !dormant && Date.now() - lastTurnAt > STANDBY_IDLE_MS && !committed()) {
        dormant = true; writeStandbyMarker(true); log({ event: 'standby', reason: 'idle' });
      }
      await new Promise((r) => setTimeout(r, 200)); continue;
    }
    const tids = [...new Set(buffer.map((b) => b.tid))];
    for (const tid of tids) {
      const group = buffer.filter((b) => b.tid === tid);
      buffer = buffer.filter((b) => b.tid !== tid);
      // Operator + board/approval (system.*) messages are never rate-capped.
      if (group.some((b) => b.msg.from === OPERATOR_PRINCIPAL_ID || b.msg.from.startsWith('system.'))) threadHits[tid] = [];
      const usable = [];
      for (const b of group) {
        // D-NLD-2: dup-skip if the id is in EITHER set — durableSeen (completed previously, even
        // across restart) OR inflight (enqueued this run, not yet completed). Both mean "don't
        // reprocess." Both are safe to ack on dup (it's a redelivery — the original or current
        // turn owns the work).
        const dup = durableSeen.has(b.msg.id) || inflight.has(b.msg.id);
        if (!b.msg.content || b.msg.from === AGENT_ID || dup) {
          log({ event: 'inbox_skip', from: b.msg.from, thread: tid, reason: b.msg.from === AGENT_ID ? 'self' : dup ? 'dup' : 'empty' });
          b.m.ack();
        } else usable.push(b);
      }
      if (!usable.length) continue;
      // Standby gate (S2): while self-rested, only an operator message rouses me here; other messages are
      // still recorded in the transcript (via the channel relay) but skipped. Authorized @mentions, a lead's
      // wake_agent, or operator force arrive as a 'wake' control (handled in the control plane), which clears
      // `dormant` before the message dispatches.
      if (dormant) {
        // §4 single delivery+wake rule: an operator message OR an authorized sender's
        // DM (wakeAuthorized stamped on the envelope by the gateway/squad-MCP) rouses
        // a self-rested agent. The decision RIDES the message, so there's no race with
        // a separate wake control on a different transport (closes Gap 2).
        const waker = usable.find((b) => b.msg.from === OPERATOR_PRINCIPAL_ID || b.msg.wakeAuthorized === true);
        if (waker) { dormant = false; writeStandbyMarker(false); lastTurnAt = Date.now(); log({ event: 'wake', by: waker.msg.from }); }
        else { for (const b of usable) { log({ event: 'inbox_skip', from: b.msg.from, thread: tid, reason: 'standby' }); b.m.ack(); } continue; }
      }
      const hits = recentHits(tid);
      if (hits.length >= THREAD_RATE) {
        const latestMuted = usable[usable.length - 1].msg;
        log({ event: 'muted', from: latestMuted.from, thread: tid, reason: 'rate', count: hits.length, limit: THREAD_RATE, windowMs: THREAD_WINDOW_MS });
        // D-SOP-5 (SO-ORG-8): degrade VISIBLY, not silently. Tell the sender we're pacing — once per
        // window — instead of dropping their messages without a trace. (operator/system bypass the cap
        // entirely above via threadHits[tid]=[], so they never reach here.)
        if (!throttleNoticeAt[tid] || Date.now() - throttleNoticeAt[tid] > THREAD_WINDOW_MS) {
          throttleNoticeAt[tid] = Date.now();
          postThrottleNotice(latestMuted).catch(() => {});
        }
        for (const b of usable) b.m.ack();
        continue;
      }
      // D-NLD-2: mark these in-flight (NOT durably seen yet). They'll graduate to durableSeen on
       // turn_result, or get cleared on session_error (→ JetStream redelivers + we reprocess).
      for (const b of usable) inflight.add(b.msg.id);
      hits.push(Date.now());
      lastTurnAt = Date.now(); // a real turn is starting — reset the idle clock
      const latest = usable[usable.length - 1].msg;
      const dropped = usable.length - 1;
      // D-NLD-4 (AGENT-NATS-PROTOCOL §14) — staleness cap on return: if the OLDEST message in this
      // thread's batch arrived more than STANDBY_IDLE_MS ago (i.e. we were offline / behind), the
      // backlog is collapsed into ONE catch-up digest user-turn instead of N hour-old replies. The
      // messages still surface (never silently dropped — D-NLD-1's no-loss); the agent decides what
      // still warrants a reply. Within-window batches keep the existing per-thread coalesce.
      const oldestTs = Math.min(...usable.map((b) => new Date(b.msg.timestamp || Date.now()).getTime()));
      const isStale = STANDBY_IDLE_MS > 0 && Date.now() - oldestTs > STANDBY_IDLE_MS;
      // D-ACT-CHANNEL-SCOPE: compute the turn's activity scope ONCE here so `inbox_recv` (the first
      // frame of the turn) and every downstream onEngineEvent emission carry the SAME `channel`
      // value. When the inbox is thread-targeted, the scope is `<channelId>:t:<thread>` — the thread
      // panel's per-agent activity WS exact-matches on this. Stamping inbox_recv with the raw
      // channel id (the prior code path) made the main view's WS receive the first frame, start a
      // LiveRow there, and then never receive the rest (which arrived on the thread scope) — the
      // "Nomik working… hangs in MAIN forever even when posted in a thread" bug.
      const inboundScope = typeof latest.channelId === 'string'
        ? (typeof latest.thread === 'string' && latest.thread ? `${latest.channelId}:t:${latest.thread}` : latest.channelId)
        : undefined;
      log({
        event: 'inbox_recv', from: latest.from, thread: tid, content: latest.content,
        ...(inboundScope ? { channel: inboundScope } : {}),
        // D-ACT-ADMIN-TURN: kind:'admin' for system-sender inboxes — WS channel-filter drops these.
        ...(typeof latest.from === 'string' && latest.from.startsWith('system.') ? { kind: 'admin' } : {}),
        coalesced: usable.length, threadTurn: hits.length, threadMax: THREAD_RATE,
        ...(isStale ? { stale: true, oldestAgeMs: Date.now() - oldestTs } : {}),
      });
      // Phase 15 (AGENT-TOOL-PLANE.md §13) + APPROVAL-FLOW-REDESIGN v0.2 Phase γ — typed inbox
      // variants. When the runtime publishes an envelope with a `type` field (currently
      // `'user_answer'` / `'approval_resolved'` / `'approval_expired'`), format the message as a
      // STRUCTURED block so the model sees the resolution as typed state, not ambient prose —
      // closes the multi-pending-approvals A3 confusion (which approval just resolved?) + the
      // server-execute D-AG-5/D-AP-1 contract (the action ALREADY ran; agent reads result + moves on).
      let lead: string;
      let userContent: string | null = null;
      if (latest.type === 'user_answer' && typeof latest.askId === 'string') {
        const valueJson = (() => {
          try { return JSON.stringify(latest.value); }
          catch { return String(latest.value); }
        })();
        // D-ASK-9 (2026-05-31) — carry channelId + the original question so the model has the
        // routing target and the conversational context for its reply. Without these the model
        // sees a standalone "operator answered X" with no anchor, decides the turn isn't
        // actionable, and stays silent.
        const replyChannel = typeof latest.channelId === 'string' ? latest.channelId : undefined;
        const askQuestion = typeof latest.askQuestion === 'string' ? latest.askQuestion : undefined;
        const headerBits = [`askId=${latest.askId}`];
        if (replyChannel) headerBits.push(`replyChannel=${replyChannel}`);
        lead = `[user_answer ${headerBits.join(' ')} — your prior ask_user resolved; reply in ${replyChannel ?? 'the originating channel'} acknowledging the choice and continuing your work]`;
        const lines = [lead];
        if (askQuestion) lines.push(`your question: ${askQuestion}`);
        lines.push(`operator's answer (value): ${valueJson}`);
        if (latest.content) lines.push('', latest.content);
        userContent = lines.join('\n');
      } else if (latest.type === 'approval_resolved' && typeof latest.approvalId === 'string') {
        // The operator resolved a prior approval_request. The typed envelope carries the decision
        // + the resolver + (for replayable typed actions the platform server-executed on approve,
        // D-AG-5/D-AP-1) the result OR the failureDetail. The agent's correct next move is:
        //   - approve + result        → continue with the next step in its plan (action ALREADY ran;
        //                                do NOT re-perform).
        //   - approve + failureDetail → decide: retry with adjustment, escalate, or surface to user.
        //   - approve + no result     → ad-hoc judgment was approved; agent re-performs (the only
        //                                non-replayable approval kind).
        //   - deny                    → drop the path; do not debate.
        const decision = latest.decision === 'deny' ? 'deny' : 'approve';
        const resolver = latest.resolvedBy ?? 'the operator';
        const headerBits = [`approvalId=${latest.approvalId}`, `decision=${decision}`, `resolvedBy=${resolver}`];
        lead = `[approval_resolved ${headerBits.join(' ')}]`;
        const lines: string[] = [lead];
        if (decision === 'deny') {
          lines.push(`Your request was denied${latest.approvalReason ? `: ${latest.approvalReason}` : '.'}`);
          lines.push('Drop this path; do NOT re-request or debate.');
        } else if (latest.failureDetail) {
          lines.push('The platform approved your request, but the action FAILED during execution:');
          lines.push(latest.failureDetail);
          lines.push('Decide: retry with an adjustment, escalate to a peer/operator, or surface to the user.');
        } else if (latest.result !== undefined) {
          const resultJson = (() => {
            try { return JSON.stringify(latest.result); }
            catch { return String(latest.result); }
          })();
          lines.push('The platform approved your request AND server-executed the action. Result:');
          lines.push(resultJson);
          lines.push('Do NOT re-perform — the action already ran. Continue with the next step.');
        } else {
          // Adhoc — agent re-performs the human-judgment action.
          lines.push('Your request was approved. Carry it out yourself (this is an adhoc / non-replayable action).');
        }
        if (latest.content) {
          lines.push('');
          lines.push(latest.content);
        }
        userContent = lines.join('\n');
      } else if (latest.type === 'approval_expired' && typeof latest.approvalId === 'string') {
        // Expiry-sweeper terminal. The agent re-strategizes within autonomy or surfaces to user.
        const headerBits = [`approvalId=${latest.approvalId}`];
        if (latest.expiredAt) headerBits.push(`expiredAt=${latest.expiredAt}`);
        lead = `[approval_expired ${headerBits.join(' ')}]`;
        const tail = latest.content
          ? `\n\nYour prior approval expired without operator response. Re-strategize within your autonomy or surface to the user.\n\n${latest.content}`
          : '\n\nYour prior approval expired without operator response. Re-strategize within your autonomy or surface to the user.';
        userContent = `${lead}${tail}`;
      } else {
        lead = latest.from.startsWith('system.')
          ? `[board notification from ${latest.from} — act on it (claim/update/work); do NOT reply to the board]`
          : `[from: ${latest.from} — reply in this conversation]`;
      }
      if (userContent === null) {
        if (isStale) {
          const ageMin = Math.round((Date.now() - oldestTs) / 60_000);
          const summary = usable.map((b) => {
            const t = new Date(b.msg.timestamp || Date.now()).toISOString();
            const sender = b.msg.from || 'unknown';
            const preview = String(b.msg.content || '').replace(/\s+/g, ' ').slice(0, 200);
            return `- ${t} from ${sender}: ${preview}`;
          }).join('\n');
          userContent = `${lead}\n[WHILE YOU WERE AWAY — ${usable.length} message(s) over the last ${ageMin} min on this thread. Summarize / decide what still warrants a reply; don't reply to each line by line.]\n\n${summary}`;
        } else {
          const drainNote = dropped > 0
            ? `[${dropped} earlier message(s) in this thread arrived while you were busy — included below; respond to the CURRENT state, don't reply to each]\n`
            : '';
          const bodyParts = usable.map((b, i) => (usable.length > 1 ? `(${i + 1}/${usable.length}) ${b.msg.content}` : b.msg.content));
          userContent = `${lead}\n${drainNote}${bodyParts.join('\n\n')}`;
        }
      }
      // TOOLING fix (replaces the persona's "this morning is today" patch): the agent had NO current
      // date in its context and fabricated dates (e.g. "2025-07-10" for "this morning" — builtins probe
      // T-oracle-logs-an-incident). Inject the real per-turn date so "today"/"this morning"/relative dates
      // resolve correctly WITHOUT a prompt rule. Cache-safe: this is per-turn user content, never the
      // cached system prefix; on transcript replay an old turn keeps the date it actually happened on.
      {
        const _now = new Date();
        // Same TOOLING-over-prompt move for the agent's own model: the persona deleted the static
        // MODEL CATALOG (it went stale and made the agent lie — e.g. "I'm on Anthropic Claude" while
        // the engine ran DeepSeek in T-switches-provider-on-request), but nothing replaced it, so the
        // agent now guesses. Inject the real anchor model as per-turn context (factual, current, and
        // cache-safe — never the SHA-locked system prefix; replay keeps the model the turn ran on).
        const _modelNote = MODEL ? ` You run on the "${MODEL}" model — state that if asked your model/provider; never name a different one.` : '';
        userContent = `[Context — today is ${_now.toISOString().slice(0, 10)} (${_now.toUTCString().slice(0, 16)} UTC). Resolve "today"/"this morning"/relative dates from this; never invent a date.${_modelNote}]\n${userContent}`;
      }
      appendTranscript(tid, { type: 'user', message: { role: 'user', content: userContent } });
      // Provenance (web_fetch anti-injection §7.5): record URLs the USER pasted so they're fetchable
      // without a search first. Search-result URLs are recorded by web_search itself.
      recordUrlsFromText(tid, userContent);
      const sess = sessionFor(tid);
      // Remember who to reply to + the thread, so a FAILED turn can surface the error back into THIS conversation
      // (the agent's own reply path is send_message, which a crashed turn never reaches → the chat would go silent).
      sess.replyTo = latest.from; sess.replyThread = latest.thread; sess.sentThisTurn = false; sess.sentToCurrentChannel = false;
      // Pin the same scope on the session so every downstream onEngineEvent emission carries it.
      // The send_message scope_handoff above guards on `:t:` so it correctly no-ops when we arrive
      // thread-scoped; it still fires for turns that start in MAIN and reply into a NEW thread.
      sess.channelId = inboundScope;
      // D-ACT-ADMIN-TURN: classify turns triggered by system-sender inboxes (`system.board`, future
      // `system.*`) as administrative. The WS channel-filter drops these from channel-scoped
      // subscribers so the agent's internal handling of a board/approval/system event doesn't
      // surface as an orphan "thought" card in a user's channel UI. Still visible on the
      // agent-detail page (unfiltered subscription).
      sess.kind = typeof latest.from === 'string' && latest.from.startsWith('system.') ? 'admin' : undefined;
      // F3 cost telemetry: classify the turn's TRIGGER for downstream cost-by-source aggregation.
      // self_start is set elsewhere (fireSelfCheck); from here the categories are: human (the
      // workspace operator), workflow (a workflow-runner step), system (board/approvals/etc.),
      // or agent (a peer's DM/mention). Latest.from wins under drain-to-latest semantics.
      sess.turnClass =
        latest.from === OPERATOR_PRINCIPAL_ID ? 'human' :
        typeof latest.from === 'string' && latest.from.startsWith('workflow:') ? 'workflow' :
        typeof latest.from === 'string' && latest.from.startsWith('system.') ? 'system' :
        'agent';
      // Mint this turn's runId — stamped on every activity event below AND injected into the agent's
      // send_message reply (via runContext → asTools) so the message and its trace share one id
      // (AGENT-TURN-AND-ORDERING.md §4). Overwritten on the next turn for this thread.
      sess.runId = randomUUID();
      sess.turnSeq = (sess.turnSeq ?? -1) + 1;
      sess.turnStartedAtIso = new Date().toISOString();
      // TOOL-ECONOMICS Phase 3 — begin accumulating analytics events for this turn.
      analytics.beginTurn({ runId: sess.runId, sessionId: process.env.SESSION_ID || undefined, threadId: tid, turnSeq: sess.turnSeq });
      sess.deltaSeq = 0; // D-RFS-1: reset the per-turn streaming-delta sequence
      sess.replyText = ''; // D-RFS-2: reset the per-turn text-reply accumulator
      // Q4 (AGENT-NATS-PROTOCOL §12) — propagate the inbound traceId across this hop, or mint a
      // new one when the upstream didn't carry one. The latest message in the batch wins (the
      // turn replies to it as the freshest direct address). asTools stamps both onto send_message;
      // sess.traceId persists so the activity logs below carry it on every event of this turn.
      const incomingTrace = (latest as { traceId?: unknown }).traceId;
      sess.traceId = typeof incomingTrace === 'string' && incomingTrace.length > 0 ? incomingTrace : randomUUID();
      // INTERACTION-TRACE Phase 1 — capture this turn's causal edges (read on the cost row at
      // turn_result). parentRunId = the producing turn's runId riding the inbound envelope (a
      // peer's delegation/@mention; absent for a human post or self-start → a root turn). The
      // schema is UUID-bounded, so only forward a real uuid through. triggeredByMessageIds = the
      // coalesced inbound set this turn consumed (drain-to-latest); D-RFS-2 preserves the channel
      // messageId end-to-end so these match the ids the chat UI shows on the human's message.
      const incomingParentRun = (latest as { runId?: unknown }).runId;
      sess.parentRunId =
        typeof incomingParentRun === 'string' && UUID_RE.test(incomingParentRun) ? incomingParentRun : undefined;
      sess.triggeredByMessageIds = usable
        .map((b) => b.msg.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
        .slice(0, 64); // cap to the wire schema's max(64) so a runaway coalesce can't reject the event
      // Expose runId + traceId + the raw inbound scope (channelId/thread) to in-process MCP tool
      // dispatch (asTools.ts). Widget-posting tools whose schemas declare `channelId`/`thread`
      // (e.g. connector_suggest, propose_workflow, propose_automation, request_hire) get
      // those defaults injected so the widget message lands in the scope the operator addressed —
      // even if the agent forgets to include them in the tool call.
      // CONNECTOR-PRINCIPAL-BINDING §9.2 — snapshot the turn's waker assertion from the VERIFIED
      // inbound batch. It's the runtime-api-signed token a connector call may present to use the
      // waking human's PERSONAL binding. A batch with ≥2 distinct acting principals (or none, or no
      // assertion) resolves to undefined — fail-closed, so the agent never acts as the wrong person.
      // Immutable for the turn: a later coalesced message can't change whose mailbox a call reads.
      const turnWakerAssertion = resolveTurnWakerAssertion(usable.map((b) => b.msg));
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the human this turn acts on
      // behalf of (advisory display id for the in-chat provenance chip). Same single-distinct rule
      // as the assertion, so the chip can never name a principal the agent isn't authorized to act as.
      const turnActingPrincipal = resolveTurnActingPrincipal(usable.map((b) => b.msg));
      // next-UX P2 NDB-2 (goal spine) — the goal this turn serves, from the freshest inbound message
      // (same latest-wins rule as channelId/thread under drain-to-latest). asTools context-stamps it
      // onto goal-stamped tools; the reply path below propagates it cross-hop (like traceId) so a
      // delegation chain keeps attributing to the originating goal. Absent ⇒ goal-unattributed turn.
      const turnGoalId = (latest as { currentGoalId?: unknown }).currentGoalId;
      sess.currentGoalId = typeof turnGoalId === 'string' && turnGoalId.length > 0 ? turnGoalId : undefined;
      pushCurrentRun(
        tid,
        sess.runId,
        sess.traceId,
        typeof latest.channelId === 'string' ? latest.channelId : undefined,
        typeof latest.thread === 'string' ? latest.thread : undefined,
        turnWakerAssertion,
        turnActingPrincipal,
        sess.currentGoalId,
      );
      // D-NLD-2: push the bucket BEFORE enqueue so even an immediate engine-side error (which
      // would skip turn_result) has the bucket reachable on the session-error path.
      sess.pendingAck.push(usable.map((b) => ({ id: b.msg.id, m: b.m })));
      // WS5 voice (video) — GATED multimodal turn. The voice relay (V-15) puts a
      // validated camera frame on the latest inbox message as `image:{media_type,data}`
      // (inbox-only — never the durable transcript). ONLY then — AND only when the
      // configured engine is claude (the only engine whose HostTurn consumes a
      // content-block array as vision input; gemini/openai/codex read `content` as a
      // plain string) — do we enqueue a content-block array (image + the text we already
      // built). Every other turn, and every non-claude engine, enqueues the plain string,
      // unchanged. The transcript above keeps the text-only record, and the claude engine
      // (V-26) keeps the image OUT of durable history — it rides only this one in-flight
      // turn. V-27: re-validate media type + size here (defense-in-depth over the relay's
      // own guard) so a malformed frame falls back to a text-only turn instead of 400ing.
      const frame = (latest as { image?: { media_type?: unknown; data?: unknown } }).image;
      const validFrame =
        frame && typeof frame.media_type === 'string' && typeof frame.data === 'string' &&
        VISION_MEDIA_TYPES.has(frame.media_type) && frame.data.length > 0 && frame.data.length <= MAX_VISION_B64
          ? { media_type: frame.media_type, data: frame.data }
          : undefined;
      const turnMessage =
        ENGINE_NAME === 'claude' && validFrame
          ? {
              role: 'user' as const,
              content: [
                { type: 'image' as const, source: { type: 'base64' as const, media_type: validFrame.media_type as 'image/jpeg', data: validFrame.data } },
                { type: 'text' as const, text: userContent },
              ],
            }
          : { role: 'user' as const, content: userContent };
      // PROVENANCE → skill INFLUENCE-push gate (TL-skill-influence-push-confabulation-feedback-loop).
      // A skill's RULES are force-pushed into the turn ONLY when the ask traces to human-authored intent
      // — the operator's own message, or a workflow step the operator authored. For a peer-agent
      // delegation / system event, a strong skill match is downgraded to discovery (named for an
      // optional skill_load) instead of overriding the agent's judgment by construction. This severs the
      // loop where a weak model's own confabulated narration, fed back as the next turn's content,
      // force-pushes an off-domain skill that then entrenches the confabulation.
      const trustedAsk = sess.turnClass === 'human' || sess.turnClass === 'workflow';
      sess.enqueue({ type: 'user', message: turnMessage, trustedAsk });
      // ⚠️ NO ack here (was: `for (const b of usable) b.m.ack();`). Ack now happens on turn_result
      // (success path) or never (session-error path → JetStream redelivers after ack_wait).
    }
  }
}

main().catch(async (e) => {
  console.error('WORKER_FATAL', e?.stack || e);
  try {
    Sentry.captureException(e, { tags: { layer: 'main', engine: ENGINE_NAME }, level: 'fatal' });
    await Sentry.flush(2000);
  } catch { /* */ }
  process.exit(1);
});
