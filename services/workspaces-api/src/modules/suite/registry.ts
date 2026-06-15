// 🟢 SUITE — the module registry + the feature resolver (next-UX P6, SMB-SUITE-SPEC §5). The ONLY
// genuinely net-new monetization primitive: a static descriptor list + the resolver. A module is a
// packaged, entitlement-gated business capability composed of primitives that already exist; this file
// is just its catalog + how its state is computed.
//
// The resolver: state = FLAG ∧ ENTITLEMENT ∧ EDITION, surfaced as one of four UX states. It is
// evaluated SERVER-SIDE (the source of truth — a flag flip can't be bypassed client-side) and mirrored
// to the client to RENDER state, never to enforce (the route still gates). Pure — no DB, no clock.

export type Edition = 'oss' | 'cloud';

// The four states the suite UI renders (SMB-SUITE-SPEC §5.2):
//   on       — flag ∧ entitlement ∧ edition all true → the live feature.
//   locked   — edition=cloud, flag on, entitlement false → visible-but-dimmed + an upsell CTA.
//   soon     — flag off (not yet ramped) → a labeled "coming soon" placeholder.
//   stripped — edition=oss + a cloud-only module → the slot is ABSENT (no dead CTA).
export type ModuleState = 'on' | 'locked' | 'soon' | 'stripped';

export interface ModuleDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** The plan-entitlements feature key that unlocks this module (read from PlanEntitlements.features). */
  readonly entitlementKey: string;
  /** FLAG — true = rolled out; false = ship-dark / coming-soon. */
  readonly ramped: boolean;
  /** EDITION — when true, the module is stripped from OSS builds (the suite is a Cloud capability). */
  readonly cloudOnly: boolean;
  /** FREE — a ramped free module is ON without an entitlement (the first module drives suite adoption). */
  readonly free?: boolean;
  /** The workspace-relative surface path the client opens when the module is ON (e.g. 'crm'). */
  readonly route?: string;
}

// The seed catalog — the SMB suite's example modules (SMB-SUITE-SPEC §2). All cloud-only (the suite is
// the monetization layer) and not-yet-ramped: each resolves to COMING-SOON until its surface lands, at
// which point flipping `ramped` lights it up (gated by entitlement). Each rides existing connectors +
// an existing-style squad template — packaging, not new mechanism.
export const MODULE_REGISTRY: readonly ModuleDescriptor[] = [
  // CRM is RAMPED + FREE (the first real module — a contacts surface on the B1 records plane) → it opens
  // the /crm route. The rest stay coming-soon until their surfaces land.
  { id: 'crm', name: 'Sales / CRM', description: 'Contacts with tiers + lifetime value — your customer list on the records plane.', entitlementKey: 'crm', ramped: true, cloudOnly: true, free: true, route: 'crm' },
  { id: 'finance', name: 'Finance', description: 'Bookkeeper, AP/AR clerk, treasurer — close the month on rails.', entitlementKey: 'finance', ramped: true, cloudOnly: true, route: 'finance' },
  { id: 'support', name: 'Support', description: 'Tier-1 responder, triage router, escalation — the helpdesk, staffed.', entitlementKey: 'support', ramped: true, cloudOnly: true, route: 'support' },
  // Analytics is RAMPED + ENTITLEMENT-GATED (the first PAID module — its surface ships, but it needs the
  // `analytics` plan entitlement): free → LOCKED→upsell, pro/enterprise → ON → /analytics. The demo of the
  // full FLAG ∧ ENTITLEMENT path, without making CRM paid.
  { id: 'analytics', name: 'Analytics / BI', description: 'Your CRM at a glance — contacts by tier and total lifetime value.', entitlementKey: 'analytics', ramped: true, cloudOnly: true, route: 'analytics' },
  // Not-yet-ramped → COMING SOON. The wireframe (next-UX f50) shows the full SMB suite breadth —
  // Finance · Support · CRM · Marketing · HR/Recruiting · Analytics. These two ship dark until their
  // surfaces land; flipping `ramped` then lights them up (gated by entitlement).
  { id: 'marketing', name: 'Marketing', description: 'Campaign drafts, audience lists, send scheduling — growth on rails.', entitlementKey: 'marketing', ramped: false, cloudOnly: true },
  { id: 'hr', name: 'HR / Recruiting', description: 'Candidate pipeline, scheduling, onboarding checklists — the people desk.', entitlementKey: 'hr', ramped: false, cloudOnly: true },
];

/** The §5 resolver. `features` is PlanEntitlements.features (an absent key = not entitled → LOCKED).
 *  `flags` is the per-workspace FLAG override (feature_flag table): present ⇒ replaces the static `ramped`
 *  (opt a dark module in, or kill a ramped one); absent ⇒ the baked default (fail-closed). */
export function resolveModuleState(
  module: ModuleDescriptor,
  features: Record<string, unknown>,
  edition: Edition,
  flags?: Record<string, boolean>,
): ModuleState {
  if (edition === 'oss' && module.cloudOnly) return 'stripped'; // EDITION — stripped from OSS builds
  const flag = flags?.[module.id];                              // FLAG — per-workspace override of `ramped`
  const ramped = flag !== undefined ? flag : module.ramped;
  if (!ramped) return 'soon';                                   // not (yet) ramped for this workspace
  // ENTITLEMENT — a free module is ON once ramped; otherwise the plan must carry the feature key.
  return module.free || features[module.entitlementKey] === true ? 'on' : 'locked';
}

// The plan a locked module unlocks with (for a concrete upsell — "Included in Pro"). Computed server-side
// from the public plan catalog; null when no plan carries the entitlement.
export interface UnlockPlan {
  readonly planId: string;
  readonly planName: string;
  readonly priceCents: number;
}

export interface ResolvedModule extends ModuleDescriptor {
  readonly state: ModuleState;
  // The cheapest plan that switches this module ON — set only for LOCKED modules (the upsell target).
  readonly unlocksWith?: UnlockPlan | null;
  // Per-workspace install state (module_config). Meaningful when state==='on': installed ⇒ Open, else Install.
  readonly installed?: boolean;
}

// Minimal shape of a billing plan (the public catalog) the upsell needs.
export interface PlanLike {
  readonly id: string;
  readonly name: string;
  readonly amountCents: number;
  readonly entitlements: { readonly features: Record<string, unknown> };
}

// Lower tier = cheaper-to-unlock (the catalog prices Enterprise at 0 / "contact us", so rank by tier, not
// by price). free < pro < business < enterprise — business (the full-suite tier, mig 223) must rank BELOW
// enterprise (the custom top) so the upsell points at the cheaper plan that carries a feature. Unknown last.
const PLAN_RANK: Record<string, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };

/** The lowest-tier plan whose entitlements unlock `entitlementKey`, or null if none does. */
export function cheapestUnlockingPlan(plans: readonly PlanLike[], entitlementKey: string): UnlockPlan | null {
  const unlocking = plans.filter((p) => p.entitlements?.features?.[entitlementKey] === true);
  if (unlocking.length === 0) return null;
  const best = unlocking.reduce((a, b) => ((PLAN_RANK[b.id] ?? 99) < (PLAN_RANK[a.id] ?? 99) ? b : a));
  return { planId: best.id, planName: best.name, priceCents: best.amountCents };
}

/** Resolve the whole catalog for a workspace's entitlements + edition + per-workspace flag overrides.
 *  OSS-stripped modules are omitted entirely (the slot is absent — `stripped` becomes "not in the list"). */
export function resolveAvailableModules(
  features: Record<string, unknown>,
  edition: Edition,
  flags?: Record<string, boolean>,
): ResolvedModule[] {
  return MODULE_REGISTRY
    .map((m) => ({ ...m, state: resolveModuleState(m, features, edition, flags) }))
    .filter((m) => m.state !== 'stripped');
}
