// 🔴 PRESENTATION LAYER - Sandbox Session Controller (API-Only HTTP)

import { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { browserGatePolicy, type BrowserGateMode } from '../../domain/services/browserGatePolicy';
import type { Logger } from 'winston';
import { IDENTITY_ERROR_CODES, getPrincipalDisplay, mintServiceToken, SERVICE_AUDIENCE, type AuthzRequest } from '@nomik/platform';
import { appEnv } from '../../infrastructure/config/environment';
import { CreateSessionUseCase } from '../../application/usecases/CreateSession/CreateSessionUseCase';
import { CreateSessionRequest } from '../../application/usecases/CreateSession/CreateSessionRequest';
import { RecreateAgentUseCase } from '../../application/usecases/RecreateAgent/RecreateAgentUseCase';
import { SandboxSessionRepository } from '../../domain/repositories/SandboxSessionRepository';
import type { SandboxSession } from '../../domain/entities/SandboxSession';
import { TerminalWebSocketService } from '../../infrastructure/websocket/TerminalWebSocketService';
import { createSessionId } from '../../domain/entities/SandboxSession';
import { ApiResponse } from '@nomik/platform';
import { ContainerService } from '../../domain/services/ContainerService';
import { PtyService } from '../../infrastructure/pty/PtyService';
import { ChannelStore } from '../../infrastructure/messaging/ChannelStore';
import { callerOwnsWorkspace } from '../../infrastructure/http/WorkspaceOwnershipClient';
import { AgentWorkspaceUnresolvableError } from '../../config/AgentWorkspaceResolver';
import { CrossWorkspaceAccessError, currentOperator } from '../../infrastructure/messaging/operatorContext';
import { getBrowserRelayService } from '../../infrastructure/websocket/BrowserRelayWebSocketService';

// Session ids are v4 UUIDs (SandboxSession.createSessionId → uuidv4). Validate path params at the
// boundary so a malformed id returns 400, never reaching the repo as a 500. Version-agnostic shape
// to match the membership middleware / HireController regex used elsewhere in this service.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

export class SandboxSessionController {
  constructor(
    private readonly createSessionUseCase: CreateSessionUseCase,
    private readonly sessionRepository: SandboxSessionRepository,
    private readonly websocketService: TerminalWebSocketService,
    private readonly containerService: ContainerService,
    private readonly ptyService: PtyService,
    private readonly channelStore: ChannelStore,
    private readonly recreateAgentUseCase: RecreateAgentUseCase,
    private readonly logger: Logger
  ) {}

  // ── BROWSER-CONTROL PR4b — browser-unit ensure + gate ──────────────────────────
  // Per-session gate tokens the broker presents back to /internal/browser-gate, plus
  // per-agent ATTENDED leases (a human authorized live oversight for a TTL). The gate
  // DERIVES the mode from the lease at decision time — never from the agent. NOTE: a
  // multi-instance runtime-api needs a SHARED store (Redis) here; this in-memory form is
  // single-instance. The unit TTL-lease + reaper (PR3) bound a unit's lifetime regardless.
  private readonly browserGateTokens = new Map<string, { agentId: string; workspaceId: string }>();
  private readonly attendedLeases = new Map<string, number>(); // agentId → lease expiry (ms-epoch)

  // POST /api/sandbox/browser-unit/ensure — lazily provision (or reuse) THIS agent's
  // browser unit; returns the tenant-net broker URL the agent's `browser` tool connects to.
  async ensureBrowserUnit(req: Request, res: Response): Promise<void> {
    const areq = req as AuthzRequest;
    if (!areq.principal) { res.status(401).json(ApiResponse.problemDetails('auth-required', 'Authentication Required', 401, 'A valid token is required', req.path, { code: 'AUTH_REQUIRED' })); return; }
    const workspaceId = (req as { ctx?: { workspaceId?: string } }).ctx?.workspaceId;
    if (!workspaceId) { res.status(400).json(ApiResponse.problemDetails('workspace-required', 'Workspace Required', 400, 'workspace context required', req.path, { code: 'WORKSPACE_REQUIRED' })); return; }
    if (!this.containerService.createBrowserUnit) {
      res.status(501).json(ApiResponse.problemDetails('not-supported', 'Not Supported', 501, 'browser units are not supported on this runtime', req.path, { code: 'NOT_SUPPORTED' }));
      return;
    }
    const agentId = areq.principal.id; // an agent ensures its OWN unit
    const gateToken = randomUUID();
    // FULL-AUTO consent (operator choice, BROWSER_AUTO_ATTENDED): grant the attended lease on every
    // ensure so consequential actions work prompt-free. Otherwise the session stays UNATTENDED and a
    // human must promote it via POST .../browser-unit/:agentId/authorize — the agent can never assert
    // it itself. Either way the Chrome "Nomik Bridge is debugging" bar is the honest live signal.
    if (appEnv.browserUnit.autoAttended) {
      this.attendedLeases.set(agentId, Date.now() + appEnv.docker.browserUnitLeaseMs);
    }
    this.browserGateTokens.set(gateToken, { agentId, workspaceId });
    try {
      const gateUrl = appEnv.browserUnit.gateUrl;
      // Capture endpoint sits next to the gate on the same host (T1.1). Default = derive from
      // the gate URL so the two stay in lockstep; override with BROWSER_CAPTURE_URL if needed.
      const captureUrl = appEnv.browserUnit.captureUrl ?? gateUrl.replace('/internal/browser-gate', '/internal/browser-capture');
      // Device backend (BROWSER-EXTENSION-RELAY): if the agent asked for the device path AND a paired
      // extension is online for this workspace, drive the USER'S own browser. Otherwise transparently
      // fall back to the cloud unit (no extension online ⇒ requestPairing returns null).
      const body = (req.body ?? {}) as { mode?: string; allowlist?: unknown };
      const allowlist = Array.isArray(body.allowlist) ? body.allowlist.filter((x): x is string => typeof x === 'string') : [];
      if (body.mode === 'device' && allowlist.length > 0) {
        const pairing = await getBrowserRelayService()?.requestPairing({
          workspaceId,
          agent: { id: agentId, name: getPrincipalDisplay(req).displayName },
          allowlist,
        });
        if (pairing) {
          const relayUrl = process.env.BROWSER_RELAY_URL ?? 'ws://runtime-api:3104/ws/browser-relay/unit';
          const deviceHandle = await this.containerService.createBrowserUnit({
            agentId, workspaceId, gateUrl, gateToken, captureUrl,
            mode: 'device', relayUrl, pairingCode: pairing.pairingCode, relayToken: pairing.relayToken,
          });
          res.json(ApiResponse.success({ brokerUrl: deviceHandle.brokerUrl, backend: 'device' }));
          return;
        }
      }
      const handle = await this.containerService.createBrowserUnit({ agentId, workspaceId, gateUrl, gateToken, captureUrl });
      res.json(ApiResponse.success({ brokerUrl: handle.brokerUrl, backend: 'cloud' }));
    } catch (error) {
      this.browserGateTokens.delete(gateToken);
      this.logger.error('browser-unit.ensure.failed', { agentId, err: error instanceof Error ? error.message : String(error) });
      res.status(502).json(ApiResponse.problemDetails('internal-server-error', 'Internal Server Error', 502, 'Failed to provision browser unit', req.path, { code: 'INTERNAL_SERVER_ERROR' }));
    }
  }

  // POST /internal/browser-gate — the broker's HttpGate calls this with the per-session
  // gate token (Bearer) + the action evidence. FAIL-CLOSED: reads pass at the broker (no
  // gate call); navigate is low-risk → allow; click/type are consequential → DENY pending
  // approval until the mandate + human-approval plane is wired here (the live-session work,
  // BROWSER-CONTROL §14). NEVER auto-approves a consequential write.
  async browserGate(req: Request, res: Response): Promise<void> {
    const auth = req.headers.authorization;
    const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const ctx = token ? this.browserGateTokens.get(token) : undefined;
    if (!ctx) { res.status(403).json({ decision: 'deny', reason: 'invalid-gate-token' }); return; }
    const actionKind = (req.body as { actionKind?: string } | undefined)?.actionKind ?? '';
    // Mode is DERIVED from the attended lease — the agent cannot assert it.
    const mode: BrowserGateMode = (this.attendedLeases.get(ctx.agentId) ?? 0) > Date.now() ? 'attended' : 'unattended';
    const verdict = browserGatePolicy(actionKind, mode);
    this.logger.info('browser-gate.decision', { agentId: ctx.agentId, actionKind, mode, decision: verdict.decision });
    res.json(verdict);
  }

  // POST /internal/browser-capture — BROWSER-CONTROL T1.1. The broker calls this (with the
  // per-session gate token) to persist a credential it captured under gate approval. The
  // SECRET arrives here and is forwarded to workspaces-api's vault over s2s — it NEVER passed
  // through the agent/model, and it is NEVER logged. We re-check the attended lease (defense in
  // depth: the broker already gated 'capture' via /internal/browser-gate, which requires
  // attended) and reply with ONLY {ok, bindingId} / {ok:false, reason} — never the secret or
  // the provider's error text. Mounted OUTSIDE /api/sandbox auth, like /internal/browser-gate.
  async browserCapture(req: Request, res: Response): Promise<void> {
    const auth = req.headers.authorization;
    const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const ctx = token ? this.browserGateTokens.get(token) : undefined;
    if (!ctx) { res.status(403).json({ ok: false, reason: 'invalid-gate-token' }); return; }
    // ctx.agentId is the agent's principal id (set in ensureBrowserUnit from req.principal.id) —
    // a valid identity.principals.id, used as the binding's created_by_principal_id downstream.
    const attended = (this.attendedLeases.get(ctx.agentId) ?? 0) > Date.now();
    if (!attended) {
      this.logger.info('browser-capture.denied_unattended', { agentId: ctx.agentId });
      res.status(403).json({ ok: false, reason: 'unattended — capture requires an attended session' });
      return;
    }
    const body = req.body as { kind?: unknown; authMode?: unknown; secret?: unknown } | undefined;
    const kind = typeof body?.kind === 'string' ? body.kind : '';
    const authMode = typeof body?.authMode === 'string' && body.authMode ? body.authMode : 'api_key';
    const secret = typeof body?.secret === 'string' ? body.secret : '';
    if (!kind || !secret) { res.status(400).json({ ok: false, reason: 'kind + secret required' }); return; }

    try {
      // s2s assertion bound to (workspace, agent-principal) — workspaces-api pins the caller to
      // 'runtime-api' and authorizes the binding's workspace off the TOKEN, not the body.
      const s2sToken = mintServiceToken('runtime-api', SERVICE_AUDIENCE, {
        claims: { workspaceId: ctx.workspaceId, agentPrincipalId: ctx.agentId },
      });
      const base = appEnv.services.workspacesApiUrl;
      const wsRes = await fetch(`${base}/v1/connectors/_s2s/provision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${s2sToken}` },
        body: JSON.stringify({ kind, authMode, secret }),
      });
      const data = (await wsRes.json().catch(() => ({}))) as { binding?: { id?: string }; reason?: string };
      if (!wsRes.ok) {
        // Coarse reason only — never echo the provider error (could contain the secret).
        this.logger.info('browser-capture.rejected', { agentId: ctx.agentId, kind, status: wsRes.status, reason: data.reason });
        res.status(200).json({ ok: false, reason: data.reason ?? `provision-failed-${wsRes.status}` });
        return;
      }
      this.logger.info('browser-capture.bound', { agentId: ctx.agentId, kind, bindingId: data.binding?.id });
      res.status(200).json({ ok: true, bindingId: data.binding?.id });
    } catch (error) {
      // NB: never include the secret in the error log.
      this.logger.error('browser-capture.failed', { agentId: ctx.agentId, kind, err: error instanceof Error ? error.message : String(error) });
      res.status(200).json({ ok: false, reason: 'capture-forward-failed' });
    }
  }

  // POST /api/sandbox/browser-unit/:agentId/authorize — a HUMAN grants an attended lease
  // so the gate approves consequential (click/type) actions for a bounded window. The
  // route is requireHuman()-gated (an agent JWT 403s): the operator asserts live oversight
  // (the live-view UI calls this while watching). Body: optional { ttlMs } (capped 1h).
  async authorizeBrowserSession(req: Request, res: Response): Promise<void> {
    const agentId = req.params.agentId;
    if (!agentId) { res.status(400).json(ApiResponse.problemDetails('agent-required', 'Agent Required', 400, 'agent id required', req.path, { code: 'AGENT_REQUIRED' })); return; }
    const reqTtl = Number((req.body as { ttlMs?: unknown } | undefined)?.ttlMs);
    const ttlMs = Number.isFinite(reqTtl) && reqTtl > 0 ? Math.min(reqTtl, 60 * 60 * 1000) : 10 * 60 * 1000;
    const expiry = Date.now() + ttlMs;
    this.attendedLeases.set(agentId, expiry);
    this.logger.info('browser-gate.attended_granted', { agentId, ttlMs });
    res.json(ApiResponse.success({ agentId, mode: 'attended', expiresAt: new Date(expiry).toISOString() }));
  }

  // POST /api/sandbox/browser-unit/:agentId/revoke — a HUMAN ends the attended lease
  // (stops watching) → the gate reverts to fail-closed for consequential actions. Idempotent.
  async revokeBrowserSession(req: Request, res: Response): Promise<void> {
    const agentId = req.params.agentId;
    if (!agentId) { res.status(400).json(ApiResponse.problemDetails('agent-required', 'Agent Required', 400, 'agent id required', req.path, { code: 'AGENT_REQUIRED' })); return; }
    this.attendedLeases.delete(agentId);
    this.logger.info('browser-gate.attended_revoked', { agentId });
    res.json(ApiResponse.success({ agentId, mode: 'unattended' }));
  }

  // POST /api/sandbox/agents/:id/recreate
  // Rebuild an agent from scratch with the latest image — the sandbox-form path as one call.
  // body: { freshConversation?, wipeMemory?, purgeChat?, persona?, model?, engine?, name? }
  async recreateAgent(req: Request, res: Response): Promise<void> {
    const agentId = req.params.id;
    const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
    if (!agentId || !AGENT_ID_RE.test(agentId)) {
      res.status(422).json(ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Invalid agent id', req.path, { errors: [{ field: 'id', message: 'Invalid agent id', value: agentId }] }));
      return;
    }
    try {
      const response = await this.recreateAgentUseCase.execute({
        agentId,
        freshConversation: req.body?.freshConversation === true,
        wipeMemory: req.body?.wipeMemory === true,
        purgeChat: req.body?.purgeChat === true,
        persona: req.body?.persona,
        model: typeof req.body?.model === 'string' ? req.body.model : undefined,
        engine: typeof req.body?.engine === 'string' ? req.body.engine : undefined,
        // LLM-INTEGRATION-UNIFIED per-agent pin (the LLM connector kind).
        provider: typeof req.body?.provider === 'string' ? req.body.provider : undefined,
        // 🧭 AUTO MODEL ROUTING — routing strategy (auto/eco/fixed) for this agent.
        modelMode: (req.body?.modelMode === 'auto' || req.body?.modelMode === 'eco' || req.body?.modelMode === 'fixed') ? req.body.modelMode : undefined,
        name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      });
      const httpResponse = response.toHttpResponse(req.path);
      if (httpResponse.statusCode >= 400) res.type('application/problem+json');
      res.status(httpResponse.statusCode).json(httpResponse.body);
    } catch (error) {
      if (error instanceof AgentWorkspaceUnresolvableError) {
        res.status(404).json(ApiResponse.notFoundProblem('agent', agentId, req.path));
        return;
      }
      if (error instanceof CrossWorkspaceAccessError) {
        res.status(403).json(ApiResponse.forbiddenProblem('You do not have permission to access this resource', req.path));
        return;
      }
      this.logger.error('agent.recreate.error', {
        agentId,
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to recreate agent', req.path));
    }
  }

  // POST /api/sandbox/sessions
  async createSession(req: Request, res: Response): Promise<void> {
    try {
      // WS-ISO + IDENTITY-UNIFICATION.md §1.1: every session carries a real
      // {principal, workspaceId}. requireRole populates req.principal — both
      // human and agent tokens converge on it. Class A: agent-callable (Nomik
      // can create sandbox sessions for sub-agents).
      const areq = req as AuthzRequest;
      if (!areq.principal) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(401).json({
          type: 'authentication-required', title: 'Unauthorized', status: 401,
          detail: 'A valid access token is required to create a session',
          code: IDENTITY_ERROR_CODES.AUTH_REQUIRED,
        });
        return;
      }
      const principal = getPrincipalDisplay(areq);
      const workspaceId = req.body.workspaceId;
      if (!workspaceId || typeof workspaceId !== 'string' || !workspaceId.trim()) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(400).json({
          type: 'workspace-required', title: 'Bad Request', status: 400,
          detail: 'workspaceId is required',
          code: IDENTITY_ERROR_CODES.WORKSPACE_REQUIRED,
        });
        return;
      }
      const auth = req.headers.authorization;
      const token = auth && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
      if (!(await callerOwnsWorkspace(token, workspaceId))) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json({
          type: 'not-workspace-owner', title: 'Forbidden', status: 403,
          detail: 'You do not have access to the requested workspace',
          code: IDENTITY_ERROR_CODES.NOT_A_MEMBER,
        });
        return;
      }

      const createRequest: CreateSessionRequest = {
        agentId: req.body.agentId,
        userId: principal.id,                       // unified principal id (works for both human and agent callers)
        userName: principal.displayName,            // display name from getPrincipalDisplay
        workspaceId,                                // active workspace for this session
        sandboxId: req.body.sandboxId,
        cliType: req.body.cliType,  // Support CLI type selection
        autonomous: req.body.autonomous !== false,  // Autonomous by default (opt out with autonomous:false)
        persona: req.body.persona,  // Agent persona (identity/skills/org) → workspace/.memory/persona.json
        model: req.body.model,  // → AGENT_MODEL (engine model) + ANTHROPIC_MODEL Claude shim
        engine: req.body.engine,  // autonomous worker engine: claude (default) | codex | gemini
        configuration: req.body.configuration
      };

      const response = await this.createSessionUseCase.execute(createRequest);
      const httpResponse = response.toHttpResponse(req.path);

      // Optional friendly name → store as the agent's chat alias.
      // CHAT-LEAK fix: setAlias is now per-workspace KV (signature requires wsId).
      const createdAgentId = httpResponse.body?.data?.agentId || req.body.agentId;
      if (typeof req.body.name === 'string' && req.body.name.trim() && createdAgentId) {
        try {
          await this.channelStore.setAlias(workspaceId, createdAgentId, req.body.name.trim().slice(0, 64));
        } catch (aliasError) {
          this.logger.warn('agent.alias.set.failed', {
            workspaceId,
            agentId: createdAgentId,
            err: aliasError instanceof Error ? aliasError.message : String(aliasError),
          });
        }
      }

      if (httpResponse.statusCode >= 400) res.type('application/problem+json');
      res.status(httpResponse.statusCode).json(httpResponse.body);

    } catch (error) {
      this.logger.error('session.create.error', {
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(
        ApiResponse.internalServerProblem(
          'An unexpected error occurred while creating the session',
          req.path
        )
      );
    }
  }

  // GET /api/sandbox/sessions/:sessionId
  async getSession(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = req.params.sessionId;

      if (!isUuid(sessionId)) {
        res.status(400).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 400, 'Session ID must be a valid UUID', req.path, {
            errors: [{ field: 'sessionId', message: 'Session ID must be a valid UUID', value: sessionId }]
          })
        );
        return;
      }

      const session = await this.sessionRepository.findById(createSessionId(sessionId));

      if (!session) {
        res.status(404).json(
          ApiResponse.notFoundProblem('Session', sessionId, req.path)
        );
        return;
      }

      res.json(ApiResponse.success({
        session: {
          id: session.id.value,
          sandboxId: session.sandboxId,
          agentId: session.agentId,
          status: session.status,
          configuration: session.configuration,
          containerId: session.containerId,
          createdAt: session.createdAt,
          lastActivity: session.lastActivity,
          isActive: session.isActive
        }
      }));

    } catch (error) {
      this.logger.error('session.get.error', {
        sessionId: req.params.sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(
        ApiResponse.internalServerProblem(
          'An unexpected error occurred while retrieving the session',
          req.path
        )
      );
    }
  }

  // GET /api/sandbox/sessions
  async listSessions(req: Request, res: Response): Promise<void> {
    try {
      // CROSS-WORKSPACE LEAK FIX (INCIDENT-2026-05-29). Scope every read to the
      // request workspace. findAll / findActiveSessions span all tenants and RLS is
      // inert (BYPASSRLS role), so an unscoped read here leaked other workspaces'
      // sessions to any authenticated member.
      const workspaceId = currentOperator()?.workspaceId;
      if (!workspaceId) {
        res.status(403).json(ApiResponse.forbiddenProblem('You do not have permission to access this resource', req.path));
        return;
      }
      const agentId = req.query.agentId as string;
      const status = req.query.status as string;
      // Clamp pagination so a caller can't request an unbounded page (DoS / memory pressure).
      const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 1000);
      const offset = Math.max(parseInt(req.query.offset as string) || 0, 0);

      let sessions;

      if (agentId) {
        sessions = status === 'active'
          ? await this.sessionRepository.findActiveByAgentId(agentId)
          : await this.sessionRepository.findByAgentId(agentId);
        // agentId is caller-supplied — a cross-workspace id must not surface another
        // tenant's sessions. The …ByAgentId queries aren't workspace-scoped, so filter here.
        sessions = sessions.filter(s => s.workspaceId === workspaceId);
      } else if (status === 'active') {
        sessions = await this.sessionRepository.findActiveByWorkspace(workspaceId);
      } else {
        sessions = await this.sessionRepository.findByWorkspace(workspaceId, limit, offset);
      }

      const sessionList = sessions.map(session => ({
        id: session.id.value,
        sandboxId: session.sandboxId,
        agentId: session.agentId,
        status: session.status,
        configuration: session.configuration,
        containerId: session.containerId,
        createdAt: session.createdAt,
        lastActivity: session.lastActivity,
        isActive: session.isActive
      }));

      res.json(ApiResponse.success({
        sessions: sessionList,
        pagination: {
          limit,
          offset,
          total: sessionList.length
        }
      }));

    } catch (error) {
      this.logger.error('session.list.error', {
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(
        ApiResponse.internalServerProblem(
          'An unexpected error occurred while listing sessions',
          req.path
        )
      );
    }
  }

  // DELETE /api/sandbox/sessions/:sessionId
  // Best-effort cleanup + mark-terminated for ONE session. Behavior preserved verbatim from the
  // original inline route — extracted so `terminateAllForAgent` can apply the same logic in a loop.
  private async _terminateOne(session: SandboxSession): Promise<void> {
    try {
      if (session.ptyId) {
        try {
          await this.ptyService.killPty(session.ptyId);
          this.logger.info('pty.killed', { ptyId: session.ptyId });
        } catch (ptyError) {
          this.logger.warn('pty.cleanup.warning', {
            ptyId: session.ptyId,
            err: ptyError instanceof Error ? ptyError.message : String(ptyError),
          });
        }
      }
      if (session.containerId) {
        try {
          await this.containerService.stopContainer(session.containerId);
          this.logger.info('container.stopped', { containerId: session.containerId });
        } catch (stopError) {
          this.logger.warn('container.stop.warning', {
            containerId: session.containerId,
            err: stopError instanceof Error ? stopError.message : String(stopError),
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
        try {
          await this.containerService.removeContainer(session.containerId);
          this.logger.info('container.removed', { containerId: session.containerId });
        } catch (removeError) {
          const removeMsg = removeError instanceof Error ? removeError.message : String(removeError);
          if (removeMsg.includes('already in progress') || removeMsg.includes('no such container')) {
            this.logger.debug('container.remove.already_cleaning', {
              containerId: session.containerId,
            });
          } else {
            this.logger.warn('container.remove.warning', {
              containerId: session.containerId,
              err: removeMsg,
            });
          }
        }
      }
    } catch (cleanupError) {
      this.logger.warn('session.cleanup.warning', {
        sessionId: session.id.value,
        err: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
    session.terminate();
    await this.sessionRepository.save(session);
  }

  async terminateSession(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = req.params.sessionId;
      if (!isUuid(sessionId)) {
        res.status(400).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 400, 'Session ID must be a valid UUID', req.path, {
            errors: [{ field: 'sessionId', message: 'Session ID must be a valid UUID', value: sessionId }]
          })
        );
        return;
      }
      const session = await this.sessionRepository.findById(createSessionId(sessionId));
      if (!session) {
        res.status(404).json(ApiResponse.notFoundProblem('Session', sessionId, req.path));
        return;
      }
      await this._terminateOne(session);
      res.json(
        ApiResponse.success({
          sessionId: session.id.value,
          status: session.status,
          message: 'Session terminated successfully',
        })
      );
    } catch (error) {
      this.logger.error('session.terminate.error', {
        sessionId: req.params.sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(
        ApiResponse.internalServerProblem('An unexpected error occurred while terminating the session', req.path)
      );
    }
  }

  // DELETE /api/sandbox/_s2s/agents/:agentId/sessions — terminate ALL active sessions for an agent.
  // Used by agents-api `StopAgentUseCase` to robustly kill the container regardless of whether the
  // agent row's `runtime_session_id` was populated (the `agentctl` direct-create path doesn't set
  // it). Idempotent: empty list → 200 with terminated:[].
  async terminateAllForAgent(req: Request, res: Response): Promise<void> {
    try {
      const agentId = req.params.agentId;
      if (!agentId) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Agent ID is required', req.path, {
            errors: [{ field: 'agentId', message: 'Agent ID is required' }]
          })
        );
        return;
      }
      const sessions = await this.sessionRepository.findActiveByAgentId(agentId);
      const terminated: string[] = [];
      for (const session of sessions) {
        try {
          await this._terminateOne(session);
          terminated.push(session.id.value);
        } catch (e) {
          this.logger.warn('session.terminate.warning', {
            sessionId: session.id.value,
            agentId,
            err: e instanceof Error ? e.message : String(e),
          });
        }
      }
      res.json(ApiResponse.success({ agentId, terminated, count: terminated.length }));
    } catch (error) {
      this.logger.error('agent.terminate_all.error', {
        agentId: req.params.agentId,
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to terminate sessions for agent', req.path));
    }
  }

  // DELETE /api/sandbox/_s2s/workspaces/:workspaceId/sessions — terminate EVERY active session in a
  // workspace. The workspace-scoped twin of `terminateAllForAgent`, used by workspaces-api's GDPR
  // erase (P1-20): a workspace being permanently erased must have its running agent containers torn
  // down BEFORE its data planes drop, else the containers keep running with the about-to-be-deleted
  // workspace's data mounted. Scopes via `findActiveByWorkspace` (explicit `WHERE workspace_id`
  // predicate, defense-in-depth on top of the caller-bound RLS GUC). Idempotent: no live sessions →
  // 200 with terminated:[].
  async terminateAllForWorkspace(req: Request, res: Response): Promise<void> {
    try {
      const workspaceId = req.params.workspaceId;
      if (!workspaceId) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Workspace ID is required', req.path, {
            errors: [{ field: 'workspaceId', message: 'Workspace ID is required' }]
          })
        );
        return;
      }
      const sessions = await this.sessionRepository.findActiveByWorkspace(workspaceId);
      const terminated: string[] = [];
      for (const session of sessions) {
        try {
          await this._terminateOne(session);
          terminated.push(session.id.value);
        } catch (e) {
          this.logger.warn('session.terminate.warning', {
            sessionId: session.id.value,
            workspaceId,
            err: e instanceof Error ? e.message : String(e),
          });
        }
      }
      res.json(ApiResponse.success({ workspaceId, terminated, count: terminated.length }));
    } catch (error) {
      this.logger.error('workspace.terminate_all.error', {
        workspaceId: req.params.workspaceId,
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to terminate sessions for workspace', req.path));
    }
  }

  // POST /api/sandbox/sessions/:sessionId/resize
  async resizeTerminal(req: Request, res: Response): Promise<void> {
    try {
      const sessionId = req.params.sessionId;
      const { cols, rows } = req.body;

      if (!isUuid(sessionId)) {
        res.status(400).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 400, 'Session ID must be a valid UUID', req.path, {
            errors: [{ field: 'sessionId', message: 'Session ID must be a valid UUID', value: sessionId }]
          })
        );
        return;
      }

      if (!cols || !rows || typeof cols !== 'number' || typeof rows !== 'number') {
        res.status(422).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Invalid dimensions: cols and rows must be numbers', req.path, {
            errors: [{
              field: 'dimensions',
              message: 'Invalid dimensions: cols and rows must be numbers',
              value: { cols, rows }
            }]
          })
        );
        return;
      }

      const session = await this.sessionRepository.findById(createSessionId(sessionId));
      if (!session) {
        res.status(404).json(
          ApiResponse.notFoundProblem('Session', sessionId, req.path)
        );
        return;
      }

      if (!session.ptyId) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Session does not have an active terminal', req.path, {
            errors: [{
              field: 'ptyId',
              message: 'Session does not have an active terminal',
              value: null
            }]
          })
        );
        return;
      }

      const ptyProcess = this.ptyService.getPty(session.id.value);
      if (!ptyProcess) {
        res.status(422).json(
          ApiResponse.problemDetails('validation-error', 'Validation Failed', 422, 'Terminal process not found', req.path, {
            errors: [{
              field: 'ptyProcess',
              message: 'Terminal process not found',
              value: session.ptyId
            }]
          })
        );
        return;
      }

      ptyProcess.resize({ cols, rows });
      session.updateDimensions({ cols, rows });
      await this.sessionRepository.update(session);

      res.json(ApiResponse.success({
        sessionId: session.id.value,
        dimensions: { cols, rows },
        message: 'Terminal resized successfully'
      }));

    } catch (error) {
      this.logger.error('terminal.resize.error', {
        sessionId: req.params.sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(
        ApiResponse.internalServerProblem(
          'An unexpected error occurred while resizing the terminal',
          req.path
        )
      );
    }
  }

  // GET /api/sandbox/sessions/stats
  async getSessionStats(req: Request, res: Response): Promise<void> {
    try {
      // CROSS-WORKSPACE LEAK FIX (INCIDENT-2026-05-29) — stats must count only the
      // request workspace's sessions, not every tenant's (RLS inert; see listSessions).
      const workspaceId = currentOperator()?.workspaceId;
      if (!workspaceId) {
        res.status(403).json(ApiResponse.forbiddenProblem('You do not have permission to access this resource', req.path));
        return;
      }
      const agentId = req.query.agentId as string;

      let activeSessions, totalSessions;

      if (agentId) {
        activeSessions = (await this.sessionRepository.findActiveByAgentId(agentId))
          .filter(s => s.workspaceId === workspaceId);
        totalSessions = (await this.sessionRepository.findByAgentId(agentId))
          .filter(s => s.workspaceId === workspaceId);
      } else {
        activeSessions = await this.sessionRepository.findActiveByWorkspace(workspaceId);
        totalSessions = await this.sessionRepository.findByWorkspace(workspaceId);
      }

      res.json(ApiResponse.success({
        stats: {
          activeSessions: activeSessions.length,
          totalSessions: totalSessions.length,
          agentId: agentId || null
        }
      }));

    } catch (error) {
      this.logger.error('session.stats.error', {
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(
        ApiResponse.internalServerProblem(
          'An unexpected error occurred while retrieving session statistics',
          req.path
        )
      );
    }
  }

  // POST /api/sandbox/sessions/cleanup
  async cleanupTerminatedSessions(req: Request, res: Response): Promise<void> {
    try {
      this.logger.info('session.cleanup.starting');

      // CROSS-WORKSPACE LEAK FIX (INCIDENT-2026-05-29) — only ever clean up the
      // caller's own workspace. findAll spans all tenants (RLS inert), so an unscoped
      // cleanup would delete other workspaces' terminated sessions.
      const workspaceId = currentOperator()?.workspaceId;
      if (!workspaceId) {
        res.status(403).json(ApiResponse.forbiddenProblem('You do not have permission to access this resource', req.path));
        return;
      }
      // Get this workspace's sessions that are not active
      const allSessions = await this.sessionRepository.findByWorkspace(workspaceId);
      const inactiveSessions = allSessions.filter(session => !session.isActive);

      let cleanedCount = 0;

      // Remove inactive sessions from the database
      for (const session of inactiveSessions) {
        try {
          await this.sessionRepository.delete(session.id);
          cleanedCount++;
          this.logger.debug('session.cleaned', { sessionId: session.id.value });
        } catch (error) {
          this.logger.error('session.cleanup.row.failed', {
            sessionId: session.id.value,
            err: error instanceof Error ? error.message : String(error),
          });
        }
      }

      res.json(ApiResponse.success({
        cleaned: cleanedCount,
        message: `Successfully cleaned up ${cleanedCount} terminated sessions`
      }));

    } catch (error) {
      this.logger.error('session.cleanup.error', {
        err: error instanceof Error ? error.message : String(error),
      });
      res.status(500).json(
        ApiResponse.internalServerProblem(
          'An unexpected error occurred during session cleanup',
          req.path
        )
      );
    }
  }
}