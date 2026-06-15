import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Alert, AlertDescription, Spinner } from '@nomik/ui'
import { authApi } from '../api/authApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { AuthShell } from './AuthShell'

// Target of the email-link. Confirms the token on mount (public, token-bearing).
export function VerifyEmailConfirmPage() {
  const [params] = useSearchParams()
  const token = params.get('token') ?? ''
  const [state, setState] = useState<'verifying' | 'ok' | 'error'>(token ? 'verifying' : 'error')
  const [error, setError] = useState<string | null>(token ? null : 'This verification link is missing its token.')

  useEffect(() => {
    if (!token) return
    let alive = true
    authApi
      .confirmEmailVerification(token)
      .then(() => { if (alive) setState('ok') })
      .catch((err) => { if (alive) { setState('error'); setError(extractApiErrorMessage(err)) } })
    return () => { alive = false }
  }, [token])

  return (
    <AuthShell
      title="Verify your email"
      footer={<Link to="/login" className="text-brand-ink hover:underline">Continue to sign in</Link>}
    >
      {state === 'verifying' && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Verifying…</div>
      )}
      {state === 'ok' && (
        <Alert><AlertDescription>Your email is verified. You’re all set.</AlertDescription></Alert>
      )}
      {state === 'error' && (
        <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
      )}
    </AuthShell>
  )
}
