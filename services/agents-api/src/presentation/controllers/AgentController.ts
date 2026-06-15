// 🔴 PRESENTATION LAYER - Agent Controller (HTTP API)

import { Request, Response } from 'express';
import {
  CreateAgentUseCase,
  CreateAgentRequest,
  TemplateInstantiationError,
  QuotaExceededError,
} from '@application/usecases/CreateAgentUseCase';
import { TemplateNotFoundError, TemplateFetchError } from '@infrastructure/http/TemplatesApiClient';
import { StartAgentUseCase } from '@application/usecases/StartAgentUseCase';
import { StopAgentUseCase } from '@application/usecases/StopAgentUseCase';
import { RestAgentUseCase } from '@application/usecases/RestAgentUseCase';
import { WakeAgentUseCase } from '@application/usecases/WakeAgentUseCase';
import { RetireAgentUseCase } from '@application/usecases/RetireAgentUseCase';
import { AgentNotFoundError } from '@application/usecases/AgentErrors';
import { AgentRepository } from '@domain/repositories/AgentRepository';
import { UserId, AgentId, WorkspaceId } from '@domain/entities/Agent';
import { RuntimeApiClient, RuntimeProvisioningError } from '@infrastructure/http/RuntimeApiClient';
import { ApiResponse, type AuthzRequest, getPrincipalDisplay } from '@nomik/platform';
import type { Logger } from 'winston';
import { createAgentSchema, updateAgentSchema } from '@presentation/schemas/agent.schemas';

// R2-F1: validate :id is a v1-v5 UUID before letting the controller hand it to
// SQL. Pre-fix the bare string reached the pg driver and surfaced as a 500 /
// 409 with `invalid input syntax for type uuid: "<value>"` echoed verbatim
// in the public error body (the raw SQL leak). Single regex, no library.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Read & UUID-validate `:id` from the request. On a bad id, sends a 400
 *  problem-detail and returns null so the handler short-circuits. */
function readAgentIdParam(req: Request, res: Response, requestId?: string): AgentId | null {
  const raw = req.params.id;
  if (!raw || !UUID_RE.test(raw)) {
    res.status(422).json(
      ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, 'Agent id must be a valid UUID', req.path, { code: 'VALIDATION_FAILED', requestId })
    );
    return null;
  }
  return raw as AgentId;
}

// Route stack: createAuthMiddleware → requireRole(member) → workspaceContext.
// Controllers consume req.principal (set by requireRole — works for both human
// and agent tokens). Use cases keep their branded UserId param; the actor()
// helper below casts at the boundary.
type AuthenticatedRequest = AuthzRequest;

// Extract a stable "actor" identity for use-case calls + audit logs. Throws via
// getPrincipalDisplay if requireRole didn't run.
function actor(req: AuthenticatedRequest): { userId: UserId; displayName: string; email: string } {
  const d = getPrincipalDisplay(req);
  return {
    userId: d.id as UserId,
    displayName: d.displayName || d.email || d.id,
    email: d.email ?? '',
  };
}

export class AgentController {
  constructor(
    private readonly createAgentUseCase: CreateAgentUseCase,
    private readonly startAgentUseCase: StartAgentUseCase,
    private readonly stopAgentUseCase: StopAgentUseCase,
    private readonly restAgentUseCase: RestAgentUseCase,
    private readonly wakeAgentUseCase: WakeAgentUseCase,
    private readonly retireAgentUseCase: RetireAgentUseCase,
    private readonly agentRepository: AgentRepository,
    private readonly logger: Logger,
    // AGENT-RUNTIME-IMAGE-VERSIONING.md §9.2 — runtime snapshot proxy for the
    // console-web AgentDetail chip. Optional only for legacy test wiring that
    // doesn't exercise the runtime route; production wiring (Container.ts) passes it.
    private readonly runtimeApiClient?: RuntimeApiClient
  ) {}

  // Request schema for createAgent lives in presentation/schemas/agent.schemas.ts
  // (Zod — Joi is banned). `name` pattern mirrors the Agent entity's isValidName;
  // `templateId` makes `name` optional (the template supplies it).

  async createAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string || require('uuid').v4();

    try {
      // Validate authentication
      if (!req.principal?.id) {
        res.status(401).json(
          ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId })
        );
        return;
      }

      // Validate request body (Zod; presentation/schemas/agent.schemas.ts)
      const parsed = createAgentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, parsed.error.issues[0].message, req.path, { code: 'VALIDATION_FAILED', requestId })
        );
        return;
      }
      const agentData = parsed.data;

      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, 'Workspace context required (X-Workspace-Id)', req.path, { code: 'VALIDATION_FAILED', requestId })
        );
        return;
      }

      const result = await this.createAgentUseCase.execute(
        {
          ...(agentData as CreateAgentRequest),
          requestedBy: actor(req),
        },
        actor(req).userId,
        workspaceId as WorkspaceId,
      );

      this.logger.info('Agents created successfully', {
        count: result.agents.length,
        agentIds: result.agents.map((a) => a.id),
        templateId: agentData.templateId,
        userId: req.principal.id,
        requestId
      });

      // Unified response shape — always `{ agents: [...] }` so the direct
      // create and the template create surface the same wire body.
      res.status(201).json(
        ApiResponse.success(
          { agents: result.agents.map((a) => a.toPublicData()) },
          requestId,
        )
      );
    } catch (error: any) {
      if (error instanceof TemplateNotFoundError) {
        res.status(404).json(
          ApiResponse.problemDetails('template-not-found', 'Template Not Found', 404, error.message, req.path, { code: 'TEMPLATE_NOT_FOUND', requestId })
        );
        return;
      }
      if (error instanceof TemplateFetchError || error instanceof TemplateInstantiationError) {
        res.status(502).json(
          ApiResponse.problemDetails('template-fetch-failed', 'Template Fetch Failed', 502, error.message, req.path, { code: 'TEMPLATE_FETCH_FAILED', requestId })
        );
        return;
      }
      if (error instanceof QuotaExceededError) {
        res.status(402).json(
          ApiResponse.problemDetails('plan-limit-reached', 'Plan Limit Reached', 402, error.message, req.path, { code: 'PLAN_LIMIT_REACHED', requestId })
        );
        return;
      }
      // R2-F4: the Zod schema pre-validates `name` against the Agent entity's regex so
      // this rarely fires from the HTTP path — but the entity's own
      // `validateRequiredFields` is also called inside CreateAgentUseCase
      // (and may evolve), so map any client-provided-value failure to 400
      // instead of 500.
      if (AgentController.isDomainValidationError(error)) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, error.message, req.path, { code: 'VALIDATION_FAILED', requestId })
        );
        return;
      }
      this.logger.error('Failed to create agent', {
        error: error.message,
        userId: req.principal?.id,
        requestId
      });

      res.status(500).json(
        ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, 'Failed to create agent', req.path, { code: 'INTERNAL_ERROR', requestId })
      );
    }
  }

  // Entity-thrown messages we recognise as "client supplied a bad field" —
  // mapped to 400. Keep narrow: anything not on this list stays a 500 so a
  // genuine bug isn't camouflaged as a validation failure.
  private static isDomainValidationError(err: unknown): err is Error {
    if (!(err instanceof Error)) return false;
    const m = err.message;
    return (
      m.startsWith('Agent name ') ||
      m === 'Invalid agent name' ||
      m === 'Owner ID is required' ||
      m === 'Workspace ID is required (agents are workspace-scoped)' ||
      m.startsWith('Invalid skills') // Agent.updateSkills bounds (gap 3.5 edit path)
    );
  }

  async getAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;

    try {
      // Validate authentication
      if (!req.principal?.id) {
        res.status(401).json(
          ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId })
        );
        return;
      }

      const agentId = readAgentIdParam(req, res, requestId);
      if (!agentId) return;

      // RLS (workspaceContext) scopes findById to the active workspace — cross-tenant
      // ids return null = 404; no app-layer ownership check needed.
      const agent = await this.agentRepository.findById(agentId);
      if (!agent) {
        res.status(404).json(
          ApiResponse.problemDetails('not-found', 'Not Found', 404, 'Agent not found', req.path, { code: 'NOT_FOUND', requestId })
        );
        return;
      }

      res.status(200).json(
        ApiResponse.success(agent.toPublicData(), requestId)
      );
    } catch (error: any) {
      this.logger.error('Failed to get agent', {
        error: error.message,
        agentId: req.params.id,
        userId: req.principal?.id,
        requestId
      });

      res.status(500).json(
        ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, 'Failed to get agent', req.path, { code: 'INTERNAL_ERROR', requestId })
      );
    }
  }

  /**
   * AGENT-RUNTIME-IMAGE-VERSIONING.md §9.2 — runtime snapshot proxy.
   *
   * Console-web's AgentDetail page calls this to render the image-identity
   * chip (semver+gitSha + drift badge). The proxy:
   *   1. Confirms the agent exists in the active workspace's RLS scope
   *      (cross-tenant ids → 404, same as getAgent).
   *   2. Asks runtime-api for the runtime slice via s2s.
   *   3. Returns `{ runtime: RuntimeSnapshot | null }`. Null means the agent
   *      has no live container; the UI hides the chip rather than erroring.
   *
   * Closes the architectural shortcut where console-web hit runtime-api
   * directly bypassing agents-api (which broke the agents-api ownership of
   * agent metadata + the workspace-scoped RLS gate).
   */
  async getAgentRuntime(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;
    try {
      if (!req.principal?.id) {
        res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId }));
        return;
      }
      const agentId = readAgentIdParam(req, res, requestId);
      if (!agentId) return;

      // RLS-scoped existence check — confirms the agent is in the caller's workspace
      // before exposing any runtime info.
      const agent = await this.agentRepository.findById(agentId);
      if (!agent) {
        res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'Agent not found', req.path, { code: 'NOT_FOUND', requestId }));
        return;
      }

      const runtime = this.runtimeApiClient
        ? await this.runtimeApiClient.getRuntimeSnapshot(agentId).catch(() => null)
        : null;
      res.status(200).json(ApiResponse.success({ runtime }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to get agent runtime snapshot', {
        error: error.message,
        agentId: req.params.id,
        userId: req.principal?.id,
        requestId
      });
      res.status(500).json(ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, 'Failed to read runtime snapshot', req.path, { code: 'INTERNAL_ERROR', requestId }));
    }
  }

  async getUserAgents(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;

    try {
      // Validate authentication
      if (!req.principal?.id) {
        res.status(401).json(
          ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId })
        );
        return;
      }

      const offset = parseInt(req.query.offset as string) || 0;
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);

      const filters = {
        type: req.query.type as string,
        status: req.query.status as string,
        priority: req.query.priority as string,
        tags: req.query.tags ? (req.query.tags as string).split(',') : undefined,
        search: req.query.search as string
      };

      // Remove undefined filters
      Object.keys(filters).forEach(key => {
        if (filters[key as keyof typeof filters] === undefined) {
          delete filters[key as keyof typeof filters];
        }
      });

      // RLS (workspaceContext) scopes the list to the active workspace; no owner filter.
      const result = Object.keys(filters).length > 0
        ? await this.agentRepository.listInWorkspaceWithFilters(filters, { offset, limit })
        : await this.agentRepository.listInWorkspace({ offset, limit });

      const responseData = {
        agents: result.items.map(agent => agent.toPublicData()),
        pagination: {
          offset,
          limit,
          total: result.total,
          hasMore: offset + limit < result.total
        }
      };

      res.status(200).json(
        ApiResponse.success(responseData, requestId)
      );
    } catch (error: any) {
      this.logger.error('Failed to get user agents', {
        error: error.message,
        userId: req.principal?.id,
        requestId
      });

      res.status(500).json(
        ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, 'Failed to get agents', req.path, { code: 'INTERNAL_ERROR', requestId })
      );
    }
  }

  async updateAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;

    try {
      // Validate authentication
      if (!req.principal?.id) {
        res.status(401).json(
          ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId })
        );
        return;
      }

      const agentId = readAgentIdParam(req, res, requestId);
      if (!agentId) return;

      // Validate the PATCH body (Zod; bounded config + valid priority/name/skills) so a bad value
      // returns 422, not a 500 from the entity setter or the pg driver. `.strict()` also rejects an
      // attempt to set immutable/lifecycle fields (status, workspaceId) on this surface.
      const parsedUpdate = updateAgentSchema.safeParse(req.body ?? {});
      if (!parsedUpdate.success) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, parsedUpdate.error.issues[0].message, req.path, { code: 'VALIDATION_FAILED', requestId })
        );
        return;
      }
      const update = parsedUpdate.data;

      // RLS-scoped lookup; cross-tenant returns null = 404.
      const agent = await this.agentRepository.findById(agentId);
      if (!agent) {
        res.status(404).json(
          ApiResponse.problemDetails('not-found', 'Not Found', 404, 'Agent not found', req.path, { code: 'NOT_FOUND', requestId })
        );
        return;
      }

      // Apply updates
      if (update.name) {
        agent.updateName(update.name);
      }
      if (update.description !== undefined) {
        agent.updateDescription(update.description);
      }
      if (update.config) {
        agent.updateConfig(update.config);
      }
      if (update.priority) {
        agent.priority = update.priority;
        agent.updatedAt = new Date();
      }
      // Skills (gap 3.5 edit path) — the machine-routing array. Validated in the
      // entity (≤64 entries, trimmed/deduped); a bad shape throws → 422.
      if (update.skills !== undefined) {
        agent.updateSkills(update.skills);
      }

      const updatedAgent = await this.agentRepository.update(agent);

      this.logger.info('Agent updated successfully', {
        agentId: agent.id,
        userId: req.principal.id,
        requestId
      });

      res.status(200).json(
        ApiResponse.success(updatedAgent.toPublicData(), requestId)
      );
    } catch (error: any) {
      // R2-F4 mirror: `agent.updateName(...)` throws "Invalid agent name"
      // when the rename violates the entity regex — surface as 400, not 500.
      if (AgentController.isDomainValidationError(error)) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, error.message, req.path, { code: 'VALIDATION_FAILED', requestId })
        );
        return;
      }
      this.logger.error('Failed to update agent', {
        error: error.message,
        agentId: req.params.id,
        userId: req.principal?.id,
        requestId
      });

      res.status(500).json(
        ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, 'Failed to update agent', req.path, { code: 'INTERNAL_ERROR', requestId })
      );
    }
  }

  async startAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;
    if (!req.principal?.id) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId }));
      return;
    }
    const agentId = readAgentIdParam(req, res, requestId);
    if (!agentId) return;
    try {
      const a = actor(req);
      const agent = await this.startAgentUseCase.execute({
        agentId,
        ownerId: a.userId,
        requestedBy: a,
        // Active workspace comes from the request's RLS context (set by workspaceContext).
        workspaceId: req.ctx?.workspaceId,
      });
      res.status(200).json(ApiResponse.success(agent.toPublicData(), requestId));
    } catch (error) {
      this.handleTransitionError(error, res, requestId, 'start');
    }
  }

  async stopAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;
    if (!req.principal?.id) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId }));
      return;
    }
    const agentId = readAgentIdParam(req, res, requestId);
    if (!agentId) return;
    try {
      const agent = await this.stopAgentUseCase.execute({
        agentId,
        ownerId: actor(req).userId,
      });
      res.status(200).json(ApiResponse.success(agent.toPublicData(), requestId));
    } catch (error) {
      this.handleTransitionError(error, res, requestId, 'stop');
    }
  }

  // Lifecycle standby pair (next-UX P4, gap 3.1). rest() parks an active agent; wake() resumes a
  // resting one (refusing the 'error' state via the domain). Both are pure metadata flips — no
  // runtime call — so they mirror stopAgent's shape, not startAgent's.
  async restAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;
    if (!req.principal?.id) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId }));
      return;
    }
    const agentId = readAgentIdParam(req, res, requestId);
    if (!agentId) return;
    try {
      const agent = await this.restAgentUseCase.execute({ agentId, ownerId: actor(req).userId });
      res.status(200).json(ApiResponse.success(agent.toPublicData(), requestId));
    } catch (error) {
      this.handleTransitionError(error, res, requestId, 'rest');
    }
  }

  async wakeAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;
    if (!req.principal?.id) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId }));
      return;
    }
    const agentId = readAgentIdParam(req, res, requestId);
    if (!agentId) return;
    try {
      const agent = await this.wakeAgentUseCase.execute({ agentId, ownerId: actor(req).userId });
      res.status(200).json(ApiResponse.success(agent.toPublicData(), requestId));
    } catch (error) {
      this.handleTransitionError(error, res, requestId, 'wake');
    }
  }

  // retire() = terminal decommission (terminates live sessions best-effort, then marks 'retired').
  // ORG-CHANGING — the route gates this to admin; the use case mirrors stop's teardown.
  async retireAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;
    if (!req.principal?.id) {
      res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId }));
      return;
    }
    const agentId = readAgentIdParam(req, res, requestId);
    if (!agentId) return;
    try {
      const agent = await this.retireAgentUseCase.execute({ agentId, ownerId: actor(req).userId });
      res.status(200).json(ApiResponse.success(agent.toPublicData(), requestId));
    } catch (error) {
      this.handleTransitionError(error, res, requestId, 'retire');
    }
  }

  // Known domain transition messages — safe to surface to the client. Anything
  // else (a raw pg `invalid input syntax for type uuid: …`, a repo-level
  // wrapper, an HTTP timeout text) stays internal and the response carries a
  // generic message + the requestId for log correlation. Round-1 §B2 + §F1
  // surfaced these as 409 bodies with the raw SQL syntax inside; F1 now
  // catches the bad input at the controller, but this is the belt-and-braces
  // for any other internal error that lands in `agent.start()` / `.stop()`.
  private static TRANSITION_MESSAGE_ALLOWLIST = new Set<string>([
    'Cannot start agent in error state',
    'Cannot wake agent in error state',
  ]);

  private handleTransitionError(error: unknown, res: Response, requestId: string, action: 'start' | 'stop' | 'rest' | 'wake' | 'retire'): void {
    const instance = res.req.path;
    if (error instanceof AgentNotFoundError) {
      res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'Agent not found', instance, { code: 'NOT_FOUND', requestId }));
      return;
    }
    if (error instanceof RuntimeProvisioningError) {
      this.logger.error(`Runtime provisioning failed during ${action}`, { error: error.message, requestId });
      res.status(502).json(ApiResponse.problemDetails('runtime-unavailable', 'Runtime Unavailable', 502, error.message, instance, { code: 'RUNTIME_UNAVAILABLE', requestId }));
      return;
    }
    const raw = error instanceof Error ? error.message : '';
    this.logger.error(`Failed to ${action} agent`, { error: raw, requestId });
    const publicMessage = AgentController.TRANSITION_MESSAGE_ALLOWLIST.has(raw)
      ? raw
      : `Failed to ${action} agent`;
    res.status(409).json(ApiResponse.problemDetails('invalid-transition', 'Invalid Transition', 409, publicMessage, instance, { code: 'INVALID_TRANSITION', requestId }));
  }

  async deleteAgent(req: AuthenticatedRequest, res: Response): Promise<void> {
    const requestId = req.headers['x-request-id'] as string;

    try {
      // Validate authentication
      if (!req.principal?.id) {
        res.status(401).json(
          ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'Authentication required', req.path, { code: 'UNAUTHORIZED', requestId })
        );
        return;
      }

      const agentId = readAgentIdParam(req, res, requestId);
      if (!agentId) return;

      // Authorize FIRST via an RLS-scoped read: confirm the agent lives in the caller's workspace
      // before we touch its runtime. The s2s teardown below is keyed by agentId ONLY (not RLS-bound),
      // so terminating before this would let a caller tear down a CROSS-TENANT agent's sessions. Null
      // ⇒ not ours / gone ⇒ 404.
      const agent = await this.agentRepository.findById(agentId);
      if (!agent) {
        res.status(404).json(
          ApiResponse.problemDetails('not-found', 'Not Found', 404, 'Agent not found', req.path, { code: 'NOT_FOUND', requestId })
        );
        return;
      }

      // P1-15 (DEEP-AUDIT §re-verify): tear down the agent's runtime (containers + sessions) BEFORE
      // dropping the durable row — else the row is gone and NOTHING reaps the Docker container, which
      // is orphaned forever. Idempotent (a stopped agent → no-op). If runtime-api is unreachable we
      // ABORT (502) rather than orphan; the operator retries when it's healthy. Skipped only on the
      // test path (no runtimeApiClient wired).
      if (this.runtimeApiClient) {
        try {
          const torn = await this.runtimeApiClient.terminateAllSessionsForAgent(agentId);
          this.logger.info('Agent runtime torn down before delete', { agentId, terminated: torn.count, requestId });
        } catch (err: any) {
          this.logger.error('Agent delete aborted — runtime teardown failed (would orphan the container)', {
            agentId, error: err?.message ?? String(err), requestId,
          });
          res.status(502).json(
            ApiResponse.problemDetails('runtime-teardown-failed', 'Bad Gateway', 502, "Could not tear down the agent's runtime; not deleting to avoid orphaning its container. Try again.", req.path, { code: 'RUNTIME_TEARDOWN_FAILED', requestId })
          );
          return;
        }
      }

      // RLS scopes the DELETE to the active workspace; a row vanishing between the read and here
      // (a concurrent delete) ⇒ 0 rows ⇒ treat as already gone.
      const deleted = await this.agentRepository.delete(agentId);
      if (!deleted) {
        res.status(404).json(
          ApiResponse.problemDetails('not-found', 'Not Found', 404, 'Agent not found', req.path, { code: 'NOT_FOUND', requestId })
        );
        return;
      }

      this.logger.info('Agent deleted successfully', {
        agentId,
        userId: req.principal.id,
        requestId
      });

      res.status(200).json(
        ApiResponse.success({ deleted: true }, requestId)
      );
    } catch (error: any) {
      this.logger.error('Failed to delete agent', {
        error: error.message,
        agentId: req.params.id,
        userId: req.principal?.id,
        requestId
      });

      res.status(500).json(
        ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, 'Failed to delete agent', req.path, { code: 'INTERNAL_ERROR', requestId })
      );
    }
  }
}