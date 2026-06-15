// Compact relative-time formatter ("just now" / "5m ago" / "2d ago" / "3mo ago" …). `nowMs` is injected
// so it stays pure + testable. Shared by the suite modules' record timelines (CRM/Finance/Support). The
// workflows scheduleSummary keeps its own nullable variant — a different signature/contract, not this one.
export function relativeTime(iso: string, nowMs: number): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, Math.round((nowMs - t) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60); if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60); if (h < 24) return `${h}h ago`
  const d = Math.round(h / 24); if (d < 30) return `${d}d ago`
  const mo = Math.round(d / 30); if (mo < 12) return `${mo}mo ago`
  return `${Math.round(mo / 12)}y ago`
}
