// 🟡 INFRASTRUCTURE — single-use action-token grants (workspace.notification_action_grant).
//
// Mint on dispatch (store only the SHA-256 — never the raw token), consume on /act
// (atomic used_at flip so a token resolves exactly one action even under a
// double-tap race). Lookups are by token hash, globally (the table is not RLS'd —
// see migration 252), so consume() runs WITHOUT a workspace GUC; the row's
// workspace_id then scopes the actual approval resolve.

import { createHash, randomBytes } from 'node:crypto';
import { Database } from '@nomik/platform';

export interface ActionGrant {
  id: string;
  workspaceId: string;
  userId: string;
  notificationId: string | null;
  approvalId: string | null;
  allowedActions: string[];
  expiresAt: string;
  usedAt: string | null;
}

export interface MintActionGrantInput {
  workspaceId: string;
  userId: string;
  notificationId?: string | null;
  approvalId: string;
  allowedActions: string[];
  ttlMs: number;
}

interface GrantRow {
  id: string;
  workspace_id: string;
  user_id: string;
  notification_id: string | null;
  approval_id: string | null;
  allowed_actions: string[];
  expires_at: Date;
  used_at: Date | null;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export class NotificationActionGrantRepository {
  constructor(private readonly db: Database) {}

  /** Mint a token, persist its hash, return the RAW token (shown once, to the push). */
  async mint(input: MintActionGrantInput): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + input.ttlMs).toISOString();
    await this.db.query(
      `INSERT INTO workspace.notification_action_grant
         (workspace_id, user_id, notification_id, token_hash, approval_id, allowed_actions, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.workspaceId,
        input.userId,
        input.notificationId ?? null,
        sha256(token),
        input.approvalId,
        input.allowedActions,
        expiresAt,
      ],
    );
    return token;
  }

  /** Atomically consume a token for `action`, scoped to the authenticated user.
   *  Returns the grant only if the token is valid, unused, unexpired, owned by
   *  `userId`, and `action` is allowed — marking it used in the same statement so
   *  a concurrent retry (or a stolen token presented by another user) gets null.
   *  A user mismatch does NOT burn the token (the WHERE excludes it). Global
   *  lookup by hash — no RLS (migration 252). */
  async consume(rawToken: string, action: string, userId: string, workspaceId: string): Promise<ActionGrant | null> {
    const result = await this.db.query<GrantRow>(
      `UPDATE workspace.notification_action_grant
          SET used_at = now()
        WHERE token_hash = $1
          AND user_id = $3
          AND workspace_id = $4
          AND used_at IS NULL
          AND expires_at > now()
          AND $2 = ANY(allowed_actions)
        RETURNING *`,
      [sha256(rawToken), action, userId, workspaceId],
    );
    const r = result.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      userId: r.user_id,
      notificationId: r.notification_id,
      approvalId: r.approval_id,
      allowedActions: r.allowed_actions,
      expiresAt: r.expires_at.toISOString(),
      usedAt: r.used_at ? r.used_at.toISOString() : null,
    };
  }
}
