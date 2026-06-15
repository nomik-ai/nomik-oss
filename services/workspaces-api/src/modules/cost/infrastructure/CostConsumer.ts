// 🟡 INFRASTRUCTURE LAYER - WS3 NATS subscriber.
//
// Per locked decision §215: "Worker publishes `cost.recorded.<workspaceId>`
// (JetStream); the workspaces-api `cost` module subscribes and inserts."
//
// Architecture: each workspace is its own NATS account (WS-ISO PR4 P3). To
// consume ACROSS workspaces, we maintain one connection per workspace using
// each workspace's account creds (the same pattern as runtime-api's
// WorkspaceNatsPool). At boot, enumerate all workspaces, open a connection per
// workspace, and bind a DURABLE JetStream consumer on the AGENT_COST stream
// (filter `cost.recorded.<wsId>`). Durable (not core sub) so the worker's
// JetStream publish gets a PubAck (no timeout) and cost events survive a
// consumer restart — the durable replays its backlog on reattach.
//
// On message:
//   1. JSON.parse the payload (the @nomik/platform/events CostRecordedSchema
//      shape) → CostModule.recordEvent (zod-validates + inserts + cap eval).
//   2. If insert succeeded AND cap eval emitted envelopes (soft/hard), publish
//      each envelope to its subject (cost.cap.soft.<wsId> / cost.cap.hard.<wsId>)
//      ON THE SAME workspace connection (the worker's account can publish to
//      these — keeps the routing inside the workspace boundary).
//
// New workspaces: `attachWorkspaceById(wsId)` is the hot-add path, invoked by
// CreateWorkspaceUseCase post-commit (same duck-typed pattern as the connectors
// EventsBusPool). Idempotent — a re-attach is a no-op. If the hot-add misses
// (caller skipped it, process restarted mid-flight), the boot-time enumeration
// in start() reconciles. Before the hot-add existed, a workspace created after
// workspaces-api boot would silently accumulate cost.recorded.<wsId> messages
// in the JetStream backlog with no consumer subscribed — the ledger appeared
// frozen at zero rows until the next restart drained the backlog.

import { Database, decryptSecret, generateUser, withSuperuserClient, natsConnectionDefaults, currentTraceHeaders, withNatsTrace } from '@nomik/platform';
import { connect, credsAuthenticator, StringCodec, AckPolicy, DeliverPolicy, headers as natsHeaders, type NatsConnection } from 'nats';
import type { Logger } from 'winston';
import type { CostModule } from '../application/CostModule';
import type { CostStreamHub } from '../application/CostStreamHub';

const sc = StringCodec();

// Durable cost-ingest stream + consumer. The durable name is shared across workspaces because each
// workspace is its OWN NATS account (WS-ISO PR4 P3) — no cross-tenant collision. The stream is
// declared in runtime-api's per-workspace bootstrap; we re-declare it here (idempotent) because the
// cost consumer can attach before runtime-api has ever opened the workspace.
const COST_STREAM = 'AGENT_COST';
const COST_DURABLE = 'cost_consumer';

// The consumed JS message iterator — closable on shutdown (nats' ConsumerMessages.close()
// resolves to void | Error).
interface Closable { close: () => Promise<void | Error> }

interface WorkspaceConn {
  workspaceId: string;
  nc: NatsConnection;
  msgs: Closable;
}

export class CostConsumer {
  private conns: WorkspaceConn[] = [];
  // Per-workspace in-flight attach Promise so a hot-add concurrent with the
  // boot enumeration (or two concurrent hot-adds) coalesce on the same NATS
  // connection + JetStream consumer instead of racing and producing TWO
  // background pumps competing for the same durable's redelivery.
  private inFlight = new Map<string, Promise<void>>();
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly natsUrl: string,
    private readonly operatorSeed: string,
    private readonly module: CostModule,
    private readonly logger: Logger,
    // next-UX P3 (frame f16) — the in-process live-dashboard fan-out (SSE subscribers).
    private readonly stream: CostStreamHub
  ) {}

  // Enumerate every workspace, open a per-workspace NATS connection with that
  // workspace's account creds, subscribe to cost.recorded.*. Idempotent — calling
  // start() twice is a no-op once running.
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Enumerate workspaces via the bootstrap-superuser URL — the app role is
    // NOSUPERUSER NOBYPASSRLS so a no-context query returns 0 rows. The helper
    // returns null when SUPERUSER_DATABASE_URL is unset (quiet skip).
    const r = await withSuperuserClient((c) =>
      c.query<{ id: string; seedCiphertext: string }>(
        // is_archived = false: a soft-archived (D49) workspace's NATS account is
        // reaped by the teardown sweeper, so attaching a per-workspace subscriber
        // to it only logs an Authorization Violation. The runners already filter
        // archived; this pump must too.
        `SELECT id, nats_account_seed_ciphertext AS "seedCiphertext"
           FROM workspace.workspaces
           WHERE nats_account_seed_ciphertext IS NOT NULL
             AND is_archived = false`
      )
    );
    if (r === null) {
      this.logger.info?.('cost consumer: SUPERUSER_DATABASE_URL not set — skip enumeration');
      return;
    }

    // Phase E C7 — parallel attach (same rationale as EventsBusPool):
    // sequential `for` bottlenecks on the per-workspace NATS handshake;
    // Promise.allSettled tolerates per-workspace failures.
    const results = await Promise.allSettled(
      r.rows.map((row) => this.attachWorkspace(row.id, row.seedCiphertext)),
    );
    let opened = 0;
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'fulfilled') {
        opened++;
      } else {
        const err = result.reason as { message?: string } | Error | undefined;
        const errMsg = err instanceof Error ? err.message : (err?.message ?? String(err));
        this.logger.warn?.('cost consumer: failed to attach workspace', {
          workspaceId: r.rows[i]?.id,
          error: errMsg,
        });
      }
    }
    this.logger.info?.('cost consumer started', { workspaces: opened });
  }

  /** Hot-add a single workspace's cost subscription post-commit. Idempotent —
   *  if the workspace is already attached, or an attach is in-flight (from
   *  boot enum or a sibling hot-add), this awaits the existing attach instead
   *  of starting a duplicate. Bails with a warning if start() hasn't run yet;
   *  the boot enumeration will pick the workspace up when start() does run.
   *  Bails with a warning if the workspace has no NATS account seed (pre-WS-
   *  ISO row that hasn't been backfilled yet). */
  async attachWorkspaceById(workspaceId: string): Promise<void> {
    if (!this.running) {
      this.logger.warn?.('cost consumer: attachWorkspaceById called before start() — boot enumeration will reconcile', { workspaceId });
      return;
    }
    if (this.conns.some((c) => c.workspaceId === workspaceId)) {
      return;
    }
    const pending = this.inFlight.get(workspaceId);
    if (pending) {
      await pending;
      return;
    }
    const r = await withSuperuserClient((c) =>
      c.query<{ seedCiphertext: string }>(
        `SELECT nats_account_seed_ciphertext AS "seedCiphertext"
           FROM workspace.workspaces
          WHERE id = $1 AND nats_account_seed_ciphertext IS NOT NULL`,
        [workspaceId],
      ),
    );
    if (r === null) {
      this.logger.warn?.('cost consumer: SUPERUSER_DATABASE_URL not set — cannot hot-add', { workspaceId });
      return;
    }
    if (r.rows.length === 0) {
      this.logger.warn?.('cost consumer: workspace not found or has no NATS account seed', { workspaceId });
      return;
    }
    await this.attachWorkspace(workspaceId, r.rows[0]!.seedCiphertext);
    this.logger.info?.('cost consumer: workspace hot-attached', { workspaceId });
  }

  private async attachWorkspace(workspaceId: string, seedCiphertext: string): Promise<void> {
    if (this.conns.some((c) => c.workspaceId === workspaceId)) {
      return;
    }
    const pending = this.inFlight.get(workspaceId);
    if (pending) {
      await pending;
      return;
    }
    const job = this.attachWorkspaceUnchecked(workspaceId, seedCiphertext);
    this.inFlight.set(workspaceId, job);
    try {
      await job;
    } finally {
      this.inFlight.delete(workspaceId);
    }
  }

  private async attachWorkspaceUnchecked(workspaceId: string, seedCiphertext: string): Promise<void> {
    // Per-workspace account seed → mint a user → connect with that user's creds.
    // The user can publish/subscribe within this account's subject space only.
    const accountSeed = decryptSecret(seedCiphertext, workspaceId);
    // Least-privilege (AUDIT-3): this user only consumes the AGENT_COST durable
    // (cost.recorded.<ws>) and publishes cost.cap.{soft,hard}.<ws> envelopes —
    // all under the bare `cost.>` tree (NOT t.<ws>.>). Grant that tree + the
    // JetStream plumbing; deny everything else in the account (agents, chat,
    // workflows). $JS.API.* / $JS.ACK.* live outside cost.> so are explicit.
    const user = await generateUser(accountSeed, `cost-consumer:${workspaceId}`, {
      name: `cost-consumer-${workspaceId}`,
      permissions: {
        pub: { allow: ['cost.>', '$JS.API.>', '$JS.ACK.>', '_INBOX.>'] },
        sub: { allow: ['cost.>', '_INBOX.>'] },
      },
    });

    const nc = await connect({
      ...natsConnectionDefaults(),
      servers: this.natsUrl,
      name: `cost-consumer-${workspaceId}`,
      authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
      reconnect: true,
      maxReconnectAttempts: -1
    });

    // DURABLE JetStream ingest (WS3 §215). The worker JetStream-publishes cost.recorded.<ws>; we
    // read it from the AGENT_COST stream via a durable consumer. This is what gives the worker's
    // publish a PubAck (no more publish TIMEOUT) AND makes cost events survive a consumer restart —
    // on reattach the durable resumes from the last ack and replays the backlog (DeliverPolicy.All).
    // Inserts are idempotent (ON CONFLICT (event_id) DO NOTHING + a natural-key unique index), so
    // at-least-once redelivery is safe. Ensure the stream + consumer exist (idempotent).
    const jsm = await nc.jetstreamManager();
    const js = nc.jetstream();
    await jsm.streams.add({
      name: COST_STREAM, subjects: ['cost.recorded.>'], storage: 'file',
      max_age: 30 * 24 * 60 * 60 * 1_000_000_000, max_bytes: 256 * 1024 * 1024, discard: 'old',
    } as any).catch(() => {});
    await jsm.consumers.add(COST_STREAM, {
      durable_name: COST_DURABLE,
      filter_subject: `cost.recorded.${workspaceId}`,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      ack_wait: 30 * 1_000_000_000, // 30s — redeliver if a turn crashes mid-insert
      // SOTA Phase 3 (2026-05-30): bound redelivery + in-flight. Cost events
      // are billing-critical so max_deliver is generous (10), but bounded so a
      // truly poison event reaches NATS-level termination instead of looping
      // forever (was unlimited under NATS defaults).
      max_deliver: 10,
      max_ack_pending: 256,
    }).catch(() => {});

    const consumer = await js.consumers.get(COST_STREAM, COST_DURABLE);
    const msgs = await consumer.consume();
    this.conns.push({ workspaceId, nc, msgs });
    // Self-eviction (DEEP-AUDIT-2026-06-15 §1.4): when this workspace's account is erased the
    // auth-violation aborts the reconnect and nc.closed() resolves — drop the conn instead of leaving
    // it reconnect-storming a dead account (maxReconnectAttempts:-1; previously reaped only at process
    // stop()). Skipped during stop() (running=false → stop() owns the drain).
    void nc.closed().then(() => { if (this.running) void this.detachWorkspace(workspaceId); });

    // Background pump per workspace — never awaits the outer caller. ack on success/skip; nak with a
    // 5s backoff on an INFRA error so a transient DB blip redelivers instead of dropping a billing
    // event. (Validation errors are ack'd inside handle() — they're permanent, not worth retrying.)
    void (async () => {
      for await (const m of msgs) {
        // D-OBS-21 — continue the worker's cost.recorded publish trace so the
        // insert + cap-eval + soft/hard envelope publish chain shows as ONE
        // waterfall starting from the producing turn.
        await withNatsTrace(m, 'nats.handle.cost_recorded', async () => {
          try {
            await this.handle(workspaceId, nc, m.data);
            m.ack();
          } catch (e: any) {
            this.logger.error?.('cost consumer handler error (will redeliver)', {
              workspaceId, error: e?.message || String(e)
            });
            m.nak(5_000);
          }
        });
      }
    })();
  }

  private async handle(workspaceId: string, nc: NatsConnection, data: Uint8Array): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(sc.decode(data));
    } catch {
      this.logger.warn?.('cost consumer: malformed payload (not JSON)', { workspaceId });
      return;
    }

    // CostModule validates against CostRecordedSchema; throws on shape drift.
    // We surface those at warn-level so a misbehaving producer doesn't crash
    // the consumer loop.
    let result;
    try {
      result = await this.module.recordEvent(payload);
    } catch (e: any) {
      // ZodError = malformed / shape-drift event → permanent; skip (the caller ack's so it isn't
      // redelivered forever). Anything else (DB down, connection drop) is INFRA → rethrow so the
      // consume loop naks for redelivery — a durable billing ledger must not drop on a transient blip.
      const isValidation = e?.name === 'ZodError' || e?.constructor?.name === 'ZodError';
      if (isValidation) {
        this.logger.warn?.('cost consumer: invalid event (skipped)', { workspaceId, error: e?.message || String(e) });
        return;
      }
      throw e;
    }

    // next-UX P3 (frame f16) — fan the fresh turn out to live-dashboard SSE subscribers.
    // Fresh inserts only: a redelivery dedup (inserted:false) must not re-tick the dashboard.
    if (result.insert.inserted && result.insert.row) {
      const row = result.insert.row;
      this.stream.publish(workspaceId, {
        kind: 'turn',
        ts: row.ts.toISOString(),
        agentId: row.agentId,
        model: row.model,
        costUsd: Number(row.costUsd),
        tokensIn: row.tokensInput,
        tokensOut: row.tokensOutput,
        tokensCacheRead: row.tokensCacheRead,
        tokensCacheWrite: row.tokensCacheWrite,
      });
    }

    if (result.cap) {
      this.stream.publish(workspaceId, { kind: 'cap', state: result.cap.state, perWindow: result.cap.perWindow });

      // Publish soft/hard envelopes on the workspace's own connection. Subject
      // stays inside the workspace's account boundary (cost.cap.{soft|hard}.<wsId>).
      // runtime-api subscribes via its own per-workspace pool and routes cap.hard
      // to gateway.pauseWorkspaceAgents.
      for (const emit of result.cap.emit) {
        try {
          nc.publish(emit.subject, sc.encode(JSON.stringify(emit.envelope)), { headers: currentTraceHeaders(natsHeaders()) });
        } catch (e: any) {
          this.logger.warn?.('cost consumer: cap event publish failed', {
            workspaceId,
            subject: emit.subject,
            error: e?.message || String(e)
          });
        }
      }
    }
  }

  /** Close + drop one workspace's connection (its NATS account erased/reaped) so it stops
   *  reconnect-storming a dead account. Armed via nc.closed() at attach; also safe to call directly
   *  from a future erase path. Idempotent (no matching conn → no-op). DEEP-AUDIT-2026-06-15 §1.4. */
  async detachWorkspace(workspaceId: string): Promise<void> {
    const keep: WorkspaceConn[] = [];
    for (const c of this.conns) {
      if (c.workspaceId !== workspaceId) { keep.push(c); continue; }
      try { await c.msgs.close(); } catch { /* */ }
      try { await c.nc.drain(); } catch { /* */ }
    }
    this.conns = keep;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const c of this.conns) {
      try { await c.msgs.close(); } catch { /* */ }
      try { await c.nc.drain(); } catch { /* */ }
    }
    this.conns = [];
  }
}
