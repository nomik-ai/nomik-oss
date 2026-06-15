// 🟣 APPLICATION LAYER - WS6 promotion review gate.
//
// The "learning → fleet-binding standard" state change. Per locked decision:
//   - propose: any member files a knowledge_promotion(pending) row.
//   - resolve: gated by `can(principal, 'knowledge.promote', ctx)` — humans
//     need the role floor from PRIMITIVES (owner), agents need 'knowledge.promote'
//     in their capability set (Nomik does; generic agents do not — see
//     listCapabilitiesForActor in @nomik/platform/capabilities).
//   - approve: knowledge_promotion.status = approved, originating
//     knowledge_item type flips to 'standard'. Workspace-scoped + audited.

import { IDENTITY_ERROR_CODES, can, getPrimitiveMeta, type Database, type IdentityErrorCode, type Principal } from '@nomik/platform';
import type { KnowledgeRepository } from '../domain/KnowledgeRepository';
import type { KnowledgeItem, KnowledgePromotion } from '../domain/types';

/** Thrown by resolve() when `can(principal, primitive, ctx)` denies. Carries
 *  the right machine code so the controller's emission distinguishes:
 *    - HUMAN_ONLY_PRIMITIVE — agent hit a primitive flagged humanOnly:true
 *      (D4/D16 floor, never delegable to ANY agent regardless of capabilities)
 *    - CAPABILITY_MISSING — agent lacks the (grantable) primitive in its
 *      capability set, OR a human lacks the role floor
 *  See IDENTITY-UNIFICATION.md §1.5. */
export class CapabilityDeniedError extends Error {
  readonly primitive: string;
  readonly code: IdentityErrorCode;
  constructor(primitive: string, code: IdentityErrorCode = IDENTITY_ERROR_CODES.CAPABILITY_MISSING) {
    super(`principal lacks capability '${primitive}'`);
    this.name = 'CapabilityDeniedError';
    this.primitive = primitive;
    this.code = code;
  }
}

/** Decide which machine code best describes a `can()` denial. */
function denialCode(principal: Principal, primitive: string): IdentityErrorCode {
  const meta = getPrimitiveMeta(primitive);
  if (principal.type === 'agent' && meta.humanOnly) return IDENTITY_ERROR_CODES.HUMAN_ONLY_PRIMITIVE;
  return IDENTITY_ERROR_CODES.CAPABILITY_MISSING;
}

export class PromoteKnowledgeUseCase {
  constructor(
    private readonly repo: KnowledgeRepository,
    private readonly db: Database,
  ) {}

  async propose(
    workspaceId: string,
    proposedByPrincipalId: string,
    args: { learningId: string; rationale: string }
  ): Promise<KnowledgePromotion> {
    if (!args.rationale || !args.rationale.trim()) throw new Error('rationale required');
    const learning = await this.repo.findItem(workspaceId, args.learningId);
    if (!learning) throw new Error('learning not found in this workspace');
    // Promotion ladder (next-UX P3) — what's promotable, one rung at a time:
    //   rung 1: learning|gotcha|skill → workspace canon (type flips to standard)
    //   rung 2: a standard at scope='workspace' → fleet-wide
    // A fleet standard is the top — re-proposing it is a no-op ask, rejected here.
    const fleetEligible = learning.type === 'standard' && learning.scope === 'workspace';
    if (learning.type !== 'learning' && learning.type !== 'gotcha' && learning.type !== 'skill' && !fleetEligible) {
      throw new Error(
        learning.type === 'standard'
          ? 'this standard is already fleet-wide — nothing left to promote'
          : `type '${learning.type}' is not promotable (learning|gotcha|skill, or a workspace standard → fleet)`
      );
    }
    return this.repo.insertPromotion({
      workspaceId,
      learningId: args.learningId,
      rationale: args.rationale.trim(),
      proposedByPrincipalId
    });
  }

  async resolve(
    workspaceId: string,
    principal: Principal,
    args: { promotionId: string; decision: 'approve' | 'deny' }
  ): Promise<{ promotion: KnowledgePromotion; standard?: KnowledgeItem }> {
    // IDENTITY-UNIFICATION.md §4 Phase D — primitive-level gate via can().
    // For humans, can() does the membership + minRole lookup (owner+ per
    // PRIMITIVES['knowledge.promote']). For agents, can() checks the
    // capability set carried in the JWT (Nomik has it, generic agents don't).
    // Defense in depth: the route ALSO mounts requireRole('owner'), so a
    // non-route caller (background job, test seed, misconfigured re-mount)
    // can't accidentally bypass.
    const allowed = await can(this.db, principal, 'knowledge.promote', { workspaceId });
    if (!allowed) throw new CapabilityDeniedError('knowledge.promote', denialCode(principal, 'knowledge.promote'));

    const promotion = await this.repo.findPromotion(workspaceId, args.promotionId);
    if (!promotion) throw new Error('promotion not found in this workspace');
    if (promotion.status !== 'pending') {
      throw new Error(`promotion already resolved (${promotion.status})`);
    }
    const status = args.decision === 'approve' ? 'approved' : 'denied';
    const resolved = await this.repo.resolvePromotion(args.promotionId, status, principal.id);

    let standard: KnowledgeItem | undefined;
    if (status === 'approved') {
      standard = (await this.repo.promoteScope(workspaceId, promotion.learningId)) ?? undefined;
    }
    return { promotion: resolved, standard };
  }
}
