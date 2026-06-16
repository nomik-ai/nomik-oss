// 🟢 DOMAIN LAYER — Team repository contract.
//
// Pure interface + row/role shapes. The Postgres implementation lives in
// infrastructure/repositories/PostgresTeamRepository.ts.

export interface TeamRow {
  id: string;
  name: string;
  description: string | null;
  owner_id: string;
  created_at: string;
  updated_at: string;
  member_count?: number;
}

export interface TeamMemberRow {
  id: string;
  team_id: string;
  user_id: string | null;
  email: string;
  role: string;
  status: string;
  created_at: string;
}

export type MemberRole = 'owner' | 'admin' | 'member';

export interface TeamRepository {
  createTeam(data: { name: string; description?: string; ownerId: string; ownerEmail: string }): Promise<TeamRow>;
  getTeamsForUser(userId: string): Promise<TeamRow[]>;
  getTeamById(id: string): Promise<TeamRow | null>;
  getMemberRole(teamId: string, userId: string): Promise<MemberRole | null>;
  updateTeam(id: string, data: { name?: string; description?: string }): Promise<TeamRow>;
  deleteTeam(id: string): Promise<boolean>;
  listMembers(teamId: string): Promise<TeamMemberRow[]>;
  addMember(teamId: string, data: { email: string; role: MemberRole }): Promise<TeamMemberRow>;
  /** Accept a pending email invite: bind the accepting user's id + flip status → active. Returns null
   *  when there's no `invited` row for that email on this team (DEEP-AUDIT §re-verify P1-16). */
  acceptInvite(teamId: string, userId: string, email: string): Promise<TeamMemberRow | null>;
  updateMemberRole(teamId: string, memberId: string, role: MemberRole): Promise<TeamMemberRow>;
  removeMember(teamId: string, memberId: string): Promise<boolean>;
}
