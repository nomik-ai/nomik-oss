// 🟡 INFRASTRUCTURE LAYER - PostgreSQL Team Repository

import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type { TeamRow, TeamMemberRow, MemberRole, TeamRepository } from '../../domain/repositories/TeamRepository';

export type { TeamRow, TeamMemberRow, MemberRole, TeamRepository } from '../../domain/repositories/TeamRepository';

export class PostgresTeamRepository implements TeamRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async createTeam(data: { name: string; description?: string; ownerId: string; ownerEmail: string }): Promise<TeamRow> {
    try {
      const teamRes: QueryResult<TeamRow> = await this.db.query(
        `INSERT INTO team.teams (name, description, owner_id) VALUES ($1, $2, $3)
         RETURNING id, name, description, owner_id, created_at, updated_at`,
        [data.name, data.description || null, data.ownerId]
      );
      const team = teamRes.rows[0];
      await this.db.query(
        `INSERT INTO team.team_members (team_id, user_id, email, role, status)
         VALUES ($1, $2, $3, 'owner', 'active')`,
        [team.id, data.ownerId, data.ownerEmail]
      );
      return team;
    } catch (error: any) {
      this.logger.error('Failed to create team', { error: error.message, code: error.code });
      throw error;
    }
  }

  async getTeamsForUser(userId: string): Promise<TeamRow[]> {
    const query = `
      SELECT t.id, t.name, t.description, t.owner_id, t.created_at, t.updated_at,
             (SELECT COUNT(*)::int FROM team.team_members m WHERE m.team_id = t.id) AS member_count
      FROM team.teams t
      WHERE t.owner_id = $1
         OR t.id IN (SELECT team_id FROM team.team_members WHERE user_id = $1)
      ORDER BY t.updated_at DESC
    `;
    const result: QueryResult<TeamRow> = await this.db.query(query, [userId]);
    return result.rows;
  }

  async getTeamById(id: string): Promise<TeamRow | null> {
    const query = `
      SELECT t.id, t.name, t.description, t.owner_id, t.created_at, t.updated_at,
             (SELECT COUNT(*)::int FROM team.team_members m WHERE m.team_id = t.id) AS member_count
      FROM team.teams t WHERE t.id = $1
    `;
    const result: QueryResult<TeamRow> = await this.db.query(query, [id]);
    return result.rowCount === 0 ? null : result.rows[0];
  }

  async getMemberRole(teamId: string, userId: string): Promise<MemberRole | null> {
    const owner = await this.db.query(`SELECT 1 FROM team.teams WHERE id = $1 AND owner_id = $2`, [teamId, userId]);
    if (owner.rowCount > 0) return 'owner';
    const res = await this.db.query(
      `SELECT role FROM team.team_members WHERE team_id = $1 AND user_id = $2 AND status = 'active'`,
      [teamId, userId]
    );
    return res.rowCount === 0 ? null : (res.rows[0].role as MemberRole);
  }

  async updateTeam(id: string, data: { name?: string; description?: string }): Promise<TeamRow> {
    const set: string[] = [];
    const values: any[] = [];
    let i = 1;
    if (data.name !== undefined) { set.push(`name = $${i++}`); values.push(data.name); }
    if (data.description !== undefined) { set.push(`description = $${i++}`); values.push(data.description); }
    set.push(`updated_at = NOW()`);
    values.push(id);
    const query = `UPDATE team.teams SET ${set.join(', ')} WHERE id = $${i}
                   RETURNING id, name, description, owner_id, created_at, updated_at`;
    const result: QueryResult<TeamRow> = await this.db.query(query, values);
    if (result.rowCount === 0) throw new Error('Team not found');
    return result.rows[0];
  }

  async deleteTeam(id: string): Promise<boolean> {
    const result = await this.db.query(`DELETE FROM team.teams WHERE id = $1`, [id]);
    return result.rowCount > 0;
  }

  async listMembers(teamId: string): Promise<TeamMemberRow[]> {
    const result: QueryResult<TeamMemberRow> = await this.db.query(
      `SELECT id, team_id, user_id, email, role, status, created_at
       FROM team.team_members WHERE team_id = $1 ORDER BY created_at ASC`,
      [teamId]
    );
    return result.rows;
  }

  async addMember(teamId: string, data: { email: string; role: MemberRole }): Promise<TeamMemberRow> {
    try {
      const result: QueryResult<TeamMemberRow> = await this.db.query(
        `INSERT INTO team.team_members (team_id, email, role, status)
         VALUES ($1, $2, $3, 'invited')
         RETURNING id, team_id, user_id, email, role, status, created_at`,
        [teamId, data.email, data.role]
      );
      return result.rows[0];
    } catch (error: any) {
      if (error.code === 'DUPLICATE_KEY_ERROR') {
        const e = new Error('That email is already a member of this team');
        (e as any).code = 'MEMBER_EXISTS';
        throw e;
      }
      throw error;
    }
  }

  /** Accept a pending email invite: bind the accepting user's id and flip status → active. Matches the
   *  caller's verified email (case-insensitive) against an `invited` row — so an invite addressed to
   *  someone's email activates only when THAT person accepts. Returns null when there's no pending
   *  invite for the email on this team. DEEP-AUDIT §re-verify P1-16 (members were stuck `invited`
   *  forever: getMemberRole only sees `status='active'`, and nothing ever flipped it). */
  async acceptInvite(teamId: string, userId: string, email: string): Promise<TeamMemberRow | null> {
    const result: QueryResult<TeamMemberRow> = await this.db.query(
      `UPDATE team.team_members
          SET user_id = $2, status = 'active'
        WHERE team_id = $1 AND lower(email) = lower($3) AND status = 'invited'
      RETURNING id, team_id, user_id, email, role, status, created_at`,
      [teamId, userId, email]
    );
    return result.rowCount === 0 ? null : result.rows[0];
  }

  async updateMemberRole(teamId: string, memberId: string, role: MemberRole): Promise<TeamMemberRow> {
    const result: QueryResult<TeamMemberRow> = await this.db.query(
      `UPDATE team.team_members SET role = $3 WHERE team_id = $1 AND id = $2
       RETURNING id, team_id, user_id, email, role, status, created_at`,
      [teamId, memberId, role]
    );
    if (result.rowCount === 0) throw new Error('Member not found');
    return result.rows[0];
  }

  async removeMember(teamId: string, memberId: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM team.team_members WHERE team_id = $1 AND id = $2 AND role <> 'owner'`,
      [teamId, memberId]
    );
    return result.rowCount > 0;
  }
}
