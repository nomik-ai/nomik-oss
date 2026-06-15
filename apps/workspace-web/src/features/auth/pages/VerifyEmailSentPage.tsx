import { useState } from 'react'
import { Link } from 'react-router'
import { Alert, AlertDescription, Button } from '@nomik/ui'
import { authApi } from '../api/authApi'
import { AuthShell } from './AuthShell'

// Shown when a verification email has been sent. Lets the operator re-send.
export function VerifyEmailSentPage() {
  const [resent, setResent] = useState(false)
  const [busy, setBusy] = useState(false)

  const resend = async () => {
    setBusy(true)
    try { await authApi.requestEmailVerification() } catch { /* ignore */ }
    setResent(true)
    setBusy(false)
  }

  return (
    <AuthShell
      title="Check your email"
      description="We sent you a link to verify your address."
      footer={<Link to="/login" className="text-brand-ink hover:underline">Back to sign in</Link>}
    >
      {resent && <Alert className="mb-3"><AlertDescription>Verification email re-sent.</AlertDescription></Alert>}
      <Button variant="outline" className="w-full" onClick={resend} disabled={busy}>
        {busy ? 'Sending…' : 'Resend verification email'}
      </Button>
    </AuthShell>
  )
}
