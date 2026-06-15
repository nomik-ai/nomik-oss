import { formatInstant, type FormatContext } from '@/shared/intl'

export function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function dayLabel(ts: string | number | Date, ctx?: FormatContext): string {
  const d = new Date(ts)
  const now = new Date()
  if (isSameDay(d, now)) return 'Today'
  const y = new Date(now)
  y.setDate(now.getDate() - 1)
  if (isSameDay(d, y)) return 'Yesterday'
  const opts: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }
  if (ctx) return formatInstant(d, ctx, opts)
  return d.toLocaleDateString(undefined, opts)
}

// Compact relative time for the live event trace ("now", "5s", "2m", "1h", then a date).
export function timeAgo(ts: string | number | Date, ctx?: FormatContext): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000))
  if (s < 5) return 'now'
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }
  if (ctx) return formatInstant(ts, ctx, opts)
  return new Date(ts).toLocaleDateString(undefined, opts)
}

const GROUP_GAP_MS = 5 * 60 * 1000

// Collapse a message under the previous one (no avatar/name header) when it's the same author
// within the gap and on the same day — the grouped chat look.
export function shouldGroup(
  prev: { from: string; timestamp: string } | undefined,
  cur: { from: string; timestamp: string }
): boolean {
  if (!prev || prev.from !== cur.from) return false
  const a = new Date(prev.timestamp)
  const b = new Date(cur.timestamp)
  const dt = b.getTime() - a.getTime()
  return dt >= 0 && dt < GROUP_GAP_MS && isSameDay(a, b)
}
