// 🟡 INFRASTRUCTURE LAYER — PostgresHireRepository.
//
// Backs the HireRequest aggregate. All reads/writes are RLS-bound via
// `app.current_workspace`; the workspaceContext middleware sets it on every
// session router request, so a caller outside that scope will see zero rows.
// Insert sets workspace_id from `current_setting` to match the FORCE INSERT
// policy (migration 009).
//
// Save is INSERT ... ON CONFLICT (id) DO UPDATE so transitions are idempotent
// from the application's point of view — the use case can call save() after
// each transition without tracking whether the row already exists.

import { Database, createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'PostgresHireRepository' });
import {
  HireRequest,
  HireRequestProps,
} from '../../domain/hire/HireRequest';
import { HireRepository } from '../../domain/hire/HireRepository';
import { HireStateValue } from '../../domain/hire/HireState';

interface HireRow {
  id: string;
  workspace_id: string;
  requester_user_id: string;
  requester_display_name: string;
  role: string;
  expertise: string[] | null;
  approval_id: string;
  channel_id: string | null;
  message_id: string | null;
  thread_root_id: string | null;
  state: string;
  approver_user_id: string | null;
  approver_display_name: string | null;
  deny_reason: string | null;
  error_message: string | null;
  agent_id: string | null;
  runtime_session_id: string | null;
  created_at: Date;
  updated_at: Date;
  approved_at: Date | null;
  denied_at: Date | null;
  provisioning_started_at: Date | null;
  blocked_at: Date | null;
  active_at: Date | null;
  failed_at: Date | null;
}

export class PostgresHireRepository implements HireRepository {
  constructor(private readonly db: Database) {}

  async save(hire: HireRequest): Promise<void> {
    const client = await this.db.getClient();
    try {
      const snap = hire.snapshot();
      const sql = `
        INSERT INTO hire_requests (
          id, workspace_id, requester_user_id, requester_display_name,
          role, expertise, approval_id, channel_id, message_id, thread_root_id,
          state, approver_user_id, approver_display_name, deny_reason, error_message,
          agent_id, runtime_session_id,
          created_at, updated_at,
          approved_at, denied_at, provisioning_started_at, blocked_at, active_at, failed_at
        ) VALUES (
          $1, current_setting('app.current_workspace', true)::uuid, $2, $3,
          $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14,
          $15, $16,
          $17, $18,
          $19, $20, $21, $22, $23, $24
        )
        ON CONFLICT (id) DO UPDATE SET
          state = EXCLUDED.state,
          approver_user_id = EXCLUDED.approver_user_id,
          approver_display_name = EXCLUDED.approver_display_name,
          deny_reason = EXCLUDED.deny_reason,
          error_message = EXCLUDED.error_message,
          agent_id = EXCLUDED.agent_id,
          runtime_session_id = EXCLUDED.runtime_session_id,
          updated_at = EXCLUDED.updated_at,
          approved_at = EXCLUDED.approved_at,
          denied_at = EXCLUDED.denied_at,
          provisioning_started_at = EXCLUDED.provisioning_started_at,
          blocked_at = EXCLUDED.blocked_at,
          active_at = EXCLUDED.active_at,
          failed_at = EXCLUDED.failed_at
      `;
      const values = [
        snap.id,
        snap.requester.userId, snap.requester.displayName,
        snap.role, [...snap.expertise], snap.approvalId,
        snap.channelId ?? null, snap.messageId ?? null, snap.threadRootId ?? null,
        snap.state,
        snap.approver?.userId ?? null, snap.approver?.displayName ?? null,
        snap.denyReason ?? null, snap.errorMessage ?? null,
        snap.agentId ?? null, snap.runtimeSessionId ?? null,
        snap.createdAt, snap.updatedAt,
        snap.approvedAt ?? null, snap.deniedAt ?? null,
        snap.provisioningStartedAt ?? null, snap.blockedAt ?? null,
        snap.activeAt ?? null, snap.failedAt ?? null,
      ];
      await client.query(sql, values);
    } finally {
      client.release();
    }
  }

  async findById(id: string): Promise<HireRequest | null> {
    const client = await this.db.getClient();
    try {
      const r = await client.query<HireRow>('SELECT * FROM hire_requests WHERE id = $1', [id]);
      if (r.rows.length === 0) return null;
      return this.toAggregate(r.rows[0]);
    } finally {
      client.release();
    }
  }

  async findByApprovalId(approvalId: string): Promise<HireRequest | null> {
    const client = await this.db.getClient();
    try {
      const r = await client.query<HireRow>(
        'SELECT * FROM hire_requests WHERE approval_id = $1', [approvalId],
      );
      if (r.rows.length === 0) return null;
      return this.toAggregate(r.rows[0]);
    } finally {
      client.release();
    }
  }

  async findByWorkspaceAndState(workspaceId: string, state: HireStateValue): Promise<HireRequest[]> {
    const client = await this.db.getClient();
    try {
      // workspace_id filter is redundant under RLS but kept explicit for
      // when an admin path uses a BYPASSRLS connection.
      const r = await client.query<HireRow>(
        'SELECT * FROM hire_requests WHERE workspace_id = $1 AND state = $2 ORDER BY created_at DESC',
        [workspaceId, state],
      );
      return r.rows.map((row) => this.toAggregate(row));
    } finally {
      client.release();
    }
  }

  private toAggregate(row: HireRow): HireRequest {
    const props: HireRequestProps = {
      id: row.id,
      workspaceId: row.workspace_id,
      requester: {
        userId: row.requester_user_id,
        displayName: row.requester_display_name,
      },
      role: row.role,
      expertise: row.expertise ?? [],
      approvalId: row.approval_id,
      channelId: row.channel_id ?? undefined,
      messageId: row.message_id ?? undefined,
      threadRootId: row.thread_root_id ?? undefined,
      state: row.state as HireStateValue,
      approver: row.approver_user_id && row.approver_display_name
        ? { userId: row.approver_user_id, displayName: row.approver_display_name }
        : undefined,
      denyReason: row.deny_reason ?? undefined,
      errorMessage: row.error_message ?? undefined,
      agentId: row.agent_id ?? undefined,
      runtimeSessionId: row.runtime_session_id ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      approvedAt: row.approved_at ?? undefined,
      deniedAt: row.denied_at ?? undefined,
      provisioningStartedAt: row.provisioning_started_at ?? undefined,
      blockedAt: row.blocked_at ?? undefined,
      activeAt: row.active_at ?? undefined,
      failedAt: row.failed_at ?? undefined,
    };
    try {
      return HireRequest.restore(props);
    } catch (err) {
      logger.error('Failed to restore HireRequest from row', { id: row.id, err });
      throw err;
    }
  }
}
