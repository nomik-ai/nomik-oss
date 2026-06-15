// Action Gate — the declarative policy + the pure decision function.
//
// D-AG-3: a declarative in-code table, not an external engine (OPA/Rego). Matches
// the capabilities/PRIMITIVES pattern, zero new infra. Revisit only if policy
// outgrows a table. The table maps a risk category → a base gate level; the
// AutonomyDial then modulates (operator-set `auto` can relax non-floor categories).
//
// `evaluateGate()` is PURE — no I/O. The caller fetches the autonomy posture and
// passes it in `ctx`; the caller persists the record on `hold`/`review`.

import { ERROR_CODES } from '../http/ErrorCodes';
import type {
  ActionKind,
  AutonomyKey,
  GateContext,
  GateDecision,
  GateLevel,
  GatePrincipal,
  RiskCategory,
  TypedAction,
} from './types';

// ── The default policy (ASK-1 resolved: dev-phase set) ────────────────────────
// External-comms / spend / destructive / release / access / org → a synchronous
// approval hold; regulated data → review (execute + log). Production tightens via
// this table + the AutonomyDial. Nothing here is `human-only`: that floor lives
// on its own routes (credential.grant, billing.manage) guarded by requireHuman().
export const DEFAULT_GATE_POLICY: Record<RiskCategory, GateLevel> = {
  outbound: 'approval',
  money: 'approval',
  destructive: 'approval',
  release: 'approval',
  access: 'approval',
  org: 'approval',
  data: 'review',
};

// ── AutonomyDial coupling (ASK-4 resolved) ────────────────────────────────────
// Map each risk category onto the posture axis that modulates it. Categories with
// no axis are never relaxed by the dial (they always follow DEFAULT_GATE_POLICY).
const POSTURE_KEY: Partial<Record<RiskCategory, AutonomyKey>> = {
  money: 'money',
  release: 'releases',
  outbound: 'outbound',
  destructive: 'code',
  data: 'data',
  // access + org have no AutonomyDial axis → never auto-relaxed.
};

// The cap: even at `auto`, these categories never drop below `approval`. Wiring
// real spend / irreversible deletes to a human is the irreducible floor.
const AUTONOMY_FLOOR: ReadonlySet<RiskCategory> = new Set<RiskCategory>(['money', 'destructive']);

// ── Per-tool gate fold-in (D-AG-2 / §4) ──────────────────────────────────────
// The previously-bespoke per-tool gates become first-class INSTANCES of this
// policy: a hire (request_agent) is an `org` action, activating a workflow is a
// `release` action. Both already enforce human approval through their own
// purpose-built cards (hire role/expertise · `card.workflow_diff`) — folding in
// here unifies the TAXONOMY + the policy (one source of "what needs approval"),
// not the resolve UX (keeping the richer cards is the better design). A
// `connector.action`'s risk is resolved per-connector (risk.ts), so it maps to
// null here; `adhoc` (free-text request_approval fallback) is uncategorized.
export const ACTION_KIND_RISK: Record<ActionKind, RiskCategory | null> = {
  'agent.hire': 'org',
  'workflow.activate': 'release',
  'connector.action': null,
  'records.action': null, // resolved per-op (record_create/update → data; delete/bulk → destructive)
  'connector.revoke': 'access', // disconnect a binding — access-class; no autonomy axis ⇒ always holds for a human
  'record.schema': 'release', // structural data-plane change — release-class (the `releases` dial axis can relax it)
  'module.manage': 'release', // suite module install/uninstall — structural workspace-config change
  'external_agent.manage': null, // resolved per-op at request (register → org; revoke → access)
  'autonomy.set': 'access', // governance change — access-class; no autonomy axis ⇒ always holds for a human (bucket B)
  'member.manage': 'org', // membership invite/change-role/remove — org-class; no autonomy axis ⇒ always holds for a human (bucket B)
  'workspace.update': 'access', // workspace settings change — access-class; no autonomy axis ⇒ always holds for a human (bucket B)
  adhoc: null,
};

/** Resolve a TypedAction's risk category from its kind (the per-tool fold-in).
 *  Returns null for kinds whose risk is resolved elsewhere (connector.action) or
 *  is uncategorized (adhoc). */
export function riskCategoryForActionKind(kind: ActionKind): RiskCategory | null {
  return ACTION_KIND_RISK[kind] ?? null;
}

export interface EvaluateGateInput {
  principal: GatePrincipal;
  action: TypedAction;
  /** The action's risk category, or `null` for a non-consequential action. */
  riskCategory: RiskCategory | null;
  ctx: GateContext;
}

/**
 * The single consequence check, called at every commit point before a
 * side-effect. Pure: returns a decision; the caller acts on it.
 *
 *  - `allow`  → execute now (free, or a self-authorizing human).
 *  - `review` → execute now AND persist a revocable record (human-on-the-loop).
 *  - `hold`   → DO NOT execute; persist a pending ApprovalRecord; on approve the
 *               platform executes the held action server-side (D-AG-5).
 *  - `deny`   → an agent attempted a human-only action.
 */
export function evaluateGate(input: EvaluateGateInput): GateDecision {
  const { principal, riskCategory, ctx } = input;

  // No category → not consequential → free.
  if (!riskCategory) return { effect: 'allow' };

  let level: GateLevel = DEFAULT_GATE_POLICY[riskCategory] ?? 'free';

  // human-only is absolute and identity-driven: an agent can NEVER perform it,
  // even with an approval; a human performing it directly is allowed (they ARE
  // the authority). Checked before autonomy — the dial cannot relax it.
  if (level === 'human-only') {
    return principal.type === 'agent'
      ? {
          effect: 'deny',
          code: ERROR_CODES.HUMAN_ONLY_PRIMITIVE,
          reason: `${riskCategory} actions are human-only and cannot be performed by an agent`,
        }
      : { effect: 'allow' };
  }

  // A human invoking a consequential (non-human-only) action is self-authorizing
  // — they ARE the human-in-the-loop. can() already enforced their RBAC.
  if (principal.type === 'human') return { effect: 'allow' };

  // Agent path. AutonomyDial modulation: operator-set `auto` relaxes a category
  // to free, EXCEPT the floor categories (money/destructive always hold).
  const key = POSTURE_KEY[riskCategory];
  const posture = key ? ctx.autonomy?.[key] : undefined;
  if (posture === 'auto' && !AUTONOMY_FLOOR.has(riskCategory)) {
    level = 'free';
  }

  switch (level) {
    case 'free':
      return { effect: 'allow' };
    case 'review':
      return { effect: 'review', riskCategory };
    case 'approval':
      return { effect: 'hold', riskCategory, gateLevel: 'approval' };
    default:
      // Unreachable (human-only handled above) — fail safe by holding.
      return { effect: 'hold', riskCategory, gateLevel: 'approval' };
  }
}

// ── F6 — egress clamp + §10.4-a action lock (CONTEXT-MODEL §10.1 F6 / §10.4-a) ────
// Exfil-on-write: a broad-reading agent that can send must not embed cross-context data in an
// outbound. The clamp bounds an outbound's content to the NARROWEST in-scope context (not the broad
// union — no mixing), and special-category (personal/sensitive) content NEVER egresses.

export type EgressSensitivity = 'normal' | 'financial' | 'personal' | 'sensitive';
const EGRESS_SENS_ORDER: readonly EgressSensitivity[] = ['normal', 'financial', 'personal', 'sensitive'];
const SPECIAL_CATEGORY: ReadonlySet<EgressSensitivity> = new Set<EgressSensitivity>(['personal', 'sensitive']);

/** Special-category = owner-only, never leaves the tenant + never drives a consequential action (§10.4-a). */
export const isSpecialCategory = (s: EgressSensitivity): boolean => SPECIAL_CATEGORY.has(s);

export interface EgressContext { id: string; sensitivity: EgressSensitivity; }
export interface EgressClamp {
  /** Contexts whose content MAY appear in the outbound — bounded to the narrowest, never the union. */
  allowedContexts: string[];
  /** Special-category contexts in scope — their content NEVER egresses. */
  blockedContexts: string[];
  reason?: string;
}

/** F6 — bound an outbound's content to the NARROWEST in-scope context (no cross-context mixing), and
 *  block special-category content from ever leaving (§10.4-a). With `targetContextId` the egress is
 *  bound to that single context; without one, to the single narrowest sendable context in scope. */
export function clampEgress(scope: EgressContext[], targetContextId?: string): EgressClamp {
  const blocked = scope.filter((c) => isSpecialCategory(c.sensitivity)).map((c) => c.id);
  const sendable = scope.filter((c) => !isSpecialCategory(c.sensitivity));
  if (targetContextId) {
    const t = scope.find((c) => c.id === targetContextId);
    if (!t) return { allowedContexts: [], blockedContexts: blocked, reason: 'target context not in scope' };
    if (isSpecialCategory(t.sensitivity)) {
      return { allowedContexts: [], blockedContexts: [...new Set([...blocked, t.id])], reason: 'special-category content never egresses (§10.4-a)' };
    }
    return { allowedContexts: [t.id], blockedContexts: blocked }; // bound to the single target — no mixing
  }
  if (sendable.length === 0) return { allowedContexts: [], blockedContexts: blocked, reason: 'no sendable context in scope' };
  const narrowest = sendable.reduce((a, b) => (EGRESS_SENS_ORDER.indexOf(b.sensitivity) < EGRESS_SENS_ORDER.indexOf(a.sensitivity) ? b : a));
  return { allowedContexts: [narrowest.id], blockedContexts: blocked };
}

/** §10.4-a action lock — special-category content NEVER drives a money/destructive action, even with
 *  an approval. Returns true when the gate must HARD-DENY regardless of autonomy posture. */
export function specialCategoryBlocksAction(contextSensitivity: EgressSensitivity, riskCategory: RiskCategory | null): boolean {
  return isSpecialCategory(contextSensitivity) && (riskCategory === 'money' || riskCategory === 'destructive');
}

export interface EgressDecision { ok: boolean; reason?: string; }

/** F6 / §10.4 — the single egress verdict for a CONTEXT-GOVERNED agent's consequential action,
 *  composing the coupling gate + the special-category action lock + the outbound clamp. PURE; the
 *  caller (the outbound dispatcher) fetches the agent's effective context scope + grant coupling and
 *  maps `ok:false` → a refusal. Two cases always pass — there is nothing to clamp:
 *    • `riskCategory === null` — a free read (no side-effect), or
 *    • `scope.length === 0`   — an UNGOVERNED agent (no context grants) ⇒ no context to exfil.
 *  This is what keeps the gate non-breaking: only agents that actually hold context grants are bound. */
export function evaluateEgressCoupling(
  scope: EgressContext[],
  actionCoupling: 'read-only' | 'draft' | 'act',
  riskCategory: RiskCategory | null,
): EgressDecision {
  if (!riskCategory || scope.length === 0) return { ok: true };
  // (a) coupling gate — a read-only/draft grant may READ context but never ACT on a consequential
  //     action (the read-awareness ≠ write-permission bridge; DC §10.4).
  if (actionCoupling !== 'act') {
    return { ok: false, reason: `context grant is '${actionCoupling}': a read-only/draft agent cannot perform a ${riskCategory} action` };
  }
  // (b) §10.4-a action lock — special-category (personal/sensitive) content never drives a
  //     money/destructive action, even at 'act'.
  if (scope.some((c) => specialCategoryBlocksAction(c.sensitivity, riskCategory))) {
    return { ok: false, reason: `special-category context cannot drive a ${riskCategory} action (§10.4-a)` };
  }
  // (c) outbound clamp — an outbound must bind to a sendable (non-special) context; if every in-scope
  //     context is special-category there is nothing it may legitimately send.
  if (riskCategory === 'outbound') {
    const clamp = clampEgress(scope);
    if (clamp.allowedContexts.length === 0) {
      return { ok: false, reason: clamp.reason ?? 'no sendable context for this outbound (§10.4-a)' };
    }
  }
  return { ok: true };
}

/** Default TTL for a pending approval before it expires (no infinite waiting). */
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000; // 24h

/** Compute the ISO expiry for a new pending approval. */
export function approvalExpiry(now: Date = new Date(), ttlMs: number = DEFAULT_APPROVAL_TTL_MS): string {
  return new Date(now.getTime() + ttlMs).toISOString();
}
