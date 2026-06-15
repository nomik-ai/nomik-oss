// Presentation metadata for knowledge types/scopes — labels, icons, T5 tones.
// Kept in one place so the card, tree, article, and editor stay consistent.

import {
  ShieldCheck,
  Sparkles,
  AlertTriangle,
  Lightbulb,
  RefreshCw,
  Brain,
  type LucideIcon,
} from 'lucide-react'
import type { KnowledgeType, KnowledgeScope } from '../api/types'

export type Tone = 'neutral' | 'brand' | 'success' | 'warning' | 'danger' | 'info' | 'signature'

export interface TypeMeta {
  label: string
  plural: string
  icon: LucideIcon
  tone: Tone
  blurb: string
}

// Literal bg+text class pairs per tone (mirrors the Tag cva). Must be written
// out so Tailwind's static scan generates them — never build these by string
// interpolation (`bg-${tone}-tint` would be tree-shaken away).
export const TONE_ICON_CLASS: Record<Tone, string> = {
  neutral: 'bg-muted text-muted-foreground',
  brand: 'bg-brand-tint text-primary',
  success: 'bg-success-tint text-success',
  warning: 'bg-warning-tint text-warning',
  danger: 'bg-destructive-tint text-destructive',
  info: 'bg-info-tint text-info',
  signature: 'bg-signature-tint text-signature',
}

export const TYPE_META: Record<KnowledgeType, TypeMeta> = {
  standard: { label: 'Standard', plural: 'Standards', icon: ShieldCheck, tone: 'signature', blurb: 'Verified org canon — agents treat these as authoritative.' },
  skill: { label: 'Skill', plural: 'Skills', icon: Sparkles, tone: 'brand', blurb: 'A reusable how-to an agent can apply.' },
  gotcha: { label: 'Gotcha', plural: 'Gotchas', icon: AlertTriangle, tone: 'warning', blurb: 'A trap worth remembering.' },
  learning: { label: 'Learning', plural: 'Learnings', icon: Lightbulb, tone: 'info', blurb: 'Something the team or an agent figured out.' },
  retro: { label: 'Retro', plural: 'Retros', icon: RefreshCw, tone: 'neutral', blurb: 'A retrospective note from execution.' },
  memory: { label: 'Memory', plural: 'Agent memory', icon: Brain, tone: 'neutral', blurb: 'Agent working memory.' },
}

// Left-rail order: canon first, raw agent memory last.
export const TYPE_ORDER: KnowledgeType[] = ['standard', 'skill', 'gotcha', 'learning', 'retro', 'memory']

export const SCOPE_LABEL: Record<KnowledgeScope, string> = {
  agent: 'Agent',
  workspace: 'Workspace',
  fleet: 'Fleet',
}

const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
const DIVISIONS: Array<{ amount: number; unit: Intl.RelativeTimeFormatUnit }> = [
  { amount: 60, unit: 'second' },
  { amount: 60, unit: 'minute' },
  { amount: 24, unit: 'hour' },
  { amount: 7, unit: 'day' },
  { amount: 4.34524, unit: 'week' },
  { amount: 12, unit: 'month' },
  { amount: Number.POSITIVE_INFINITY, unit: 'year' },
]

// "3d ago" style relative time from an ISO string. Falls back gracefully on a
// malformed date.
export function formatRelative(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  let duration = (then - Date.now()) / 1000
  for (const d of DIVISIONS) {
    if (Math.abs(duration) < d.amount) return rtf.format(Math.round(duration), d.unit)
    duration /= d.amount
  }
  return ''
}
