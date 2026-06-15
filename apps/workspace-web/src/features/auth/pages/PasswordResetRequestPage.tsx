import { useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { Alert, AlertDescription, Button, Input, Label } from '@nomik/ui'
import { authApi } from '../api/authApi'
import { AuthShell } from './AuthShell'

export function PasswordResetRequestPage() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    // Anti-enumeration: the endpoint always 200s, so we always show the same
    // confirmation regardless of whether the email exists.
    try { await authApi.requestPasswordReset(email.trim()) } catch { /* swallow */ }
    setSent(true)
    setBusy(false)
  }

  return (
    <AuthShell
      title="Reset your password"
      description={sent ? undefined : 'We’ll email you a link to set a new one.'}
      footer={<Link to="/login" className="text-brand-ink hover:underline">Back to sign in</Link>}
    >
      {sent ? (
        <Alert>
          <AlertDescription>
            If an account exists for <span className="font-medium">{email}</span>, a reset link is on its way.
            Check your inbox.
          </AlertDescription>
        </Alert>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="email">Email</Label>
            <Input id="email" type="email" autoComplete="email" required value={email}
              onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
          </div>
          <Button type="submit" className="w-full" disabled={busy || !email}>
            {busy ? 'Sending…' : 'Send reset link'}
          </Button>
        </form>
      )}
    </AuthShell>
  )
}
