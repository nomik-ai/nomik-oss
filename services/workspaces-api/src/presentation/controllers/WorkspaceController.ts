// 🔴 PRESENTATION LAYER - Workspace Controller (HTTP API)

import { Response } from 'express';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import { v4 as uuidv4 } from 'uuid';
import type { WorkspaceRepository, WorkspaceUpdateData } from '../../domain/repositories/WorkspaceRepository';
import { CreateWorkspaceUseCase } from '@application/usecases/CreateWorkspaceUseCase';
import { EnsurePersonalWorkspaceUseCase } from '@application/usecases/EnsurePersonalWorkspaceUseCase';
import type { AuditLogService } from '../../modules/audit';
import { AUDIT_PRIMITIVES } from '../../modules/audit';

type AuthenticatedRequest = AuthzRequest;

export class WorkspaceController {
  constructor(
    private readonly createWorkspaceUseCase: CreateWorkspaceUseCase,
    private readonly ensurePersonalWorkspaceUseCase: EnsurePersonalWorkspaceUseCase,
    private readonly workspaceRepository: WorkspaceRepository,
    private readonly logger: Logger,
    // Late-bound EventsBusPool detach hook (server.ts wires the same closure the
    // NatsWorkspaceEraser uses). On soft-archive we drop the per-workspace
    // events-bus connection so workspaces-api stops re-attaching to a workspace
    // whose account is being torn down — otherwise the pool reconnect-loops
    // against the (eventually reaped) NATS account, spamming auth failures
    // (INCIDENT-2026-06-02). Optional: unset deployments / tests just skip it.
    private readonly eventsBusPool?: { detachWorkspace(workspaceId: string): Promise<void> },
    // D49/P1-21 — records a workspace.archive row in workspace_audit_log on soft-delete (the
    // destructive GDPR erase was already audited; archive wasn't). Optional: tests/unset deployments
    // skip it. Fire-and-forget at the call site (the archive already committed).
    private readonly audit?: AuditLogService
  ) {}

  async createWorkspace(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const { path, method } = req;

    try {
      const { name, description, type, kind, settings, visibility } = req.body;
      // createWorkspace is humanOnly (route mounts requireHuman); ownerId is
      // the auth.users.id schema-wise, so we read req.principal.userId after
      // narrowing the principal type to 'human'. See IDENTITY-UNIFICATION.md §3.3.
      const userId = req.principal?.type === 'human' ? req.principal.userId : undefined;

      if (!userId) {
        const response = ApiResponse.authenticationProblem(path, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      // Validation
      const validationErrors: any[] = [];

      if (!name || typeof name !== 'string' || !name.trim()) {
        validationErrors.push({
          field: 'name',
          message: 'Workspace name is required and must be a non-empty string',
          code: 'REQUIRED',
          value: name
        });
      }

      if (name && name.length > 255) {
        validationErrors.push({
          field: 'name',
          message: 'Workspace name must be less than 255 characters',
          code: 'LENGTH_EXCEEDED',
          value: name
        });
      }

      if (type && !['standard', 'collaborative', 'enterprise', 'sandbox'].includes(type)) {
        validationErrors.push({
          field: 'type',
          message: 'Invalid workspace type. Must be one of: standard, collaborative, enterprise, sandbox',
          code: 'INVALID_VALUE',
          value: type,
          details: ['Valid types: standard, collaborative, enterprise, sandbox']
        });
      }

      // next-UX P1 spatial classifier. Orthogonal to `type` (see migration 199).
      // Omitted → use-case defaults to 'team'. 'personal' creates a private space
      // (quota-exempt, one-per-owner via the 199 partial-unique index); 'org' is
      // reserved for the P5 organization tier.
      if (kind && !['team', 'personal', 'org'].includes(kind)) {
        validationErrors.push({
          field: 'kind',
          message: 'Invalid workspace kind. Must be one of: team, personal, org',
          code: 'INVALID_VALUE',
          value: kind,
          details: ['Valid kinds: team, personal, org']
        });
      }

      if (visibility && !['private', 'internal', 'public'].includes(visibility)) {
        validationErrors.push({
          field: 'visibility',
          message: 'Invalid workspace visibility',
          code: 'INVALID_VALUE',
          value: visibility
        });
      }

      if (validationErrors.length > 0) {
        const response = ApiResponse.validationProblem(
          'Workspace validation failed',
          path,
          validationErrors,
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      // Orchestration (build + persist) lives in the use-case; it rethrows
      // WORKSPACE_NAME_EXISTS, mapped to 409 below. We forward the caller's
      // Authorization header so the use case can kick off the Oracle's
      // sandbox start via agents-api (the owner is naturally a member of the
      // workspace they just created — the standard member-role gate admits).
      const { workspace } = await this.createWorkspaceUseCase.execute(
        { name, description, type, kind, settings, visibility },
        userId,
        {
          userAuthorizationHeader: req.headers.authorization,
          userCookieHeader: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
        }
      );

      const response = ApiResponse.success(
        {
          workspace: {
            id: workspace.id,
            name: workspace.name,
            description: workspace.description,
            type: workspace.type,
            kind: workspace.kind,
            status: workspace.status,
            ownerId: workspace.owner_id,
            settings: workspace.settings,
            visibility: workspace.visibility,
            createdAt: workspace.created_at,
            updatedAt: workspace.updated_at,
            lastAccessedAt: workspace.last_accessed_at,
            isArchived: workspace.is_archived
          },
          message: 'Workspace created successfully'
        },
        requestId
      );

      res.status(201).json(response);

    } catch (error: any) {
      this.logger.error('Failed to create workspace', {
        error: error.message,
        code: error.code,
        requestId,
        path,
        method
      });

      let statusCode = 500;
      let response;

      if (error.code === 'WORKSPACE_NAME_EXISTS') {
        statusCode = 409;
        response = ApiResponse.conflictProblem(
          'Workspace',
          'name',
          req.body.name,
          path,
          requestId
        );
      } else if (typeof error?.message === 'string' && error.message.startsWith('NATS_OPERATOR_SEED is required')) {
        // R1 P1-3: env-config drift surfaces as a plain Error from the repo's
        // generateAccount() path. Map to 503 with the same shape the Stripe
        // checkout/portal routes use — a 500 here misleads the client into
        // believing the request itself was malformed.
        statusCode = 503;
        response = ApiResponse.problemDetails(
          'service-not-configured',
          'Service Not Configured',
          503,
          'NATS_OPERATOR_SEED is unset on the workspaces-api process; cannot mint per-workspace NATS accounts',
          path,
          { requestId }
        );
      } else {
        response = ApiResponse.internalServerProblem(
          'Failed to create workspace due to internal server error',
          path,
          requestId
        );
      }

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(statusCode).json(response);
    }
  }

  // next-UX P1 (spaces) — POST /v1/workspaces/personal. Idempotent ENSURE of the
  // caller's single 🔒 private space (kind='personal'): returns the existing one
  // (200) or creates it (201). Quota-exempt by route (no requireWorkspacesQuota),
  // human-only, one-per-owner via the migration-200 partial-unique index.
  async ensurePersonalWorkspace(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const { path } = req;

    try {
      // humanOnly route — a personal space is owned by the human caller. Read the
      // auth.users.id from the narrowed human principal (same as createWorkspace).
      const userId = req.principal?.type === 'human' ? req.principal.userId : undefined;
      if (!userId) {
        const response = ApiResponse.authenticationProblem(path, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      const { workspace, created } = await this.ensurePersonalWorkspaceUseCase.execute(userId, {
        userAuthorizationHeader: req.headers.authorization,
        userCookieHeader: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      });

      const response = ApiResponse.success(
        {
          workspace: {
            id: workspace.id,
            name: workspace.name,
            description: workspace.description,
            type: workspace.type,
            kind: workspace.kind,
            status: workspace.status,
            ownerId: workspace.owner_id,
            settings: workspace.settings,
            visibility: workspace.visibility,
            createdAt: workspace.created_at,
            updatedAt: workspace.updated_at,
            lastAccessedAt: workspace.last_accessed_at,
            isArchived: workspace.is_archived,
          },
          created,
          message: created ? 'Personal workspace created' : 'Personal workspace ready',
        },
        requestId
      );

      res.status(created ? 201 : 200).json(response);

    } catch (error: any) {
      this.logger.error('Failed to ensure personal workspace', {
        error: error.message,
        code: error.code,
        requestId,
        path,
      });

      let statusCode = 500;
      let response;
      if (typeof error?.message === 'string' && error.message.startsWith('NATS_OPERATOR_SEED is required')) {
        statusCode = 503;
        response = ApiResponse.problemDetails(
          'service-not-configured',
          'Service Not Configured',
          503,
          'NATS_OPERATOR_SEED is unset on the workspaces-api process; cannot mint per-workspace NATS accounts',
          path,
          { requestId }
        );
      } else {
        response = ApiResponse.internalServerProblem(
          'Failed to ensure personal workspace due to internal server error',
          path,
          requestId
        );
      }

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(statusCode).json(response);
    }
  }

  async getUserWorkspaces(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const { path } = req;

    try {
      const userId = req.principal?.id;

      if (!userId) {
        const response = ApiResponse.authenticationProblem(path, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      // Extract pagination and filter parameters
      const page = Math.max(parseInt(req.query.page as string) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 20, 1), 100);
      const search = req.query.search as string;
      const type = req.query.type as string;
      const status = req.query.status as string;

      const options = {
        page,
        limit,
        search,
        type,
        status
      };

      // RLS (principal context) scopes this to the caller's workspace memberships.
      const result = await this.workspaceRepository.listAccessible(options);

      const workspaces = result.workspaces.map(w => ({
        id: w.id,
        name: w.name,
        description: w.description,
        type: w.type,
        kind: w.kind,
        // next-UX breadcrumb: the rollup-parent org (metadata, may be null). The FE
        // resolves the name from the already-cached org roster.
        orgId: w.org_id ?? null,
        status: w.status,
        ownerId: w.owner_id,
        settings: w.settings,
        visibility: w.visibility,
        createdAt: w.created_at,
        updatedAt: w.updated_at,
        lastAccessedAt: w.last_accessed_at,
        isArchived: w.is_archived
      }));

      const response = ApiResponse.success(
        {
          workspaces,
          message: 'Workspaces retrieved successfully'
        },
        requestId,
        result.pagination
      );

      res.status(200).json(response);

    } catch (error: any) {
      this.logger.error('Failed to get workspaces', {
        error: error.message,
        requestId,
        path
      });

      const response = ApiResponse.internalServerProblem(
        'Failed to retrieve workspaces due to internal server error',
        path,
        requestId
      );

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(response);
    }
  }

  async getWorkspaceById(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const { path } = req;

    try {
      const { id } = req.params;
      const userId = req.principal?.id;

      if (!userId) {
        const response = ApiResponse.authenticationProblem(path, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      if (!id || typeof id !== 'string') {
        const response = ApiResponse.validationProblem(
          'Workspace ID is required',
          path,
          [
            {
              field: 'id',
              message: 'Workspace ID is required',
              code: 'REQUIRED',
              value: id
            }
          ],
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      // RLS (workspace context) scopes this to the active workspace.
      const workspace = await this.workspaceRepository.findById(id);

      if (!workspace) {
        const response = ApiResponse.notFoundProblem(
          'Workspace',
          id,
          path,
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(404).json(response);
        return;
      }

      // Update last accessed timestamp
      await this.workspaceRepository.updateLastAccessed(id);

      const response = ApiResponse.success(
        {
          workspace: {
            id: workspace.id,
            name: workspace.name,
            description: workspace.description,
            type: workspace.type,
            kind: workspace.kind,
            status: workspace.status,
            ownerId: workspace.owner_id,
            settings: workspace.settings,
            visibility: workspace.visibility,
            createdAt: workspace.created_at,
            updatedAt: workspace.updated_at,
            lastAccessedAt: workspace.last_accessed_at,
            isArchived: workspace.is_archived
          },
          message: 'Workspace retrieved successfully'
        },
        requestId
      );

      res.status(200).json(response);

    } catch (error: any) {
      this.logger.error('Failed to get workspace by ID', {
        workspaceId: req.params.id,
        error: error.message,
        requestId,
        path
      });

      const response = ApiResponse.internalServerProblem(
        'Failed to retrieve workspace due to internal server error',
        path,
        requestId
      );

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(response);
    }
  }

  async updateWorkspace(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const { path, method } = req;

    try {
      const { id } = req.params;
      const { name, description, type, settings, visibility, status } = req.body;
      const userId = req.principal?.id;

      if (!userId) {
        const response = ApiResponse.authenticationProblem(path, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      if (!id || typeof id !== 'string') {
        const response = ApiResponse.validationProblem(
          'Workspace ID is required',
          path,
          [
            {
              field: 'id',
              message: 'Workspace ID is required',
              code: 'REQUIRED',
              value: id
            }
          ],
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      // Validation
      const validationErrors: any[] = [];

      if (name !== undefined) {
        if (!name || typeof name !== 'string' || !name.trim()) {
          validationErrors.push({
            field: 'name',
            message: 'Workspace name must be a non-empty string',
            code: 'REQUIRED',
            value: name
          });
        } else if (name.length > 255) {
          validationErrors.push({
            field: 'name',
            message: 'Workspace name must be less than 255 characters',
            code: 'LENGTH_EXCEEDED',
            value: name
          });
        }
      }

      if (type !== undefined && !['standard', 'collaborative', 'enterprise', 'sandbox'].includes(type)) {
        validationErrors.push({
          field: 'type',
          message: 'Invalid workspace type',
          code: 'INVALID_VALUE',
          value: type
        });
      }

      if (visibility !== undefined && !['private', 'internal', 'public'].includes(visibility)) {
        validationErrors.push({
          field: 'visibility',
          message: 'Invalid workspace visibility',
          code: 'INVALID_VALUE',
          value: visibility
        });
      }

      if (status !== undefined && !['active', 'inactive', 'archived', 'suspended'].includes(status)) {
        validationErrors.push({
          field: 'status',
          message: 'Invalid workspace status',
          code: 'INVALID_VALUE',
          value: status
        });
      }

      if (validationErrors.length > 0) {
        const response = ApiResponse.validationProblem(
          'Workspace validation failed',
          path,
          validationErrors,
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      // Prepare update data
      const updateData: WorkspaceUpdateData = {};
      if (name !== undefined) updateData.name = name.trim();
      if (description !== undefined) updateData.description = description?.trim() || null;
      if (type !== undefined) updateData.type = type;
      if (settings !== undefined) updateData.settings = settings;
      if (visibility !== undefined) updateData.visibility = visibility;
      if (status !== undefined) updateData.status = status;

      // Update workspace in database
      const workspace = await this.workspaceRepository.update(id, updateData);

      const response = ApiResponse.success(
        {
          workspace: {
            id: workspace.id,
            name: workspace.name,
            description: workspace.description,
            type: workspace.type,
            kind: workspace.kind,
            status: workspace.status,
            ownerId: workspace.owner_id,
            settings: workspace.settings,
            visibility: workspace.visibility,
            createdAt: workspace.created_at,
            updatedAt: workspace.updated_at,
            lastAccessedAt: workspace.last_accessed_at,
            isArchived: workspace.is_archived
          },
          message: 'Workspace updated successfully'
        },
        requestId
      );

      res.status(200).json(response);

    } catch (error: any) {
      this.logger.error('Failed to update workspace', {
        workspaceId: req.params.id,
        error: error.message,
        code: error.code,
        requestId,
        path,
        method
      });

      let statusCode = 500;
      let response;

      if (error.message.includes('not found') || error.message.includes('access denied')) {
        statusCode = 404;
        response = ApiResponse.notFoundProblem(
          'Workspace',
          req.params.id,
          path,
          requestId
        );
      } else {
        response = ApiResponse.internalServerProblem(
          'Failed to update workspace due to internal server error',
          path,
          requestId
        );
      }

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(statusCode).json(response);
    }
  }

  async deleteWorkspace(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const { path } = req;

    try {
      const { id } = req.params;
      const userId = req.principal?.id;

      if (!userId) {
        const response = ApiResponse.authenticationProblem(path, requestId);
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json(response);
        return;
      }

      if (!id || typeof id !== 'string') {
        const response = ApiResponse.validationProblem(
          'Workspace ID is required',
          path,
          [
            {
              field: 'id',
              message: 'Workspace ID is required',
              code: 'REQUIRED',
              value: id
            }
          ],
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(422).json(response);
        return;
      }

      // Delete workspace (soft delete)
      const deleted = await this.workspaceRepository.delete(id);

      if (!deleted) {
        const response = ApiResponse.notFoundProblem(
          'Workspace',
          id,
          path,
          requestId
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(404).json(response);
        return;
      }

      // P1-21 — record the archive in workspace_audit_log (fire-and-forget; the archive already
      // committed, and the GDPR erase was already audited — this closes the gap for the reversible
      // archive lifecycle event). principalId = the human who triggered the delete.
      void this.audit?.emit({
        workspaceId: id,
        principalId: userId,
        primitive: AUDIT_PRIMITIVES.WORKSPACE_ARCHIVE,
        ctx: { reversible: true },
      });

      // Best-effort, fire-and-forget: drop the events-bus connection so the pool
      // stops re-attaching to the now-archived workspace. Not awaited — the
      // archive already committed and a NATS drain must not add latency to the
      // response. The teardown sweeper is the backstop if this misses.
      void this.eventsBusPool?.detachWorkspace(id).catch((err: unknown) =>
        this.logger.warn('deleteWorkspace: events-bus detach failed (sweeper will backstop)', {
          workspaceId: id,
          error: err instanceof Error ? err.message : String(err),
        }),
      );

      const response = ApiResponse.success(
        {
          message: 'Workspace deleted successfully'
        },
        requestId
      );

      res.status(200).json(response);

    } catch (error: any) {
      this.logger.error('Failed to delete workspace', {
        workspaceId: req.params.id,
        error: error.message,
        requestId,
        path
      });

      const response = ApiResponse.internalServerProblem(
        'Failed to delete workspace due to internal server error',
        path,
        requestId
      );

      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(response);
    }
  }
}