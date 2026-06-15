import { useCallback, useState } from 'react'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'
import { useMemberDirectory } from '@/features/members/hooks/useMembers'
import { shouldOfferOrg, tippingReason } from '../lib/orgTippingPoint'

// next-UX P5 (frame 11) — the lazy-org tipping point, detected client-side off lists the app already
// loads (workspaces + the cross-space people directory). One opt-in: once the caller handles it
// (accept or decline) we record it per-user in localStorage and never offer again — a decline is a
// true no-op (gaps/02 §7). No server state, no migration.

const handledKey = (userId: string) => `nomik-org-tip-handled:${userId}`

// Read the persisted flag inline (cheap, sync) so a late-hydrating userId still resolves correctly —
// seeding it once via useState would lock in whatever userId was at mount (undefined → never show).
function readHandled(userId: string | undefined): boolean {
  if (!userId) return false // userId not hydrated yet — don't permanently suppress; markHandled persists once it is
  try { return localStorage.getItem(handledKey(userId)) === '1' } catch { return false }
}

export interface OrgTippingPoint {
  /** Render the prompt now? */
  show: boolean
  /** Why it fired — drives the one-line framing. */
  reason: 'spaces' | 'team' | null
  /** Mark handled (accept or decline) — persists + hides for good. */
  markHandled: () => void
}

export function useOrgTippingPoint(): OrgTippingPoint {
  const userId = useAuthStore((s) => s.user?.id)
  const { data: workspaces } = useMyWorkspaces()
  const { data: directory } = useMemberDirectory()
  // Session dismiss (this tab) ⊕ the persisted flag (read inline, reactive to a late userId).
  const [sessionDismissed, setSessionDismissed] = useState(false)
  const handled = sessionDismissed || readHandled(userId)

  const markHandled = useCallback(() => {
    setSessionDismissed(true)
    try { if (userId) localStorage.setItem(handledKey(userId), '1') } catch { /* private mode — falls back to session-only */ }
  }, [userId])

  // Non-personal spaces only — a private home never counts toward "spanning spaces".
  const teamWorkspaceCount = (workspaces ?? []).filter((w) => w.kind !== 'personal').length
  const memberCount = directory?.length ?? 0
  const inputs = { teamWorkspaceCount, memberCount }

  return {
    show: shouldOfferOrg({ ...inputs, handled }),
    reason: tippingReason(inputs),
    markHandled,
  }
}
