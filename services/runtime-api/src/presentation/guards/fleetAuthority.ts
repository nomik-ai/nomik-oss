// 🔴 PRESENTATION LAYER — server-side authority gate for the runtime-api Oracle
// fleet-management belt (control / lifecycle / standby / wake / profile / delete).
//
// THREAT (OWASP ASI06 — mirrors the cross-agent persona-edit hijack already closed
// server-side in workspaces-api agentRuntimeRoutes.ts `agentMayEditPersona`). A
// specialist agent's AGENT_API_TOKEN is a workspace member by construction, so the
// router-level `requireRole(db,'member')` alone let ANY agent stop / standby / rename
// / irreversibly DELETE a *peer* by calling these routes directly — bypassing the
// in-sandbox mcp-agent-server `isOracle()` check, which runs CLIENT-side inside the
// agent's own sandbox and is therefore not a security boundary. A prompt-injected
// specialist (the platform's stated threat model) could take down the entire fleet.
//
// This makes the SERVER authoritative: human operators stay member-gated (the belt is
// their UI surface); the Oracle keeps the full belt; a specialist agent may act only on
// ITSELF. The Oracle is identified off the principal's capability set — the same
// convention the persona gate (`agentMayEditPersona`) and the knowledge authz gate
// (`KnowledgeController.isOraclePrincipal`) use; no DB round-trip, no persona-kind drift.
// (`kind='oracle'` → AgentJwtMinter mints `listCapabilitiesForActor('oracle')`, which
// includes the three `member_context.*` Oracle-only primitives below.)
//
// The duplicated ORACLE_ONLY_CAPABILITIES list across these three gates is tracked as
// dedup debt — the canonical home is `@nomik/platform`; consolidating it is out of scope
// for this security fix (kept surgical + self-contained in runtime-api).

import type { RequestHandler } from 'express';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';

const ORACLE_ONLY_CAPABILITIES = ['member_context.update_model', 'member_context.assemble_starter', 'member_context.nudge'];

/** True iff `principal` is the Oracle agent (carries an Oracle-only capability). */
export function isOracleAgent(principal: AuthzRequest['principal']): boolean {
  if (!principal || principal.type !== 'agent') return false;
  return Array.isArray(principal.capabilities)
    && principal.capabilities.some((c) => ORACLE_ONLY_CAPABILITIES.includes(c));
}

/** Pure predicate so the rule is unit-lockable (test/fleet-authority-test.ts). Returns
 *  true iff `actor` MAY run a fleet-management op on `targetAgentId`:
 *    - no principal            → false (fail-closed; `requireRole` guarantees one upstream)
 *    - human / non-agent actor → true  (already member-gated at the router)
 *    - Oracle agent            → true  (the belt is its tool surface)
 *    - specialist agent        → only on itself (callerAgentId === targetAgentId)
 *  `callerAgentId` is the agent-metadata id (req.agent.agentId), the same namespace as
 *  the `:id` route param — NOT the principal id. */
export function mayManageFleetAgent(
  actor: AuthzRequest['principal'],
  callerAgentId: string | undefined,
  targetAgentId: string,
): boolean {
  if (!actor) return false;
  if (actor.type !== 'agent') return true;
  if (isOracleAgent(actor)) return true;
  return !!callerAgentId && callerAgentId === targetAgentId;
}

/** Express middleware wrapping `mayManageFleetAgent` for the destructive belt in
 *  agentRoutes.ts. Mounted AFTER `requireRole`/`workspaceContext` so `req.principal`
 *  and `req.agent` are populated; reads the target from the `:id` route param. */
export function requireFleetAuthority(): RequestHandler {
  return (req, res, next) => {
    const r = req as AuthzRequest;
    const targetId = String((req.params as { id?: string }).id || '');
    if (mayManageFleetAgent(r.principal, r.agent?.agentId, targetId)) {
      next();
      return;
    }
    res.status(403).json(ApiResponse.problemDetails(
      'forbidden',
      'Forbidden',
      403,
      'Fleet management (control/lifecycle/standby/wake/profile/delete) is restricted to human operators and the Oracle; a specialist agent may only manage itself.',
      req.path,
      { code: 'FORBIDDEN' },
    ));
  };
}
