// 🟡 INFRASTRUCTURE LAYER — next-UX P3 board PG read-model PROJECTOR (wiring 04-work.md N5).
//
// OPERATOR DECISION 2026-06-06: KV stays system-of-record; this consumer projects each
// `t.<ws>.agents.board.task.updated` event (Board.ts:57, emitted on every create/update) into the
// PG read-model — OFF the hot path; the KV write never waits on PG.
//
// BOARD-ON-RECORDS Stage A (2026-06-12): the read-model is TASK RECORDS now — one workspace.record
// row per task (object_type='task', managed; state → the generic status column; the rest in fields —
// modules/board/domain/taskRecordType.ts). The bespoke workspace.board_task table is DROPPED
// (mig 260). Upserts key on the mig-259 partial UNIQUE expression index over fields->>'task_id',
// LAST-WRITER-WINS by the task's updatedAt (stored as fields->>'task_updated_at', ISO text — same
// tri-state guard as before). Every projected write also lands a record_event, so tasks get the
// records timeline for free.
//
// Mirrors CostConsumer (modules/cost/infrastructure/CostConsumer.ts): each workspace is its own NATS
// account (WS-ISO PR4), so we hold one connection per workspace using that account's creds + a DURABLE
// JetStream consumer on the AGENT_BOARD stream (filter `t.<ws>.agents.board.task.updated`). Durable so
// the in-sandbox js.publish gets a PubAck (no timeout) AND events survive a consumer restart (replay).
//
// Idempotent: the upsert is keyed on task_id and LAST-WRITER-WINS by the task's updatedAt, so
// at-least-once redelivery (and out-of-order delivery) converge to the newest state. The projection
// (`apply`) is db-only + RLS-scoped via runInWorkspace — it's the verifiable core (real-PG tested).

import { Database, decryptSecret, generateUser, withSuperuserClient, natsConnectionDefaults } from '@nomik/platform';
import { connect, credsAuthenticator, StringCodec, AckPolicy, DeliverPolicy, type NatsConnection } from 'nats';
import type { Logger } from 'winston';
import { DefineObjectTypeUseCase } from '../../records/application/RecordUseCases';
import { PostgresRecordsRepository } from '../../records/infrastructure/PostgresRecordsRepository';
import { TASK_FIELD_DEFS, TASK_OBJECT_TYPE_KEY, TASK_OBJECT_TYPE_LABEL, TASK_TYPE_SENTINEL_KEY, buildTaskFields } from '../domain/taskRecordType';

const sc = StringCodec();

// Declared in runtime-api's per-workspace bootstrap (gateway agentStreams) AND re-declared here
// (idempotent) — the projector can attach before runtime-api has ever opened the workspace.
const BOARD_STREAM = 'AGENT_BOARD';
const BOARD_DURABLE = 'board_projector';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The wire shape we read (Board.ts BoardTaskUpdatedEvent carries the FULL canonical task —
// workspaces-api can't import runtime-api types). Parsed defensively; a malformed event is skipped,
// never crashes the loop. B0: the mirror is LOSSLESS on the durable task fields (details/acceptance/
// deps/reviewers/artifacts); only the KV `log` stays behind (the record_event timeline replaces it).
interface BoardTaskEvent {
  workspaceId?: string;
  task?: {
    id?: string; channelId?: string; title?: string; state?: string; priority?: string;
    owners?: string[]; createdBy?: string; parentTaskId?: string; workflowRunId?: string;
    goalId?: string; createdAt?: string; updatedAt?: string;
    details?: string; acceptanceCriteria?: string[]; dependsOn?: string[];
    reviewers?: string[]; artifacts?: string[];
  };
}

interface Closable { close: () => Promise<void | Error> }
interface WorkspaceConn { workspaceId: string; nc: NatsConnection; msgs: Closable }

export class BoardTaskProjector {
  private conns: WorkspaceConn[] = [];
  private inFlight = new Map<string, Promise<void>>();
  private running = false;

  constructor(
    private readonly db: Database,
    private readonly natsUrl: string,
    private readonly operatorSeed: string,
    private readonly logger: Logger,
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const r = await withSuperuserClient((c) =>
      c.query<{ id: string; seedCiphertext: string }>(
        // is_archived = false: an archived workspace's NATS account is reaped by
        // the teardown sweeper, so projecting its board would only auth-violate.
        `SELECT id, nats_account_seed_ciphertext AS "seedCiphertext"
           FROM workspace.workspaces
           WHERE nats_account_seed_ciphertext IS NOT NULL
             AND is_archived = false`,
      ),
    );
    if (r === null) {
      this.logger.info?.('board projector: SUPERUSER_DATABASE_URL not set — skip enumeration');
      return;
    }
    const results = await Promise.allSettled(r.rows.map((row) => this.attachWorkspace(row.id, row.seedCiphertext)));
    let opened = 0;
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'fulfilled') opened++;
      else this.logger.warn?.('board projector: failed to attach workspace', {
        workspaceId: r.rows[i]?.id,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
    this.logger.info?.('board projector started', { workspaces: opened });
  }

  async attachWorkspaceById(workspaceId: string): Promise<void> {
    if (!this.running) {
      this.logger.warn?.('board projector: attachWorkspaceById before start() — boot enum will reconcile', { workspaceId });
      return;
    }
    if (this.conns.some((c) => c.workspaceId === workspaceId)) return;
    const pending = this.inFlight.get(workspaceId);
    if (pending) { await pending; return; }
    const r = await withSuperuserClient((c) =>
      c.query<{ seedCiphertext: string }>(
        `SELECT nats_account_seed_ciphertext AS "seedCiphertext"
           FROM workspace.workspaces WHERE id = $1 AND nats_account_seed_ciphertext IS NOT NULL`,
        [workspaceId],
      ),
    );
    if (r === null || r.rows.length === 0) {
      this.logger.warn?.('board projector: cannot hot-add (no seed / SUPERUSER unset)', { workspaceId });
      return;
    }
    await this.attachWorkspace(workspaceId, r.rows[0]!.seedCiphertext);
    this.logger.info?.('board projector: workspace hot-attached', { workspaceId });
  }

  private async attachWorkspace(workspaceId: string, seedCiphertext: string): Promise<void> {
    if (this.conns.some((c) => c.workspaceId === workspaceId)) return;
    const pending = this.inFlight.get(workspaceId);
    if (pending) { await pending; return; }
    const job = this.attachWorkspaceUnchecked(workspaceId, seedCiphertext);
    this.inFlight.set(workspaceId, job);
    try { await job; } finally { this.inFlight.delete(workspaceId); }
  }

  private async attachWorkspaceUnchecked(workspaceId: string, seedCiphertext: string): Promise<void> {
    const accountSeed = decryptSecret(seedCiphertext, workspaceId);
    // Least-privilege: this user only CONSUMES the board subject + the JS plumbing — it publishes
    // nothing. Subject is scoped to this workspace's board tree.
    const user = await generateUser(accountSeed, `board-projector:${workspaceId}`, {
      name: `board-projector-${workspaceId}`,
      permissions: {
        pub: { allow: ['$JS.API.>', '$JS.ACK.>', '_INBOX.>'] },
        sub: { allow: [`t.${workspaceId}.agents.board.>`, '_INBOX.>'] },
      },
    });

    const nc = await connect({
      ...natsConnectionDefaults(),
      servers: this.natsUrl,
      name: `board-projector-${workspaceId}`,
      authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
      reconnect: true,
      maxReconnectAttempts: -1,
    });

    const jsm = await nc.jetstreamManager();
    const js = nc.jetstream();
    // Idempotent stream + durable consumer. Subjects scoped to the board tree across workspaces (the
    // account already isolates to this one). Re-declared here in case the projector attaches before
    // runtime-api opens the workspace (same posture as CostConsumer's AGENT_COST).
    await jsm.streams.add({
      name: BOARD_STREAM, subjects: ['t.*.agents.board.>'], storage: 'file',
      max_age: 7 * 24 * 60 * 60 * 1_000_000_000, max_bytes: 64 * 1024 * 1024, discard: 'old',
    } as never).catch(() => {});
    await jsm.consumers.add(BOARD_STREAM, {
      durable_name: BOARD_DURABLE,
      filter_subject: `t.${workspaceId}.agents.board.task.updated`,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      ack_wait: 30 * 1_000_000_000,
      max_deliver: 8,
      max_ack_pending: 256,
    } as never).catch(() => {});

    const consumer = await js.consumers.get(BOARD_STREAM, BOARD_DURABLE);
    const msgs = await consumer.consume();
    this.conns.push({ workspaceId, nc, msgs });
    // Self-eviction (DEEP-AUDIT-2026-06-15 §1.4): an erased workspace's account → auth-violation →
    // nc.closed() resolves; drop the conn instead of reconnect-storming a dead account
    // (maxReconnectAttempts:-1; previously reaped only at process stop()). Skipped during stop().
    void nc.closed().then(() => { if (this.running) void this.detachWorkspace(workspaceId); });

    void (async () => {
      for await (const m of msgs) {
        try {
          await this.applyRaw(m.data);
          m.ack();
        } catch (e: unknown) {
          this.logger.error?.('board projector handler error (will redeliver)', {
            workspaceId, error: e instanceof Error ? e.message : String(e),
          });
          m.nak(5_000);
        }
      }
    })();
  }

  private async applyRaw(data: Uint8Array): Promise<void> {
    let parsed: unknown;
    try { parsed = JSON.parse(sc.decode(data)); }
    catch { this.logger.warn?.('board projector: malformed payload (not JSON)'); return; }
    await this.apply(parsed);
  }

  /** Project one board.task.updated event into a TASK RECORD. RLS-scoped via runInWorkspace;
   *  last-writer-wins by the task's updatedAt so redelivery / out-of-order delivery converge. This is
   *  the verifiable core — db-only, no NATS. */
  async apply(event: unknown): Promise<void> {
    const ev = event as BoardTaskEvent;
    const t = ev?.task;
    if (!ev?.workspaceId || !t?.id || !t.channelId || !t.title || !t.state) {
      this.logger.warn?.('board projector: incomplete event (skip)', { taskId: t?.id });
      return;
    }
    const goalId = typeof t.goalId === 'string' && UUID_RE.test(t.goalId) ? t.goalId : null;
    const workflowRunId = typeof t.workflowRunId === 'string' && UUID_RE.test(t.workflowRunId) ? t.workflowRunId : null;
    const fields = buildTaskFields({
      taskId: t.id, channelId: t.channelId, title: t.title, goalId, workflowRunId,
      parentTaskId: t.parentTaskId ?? null, priority: t.priority ?? null,
      owners: Array.isArray(t.owners) ? t.owners : [],
      createdBy: t.createdBy ?? null, taskCreatedAt: t.createdAt ?? null, taskUpdatedAt: t.updatedAt ?? null,
      details: typeof t.details === 'string' ? t.details : null,
      acceptanceCriteria: Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : null,
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : null,
      reviewers: Array.isArray(t.reviewers) ? t.reviewers : null,
      artifacts: Array.isArray(t.artifacts) ? t.artifacts : null,
    });

    await this.db.runInWorkspace({ workspaceId: ev.workspaceId }, async () => {
      await this.ensureTaskType();
      // Upsert keyed on the mig-259 partial unique expression index; the DO UPDATE WHERE is the same
      // tri-state LWW guard as the old table (NULL updatedAt on either side → accept). The row + its
      // timeline event commit atomically; `xmax = 0` distinguishes a fresh insert from an update.
      await this.db.transaction(async (client) => {
        const r = await client.query<{ id: string; inserted: boolean }>(
          `INSERT INTO workspace.record (workspace_id, object_type, fields, status)
           VALUES (current_setting('app.current_workspace', true)::uuid, '${TASK_OBJECT_TYPE_KEY}', $1::jsonb, $2)
           ON CONFLICT ((fields->>'task_id')) WHERE object_type = '${TASK_OBJECT_TYPE_KEY}' DO UPDATE SET
             fields = EXCLUDED.fields, status = EXCLUDED.status, updated_at = now()
           WHERE record.fields->>'task_updated_at' IS NULL
              OR EXCLUDED.fields->>'task_updated_at' IS NULL
              OR EXCLUDED.fields->>'task_updated_at' >= record.fields->>'task_updated_at'
           RETURNING id, (xmax = 0) AS inserted`,
          [JSON.stringify(fields), t.state],
        );
        const row = r.rows[0];
        if (!row) return; // LWW guard rejected a stale event — converged, nothing to log
        await client.query(
          `INSERT INTO workspace.record_event (workspace_id, record_id, kind, actor_principal_id, payload)
           VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, NULL, $3::jsonb)`,
          [row.id, row.inserted ? 'created' : 'updated', JSON.stringify(row.inserted ? {} : { changed: ['state'], state: t.state })],
        );
      });
    });
  }

  /** Lazily provision the managed `task` object_type in the ACTIVE workspace — VERSION-AWARE: a
   *  stored def missing the B0 sentinel key predates the lossless-mirror fields, so it re-defines
   *  (add-only evolution; the closed schema would otherwise reject the new keys on upsert). */
  private async ensureTaskType(): Promise<void> {
    const r = await this.db.query<{ fields: Array<{ key?: string }> | null }>(
      `SELECT fields FROM workspace.object_type WHERE key = $1 AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [TASK_OBJECT_TYPE_KEY],
    );
    const stored = r.rows[0]?.fields;
    if (Array.isArray(stored) && stored.some((f) => f?.key === TASK_TYPE_SENTINEL_KEY)) return;
    await new DefineObjectTypeUseCase(new PostgresRecordsRepository(this.db, this.logger), this.logger).execute({
      key: TASK_OBJECT_TYPE_KEY, label: TASK_OBJECT_TYPE_LABEL,
      fields: [...TASK_FIELD_DEFS], system: true, managed: true,
    });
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
