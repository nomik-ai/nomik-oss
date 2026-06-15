// 🟡 INFRASTRUCTURE LAYER — Agent roster (presence + persona) repository.
//
// Owns the in-RAM presence/persona/role/standby/forgotten state and the
// AGENT_REGISTRY KV watcher that populates it. One repo instance per
// gateway; `startWatcher(wsId, ws)` runs per workspace for the process
// lifetime.
//
// CROSS-WORKSPACE LEAK FIX (§7.5 of INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md):
// All 6 stores were previously `Map<agentId, T>` shared across every workspace
// served by the same runtime-api process. Any reader that enumerated the keys
// returned cross-tenant agentIds, and downstream readers of personaOf/roleOf
// returned cross-tenant persona/role state. Replaced with WorkspaceScopedMap<T>
// — `.get(wsId, agentId)` / `.ids(wsId)` REQUIRE wsId at the type level so the
// leak class is impossible to express.

import { StringCodec } from 'nats';
import { createLogger } from '@nomik/platform';
import type { Database } from '@nomik/platform';
import type { AgentLiveStatus } from '../../domain/messaging/AgentMessage';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'RosterRepository' });
import type { NatsConnectionProvider, WorkspaceNats } from './NatsConnectionProvider';
import { WorkspaceScopedMap } from './WorkspaceScopedMap';
import { appEnv } from '../config/environment';

// Status windows owned here so `computeStatus` is self-contained — every
// status caller (listAgents, channel-lead picker, dashboard) reads via the
// same predicate.
const RUNNING_WINDOW_MS = appEnv.roster.runningWindowMs;
const IDLE_WINDOW_MS = appEnv.roster.idleWindowMs;

const DEFAULT_FORGET_TTL_MS = 60_000;

export interface RosterWatcherOptions {
  /** Called once per agent on its first KV PUT in this gateway process,
   *  so the gateway can fire `notification.agent_online.<wsId>`. */
  onFirstBeat?: (wsId: string, agentId: string, displayName?: string) => void;
}

export class RosterRepository {
  // All workspace-scoped. See file-level comment for the §7.5 fix.
  private readonly heartbeatAt = new WorkspaceScopedMap<number>();
  private readonly activityAt = new WorkspaceScopedMap<number>();
  private readonly standbyAt = new WorkspaceScopedMap<number>();
  private readonly roleByAgent = new WorkspaceScopedMap<string>();
  // `any` here matches gateway-side reads (.role, .expertise, .contactFor,
  // .displayName, .name) — a tighter Persona type is a separate cleanup.
  private readonly personaByAgent = new WorkspaceScopedMap<any>();
  private readonly forgottenAt = new WorkspaceScopedMap<number>();

  private readonly sc = StringCodec();

  // Optional PG handle for the P4 boot-seed (AGENT-TURN-AND-ORDERING.md §11). Absent in pre-P4
  // wiring; present once DIContainer passes it. Seed-on-startWatcher is best-effort —
  // the KV watcher still drives live state regardless.
  constructor(private readonly pool: NatsConnectionProvider, private readonly db?: Database) {}

  // ── Persona / role readers ──────────────────────────────────────────────

  /** The agent's persona display name (`displayName` ?? `name`) from the durable AGENT_REGISTRY
   *  roster — the label source when the operator hasn't set an explicit alias. `undefined` if the
   *  agent hasn't been projected yet (pre-bootstrap) or carries no persona name. */
  displayNameOf(wsId: string, agentId: string): string | undefined {
    const p = this.personaByAgent.get(wsId, agentId);
    const name = p?.displayName ?? p?.name;
    const s = typeof name === 'string' ? name.trim() : '';
    return s || undefined;
  }

  /** The agent's role (lowercased) from its persona — `undefined` when unknown. */
  roleOf(wsId: string, agentId: string): string | undefined {
    return this.roleByAgent.get(wsId, agentId);
  }

  /** The agent's full persona record (untyped — matches the AGENT_REGISTRY KV shape). */
  personaOf(wsId: string, agentId: string): any | undefined {
    return this.personaByAgent.get(wsId, agentId);
  }

  // ── Presence readers ─────────────────────────────────────────────────────

  /** Last heartbeat ms-since-epoch (the registry KV PUT timestamp). Undefined
   *  for agents not yet projected this process. */
  lastHeartbeat(wsId: string, agentId: string): number | undefined {
    return this.heartbeatAt.get(wsId, agentId);
  }

  /** Last activity ms-since-epoch (worker-emitted real work, not heartbeat). */
  lastActivity(wsId: string, agentId: string): number | undefined {
    return this.activityAt.get(wsId, agentId);
  }

  /** True iff the agent is self-rested (a `standby:true` last appeared in its KV PUT).
   *  See AGENT-STANDBY-AND-WAKE-DESIGN.md. */
  isResting(wsId: string, agentId: string): boolean {
    return this.standbyAt.has(wsId, agentId);
  }

  /** True iff the agent is currently tombstoned (forgetAgent within the TTL). */
  isForgotten(wsId: string, agentId: string): boolean {
    return this.forgottenAt.has(wsId, agentId);
  }

  /** The union of agent ids known via heartbeat OR activity for this workspace —
   *  used by listAgents to widen the session-based roster. Scoped at the type
   *  level (WorkspaceScopedMap.ids(wsId)). */
  knownAgentIds(wsId: string): Set<string> {
    const ids = this.heartbeatAt.ids(wsId);
    for (const id of this.activityAt.ids(wsId)) ids.add(id);
    return ids;
  }

  // ── Mutators ─────────────────────────────────────────────────────────────

  /** Tick the activity window. `event` ≠ undefined applies the standby-event guard:
   *  the one-time `{event:'standby'}` trace line is NOT real work, so we skip the
   *  tick when it would mask the standby badge for RUNNING_WINDOW_MS. (standbyAt
   *  itself is fed by the heartbeat, not here.) */
  markActivity(wsId: string, agentId: string, now: number, event?: string): void {
    if (event === 'standby') return;
    this.activityAt.set(wsId, agentId, now);
  }

  /** Clear an agent's standby flag — call from the wake path. */
  clearStandby(wsId: string, agentId: string): void {
    this.standbyAt.delete(wsId, agentId);
  }

  /** Tombstone an agent so it can't auto-resurrect from a stale KV entry during the TTL window. */
  forgetAgent(wsId: string, agentId: string, ttlMs: number = DEFAULT_FORGET_TTL_MS): void {
    this.heartbeatAt.delete(wsId, agentId);
    this.activityAt.delete(wsId, agentId);
    this.standbyAt.delete(wsId, agentId);
    this.forgottenAt.set(wsId, agentId, Date.now() + ttlMs);
  }

  /** Sweep expired tombstones for this workspace. Call before reading
   *  isForgotten() at scale (listAgents). */
  sweepForgotten(wsId: string, now: number = Date.now()): void {
    for (const [id, exp] of this.forgottenAt.entries(wsId)) {
      if (exp < now) this.forgottenAt.delete(wsId, id);
    }
  }

  // ── Derived ──────────────────────────────────────────────────────────────

  /** Status decision per AGENT-RUNTIME spec:
   *   working   — a real turn within RUNNING_WINDOW_MS (always wins)
   *   standby   — self-rested + still heartbeating
   *   online    — heartbeating, no recent turn
   *   connecting — DB session active but no heartbeat heard yet
   *   offline   — none of the above. */
  computeStatus(wsId: string, agentId: string, sessionActive: boolean, now: number): AgentLiveStatus {
    const lastActivity = this.activityAt.get(wsId, agentId);
    const lastBeat = this.heartbeatAt.get(wsId, agentId);
    if (lastActivity && now - lastActivity < RUNNING_WINDOW_MS) return 'working';
    // Self-rested: still heartbeating (reachable) but deliberately idle until woken. standbyAt is
    // fed by the heartbeat; a real turn (above) overrides it instantly, before the next beat clears it.
    if (this.standbyAt.has(wsId, agentId) && lastBeat && now - lastBeat < IDLE_WINDOW_MS) return 'standby';
    if (lastBeat && now - lastBeat < IDLE_WINDOW_MS) return 'online';
    if (sessionActive) return 'connecting';
    return 'offline';
  }

  // ── KV watcher / PG seed (workspace-scoped throughout) ──────────────────

  /** Open the per-workspace AGENT_REGISTRY KV bucket and start a watcher on `<wsId>.>` keys.
   *  Each PUT/DEL/PURGE projects into the in-RAM Maps. Fail-soft: on KV unavailability the Maps
   *  just won't populate; the gateway keeps serving everything else.
   *
   *  `ws` is REQUIRED — bootstrap callers (where pool.get(wsId) returns the in-flight bootstrap
   *  promise and would deadlock) and external callers all pass the handle explicitly. The pool's
   *  `onFirstOpen(bootstrap)` callback already receives `ws` for free. */
  async startWatcher(wsId: string, opts: RosterWatcherOptions, ws: WorkspaceNats): Promise<void> {
    // P4 — seed personaOf + roleOf from agents-api PG BEFORE the KV watcher opens, so identity
    // (aliasOf → displayNameOf) is correct from the first read even for agents whose container
    // isn't running yet (no heartbeat in AGENT_REGISTRY) or after a runtime-api restart (KV
    // replay race). The KV watch then overwrites with live state — no-op for matched personas,
    // wins for any drift. Best-effort: PG hiccup → fall through to the old behavior.
    await this.seedPersonasFromPg(wsId);

    let kv;
    try {
      kv = await ws.jetstream().views.kv('AGENT_REGISTRY');
    } catch (e) {
      logger.warn(`roster[ws=${wsId}]: AGENT_REGISTRY kv unavailable, presence Maps will not populate`, e as any);
      return;
    }

    const keyPrefix = `${wsId}.`;
    let watch;
    try { watch = await kv.watch({ key: `${keyPrefix}>` }); }
    catch (e) {
      logger.warn(`roster[ws=${wsId}]: AGENT_REGISTRY watch failed`, e as any);
      return;
    }

    (async () => {
      for await (const e of watch) {
        const agentId = e.key.slice(keyPrefix.length);
        if (!agentId) continue;
        if (e.operation === 'DEL' || e.operation === 'PURGE' || !e.value || e.value.length === 0) {
          this.heartbeatAt.delete(wsId, agentId);
          this.personaByAgent.delete(wsId, agentId);
          this.roleByAgent.delete(wsId, agentId);
          this.standbyAt.delete(wsId, agentId);
          continue;
        }
        let entry: { agentId?: string; persona?: Record<string, unknown> | null; standby?: boolean } | null = null;
        try { entry = JSON.parse(this.sc.decode(e.value)); } catch { continue; }
        if (!entry) continue;
        const isFirstBeat = !this.heartbeatAt.has(wsId, agentId);
        this.heartbeatAt.set(wsId, agentId, Date.now());
        if (isFirstBeat && opts.onFirstBeat) {
          const displayName = (entry.persona as any)?.displayName ?? (entry.persona as any)?.name;
          try { opts.onFirstBeat(wsId, agentId, displayName); } catch { /* notification fan-out is best-effort */ }
        }
        const role = (entry.persona as any)?.role;
        if (role) this.roleByAgent.set(wsId, agentId, String(role).toLowerCase());
        if (entry.persona) this.personaByAgent.set(wsId, agentId, entry.persona);
        if (entry.standby === true) this.standbyAt.set(wsId, agentId, Date.now());
        else this.standbyAt.delete(wsId, agentId);
      }
    })().catch((err) => logger.warn(`roster[ws=${wsId}]: watcher ended`, err as any));
  }

  /** P4 boot-seed — call `agent.personas_for_workspace($wsId)` (SECURITY DEFINER helper, agents-api
   *  migration 012) to pre-fill personaOf + roleOf for every agent in the workspace. Runs once per
   *  workspace at startWatcher entry; the KV watch then maintains live state. No-op when the
   *  Database wasn't injected (pre-P4 wiring) or on PG error (fall back to KV-only). */
  private async seedPersonasFromPg(wsId: string): Promise<void> {
    if (!this.db) return;
    try {
      const r = await this.db.query<{ agent_id: string; persona: Record<string, unknown> | null }>(
        'SELECT agent_id, persona FROM agent.personas_for_workspace($1)',
        [wsId],
      );
      let seeded = 0;
      for (const row of r.rows) {
        const persona = row.persona;
        if (!persona || typeof persona !== 'object' || Object.keys(persona).length === 0) continue;
        this.personaByAgent.set(wsId, row.agent_id, persona);
        const role = (persona as { role?: unknown }).role;
        if (role) this.roleByAgent.set(wsId, row.agent_id, String(role).toLowerCase());
        seeded++;
      }
      if (seeded > 0) logger.info(`roster[ws=${wsId}]: PG-seeded ${seeded} persona(s) before KV watch (P4)`);
    } catch (e) {
      // Don't fail the gateway boot on a seed hiccup — KV watch is the live source of truth.
      logger.warn(`roster[ws=${wsId}]: PG persona-seed failed (will fall back to KV-only)`, e as any);
    }
  }
}
