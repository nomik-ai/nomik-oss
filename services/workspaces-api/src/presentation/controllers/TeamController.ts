// 🔴 PRESENTATION LAYER - Team Controller (HTTP API)
// Teams are per-user (no workspace context). Routes mount principalContext(db)
// so req.principal carries the unified identity; controllers read via the
// getPrincipalDisplay helper — no req.user / req.tokenData direct access.
// See IDENTITY-UNIFICATION.md §1.1.

import { Response } from 'express';
import { ApiResponse, getPrincipalDisplay, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import { v4 as uuidv4 } from 'uuid';
import type { TeamRepository, MemberRole } from '../../domain/repositories/TeamRepository';
import { CreateTeamUseCase } from '@application/usecases/CreateTeamUseCase';

const ROLES: MemberRole[] = ['owner', 'admin', 'member'];
// Grant ceiling — an actor may never mint a role strictly above their own
// (only an owner can grant `owner`). Mirrors MembershipController/ROLE_RANK.
const ROLE_RANK: Record<MemberRole, number> = { member: 1, admin: 2, owner: 3 };

// HTTP status → RFC 9457 problem `title` (the human reason phrase).
const TITLE_BY_STATUS: Record<number, string> = {
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Validation Failed',
  500: 'Internal Server Error',
};

export class TeamController {
  constructor(
    private readonly createTeamUseCase: CreateTeamUseCase,
    private readonly teams: TeamRepository,
    private readonly logger: Logger
  ) {}

  // Resolve the human caller's id + email from req.principal. Returns null
  // for unauthenticated or agent callers (teams are human-only).
  private caller(req: AuthzRequest): { userId: string; email: string } | null {
    if (!req.principal) return null;
    const d = getPrincipalDisplay(req);
    if (d.type !== 'human' || !d.email) return null;
    return { userId: d.id, email: d.email };
  }

  // RFC 9457 problem-details emitter (the D-C convergence shape). Derives the
  // problem `type` slug from the stable machine `code` (UPPER_SNAKE → kebab) and
  // the human `title` from the HTTP status, while keeping the original `code` in
  // the body so consumers parse on it (IDENTITY-UNIFICATION.md §1.5). Call sites
  // pass the same (status, code, message, requestId) as before.
  private fail(res: Response, status: number, code: string, message: string, requestId: string): void {
    const type = code.toLowerCase().replace(/_/g, '-');
    res.status(status).json(ApiResponse.problemDetails(type, TITLE_BY_STATUS[status] ?? 'Error', status, message, res.req.path, { code, requestId }));
  }

  createTeam = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId, email } = c;

    const { name, description } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return this.fail(res, 422, 'VALIDATION_FAILED', 'Team name is required', requestId);
    }
    try {
      const { team } = await this.createTeamUseCase.execute({ name, description }, userId, email);
      res.status(201).json(ApiResponse.success({ team }, requestId));
    } catch (error: any) {
      this.logger.error('createTeam failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to create team', requestId);
    }
  };

  getUserTeams = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId } = c;
    try {
      const teams = await this.teams.getTeamsForUser(userId);
      res.json(ApiResponse.success({ teams }, requestId));
    } catch (error: any) {
      this.logger.error('getUserTeams failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to load teams', requestId);
    }
  };

  getTeamById = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId } = c;
    try {
      const role = await this.teams.getMemberRole(req.params.id, userId);
      if (!role) return this.fail(res, 404, 'NOT_FOUND', 'Team not found', requestId);
      const team = await this.teams.getTeamById(req.params.id);
      const members = await this.teams.listMembers(req.params.id);
      res.json(ApiResponse.success({ team, members, role }, requestId));
    } catch (error: any) {
      this.logger.error('getTeamById failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to load team', requestId);
    }
  };

  updateTeam = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId } = c;
    try {
      const role = await this.teams.getMemberRole(req.params.id, userId);
      if (role !== 'owner' && role !== 'admin') return this.fail(res, 403, 'FORBIDDEN', 'Owner or admin only', requestId);
      const { name, description } = req.body;
      const team = await this.teams.updateTeam(req.params.id, { name, description });
      res.json(ApiResponse.success({ team }, requestId));
    } catch (error: any) {
      this.logger.error('updateTeam failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to update team', requestId);
    }
  };

  deleteTeam = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId } = c;
    try {
      const role = await this.teams.getMemberRole(req.params.id, userId);
      if (role !== 'owner') return this.fail(res, 403, 'FORBIDDEN', 'Only the owner can delete a team', requestId);
      await this.teams.deleteTeam(req.params.id);
      res.json(ApiResponse.success({ deleted: true }, requestId));
    } catch (error: any) {
      this.logger.error('deleteTeam failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to delete team', requestId);
    }
  };

  addMember = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId } = c;
    const { email, role } = req.body;
    if (!email || typeof email !== 'string') return this.fail(res, 422, 'VALIDATION_FAILED', 'email is required', requestId);
    const memberRole: MemberRole = ROLES.includes(role) && role !== 'owner' ? role : 'member';
    try {
      const callerRole = await this.teams.getMemberRole(req.params.id, userId);
      if (callerRole !== 'owner' && callerRole !== 'admin') return this.fail(res, 403, 'FORBIDDEN', 'Owner or admin only', requestId);
      const member = await this.teams.addMember(req.params.id, { email: email.trim(), role: memberRole });
      res.status(201).json(ApiResponse.success({ member }, requestId));
    } catch (error: any) {
      if (error.code === 'MEMBER_EXISTS') return this.fail(res, 409, 'MEMBER_EXISTS', error.message, requestId);
      this.logger.error('addMember failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to add member', requestId);
    }
  };

  updateMemberRole = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId } = c;
    const { role } = req.body as { role: MemberRole };
    if (!ROLES.includes(role)) return this.fail(res, 422, 'VALIDATION_FAILED', 'invalid role', requestId);
    try {
      const callerRole = await this.teams.getMemberRole(req.params.id, userId);
      if (callerRole !== 'owner' && callerRole !== 'admin') return this.fail(res, 403, 'FORBIDDEN', 'Owner or admin only', requestId);
      // Grant ceiling — never mint a role above the caller's own (only an owner
      // can grant `owner`). addMember clamps `owner` out; this is its parity for
      // the role-change path, which previously had no clamp at all.
      if (ROLE_RANK[role] > ROLE_RANK[callerRole]) {
        return this.fail(res, 403, 'FORBIDDEN', 'You may not grant a role above your own', requestId);
      }
      // Last-owner protection — demoting the only `owner` member would orphan the
      // team's governance. Read the roster once: find the target's current role +
      // count owners. Mirrors the workspace MembershipController last-owner floor.
      const members = await this.teams.listMembers(req.params.id);
      const target = members.find((m) => m.id === req.params.memberId);
      const ownerCount = members.filter((m) => m.role === 'owner').length;
      if (target?.role === 'owner' && role !== 'owner' && ownerCount <= 1) {
        return this.fail(res, 409, 'LAST_OWNER', 'Cannot demote the last owner of the team', requestId);
      }
      const member = await this.teams.updateMemberRole(req.params.id, req.params.memberId, role);
      res.json(ApiResponse.success({ member }, requestId));
    } catch (error: any) {
      this.logger.error('updateMemberRole failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to update member', requestId);
    }
  };

  removeMember = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const c = this.caller(req);
    if (!c) return this.fail(res, 401, 'UNAUTHORIZED', 'Authentication required', requestId);
    const { userId } = c;
    try {
      const callerRole = await this.teams.getMemberRole(req.params.id, userId);
      if (callerRole !== 'owner' && callerRole !== 'admin') return this.fail(res, 403, 'FORBIDDEN', 'Owner or admin only', requestId);
      const removed = await this.teams.removeMember(req.params.id, req.params.memberId);
      if (!removed) return this.fail(res, 404, 'NOT_FOUND', 'Member not found (or is the owner)', requestId);
      res.json(ApiResponse.success({ removed: true }, requestId));
    } catch (error: any) {
      this.logger.error('removeMember failed', { error: error.message });
      this.fail(res, 500, 'INTERNAL_ERROR', 'Failed to remove member', requestId);
    }
  };
}
