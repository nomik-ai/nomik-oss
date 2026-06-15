// 🟡 INFRASTRUCTURE LAYER - NEXT-3 Surface 4: invitation token store.
//
// Backs the email-token invite flow (migration 100). Pairs with:
//   - MembershipController.addMember — when invitee user doesn't exist yet,
//     creates a pending invitation row + dispatches a token-bearing email
//   - InviteController — public GET /v1/invites/:token (SECURITY DEFINER lookup)
//     and authenticated POST /v1/invites/:token/accept (RLS-bound mark + join)
//
// Token format: 32 random bytes encoded as URL-safe base64 (~43 chars). The
// caller (use case) generates it via crypto.randomBytes — keeping that out
// of the repo so the repo stays pure SQL + types.
//
// Idempotency on (workspace_id, lower(email)) WHERE accepted_at IS NULL is
// enforced by the unique index in migration 100; createPending performs an
// explicit upsert by DELETE-then-INSERT so a re-invite always gets a fresh
// token (the prior unaccepted token is discarded — email contains the latest).

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { MemberRole } from '../../domain/repositories/MembershipRepository';
import type {
  PendingInvitation,
  InvitationLookup,
  InvitationRepository
} from '../../domain/repositories/InvitationRepository';

export type {
  PendingInvitation,
  InvitationLookup,
  InvitationRepository
} from '../../domain/repositories/InvitationRepository';

export class InvitationAlreadyAcceptedError extends Error {
  constructor(token: string) {
    super(`Invitation ${token.slice(0, 8)}… already accepted`);
    this.name = 'InvitationAlreadyAcceptedError';
  }
}

export class InvitationExpiredError extends Error {
  constructor(token: string) {
    super(`Invitation ${token.slice(0, 8)}… expired`);
    this.name = 'InvitationExpiredError';
  }
}

export class InvitationNotFoundError extends Error {
  constructor(token: string) {
    super(`Invitation ${token.slice(0, 8)}… not found`);
    this.name = 'InvitationNotFoundError';
  }
}

export class PostgresInvitationRepository implements InvitationRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  /** Create a pending invitation, replacing any prior unaccepted invite for
   *  the same (workspaceId, email). Caller MUST run inside a
   *  `runInWorkspace({workspaceId})` context so the workspace-scoped RLS
   *  policies admit the DELETE + INSERT. */
  async createPending(input: {
    token: string;
    workspaceId: string;
    email: string;
    role: MemberRole;
    invitedByPrincipalId: string;
    expiresAt: Date;
  }): Promise<PendingInvitation> {
    // Drop any prior unaccepted invite for this (ws, email) — the unique index
    // would otherwise reject the INSERT, and rotating the token is the right
    // semantic for "re-invite" (the prior email's link is now invalid).
    await this.db.query(
      `DELETE FROM workspace.invitation_tokens
        WHERE workspace_id = $1
          AND lower(email)  = lower($2)
          AND accepted_at  IS NULL`,
      [input.workspaceId, input.email]
    );

    const r = await this.db.query<{
      token: string;
      workspace_id: string;
      email: string;
      role: MemberRole;
      invited_by_principal_id: string;
      expires_at: Date;
      created_at: Date;
    }>(
      `INSERT INTO workspace.invitation_tokens
         (token, workspace_id, email, role, invited_by_principal_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING token, workspace_id, email, role,
                 invited_by_principal_id, expires_at, created_at`,
      [input.token, input.workspaceId, input.email, input.role, input.invitedByPrincipalId, input.expiresAt]
    );
    const row = r.rows[0];
    this.logger.info('Pending invitation created', {
      workspaceId: row.workspace_id,
      email: row.email,
      role: row.role,
      expiresAt: row.expires_at.toISOString()
    });
    return {
      token: row.token,
      workspaceId: row.workspace_id,
      email: row.email,
      role: row.role,
      invitedByPrincipalId: row.invited_by_principal_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at
    };
  }

  /** Public lookup — calls the SECURITY DEFINER function so it works without
   *  any RLS GUC bound. Used by `GET /v1/invites/:token` (the accept page's
   *  "what am I being invited to?" probe). Does NOT mutate state. */
  async lookup(token: string): Promise<InvitationLookup | null> {
    const r = await this.db.query<{
      workspace_id: string;
      workspace_name: string;
      email: string;
      role: MemberRole;
      expires_at: Date;
      accepted_at: Date | null;
    }>(
      `SELECT * FROM workspace.invitation_token_lookup($1)`,
      [token]
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      email: row.email,
      role: row.role,
      expiresAt: row.expires_at,
      acceptedAt: row.accepted_at
    };
  }

  /** Atomically mark the token as accepted. Caller MUST run inside
   *  `runInWorkspace({workspaceId})` so RLS admits the UPDATE. Returns the
   *  invitation row if the mark succeeded (token existed, not expired, not
   *  already accepted), otherwise throws the precise error so the controller
   *  can map it to the right HTTP status. */
  async markAccepted(token: string, acceptedByPrincipalId: string): Promise<PendingInvitation> {
    const r = await this.db.query<{
      token: string;
      workspace_id: string;
      email: string;
      role: MemberRole;
      invited_by_principal_id: string;
      expires_at: Date;
      created_at: Date;
      accepted_at: Date | null;
      was_expired: boolean;
    }>(
      `WITH probe AS (
         SELECT token, workspace_id, email, role, invited_by_principal_id,
                expires_at, created_at, accepted_at,
                (expires_at < now()) AS was_expired
           FROM workspace.invitation_tokens
          WHERE token = $1
       ), upd AS (
         UPDATE workspace.invitation_tokens
            SET accepted_at = now(), accepted_by_principal_id = $2
          WHERE token = $1
            AND accepted_at IS NULL
            AND expires_at >= now()
          RETURNING token, workspace_id, email, role, invited_by_principal_id,
                    expires_at, created_at, accepted_at
       )
       SELECT
         COALESCE(upd.token,   probe.token)   AS token,
         COALESCE(upd.workspace_id, probe.workspace_id) AS workspace_id,
         COALESCE(upd.email,   probe.email)   AS email,
         COALESCE(upd.role,    probe.role)    AS role,
         COALESCE(upd.invited_by_principal_id, probe.invited_by_principal_id) AS invited_by_principal_id,
         COALESCE(upd.expires_at, probe.expires_at) AS expires_at,
         COALESCE(upd.created_at, probe.created_at) AS created_at,
         COALESCE(upd.accepted_at, probe.accepted_at) AS accepted_at,
         probe.was_expired
       FROM probe
       LEFT JOIN upd ON true`,
      [token, acceptedByPrincipalId]
    );
    const row = r.rows[0];
    if (!row) throw new InvitationNotFoundError(token);
    // upd returned nothing => not freshly accepted in this txn. Figure out why.
    if (!row.accepted_at || row.accepted_at < new Date(Date.now() - 5000)) {
      // Token had an accepted_at value that pre-dates our UPDATE attempt window
      // — i.e. somebody already accepted it earlier.
      if (row.accepted_at) throw new InvitationAlreadyAcceptedError(token);
      if (row.was_expired) throw new InvitationExpiredError(token);
      // Shouldn't reach here, but be explicit instead of silent.
      throw new InvitationNotFoundError(token);
    }
    return {
      token: row.token,
      workspaceId: row.workspace_id,
      email: row.email,
      role: row.role,
      invitedByPrincipalId: row.invited_by_principal_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at
    };
  }

  /** Admin-side list of unaccepted invites for a workspace. Caller MUST run
   *  inside `runInWorkspace({workspaceId})`. Excludes accepted + expired. */
  async listPending(workspaceId: string): Promise<PendingInvitation[]> {
    const r = await this.db.query<{
      token: string;
      workspace_id: string;
      email: string;
      role: MemberRole;
      invited_by_principal_id: string;
      expires_at: Date;
      created_at: Date;
    }>(
      `SELECT i.token, i.workspace_id, i.email, i.role,
              i.invited_by_principal_id, i.expires_at, i.created_at
         FROM workspace.invitation_tokens i
        WHERE i.workspace_id = $1
          AND i.accepted_at IS NULL
          AND i.expires_at >= now()
          -- Exclude invitees who are ALREADY members (e.g. invited again via
          -- the existing-user path, or a stale token left after they joined).
          -- A pending invite for a current member is a contradiction; never
          -- show it. Robust to dirty rows + races without a migration.
          AND NOT EXISTS (
            SELECT 1
              FROM workspace.workspace_members wm
              JOIN identity.principals p ON p.id = wm.principal_id
              JOIN auth.users u ON u.id = p.user_id
             WHERE wm.workspace_id = i.workspace_id
               AND lower(u.email) = lower(i.email)
          )
        ORDER BY i.created_at DESC`,
      [workspaceId]
    );
    return r.rows.map((row) => ({
      token: row.token,
      workspaceId: row.workspace_id,
      email: row.email,
      role: row.role,
      invitedByPrincipalId: row.invited_by_principal_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at
    }));
  }

  /** Single pending (unaccepted, unexpired) invite by (workspace, token), or
   *  null. Used by resend to fetch the email/role for re-dispatch. RLS-scoped —
   *  caller runs inside workspaceContext, and the explicit workspace_id keeps
   *  the lookup tenant-bound even if the GUC were ever absent. */
  async getPending(workspaceId: string, token: string): Promise<PendingInvitation | null> {
    const r = await this.db.query<{
      token: string;
      workspace_id: string;
      email: string;
      role: MemberRole;
      invited_by_principal_id: string;
      expires_at: Date;
      created_at: Date;
    }>(
      `SELECT token, workspace_id, email, role,
              invited_by_principal_id, expires_at, created_at
         FROM workspace.invitation_tokens
        WHERE workspace_id = $1 AND token = $2
          AND accepted_at IS NULL
          AND expires_at >= now()
        LIMIT 1`,
      [workspaceId, token]
    );
    if (r.rows.length === 0) return null;
    const row = r.rows[0];
    return {
      token: row.token,
      workspaceId: row.workspace_id,
      email: row.email,
      role: row.role,
      invitedByPrincipalId: row.invited_by_principal_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at
    };
  }

  /** Revoke a pending invite. DELETE is RLS-gated by the workspace GUC; the
   *  explicit workspace_id predicate is belt-and-suspenders tenant scoping.
   *  Only unaccepted invites are revocable — an accepted token is an audit
   *  record, not a live invite. Returns true when a row was deleted. */
  async revoke(workspaceId: string, token: string): Promise<boolean> {
    const r = await this.db.query(
      `DELETE FROM workspace.invitation_tokens
        WHERE workspace_id = $1 AND token = $2 AND accepted_at IS NULL`,
      [workspaceId, token]
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Clear any pending (unaccepted) invites for an email — called when that
   *  email becomes a member via the existing-user add path, so a stale token
   *  doesn't linger as a phantom "pending invitation" for someone who's in. */
  async revokeByEmail(workspaceId: string, email: string): Promise<number> {
    const r = await this.db.query(
      `DELETE FROM workspace.invitation_tokens
        WHERE workspace_id = $1 AND lower(email) = lower($2) AND accepted_at IS NULL`,
      [workspaceId, email]
    );
    return r.rowCount ?? 0;
  }
}
