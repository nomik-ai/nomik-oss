// CM4 living-context feed — derive the born/decays ticks from the LIVE context partition (no extra
// backend). A proposed context = just born (discovered, awaiting your keep); an archived one = gone
// dormant (recoverable). grows/supersedes are delta-stream events the daily sweep will add later; until
// then the feed honestly shows the lifecycle edges we can read from the contexts themselves.
import type { ContextRow, ContextDeltaTick } from './types'

function relWhen(iso: string, nowMs: number): string {
  const diff = nowMs - new Date(iso).getTime()
  if (!Number.isFinite(diff) || diff < 0) return ''
  const m = Math.floor(diff / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

export function contextsToTicks(rows: readonly ContextRow[], nowMs: number, limit = 6): ContextDeltaTick[] {
  const scored = rows
    .map((c): (ContextDeltaTick & { sortKey: string }) | null => {
      if (c.status === 'archived') return { type: 'decays', label: c.label, detail: 'went dormant — recoverable', when: relWhen(c.updatedAt, nowMs), sortKey: c.updatedAt }
      if (c.status === 'proposed') return { type: 'born', label: c.label, detail: 'discovered — keep it to confirm', when: relWhen(c.createdAt, nowMs), sortKey: c.createdAt }
      return null // active = steady state, no surfaced tick
    })
    .filter((t): t is ContextDeltaTick & { sortKey: string } => t !== null)
    .sort((a, b) => b.sortKey.localeCompare(a.sortKey))
    .slice(0, limit)
  return scored.map(({ sortKey: _sortKey, ...tick }) => tick)
}
