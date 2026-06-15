import { useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Alert, AlertDescription, Button, Input, Label } from '@nomik/ui'
import { authApi } from '../api/authApi'
import { passwordIssue, PASSWORD_REQUIREMENT } from '../lib/passwordPolicy'
import { describeAuthError, type AuthErrorView } from '../lib/authError'
import { AuthShell } from './AuthShell'

export function PasswordResetConfirmPage() {
  const [params] = useSearchParams()
  const token = params.get('token') ?? ''
  const [password, setPassword] = useState('')
  const [done, setDone] = useState(false)
  const [error, setError] = useState<AuthErrorView | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    // Mirror accounts-api's policy client-side so a weak password gives instant,
    // specific feedback instead of a generic 422 round-trip.
    const issue = passwordIssue(password)
    if (issue) { setError({ kind: 'invalid', message: issue }); return }
    setError(null)
    setBusy(true)
    try {
      await authApi.confirmPasswordReset(token, password)
      setDone(true)
    } catch (err) {
      setError(describeAuthError(err))
    } finally {
      setBusy(false)
    }
  }

  // No token, or the link is spent — same dead end, same recovery: a fresh link.
  const linkDead = !token || error?.kind === 'expired'
  if (linkDead) {
    return (
      <AuthShell
        title="Reset link invalid"
        footer={<Link to="/login" className="text-brand-ink hover:underline">Back to sign in</Link>}
      >
        <div className="space-y-4">
          <Alert variant="destructive">
            <AlertDescription>
              {error?.message ?? 'This password-reset link is missing its token. Request a fresh one.'}
            </AlertDescription>
          </Alert>
          <Button asChild className="w-full">
            <Link to="/forgot-password">Request a new link</Link>
          </Button>
        </div>
      </AuthShell>
    )
  }

  return (
    <AuthShell
      title="Set a new password"
      footer={<Link to="/login" className="text-brand-ink hover:underline">Back to sign in</Link>}
    >
      {done ? (
        <Alert>
          <AlertDescription>
            Your password is updated. <Link to="/login" className="text-brand-ink hover:underline">Sign in</Link> with it.
          </AlertDescription>
        </Alert>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {error && <Alert variant="destructive"><AlertDescription>{error.message}</AlertDescription></Alert>}
          <div className="space-y-1.5">
            <Label htmlFor="password">New password</Label>
            <Input id="password" type="password" autoComplete="new-password" required value={password}
              onChange={(e) => setPassword(e.target.value)} placeholder="New password" />
            <p className="text-xs text-muted-foreground">{PASSWORD_REQUIREMENT}</p>
          </div>
          <Button type="submit" className="w-full" disabled={busy || !password}>
            {busy ? 'Updating…' : 'Update password'}
          </Button>
        </form>
      )}
    </AuthShell>
  )
}
