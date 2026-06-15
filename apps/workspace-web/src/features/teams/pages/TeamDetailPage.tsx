import { useNavigate, useParams, Link } from 'react-router'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { ArrowLeft, Trash2, UserPlus } from 'lucide-react'
import { useTeam, useInviteMember, useUpdateMemberRole, useRemoveMember, useDeleteTeam } from '../hooks/useTeams'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import type { TeamRole } from '@/shared/types/team'
import {
  Icon, Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  Form, FormControl, FormField, FormItem, FormMessage,
  Input, LoadingState, PageHeader, SimpleSelect, StateBanner,
} from '@nomik/ui'

const ROLE_OPTIONS = ['admin', 'member'] as const satisfies readonly TeamRole[]
const ROLE_SELECT_OPTIONS = ROLE_OPTIONS.map((r) => ({ value: r, label: r }))

const inviteSchema = z.object({
  email: z.string().trim().min(1, 'Email is required').email('Enter a valid email'),
  role: z.enum(ROLE_OPTIONS),
})
type InviteValues = z.infer<typeof inviteSchema>

export function TeamDetailPage() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const { data, isLoading, isError } = useTeam(id)
  const invite = useInviteMember(id)
  const updateRole = useUpdateMemberRole(id)
  const removeMember = useRemoveMember(id)
  const deleteTeam = useDeleteTeam()

  const form = useForm<InviteValues>({
    resolver: zodResolver(inviteSchema),
    defaultValues: { email: '', role: 'member' },
    mode: 'onBlur',
  })

  const canManage = data?.role === 'owner' || data?.role === 'admin'

  const onInvite = form.handleSubmit(({ email, role }) => {
    invite.mutate(
      { email, role },
      { onSuccess: () => form.reset({ email: '', role: 'member' }) },
    )
  })

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild>
        <Link to={ws('manage/teams')}><Icon icon={ArrowLeft} size="sm" className="mr-2" />All teams</Link>
      </Button>

      {isLoading && <LoadingState label="Loading team…" block />}
      {isError && <StateBanner tone="error" title="Team not found" body="This team may have been deleted or you may not have access." />}

      {data && (
        <>
          <PageHeader
            title={data.team.name}
            description={data.team.description || 'No description'}
            actions={
              data.role === 'owner' && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => deleteTeam.mutate(data.team.id, { onSuccess: () => navigate(ws('manage/teams')) })}
                >
                  <Icon icon={Trash2} size="sm" className="mr-2" />Delete team
                </Button>
              )
            }
          />

          {canManage && (
            <Card>
              <CardHeader>
                <CardTitle className="text-lg">Invite member</CardTitle>
                <CardDescription>They'll appear as invited until they join.</CardDescription>
              </CardHeader>
              <CardContent>
                <Form {...form}>
                  <form onSubmit={onInvite} className="flex flex-col gap-3 sm:flex-row sm:items-start">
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
                        <FormItem>
                          <FormControl>
                            <SimpleSelect
                              className="h-8 px-2 text-sm"
                              aria-label="Role for new team member"
                              value={field.value}
                              onValueChange={field.onChange}
                              options={ROLE_SELECT_OPTIONS}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <Button type="submit" variant="default" disabled={invite.isPending}>
                      <Icon icon={UserPlus} size="sm" className="mr-2" />Invite
                    </Button>
                  </form>
                </Form>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader><CardTitle className="text-lg">Members</CardTitle></CardHeader>
            <CardContent className="space-y-2">
              {data.members.map((m) => (
                <div key={m.id} className="flex items-center justify-between gap-3 border-b border-border py-2 last:border-0">
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{m.email}</p>
                    <p className="text-xs text-muted-foreground">{m.status}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {canManage && m.role !== 'owner' ? (
                      <SimpleSelect
                        className="h-8 px-2 text-sm"
                        aria-label={`Role for ${m.displayName ?? m.email ?? m.id}`}
                        value={m.role}
                        onValueChange={(v) => updateRole.mutate({ memberId: m.id, role: v as TeamRole })}
                        options={ROLE_SELECT_OPTIONS}
                      />
                    ) : (
                      <span className="text-xs text-muted-foreground capitalize">{m.role}</span>
                    )}
                    {canManage && m.role !== 'owner' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Remove ${m.displayName ?? m.email ?? m.id} from team`}
                        onClick={() => removeMember.mutate(m.id)}
                      >
                        <Icon icon={Trash2} size="sm" />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
