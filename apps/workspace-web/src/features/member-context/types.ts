// Member Context — the human counterpart to the agent profile.
// What ships today on /c/me (Phase 1, WS7 read-only):
//   profile      ← workspaces-api membership join
//   preferences  ← D45 (per-workspace ContextPrefs + optional personal default)
//   oracle       ← member-context engine `current_model` (read-only until WS7
//                  Phase 2 wires the member-edit write path)

export type Altitude = 'org' | 'squad' | 'task'
export type Modality = 'skim' | 'summary' | 'chat'
export type DetailLevel = 'low' | 'medium' | 'high'

export interface MemberProfile {
  memberId: string
  displayName: string
  role: 'founder' | 'lead' | 'member'
  squadId?: string
  squadName?: string
}

// Per-workspace owner-set + Nomik-tuned preferences (D14/D44/D45).
// `personalDefault === true` ⇒ these prefs are saved as the principal's
// cross-workspace default (lives on accounts-api, not on the membership row).
export interface MemberPreferences {
  detail: DetailLevel
  altitude: Altitude
  modality: Modality
  quietHours: { from: string; to: string } | null
  focusWindows: Array<{ from: string; to: string }>
  autonomyDial: number   // 0..1 — gates Nomik inference depth + proactive nudges (D44)
  personalDefault: boolean
}

// The Oracle's durable model of the member. Read-only on the page until the
// WS7 inference loop + member-edit path ship (Phase 2). Glass-box: every
// pattern carries the evidence the Oracle inferred it from.
export interface OracleModel {
  patterns: OracleAssumption[]
  cadence: string
  recurringBlockers: string[]
  mutedTopics: string[]
  raisedAltitudes: string[]
}

export interface OracleAssumption {
  id: string
  text: string
  evidence: string[]
  confidence: number   // 0..1
}

export interface MemberContext {
  profile: MemberProfile
  preferences: MemberPreferences
  oracle: OracleModel
  /** gaps/12 A1 — null until the member dismisses the starter-context card; the card
   *  (frame 24d) shows only while null, then this home IS the member-context surface. */
  onboardedAt: string | null
}
