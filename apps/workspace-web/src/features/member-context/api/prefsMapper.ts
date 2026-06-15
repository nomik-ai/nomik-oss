// UI → backend prefs mapping for D45 (`@nomik/platform` ContextPrefs).
//
// The UI keeps a single autonomy slider value (0..1) and a flat list of
// focus windows (start/end, no day-of-week); the backend stores a 3-step
// dial enum and per-day windows. We map at the wire boundary:
//   dial      — UI 0..1 → backend 'low'|'tuned'|'high' (band centres)
//   focus     — UI {from,to} → backend {day, start, end} expanded Mon–Fri
//                (the universal weekday-deep-work case; pick up day-of-week
//                here when the UI captures it explicitly)
//   quietHours— UI single window → backend single-entry array with a
//                browser-resolved IANA tz (avoids a bogus UTC default)
// The reverse parse lives in useMemberContext.fromBackend so the UI shape
// rebuilds on read.

import type { ContextPrefs } from '@nomik/platform'
import type { MemberPreferences } from '../types'

function dialToBackend(v: number): 'low' | 'tuned' | 'high' {
  if (v < 0.33) return 'low'
  if (v < 0.66) return 'tuned'
  return 'high'
}

function localTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const

export function toBackend(ui: MemberPreferences): ContextPrefs {
  return {
    detail_level: ui.detail,
    altitude: ui.altitude,
    modality: ui.modality,
    autonomy_dial: dialToBackend(ui.autonomyDial),
    nudges_opt_in: ui.autonomyDial > 0.66,
    quiet_hours: ui.quietHours
      ? [{ start: ui.quietHours.from, end: ui.quietHours.to, tz: localTz() }]
      : [],
    focus_windows: ui.focusWindows.flatMap((w) =>
      WEEKDAYS.map((day) => ({ day, start: w.from, end: w.to })),
    ),
  }
}
