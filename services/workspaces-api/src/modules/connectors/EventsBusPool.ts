// 🟡 INFRASTRUCTURE LAYER — per-workspace NATS pool for inbound-webhook events.
//
// WS-CONNECTORS Phase E follow-up A. The InboundWebhookController publishes
// `t.<wsId>.events.<class>.<kind>` envelopes when a verified provider call
// lands. Without this pool, `ConnectorsModule` injects a stub `getBus` that
// returns null and every publish silently drops.
//
// Architecture: each workspace is its own NATS account (WS-ISO PR4 P3). To
// publish across workspaces, we maintain one NatsConnection per workspace
// using that workspace's account creds — the same pattern as CostConsumer
// (`services/workspaces-api/src/modules/cost/CostConsumer.ts`). The receiver
// looks up the connection by workspaceId at request time and publishes on it,
// keeping the message inside the workspace's account boundary.
//
// Durability: on attach, we call `ensureEventsStream(nc, logger)` to create
// the `CONNECTOR_EVENTS` JetStream stream (subjects `t.*.events.>`, file
// storage, 14d / 256 MiB limits — see `webhooks/events-stream.ts`). Once
// the stream exists in a workspace's account, every core publish to a
// matching subject is captured to disk and survives broker restarts.
//
// Hot-add (Tier 1.3): new workspaces no longer need a process restart.
// Callers (e.g. workspace creation flow) invoke `attachWorkspace(id, seed)`
// after persisting the NATS account seed; the pool opens the connection +
// ensures both streams + fires `onAttach` observers. AutomationRunner and
// ConnectorActionBroker register as observers in their `start()` methods —
// each registration returns an unsubscribe handle so `stop()` is clean.
//
// Dev-safe: if SUPERUSER_DATABASE_URL or the operator seed isn't set, start()
// logs and returns without opening any connections; the receiver continues
// to no-op. HTTP routes remain serving; nothing crashes.

import { Database, decryptSecret, generateUser, withSuperuserClient, workspaceScopedUserPermissions, natsConnectionDefaults, getNatsPoolConfig, acquireNatsConnectSlot } from '@nomik/platform';
import { connect, credsAuthenticator, type JetStreamClient, type NatsConnection } from 'nats';
import type { Logger } from 'winston';
import { ensureEventsStream } from './webhooks/events-stream';
import { ensureAutomationsStream } from './webhooks/automations-stream';

export interface EventsBus {
  nc: NatsConnection;
  js: JetStreamClient;
}

export type AttachObserver = (workspaceId: string, bus: EventsBus) => void | Promise<void>;

/** Fired when a workspace's connection is reaped — on the explicit detach path
 *  (erase/archive) AND on self-eviction when the underlying connection dies (its
 *  NATS account reaped by the teardown sweeper, an auth-violation reconnect-abort,
 *  a broker eviction). Symmetric to AttachObserver: every per-workspace consumer
 *  (runners, brokers, the reviver) registers one to CANCEL that workspace's pump,
 *  so a reaped connection stops its loops instead of spinning forever on a dead
 *  conn — the root cause of the CONNECTION_CLOSED storm. */
export type DetachObserver = (workspaceId: string) => void | Promise<void>;

export class EventsBusPool {
  private conns = new Map<string, EventsBus>();
  private running = false;
  private observers = new Set<AttachObserver>();
  private detachObservers = new Set<DetachObserver>();
  /** In-flight attach promises keyed by workspaceId — prevents double-attach
   *  races when the caller fires `attachWorkspace` concurrently for the same
   *  workspace (which happens if the workspace-create flow retries). */
  private inFlight = new Map<string, Promise<EventsBus | null>>();

  constructor(
    private readonly db: Database,
    private readonly natsUrl: string,
    private readonly operatorSeed: string,
    private readonly logger: Logger,
  ) {}

  /** Enumerate workspaces, open per-workspace account-authed connections,
   *  ensure the CONNECTOR_EVENTS stream inside each account. Idempotent. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const r = await withSuperuserClient((c) =>
      c.query<{ id: string; seedCiphertext: string }>(
        // is_archived = false: an archived workspace's NATS account is reaped by
        // the teardown sweeper, so attaching its events bus only auth-violates.
        `SELECT id, nats_account_seed_ciphertext AS "seedCiphertext"
           FROM workspace.workspaces
           WHERE nats_account_seed_ciphertext IS NOT NULL
             AND is_archived = false`,
      ),
    );
    if (r === null) {
      this.logger.info?.('events-bus pool: SUPERUSER_DATABASE_URL not set — skip enumeration');
      return;
    }

    // Phase E C7 — parallel attach. Sequential `for` was bottlenecked on
    // the ~200ms NATS handshake per workspace (50 workspaces = 10s of
    // boot delay where the runner can't yet pull). Promise.allSettled
    // tolerates per-workspace failures (rejection on one doesn't block
    // the others) and lets the workspaces with healthy seeds finish in
    // parallel. `attachWorkspace` is already idempotent + race-safe via
    // the inFlight map.
    const results = await Promise.allSettled(
      r.rows.map((row) => this.attachWorkspace(row.id, row.seedCiphertext)),
    );
    let opened = 0;
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'fulfilled') {
        if (result.value) opened++;
      } else {
        const err = result.reason as { message?: string } | Error | undefined;
        const errMsg = err instanceof Error ? err.message : (err?.message ?? String(err));
        this.logger.warn?.('events-bus pool: failed to attach workspace', {
          workspaceId: r.rows[i]?.id,
          error: errMsg,
        });
      }
    }
    this.logger.info?.('events-bus pool started', { workspaces: opened });
  }

  /** Subscribe to attach events. Returns an unsubscribe handle. Observers fire
   *  AFTER the connection + streams are ready, so a listener that wants to
   *  open a JS consumer can do so immediately on the bus passed in. */
  onAttach(fn: AttachObserver): () => void {
    this.observers.add(fn);
    return () => this.observers.delete(fn);
  }

  /** Subscribe to reap events. Returns an unsubscribe handle. Fires once per
   *  reap, BEFORE the (graceful) drain on the explicit detach path and on
   *  self-eviction when a connection permanently closes. Listeners cancel that
   *  workspace's pump/subscription so it stops iterating against a dead conn. */
  onDetach(fn: DetachObserver): () => void {
    this.detachObservers.add(fn);
    return () => this.detachObservers.delete(fn);
  }

  private async fireDetach(workspaceId: string): Promise<void> {
    for (const observer of this.detachObservers) {
      try {
        await observer(workspaceId);
      } catch (err: any) {
        this.logger.warn?.('events-bus pool: detach observer threw', {
          workspaceId,
          error: err?.message || String(err),
        });
      }
    }
  }

  /** Hot-add a workspace. Idempotent (returns the existing bus + does NOT
   *  re-notify observers if the workspace is already attached). Used by:
   *    1. start() during enumeration
   *    2. ConnectorsModule.attachWorkspace, called from workspace-create after
   *       the NATS account seed is persisted (Tier 1.3 external entry point).
   *  Returns the live bus on success, null when the underlying connect or
   *  stream-ensure failed (logged; observer not notified). */
  async attachWorkspace(workspaceId: string, seedCiphertext: string): Promise<EventsBus | null> {
    const existing = this.conns.get(workspaceId);
    if (existing) return existing;
    const racing = this.inFlight.get(workspaceId);
    if (racing) return racing;
    const p = this.attachInner(workspaceId, seedCiphertext).finally(() => {
      this.inFlight.delete(workspaceId);
    });
    this.inFlight.set(workspaceId, p);
    return p;
  }

  /** Receiver-facing accessor. Self-heals on cache miss: if `running` and the
   *  workspace isn't yet attached, this looks up the encrypted seed via PG and
   *  attaches transparently. Closes the gap where a workspace whose attach
   *  failed at boot (`start()` is best-effort across all rows) silently
   *  dropped every webhook until process restart.
   *
   *  Returns null only when:
   *    • pool is not yet `running` (start() not called) — caller no-ops
   *    • workspace has no NATS account seed on file (precedes WS-ISO PR4) */
  async getBus(workspaceId: string): Promise<EventsBus | null> {
    const cached = this.conns.get(workspaceId);
    if (cached) return cached;
    if (!this.running) return null;
    // Self-heal: lazy attach on first webhook for a workspace whose boot-time
    // attach failed (transient broker hiccup, mid-boot seed write race, …).
    return this.attachWorkspaceById(workspaceId);
  }

  /** Phase E C5 — workspace-create hot-add entry point. Reads the
   *  workspace's encrypted NATS account seed from PG (superuser; the use
   *  case post-commit doesn't carry the cipher in scope) + delegates to
   *  `attachWorkspace`. Returns null when the workspace has no seed cipher
   *  (account never minted) — caller logs and continues; the receiver
   *  no-ops + the runner/broker won't see firings for that workspace
   *  until the seed is provisioned. */
  async attachWorkspaceById(workspaceId: string): Promise<EventsBus | null> {
    const r = await withSuperuserClient((c) =>
      c.query<{ seedCiphertext: string | null }>(
        `SELECT nats_account_seed_ciphertext AS "seedCiphertext"
           FROM workspace.workspaces
           WHERE id = $1`,
        [workspaceId],
      ),
    );
    if (r === null) return null;
    const cipher = r.rows[0]?.seedCiphertext;
    if (!cipher) return null;
    return this.attachWorkspace(workspaceId, cipher);
  }

  /** Subscriber-facing iterator — AutomationRunner walks this in pool mode
   *  to set up one durable JetStream pull consumer per workspace on the
   *  workspace's own CONNECTOR_EVENTS stream. Returns a snapshot; hot-added
   *  workspaces aren't visible until process restart (same limit as
   *  getBus). */
  entries(): Array<[string, EventsBus]> {
    return Array.from(this.conns.entries());
  }

  private async attachInner(workspaceId: string, seedCiphertext: string): Promise<EventsBus | null> {
    let nc;
    try {
      const accountSeed = decryptSecret(seedCiphertext, workspaceId);
      // Least-privilege (AUDIT-3): this single connection backs events,
      // automations, connectors, workflows AND the notifications fan-in for the
      // workspace, so it needs the whole t.<ws>.> data namespace (incl.
      // t.<ws>.agents.> — workflow board_task/approval/agent_task handlers touch
      // agent subjects + KV) + the JetStream/KV plumbing, PLUS subscribe access
      // to the in-account notification subjects (AUDIT-1: NotificationsNatsSubscriber
      // fans in cost.cap.<ws>/notification.agent_online.<ws>/gate/mention/blocker/
      // money.<ws> on this connection — bare subjects outside the t.<ws>.> tree).
      // `money.>` is the only one this service ALSO publishes (notifySpend's
      // money.spent.<ws> / money.reservation_stale.<ws> alerts fire on THIS bus —
      // see ConnectorsModule + ApprovalSweepScheduler), so it needs extraPub too;
      // the others are produced by runtime-api (CostConsumer / gateway), sub-only
      // here. Omitting the sub grant logged a recurring "Permissions Violation for
      // Subscription to money.>" on every workspace attach; omitting the pub grant
      // would silently deny the alert when an autonomous mandate spend fires.
      // Scoped so a leaked user JWT can't reach another tenant or escape the
      // workspace's subjects.
      const user = await generateUser(accountSeed, `events-bus:${workspaceId}`, {
        name: `events-bus-${workspaceId}`,
        permissions: workspaceScopedUserPermissions(workspaceId, {
          extraSub: ['cost.cap.>', 'notification.agent_online.>', 'gate.>', 'mention.>', 'money.>', 'hire.>', 'channel.member_added.>'],
          // `money.>` (autonomous-spend alerts) + `gate.>` (NOTIFICATION-ENGINE:
          // ApprovalNotifier publishes gate.needs_approval.<ws> on raise so the WS8
          // subscriber on THIS same connection ingests it → push/email) are the two
          // notification subjects this service ALSO produces; the rest are sub-only.
          extraPub: ['money.>', 'gate.>'],
        }),
      });
      // Reconnect-storm hygiene: per-workspace jitter on the 2s base wait
      // makes 10k post-restart wake events distribute uniformly instead of
      // landing on the same tick. Mirrors WorkspaceNatsPool — both pools open
      // connections on the SAME broker so storm protection is symmetric.
      const reconnectTimeWait = 2000 + Math.random() * 2000;
      // Process-wide concurrency gate — at scale a broker restart triggers
      // attach for every workspace at once; the semaphore caps in-flight
      // connect() calls so the broker sees a steady wave instead of a flood.
      const release = await acquireNatsConnectSlot();
      try {
        nc = await connect({
          ...natsConnectionDefaults(),
          servers: this.natsUrl,
          name: `events-bus-${workspaceId}`,
          authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
          reconnect: true,
          maxReconnectAttempts: -1,
          reconnectTimeWait,
        });
      } finally {
        release();
      }
    } catch (err: any) {
      this.logger.warn?.('events-bus pool: attach failed (no connection)', {
        workspaceId,
        error: err?.message || String(err),
      });
      return null;
    }
    // Stream ensures run inside the just-opened account; idempotent against
    // a previous incarnation. Per-stream falsy returns mean JetStream isn't
    // available — the connection still publishes core, events / firings
    // won't be durable.
    await ensureEventsStream(nc, this.logger);
    await ensureAutomationsStream(nc, this.logger);
    const bus: EventsBus = { nc, js: nc.jetstream() };
    this.conns.set(workspaceId, bus);
    // SOTA self-eviction: the pool OWNS the connection lifecycle. If this conn
    // ever PERMANENTLY closes out-of-band — its NATS account reaped by the
    // WorkspaceTeardownSweeper, an AUTHORIZATION_VIOLATION reconnect-abort, a
    // broker eviction — reap it so every per-workspace pump stops cleanly via
    // onDetach. This closes the CONNECTION_CLOSED storm: previously a closed
    // connection's observer pumps spun in a 500ms-retry loop FOREVER because
    // nothing told them to stop. `closed()` resolves only on PERMANENT close
    // (a transient reconnect does NOT resolve it), so a healthy broker blip
    // won't trip this. Reaping during our own stop() is suppressed by the
    // `!this.running` guard; a reap after an explicit detachWorkspace drain is
    // a no-op (the bus is already gone), so onDetach still fires exactly once.
    void nc.closed().then((err) => {
      if (!this.running || this.conns.get(workspaceId) !== bus) return;
      this.logger.warn?.('events-bus pool: connection permanently closed — reaping workspace', {
        workspaceId,
        error: err ? ((err as Error).message ?? String(err)) : undefined,
      });
      void this.reap(workspaceId, false);
    });
    // Safety ceiling — VISIBLE, not destructive. These connections back persistent
    // automation/connector subscribers + the notifications fan-in, so evicting an
    // idle one would silently kill delivery (see CONNECTION-POOLING.md §6). Instead
    // we warn once the per-tenant connection count crosses NATS_POOL_MAX so an
    // operator can scale/shard BEFORE hitting NATS account/connection limits.
    const ceiling = getNatsPoolConfig().poolMax;
    if (this.conns.size >= ceiling) {
      this.logger.warn?.(
        'events-bus pool at/over connection ceiling — NOT evicting (connections back persistent subscribers); approaching NATS limits, consider scaling/sharding',
        { connections: this.conns.size, ceiling },
      );
    }
    // Fan-out to observers (runner + broker hot-add their pumps). Errors in
    // one observer don't block the others — log and continue.
    for (const observer of this.observers) {
      try {
        await observer(workspaceId, bus);
      } catch (err: any) {
        this.logger.warn?.('events-bus pool: attach observer threw', {
          workspaceId,
          error: err?.message || String(err),
        });
      }
    }
    return bus;
  }

  /** Phase E C6 — GDPR-erase hook. Drops a workspace's pooled connection
   *  + drains it gracefully BEFORE the eraser drops streams from inside
   *  the account. Without this, the eraser's stream-delete races with the
   *  pool's stale conn which then logs reconnect errors in a tight loop
   *  until the account JWT itself is evicted in Pass 2. Idempotent: a
   *  no-op when the workspace was never attached. The conn is removed
   *  from the in-flight map too so a concurrent attach doesn't resurrect
   *  it mid-erase. */
  async detachWorkspace(workspaceId: string): Promise<void> {
    await this.reap(workspaceId, true);
  }

  /** Single reap path for BOTH the explicit detach (erase/archive — drain=true,
   *  graceful) AND the self-eviction watcher (the conn already closed —
   *  drain=false). Idempotent: the FIRST caller removes the bus + fires
   *  onDetach; a second caller (e.g. `closed()` resolving right after a drain)
   *  finds nothing and no-ops, so onDetach fires exactly once. Observers are
   *  notified BEFORE the drain so their pumps stop iterating against a draining
   *  connection rather than logging one last consume error. */
  private async reap(workspaceId: string, drain: boolean): Promise<void> {
    const bus = this.conns.get(workspaceId);
    this.conns.delete(workspaceId);
    this.inFlight.delete(workspaceId);
    if (!bus) return;
    await this.fireDetach(workspaceId);
    if (drain) {
      try { await bus.nc.drain(); } catch { /* tolerate broker-side teardown */ }
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const bus of this.conns.values()) {
      try { await bus.nc.drain(); } catch { /* tolerate half-closed */ }
    }
    this.conns.clear();
  }
}
