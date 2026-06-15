import { getOperatorId } from '@/features/auth/operator'

// Deterministic per-agent color for monogram avatars + name accents. Each agent
// is assigned one of the 7 fixed T5 persona accents — declared as --persona-1..7
// in @nomik/ui/tokens.css (single source of truth). The palette below mirrors
// those CSS vars so server-side renders + JS lookups stay in sync if a designer
// rebalances the hues later; both this file AND tokens.css must be updated
// together (codified in the comments of both files).
//
// T5 reassignment:
//   1 = cyan    (Nomik — brand-aligned)
//   2 = teal    (signature)
//   3 = indigo
//   4 = magenta — RESERVED: overlaps --consequential. Skipped from rotation.
//   5 = amber
//   6 = purple
//   7 = green
//
// Known personas get hand-picked hues so the catalog reads as intentional.
// Everyone else hashes their id/name and cycles through ROTATION_PALETTE
// (6 entries — skips persona-4 magenta), so the same agent is always the same
// color across sessions AND magenta stays semantically reserved for "decision
// required" outside agent identity.
const PERSONA_PALETTE: ReadonlyArray<string> = [
  'var(--persona-1)',   // cyan — also --brand; the Oracle's identity
  'var(--persona-2)',   // teal
  'var(--persona-3)',   // indigo
  'var(--persona-4)',   // magenta — reserved for explicit hand-pick, NOT rotation
  'var(--persona-5)',   // amber
  'var(--persona-6)',   // purple
  'var(--persona-7)',   // green
]

// 6-element rotation that SKIPS index 3 (magenta) so hash-assignment never
// gives a routine agent the consequential hue.
const ROTATION_INDEXES: ReadonlyArray<number> = [0, 1, 2, 4, 5, 6]

// HSL hue values for each --persona-* slot, kept in lockstep with tokens.css.
// Used by accentForIndex() to compute a brightened variant for name accents —
// CSS vars don't compose ergonomically here without a CSS-side helper, so we
// keep the hue numbers in JS alongside the var() references above. If either
// edits, edit both. T5 values:
const PERSONA_HSL: ReadonlyArray<{ h: number; s: number; l: number }> = [
  { h: 188, s: 86, l: 53 },   // 1 cyan   #22d3ee
  { h: 172, s: 66, l: 50 },   // 2 teal   #2dd4bf
  { h: 233, s: 90, l: 75 },   // 3 indigo #818cf8
  { h: 322, s: 75, l: 48 },   // 4 magenta #d61f9c (RESERVED)
  { h: 45,  s: 95, l: 57 },   // 5 amber  #fbbf24
  { h: 273, s: 95, l: 75 },   // 6 purple #c084fc
  { h: 158, s: 64, l: 52 },   // 7 green  #34d399
]

// Known personas → index into PERSONA_PALETTE. Picked so the catalog feels
// distinct at a glance (no two adjacent hues for adjacent personas). Nomik
// is explicitly pinned to persona-1 (cyan) per T5 brand spec — the chief-of-
// staff agent and the workhorse brand color share identity.
const NAME_INDEX: Record<string, number> = {
  oracle: 0,   // cyan — brand-aligned chief-of-staff
  atlas: 5,    // purple
  devin: 0,    // cyan (shares Oracle's hue — intentional, kept from prior)
  piper: 4,    // amber
  quinn: 6,    // green
}

function hashIndex(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  // Pull from ROTATION_INDEXES (6 entries) so persona-4 magenta is never
  // assigned by hash — keeps the consequential hue semantically reserved.
  return ROTATION_INDEXES[h % ROTATION_INDEXES.length]
}

export interface AgentColor {
  bg: string
  fg: string
  accent: string
}

// Accent is a brightened variant of the same hue — used for name color on
// dark backgrounds where the avatar's bg would be too dim for readable text.
// Computed from PERSONA_HSL (the JS-side mirror of the --persona-* CSS vars).
function accentForIndex(idx: number): string {
  const { h, s, l } = PERSONA_HSL[idx]
  const li = Math.min(80, l + 12)
  return `hsl(${h} ${s}% ${li}%)`
}

export function agentColor(idOrName: string): AgentColor {
  const key = (idOrName || '').trim().toLowerCase()
  const idx = NAME_INDEX[key] ?? hashIndex(key || 'agent')
  return {
    bg: PERSONA_PALETTE[idx],
    fg: 'var(--gray-100)',   // light text on persona surfaces
    accent: accentForIndex(idx),
  }
}

// Operator is rendered with a muted desaturated gray so they never compete
// with an agent's identity color in mixed lists. Tokens come from tokens.css
// via the neutral semantic alias.
export const OPERATOR_COLOR: AgentColor = {
  bg:     'var(--neutral)',
  fg:     'var(--gray-100)',
  accent: 'hsl(285 6% 55%)',  // brightened warm neutral; matches T5 warm-gray ramp
}

export function colorFor(id: string, name?: string): AgentColor {
  return id === getOperatorId() ? OPERATOR_COLOR : agentColor(name || id)
}

// Identifies the chief-of-staff agent so its avatar collapses to the brand mark
// (NomikMark) instead of a monogram. Detection is by display label because the
// avatar primitives only receive a name string — and that label is reliably the
// agent's alias. The auto-spawned chief is aliased "Nomik" (role `oracle`), so
// BOTH spellings must match; case-insensitive and decoration-tolerant
// ("Nomik", "oracle-bot", "🤖 Nomik") so a rename doesn't drop the brand mark.
const ORACLE_PATTERN = /(^|[\s\-_]+)(oracle|nomik)(\b|[\s\-_])/i

export function isOracle(label: string): boolean {
  return ORACLE_PATTERN.test((label || '').trim())
}

export function initials(label: string): string {
  const t = (label || '').trim()
  if (!t) return '?'
  const parts = t.split(/[\s._-]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return t.slice(0, 2).toUpperCase()
}
