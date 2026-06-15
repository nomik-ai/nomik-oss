import { useState } from 'react'
import { Button, Icon } from '@nomik/ui'
import { Mail, X } from 'lucide-react'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { authApi } from '@/features/auth/api/authApi'

// Soft email-verification reminder (DEEP-AUDIT-2026-06-15 §re-verify P1-1). Login stays OPEN (no
// lockout, no backend behaviour change — operator-chosen soft-gate); this nudges a logged-in but
// unverified user to verify, with a self-service resend (POST /v1/auth/verify-email/request, which is
// per-user rate-limited server-side). Shows ONLY when the user is DEFINITIVELY unverified
// (isEmailVerified === false) — a missing flag (older payload, pre-/auth/me hydrate) hides it, so we
// never nag when unsure. Rendered once at the top of the authenticated app shell (ProtectedLayout);
// fixed-floating (mirrors SwUpdateBanner) so it never disrupts the full-height route layouts;
// dismissible per session (re-appears on reload until verified).
export function EmailVerificationBanner() {
  const user = useAuthStore((s) => s.user)
  const [dismissed, setDismissed] = useState(false)
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle')

  if (dismissed || !user || user.isEmailVerified !== false) return null

  async function resend() {
    setState('sending')
    try {
      await authApi.requestEmailVerification()
      setState('sent')
    } catch {
      setState('error')
    }
  }

  return (
    <div className="fixed top-2 left-1/2 -translate-x-1/2 z-modal flex max-w-[92vw] items-center gap-3 rounded-md border border-border bg-card px-3 py-2 shadow-md">
      <Icon icon={Mail} size="sm" className="shrink-0 text-muted-foreground" />
      <span className="text-sm">
        {state === 'sent'
          ? 'Verification email sent — check your inbox.'
          : 'Please verify your email address to secure your account.'}
      </span>
      {state !== 'sent' && (
        <Button size="sm" variant="default" onClick={() => void resend()} disabled={state === 'sending'}>
          {state === 'sending' ? 'Sending…' : state === 'error' ? 'Retry' : 'Resend email'}
        </Button>
      )}
      <Button
        size="icon"
        variant="ghost"
        aria-label="Dismiss"
        className="h-7 w-7"
        onClick={() => setDismissed(true)}
      >
        <Icon icon={X} size="sm" />
      </Button>
    </div>
  )
}
