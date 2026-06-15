// PURE view-model for the suite marketplace (next-UX P6, SMB-SUITE-SPEC §5). Maps a module's resolved
// gating state → how its tile reads (badge label, tone bucket, CTA) and orders the catalog so actionable
// modules surface first. No React, no I/O — unit-tested in moduleView.test.ts.

import type { ModuleState } from '../api/types'

export type ModuleTone = 'on' | 'locked' | 'soon'

export interface ModuleStateMeta {
  /** Badge text. */
  label: string
  /** Visual tone bucket — the tile maps this to design-system tokens (no colours leak into the model). */
  tone: ModuleTone
  /** CTA label, or null when there is nothing to do (coming-soon / unavailable). */
  cta: string | null
  /** Whether the CTA does something — open an enabled module, or start an upgrade. */
  actionable: boolean
}

const META: Record<ModuleState, ModuleStateMeta> = {
  on: { label: 'Enabled', tone: 'on', cta: 'Open', actionable: true },
  locked: { label: 'Locked', tone: 'locked', cta: 'Upgrade', actionable: true },
  soon: { label: 'Coming soon', tone: 'soon', cta: null, actionable: false },
  // 'stripped' is filtered server-side and never reaches the client; map defensively to an inert tile.
  stripped: { label: 'Unavailable', tone: 'soon', cta: null, actionable: false },
}

export function stateMeta(state: ModuleState): ModuleStateMeta {
  return META[state] ?? META.soon
}

// The primary CTA depends on state AND install: an entitled module is Open (installed) or Install (not).
export type ModuleIntent = 'open' | 'install' | 'upgrade' | 'none'
export interface ModuleAction { label: string | null; intent: ModuleIntent }

export function moduleAction(state: ModuleState, installed: boolean | undefined): ModuleAction {
  if (state === 'on') return installed ? { label: 'Open', intent: 'open' } : { label: 'Install', intent: 'install' }
  if (state === 'locked') return { label: 'Upgrade', intent: 'upgrade' }
  return { label: null, intent: 'none' } // soon / stripped — nothing to do
}

// Enabled first (act now), then locked (the upsell), then coming-soon; ties broken by name.
const RANK: Record<ModuleState, number> = { on: 0, locked: 1, soon: 2, stripped: 3 }

export function sortModules<T extends { state: ModuleState; name: string }>(modules: readonly T[]): T[] {
  return [...modules].sort((a, b) => (RANK[a.state] - RANK[b.state]) || a.name.localeCompare(b.name))
}
