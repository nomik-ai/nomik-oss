import { useState, type FormEvent } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { Building2, Plus, Power } from 'lucide-react'
import { Button, Card, CardContent, EmptyState, Icon, Input, PageHeader, Skeleton, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useMyOrgs, usePromotableOrgs, useCreateOrg, usePromoteOrg, useLookupInvite, useAcceptInvite } from '../hooks/useOrganizations'
import type { Organization } from '../api/types'

// next-UX P5 (M4), frame 02 — the organizations home (account-level, top-level route). Lists the orgs
// you belong to + creates new ones. An org groups workspaces under one rollup parent; the detail page
// shows spend + crew across the org's workspaces.
export function OrgsHomePage() {
  const { data: orgs, isLoading, isError, refetch } = useMyOrgs()
  const { data: promotable } = usePromotableOrgs() // shares the ['orgs'] query — no extra fetch
  const createOrg = useCreateOrg()
  const [name, setName] = useState('')
  const activeCount = orgs?.length ?? 0
  const promotableCount = promotable?.length ?? 0
  const [searchParams] = useSearchParams()
  const inviteToken = searchParams.get('invite') ?? '' // a pending-invite accept link landed here

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const n = name.trim()
    if (!n) return
    createOrg.mutate(n, {
      onSuccess: (o) => { setName(''); toast.success('Organization created', { description: o.name }) },
      onError: (err) => toast.error('Could not create the organization', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8">
      <PageHeader
        icon={Building2}
        title="Organizations"
        description="Group your workspaces under one roof — one place to see spend and crew across every space."
      />

      {inviteToken && <InviteAcceptBanner token={inviteToken} />}

      <form onSubmit={submit} className="mt-6 flex gap-2 rounded-lg border border-border bg-card/40 p-4">
        <Input
          aria-label="Organization name"
          placeholder="Name your organization (e.g. Acme Inc.)"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={255}
        />
        <Button type="submit" disabled={!name.trim() || createOrg.isPending} className="shrink-0">
          <Icon icon={Plus} size="xs" className="mr-1" /> {createOrg.isPending ? 'Creating…' : 'Create'}
        </Button>
      </form>

      {isLoading ? (
        <div className="mt-8 grid gap-2 sm:grid-cols-2" aria-busy="true" aria-label="Loading organizations">
          {[0, 1].map((i) => <Skeleton key={i} variant="block" className="h-16 w-full" />)}
        </div>
      ) : isError ? (
        <StateBanner
          className="mt-6"
          tone="error"
          title="Couldn’t load organizations"
          body="Something went wrong fetching the orgs you belong to."
          action={{ label: 'Retry', onClick: () => { void refetch() } }}
        />
      ) : (
        <>
          {activeCount > 0 ? (
            <ul className="mt-8 grid gap-2 sm:grid-cols-2">
              {orgs!.map((o) => (
                <li key={o.id}>
                  <Link to={`/organizations/${o.id}`} className="block rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <Card className="transition-colors hover:bg-muted/30">
                      <CardContent className="flex items-center gap-3 p-4">
                        <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                          <Icon icon={Building2} size="sm" />
                        </span>
                        <p className="min-w-0 flex-1 truncate text-sm font-semibold">{o.name}</p>
                      </CardContent>
                    </Card>
                  </Link>
                </li>
              ))}
            </ul>
          ) : promotableCount === 0 ? (
            <EmptyState
              className="mt-6"
              icon={Building2}
              title="No organizations yet"
              description="Create your first above — an org groups your workspaces under one roof, with shared spend and crew."
            />
          ) : null}

          {promotableCount > 0 && <PromotableSection orgs={promotable!} />}
        </>
      )}
    </div>
  )
}

// The lazy-org tipping-point: each of these is a workspace that auto-formed a solo-org but isn't grouped
// yet. Turning one on makes it a real, managed org (keeping its spend history) — and names it on the way.
function PromotableSection({ orgs }: { orgs: Organization[] }) {
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold">Turn on an organization</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        These workspaces aren’t grouped yet. Turn one on to track spend and crew across it — then attach more workspaces to it.
      </p>
      <ul className="mt-3 grid gap-2">
        {orgs.map((o) => <TurnOnRow key={o.id} org={o} />)}
      </ul>
    </section>
  )
}

function TurnOnRow({ org }: { org: Organization }) {
  const navigate = useNavigate()
  const promote = usePromoteOrg()
  const [name, setName] = useState(org.name)
  const turnOn = () => {
    const n = name.trim()
    if (!n) return
    promote.mutate(
      { orgId: org.id, name: n !== org.name ? n : undefined },
      {
        onSuccess: (o) => { toast.success('Organization turned on', { description: o.name }); navigate(`/organizations/${o.id}`) },
        onError: (err) => toast.error('Could not turn it on', { description: extractApiErrorMessage(err) }),
      },
    )
  }
  return (
    <li>
      <form
        onSubmit={(e) => { e.preventDefault(); turnOn() }}
        className="flex items-center gap-2 rounded-lg border border-border bg-card/40 p-3"
      >
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Icon icon={Building2} size="sm" />
        </span>
        <Input aria-label="Organization name" value={name} onChange={(e) => setName(e.target.value)} maxLength={255} className="flex-1" />
        <Button type="submit" disabled={!name.trim() || promote.isPending} className="shrink-0">
          <Icon icon={Power} size="xs" className="mr-1" /> {promote.isPending ? 'Turning on…' : 'Turn on'}
        </Button>
      </form>
    </li>
  )
}

// A pending-invite accept link lands on /organizations?invite=<token> (no new App.tsx route): look the
// token up, then let the (now logged-in) invitee accept. The terminal states reuse the StateBanner vocab.
function InviteAcceptBanner({ token }: { token: string }) {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const { data: invite, isLoading, isError } = useLookupInvite(token)
  const accept = useAcceptInvite()
  const dismiss = () => { params.delete('invite'); setParams(params, { replace: true }) }

  if (isLoading) return <Skeleton variant="block" className="mt-6 h-20 w-full" />
  if (isError || !invite) {
    return <StateBanner className="mt-6" tone="error" title="This invitation isn’t valid" body="The link may be wrong, or the invitation was withdrawn." action={{ label: 'Dismiss', onClick: dismiss }} />
  }
  if (invite.accepted) {
    return <StateBanner className="mt-6" tone="success" title="Invitation already accepted" body={`You’re already part of ${invite.orgName}.`} action={{ label: 'Dismiss', onClick: dismiss }} />
  }
  if (invite.expired) {
    return <StateBanner className="mt-6" tone="warning" title="Invitation expired" body={`This invitation to ${invite.orgName} has expired — ask for a new one.`} action={{ label: 'Dismiss', onClick: dismiss }} />
  }
  const onAccept = () => accept.mutate(token, {
    onSuccess: ({ orgId }) => { toast.success('Invitation accepted', { description: invite.orgName }); navigate(`/organizations/${orgId}`) },
    onError: (err) => toast.error('Couldn’t accept the invitation', { description: extractApiErrorMessage(err) }),
  })
  return (
    <div className="mt-6 flex items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 p-4">
      <div className="min-w-0">
        <p className="text-sm font-semibold">You’ve been invited to {invite.orgName}</p>
        <p className="mt-0.5 text-sm text-muted-foreground">Join as <span className="capitalize">{invite.role}</span> · invited as {invite.email}</p>
      </div>
      <div className="flex shrink-0 gap-2">
        <Button variant="ghost" onClick={dismiss} disabled={accept.isPending}>Dismiss</Button>
        <Button onClick={onAccept} disabled={accept.isPending}>{accept.isPending ? 'Joining…' : 'Accept'}</Button>
      </div>
    </div>
  )
}
