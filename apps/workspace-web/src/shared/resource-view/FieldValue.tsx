// resource-view kit — the field-type READ renderer. Maps a SemanticFieldType + value to its presentation
// node: badges for selects, a check glyph for booleans, safe links for url/email/phone, stars for ratings,
// truncation for long text. Pure text formatting comes from the SHARED fieldFormat.ts (the single app-wide
// formatter) — this is the thin React layer over it, built on @nomik/ui primitives so it inherits T5.
import { type ReactNode } from 'react'
import { Badge } from '@nomik/ui'
import { Check } from 'lucide-react'
import { EMPTY, formatFieldValue, isNumericType, isSafeHref } from '@/shared/records-view/fieldFormat'
import type { ResourceField, SemanticFieldType } from './types'

const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === ''
const cap = (s: string): string => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)
const dash = () => <span className="text-muted-foreground">{EMPTY}</span>

export interface RenderOpts {
  /** ISO-4217 code for a `currency` value (a row may own its own currency — finance is multi-currency). */
  currency?: string
}

/** Render one value at a field's type as a presentation node (table cell or detail value). */
export function renderFieldValue(value: unknown, field: ResourceField, opts?: RenderOpts): ReactNode {
  const type: SemanticFieldType = field.type
  const toneOf = (v: unknown) => field.tones?.[String(v)] ?? 'secondary'
  switch (type) {
    case 'checkbox':
      return value === true ? <Check className="size-4 text-positive-ink" aria-label="Yes" /> : dash()
    case 'single_select':
      return isEmpty(value) ? dash() : <Badge variant={toneOf(value)}>{cap(String(value))}</Badge>
    case 'multi_select': {
      const arr = Array.isArray(value) ? value : isEmpty(value) ? [] : [value]
      if (arr.length === 0) return dash()
      const CAP = 3
      const shown = arr.slice(0, CAP)
      const rest = arr.slice(CAP)
      return (
        <span className="flex flex-wrap items-center gap-1">
          {shown.map((v, i) => <Badge key={`${String(v)}-${i}`} variant={toneOf(v)}>{cap(String(v))}</Badge>)}
          {rest.length > 0 && <Badge variant="outline" title={rest.map((v) => cap(String(v))).join(', ')}>+{rest.length}</Badge>}
        </span>
      )
    }
    case 'url': {
      if (isEmpty(value)) return dash()
      const href = String(value)
      // Untrusted values (agent/sweep-authored) only become clickable with an allowlisted scheme.
      return isSafeHref(href)
        ? <a href={href} target="_blank" rel="noreferrer" className="text-signature underline-offset-2 hover:underline">{href}</a>
        : <span className="text-foreground">{href}</span>
    }
    case 'email':
      return isEmpty(value) ? dash() : <a href={`mailto:${String(value)}`} className="text-signature underline-offset-2 hover:underline">{String(value)}</a>
    case 'phone':
      return isEmpty(value) ? dash() : <a href={`tel:${String(value)}`} className="text-signature underline-offset-2 hover:underline">{String(value)}</a>
    case 'rating': {
      if (isEmpty(value)) return dash()
      const n = Math.max(0, Math.round(Number(value)))
      if (!Number.isFinite(n)) return dash()
      const max = field.maximum ?? 5
      return <span aria-label={`${n} of ${max}`} className="text-warning-ink">{'★'.repeat(Math.min(n, max))}{'☆'.repeat(Math.max(0, max - n))}</span>
    }
    default: {
      const text = formatFieldValue(value, type, opts?.currency ? { currency: opts.currency } : undefined)
      if (text === EMPTY) return dash()
      const cls = isNumericType(type) ? 'tabular-nums' : type === 'long_text' ? 'block max-w-[40ch] truncate' : undefined
      return <span className={cls} title={type === 'long_text' ? text : undefined}>{text}</span>
    }
  }
}
