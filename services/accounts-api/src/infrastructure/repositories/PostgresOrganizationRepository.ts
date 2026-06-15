// 🟡 INFRASTRUCTURE LAYER — identity.organization + identity.organization_member (mig 015).
//
// 🔑 ACCESS MODEL: accounts-api runs as the D50 app role (agentworkspace_app), which is RLS-subject on
// identity.principals (RLS keyed on app.current_principal, never set here). So we CANNOT map a userId →
// principal with a plain join. Instead we resolve it ONCE via the SECURITY DEFINER resolver
// identity.human_principal_for_user (owner = superuser → bypasses the principals RLS, mig 015), then
// scope every membership query by principal_id against the org tables (which have NO RLS). A non-member
// query simply returns nothing — membership IS the access scope.

import crypto from 'crypto';
import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type { OrganizationRepository, AcceptInviteResult } from '@domain/repositories/OrganizationRepository';
import type { Organization, OrganizationMember, OrgRole, OrgWorkspaceCost, OrgWorkspaceFleet, OrgInviteLookup } from '@domain/entities/Organization';

const INVITE_TTL = '7 days';

interface OrgRow { id: string; name: string; created_by_principal_id: string | null; promoted_at: string | null; created_at: string; updated_at: string }
interface MemberRow { org_id: string; principal_id: string; role: OrgRole; created_at: string }

const mapOrg = (r: OrgRow): Organization => ({
  id: r.id, name: r.name, createdByPrincipalId: r.created_by_principal_id, promotedAt: r.promoted_at, createdAt: r.created_at, updatedAt: r.updated_at,
});
// Every org SELECT/RETURNING projects the same columns → one mapper, one source of truth.
const ORG_COLS = 'id, name, created_by_principal_id, promoted_at, created_at, updated_at';
const mapMember = (r: MemberRow): OrganizationMember => ({
  orgId: r.org_id, principalId: r.principal_id, role: r.role, displayName: null, createdAt: r.created_at,
});

export class PostgresOrganizationRepository implements OrganizationRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  /** The caller's human principal id (via the SECURITY DEFINER resolver — bypasses the principals RLS),
   *  or null if the user has none. */
  private async principalOf(userId: string): Promise<string | null> {
    const r: QueryResult<{ id: string | null }> = await this.db.query(
      `SELECT identity.human_principal_for_user($1) AS id`,
      [userId],
    );
    return r.rows[0]?.id ?? null;
  }

  async create(name: string, creatorUserId: string): Promise<Organization> {
    const principalId = await this.principalOf(creatorUserId);
    if (!principalId) throw new Error(`no human principal for user ${creatorUserId}`);
    // Atomic: the org + its owner-membership land together (an org without an owner is unreachable).
    return this.db.transaction(async (client) => {
      // An explicit create is ACTIVE from birth (promoted_at = now()) — only auto solo-orgs start lazy.
      const o = await client.query(
        `INSERT INTO identity.organization (name, created_by_principal_id, promoted_at)
         VALUES ($1, $2, now())
         RETURNING ${ORG_COLS}`,
        [name, principalId],
      );
      const org = o.rows[0] as OrgRow;
      await client.query(
        `INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'owner')`,
        [org.id, principalId],
      );
      return mapOrg(org);
    });
  }

  async listForUser(userId: string): Promise<Organization[]> {
    const principalId = await this.principalOf(userId);
    if (!principalId) return [];
    // ACTIVE orgs only — lazy solo-orgs (promoted_at IS NULL) stay out of the org-home until promoted.
    const r: QueryResult<OrgRow> = await this.db.query(
      `SELECT o.id, o.name, o.created_by_principal_id, o.promoted_at, o.created_at, o.updated_at
         FROM identity.organization o
         JOIN identity.organization_member m ON m.org_id = o.id
        WHERE m.principal_id = $1 AND o.promoted_at IS NOT NULL
        ORDER BY o.created_at DESC, o.id`,
      [principalId],
    );
    return r.rows.map(mapOrg);
  }

  async listPromotableForUser(userId: string): Promise<Organization[]> {
    const principalId = await this.principalOf(userId);
    if (!principalId) return [];
    // The "turn on" candidates: lazy solo-orgs the caller OWNS (promote is owner-gated). Oldest first —
    // the workspace they created earliest is the natural anchor to turn on. The org_has_active_workspace
    // predicate (workspaces-api mig 227, membership-gated SECDEF — accounts-api can't read the FORCE-RLS'd
    // workspace.workspaces directly) hides DANGLING lazy orgs whose only workspace was deleted/archived.
    const r: QueryResult<OrgRow> = await this.db.query(
      `SELECT o.id, o.name, o.created_by_principal_id, o.promoted_at, o.created_at, o.updated_at
         FROM identity.organization o
         JOIN identity.organization_member m ON m.org_id = o.id
        WHERE m.principal_id = $1 AND m.role = 'owner' AND o.promoted_at IS NULL
          AND workspace.org_has_active_workspace(o.id, $2)
        ORDER BY o.created_at ASC, o.id`,
      [principalId, userId],
    );
    return r.rows.map(mapOrg);
  }

  async promote(orgId: string, name: string | null): Promise<Organization | null> {
    // The tipping-point: stamp promoted_at (COALESCE keeps the original if already active → idempotent)
    // and optionally rename in the same write. The workspace link + cost history are untouched — that's
    // the whole point of promoting a solo-org rather than create+attach.
    const r: QueryResult<OrgRow> = await this.db.query(
      `UPDATE identity.organization
          SET promoted_at = COALESCE(promoted_at, now()),
              name        = COALESCE($2, name),
              updated_at  = now()
        WHERE id = $1
        RETURNING ${ORG_COLS}`,
      [orgId, name],
    );
    return r.rows[0] ? mapOrg(r.rows[0]) : null;
  }

  async getForUser(orgId: string, userId: string): Promise<Organization | null> {
    const principalId = await this.principalOf(userId);
    if (!principalId) return null;
    // The membership join already proves access — carry the caller's role out in the SAME row so the detail
    // endpoint needn't make a second principalOf + roleOfUser round-trip (it's the hottest org read).
    const r: QueryResult<OrgRow & { my_role: OrgRole }> = await this.db.query(
      `SELECT o.id, o.name, o.created_by_principal_id, o.promoted_at, o.created_at, o.updated_at, m.role AS my_role
         FROM identity.organization o
         JOIN identity.organization_member m ON m.org_id = o.id
        WHERE o.id = $1 AND m.principal_id = $2`,
      [orgId, principalId],
    );
    return r.rowCount === 0 ? null : { ...mapOrg(r.rows[0]), myRole: r.rows[0].my_role };
  }

  async roleOfUser(orgId: string, userId: string): Promise<OrgRole | null> {
    const principalId = await this.principalOf(userId);
    if (!principalId) return null;
    const r: QueryResult<{ role: OrgRole }> = await this.db.query(
      `SELECT role FROM identity.organization_member WHERE org_id = $1 AND principal_id = $2`,
      [orgId, principalId],
    );
    return r.rowCount === 0 ? null : r.rows[0].role;
  }

  async listMembers(orgId: string, callerUserId: string): Promise<OrganizationMember[]> {
    // The members + display names come from the identity.org_members SECDEF fn (mig 016): it bypasses
    // the principals RLS (the app role can't join it) and gates on the caller's membership.
    const r: QueryResult<{ principal_id: string; role: OrgRole; display_name: string | null; created_at: string }> =
      await this.db.query(
        `SELECT principal_id, role, display_name, created_at FROM identity.org_members($1, $2)`,
        [orgId, callerUserId],
      );
    return r.rows.map((row) => ({
      orgId,
      principalId: row.principal_id,
      role: row.role,
      displayName: row.display_name,
      createdAt: row.created_at,
    }));
  }

  async addMember(orgId: string, principalId: string, role: OrgRole): Promise<OrganizationMember> {
    // add-or-PROMOTE: on conflict, keep the HIGHER of (existing, incoming) role — this path must never
    // DEMOTE (that would let an admin orphan the org by re-adding its sole owner as 'member'). Role
    // *changes* go through setMemberRole, which guards the last owner. (member < admin < owner.)
    const r: QueryResult<MemberRow> = await this.db.query(
      `INSERT INTO identity.organization_member (org_id, principal_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, principal_id) DO UPDATE SET role = CASE
         WHEN array_position(ARRAY['member','admin','owner'], EXCLUDED.role)
            > array_position(ARRAY['member','admin','owner'], organization_member.role)
         THEN EXCLUDED.role ELSE organization_member.role END
       RETURNING org_id, principal_id, role, created_at`,
      [orgId, principalId, role],
    );
    return mapMember(r.rows[0]);
  }

  async addMemberByEmail(orgId: string, email: string, role: OrgRole): Promise<{ status: 'added'; member: OrganizationMember } | { status: 'no_such_user' }> {
    // Resolve the invitee's account by email — auth.users has NO RLS, so the app role reads it directly —
    // then their human principal via the SECDEF resolver (identity.principals IS RLS-fenced). No account
    // or no human principal ⇒ no_such_user (the lean invite is for existing users; pending invites later).
    const u: QueryResult<{ id: string }> = await this.db.query(
      `SELECT id FROM auth.users WHERE lower(email) = lower($1) LIMIT 1`,
      [email],
    );
    const userId = u.rows[0]?.id;
    if (!userId) return { status: 'no_such_user' };
    const principalId = await this.principalOf(userId);
    if (!principalId) return { status: 'no_such_user' };
    const member = await this.addMember(orgId, principalId, role);
    return { status: 'added', member };
  }

  async createInvite(orgId: string, email: string, role: OrgRole, invitedByUserId: string): Promise<{ token: string; expiresAt: string; orgName: string }> {
    const token = crypto.randomBytes(24).toString('base64url'); // unguessable capability
    const invitedBy = await this.principalOf(invitedByUserId); // audit only; null if none
    return this.db.transaction(async (client) => {
      // Replace any existing PENDING invite for this org+email so there's only ever one live token.
      await client.query(
        `DELETE FROM identity.organization_invitation WHERE org_id = $1 AND lower(email) = lower($2) AND accepted_at IS NULL`,
        [orgId, email],
      );
      // RETURNING the org name (subquery) so the caller can render the invite email without a 2nd round-trip.
      const r = await client.query<{ expires_at: string; org_name: string }>(
        `INSERT INTO identity.organization_invitation (token, org_id, email, role, invited_by_principal_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '${INVITE_TTL}')
         RETURNING expires_at, (SELECT name FROM identity.organization WHERE id = $2) AS org_name`,
        [token, orgId, email, role, invitedBy],
      );
      return { token, expiresAt: r.rows[0].expires_at, orgName: r.rows[0].org_name };
    });
  }

  async lookupInvite(token: string): Promise<OrgInviteLookup | null> {
    const r: QueryResult<{ org_id: string; org_name: string; email: string; role: OrgRole; expires_at: string; expired: boolean; accepted: boolean }> =
      await this.db.query(
        `SELECT i.org_id, o.name AS org_name, i.email, i.role, i.expires_at,
                (i.expires_at < now()) AS expired, (i.accepted_at IS NOT NULL) AS accepted
           FROM identity.organization_invitation i
           JOIN identity.organization o ON o.id = i.org_id
          WHERE i.token = $1`,
        [token],
      );
    const row = r.rows[0];
    if (!row) return null;
    return { orgId: row.org_id, orgName: row.org_name, email: row.email, role: row.role, expiresAt: row.expires_at, expired: row.expired, accepted: row.accepted };
  }

  async acceptInvite(token: string, callerUserId: string): Promise<AcceptInviteResult> {
    // The caller's identity: email (auth.users — no RLS) + human principal (SECDEF resolver).
    const cu: QueryResult<{ email: string }> = await this.db.query(`SELECT email FROM auth.users WHERE id = $1`, [callerUserId]);
    const callerEmail = cu.rows[0]?.email;
    const principalId = await this.principalOf(callerUserId);
    if (!callerEmail || !principalId) return { status: 'no_principal' };
    return this.db.transaction(async (client) => {
      const inv = await client.query<{ org_id: string; email: string; role: OrgRole; accepted: boolean; expired: boolean }>(
        `SELECT org_id, email, role, (accepted_at IS NOT NULL) AS accepted, (expires_at < now()) AS expired
           FROM identity.organization_invitation WHERE token = $1 FOR UPDATE`,
        [token],
      );
      const row = inv.rows[0];
      if (!row) return { status: 'not_found' };
      if (row.accepted) return { status: 'already_accepted' };
      if (row.expired) return { status: 'expired' };
      if (row.email.toLowerCase() !== callerEmail.toLowerCase()) return { status: 'email_mismatch' }; // invite is bound to its email
      // add-or-PROMOTE (never demote — an owner who accepts a 'member' invite to their own org keeps owner).
      await client.query(
        `INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, principal_id) DO UPDATE SET role = CASE
           WHEN array_position(ARRAY['member','admin','owner'], EXCLUDED.role)
              > array_position(ARRAY['member','admin','owner'], organization_member.role)
           THEN EXCLUDED.role ELSE organization_member.role END`,
        [row.org_id, principalId, row.role],
      );
      await client.query(`UPDATE identity.organization_invitation SET accepted_at = now() WHERE token = $1`, [token]);
      return { status: 'accepted', orgId: row.org_id };
    });
  }

  async rename(orgId: string, name: string): Promise<Organization | null> {
    const r: QueryResult<OrgRow> = await this.db.query(
      `UPDATE identity.organization SET name = $1, updated_at = now() WHERE id = $2
       RETURNING ${ORG_COLS}`,
      [name, orgId],
    );
    return r.rows[0] ? mapOrg(r.rows[0]) : null;
  }

  async removeMember(orgId: string, principalId: string): Promise<'removed' | 'not_found' | 'last_owner'> {
    // Atomic: lock the target row, and if it's the org's LAST owner, refuse (an org with no owner is
    // unreachable — the same invariant create upholds at the other end).
    return this.db.transaction(async (client) => {
      const target = await client.query<{ role: OrgRole }>(
        `SELECT role FROM identity.organization_member WHERE org_id = $1 AND principal_id = $2 FOR UPDATE`,
        [orgId, principalId],
      );
      if (!target.rows[0]) return 'not_found';
      if (target.rows[0].role === 'owner') {
        const owners = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM identity.organization_member WHERE org_id = $1 AND role = 'owner'`,
          [orgId],
        );
        if (owners.rows[0].n <= 1) return 'last_owner';
      }
      await client.query(`DELETE FROM identity.organization_member WHERE org_id = $1 AND principal_id = $2`, [orgId, principalId]);
      return 'removed';
    });
  }

  async attachWorkspace(orgId: string, workspaceId: string, callerUserId: string): Promise<string | null> {
    // The workspace.attach_workspace_to_org SECDEF fn (workspaces-api mig 217) double-gates on workspace
    // ownership + org owner/admin, then moves workspaces.org_id across the per-workspace FORCE-RLS fence.
    // NULL = not authorized / no such workspace (the caller can't tell which — no leak).
    const r: QueryResult<{ org_id: string | null }> = await this.db.query(
      `SELECT workspace.attach_workspace_to_org($1, $2, $3) AS org_id`,
      [workspaceId, orgId, callerUserId],
    );
    return r.rows[0]?.org_id ?? null;
  }

  async setMemberRole(orgId: string, principalId: string, role: OrgRole): Promise<'updated' | 'not_found' | 'last_owner'> {
    // Atomic: lock the row, and if this would demote the org's LAST owner out of 'owner', refuse — the
    // same orphan invariant removeMember upholds, here on the role-change path.
    return this.db.transaction(async (client) => {
      const cur = await client.query<{ role: OrgRole }>(
        `SELECT role FROM identity.organization_member WHERE org_id = $1 AND principal_id = $2 FOR UPDATE`,
        [orgId, principalId],
      );
      if (!cur.rows[0]) return 'not_found';
      if (cur.rows[0].role === 'owner' && role !== 'owner') {
        const owners = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM identity.organization_member WHERE org_id = $1 AND role = 'owner'`,
          [orgId],
        );
        if (owners.rows[0].n <= 1) return 'last_owner';
      }
      await client.query(`UPDATE identity.organization_member SET role = $3 WHERE org_id = $1 AND principal_id = $2`, [orgId, principalId, role]);
      return 'updated';
    });
  }

  async detachWorkspace(orgId: string, workspaceId: string, callerUserId: string): Promise<boolean> {
    const r: QueryResult<{ ok: boolean }> = await this.db.query(
      `SELECT workspace.detach_workspace_from_org($1, $2, $3) AS ok`,
      [workspaceId, orgId, callerUserId],
    );
    return r.rows[0]?.ok === true;
  }

  async deleteOrg(orgId: string, callerUserId: string): Promise<boolean> {
    const r: QueryResult<{ ok: boolean }> = await this.db.query(
      `SELECT workspace.delete_org($1, $2) AS ok`,
      [orgId, callerUserId],
    );
    return r.rows[0]?.ok === true;
  }

  async costRollup(orgId: string, callerUserId: string): Promise<OrgWorkspaceCost[]> {
    // The org-home cross-workspace cost read goes through the workspace.org_cost_rollup SECDEF fn
    // (workspaces-api mig 215; archived-exclusion mig 227): it bypasses the per-workspace FORCE RLS + gates on org membership, so
    // accounts-api (which has USAGE on the workspace schema) just EXECUTEs it. Empty for a non-member.
    const r: QueryResult<{ workspace_id: string; workspace_name: string; cost_usd_cents: string; tokens_in: string; tokens_out: string }> =
      await this.db.query(
        `SELECT workspace_id, workspace_name, cost_usd_cents, tokens_in, tokens_out
           FROM workspace.org_cost_rollup($1, $2)`,
        [orgId, callerUserId],
      );
    return r.rows.map((row) => ({
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      costUsdCents: parseInt(row.cost_usd_cents, 10),
      tokensIn: parseInt(row.tokens_in, 10),
      tokensOut: parseInt(row.tokens_out, 10),
    }));
  }

  async fleetRollup(orgId: string, callerUserId: string): Promise<OrgWorkspaceFleet[]> {
    // The org-home cross-workspace agent-count read goes through the agent.org_fleet_rollup SECDEF fn
    // (agents-api mig 029) — same-DB cross-schema (agent.agents is in this DB's `agent` schema), gated
    // on org membership. accounts-api has USAGE on the agent schema + EXECUTEs it. Empty for a non-member.
    const r: QueryResult<{ workspace_id: string; workspace_name: string; agent_count: string; active_count: string }> =
      await this.db.query(
        `SELECT workspace_id, workspace_name, agent_count, active_count
           FROM agent.org_fleet_rollup($1, $2)`,
        [orgId, callerUserId],
      );
    return r.rows.map((row) => ({
      workspaceId: row.workspace_id,
      workspaceName: row.workspace_name,
      agentCount: parseInt(row.agent_count, 10),
      activeCount: parseInt(row.active_count, 10),
    }));
  }
}
