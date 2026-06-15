import { useState, type FormEvent } from 'react'
import { Link, Navigate, useNavigate } from 'react-router'
import { Alert, AlertDescription, Button, Input, Label } from '@nomik/ui'
import { useAuthStore } from '../stores/authStore'
import { workspaceApi } from '@/features/workspaces/api/workspaceApi'
import { passwordIssue, PASSWORD_REQUIREMENT } from '../lib/passwordPolicy'
import { describeAuthError } from '../lib/authError'
import { AuthShell } from './AuthShell'

export function RegistrationPage() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const register = useAuthStore((s) => s.register)
  const navigate = useNavigate()

  const [displayName, setDisplayName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const pwIssue = passwordIssue(password)
    if (pwIssue) { setError(pwIssue); return }
    setError(null)
    setBusy(true)
    try {
      await register({ email: email.trim(), password, display_name: displayName.trim() })
      // Auto-logged-in (cookies set). next-UX frame 40: drop a new user straight into their
      // private space (auto-provisioned, no setup) — the team-create wizard is opt-in from the
      // workspace switcher. The ensure is idempotent + server-backstopped. If the bootstrap fails
      // (e.g. broker unconfigured), fall back to the onboarding wizard rather than stranding them.
      try {
        const personal = await workspaceApi.ensurePersonal()
        navigate(`/workspaces/${personal.id}`, { replace: true })
      } catch {
        navigate('/onboarding', { replace: true })
      }
    } catch (err) {
      setError(describeAuthError(err).message)
    } finally {
      setBusy(false)
    }
  }

  if (isAuthenticated) return <Navigate to="/" replace />

  return (
    <AuthShell
      title="Create your account"
      description="Spin up your first Nomik workspace in a minute."
      footer={
        <>
          Already have an account?{' '}
          <Link to="/login" className="text-brand-ink hover:underline">Sign in</Link>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        {error && (
          <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="name">Your name</Label>
          <Input id="name" autoComplete="name" required value={displayName}
            onChange={(e) => setDisplayName(e.target.value)} placeholder="Ada Lovelace" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="email">Email</Label>
          <Input id="email" type="email" autoComplete="email" required value={email}
            onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="password">Password</Label>
          <Input id="password" type="password" autoComplete="new-password" required value={password}
            onChange={(e) => setPassword(e.target.value)} placeholder="Password" />
          <p className="text-xs text-muted-foreground">{PASSWORD_REQUIREMENT}</p>
        </div>
        <Button type="submit" className="w-full" disabled={busy || !email || !password || !displayName}>
          {busy ? 'Creating account…' : 'Create account'}
        </Button>
      </form>
    </AuthShell>
  )
}
