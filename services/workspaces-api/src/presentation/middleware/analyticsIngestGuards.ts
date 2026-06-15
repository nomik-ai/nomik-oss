// 🔴 PRESENTATION / MIDDLEWARE - TOOL-ECONOMICS Phase 1 — analytics-ingest auth guards.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.8 (HTTP transport — middleware chain).
//
// Two small route-boundary middlewares applied AFTER requireRole('member') resolved the
// principal. They enforce that the analytics ingest route can ONLY be hit by an agent JWT
// for its OWN agent record (no human posting, no agent-A spoofing agent-B's metrics).
//
// Why route-boundary middleware (not controller-body): the route's auth contract is THE
// thing the middleware chain documents. A controller-body check is invisible to grep + CI
// gates; a middleware is auditable (and the AGENT_ONLY / PRINCIPAL_MISMATCH error codes
// surface in the structured response, not a generic 401/403).
//
// Mirrors the existing requireHuman() at @nomik/platform packages/platform/src/authz/index.ts.

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';

// Local error codes — namespace TE = Tool Economics. Matches the [<code>]-tagged
// response envelope per Identity Unification contract.
const ERR_AGENT_ONLY = 'AGENT_ONLY';
const ERR_PRINCIPAL_MISMATCH = 'PRINCIPAL_MISMATCH';
const ERR_AUTH_MISSING = 'AUTH_MISSING';

// Inverse of @nomik/platform's requireHuman — rejects principals whose type is NOT 'agent'.
// Used on routes that exist for the agent worker to call (analytics ingest, future metrics
// emission). Humans calling this route get a structured 403 with code AGENT_ONLY.
//
// requireRole(..., 'member') MUST be earlier in the chain so req.principal is populated.
export function requireAgent(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const areq = req as AuthzRequest;
    const principal = areq.principal;
    if (!principal) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, undefined, ERR_AUTH_MISSING));
      return;
    }
    if (principal.type !== 'agent') {
      res.status(403).json(ApiResponse.forbiddenProblem('This endpoint is restricted to agent workers; human principals are denied', req.path, undefined, ERR_AGENT_ONLY));
      return;
    }
    next();
  };
}

// Asserts that the authenticated agent token represents the same agent.id as the URL param.
// Prevents an agent JWT holder from posting analytics for a different agent in the same
// workspace (e.g. agent-A's JWT is valid against requireRole('member') in workspace W;
// without this check it could POST tool_event rows tagged as agent-B's work).
//
// Identity model: an agent token's JWT carries `principalId` (the stable identity-row id)
// AND `displayName` (the agents.agents.id — the AGENT record id, populated by the
// runtime-api session-create per WS6). The platform's auth-layer at
// `packages/platform/src/auth/index.ts:257-264` sets `req.agent = { principalId, displayName,
// workspaceId, … }`. `req.principal.id` is `principalId` — NOT the agent.id. The agent's id
// (used in routes like `/v1/workspaces/:id/agents/:agentId/persona`) is `req.agent.displayName`.
//
// So assertSelf compares the URL :agentId against `req.agent.displayName`, NOT `principal.id`.
// (Verified live 2026-05-31 — initial implementation used principal.id and every emit POST
// 403'd PRINCIPAL_MISMATCH; only caught by driving a real Nomik turn.)
//
// Defaults to req.params.agentId; pass a different param name via options if the route uses
// a different URL pattern.
export interface AssertSelfOptions {
  agentParam?: string;
}

interface AgentAuthedRequest {
  agent?: { agentId?: string; displayName?: string };
}

export function assertSelf(opts: AssertSelfOptions = {}): RequestHandler {
  const agentParam = opts.agentParam ?? 'agentId';
  return (req: Request, res: Response, next: NextFunction): void => {
    const areq = req as AuthzRequest & AgentAuthedRequest;
    const principal = areq.principal;
    if (!principal) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, undefined, ERR_AUTH_MISSING));
      return;
    }
    const urlAgentId = String(req.params[agentParam] ?? '');
    // Identity resolution order:
    //   1. req.agent.agentId — the NEW dedicated claim (TOOL-ECONOMICS Phase 3
    //      follow-up, 2026-05-31). Stable agent.id UUID. Always populated by
    //      mintAgentJwt going forward.
    //   2. req.agent.displayName — legacy fallback. Was historically used to
    //      carry the agent.id, but live audit revealed inconsistency (sometimes
    //      the agent name). Tolerated for back-compat with already-minted tokens.
    //   3. principal.id — defensive last resort for non-agent principals (which
    //      requireAgent should have already blocked anyway).
    const agentId = areq.agent?.agentId ?? areq.agent?.displayName ?? principal.id;
    if (!urlAgentId || agentId !== urlAgentId) {
      res.status(403).json(ApiResponse.forbiddenProblem('The authenticated agent does not match the agent in the URL path', req.path, undefined, ERR_PRINCIPAL_MISMATCH));
      return;
    }
    next();
  };
}
