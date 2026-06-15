// 🟡 CONNECTORS — server-trusted acting-principal resolution (CONNECTOR-PRINCIPAL-BINDING §7.3,
// D-CPB-18). The security keystone for personal bindings, shared by every surface that dispatches a
// connector action on a human's behalf (connectors + agenda write-back) — extracted to ONE leaf so
// the (workspace, agent)-binding checks can never drift between callers.

import { verifyServiceToken } from '@nomik/platform';

export interface ActingPrincipalReq {
  principal?: { type: 'human' | 'agent'; id: string };
  headers: Record<string, string | string[] | undefined>;
  ctx?: { workspaceId: string };
}

/**
 * Derive the acting principal from a SERVER-TRUSTED source ONLY. A personal binding may be used
 * only on behalf of the human who actually woke the agent, and that fact must be UNFORGEABLE by the
 * (LLM-driven, possibly prompt-injected) agent.
 *
 *  - Human (console test / preview / the agenda surface UI): self-authorizing → their own principal id.
 *  - Agent: the ONLY trusted source is an `X-Waker-Assertion` header — a service token minted by
 *    runtime-api at the human→agent publish site, carrying claims { actingPrincipalId, workspaceId,
 *    agentPrincipalId }. We verify the signature (S2S public key), pin caller=runtime-api, and bind
 *    the assertion to THIS workspace + THIS agent so it cannot be replayed cross-tenant/cross-agent.
 *    It is NEVER read from req.query / req.body — an agent cannot set it.
 *  - Anything else (missing/invalid assertion, autonomous trigger) ⇒ null ⇒ personal bindings
 *    unreachable (fail-closed).
 */
export async function resolveActingPrincipal(req: ActingPrincipalReq): Promise<string | null> {
  if (req.principal?.type === 'human') return req.principal.id;
  if (req.principal?.type !== 'agent') return null;
  const header = req.headers['x-waker-assertion'];
  const token = typeof header === 'string' ? header : Array.isArray(header) ? header[0] : undefined;
  if (!token) return null;
  const verified = await verifyServiceToken(token, { expectedCaller: 'runtime-api' });
  if (!verified) return null;
  const c = verified.claims as { actingPrincipalId?: unknown; workspaceId?: unknown; agentPrincipalId?: unknown };
  if (typeof c.actingPrincipalId !== 'string') return null;
  // Bind the assertion to this exact (workspace, agent) — no cross-tenant / cross-agent replay.
  if (c.workspaceId !== req.ctx?.workspaceId) return null;
  if (c.agentPrincipalId !== req.principal.id) return null;
  return c.actingPrincipalId;
}
