import { Lock, Briefcase, type LucideIcon } from 'lucide-react'
import type { World, Sensitivity, DepthLevel } from './types'

// Context Genesis (B2) — the dual-world visual vocabulary, in T5 tokens only (no hex; the no-hex gate
// enforces it). Personal = persona-3 (indigo, the private world); Professional = persona-6 (purple).
// Neutral (an entity living in both worlds, or none) uses the foreground/muted roles.

export interface WorldStyle {
  label: string
  icon: LucideIcon
  text: string
  border: string
  tint: string
  dot: string
  ring: string
}

export const WORLD_STYLE: Record<World, WorldStyle> = {
  personal: {
    label: 'Personal', icon: Lock,
    text: 'text-persona-3', border: 'border-persona-3/60', tint: 'bg-persona-3/10',
    dot: 'bg-persona-3', ring: 'ring-persona-3/40',
  },
  professional: {
    label: 'Professional', icon: Briefcase,
    text: 'text-persona-6', border: 'border-persona-6/60', tint: 'bg-persona-6/10',
    dot: 'bg-persona-6', ring: 'ring-persona-6/40',
  },
}

export function worldStyle(world: World | null): WorldStyle | null {
  return world ? WORLD_STYLE[world] : null
}

// The SVG stroke/fill colour for a world (CSS var — resolves per theme; never a hex literal).
export function worldVar(world: World | null): string {
  if (world === 'personal') return 'var(--persona-3)'
  if (world === 'professional') return 'var(--persona-6)'
  return 'var(--muted-foreground)'
}

// Sensitivity → chip styling + label (§10.4 tiers; uncertain → stricter, D5).
export const SENSITIVITY_STYLE: Record<Sensitivity, { label: string; cls: string }> = {
  normal: { label: 'normal', cls: 'text-muted-foreground bg-muted' },
  financial: { label: 'financial', cls: 'text-warning bg-warning-tint' },
  personal: { label: 'owner-only', cls: 'text-persona-3 bg-persona-3/10' },
  sensitive: { label: 'owner-only', cls: 'text-persona-3 bg-persona-3/10' },
}

// Inbound-trust → chip (DKIM/SPF/DMARC, not the From header — F2). Low trust stays "proposed".
export function trustStyle(trust?: string): { label: string; cls: string } | null {
  switch (trust) {
    case 'verified': return { label: 'verified (DKIM)', cls: 'text-success bg-success-tint' }
    case 'known': return { label: 'known', cls: 'text-muted-foreground bg-muted' }
    case 'unverified': return { label: 'unverified', cls: 'text-warning bg-warning-tint' }
    case 'spoof': case 'suspected_spoof': return { label: 'suspected spoof', cls: 'text-destructive bg-destructive-tint' }
    default: return trust ? { label: trust, cls: 'text-muted-foreground bg-muted' } : null
  }
}

/** ●○○ → ●●● — render N filled of 3 from the depth level. */
export function depthLabel(depth: DepthLevel): string {
  return ['', 'coarse', 'deepening', 'deep'][depth] ?? 'coarse'
}
