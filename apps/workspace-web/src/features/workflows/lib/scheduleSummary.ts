// Human-readable schedule + next-run summaries for the WorkflowCard.
//
// The card used to show a bare "Schedule" badge with no WHEN — a scheduled
// workflow looked identical whether it fired in an hour or never (operator
// report 2026-06-08: "next_run_at is really not clear in the card UI"). These
// helpers turn the stored cron + next_run_at into plain language.

const DOW = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays']
const MON = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const hhmm = (m: number, h: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`

/** Compact cron → English for the common shapes a recipe/agent emits. Falls
 *  back to the raw cron for anything exotic (an honest every-6-hours cron beats
 *  a wrong guess). Standard 5-field cron `m h dom mon dow`. */
export function cronToText(cron: string | undefined, timezone = 'UTC'): string | null {
  if (!cron) return null
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return cron
  const [minR, hrR, dom, mon, dow] = parts
  const min = Number(minR)
  const hr = Number(hrR)
  // Only the fixed-minute, fixed-hour family reads cleanly as a time-of-day.
  if (!Number.isInteger(min) || !Number.isInteger(hr) || minR.includes('*') || hrR.includes('*')) return cron
  const at = `${hhmm(min, hr)} ${timezone}`

  if (dom === '*' && mon === '*') {
    if (dow === '*') return `Daily at ${at}`
    if (dow === '1-5') return `Weekdays at ${at}`
    if (/^[0-6]$/.test(dow)) return `${DOW[Number(dow)]} at ${at}`
    if (/^[0-6](,[0-6])+$/.test(dow)) return `${dow.split(',').map((d) => DOW[Number(d)]).join(', ')} at ${at}`
  }
  if (dow === '*' && mon === '*' && /^\d{1,2}$/.test(dom)) {
    return `Monthly on the ${dom}${ordinal(Number(dom))} at ${at}`
  }
  return cron
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd']
  const v = n % 100
  return s[(v - 20) % 10] ?? s[v] ?? s[0]
}

/** "in 3 days" / "in 2 hours" / "in 5 min" / "now" / "overdue" — relative to
 *  `now` (injectable for tests/determinism). Past → 'overdue' (the scheduler
 *  will sweep it on the next tick). */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string | null {
  if (!iso) return null
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return null
  const diff = t - now
  if (diff <= 0) return 'overdue'
  const min = Math.round(diff / 60000)
  if (min < 1) return 'in <1 min'
  if (min < 60) return `in ${min} min`
  const hr = Math.round(min / 60)
  if (hr < 24) return `in ${hr} hour${hr === 1 ? '' : 's'}`
  const d = Math.round(hr / 24)
  return `in ${d} day${d === 1 ? '' : 's'}`
}

/** Absolute "Jun 12, 11:00 UTC" for the next fire. */
export function absoluteNextRun(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return `${MON[d.getUTCMonth() + 1]} ${d.getUTCDate()}, ${hhmm(d.getUTCMinutes(), d.getUTCHours())} UTC`
}

/** "2h ago" / "5 min ago" / "3 days ago" for a past run. */
export function timeAgo(iso: string | null | undefined, now: number = Date.now()): string | null {
  if (!iso) return null
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return null
  const diff = now - t
  if (diff < 0) return 'just now'
  const min = Math.round(diff / 60000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const d = Math.round(hr / 24)
  return `${d} day${d === 1 ? '' : 's'} ago`
}
