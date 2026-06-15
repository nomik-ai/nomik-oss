// 🟡 INFRASTRUCTURE LAYER — workflows persistence (PG, RLS-scoped).
//
// One repo per workflow table family. Every read/write acquires an RLS-bound
// client via Database.acquireScopedClient({ workspaceId }) — same pattern as
// AutomationRunner (modules/connectors/AutomationRunner.ts) so cross-tenant
// leakage is impossible at the SQL layer (D50 — app role cannot bypass RLS).
//
// Surface (Phase 0 — CRUD only; runner uses these in Phase 1):
//   workflows
//     listByWorkspace, getById, getByIdWithVersion, create, update, archive
//   versions
//     getByVersion, latestVersion, insertVersion
//   runs
//     create, get, listByWorkspace, listPending, updateStatus, complete
//   step runs
//     insert, listByRun, latestAttempt

import { createHash, randomUUID } from 'node:crypto';
import { withSuperuserClient, type Database } from '@nomik/platform';
import type {
  CreateRunInput,
  CreateRunResult,
  CreateWorkflowInput,
  RunStatus,
  StepRunStatus,
  WorkflowRow,
  WorkflowRunRow,
  WorkflowSpec,
  WorkflowStepRunRow,
  WorkflowTriggerRow,
  WorkflowVersionRow,
} from '../domain/types';
import type { WorkflowRepository } from '../domain/WorkflowRepository';

function genWorkflowId(): string {
  return `wf_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function genRunId(): string {
  return `wfr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function genTriggerId(): string {
  return `wft_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function mapTriggerRow(r: Record<string, unknown>): WorkflowTriggerRow {
  return {
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    workflowId: r.workflow_id as string,
    kind: r.kind as 'webhook' | 'internal',
    matchSource: (r.match_source as string | null) ?? null,
    matchFilter: r.match_filter ?? null,
    webhookToken: (r.webhook_token as string | null) ?? null,
    enabled: r.enabled as boolean,
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: new Date(r.created_at as string),
  };
}

function specHash(spec: WorkflowSpec): string {
  // Hash on a canonical key-sorted JSON so cosmetic reorderings don't tick the version.
  return createHash('sha256').update(JSON.stringify(spec, Object.keys(spec).sort())).digest('hex');
}

// ── Row mappers (snake_case PG → camelCase TS) ───────────────────────────────

function mapWorkflowRow(r: Record<string, unknown>): WorkflowRow {
  return {
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    currentVersion: r.current_version as number,
    approvedVersion: (r.approved_version as number | null) ?? null,
    visibility: r.visibility as 'private',
    durability: r.durability as 'standard' | 'long_running',
    triggerKind: r.trigger_kind as WorkflowRow['triggerKind'],
    triggerConfig: r.trigger_config,
    nextRunAt: r.next_run_at ? new Date(r.next_run_at as string) : null,
    // Run aggregates — present only on the list path (LATERAL join); undefined
    // on single-row reads, so the card treats absence as "stats not loaded".
    runStats: r.total_runs !== undefined && r.total_runs !== null
      ? {
          total: Number(r.total_runs),
          success: Number(r.success_runs),
          failed: Number(r.failed_runs),
          lastRunAt: r.last_run_at ? new Date(r.last_run_at as string) : null,
          lastStatus: (r.last_run_status as RunStatus | null) ?? null,
        }
      : undefined,
    authorKind: r.author_kind as 'agent' | 'human',
    authorId: r.author_id as string,
    createdAt: new Date(r.created_at as string),
    updatedAt: new Date(r.updated_at as string),
    archivedAt: r.archived_at ? new Date(r.archived_at as string) : null,
  };
}

function mapVersionRow(r: Record<string, unknown>): WorkflowVersionRow {
  return {
    workflowId: r.workflow_id as string,
    version: r.version as number,
    workspaceId: r.workspace_id as string,
    spec: r.spec as WorkflowSpec,
    specHash: r.spec_hash as string,
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string),
  };
}

function mapRunRow(r: Record<string, unknown>): WorkflowRunRow {
  return {
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    workflowId: r.workflow_id as string,
    version: r.version as number,
    status: r.status as RunStatus,
    triggerSource: r.trigger_source as string,
    triggerPayload: r.trigger_payload,
    inputs: (r.inputs as Record<string, unknown>) ?? {},
    outputs: (r.outputs as Record<string, unknown> | null) ?? null,
    currentStepId: (r.current_step_id as string | null) ?? null,
    costUsdCents: r.cost_usd_cents as number,
    startedAt: new Date(r.started_at as string),
    completedAt: r.completed_at ? new Date(r.completed_at as string) : null,
    wakeAt: r.wake_at ? new Date(r.wake_at as string) : null,
    error: (r.error as WorkflowRunRow['error']) ?? null,
    goalId: (r.goal_id as string | null) ?? null,
  };
}

function mapStepRunRow(r: Record<string, unknown>): WorkflowStepRunRow {
  return {
    id: String(r.id),
    workspaceId: r.workspace_id as string,
    runId: r.run_id as string,
    stepId: r.step_id as string,
    attempt: r.attempt as number,
    kind: r.kind as string,
    status: r.status as StepRunStatus,
    inputs: r.inputs,
    output: r.output,
    error: (r.error as WorkflowStepRunRow['error']) ?? null,
    startedAt: new Date(r.started_at as string),
    completedAt: r.completed_at ? new Date(r.completed_at as string) : null,
    costUsdCents: r.cost_usd_cents as number,
  };
}

// ── Repository ───────────────────────────────────────────────────────────────
// CreateWorkflowInput / CreateRunInput / CreateRunResult moved to domain/types.ts
// (W9) so the domain WorkflowRepository interface can reference them.

export class PostgresWorkflowRepository implements WorkflowRepository {
  constructor(private readonly db: Database) {}

  // ── workflows ──────────────────────────────────────────────────────────

  async listByWorkspace(workspaceId: string, opts: { includeArchived?: boolean } = {}): Promise<WorkflowRow[]> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const where = opts.includeArchived ? '' : 'WHERE w.archived_at IS NULL';
      // Enrich each row with run aggregates so the card can show "12 runs ·
      // 10 ✓ · 2 ✗ · last 2h ago" without an N+1 fetch per workflow. The
      // LATERAL runs once per workflow over its own run rows (indexed on
      // workflow_id); cheap at list scale. 'success' is the only success
      // terminal; failed/timed_out/budget_exceeded are the failure terminals.
      const r = await client.query(
        `SELECT w.*,
                rs.total_runs, rs.success_runs, rs.failed_runs, rs.last_run_at, rs.last_run_status
           FROM workspace.workflow w
           LEFT JOIN LATERAL (
             SELECT count(*)                                                                  AS total_runs,
                    count(*) FILTER (WHERE status = 'success')                                AS success_runs,
                    count(*) FILTER (WHERE status IN ('failed','timed_out','budget_exceeded')) AS failed_runs,
                    max(started_at)                                                            AS last_run_at,
                    (SELECT status FROM workspace.workflow_run r2
                       WHERE r2.workflow_id = w.id ORDER BY started_at DESC NULLS LAST LIMIT 1) AS last_run_status
               FROM workspace.workflow_run r WHERE r.workflow_id = w.id
           ) rs ON true
           ${where}
          ORDER BY w.updated_at DESC`,
      );
      return r.rows.map(mapWorkflowRow);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async getById(workspaceId: string, id: string): Promise<WorkflowRow | null> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(`SELECT * FROM workspace.workflow WHERE id = $1`, [id]);
      return r.rows[0] ? mapWorkflowRow(r.rows[0]) : null;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Atomic create: workflow row at version=1 + its first version row.
   *  approved_version is 1 when `input.approved` (auto-promoted: human-direct
   *  create, or an oracle/admin holding workflows.write) and NULL otherwise (a
   *  propose-only agent's create lands inert until a human promotes v1). */
  async create(input: CreateWorkflowInput): Promise<{ workflow: WorkflowRow; version: WorkflowVersionRow }> {
    const { workspaceId, spec, authorKind, authorId, approved } = input;
    const id = spec.id ?? genWorkflowId();
    // Inject the (possibly server-minted) id so the persisted version spec is self-consistent
    // with workflow.id — the schema now allows an id-less spec on the wire (server assigns one),
    // but the stored blob must always carry its own id, as it did when the field was required.
    const storedSpec = spec.id ? spec : { ...spec, id };
    const hash = specHash(storedSpec);
    const triggerKind = spec.trigger.kind;
    const triggerConfig = spec.trigger;

    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      await client.query('BEGIN');
      const wfRes = await client.query(
        `INSERT INTO workspace.workflow
           (id, workspace_id, name, description, current_version, approved_version,
            visibility, durability, trigger_kind, trigger_config,
            author_kind, author_id)
         VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          id,
          workspaceId,
          spec.name,
          spec.description ?? null,
          approved ? 1 : null,
          spec.visibility ?? 'private',
          spec.durability ?? 'standard',
          triggerKind,
          triggerConfig,
          authorKind,
          authorId,
        ],
      );
      const verRes = await client.query(
        `INSERT INTO workspace.workflow_version
           (workflow_id, version, workspace_id, spec, spec_hash, created_by)
         VALUES ($1, 1, $2, $3, $4, $5)
         RETURNING *`,
        [id, workspaceId, storedSpec, hash, authorId],
      );
      await client.query('COMMIT');
      return {
        workflow: mapWorkflowRow(wfRes.rows[0]),
        version: mapVersionRow(verRes.rows[0]),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Atomic update: insert new version row + bump current_version. Idempotent on
   *  `spec_hash` — same content → returns existing version, no new row.
   *
   *  Governance gate (migration 194): when `input.approved` the new version is
   *  promoted live (approved_version → new, live trigger config rewritten,
   *  next_run_at reset for schedules so the scheduler re-arms the new cron). When
   *  NOT approved (a propose-only agent), ONLY current_version bumps + the version
   *  row is written — approved_version and the denormalized trigger config stay at
   *  the prior approved spec, so the live workflow keeps running the approved
   *  version until a human promotes the pending one. */
  async update(input: CreateWorkflowInput): Promise<{ workflow: WorkflowRow; version: WorkflowVersionRow }> {
    const { workspaceId, spec, authorId, approved } = input;
    if (!spec.id) throw new Error('update requires spec.id');
    const hash = specHash(spec);

    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      await client.query('BEGIN');
      const dup = await client.query(
        `SELECT v.version FROM workspace.workflow_version v
          WHERE v.workflow_id = $1 AND v.spec_hash = $2
          ORDER BY v.version DESC LIMIT 1`,
        [spec.id, hash],
      );
      if (dup.rows[0]) {
        await client.query('COMMIT');
        return {
          workflow: (await this.getById(workspaceId, spec.id))!,
          version: mapVersionRow(
            (await client.query(
              `SELECT * FROM workspace.workflow_version WHERE workflow_id = $1 AND version = $2`,
              [spec.id, dup.rows[0].version],
            )).rows[0],
          ),
        };
      }

      // Defense-in-depth (§2.O) on every branch: the FORCE-RLS policy already
      // isolates this, but if the GUC ever drifts (D50 releaseScopedClient reset
      // hazard) an id-only predicate could cross tenants. Pin workspace_id to the
      // GUC explicitly so a wrong/empty context writes 0 rows. (oauthRefresh.ts:151)
      const wfRes = approved
        ? await client.query(
            // Approved write — promote live: bump current_version, move
            // approved_version to it, rewrite the denormalized live trigger
            // config, and reset next_run_at for schedules so the scheduler
            // re-arms the (possibly changed) cron forward without replaying.
            `UPDATE workspace.workflow
                SET name = $1, description = $2,
                    current_version = current_version + 1,
                    approved_version = current_version + 1,
                    durability = $3, trigger_kind = $4, trigger_config = $5,
                    next_run_at = CASE WHEN $4 = 'schedule' THEN NULL ELSE next_run_at END,
                    updated_at = now()
              WHERE id = $6
                AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
              RETURNING *`,
            [
              spec.name,
              spec.description ?? null,
              spec.durability ?? 'standard',
              spec.trigger.kind,
              spec.trigger,
              spec.id,
            ],
          )
        : await client.query(
            // Gated (propose-only) write — PENDING: bump current_version + write
            // the version row only. approved_version, name/description/durability,
            // and the live trigger config are LEFT at the prior approved spec, so
            // the running workflow is untouched until a human Approves (promote).
            `UPDATE workspace.workflow
                SET current_version = current_version + 1,
                    updated_at = now()
              WHERE id = $1
                AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
              RETURNING *`,
            [spec.id],
          );
      if (!wfRes.rows[0]) {
        await client.query('ROLLBACK');
        throw new Error(`workflow not found: ${spec.id}`);
      }
      const newVersion = wfRes.rows[0].current_version as number;
      const verRes = await client.query(
        `INSERT INTO workspace.workflow_version
           (workflow_id, version, workspace_id, spec, spec_hash, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [spec.id, newVersion, workspaceId, spec, hash, authorId],
      );
      await client.query('COMMIT');
      return { workflow: mapWorkflowRow(wfRes.rows[0]), version: mapVersionRow(verRes.rows[0]) };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Promote a pending version live — the card.workflow_diff "Approve" (and the
   *  only thing that activates a propose-only agent's edit). Moves approved_version
   *  to `version` and rewrites the denormalized live trigger config from that
   *  version's stored spec, resetting next_run_at for schedules so the scheduler
   *  arms the (possibly new) cron forward without replaying. Idempotent — promoting
   *  the already-approved version is a harmless rewrite. Returns the updated row,
   *  or null if the workflow (or that version) doesn't exist / is archived. */
  async promote(workspaceId: string, workflowId: string, version: number): Promise<WorkflowRow | null> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const ver = await client.query(
        `SELECT spec FROM workspace.workflow_version WHERE workflow_id = $1 AND version = $2`,
        [workflowId, version],
      );
      if (!ver.rows[0]) return null;
      const spec = ver.rows[0].spec as WorkflowSpec;
      const r = await client.query(
        `UPDATE workspace.workflow
            SET approved_version = $2,
                name = $3, description = $4, durability = $5,
                trigger_kind = $6, trigger_config = $7,
                next_run_at = CASE WHEN $6 = 'schedule' THEN NULL ELSE next_run_at END,
                updated_at = now()
          WHERE id = $1 AND archived_at IS NULL
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
          RETURNING *`,
        [
          workflowId,
          version,
          spec.name,
          spec.description ?? null,
          spec.durability ?? 'standard',
          spec.trigger.kind,
          spec.trigger,
        ],
      );
      return r.rows[0] ? mapWorkflowRow(r.rows[0]) : null;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async archive(workspaceId: string, id: string): Promise<boolean> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `UPDATE workspace.workflow SET archived_at = now()
          WHERE id = $1 AND archived_at IS NULL
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid`,
        [id],
      );
      return (r.rowCount ?? 0) > 0;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  // ── versions ───────────────────────────────────────────────────────────

  async getVersion(workspaceId: string, workflowId: string, version: number): Promise<WorkflowVersionRow | null> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `SELECT * FROM workspace.workflow_version WHERE workflow_id = $1 AND version = $2`,
        [workflowId, version],
      );
      return r.rows[0] ? mapVersionRow(r.rows[0]) : null;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Event-driven ingress (WorkflowEventTrigger): every active webhook-triggered
   *  workflow in this workspace whose declared trigger `source` matches one of the
   *  candidate identities derived from an inbound event (its precise `sourceEvent`
   *  + coarse `type`). `trigger_config` is the single source of truth for a
   *  workflow's own trigger, so this needs no separate trigger-index sync; the
   *  partial index idx_workflow_ws_trigger_kind backs the per-workspace scan and
   *  the candidate set is tiny. Returns the per-workflow `filter` (declarative
   *  payload predicate) so the consumer can narrow before firing. */
  async findWebhookWorkflowsForSource(
    workspaceId: string,
    sources: string[],
  ): Promise<Array<{ workflowId: string; filter: unknown }>> {
    if (sources.length === 0) return [];
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query<{ id: string; filter: unknown }>(
        `SELECT id, trigger_config->'filter' AS filter
           FROM workspace.workflow
          WHERE trigger_kind = 'webhook'
            AND archived_at IS NULL
            AND approved_version IS NOT NULL
            AND trigger_config->>'source' = ANY($1::text[])`,
        [sources],
      );
      return r.rows.map((row) => ({ workflowId: row.id, filter: row.filter ?? null }));
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  // ── triggers (migration 174 — public hook URLs + multi-trigger) ──────────

  async createTrigger(input: {
    workspaceId: string;
    workflowId: string;
    kind: 'webhook' | 'internal';
    matchSource?: string | null;
    matchFilter?: unknown;
    webhookToken?: string | null;
    webhookSecretCiphertext?: string | null;
    createdBy: string;
  }): Promise<WorkflowTriggerRow> {
    const id = genTriggerId();
    const client = await this.db.acquireScopedClient({ workspaceId: input.workspaceId });
    try {
      const r = await client.query(
        `INSERT INTO workspace.workflow_trigger
           (id, workspace_id, workflow_id, kind, match_source, match_filter,
            webhook_token, webhook_secret_ciphertext, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [
          id, input.workspaceId, input.workflowId, input.kind,
          input.matchSource ?? null, input.matchFilter ?? null,
          input.webhookToken ?? null, input.webhookSecretCiphertext ?? null,
          input.createdBy,
        ],
      );
      return mapTriggerRow(r.rows[0]);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async listTriggersForWorkflow(workspaceId: string, workflowId: string): Promise<WorkflowTriggerRow[]> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `SELECT * FROM workspace.workflow_trigger WHERE workflow_id = $1 ORDER BY created_at ASC`,
        [workflowId],
      );
      return r.rows.map(mapTriggerRow);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Delete a trigger — the remediation for a leaked webhook URL/secret (the
   *  public URL stops resolving immediately, getTriggerByToken → null → 404).
   *  Scoped to the workflow + RLS. Returns true iff a row was removed. */
  async deleteTrigger(workspaceId: string, workflowId: string, triggerId: string): Promise<boolean> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `DELETE FROM workspace.workflow_trigger
          WHERE id = $1 AND workflow_id = $2
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid`,
        [triggerId, workflowId],
      );
      return (r.rowCount ?? 0) > 0;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Public-hook lookup. The unauthenticated /v1/hooks/wf/:token route has NO
   *  workspace context, so the globally-UNIQUE webhook_token is the bootstrap:
   *  resolve it via superuser, and the row's workspace_id IS the tenant binding
   *  (never trust a workspaceId in the request body). Returns the encrypted HMAC
   *  secret for verification — this never leaves the server. Returns null when
   *  no superuser URL is configured (dev) or the token is unknown/disabled. */
  async getTriggerByToken(token: string): Promise<{
    id: string;
    workspaceId: string;
    workflowId: string;
    matchFilter: unknown;
    webhookSecretCiphertext: string | null;
    enabled: boolean;
  } | null> {
    const r = await withSuperuserClient((c) =>
      c.query<Record<string, unknown>>(
        `SELECT id, workspace_id, workflow_id, match_filter, webhook_secret_ciphertext, enabled
           FROM workspace.workflow_trigger
          WHERE webhook_token = $1`,
        [token],
      ),
    );
    if (!r || !r.rows[0]) return null;
    const row = r.rows[0];
    return {
      id: row.id as string,
      workspaceId: row.workspace_id as string,
      workflowId: row.workflow_id as string,
      matchFilter: row.match_filter ?? null,
      webhookSecretCiphertext: (row.webhook_secret_ciphertext as string | null) ?? null,
      enabled: row.enabled as boolean,
    };
  }

  async listVersions(workspaceId: string, workflowId: string): Promise<WorkflowVersionRow[]> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `SELECT * FROM workspace.workflow_version
          WHERE workflow_id = $1
          ORDER BY version DESC`,
        [workflowId],
      );
      return r.rows.map(mapVersionRow);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  // ── runs ───────────────────────────────────────────────────────────────

  async createRun(input: CreateRunInput): Promise<CreateRunResult> {
    const id = genRunId();
    const client = await this.db.acquireScopedClient({ workspaceId: input.workspaceId });
    try {
      // Fast path — no idempotency key: a plain insert (manual/scheduled/sub-
      // workflow runs that have no external delivery to dedup against).
      if (!input.idemKey) {
        return { run: await this.insertRunRow(client, id, input), deduped: false };
      }

      // At-most-once path. The workflow_run_idem row is the LOCK: we INSERT it
      // first (pointing at the run id we're about to create) ON CONFLICT DO
      // NOTHING. A concurrent duplicate delivery blocks on the PK until we
      // commit, then loses the conflict and returns the run WE created — so a
      // re-delivered webhook can never double-fire a money-moving workflow.
      await client.query('BEGIN');
      try {
        const claim = await client.query<{ run_id: string }>(
          `INSERT INTO workspace.workflow_run_idem (workspace_id, idem_key, run_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (workspace_id, idem_key) DO NOTHING
           RETURNING run_id`,
          [input.workspaceId, input.idemKey, id],
        );
        if (claim.rowCount && claim.rows[0]) {
          const run = await this.insertRunRow(client, id, input);
          await client.query('COMMIT');
          return { run, deduped: false };
        }
        // Lost the claim — an earlier delivery already created the run. Return it.
        const existing = await client.query<Record<string, unknown>>(
          `SELECT r.* FROM workspace.workflow_run r
             JOIN workspace.workflow_run_idem i ON i.run_id = r.id
            WHERE i.workspace_id = $1 AND i.idem_key = $2`,
          [input.workspaceId, input.idemKey],
        );
        await client.query('COMMIT');
        if (existing.rows[0]) return { run: mapRunRow(existing.rows[0]), deduped: true };
        // Idem row present but its run is gone — runs are append-only audit
        // rows (never individually deleted), so this is corruption, not a race.
        // Fail loud rather than silently double-fire.
        throw new Error(`workflow_run_idem points at a missing run for idem_key=${input.idemKey}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Release an idempotency claim. Used ONLY when a run was created but its
   *  dispatch message never enqueued (publish failed) — without this, the
   *  committed idem row dedups every redelivery of the same external event
   *  against a run that will never execute, silently dropping the event. The
   *  failed run row stays as an audit record (runs are append-only); a retry
   *  re-claims under a fresh run id. */
  async deleteIdem(workspaceId: string, idemKey: string): Promise<void> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      await client.query(
        `DELETE FROM workspace.workflow_run_idem
          WHERE idem_key = $1
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid`,
        [idemKey],
      );
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Insert one workflow_run row on the given (possibly in-transaction) client. */
  private async insertRunRow(
    client: Awaited<ReturnType<Database['acquireScopedClient']>>,
    id: string,
    input: CreateRunInput,
  ): Promise<WorkflowRunRow> {
    const r = await client.query(
      `INSERT INTO workspace.workflow_run
         (id, workspace_id, workflow_id, version, status, trigger_source, trigger_payload, inputs, goal_id)
       VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8)
       RETURNING *`,
      [
        id,
        input.workspaceId,
        input.workflowId,
        input.version,
        input.triggerSource,
        input.triggerPayload ?? null,
        input.inputs ?? {},
        input.goalId ?? null,
      ],
    );
    return mapRunRow(r.rows[0]);
  }

  async getRun(workspaceId: string, runId: string): Promise<WorkflowRunRow | null> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(`SELECT * FROM workspace.workflow_run WHERE id = $1`, [runId]);
      return r.rows[0] ? mapRunRow(r.rows[0]) : null;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async listRunsByWorkspace(
    workspaceId: string,
    opts: { workflowId?: string; status?: RunStatus; limit?: number } = {},
  ): Promise<WorkflowRunRow[]> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const params: unknown[] = [];
      const where: string[] = [];
      if (opts.workflowId) {
        params.push(opts.workflowId);
        where.push(`workflow_id = $${params.length}`);
      }
      if (opts.status) {
        params.push(opts.status);
        where.push(`status = $${params.length}`);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      params.push(opts.limit ?? 50);
      const r = await client.query(
        `SELECT * FROM workspace.workflow_run ${whereSql}
          ORDER BY started_at DESC LIMIT $${params.length}`,
        params,
      );
      return r.rows.map(mapRunRow);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Atomically claim a run for resume: flip status `fromStatus` → 'pending' iff
   *  the row is STILL in `fromStatus`. TOCTOU-safe across replicas (the conditional
   *  UPDATE is the lock) — only one caller wins, so a gated/waiting run can't be
   *  double-dispatched. wake_at / current_step_id are left untouched (preserved for
   *  the resume). Returns true iff this caller claimed it. */
  async claimForResume(workspaceId: string, runId: string, fromStatus: RunStatus): Promise<boolean> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `UPDATE workspace.workflow_run SET status = 'pending'
          WHERE id = $1 AND status = $2
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
          RETURNING id`,
        [runId, fromStatus],
      );
      return r.rowCount === 1;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Atomically mark a step as running — ONLY if the run is still runnable
   *  (status pending|running). Returns false when the run was cancelled (or
   *  otherwise left the runnable set) since the last step: the per-step status
   *  write IS the cancellation checkpoint, race-free in a single statement (no
   *  read-then-write window for a concurrent cancel to be clobbered). */
  async markStepRunning(workspaceId: string, runId: string, stepId: string): Promise<boolean> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `UPDATE workspace.workflow_run SET status = 'running', current_step_id = $2
          WHERE id = $1 AND status IN ('pending', 'running')
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
          RETURNING id`,
        [runId, stepId],
      );
      return r.rowCount === 1;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Durable-wait sweeper (gap F): runs parked on a long wait whose wake_at has
   *  passed. The scheduler re-dispatches each so it resumes at its wait step. */
  async listDueWaits(workspaceId: string, limit = 100): Promise<WorkflowRunRow[]> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `SELECT * FROM workspace.workflow_run
          WHERE status = 'waiting' AND wake_at IS NOT NULL AND wake_at <= now()
          ORDER BY wake_at ASC
          LIMIT $1`,
        [limit],
      );
      return r.rows.map(mapRunRow);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  /** Used by the runner's pump to find work that crashed mid-flight. */
  async listLiveRuns(workspaceId: string): Promise<WorkflowRunRow[]> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `SELECT * FROM workspace.workflow_run
          WHERE status IN ('pending','running')
          ORDER BY started_at ASC`,
      );
      return r.rows.map(mapRunRow);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async setRunStatus(
    workspaceId: string,
    runId: string,
    status: RunStatus,
    patch: { currentStepId?: string | null; error?: WorkflowRunRow['error']; outputs?: Record<string, unknown>; wakeAt?: Date | null } = {},
  ): Promise<void> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const sets: string[] = ['status = $1'];
      const params: unknown[] = [status];
      if ('currentStepId' in patch) {
        params.push(patch.currentStepId ?? null);
        sets.push(`current_step_id = $${params.length}`);
      }
      if (patch.error !== undefined) {
        params.push(patch.error);
        sets.push(`error = $${params.length}`);
      }
      if (patch.outputs !== undefined) {
        params.push(patch.outputs);
        sets.push(`outputs = $${params.length}`);
      }
      // Durable wait (gap F): set on suspend (status='waiting'), clear on resume.
      if ('wakeAt' in patch) {
        params.push(patch.wakeAt ?? null);
        sets.push(`wake_at = $${params.length}`);
      }
      const terminal: RunStatus[] = ['success', 'failed', 'timed_out', 'budget_exceeded', 'cancelled'];
      if (terminal.includes(status)) sets.push(`completed_at = now()`);

      params.push(runId);
      await client.query(
        `UPDATE workspace.workflow_run SET ${sets.join(', ')}
          WHERE id = $${params.length}
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid`,
        params,
      );
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async addRunCost(workspaceId: string, runId: string, deltaCents: number): Promise<void> {
    if (deltaCents <= 0) return;
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      await client.query(
        `UPDATE workspace.workflow_run SET cost_usd_cents = cost_usd_cents + $1
          WHERE id = $2
            AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid`,
        [deltaCents, runId],
      );
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  // ── step runs ──────────────────────────────────────────────────────────

  async insertStepRun(input: {
    workspaceId: string;
    runId: string;
    stepId: string;
    attempt: number;
    kind: string;
    status: StepRunStatus;
    inputs?: unknown;
    output?: unknown;
    error?: WorkflowStepRunRow['error'];
    completedAt?: Date | null;
    costUsdCents?: number;
  }): Promise<WorkflowStepRunRow> {
    const client = await this.db.acquireScopedClient({ workspaceId: input.workspaceId });
    try {
      const r = await client.query(
        `INSERT INTO workspace.workflow_step_run
           (workspace_id, run_id, step_id, attempt, kind, status,
            inputs, output, error, completed_at, cost_usd_cents)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          input.workspaceId,
          input.runId,
          input.stepId,
          input.attempt,
          input.kind,
          input.status,
          input.inputs ?? null,
          input.output ?? null,
          input.error ?? null,
          input.completedAt ?? null,
          input.costUsdCents ?? 0,
        ],
      );
      return mapStepRunRow(r.rows[0]);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async listStepRuns(workspaceId: string, runId: string): Promise<WorkflowStepRunRow[]> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `SELECT * FROM workspace.workflow_step_run WHERE run_id = $1 ORDER BY started_at ASC, id ASC`,
        [runId],
      );
      return r.rows.map(mapStepRunRow);
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }

  async latestAttempt(workspaceId: string, runId: string, stepId: string): Promise<WorkflowStepRunRow | null> {
    const client = await this.db.acquireScopedClient({ workspaceId });
    try {
      const r = await client.query(
        `SELECT * FROM workspace.workflow_step_run
          WHERE run_id = $1 AND step_id = $2
          ORDER BY attempt DESC LIMIT 1`,
        [runId, stepId],
      );
      return r.rows[0] ? mapStepRunRow(r.rows[0]) : null;
    } finally {
      await this.db.releaseScopedClient(client);
    }
  }
}
