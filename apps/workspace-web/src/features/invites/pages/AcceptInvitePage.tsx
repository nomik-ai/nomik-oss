// 🟦 PRESENTATION — NEXT-3 Surface 4: AcceptInvitePage.
//
// Public landing page for `${APP_URL}/invites/:token` — the link sent in the
// invite-token email. Three states, in order:
//
//   1. Loading           — fetching the invite via GET /v1/invites/:token
//   2. Invalid           — token not found / expired / already accepted
//   3a. Signed-in match  — caller's email matches; one-click "Accept" button
//   3b. Signed-in mismatch — caller's email ≠ invite email; offer "switch account"
//   3c. Signed-out       — show inline signup form (email pre-filled + locked)
//                          On submit: register via accounts-api → store tokens
//                          → call accept → redirect to /workspaces/:wsId
//
// Per PRODUCT-USER-JOURNEYS.md §invite-new-collaborator + PRODUCT-ONBOARDING.md
// (a brand-new invitee gets a single page that owns "sign up" + "join workspace"
// in one flow — no scattered email-verify + workspace-pick dance for someone
// who's only here because someone invited them).

import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { inviteApi, type InviteLookup } from '../api/inviteApi'
import { useAuthStore } from '@/features/auth/stores/authStore'
import {
  Alert, AlertDescription,
  Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage,
  Input, NomikWordmarkArtwork, LoadingState,
} from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'

// Signup form matches RegistrationPage's password rules exactly so the user
// hits the same backend acceptance criteria.
const signupSchema = z.object({
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Must contain an uppercase letter')
    .regex(/[a-z]/, 'Must contain a lowercase letter')
    .regex(/\d/, 'Must contain a number')
    .regex(/[!@#$%^&*]/, 'Must contain a special character (!@#$%^&*)'),
  display_name: z.string().min(2, 'At least 2 characters').max(50, 'Less than 50'),
})
type SignupFormData = z.infer<typeof signupSchema>

export function AcceptInvitePage() {
  const { token = '' } = useParams<{ token: string }>()
  const navigate = useNavigate()
  const authedUser = useAuthStore((s) => s.user)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const register = useAuthStore((s) => s.register)
  const login = useAuthStore((s) => s.login)
  const logout = useAuthStore((s) => s.logout)

  const [invite, setInvite] = useState<InviteLookup | null>(null)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [accepting, setAccepting] = useState(false)
  const [acceptError, setAcceptError] = useState<string | null>(null)

  useEffect(() => {
    if (!token || token.length < 16) {
      setLookupError('Invalid invitation link.')
      return
    }
    let cancelled = false
    inviteApi
      .lookup(token)
      .then((info) => { if (!cancelled) setInvite(info) })
      .catch((err) => { if (!cancelled) setLookupError(extractApiErrorMessage(err)) })
    return () => { cancelled = true }
  }, [token])

  const signupForm = useForm<SignupFormData>({
    resolver: zodResolver(signupSchema),
    defaultValues: { password: '', display_name: '' },
  })

  // Caller-email vs invite-email comparison (case-insensitive, defensive).
  const emailMatch = useMemo(() => {
    if (!authedUser || !invite) return false
    return authedUser.email.toLowerCase() === invite.email.toLowerCase()
  }, [authedUser, invite])

  // Hoisted above the early returns so the React-hooks order stays
  // unconditional. Reads invite.expiresAt safely via optional chaining; the
  // computed value is only used in the success branch.
  const expiresIn = useMemo(() => {
    if (!invite?.expiresAt) return ''
    const ms = new Date(invite.expiresAt).getTime() - Date.now()
    const days = Math.round(ms / (1000 * 60 * 60 * 24))
    return days <= 1 ? 'less than a day' : `${days} days`
  }, [invite?.expiresAt])

  // 1. Loading
  if (!invite && !lookupError) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-4">
        <LoadingState label="Checking invitation…" block />
      </div>
    )
  }

  // 2. Invalid (not found / expired / accepted / lookup error)
  if (lookupError || !invite || invite.expired || invite.accepted) {
    const title = lookupError
      ? 'Invitation not found'
      : invite?.accepted
      ? 'Invitation already accepted'
      : invite?.expired
      ? 'Invitation expired'
      : 'Invitation not found'
    const body = lookupError
      ? lookupError
      : invite?.accepted
      ? 'This invitation has already been accepted. Sign in to access the workspace.'
      : invite?.expired
      ? 'This invitation has expired. Ask the workspace admin to send a new one.'
      : 'This invitation link is invalid.'
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>{title}</CardTitle>
            <CardDescription>{body}</CardDescription>
          </CardHeader>
          <CardContent>
            <Link to="/login">
              <Button variant="default" className="w-full">Go to sign in</Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    )
  }

  // From here `invite` is the valid, unexpired, unaccepted invitation.

  // Email-mismatch CTA: the caller is signed in as the WRONG account. A plain
  // link to /login is a no-op (LoginPage bounces an already-authed user right
  // back here). So sign out and STAY on the invite — the logged-out view then
  // renders the correct path for the invited email: a signup form for a brand-
  // new address, or its "Sign in instead" link for one that already has an
  // account. (Routing straight to /login would be wrong for a new invitee, who
  // must sign UP, not in.)
  const onSwitchAccount = async () => {
    try {
      await logout()
    } catch {
      // Server logout may fail transiently; local session state is still
      // cleared, so the page re-renders into the signed-out invite view.
    }
  }

  const onAcceptExisting = async () => {
    try {
      setAccepting(true)
      setAcceptError(null)
      const result = await inviteApi.accept(token)
      navigate(`/workspaces/${result.workspaceId}`, { replace: true })
    } catch (err) {
      setAccepting(false)
      setAcceptError(extractApiErrorMessage(err))
    }
  }

  const onSignupAndAccept = async (data: SignupFormData) => {
    try {
      setAcceptError(null)
      // Register pre-fills email from the invite (locked input).
      await register({ email: invite.email, password: data.password, display_name: data.display_name })
      // Sometimes register signs the user in (sets cookies + isAuthenticated);
      // sometimes (email-verify-required flow) it returns just the user. Defensive
      // re-login if the cookie session wasn't established.
      if (!useAuthStore.getState().isAuthenticated) {
        await login({ email: invite.email, password: data.password })
      }
      const result = await inviteApi.accept(token)
      navigate(`/workspaces/${result.workspaceId}`, { replace: true })
    } catch (err) {
      setAcceptError(extractApiErrorMessage(err))
    }
  }

  return (
    <div className="flex flex-col gap-6 min-h-screen items-center justify-center bg-background p-4">
      {/* T5 brand lockup — the invite-accept page is a new-member moment, so
          the brand reads first and the invite card sits below. */}
      <NomikWordmarkArtwork size={32} />
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Join {invite.workspaceName}</CardTitle>
          <CardDescription>
            You've been invited as <strong>{invite.role}</strong>. Link expires in {expiresIn}.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {acceptError && (
            <Alert variant="destructive">
              <AlertDescription>{acceptError}</AlertDescription>
            </Alert>
          )}

          {/* 3a — signed-in, email matches: one-click accept */}
          {isAuthenticated && emailMatch && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                Signed in as <strong>{authedUser?.email}</strong>.
              </p>
              <Button variant="brand-glow" className="w-full" onClick={onAcceptExisting} disabled={accepting}>
                {accepting ? 'Joining…' : `Accept and join ${invite.workspaceName}`}
              </Button>
            </div>
          )}

          {/* 3b — signed-in, email mismatch: ask to sign out */}
          {isAuthenticated && !emailMatch && (
            <div className="space-y-3">
              <Alert>
                <AlertDescription>
                  This invitation is for <strong>{invite.email}</strong>, but you're signed in as{' '}
                  <strong>{authedUser?.email}</strong>. Sign out and use the correct account.
                </AlertDescription>
              </Alert>
              <Button variant="default" className="w-full" onClick={onSwitchAccount}>
                Sign out to continue as {invite.email}
              </Button>
            </div>
          )}

          {/* 3c — signed-out: inline signup form (email pre-filled, locked) */}
          {!isAuthenticated && (
            <Form {...signupForm}>
              <form onSubmit={signupForm.handleSubmit(onSignupAndAccept)} className="space-y-3">
                <FormItem>
                  <FormLabel>Email</FormLabel>
                  <FormControl>
                    <Input type="email" value={invite.email} disabled readOnly />
                  </FormControl>
                  <FormDescription>This invitation is locked to the email above.</FormDescription>
                </FormItem>
                <FormField
                  control={signupForm.control}
                  name="display_name"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Your name</FormLabel>
                      <FormControl><Input type="text" autoComplete="name" {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={signupForm.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Password</FormLabel>
                      <FormControl><Input type="password" autoComplete="new-password" {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button type="submit" variant="default" className="w-full" disabled={signupForm.formState.isSubmitting}>
                  {signupForm.formState.isSubmitting
                    ? 'Creating account…'
                    : `Sign up and join ${invite.workspaceName}`}
                </Button>
                <p className="text-xs text-center text-muted-foreground">
                  Already have an account?{' '}
                  <Link to={`/login?next=${encodeURIComponent(`/invites/${token}`)}`} className="text-primary underline">
                    Sign in instead
                  </Link>
                </p>
              </form>
            </Form>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
