// next-UX P1 (scoped messages, S7) — the FE side of message audience.
//
// The SERVER is the security boundary: every read seam (history / live WS / thread) maps
// non-recipient rows through `redactChannelMessageForViewer` (runtime-api), which strips the
// body/mentions/widget and blanks `audience.visibleTo` to `[]`. So by the time a row reaches
// the browser it is ALREADY safe — a non-recipient literally never receives the content.
//
// This module is the FE's lockstep mirror of @nomik/platform `canViewMessage`: belt-and-
// suspenders for the unread-skip + the render branch (placeholder vs. recipient lockbar). It
// must match the canonical predicate's edges exactly — see the matrix test alongside it.

import type { ChatMessage, MessageAudience } from '../types'

type ScopableMessage = Pick<ChatMessage, 'from'> & { audience?: MessageAudience | null }

/** Mirror of the canonical predicate. `viewerId` is the operator's principal id
 *  (`getOperatorId()`); pass undefined for no viewer. Edges: absent/channel ⇒ visible;
 *  scoped + no viewer ⇒ hidden; scoped + viewer in visibleTo (or the author) ⇒ visible;
 *  corrupt scoped (non-array / empty visibleTo) ⇒ hidden (fail closed). */
export function canViewMessage(viewerId: string | undefined, m: ScopableMessage): boolean {
  const a = m.audience
  if (!a || a.mode !== 'scoped') return true
  if (!viewerId) return false
  const visibleTo = Array.isArray(a.visibleTo) ? a.visibleTo : []
  if (visibleTo.includes(viewerId)) return true
  return !!m.from && m.from === viewerId
}

/** True for any scoped row (recipient OR redacted placeholder) — drives the lock affordance. */
export function isScoped(m: ScopableMessage): boolean {
  return m.audience?.mode === 'scoped'
}

/** A scoped row this viewer CANNOT see — i.e. the server-redacted collapsed placeholder. */
export function isScopedHidden(viewerId: string | undefined, m: ScopableMessage): boolean {
  return isScoped(m) && !canViewMessage(viewerId, m)
}

/** The recipient lockbar text. Names no one (privacy): counts the OTHER parties beyond the
 *  viewer and the author. "Only you can see this" when the viewer is the sole human party. */
export function scopedLockLabel(viewerId: string | undefined, m: ScopableMessage): string {
  const visibleTo = Array.isArray(m.audience?.visibleTo) ? m.audience!.visibleTo : []
  const others = visibleTo.filter((id) => id !== viewerId && id !== m.from).length
  if (others <= 0) return 'Only you can see this'
  return others === 1 ? 'Only you and 1 other can see this' : `Only you and ${others} others can see this`
}

// ── Composer scope-picker (frame 08 surface 4) ───────────────────────────────────────────────

/** A selectable audience party in the composer's scope picker (a channel member minus the author). */
export interface ScopeTarget {
  id: string
  label: string
  kind: 'human' | 'agent'
}

/** The picker chip's positive audience label. null = Everyone (channel-wide, the default);
 *  a Set (possibly empty = only you) = scoped. Lives here (not in ScopePicker.tsx) so the
 *  component file exports components only — Fast Refresh stays granular. */
export function chipLabel(selected: ReadonlySet<string> | null, targets: ScopeTarget[]): string {
  if (selected === null) return 'Everyone'
  if (selected.size === 0) return 'Only you'
  if (selected.size === 1) {
    const id = [...selected][0]
    return `You + ${targets.find((t) => t.id === id)?.label ?? '1 other'}`
  }
  return `You + ${selected.size} others`
}
