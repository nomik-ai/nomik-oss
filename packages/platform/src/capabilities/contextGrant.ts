// ContextGrant — a context-scoped, attenuable, revocable Mandate (CONTEXT-MODEL §5, F5).
//
// A projection (an agent's awareness) IS a ContextGrant: "you may be aware of, and act within, THIS
// slice." Owned by the human, granted to a workspace / agent / sub-agent, scoped to specific
// Contexts, capped on every awareness dial, time-boxed, and revocable. Pure model + the two
// load-bearing operations:
//   • `attenuateGrant` — delegation NEVER widens: a sub-agent's grant is ⊆ its parent on EVERY dial
//     (contexts ∩, depth/sensitivity/action floored, expiry earlier, a revoked parent → revoked child).
//     This is today's `spawn_subagent` depth-cap, generalized to context (§4.3 / §10.3 confused-deputy).
//   • `isGrantEffective` — revoke / expiry / empty-contexts ⇒ the grant projects NOTHING (fail-closed).
// Storage + the projection wiring live in workspaces-api; the egress clamp (F6) lives in gate/policy.

export type GrantDepth = 'coarse' | 'entities' | 'items' | 'facts';
export type GrantSensitivity = 'normal' | 'financial' | 'personal' | 'sensitive';
export type ActionCoupling = 'read-only' | 'draft' | 'act';
export type GrantScopeKind = 'workspace' | 'agent' | 'sub-agent';

const DEPTH_ORDER: readonly GrantDepth[] = ['coarse', 'entities', 'items', 'facts'];
const SENS_ORDER: readonly GrantSensitivity[] = ['normal', 'financial', 'personal', 'sensitive'];
const ACTION_ORDER: readonly ActionCoupling[] = ['read-only', 'draft', 'act'];

export interface ContextGrant {
  id: string;
  fromPrincipalId: string | null;          // the human granter (DC1)
  toScope: { kind: GrantScopeKind; id: string }; // a workspace | an agent | a sub-agent
  parentGrantId: string | null;            // attenuation lineage (a sub-agent's parent grant)
  contexts: string[];                      // breadth — the granted Contexts
  depthCeiling: GrantDepth;
  sensitivityCeiling: GrantSensitivity;
  actionCoupling: ActionCoupling;
  expiresAt: string | null;                // ISO; null = never
  revoked: boolean;
}

/** The lower (more restrictive) of two values by an ordered ladder. */
function floorBy<T>(order: readonly T[], a: T, b: T): T {
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
}
/** The earlier of two ISO expiries (null = never; the present one wins; the earlier of two present). */
function floorExpiry(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/** Is the grant currently effective? Revoked / expired / empty-contexts ⇒ NO (fail-closed). */
export function isGrantEffective(g: ContextGrant, now: Date = new Date()): boolean {
  if (g.revoked) return false;
  if (g.expiresAt && Date.parse(g.expiresAt) <= now.getTime()) return false;
  return g.contexts.length > 0;
}

export interface AttenuateRequest {
  id?: string;
  toScopeId: string;                       // the sub-agent receiving the attenuated grant
  fromPrincipalId?: string | null;
  contexts?: string[];                     // requested — intersected with the parent's (never widens)
  depthCeiling?: GrantDepth;
  sensitivityCeiling?: GrantSensitivity;
  actionCoupling?: ActionCoupling;
  expiresAt?: string | null;
}

/** Attenuate a parent grant for a sub-agent — the result is ⊆ the parent on EVERY dial. A child can
 *  NEVER widen beyond its parent (the confused-deputy floor); a revoked/ineffective parent yields a
 *  revoked child. */
export function attenuateGrant(parent: ContextGrant, requested: AttenuateRequest): ContextGrant {
  const parentCtx = new Set(parent.contexts);
  const contexts = (requested.contexts ?? parent.contexts).filter((c) => parentCtx.has(c)); // ∩ parent — never widens
  return {
    id: requested.id ?? '',
    fromPrincipalId: requested.fromPrincipalId ?? parent.fromPrincipalId,
    toScope: { kind: 'sub-agent', id: requested.toScopeId },
    parentGrantId: parent.id,
    contexts,
    depthCeiling: floorBy(DEPTH_ORDER, requested.depthCeiling ?? parent.depthCeiling, parent.depthCeiling),
    sensitivityCeiling: floorBy(SENS_ORDER, requested.sensitivityCeiling ?? parent.sensitivityCeiling, parent.sensitivityCeiling),
    actionCoupling: floorBy(ACTION_ORDER, requested.actionCoupling ?? parent.actionCoupling, parent.actionCoupling),
    expiresAt: floorExpiry(requested.expiresAt ?? null, parent.expiresAt),
    revoked: parent.revoked, // a revoked parent → a revoked child
  };
}

/** Is `child` actually within `parent` on every dial? (The invariant `attenuateGrant` guarantees,
 *  exposed so storage/tests can assert a persisted child grant never drifted above its parent.) */
export function grantWithin(child: ContextGrant, parent: ContextGrant): boolean {
  const parentCtx = new Set(parent.contexts);
  return child.contexts.every((c) => parentCtx.has(c))
    && DEPTH_ORDER.indexOf(child.depthCeiling) <= DEPTH_ORDER.indexOf(parent.depthCeiling)
    && SENS_ORDER.indexOf(child.sensitivityCeiling) <= SENS_ORDER.indexOf(parent.sensitivityCeiling)
    && ACTION_ORDER.indexOf(child.actionCoupling) <= ACTION_ORDER.indexOf(parent.actionCoupling)
    && (parent.expiresAt == null || (child.expiresAt != null && Date.parse(child.expiresAt) <= Date.parse(parent.expiresAt)));
}
