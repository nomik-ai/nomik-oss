// 🟢 DOMAIN — NDB-0 (approval KV→PG drain): peer-resolve authority for agent-raised gates.
//
// The legacy KV authority check lived in-sandbox (mcp-agent-server resolveApproval): only the
// NAMED approver — or the workspace Oracle (operator-parity) — could resolve an agent-raised
// judgment gate; an unassigned gate was Oracle-only. Consolidating those gates into PG moves the
// check server-side (the wiring/06 "preserved at the RPC boundary" invariant), PLUS one
// tightening the KV path never had: the money/destructive HUMAN-ONLY FLOOR applies regardless of
// who was named — the floor never auto-relaxes (SESSION-DOCTRINE / PLAN §9 invariant).
//
// Pure decision function (the gate/policy.ts pattern) so the whole authority matrix is
// unit-testable without HTTP or PG. The route handler is a thin adapter over this.

import type { ApprovalRecord } from '@nomik/platform';

export type PeerResolveVerdict =
  | { allow: true }
  | { allow: false; code: 'agent_only' | 'floor_human_only' | 'not_approver'; detail: string };

/** The subset of AuthzRequest['principal'] the decision needs (structural, test-friendly). */
export interface PeerPrincipalLike {
  type: 'human' | 'agent';
  id: string;
  agentId?: string;
  capabilities?: string[];
}

// Oracle detection — the same capability-sentinel pattern KnowledgeController proves:
// these capabilities are granted ONLY to the workspace Oracle (kind='oracle'), so holding
// any of them is operator-parity authority. Self-reported persona roles are NOT authority.
const ORACLE_ONLY_CAPABILITIES = [
  'member_context.update_model',
  'member_context.assemble_starter',
  'member_context.nudge',
];

export function isOraclePrincipal(p: PeerPrincipalLike | undefined | null): boolean {
  if (!p || p.type !== 'agent') return false;
  return Array.isArray(p.capabilities) && p.capabilities.some((c) => ORACLE_ONLY_CAPABILITIES.includes(c));
}

export function evaluatePeerResolve(record: ApprovalRecord, principal: PeerPrincipalLike): PeerResolveVerdict {
  // Humans resolve via the human-only /resolve route (primitive 'approval.resolve');
  // this path exists for the agent-side approval_resolve tool only.
  if (principal.type !== 'agent') {
    return { allow: false, code: 'agent_only', detail: 'humans resolve via POST /approvals/:id/resolve' };
  }
  // THE FLOOR NEVER RELAXES — money/destructive is human-only even when an agent was named.
  if (record.riskCategory === 'money' || record.riskCategory === 'destructive') {
    return {
      allow: false,
      code: 'floor_human_only',
      detail: `risk '${record.riskCategory}' is the human-only floor — a human must resolve this`,
    };
  }
  const callerIds = [principal.id, principal.agentId].filter(Boolean) as string[];
  // Defense-in-depth: the requester can never resolve its own gate (request-time already
  // redirects self-naming to the operator, but assert here too).
  if (callerIds.includes(record.requesterId)) {
    return { allow: false, code: 'not_approver', detail: 'an agent cannot resolve its own approval' };
  }
  const named = record.intendedApproverPrincipalId;
  if (named && callerIds.includes(named)) return { allow: true };
  if (isOraclePrincipal(principal)) return { allow: true };
  return {
    allow: false,
    code: 'not_approver',
    detail: named
      ? `approval is assigned to ${named} — only they or the Oracle may resolve it`
      : 'approval has no assigned approver — only the Oracle (or a human) may resolve it',
  };
}
