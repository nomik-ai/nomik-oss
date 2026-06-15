// PURE feature-gating helpers (next-UX P6, plan §4 P6 "the client can(feature) hook" + §13 "feature gating
// 4 states"). The SERVER resolver is the authority (a flag flip can't be bypassed client-side); these mirror
// the resolved module state so a module's OWN route can render the right gated state instead of its surface
// — the plan's "the route still gates" principle (§4 intro). No React, no I/O — tested in featureGate.test.ts.

import type { ResolvedModule, ModuleState, UnlockPlan } from '../api/types'

export function findModule(modules: ResolvedModule[] | undefined, id: string): ResolvedModule | undefined {
  return modules?.find((m) => m.id === id)
}

// The resolved state for a module id; undefined = not in the catalog (OSS-stripped, or unknown id).
export function moduleStateOf(modules: ResolvedModule[] | undefined, id: string): ModuleState | undefined {
  return findModule(modules, id)?.state
}

// True only when the module is live for this workspace — what a route should require before rendering.
export function canUse(modules: ResolvedModule[] | undefined, id: string): boolean {
  return moduleStateOf(modules, id) === 'on'
}

export interface GateCopy { title: string; body: string; upsell: boolean }

// Copy for a NON-'on' state when a module route is blocked. `upsell` = there's an upgrade path (locked).
export function gateCopy(state: ModuleState | undefined, name: string): GateCopy {
  switch (state) {
    case 'locked':
      return { title: `${name} needs an upgrade`, body: `${name} is part of a higher plan. Upgrade to switch it on.`, upsell: true }
    case 'soon':
      return { title: `${name} is coming soon`, body: `${name} isn’t available yet — it’s on the roadmap.`, upsell: false }
    default: // undefined (stripped / unknown) — the suite is a Cloud capability
      return { title: `${name} isn’t available`, body: `${name} isn’t available on this edition.`, upsell: false }
  }
}

// A concrete upsell line for a locked module: "Included in Pro · $49/mo" (price omitted when 0 / contact-us).
export function unlockLabel(plan: UnlockPlan | null | undefined): string | null {
  if (!plan) return null
  const price = plan.priceCents > 0 ? ` · $${Math.round(plan.priceCents / 100)}/mo` : ''
  return `Included in ${plan.planName}${price}`
}
