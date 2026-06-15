// next-UX P5 (frame 11) — the lazy-org tipping point. The org tier stays invisible until EARNED:
// one opt-in prompt fires at the natural moment — a 2nd team space OR a roster crossing ~8 people —
// and declining keeps the exact single-workspace world. Detection is pure + client-side off counts
// the FE already loads (no server state needed to detect it — gaps/02 §7). Unit-tested.

/** A 2nd non-personal space is the canonical "you're spanning spaces now" signal. */
export const TEAM_WORKSPACE_TRIGGER = 2
/** Or a roster this size — "a growing team" — even within a single space. */
export const MEMBER_TRIGGER = 8

export interface TippingPointInputs {
  /** Count of the caller's NON-personal spaces (team/standard/org) — personal homes never count. */
  teamWorkspaceCount: number
  /** Distinct people across the caller's spaces (the cross-space directory size). */
  memberCount: number
  /** The caller already handled the offer (accepted or declined) — never re-nag. */
  handled: boolean
}

/** Fire when a trigger is crossed AND the offer hasn't been handled. One opt-in, debounced by
 *  `handled` so a decline is a true no-op and we never nag (gaps/02 §7 risk row). */
export function shouldOfferOrg({ teamWorkspaceCount, memberCount, handled }: TippingPointInputs): boolean {
  if (handled) return false
  return teamWorkspaceCount >= TEAM_WORKSPACE_TRIGGER || memberCount >= MEMBER_TRIGGER
}

/** The reason a prompt fired — drives the prompt's one-line framing (spaces vs team growth). */
export function tippingReason(inputs: Omit<TippingPointInputs, 'handled'>): 'spaces' | 'team' | null {
  if (inputs.teamWorkspaceCount >= TEAM_WORKSPACE_TRIGGER) return 'spaces'
  if (inputs.memberCount >= MEMBER_TRIGGER) return 'team'
  return null
}
