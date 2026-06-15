// The suite marketplace contract (next-UX P6, SMB-SUITE-SPEC §5). Mirrors the SERVER-SIDE resolver in
// services/workspaces-api/src/modules/suite/registry.ts — the server is the source of truth (a flag flip
// can't be bypassed client-side); the client renders the state it's told. 'stripped' never reaches the
// client: the server omits OSS-stripped modules so an OSS build sees an empty, honest marketplace.

export type ModuleState = 'on' | 'locked' | 'soon' | 'stripped'

export interface ResolvedModule {
  id: string
  name: string
  description: string
  /** The PlanEntitlements.features key that gates this module (when ramped). */
  entitlementKey: string
  /** Whether the module's surfaces have shipped (false → COMING SOON regardless of entitlement). */
  ramped: boolean
  cloudOnly: boolean
  /** A ramped free module is ON without an entitlement. */
  free?: boolean
  /** The workspace-relative surface path to open when the module is ON (e.g. 'crm'). */
  route?: string
  /** The plan a LOCKED module unlocks with (a concrete upsell — "Included in Pro"); null otherwise. */
  unlocksWith?: UnlockPlan | null
  /** Whether the workspace has installed (activated) this module — meaningful when state==='on'. */
  installed?: boolean
  state: ModuleState
}

export interface UnlockPlan {
  planId: string
  planName: string
  priceCents: number
}
