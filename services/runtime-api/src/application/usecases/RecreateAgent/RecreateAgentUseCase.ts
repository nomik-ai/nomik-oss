// 🟢 APPLICATION LAYER - Recreate Agent Use Case
//
// One-click "rebuild this agent", composing the unchanged CreateSessionUseCase. Two strategies
// (docs/specs/AGENT-RUNTIME/AGENT-GRACEFUL-LIFECYCLE.md §8):
//
//   • make-before-break (DEFAULT for a healthy, non-destructive recreate/upgrade) — boot the NEW
//     container FIRST in `gated` mode (hot but not consuming), prove it healthy on the target image,
//     THEN drain + tear down the OLD, THEN `activate` the NEW. Zero downtime gap + rollback-safe:
//     a NEW that never becomes healthy is removed and the OLD keeps serving (the agent never goes
//     down). The single durable consumer is never pulled by two workers (the gate upholds that).
//
//   • drain-replace (fallback: wipe/fresh/purge, or no running old peer, or strategy override) —
//     gracefully drain the OLD (worker finishes its in-flight tree, acks, exits), tear it down,
//     then create the NEW. Brief lossless gap (the inbox queues durably in JetStream).
//
// Modes (default = keep everything):
//   freshConversation → drop the resumable SDK session so the new worker starts clean (persona kept)
//   wipeMemory        → delete the per-agent memory store: blank slate, deliverables kept
//   purgeChat         → purge NATS chat history + clear the alias (no tombstone)
// Any of those force drain-replace (a blank-slate / shared-$MEM-mutating rebuild can't safely overlap).

import { SandboxSessionRepository } from '../../../domain/repositories/SandboxSessionRepository';
import { appEnv } from '../../../infrastructure/config/environment';
import { SandboxSession } from '../../../domain/entities/SandboxSession';
import { ContainerService } from '../../../domain/services/ContainerService';
import { PtyService } from '../../../infrastructure/pty/PtyService';
import { CreateSessionUseCase } from '../CreateSession/CreateSessionUseCase';
import { CreateSessionResponse } from '../CreateSession/CreateSessionResponse';
import { AgentMessagingAppService } from '../../services/AgentMessagingAppService';
import { promises as fs } from 'fs';
import * as Sentry from '@sentry/node';
import { createLogger, type Database } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'RecreateAgentUseCase' });
import { SHARED_WORKSPACE_CONFIG } from '../../../config/SharedWorkspaceConfig';
import { AGENT_WORKSPACE_RESOLVER } from '../../../config/AgentWorkspaceResolver';
import { requireOperator, assertCallerOwnsAgentWorkspace } from '../../../infrastructure/messaging/operatorContext';

// Per-container readiness marker the worker writes at `worker_ready` (signalReady() in agent-worker.ts).
const READY_MARKER = '/tmp/agent-worker.ready';

// Graceful-drain budget for a recreate (AGENT-GRACEFUL-LIFECYCLE.md §8). `stopContainer` → docker stop
// → SIGTERM to s6 (PID 1) → s6 forwards it to the worker → beginDrain finishes the in-flight tree,
// acks, nc.drain()s, exits. MUST exceed the worker drain deadline + the s6 `timeout-kill` (130s) so the
// container stops on the worker's CLEAN exit, not a premature SIGKILL. (Old default 10s killed turns.)
const RECREATE_STOP_GRACE_SECONDS = 135;
// Make-before-break readiness gate: how long to wait for the NEW gated worker to write READY_MARKER
// before declaring the build unhealthy and rolling back. ≥ the image healthcheck start-period (90s) +
// cold-boot margin (NATS connect + consumer add + persona fetch). Env-overridable for slow hosts and
// for fast deterministic tests.
const READY_DEADLINE_MS = appEnv.recreate.readyDeadlineMs;
const READY_POLL_MS = appEnv.recreate.readyPollMs;

export interface RecreateAgentInput {
  agentId: string;
  freshConversation?: boolean;
  wipeMemory?: boolean;
  purgeChat?: boolean;
  persona?: Record<string, unknown>;
  model?: string;
  engine?: string; // autonomous worker engine (default claude); see AGENT-MULTI-SDK-ENGINE-DESIGN.md
  // LLM-INTEGRATION-UNIFIED per-agent pin — the LLM connector kind the agent
  // should run on ('groq', 'mistral', 'custom_llm', …). Carried into
  // persona.provider so CreateSession resolves THAT binding's key + baseURL.
  provider?: string;
  // 🧭 AUTO MODEL ROUTING — fold into persona.modelMode so CreateSession sets AGENT_MODEL_MODE
  // ('auto'/'eco' scale per turn; 'fixed' pins this agent to `model`).
  modelMode?: 'auto' | 'eco' | 'fixed';
  name?: string;
  // Override the auto-resolved strategy (default: make-before-break for a healthy non-destructive
  // recreate; drain-replace otherwise). 'drain-replace' forces the simpler sequential path.
  strategy?: 'make-before-break' | 'drain-replace';
}

export class RecreateAgentUseCase {
  constructor(
    private readonly sessionRepository: SandboxSessionRepository,
    private readonly containerService: ContainerService,
    private readonly ptyService: PtyService,
    private readonly createSessionUseCase: CreateSessionUseCase,
    private readonly messaging: AgentMessagingAppService,
    private readonly db: Database,
  ) {}

  // The in-flight make-before-break background handoff (§8.2) — exposed via awaitPendingHandoff() for
  // tests/ops. Fire-and-forget from the request; never blocks the HTTP response.
  private lastHandoff?: Promise<void>;

  async execute(input: RecreateAgentInput): Promise<CreateSessionResponse> {
    const { agentId } = input;
    // WS-ISO — every session carries a real {principal, workspaceId}. The workspace is the one this
    // agent already belongs to; the principal is the current request's authenticated human (per-request
    // ALS). getOrLoad falls back to agent.workspace_for_agent($1) when the cache is stale.
    const workspaceId = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
    // Cross-tenant recreate guard — same shape as R2-HIGH-1 in WorkspaceFileService.
    assertCallerOwnsAgentWorkspace(agentId, workspaceId);
    const { principalId: userId, principalName: userName } = requireOperator();

    // 0. Lifecycle kind is authoritative on agent.agents. Identity-collapse Phase 1
    //    (workspaces-api mig 156) extended the SECDEF wrapper to return kind. kind='oracle'
    //    is the schema-canonical Nomik discriminator. SECDEF call works under the runtime
    //    role with no per-request workspace context bound. Mirrors StartAgentUseCase's
    //    `agent.kind === 'oracle'` check.
    //    ORACLE-UNIFICATION P1 (2026-06-03): the `|| role === 'oracle'` defensive fallback was
    //    dropped — mig 020 ran 2026-05-29; every live row carries kind. The `role` column stays
    //    on agent.agents as the operator-facing label but is not read here.
    let kind: string | undefined;
    try {
      const r = await this.db.query<{ kind: string | null }>(
        'SELECT kind FROM identity.get_agent_principal_by_agent_id($1)',
        [agentId],
      );
      kind = r.rows[0]?.kind ?? undefined;
    } catch { /* fall through — kind defaults to undefined → specialist */ }

    // Preserve identity + cost tier across a bare recreate. An empty-body `POST /recreate` carries
    // no persona/model, which would otherwise fall to the Sonnet default (silently upgrading a Haiku
    // junior). Recover persona/model from the persisted persona.json (read BEFORE any wipe).
    let persona = input.persona;
    let model = input.model;
    if (!model || !persona) {
      try {
        const personaPath = `${SHARED_WORKSPACE_CONFIG.getAgentPath(agentId, workspaceId)}/workspace/.memory/persona.json`;
        const stored = JSON.parse(await fs.readFile(personaPath, 'utf8')) as Record<string, unknown>;
        persona = persona ?? stored;
        model = model ?? (stored?.model as string | undefined);
      } catch { /* no persisted persona — fall through to defaults */ }
    }
    // ORACLE-UNIFICATION (§5 P3+P4): pass `kind` canonically.
    const requestKind: 'oracle' | 'specialist' = kind === 'oracle' ? 'oracle' : 'specialist';

    // Carry the per-agent provider pin into the persona so CreateSession resolves
    // the chosen connector's binding. Written to persona.json on boot → survives
    // subsequent bare recreates (durability against an agents-api persona refresh
    // is the source-of-truth follow-up).
    // 🧭 AUTO MODEL ROUTING — also fold the routing strategy into the persona alongside the provider
    // pin, so it persists to persona.json and CreateSession reads persona.modelMode → AGENT_MODEL_MODE.
    const personaWithPin = (input.provider !== undefined || input.modelMode !== undefined)
      ? {
          ...(persona ?? {}),
          ...(input.provider !== undefined ? { provider: input.provider } : {}),
          ...(input.modelMode !== undefined ? { modelMode: input.modelMode } : {}),
        }
      : persona;
    const createInput = { agentId, userId, userName, workspaceId, autonomous: true, persona: personaWithPin, model, engine: input.engine, cliType: 'claude-code' as const, kind: requestKind };

    const oldSessions = await this.sessionRepository.findByAgentId(agentId).catch((): SandboxSession[] => []);

    // Strategy resolution (§8.3): make-before-break needs a non-destructive recreate AND a running old
    // peer to gate against + keep serving. wipe/fresh/purge mutate the shared $MEM/chat → must not
    // overlap. No running old container → nothing to overlap → drain-replace (a no-op drain on a dead
    // worker, straight to create).
    const destructive = !!(input.wipeMemory || input.freshConversation || input.purgeChat);
    let oldRunning = false;
    for (const s of oldSessions) {
      if (s.containerId && await this.containerService.isContainerRunning(s.containerId).catch(() => false)) { oldRunning = true; break; }
    }
    // Strategy default = drain-replace (fast + synchronous-safe). make-before-break is OPT-IN
    // (`strategy:'make-before-break'`) until it runs ASYNC: it boots a new container, waits up to
    // READY_DEADLINE_MS for health, AND drains the old — all INSIDE this HTTP request, which blows
    // past the server/client header+request timeouts (observed live: `recreate all` got
    // `UND_ERR_SOCKET: other side closed` after the first agent). A multi-minute handoff must not
    // block a request; the proper fix is a background job + 202 + activity-stream progress (TODO,
    // AGENT-GRACEFUL-LIFECYCLE.md §8.2). drain-replace still drains the worker gracefully via s6 —
    // the core "finish work, then shut down, no loss" guarantee holds; only the zero-gap overlap waits.
    const useMakeBeforeBreak = input.strategy === 'make-before-break' && !destructive && oldRunning;

    const response = useMakeBeforeBreak
      ? await this.makeBeforeBreak(agentId, createInput, oldSessions)
      : await this.drainReplace(agentId, workspaceId, createInput, oldSessions, input);

    // Restore the chat name (alias) on success — covers the purge case and re-syncs renames.
    if (response.toHttpResponse().statusCode < 400 && input.name && input.name.trim()) {
      try { this.messaging.setAlias(agentId, input.name.trim().slice(0, 64)); } catch { /* non-fatal */ }
    }
    return response;
  }

  // ── Make-before-break (AGENT-GRACEFUL-LIFECYCLE.md §8.2 + §8.4) ─────────────────────────────────
  // boot NEW gated (sync) → return → BACKGROUND: prove healthy → drain+teardown OLD → activate NEW
  // (or roll back). The multi-minute handoff runs ASYNC because it must not block the HTTP request —
  // the synchronous version exceeded the socket timeout and broke `recreate all` (§8.4).
  private async makeBeforeBreak(
    agentId: string,
    createInput: Parameters<CreateSessionUseCase['execute']>[0],
    oldSessions: SandboxSession[],
  ): Promise<CreateSessionResponse> {
    // 1. Create the NEW container GATED, on the target image, WHILE the old keeps serving (fast). No
    //    `drain` control here — it would also reach the new gated worker (shared per-agent control
    //    subject); the old is drained per-container via stopContainer in the background handoff.
    const response = await this.createSessionUseCase.execute({ ...createInput, workerActivation: 'gated' });
    const newContainerId = response.data?.containerId;
    const newSandboxId = response.data?.sandboxId;
    if (response.toHttpResponse().statusCode >= 400 || !newContainerId) {
      // Create failed — nothing torn down, the OLD is untouched and still serving. Surface the error.
      return response;
    }

    // 2. Hand off in the BACKGROUND (not awaited). The new session is returned now; the handoff outcome
    //    is observable on the activity stream (OLD: draining/drained · NEW: activated). Rollback-safe.
    this.lastHandoff = this.completeHandoff(agentId, newContainerId, newSandboxId, oldSessions);
    return response;
  }

  // Background handoff for make-before-break. Self-contained error handling — it is NOT awaited by the
  // request, so it must never throw an unhandled rejection.
  private async completeHandoff(
    agentId: string,
    newContainerId: string,
    newSandboxId: string | undefined,
    oldSessions: SandboxSession[],
  ): Promise<void> {
    try {
      // Readiness gate (D-DRAIN-16): wait for the new worker to write READY_MARKER (NATS up + durable
      // consumer bound + persona loaded). Bounded by READY_DEADLINE_MS.
      const ready = await this.waitForReady(newContainerId, READY_DEADLINE_MS);
      if (!ready) {
        // ROLLBACK: the new build never went healthy → remove it, leave the OLD serving (no outage).
        await this.containerService.stopContainer(newContainerId, 10).catch(() => {});
        await this.containerService.removeContainer(newContainerId, true).catch(() => {});
        if (newSandboxId) {
          const created = await this.sessionRepository.findBySandboxId(newSandboxId).catch((): SandboxSession[] => []);
          for (const s of created) await this.sessionRepository.delete(s.id).catch(() => {});
        }
        const msg = `make-before-break rollback for ${agentId}: new build not healthy within ${READY_DEADLINE_MS / 1000}s — kept the previous container.`;
        logger.error('recreate.rollback', { agentId, deadlineSec: READY_DEADLINE_MS / 1000 });
        // Alertable: a rolled-back upgrade means the new image/build is bad. Warning (not error) — the
        // agent is fine (still on the previous container); the BUILD needs attention.
        try { Sentry.captureMessage(msg, { level: 'warning', tags: { area: 'recreate', outcome: 'rollback', agentId } }); } catch { /* */ }
        return;
      }
      // NEW healthy → drain + tear down OLD (per-container SIGTERM → s6 → old worker beginDrain finishes
      // its in-flight tree, acks, exits). Exclusive consumption holds: NEW stays gated throughout.
      await this.teardown(oldSessions);
      // Activate NEW: it reloads durableSeen and starts pulling the SAME durable consumer at its ack
      // floor (anything the old left unacked redelivers to it). OLD is gone, so activate reaches only NEW.
      await this.messaging.control(agentId, 'activate').catch(() => {});
    } catch (e) {
      logger.error('recreate.handoff.failed', {
        agentId,
        err: e instanceof Error ? e.message : String(e),
      });
      // The background handoff threw (Docker/NATS/repo error mid-swap) — alertable: the agent may be
      // in a mixed state (gated new + old). captureException so it surfaces as a Sentry issue.
      try { Sentry.captureException(e, { tags: { area: 'recreate', outcome: 'handoff-failed', agentId } }); } catch { /* */ }
    }
  }

  /** Test/ops seam — await the in-flight background handoff (no-op if none). */
  async awaitPendingHandoff(): Promise<void> { await this.lastHandoff?.catch(() => { /* */ }); }

  // ── Drain-replace (AGENT-GRACEFUL-LIFECYCLE.md §8.1) ─────────────────────────────────────────────
  // graceful drain OLD → teardown → create NEW. Used for wipe/fresh/purge, no running peer, or override.
  private async drainReplace(
    agentId: string,
    workspaceId: string,
    createInput: Parameters<CreateSessionUseCase['execute']>[0],
    oldSessions: SandboxSession[],
    input: RecreateAgentInput,
  ): Promise<CreateSessionResponse> {
    // 1. Graceful drain (NOT cancel): the lone worker finishes its in-flight tree, acks, shuts down.
    //    Completed by the long stopContainer timeout in teardown (docker stop → SIGTERM → s6 → beginDrain).
    await this.messaging.control(agentId, 'drain').catch(() => {});

    // 2. Tear down the old container(s) + session rows.
    await this.teardown(oldSessions);

    // 3. Memory mutations run HOST-SIDE, AFTER teardown — the worker is gone, so nothing re-creates
    //    what we delete. (Doing the fresh-conversation rm via `docker exec` while the worker was still
    //    DRAINING let it re-write its session transcript right after the delete → not actually fresh.
    //    Host-side post-teardown is race-free; it also needs no running container.)
    const memDir = `${SHARED_WORKSPACE_CONFIG.getAgentPath(agentId, workspaceId)}/workspace/.memory`;
    if (input.wipeMemory) {
      // Blank slate: drop the whole per-agent memory store (deliverables in workspace/ are kept).
      await fs.rm(memDir, { recursive: true, force: true }).catch(() => {});
    } else if (input.freshConversation) {
      // Fresh conversation only: drop the resumable per-thread session state (persona/memory kept) so
      // the rebuilt worker starts a clean conversation.
      await fs.rm(`${memDir}/sessions`, { recursive: true, force: true }).catch(() => {});
      await fs.rm(`${memDir}/agent-session.json`, { force: true }).catch(() => {});
    }

    // 4. Optionally purge chat history + alias (no tombstone, so the rebuild reappears at once).
    if (input.purgeChat) {
      await this.messaging.purgeAgentChat(agentId).catch(() => {});
    }

    // 5. Rebuild from scratch (the per-agent host bind re-attaches with its memory if kept).
    return this.createSessionUseCase.execute(createInput);
  }

  // Stop (graceful, drain-budget timeout) + remove each session's container + kill its PTY + delete its
  // row. Per-session delete (NOT deleteByAgentId) so a concurrently-created new session row survives.
  private async teardown(sessions: SandboxSession[]): Promise<void> {
    for (const s of sessions) {
      if (s.ptyId) await this.ptyService.killPty(s.ptyId).catch(() => {});
      if (s.containerId) {
        await this.containerService.stopContainer(s.containerId, RECREATE_STOP_GRACE_SECONDS).catch(() => {});
        await this.containerService.removeContainer(s.containerId, true).catch(() => {});
      }
      await this.sessionRepository.delete(s.id).catch(() => {});
    }
  }

  // Poll the new container's readiness marker until present or the deadline elapses.
  private async waitForReady(containerId: string, deadlineMs: number): Promise<boolean> {
    const until = Date.now() + deadlineMs;
    while (Date.now() < until) {
      try {
        const { exitCode } = await this.containerService.execCapture(containerId, ['test', '-f', READY_MARKER]);
        if (exitCode === 0) return true;
      } catch { /* container not exec-ready yet — keep polling */ }
      await new Promise((r) => setTimeout(r, READY_POLL_MS));
    }
    return false;
  }
}
