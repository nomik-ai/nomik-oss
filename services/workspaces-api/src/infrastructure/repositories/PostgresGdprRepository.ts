// 🟡 INFRASTRUCTURE LAYER - GDPR primitives (D6/D7 + WS-ISO acceptance bullet #5).
//
// `export` returns a JSON snapshot of every row the workspace owns (RLS-scoped so the
// query AUTOMATICALLY sees only the active workspace's rows — the same isolation
// guarantee the rest of the app gets); the vault entries surface key NAMES + audit
// timestamps only, never the encrypted ciphertext or plaintext value.
//
// `erase` hard-deletes the workspace across all planes in one call:
//   0. Runtime — RuntimeWorkspaceEraser tells runtime-api to terminate every running agent sandbox
//      container in the workspace (P1-20). MUST run before PG (runtime-api resolves the containers
//      from sandbox_sessions WHERE workspace_id, which the PG drop deletes). UNLIKE the agent-delete
//      teardown (P1-15) a failure here does NOT abort — see eraseWorkspace for the GDPR rationale.
//   1. Postgres — one transaction; workspace.workspaces FK cascades take
//      members/agents/vault, sandbox.* deleted explicitly first under the same
//      RLS context (no FK there by design — stale dev agent_id refs).
//   2. NATS    — NatsWorkspaceEraser drops every JetStream stream + KV bucket in
//      the workspace's account, THEN publishes $SYS.REQ.CLAIMS.DELETE to drop
//      the account JWT itself from the resolver (full mode + allow_delete) —
//      evicts every live conn signed by the account AND removes the residual
//      credential surface, closing the GDPR loop end-to-end.
//   3. Files   — WorkspaceFilesEraser rm -rf's the per-workspace filesystem tree.
//   4. Network — WorkspaceNetworkEraser removes the tenant Docker bridge (TENANT-NETWORK-ISOLATION).
//
// All erasers are graceful: a workspace created before PR4 P3 has no account
// creds (NATS returns `skipped`); a workspace with no agent activity has no FS
// tree (rm `force:true` is a no-op); a deployment without operator+sys creds
// runs pass-1 only (streams drop) and records pass-2 as not-configured. The PG
// drop happens regardless.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { NatsWorkspaceEraser } from '../erase/NatsWorkspaceEraser';
import { WorkspaceFilesEraser } from '../erase/WorkspaceFilesEraser';
import { WorkspaceNetworkEraser } from '../erase/WorkspaceNetworkEraser';
import { RuntimeWorkspaceEraser } from '../erase/RuntimeWorkspaceEraser';
import type { WorkspaceExport, EraseSummary, GdprRepository } from '../../domain/repositories/GdprRepository';

export type { WorkspaceExport, EraseSummary, GdprRepository } from '../../domain/repositories/GdprRepository';

export class PostgresGdprRepository implements GdprRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    // Optional erasers — when absent (legacy wiring), the PG drop still runs.
    private readonly natsEraser?: NatsWorkspaceEraser,
    private readonly filesEraser?: WorkspaceFilesEraser,
    private readonly networkEraser?: WorkspaceNetworkEraser,
    private readonly runtimeEraser?: RuntimeWorkspaceEraser,
  ) {}

  // Snapshot under the current workspace RLS context. The route requires owner role +
  // workspaceContext, so every query here transparently scopes to the active workspace.
  async exportWorkspace(workspaceId: string): Promise<WorkspaceExport> {
    const ws = await this.db.query(
      `SELECT id, name, description, type, status, owner_id, settings, visibility,
              created_at, updated_at, last_accessed_at, is_archived
       FROM workspace.workspaces WHERE id = $1`,
      [workspaceId]
    );
    // D45: members rows include context_prefs (per-workspace cognitive prefs). The
    // GLOBAL identity.principals.context_default is NOT included here — that's
    // personal data, exported via /v1/me/export-personal (accounts-api).
    const members = await this.db.query(
      `SELECT m.id, m.workspace_id, m.principal_id, p.type, p.user_id, p.agent_id,
              p.display_name, m.role, m.context_prefs, m.created_at
       FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
       WHERE m.workspace_id = $1
       ORDER BY m.created_at`,
      [workspaceId]
    );
    // Explicit `WHERE workspace_id = $1` on every cross-schema export query —
    // defense-in-depth on top of FORCEd RLS. Unscoped reads silently leak across
    // tenants whenever a privileged-role pool is involved (boot, migrations,
    // s2s paths without workspaceContext); the predicate keeps the export
    // packet correct regardless of the connection's role posture.
    const agents = await this.db.query(
      `SELECT id, name, description, type, status, priority, owner_id, workspace_id,
              config, tags, last_execution, runtime_session_id, runtime_container_id,
              created_at, updated_at
       FROM agent.agents WHERE workspace_id = $1`,
      [workspaceId]
    );
    const sandboxes = await this.db.query(
      `SELECT id, agent_id, workspace_id, status, configuration, container_id,
              workspace_path, created_at, updated_at, last_activity
       FROM sandbox.sandboxes WHERE workspace_id = $1`,
      [workspaceId]
    );
    const sessions = await this.db.query(
      `SELECT id, agent_id, sandbox_id, workspace_id, user_id, status,
              container_id, pty_id, shell, working_directory,
              terminal_cols, terminal_rows, created_at, updated_at
       FROM sandbox.sandbox_sessions WHERE workspace_id = $1`,
      [workspaceId]
    );
    // Vault: key NAMES + audit timestamps only — never ciphertext (worthless to export
    // anyway because the AAD is bound to this workspaceId) or plaintext.
    const vaultKeys = await this.db.query(
      `SELECT id, key_name, created_at, created_by_principal_id, updated_at, updated_by_principal_id
       FROM workspace.vault_secrets WHERE workspace_id = $1`,
      [workspaceId]
    );

    // WS6 — knowledge_item + knowledge_promotion. Embedding column dropped from the
    // projection — it's inference output that the user can re-derive from title/body,
    // NOT primary content. Standards (type='standard') are workspace-binding and
    // included for sovereignty.
    const knowledgeItems = await this.db.query(
      `SELECT id, type, scope, agent_id, title, body, tags, status,
              created_by_principal_id, created_at, retired_at
       FROM workspace.knowledge_item WHERE workspace_id = $1
       ORDER BY created_at`,
      [workspaceId]
    );
    const knowledgePromotions = await this.db.query(
      `SELECT id, learning_id, rationale, status,
              proposed_by_principal_id, proposed_at,
              reviewer_principal_id, resolved_at
       FROM workspace.knowledge_promotion WHERE workspace_id = $1
       ORDER BY proposed_at`,
      [workspaceId]
    );

    this.logger.info('Workspace exported', {
      workspaceId,
      counts: {
        members: members.rowCount,
        agents: agents.rowCount,
        sandboxes: sandboxes.rowCount,
        sessions: sessions.rowCount,
        vaultKeys: vaultKeys.rowCount,
        knowledgeItems: knowledgeItems.rowCount,
        knowledgePromotions: knowledgePromotions.rowCount
      }
    });

    return {
      workspaceId,
      exportedAt: new Date().toISOString(),
      workspace: ws.rows[0] ?? null,
      members: members.rows,
      agents: agents.rows,
      sandboxes: sandboxes.rows,
      sessions: sessions.rows,
      vaultKeyNames: vaultKeys.rows,
      knowledgeItems: knowledgeItems.rows,
      knowledgePromotions: knowledgePromotions.rows
    };
  }

  // Hard-delete across all three planes. PG runs in one transaction under the
  // workspace RLS context (FK cascades take members/agents/vault; sandbox.* has
  // no FK so it's deleted explicitly first). NATS + Files run after the PG
  // transaction commits — their failures get recorded but do NOT roll back PG
  // (the data subject's primary request — purge the tenant — succeeds even if
  // the broker is briefly unreachable; the operator can rerun the erase for
  // any non-PG plane that didn't drop).
  async eraseWorkspace(workspaceId: string): Promise<EraseSummary> {
    const notes: string[] = [];

    // Plane 0 — runtime containers (P1-20, MUST run BEFORE PG: runtime-api resolves the live agent
    // sandbox containers from sandbox_sessions WHERE workspace_id, and the PG transaction below
    // deletes those rows — terminate after PG and the teardown finds nothing). Terminating first
    // also unblocks the network plane (a sandbox still attached to tenant-<id> blocks the bridge
    // removal with 403).
    //
    // FAILURE BEHAVIOR (differs from agent-delete P1-15, which ABORTS): on teardown failure we
    // record + PROCEED. The data subject's legal right to erasure outweighs a briefly-orphaned
    // container whose backing volume + tenant network are being wiped in the same call; aborting
    // would indefinitely retain PII, the worse outcome. The failure is logged loudly + recorded in
    // `notes` (surfaced to the operator via the response AND the durable GDPR_ERASE audit ctx), and
    // the WorkspaceTeardownSweeper backstops any orphan.
    let runtimeSessionsTerminated = 0;
    if (this.runtimeEraser) {
      try {
        const r = await this.runtimeEraser.erase(workspaceId);
        runtimeSessionsTerminated = r.count;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.logger.error('Workspace erase: runtime teardown FAILED — proceeding with data erase (container may be orphaned)', { workspaceId, error: msg });
        notes.push(`Runtime teardown failed — agent container(s) may be orphaned (operator alert): ${msg}`);
      }
    } else {
      notes.push('Runtime eraser not configured');
    }

    // Plane 1 — NATS (MUST run BEFORE PG: NatsWorkspaceEraser reads
    // workspace.workspaces.nats_account_seed_ciphertext to mint broker creds,
    // and the PG transaction drops that row — reading after PG returns 0 =
    // silent skip + orphaned streams). Two passes per workspace: streams
    // INSIDE the account, then the account JWT itself from the resolver.
    let natsStreamsDropped = 0;
    let natsAccountDropped = false;
    if (this.natsEraser) {
      try {
        const r = await this.natsEraser.erase(workspaceId);
        natsStreamsDropped = r.streamsDropped;
        natsAccountDropped = r.accountDropped;
        if (r.skipped) notes.push(`NATS: ${r.skipped}`);
        if (r.notes) notes.push(...r.notes.map((n) => `NATS: ${n}`));
      } catch (e) {
        notes.push(`NATS erase failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      notes.push('NATS eraser not configured');
    }

    // Plane 2 — Postgres (atomic).
    const pg = await this.db.transaction(async (client) => {
      const s1 = await client.query(`DELETE FROM sandbox.sandbox_sessions WHERE workspace_id = $1`, [workspaceId]);
      const s2 = await client.query(`DELETE FROM sandbox.sandboxes WHERE workspace_id = $1`, [workspaceId]);
      const s3 = await client.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [workspaceId]);
      return {
        sandboxSessions: s1.rowCount ?? 0,
        sandboxes: s2.rowCount ?? 0,
        workspaceRows: s3.rowCount ?? 0
      };
    });

    // Plane 3 — Files (best-effort, post-PG).
    let filesPathRemoved: string | null = null;
    if (this.filesEraser) {
      try {
        const r = await this.filesEraser.erase(workspaceId);
        filesPathRemoved = r.removed ? r.path : null;
      } catch (e) {
        notes.push(`Files erase failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      notes.push('Files eraser not configured');
    }

    // Plane 4 — Tenant Docker network (best-effort, post-PG). Per TENANT-NETWORK-ISOLATION D-TNI-10.
    // Idempotent: returns removed=false with skippedReason when the bridge was never provisioned
    // (TENANT_NETWORK_ISOLATION flag was off, or workspace never spawned an agent).
    let networkRemoved: string | null = null;
    if (this.networkEraser) {
      try {
        const r = await this.networkEraser.erase(workspaceId);
        networkRemoved = r.removed ? r.network : null;
        if (!r.removed && r.skippedReason) notes.push(`Network erase: ${r.skippedReason}`);
      } catch (e) {
        notes.push(`Network erase failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      notes.push('Network eraser not configured');
    }

    const summary: EraseSummary = {
      workspaceId,
      erasedAt: new Date().toISOString(),
      counts: { ...pg, runtimeSessionsTerminated, natsStreamsDropped, natsAccountDropped, filesPathRemoved, networkRemoved },
      notes
    };
    this.logger.warn('Workspace erased (hard delete, all planes)', summary);
    return summary;
  }
}
