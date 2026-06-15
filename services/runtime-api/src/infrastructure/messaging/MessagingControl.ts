// 🟡 INFRASTRUCTURE LAYER — Core-NATS control plane (cancel / wake / control).
//
// Fifth and final extractor of the R12 gateway split (WS-CONTAINER PR8e).
// Owns the "interrupt the current turn" control surface that used to live
// as private methods on NatsAgentMessagingGateway:
//
//   • cancel(agentId)            — one-agent turn interrupt
//   • cancelAll()                — workspace-wide interrupt
//   • control(agentId, action)   — generic runtime control (set_thread_budget …)
//   • wakeViaControl(...)        — wake a self-rested agent + clear standbyAt
//   • publishControl(...)        — the underlying core-NATS publisher
//
// Plain (core) NATS publish — NOT JetStream — so the worker's concurrent
// control listener handles it immediately instead of it queuing behind the
// running turn on the inbox. The subject ENCODES the workspaceId
// (`subj(ws, 'control', …)`); we parse it back out to find the workspace's
// connection in the pool.
//
// Pure extraction; zero behavior change.

import { subj, parseSubject } from '@nomik/platform';
import type { NatsConnectionProvider } from './NatsConnectionProvider';
import type { RosterRepository } from './RosterRepository';
import { currentOperator } from './operatorContext';
import { SYSTEM_BOARD_SENDER } from '../../domain/messaging/Board';

export interface MessagingControlDeps {
  /** Look up an agent's workspace via the WS1 resolver — used by per-agent
   *  control methods so the call works outside a request context too. */
  wsIdFor: (agentId: string) => string;
  /** The current request's workspace — sourced from the operator context
   *  (ALS) populated by the auth middleware. cancelAll fans out within this
   *  workspace only. */
  wsId: () => string;
}

export class MessagingControl {
  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly roster: RosterRepository,
    private readonly deps: MessagingControlDeps,
  ) {}

  async publishControl(subject: string, payload: Record<string, unknown> = { action: 'cancel' }): Promise<void> {
    const parsed = parseSubject(subject);
    if (!parsed) throw new Error(`publishControl: malformed subject ${subject}`);
    const ws = await this.pool.get(parsed.wsId);
    const from = currentOperator()?.principalId ?? SYSTEM_BOARD_SENDER;
    ws.connection().publish(subject, ws.sc.encode(JSON.stringify({ from, ts: Date.now(), ...payload })));
  }

  async cancel(agentId: string): Promise<void> {
    await this.publishControl(subj(this.deps.wsIdFor(agentId), 'control', agentId), { action: 'cancel' });
  }

  async cancelAll(): Promise<void> {
    // Broadcast cancel inside the caller's workspace only — never cross-tenant.
    await this.publishControl(subj(this.deps.wsId(), 'control', 'all'), { action: 'cancel' });
  }

  // Generic runtime control (resume, set_thread_budget, …) to one agent's control subject.
  async control(agentId: string, action: string, value?: number): Promise<void> {
    await this.publishControl(subj(this.deps.wsIdFor(agentId), 'control', agentId), { action, ...(value !== undefined ? { value } : {}) });
  }

  // Wake a self-rested agent (S4/S5): the authority decision was made by the caller (an authorized
  // @mention, the lead's wake_agent tool, or operator force). Core-NATS control so the worker's
  // concurrent listener clears dormancy immediately; we optimistically clear standbyAt (the worker's
  // {event:'wake'} activity confirms it). Fire-and-forget: the publish is async but callers don't
  // await — the standby map clear is the only synchronous side-effect they depend on.
  wakeViaControl(agentId: string, by: string, wsId?: string): void {
    // Resolve the workspace WITHOUT throwing — a wake is best-effort and must never break the caller's
    // send/post. wsIdFor() THROWS for an agent not in AGENT_WORKSPACE_RESOLVER (e.g. a dormant one —
    // the exact case we wake), which previously 500'd the message send (D-SOP-6 incident). Prefer an
    // explicit wsId → the resolver → the request's ALS workspace → else skip (the message still
    // delivers durably; the agent wakes on the operator path / next authorized address).
    let ws = wsId;
    if (!ws) { try { ws = this.deps.wsIdFor(agentId); } catch { /* not cached */ } }
    if (!ws) { try { ws = this.deps.wsId(); } catch { /* no request ALS */ } }
    if (!ws) return;
    // §7.3 of INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md — refuse a cross-tenant wake.
    // The authority on the agent's workspace is wsIdFor() (AGENT_WORKSPACE_RESOLVER). If we're
    // inside a request (the caller has an ALS workspace) AND the target agent provably belongs
    // to a DIFFERENT workspace, refuse — an A-workspace caller must not poke a B-workspace
    // agent's control subject or clear B's standby map. Compared on the AGENT's resolved ws
    // (not the trusted explicit wsId arg, which internal callers pass for an agent they own).
    // Best-effort no-op (never throw — a wake must not break the caller's send/post); background
    // callers (no ALS) and callers whose agent ws is unresolvable pass through unchanged.
    let callerWs: string | undefined;
    try { callerWs = this.deps.wsId(); } catch { /* background — no request ALS */ }
    let agentWs: string | undefined;
    try { agentWs = this.deps.wsIdFor(agentId); } catch { /* agent not in resolver */ }
    if (callerWs && agentWs && callerWs !== agentWs) return;
    void this.publishControl(subj(ws, 'control', agentId), { action: 'wake', from: by });
    this.roster.clearStandby(ws, agentId);
  }
}
