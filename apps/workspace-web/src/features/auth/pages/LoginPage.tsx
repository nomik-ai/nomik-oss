import { useState, type FormEvent } from 'react'
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router'
import { Alert, AlertDescription, Button, Input, Label } from '@nomik/ui'
import { useAuthStore } from '../stores/authStore'
import { clearBounceTracking } from '../consoleBounce'
import { describeAuthError } from '../lib/authError'
import { AuthShell } from './AuthShell'

// Native sign-in — replaces the cross-app bounce to console-web. Email/password
// is core; SSO buttons are a cloud-edition (ee/) add-on.
export function LoginPage() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const login = useAuthStore((s) => s.login)
  const navigate = useNavigate()
  const location = useLocation()
  const [params] = useSearchParams()

  // Return target: ProtectedRoute passes location.state.from; the refresh-fail
  // redirect passes ?from. Never loop back to /login itself.
  const fromState = (location.state as { from?: string } | null)?.from
  const from = fromState || params.get('from') || '/'
  const target = from.startsWith('/login') ? '/' : from

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      await login({ email: email.trim(), password })
      clearBounceTracking()
      navigate(target, { replace: true })
    } catch (err) {
      setError(describeAuthError(err).message)
    } finally {
      setBusy(false)
    }
  }

  // An authed user has no business on /login — bounce into the app.
  if (isAuthenticated) return <Navigate to={target} replace />

  return (
    <AuthShell
      title="Welcome back"
      description="Sign in to your Nomik workspace."
      footer={
        <>
          New to Nomik?{' '}
          <Link to="/register" className="text-brand-ink hover:underline">Create an account</Link>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        {error && (
          <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="email">Email</Label>
          <Input id="email" type="email" autoComplete="email" required value={email}
            onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="password">Password</Label>
            <Link to="/forgot-password" className="text-xs text-muted-foreground hover:text-foreground hover:underline">
              Forgot?
            </Link>
          </div>
          <Input id="password" type="password" autoComplete="current-password" required value={password}
            onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" />
        </div>
        <Button type="submit" className="w-full" disabled={busy || !email || !password}>
          {busy ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    </AuthShell>
  )
}
