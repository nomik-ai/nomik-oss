import { useState, lazy, Suspense, type FormEvent } from 'react'
import { useParams, useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Building2, Users, Plus, Pencil, X, Check, Trash2, UserPlus, DollarSign, Bot, type LucideIcon } from 'lucide-react'
import { Badge, Button, Card, CardContent, EmptyState, Icon, Input, PageHeader, SimpleSelect, Skeleton, StateBanner } from '@nomik/ui'
import { workspaceApi } from '@/features/workspaces/api/workspaceApi'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useOrg, useOrgCost, useOrgFleet, useOrgMembers, useAttachWorkspace, useRenameOrg, useRemoveMember, useDetachWorkspace, useDeleteOrg, useSetMemberRole, useInviteMember } from '../hooks/useOrganizations'
// Cloud-only org plan/upgrade UI. Gated by the STATIC import.meta.env.VITE_EDITION
// comparison (Vite replaces it with a literal at build) so the org-billing chain —
// the billing/checkout + billing/portal endpoints — tree-shakes OUT of the OSS bundle.
const OrgBillingSection = import.meta.env.VITE_EDITION !== 'oss'
  ? lazy(() => import('@/ee/billing/components/OrgBillingSection').then((m) => ({ default: m.OrgBillingSection })))
  : null
import type { OrgRole } from '../api/types'
import { formatCents, withShare } from '../lib/orgCost'
import { useFormatters } from '@/shared/intl'

const ROLE_OPTIONS = [
  { value: 'owner', label: 'Owner' },
  { value: 'admin', label: 'Admin' },
  { value: 'member', label: 'Member' },
]

// next-UX P5 (M4), frame 02 — the org-home detail: the rollup view. COST BY WORKSPACE across the org
// (the headline metric, read via the membership-gated SECDEF fn) + the members. The tipping-point —
// attach a workspace you own — turns an empty named org into a real rollup. Membership-scoped:
// the server returns 404 / empty for a non-member.
export function OrgDetailPage() {
  const { orgId = '' } = useParams()
  const locale = useFormatters().ctx.locale
  const { data: org, isLoading, isError, refetch } = useOrg(orgId)
  const { data: cost } = useOrgCost(orgId)
  const { data: fleet } = useOrgFleet(orgId)
  const { data: members } = useOrgMembers(orgId)

  // The picker source: workspaces you can attach = your non-personal spaces not already in this org.
  // (Ownership is the server's call — a non-owned pick 403s with a toast.)
  const { data: myWorkspaces } = useQuery({
    queryKey: ['my-workspaces'] as const,
    queryFn: () => workspaceApi.getWorkspaces({ page: 1, limit: 100 }).then((r) => r.workspaces),
  })
  const navigate = useNavigate()
  const attach = useAttachWorkspace(orgId)
  const rename = useRenameOrg(orgId)
  const remove = useRemoveMember(orgId)
  const detach = useDetachWorkspace(orgId)
  const del = useDeleteOrg(orgId)
  const setRole = useSetMemberRole(orgId)
  const invite = useInviteMember(orgId)
  const [pick, setPick] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<OrgRole>('member')
  const [pendingLink, setPendingLink] = useState<string | null>(null)

  // Owner/admin-only affordances (rename, remove/detach). The server is the authority; this only hides UI.
  const canManage = org?.myRole === 'owner' || org?.myRole === 'admin'
  const isOwner = org?.myRole === 'owner' // deleting the org is owner-only

  const bars = withShare(cost?.workspaces ?? [], cost?.total.costUsdCents ?? 0)
  const inOrg = new Set((cost?.workspaces ?? []).map((w) => w.workspaceId))
  const attachable = (myWorkspaces ?? []).filter((w) => w.kind !== 'personal' && !inOrg.has(w.id))

  const submitAttach = () => {
    if (!pick) return
    attach.mutate(pick, {
      onSuccess: () => { setPick(''); toast.success('Workspace added to the organization') },
      onError: (err) => toast.error('Couldn’t add the workspace', { description: extractApiErrorMessage(err) }),
    })
  }

  const submitRename = () => {
    const n = draftName.trim()
    if (!n || n === org?.name) { setRenaming(false); return }
    rename.mutate(n, {
      onSuccess: () => { setRenaming(false); toast.success('Organization renamed') },
      onError: (err) => toast.error('Couldn’t rename', { description: extractApiErrorMessage(err) }),
    })
  }

  const removeMember = (principalId: string, label: string) => {
    remove.mutate(principalId, {
      onSuccess: () => toast.success(`Removed ${label}`),
      onError: (err) => toast.error('Couldn’t remove member', { description: extractApiErrorMessage(err) }),
    })
  }

  const changeRole = (principalId: string, role: OrgRole, label: string) => {
    setRole.mutate({ principalId, role }, {
      onSuccess: () => toast.success(`${label} is now ${role}`),
      onError: (err) => toast.error('Couldn’t change the role', { description: extractApiErrorMessage(err) }),
    })
  }

  const submitInvite = (e: FormEvent) => {
    e.preventDefault()
    const email = inviteEmail.trim()
    if (!email) return
    setPendingLink(null)
    invite.mutate({ email, role: inviteRole }, {
      onSuccess: (r) => {
        setInviteEmail('')
        if (r.status === 'added') {
          toast.success('Member added', { description: `${email} joined the organization` })
        } else {
          // Not a user yet → a pending invite link they accept after signing up.
          setPendingLink(`${window.location.origin}/organizations?invite=${encodeURIComponent(r.token)}`)
          toast.success('Invite created', { description: 'Share the link below — they’ll join after signing up.' })
        }
      },
      onError: (err) => toast.error('Couldn’t invite', { description: extractApiErrorMessage(err) }),
    })
  }

  const detachWorkspace = (workspaceId: string, label: string) => {
    detach.mutate(workspaceId, {
      onSuccess: () => toast.success(`Removed ${label} from the organization`),
      onError: (err) => toast.error('Couldn’t detach the workspace', { description: extractApiErrorMessage(err) }),
    })
  }

  const submitDelete = () => {
    del.mutate(undefined, {
      onSuccess: () => { toast.success('Organization deleted'); navigate('/organizations') },
      onError: (err) => { setConfirmDelete(false); toast.error('Couldn’t delete the organization', { description: extractApiErrorMessage(err) }) },
    })
  }

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8">
      {isLoading ? (
        <div className="space-y-4" aria-busy="true" aria-label="Loading organization">
          <Skeleton variant="text" width="w-48" />
          <Skeleton variant="block" className="h-28 w-full" />
          <Skeleton variant="block" className="h-28 w-full" />
        </div>
      ) : isError || !org ? (
        <StateBanner
          tone="error"
          title="This organization couldn’t be loaded"
          body="It may not exist, or you may not be a member."
          action={{ label: 'Retry', onClick: () => { void refetch() } }}
        />
      ) : (
        <div className="space-y-6">
          {renaming ? (
            <div className="flex items-center gap-2">
              <Input
                aria-label="Organization name"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') submitRename(); if (e.key === 'Escape') setRenaming(false) }}
                maxLength={255}
                autoFocus
              />
              <Button onClick={submitRename} disabled={rename.isPending} className="shrink-0">
                <Icon icon={Check} size="xs" className="mr-1" /> Save
              </Button>
              <Button variant="ghost" onClick={() => setRenaming(false)} className="shrink-0">Cancel</Button>
            </div>
          ) : (
            <div className="flex items-start justify-between gap-2">
              <PageHeader icon={Building2} title={org.name} description="Spend and crew across every workspace in this organization." />
              {canManage && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => { setDraftName(org.name); setRenaming(true) }}
                  aria-label="Rename organization"
                  className="shrink-0"
                >
                  <Icon icon={Pencil} size="xs" />
                </Button>
              )}
            </div>
          )}

          {/* Org-home KPI hero (frame 02 f4/f5) — the command-center tiles across every space in the org.
              All read off the rollups already fetched above; no extra round-trip. */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <OrgKpi icon={DollarSign} label="Cost · all spaces" value={formatCents(cost?.total.costUsdCents ?? 0, locale)} />
            <OrgKpi icon={Bot} label="Agents active" value={`${fleet?.total.activeCount ?? 0}/${fleet?.total.agentCount ?? 0}`} />
            <OrgKpi icon={Building2} label="Spaces" value={String(cost?.workspaces.length ?? 0)} />
            <OrgKpi icon={Users} label="Members" value={String(members?.length ?? 0)} />
          </div>

          {/* The tipping-point: pull one of your workspaces under this org (owner/admin only — the picker
              hides personal homes + spaces already here; the server has the final say on ownership). */}
          {attachable.length > 0 && (
            <div className="flex gap-2 rounded-lg border border-border bg-card/40 p-3">
              <SimpleSelect
                aria-label="Workspace to add"
                value={pick}
                onValueChange={setPick}
                options={attachable.map((w) => ({ value: w.id, label: w.name }))}
                placeholder="Add a workspace you own…"
                className="h-9 flex-1"
              />
              <Button onClick={submitAttach} disabled={!pick || attach.isPending} className="shrink-0">
                <Icon icon={Plus} size="xs" className="mr-1" /> {attach.isPending ? 'Adding…' : 'Add'}
              </Button>
            </div>
          )}

          <section>
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Cost by workspace</h2>
              <span className="text-sm font-semibold tabular-nums">{formatCents(cost?.total.costUsdCents ?? 0, locale)}</span>
            </div>
            {bars.length === 0 ? (
              <EmptyState variant="bare" icon={Building2} title="No workspaces yet" description="Add a workspace you own above to start the rollup." />
            ) : (
              <Card>
                <CardContent className="p-0">
                  <ul className="divide-y divide-border">
                    {bars.map((w) => (
                      <li key={w.workspaceId} className="relative px-4 py-3">
                        <div className="absolute inset-y-0 left-0 bg-primary/5" style={{ width: `${Math.round(w.pct * 100)}%` }} aria-hidden />
                        <div className="relative flex items-center justify-between gap-3">
                          <p className="min-w-0 flex-1 truncate text-sm font-medium">{w.workspaceName}</p>
                          <p className="shrink-0 text-sm font-semibold tabular-nums">{formatCents(w.costUsdCents, locale)}</p>
                          {canManage && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => detachWorkspace(w.workspaceId, w.workspaceName)}
                              disabled={detach.isPending}
                              aria-label={`Remove ${w.workspaceName} from the organization`}
                              className="shrink-0 text-muted-foreground hover:text-destructive"
                            >
                              <Icon icon={X} size="xs" />
                            </Button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}
          </section>

          <section>
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Agents by workspace</h2>
              <span className="text-sm font-semibold tabular-nums">
                {fleet?.total.activeCount ?? 0}/{fleet?.total.agentCount ?? 0} active
              </span>
            </div>
            {(fleet?.workspaces.length ?? 0) === 0 ? (
              <EmptyState variant="bare" icon={Users} title="No agents yet" description="Agents in this org’s workspaces will show up here." />
            ) : (
              <Card>
                <CardContent className="p-0">
                  <ul className="divide-y divide-border">
                    {fleet!.workspaces.map((w) => (
                      <li key={w.workspaceId} className="flex items-center justify-between gap-3 px-4 py-3">
                        <p className="min-w-0 flex-1 truncate text-sm font-medium">{w.workspaceName}</p>
                        <p className="shrink-0 text-code-xs text-muted-foreground tabular-nums">
                          {w.activeCount}/{w.agentCount} active
                        </p>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}
          </section>

          <section>
            <h2 className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Members{members?.length ? ` · ${members.length}` : ''}
            </h2>
            {/* Grow the org: invite an existing user by email (owner/admin only; the server resolves the
                account, or 404s with a "sign up first" message that surfaces as the error toast). */}
            {canManage && (
              <form onSubmit={submitInvite} className="mb-2 flex gap-2 rounded-lg border border-border bg-card/40 p-3">
                <Input
                  type="email"
                  aria-label="Invite a member by email"
                  placeholder="teammate@company.com"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  className="flex-1"
                />
                <SimpleSelect
                  aria-label="Role for the invited member"
                  value={inviteRole}
                  onValueChange={(r) => setInviteRole(r as OrgRole)}
                  options={ROLE_OPTIONS}
                  className="h-9 w-[7rem] shrink-0"
                />
                <Button type="submit" disabled={!inviteEmail.trim() || invite.isPending} className="shrink-0">
                  <Icon icon={UserPlus} size="xs" className="mr-1" /> {invite.isPending ? 'Inviting…' : 'Invite'}
                </Button>
              </form>
            )}
            {/* A not-yet-user got a pending invite → surface the shareable accept link. */}
            {canManage && pendingLink && (
              <div className="mb-2 flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
                <Input
                  readOnly
                  aria-label="Invite link"
                  value={pendingLink}
                  className="flex-1 text-code-xs"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  onClick={() => { void navigator.clipboard?.writeText(pendingLink); toast.success('Link copied') }}
                >
                  Copy
                </Button>
              </div>
            )}
            <Card>
              <CardContent className="p-0">
                <ul className="divide-y divide-border">
                  {(members ?? []).map((m) => (
                    <li key={m.principalId} className="flex items-center gap-3 px-4 py-3">
                      <span className="flex h-8 w-8 items-center justify-center rounded-full bg-muted text-muted-foreground"><Icon icon={Users} size="sm" /></span>
                      <p className="min-w-0 flex-1 truncate text-sm font-medium">{m.displayName ?? `${m.principalId.slice(0, 8)}…`}</p>
                      {canManage ? (
                        <SimpleSelect
                          aria-label={`Role for ${m.displayName ?? 'member'}`}
                          value={m.role}
                          onValueChange={(role) => changeRole(m.principalId, role as OrgRole, m.displayName ?? 'member')}
                          options={ROLE_OPTIONS}
                          className="h-7 w-[7rem] shrink-0"
                        />
                      ) : (
                        <Badge variant="outline" className="shrink-0 capitalize">{m.role}</Badge>
                      )}
                      {canManage && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => removeMember(m.principalId, m.displayName ?? 'member')}
                          disabled={remove.isPending}
                          aria-label={`Remove ${m.displayName ?? 'member'}`}
                          className="shrink-0 text-muted-foreground hover:text-destructive"
                        >
                          <Icon icon={X} size="xs" />
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </section>

          {OrgBillingSection && (
            <Suspense fallback={<Skeleton variant="block" className="h-20 w-full" />}>
              <OrgBillingSection orgId={orgId} />
            </Suspense>
          )}

          {/* Danger zone — deleting an org is owner-only + destructive (ungroups its workspaces, removes
              every member). Two-step inline confirm; no extra dialog dependency. */}
          {isOwner && (
            <section className="rounded-lg border border-destructive/30 p-4">
              <h2 className="mb-1 text-label-xs font-semibold uppercase tracking-wider text-destructive">Danger zone</h2>
              <p className="mb-3 text-sm text-muted-foreground">
                Deleting <span className="font-medium text-foreground">{org.name}</span> removes every member and ungroups its workspaces. The workspaces themselves are not deleted.
              </p>
              {confirmDelete ? (
                <div className="flex items-center gap-2">
                  <Button variant="destructive" size="sm" onClick={submitDelete} disabled={del.isPending}>
                    <Icon icon={Trash2} size="xs" className="mr-1" /> {del.isPending ? 'Deleting…' : 'Confirm delete'}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>Cancel</Button>
                </div>
              ) : (
                <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setConfirmDelete(true)}>
                  <Icon icon={Trash2} size="xs" className="mr-1" /> Delete organization
                </Button>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  )
}

// One org-home KPI tile — a rollup metric across every workspace in the org (frame 02).
function OrgKpi({ icon, label, value }: { icon: LucideIcon; label: string; value: string }) {
  return (
    <Card>
      <CardContent className="p-3">
        <div className="flex items-center gap-1.5 text-label-xs uppercase tracking-wider text-muted-foreground">
          <Icon icon={icon} size="xs" /> {label}
        </div>
        <p className="mt-1 text-lg font-semibold tabular-nums">{value}</p>
      </CardContent>
    </Card>
  )
}

// OrgBillingSection moved to @/ee/billing/components/OrgBillingSection (Cloud-only),
// lazy-loaded above behind the VITE_EDITION gate so it strips from the OSS bundle.
