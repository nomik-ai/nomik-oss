// 🟡 INFRASTRUCTURE LAYER - workspace membership (D7 multi-owner, D4 human-only floor).
//
// All reads/writes are workspace-scoped under the request RLS context (workspaceContext)
// — workspace_members has ENABLEd-not-FORCEd RLS (it's the authz infra tables read by
// the policy layer), but the app role still treats this as workspace-scoped data and
// queries it accordingly. listMembers joins identity.principals + auth.users for
// display info (humans) — those tables are not workspace-scoped.

import { Database, QueryResult, ensureHumanPrincipal, invalidateMembershipCache, type ContextPrefs } from '@nomik/platform';
import type { Logger } from 'winston';
import type { MemberRole, MemberRow, DirectoryMemberRow, MembershipRepository } from '../../domain/repositories/MembershipRepository';

export type { MemberRole, MemberRow, MembershipRepository } from '../../domain/repositories/MembershipRepository';

export class LastOwnerRemovalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LastOwnerRemovalError';
  }
}

export class PostgresMembershipRepository implements MembershipRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async listMembers(workspaceId: string): Promise<MemberRow[]> {
    // RLS scopes by workspace_id; the joined principal/user info is global (no RLS).
    const result = await this.db.query<{
      id: string;
      workspace_id: string;
      principal_id: string;
      user_id: string | null;
      type: 'human' | 'agent';
      email: string | null;
      display_name: string | null;
      role: MemberRole;
      created_at: Date;
    }>(
      `SELECT m.id, m.workspace_id, m.principal_id, p.user_id, p.type,
              u.email, COALESCE(p.display_name, u.display_name) AS display_name,
              m.role, m.created_at
       FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
       LEFT JOIN auth.users u ON u.id = p.user_id
       WHERE m.workspace_id = $1
       ORDER BY m.created_at ASC`,
      [workspaceId]
    );
    return result.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      principalId: r.principal_id,
      userId: r.user_id,
      type: r.type,
      email: r.email,
      displayName: r.display_name,
      role: r.role,
      createdAt: r.created_at
    }));
  }

  // next-UX P1 (spaces, frame 06) — the cross-space directory. Delegates to the SECURITY DEFINER
  // workspace.member_directory fn: a normal scoped query CAN'T do this (the workspace_members policy
  // hides other members when no single workspace is bound — mig 143), and the fn is the audited,
  // GRANT-gated RLS-bypass that scopes to the caller's spaces + returns hasPrivateSpace as a boolean
  // (never the personal ws id). All this repo does is project the fn's rows; the security lives in SQL.
  async listDirectory(callerPrincipalId: string): Promise<DirectoryMemberRow[]> {
    const result = await this.db.query<{
      principal_id: string;
      member_type: 'human' | 'agent';
      display_name: string | null;
      email: string | null;
      shared_spaces: Array<{ workspaceId: string; name: string; role: MemberRole }> | null;
      has_private_space: boolean;
    }>(
      `SELECT principal_id, member_type, display_name, email, shared_spaces, has_private_space
       FROM workspace.member_directory($1)`,
      [callerPrincipalId]
    );
    return result.rows.map((r) => ({
      principalId: r.principal_id,
      type: r.member_type,
      displayName: r.display_name,
      email: r.email,
      sharedSpaces: r.shared_spaces ?? [],
      hasPrivateSpace: r.has_private_space,
    }));
  }

  // Add a human member by email — finds the existing user (members must already have an
  // account) and lazily mints a principal. Returns the membership row. Idempotent on
  // (workspace_id, principal_id): re-adding with a new role updates the role.
  //
  // D45 seeding: the principal's identity.principals.context_default is copied into
  // workspace_members.context_prefs in the SAME insert (no app-layer round-trip, no
  // cross-workspace read at lookup time). Re-adding leaves existing context_prefs
  // intact — only the role updates.
  async addHumanMember(
    workspaceId: string,
    email: string,
    role: MemberRole
  ): Promise<{ memberId: string; principalId: string; userId: string; created: boolean }> {
    const u = await this.db.query<{ id: string }>(
      `SELECT id FROM auth.users WHERE email = $1 AND is_active = true LIMIT 1`,
      [email]
    );
    if (u.rows.length === 0) {
      throw new Error(`No active user with email ${email}`);
    }
    const userId = u.rows[0].id;
    const principal = await ensureHumanPrincipal(this.db, userId);
    if (!principal) throw new Error(`Failed to ensure principal for user ${userId}`);

    // SECDEF wrapper (mig 153) bypasses `principals_select` RLS on the bootstrap
    // INSERT — the new principal isn't a co-member yet, so the prior inline
    // SELECT subquery saw no rows and the INSERT wrote nothing. `(xmax = 0)`
    // distinguishes a fresh INSERT from a role-change upsert (the email-trigger
    // hook uses it as the "principal has no active session in the workspace"
    // stand-in).
    const r = await this.db.query<{ member_id: string; created: boolean }>(
      `SELECT member_id, created FROM workspace.add_human_member($1, $2, $3)`,
      [workspaceId, principal.id, role]
    );
    this.logger.info('Workspace member added', { workspaceId, principalId: principal.id, role, created: r.rows[0].created });
    return { memberId: r.rows[0].member_id, principalId: principal.id, userId, created: r.rows[0].created };
  }

  // D45 — member's per-workspace context prefs. Read under FORCEd workspace RLS;
  // the row is invisible if the caller isn't a member of this workspace.
  async getContextPrefs(
    workspaceId: string,
    principalId: string
  ): Promise<ContextPrefs | null> {
    const r = await this.db.query<{ context_prefs: ContextPrefs }>(
      `SELECT context_prefs FROM workspace.workspace_members
       WHERE workspace_id = $1 AND principal_id = $2 LIMIT 1`,
      [workspaceId, principalId]
    );
    return r.rows[0]?.context_prefs ?? null;
  }

  async updateContextPrefs(
    workspaceId: string,
    principalId: string,
    prefs: ContextPrefs
  ): Promise<ContextPrefs | null> {
    const r = await this.db.query<{ context_prefs: ContextPrefs }>(
      `UPDATE workspace.workspace_members SET context_prefs = $3::jsonb
       WHERE workspace_id = $1 AND principal_id = $2
       RETURNING context_prefs`,
      [workspaceId, principalId, JSON.stringify(prefs)]
    );
    return r.rows[0]?.context_prefs ?? null;
  }

  // gaps/12 A1 — the once-only arrival guard. `undefined` = no membership row (vs `null` =
  // member exists, not yet oriented) so callers can 404 correctly.
  async getOnboardedAt(workspaceId: string, principalId: string): Promise<Date | null | undefined> {
    const r = await this.db.query<{ onboarded_at: Date | null }>(
      `SELECT onboarded_at FROM workspace.workspace_members
       WHERE workspace_id = $1 AND principal_id = $2 LIMIT 1`,
      [workspaceId, principalId]
    );
    return r.rows[0] ? r.rows[0].onboarded_at : undefined;
  }

  // gaps/12 A1 — idempotent stamp: COALESCE keeps the FIRST orientation moment forever (a
  // replayed call returns the original timestamp — never re-greets, never moves the clock).
  async markOnboarded(workspaceId: string, principalId: string): Promise<Date | null> {
    const r = await this.db.query<{ onboarded_at: Date }>(
      `UPDATE workspace.workspace_members
          SET onboarded_at = COALESCE(onboarded_at, now())
        WHERE workspace_id = $1 AND principal_id = $2
        RETURNING onboarded_at`,
      [workspaceId, principalId]
    );
    return r.rows[0]?.onboarded_at ?? null;
  }

  // Change a member's role. Enforces D4 human-only floor: the LAST owner cannot be
  // demoted (workspaces always retain ≥1 owner). Throws LastOwnerRemovalError on violation.
  // Returns the updated row along with the previous role so the controller can fire
  // the "you are now an owner" email only when the role actually changed (idempotent
  // owner→owner PUTs are silent).
  async changeRole(workspaceId: string, principalId: string, newRole: MemberRole): Promise<{ member: MemberRow; previousRole: MemberRole } | null> {
    if (newRole !== 'owner') {
      const ownerCount = await this.countOwners(workspaceId);
      const isOwner = await this.isOwner(workspaceId, principalId);
      if (isOwner && ownerCount <= 1) {
        throw new LastOwnerRemovalError('Cannot demote the last owner of the workspace');
      }
    }
    // Two-statement transaction: snapshot the prior role, then write the new one.
    // Same connection so the read and write share a session; the UPDATE is
    // unconditional (no WHERE role != $3) so the API stays idempotent at the
    // HTTP layer — the controller decides what to do with previousRole.
    const prior = await this.db.query<{ role: MemberRole }>(
      `SELECT role FROM workspace.workspace_members
       WHERE workspace_id = $1 AND principal_id = $2 LIMIT 1`,
      [workspaceId, principalId]
    );
    if (prior.rowCount === 0) return null;
    const previousRole = prior.rows[0].role;
    await this.db.query(
      `UPDATE workspace.workspace_members SET role = $3
       WHERE workspace_id = $1 AND principal_id = $2`,
      [workspaceId, principalId, newRole]
    );
    // Invalidate the in-process LRU AND publish a fleet-wide invalidation event
    // (see Database.ts notifyAuthzInvalidate) so other *-api processes drop their
    // cached row immediately rather than serving the prior role for up to 60s.
    invalidateMembershipCache(workspaceId, principalId);
    void this.db.notifyAuthzInvalidate?.('membership', { workspaceId, principalId });
    const list = await this.listMembers(workspaceId);
    const member = list.find((m) => m.principalId === principalId);
    if (!member) return null;
    return { member, previousRole };
  }

  // Remove a member. Enforces D4 human-only floor: the LAST owner cannot be removed.
  async removeMember(workspaceId: string, principalId: string): Promise<boolean> {
    const isOwner = await this.isOwner(workspaceId, principalId);
    if (isOwner) {
      const ownerCount = await this.countOwners(workspaceId);
      if (ownerCount <= 1) {
        throw new LastOwnerRemovalError('Cannot remove the last owner of the workspace');
      }
    }
    // CONNECTOR-PRINCIPAL-BINDING §12.1 / D-CPB-6 + LIVE-HARDENING D-CPBH-9 — hard-revoke
    // the leaving member's PERSONAL connector bindings (workspace-shared bindings,
    // bound_principal_id IS NULL, are untouched) AND DESTROY their stored OAuth tokens.
    // The migration-166 vault binding_id FK cascade only fires for rows whose binding_id
    // was populated (D-CPBH-8, going forward); legacy rows carry a NULL binding_id, so we
    // ALSO delete the vault rows EXPLICITLY by key_name — robust regardless of binding_id.
    // Run BEFORE the membership delete on the caller's RLS-bound connection: that ordering
    // means a partial failure can never leave a removed member's personal token reachable.
    // The explicit workspace_id filter is RLS defense-in-depth (the WHERE is not a UUID PK
    // — see feedback-rls-defense-in-depth).
    const goneBindings = await this.db.query<{ credentials_vault_ref: string | null }>(
      `DELETE FROM workspace.connector_binding
        WHERE workspace_id = $1 AND bound_principal_id = $2
      RETURNING credentials_vault_ref`,
      [workspaceId, principalId]
    );
    const vaultRefs = goneBindings.rows
      .map((r) => r.credentials_vault_ref)
      .filter((k): k is string => !!k);
    if (vaultRefs.length > 0) {
      await this.db.query(
        `DELETE FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = ANY($2::text[])`,
        [workspaceId, vaultRefs]
      );
    }

    const r = await this.db.query(
      `DELETE FROM workspace.workspace_members WHERE workspace_id = $1 AND principal_id = $2`,
      [workspaceId, principalId]
    );
    if (r.rowCount > 0) {
      // Same fleet-wide invalidation as changeRole — removed users must lose access
      // immediately across every *-api process, not after the 60s TTL.
      invalidateMembershipCache(workspaceId, principalId);
      void this.db.notifyAuthzInvalidate?.('membership', { workspaceId, principalId });
    }
    return r.rowCount > 0;
  }

  // Self-scope GDPR snapshot — the caller's own membership row in this workspace.
  // Workspace-wide export is owner-only (PostgresGdprRepository.exportWorkspace);
  // this is the member-level right-to-portability: every member can see + export
  // what THIS workspace stores about THEM, no admin gate required.
  async exportMyMembership(
    workspaceId: string,
    principalId: string
  ): Promise<{
    workspaceId: string;
    member: MemberRow;
    exportedAt: string;
  } | null> {
    const list = await this.listMembers(workspaceId);
    const member = list.find((m) => m.principalId === principalId);
    if (!member) return null;
    const r = await this.db.query<{ context_prefs: ContextPrefs }>(
      `SELECT context_prefs FROM workspace.workspace_members
       WHERE workspace_id = $1 AND principal_id = $2 LIMIT 1`,
      [workspaceId, principalId]
    );
    return {
      workspaceId,
      member: { ...member, ...(r.rows[0] ? { contextPrefs: r.rows[0].context_prefs } : {}) } as MemberRow & { contextPrefs?: ContextPrefs },
      exportedAt: new Date().toISOString()
    };
  }

  private async countOwners(workspaceId: string): Promise<number> {
    const r: QueryResult<{ n: string }> = await this.db.query(
      `SELECT count(*)::text AS n FROM workspace.workspace_members WHERE workspace_id = $1 AND role = 'owner'`,
      [workspaceId]
    );
    return parseInt(r.rows[0].n, 10);
  }

  private async isOwner(workspaceId: string, principalId: string): Promise<boolean> {
    const r = await this.db.query(
      `SELECT 1 FROM workspace.workspace_members
       WHERE workspace_id = $1 AND principal_id = $2 AND role = 'owner' LIMIT 1`,
      [workspaceId, principalId]
    );
    return r.rowCount > 0;
  }
}
