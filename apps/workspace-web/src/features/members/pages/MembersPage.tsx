import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { toast } from 'sonner'
import { Clock, Copy, Mail, RefreshCw, Trash2, UserPlus, Users } from 'lucide-react'
import { isApiError } from '@/shared/api/client'
import {
  Icon, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, cn,
  Form, FormControl, FormField, FormItem, FormMessage,
  Input, LoadingState, PageHeader, SimpleSelect, StateBanner,
} from '@nomik/ui'
import { Avatar } from '@nomik/ui/patterns'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import {
  useAddMember,
  useMembersQuery,
  useRemoveMember,
  useResendInvite,
  useRevokeInvite,
  useSetMemberRole,
  useWorkspaceInvites,
} from '../hooks/useMembers'
import type { PendingInvite } from '../api/membersClient'
import { assignableRolesFor, can, canActOn, isLastOwner } from '../can'
import { useDetailParam } from '@/shared/resource-view'
import { WorkspaceMemberPeek } from '../components/WorkspaceMemberPeek'
import type { WorkspaceMember, WorkspaceRole } from '../types'

// Role chip — shows the member's CURRENT role + lets them change it inline.
// Follows the canonical "active state" recipe from the design-preview's
// `.topbar button.on` rule (Pattern B in ATELIER-DESIGN-SYSTEM.md §7):
// transparent border, signature-tint bg, full lime text, bold.
const SELECT_CLS = cn(
  'h-8 px-2.5 text-xs capitalize rounded-md border border-transparent transition-colors',
  'nav-pill-active',
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-signature/40',
  'disabled:cursor-not-allowed disabled:opacity-50',
)
const CONFIRM_WINDOW_MS = 4000
const ROLE_ORDER: Record<WorkspaceRole, number> = { owner: 0, admin: 1, member: 2 }
const RTF = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

interface MemberRow extends WorkspaceMember {
  isSelf: boolean
}

// Mutation errors are surfaced by the global toast handler in main.tsx.
// Query errors stay inline (the page is rendered solely to read them).
const addMemberSchema = z.object({
  email: z.string().trim().min(1, 'Email is required').email('Enter a valid email'),
  role: z.enum(['owner', 'admin', 'member']),
})
type AddMemberValues = z.infer<typeof addMemberSchema>

const joinedLabel = (iso: string): string => {
  const diffSec = Math.round((new Date(iso).getTime() - Date.now()) / 1000)
  const abs = Math.abs(diffSec)
  if (abs < 60) return RTF.format(diffSec, 'second')
  if (abs < 3600) return RTF.format(Math.round(diffSec / 60), 'minute')
  if (abs < 86_400) return RTF.format(Math.round(diffSec / 3600), 'hour')
  if (abs < 2_592_000) return RTF.format(Math.round(diffSec / 86_400), 'day')
  if (abs < 31_536_000) return RTF.format(Math.round(diffSec / 2_592_000), 'month')
  return RTF.format(Math.round(diffSec / 31_536_000), 'year')
}

const displayOf = (m: WorkspaceMember) => (m.displayName || m.email || '').toLowerCase()

export function MembersPage() {
  const { currentWorkspace } = useWorkspaceStore()
  const selfEmail = (useAuthStore((s) => s.user?.email) ?? '').toLowerCase()
  const workspaceId = currentWorkspace?.id ?? ''

  const membersQuery = useMembersQuery(workspaceId)
  const addMember = useAddMember(workspaceId)
  const setMemberRole = useSetMemberRole(workspaceId)
  const removeMember = useRemoveMember(workspaceId)
  const revokeInvite = useRevokeInvite(workspaceId)
  const resendInvite = useResendInvite(workspaceId)
  const memberDetail = useDetailParam('person')

  const rows = useMemo<MemberRow[]>(() => {
    const list: MemberRow[] = (membersQuery.data ?? []).map((m) => ({
      ...m,
      // Some legacy/service-account rows have no email; treat them as non-self
      // rather than crashing on toLowerCase().
      isSelf: !!m.email && m.email.toLowerCase() === selfEmail,
    }))
    list.sort((a, b) => {
      const r = ROLE_ORDER[a.role] - ROLE_ORDER[b.role]
      return r !== 0 ? r : displayOf(a).localeCompare(displayOf(b))
    })
    return list
  }, [membersQuery.data, selfEmail])
  const self = rows.find((r) => r.isSelf)
  const myRole: WorkspaceRole = self?.role ?? 'member'
  const grantable = assignableRolesFor(myRole)
  const canManage = can(myRole, 'member.invite')
  // next-UX P1 (spaces) — a personal space is structurally one-member; the workspaces-api rejects
  // a member-add with 409 WORKSPACE_PERSONAL_IMMUTABLE. Suppress the add/invite affordances here so
  // the UI matches the guarantee (the server is still the backstop).
  const isPersonalSpace = currentWorkspace?.kind === 'personal'
  const canInvite = canManage && !isPersonalSpace
  const invitesQuery = useWorkspaceInvites(workspaceId, canManage)
  const pendingInvites = invitesQuery.data ?? []
  const aloneWithSelf = rows.length === 1 && rows[0].isSelf
  const selfIsLastOwner = !!self && isLastOwner(rows, self)
  const roleBreakdown = useMemo(() => {
    const counts: Record<WorkspaceRole, number> = { owner: 0, admin: 0, member: 0 }
    rows.forEach((r) => { counts[r.role] += 1 })
    return (['owner', 'admin', 'member'] as WorkspaceRole[])
      .filter((r) => counts[r] > 0)
      .map((r) => `${counts[r]} ${r}${counts[r] === 1 ? '' : 's'}`)
      .join(' · ')
  }, [rows])

  const form = useForm<AddMemberValues>({
    resolver: zodResolver(addMemberSchema),
    defaultValues: { email: '', role: 'member' },
    mode: 'onBlur',
  })
  const [confirmingId, setConfirmingId] = useState<string | null>(null)

  useEffect(() => {
    if (!confirmingId) return
    const t = setTimeout(() => setConfirmingId(null), CONFIRM_WINDOW_MS)
    return () => clearTimeout(t)
  }, [confirmingId])

  if (!currentWorkspace) {
    return (
      <div className="space-y-3">
        <PageHeader title="Members" description={<>Select a workspace first. <Link to="/workspaces" className="text-primary underline">Workspaces</Link></>} />
      </div>
    )
  }

  const onAdd = form.handleSubmit(({ email, role }) => {
    addMember.mutate(
      { email, role },
      {
        onSuccess: (result) => {
          // Two outcomes: an existing Nomik user joins immediately; a new email
          // becomes a pending invite (emailed + shown in the panel below).
          if (result.pending) {
            toast.success(`Invitation sent to ${result.invitedEmail}`, {
              description: 'They\'ll appear under Pending invitations until they accept.',
            })
          } else {
            toast.success(`${email} added to the workspace`)
          }
          form.reset({ email: '', role: 'member' })
        },
      },
    )
  })

  const copyInviteLink = async (invite: PendingInvite) => {
    try {
      await navigator.clipboard.writeText(invite.acceptUrl)
      toast.success('Invite link copied', { description: invite.email })
    } catch {
      // Clipboard API can reject (insecure context / permissions). Surface the
      // link so the admin can copy it manually rather than failing silently.
      toast.message('Copy this invite link', { description: invite.acceptUrl })
    }
  }

  const onResend = (invite: PendingInvite) => {
    resendInvite.mutate(invite.token, {
      onSuccess: () => toast.success(`Invitation re-sent to ${invite.email}`),
    })
  }

  const onRemoveClick = (m: MemberRow) => {
    if (confirmingId === m.principalId) {
      setConfirmingId(null)
      removeMember.mutate(m.principalId)
    } else {
      setConfirmingId(m.principalId)
    }
  }

  const listForbidden =
    isApiError(membersQuery.error) && membersQuery.error.response?.status === 403

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Users}
        title="Members"
        description={
          <>
            Who can access <span className="font-medium">{currentWorkspace.name}</span> and what they
            can do. A workspace can have more than one owner.
          </>
        }
      />

      {membersQuery.isPending && <LoadingState label="Loading members…" />}

      {membersQuery.isError && (
        <StateBanner
          tone="error"
          title="Couldn't load members"
          body={listForbidden
            ? "You don't have access to this workspace."
            : extractApiErrorMessage(membersQuery.error)}
        />
      )}

      {membersQuery.isSuccess && (
        <>
          {canInvite && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Add member</CardTitle>
                <CardDescription>
                  Enter the email of someone with a Nomik account. The last owner can't be removed or demoted.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Form {...form}>
                  <form onSubmit={onAdd} className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    <FormField
                      control={form.control}
                      name="email"
                      render={({ field }) => (
                        <FormItem className="flex-1">
                          <FormControl>
                            <Input type="email" placeholder="email@example.com" {...field} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="role"
                      render={({ field }) => (
                        <FormItem className="w-full sm:w-36">
                          <FormControl>
                            <SimpleSelect
                              className="w-full capitalize"
                              aria-label="Role"
                              value={field.value}
                              onValueChange={field.onChange}
                              options={grantable.map((r) => ({ value: r, label: r }))}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <Button type="submit" variant="default" disabled={addMember.isPending}>
                      <Icon icon={UserPlus} size="sm" className="mr-2" />
                      {addMember.isPending ? 'Adding…' : 'Add'}
                    </Button>
                  </form>
                </Form>
                <p className="text-xs text-muted-foreground mt-3">
                  Owners manage everything · admins manage members · members participate.
                </p>
              </CardContent>
            </Card>
          )}

          {canInvite && aloneWithSelf && pendingInvites.length === 0 && (
            <Card className="border-dashed">
              <CardContent className="pt-6 text-sm text-muted-foreground">
                You're the only member of <span className="font-medium">{currentWorkspace.name}</span>. Add a teammate above to start collaborating.
              </CardContent>
            </Card>
          )}

          {canManage && pendingInvites.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg flex items-center gap-2">
                  <Icon icon={Mail} size="sm" />
                  Pending invitations ({pendingInvites.length})
                </CardTitle>
                <CardDescription>
                  Invited people who haven't joined yet. They get an email with a join link — or copy it and send it yourself.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ul className="grid gap-2">
                  {pendingInvites.map((inv) => (
                    <li
                      key={inv.token}
                      className="flex flex-wrap items-center gap-3 rounded-md border border-dashed border-border bg-muted/20 p-3"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium truncate">{inv.email}</p>
                        <p className="text-xs text-muted-foreground flex items-center gap-1">
                          <Icon icon={Clock} size="xs" />
                          Invited {joinedLabel(inv.createdAt)} · expires {joinedLabel(inv.expiresAt)}
                        </p>
                      </div>
                      <Badge variant="outline" className="capitalize">{inv.role}</Badge>
                      <div className="flex items-center gap-1 shrink-0">
                        <Button variant="ghost" size="sm" onClick={() => copyInviteLink(inv)} aria-label={`Copy invite link for ${inv.email}`}>
                          <Icon icon={Copy} size="sm" className="mr-1" /> Copy link
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => onResend(inv)}
                          disabled={resendInvite.isPending}
                          aria-label={`Resend invite to ${inv.email}`}
                        >
                          <Icon icon={RefreshCw} size="sm" className="mr-1" /> Resend
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => revokeInvite.mutate(inv.token)}
                          disabled={revokeInvite.isPending}
                          aria-label={`Revoke invite for ${inv.email}`}
                        >
                          <Icon icon={Trash2} size="sm" />
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">
                People ({rows.length}) <span className="text-muted-foreground font-normal text-sm">· {roleBreakdown}</span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {/* Card grid · one person per row. Hover lifts the card subtly;
                  inline role select + remove stay on the right. */}
              <ul className="grid gap-2">
                {rows.map((m) => {
                  const reach = canActOn(myRole, m) && !isLastOwner(rows, m)
                  const editable = can(myRole, 'member.set_role') && reach
                  const removable = can(myRole, 'member.remove') && reach && !m.isSelf
                  const confirming = confirmingId === m.principalId
                  const displayName = m.displayName || m.email
                  return (
                    <li
                      key={m.principalId}
                      className="flex items-center gap-3 rounded-md border border-border bg-card/40 p-3 transition-colors hover:bg-muted/30"
                    >
                      <Avatar name={displayName} size="md" />
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => memberDetail.open(m.principalId)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); memberDetail.open(m.principalId) } }}
                        className="min-w-0 flex-1 cursor-pointer rounded transition-colors hover:bg-muted/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <p className="text-sm font-semibold truncate">
                          {displayName}
                          {m.isSelf && (
                            <span className="text-muted-foreground font-normal ml-1">(you)</span>
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground truncate">
                          {m.displayName && <>{m.email} · </>}
                          Joined {joinedLabel(m.createdAt)}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {editable ? (
                          <SimpleSelect
                            className={SELECT_CLS}
                            aria-label={`Role for ${m.displayName ?? m.email ?? m.principalId}`}
                            value={m.role}
                            onValueChange={(v) =>
                              setMemberRole.mutate({
                                principalId: m.principalId,
                                role: v as WorkspaceRole,
                              })
                            }
                            options={grantable.map((r) => ({ value: r, label: r }))}
                          />
                        ) : (
                          <Badge
                            variant={m.role === 'owner' ? 'default' : 'outline'}
                            className="capitalize"
                          >
                            {m.role}
                          </Badge>
                        )}
                        {removable && (confirming ? (
                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => onRemoveClick(m)}
                            aria-label={`Confirm remove ${m.email}`}
                          >
                            Remove?
                          </Button>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => onRemoveClick(m)}
                            aria-label={`Remove ${m.email}`}
                          >
                            <Icon icon={Trash2} size="sm" />
                          </Button>
                        ))}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </CardContent>
          </Card>

          {selfIsLastOwner && (
            <p className="text-xs text-muted-foreground">
              You're the last owner. Add another owner before changing your role.
            </p>
          )}

          <WorkspaceMemberPeek workspaceId={workspaceId} rows={rows} myRole={myRole} param={memberDetail} loading={membersQuery.isLoading} />
        </>
      )}
    </div>
  )
}
