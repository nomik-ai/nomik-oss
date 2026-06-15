import { Users, Lock } from 'lucide-react'
import {
  Icon, Badge, PageHeader, LoadingState, StateBanner,
  Card, CardContent, Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@nomik/ui'
import { Avatar } from '@nomik/ui/patterns'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { useDetailParam } from '@/shared/resource-view'
import { useMemberDirectory } from '../hooks/useMembers'
import { toDirectoryRows } from '../lib/directoryView'
import { MemberDetailPanel } from '../components/MemberDetailPanel'
import { extractApiErrorMessage } from '@/shared/api/extractError'

// next-UX P1 (spaces, frame 06) — the cross-space PEOPLE directory. Account-level (top-level route,
// no workspace chrome): everyone you share a team/org space with, their shared spaces + roles, and a
// 🔒 if they have a private space — a LOCK, NOT A LINK (frame 06 anno 2): the boolean is all the
// server ever sends (the SECURITY DEFINER member_directory fn never exposes the private-space id).
// Distinct from MembersPage, which manages roles/invites INSIDE one workspace.
export function MembersDirectoryPage() {
  const selfEmail = useAuthStore((s) => s.user?.email)
  const { data, isLoading, isError, error, refetch } = useMemberDirectory()
  const rows = toDirectoryRows(data ?? [], selfEmail ?? undefined)
  const detail = useDetailParam('member')

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-8">
      <div className="space-y-6">
        <PageHeader
          icon={Users}
          title="People"
          description="Everyone you share a team space with. A 🔒 marks someone who has a private space — a lock, not a link: you can see they have one, never reach inside."
        />
        {isLoading ? (
          <LoadingState label="Loading directory…" block />
        ) : isError ? (
          <StateBanner tone="error" title="Couldn’t load the directory" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: () => void refetch() }} />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No shared members yet — invite teammates from a workspace’s Members page.
          </p>
        ) : (
          // frame 06 — a dense people TABLE (Member · Team spaces · Role · Private), not a card list.
          // Status/Today columns from the wireframe are omitted: the member_directory fn exposes no
          // presence or per-member spend, so we don't fake them. Private stays a 🔒, never a link.
          <div className="space-y-2">
            <p className="text-code-xs text-muted-foreground">{rows.length} {rows.length === 1 ? 'person' : 'people'}</p>
            <Card>
              <CardContent className="p-0">
                <div className="overflow-x-auto">
                  <Table size="sm" resizable storageKey="colw:members-directory">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Member</TableHead>
                        <TableHead>Team spaces</TableHead>
                        <TableHead className="w-[150px]">Role</TableHead>
                        <TableHead className="w-[80px] text-center">Private</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((r) => (
                        <TableRow key={r.principalId} onClick={() => detail.open(r.principalId)} className="cursor-pointer">
                          <TableCell className="py-2.5">
                            <div className="flex items-center gap-2.5">
                              <Avatar name={r.displayLabel} size="sm" />
                              <div className="min-w-0">
                                <p className="truncate text-sm font-medium">
                                  {r.displayLabel}
                                  {r.isSelf && <span className="ml-1 font-normal text-muted-foreground">(you)</span>}
                                </p>
                                {r.email && <p className="truncate text-code-xs text-muted-foreground">{r.email}</p>}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="py-2.5">
                            {r.spaceNames.length > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {r.spaceNames.map((n) => (
                                  <Badge key={n} variant="outline" className="max-w-[12rem] truncate">{n}</Badge>
                                ))}
                              </div>
                            ) : (
                              <span className="text-code-xs text-muted-foreground/50">—</span>
                            )}
                          </TableCell>
                          <TableCell className="py-2.5">
                            <div className="flex flex-wrap gap-1">
                              {r.roles.map((role) => (
                                <Badge key={role} variant="secondary" className="capitalize">{role}</Badge>
                              ))}
                            </div>
                          </TableCell>
                          <TableCell className="py-2.5 text-center" title={r.hasPrivateSpace ? 'Has a private space' : undefined}>
                            {r.hasPrivateSpace ? (
                              <Icon icon={Lock} size="sm" className="inline text-muted-foreground" aria-label="Has a private space" />
                            ) : (
                              <span className="text-muted-foreground/40">—</span>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          </div>
        )}
      </div>
      <MemberDetailPanel members={data ?? []} param={detail} loading={isLoading} />
    </div>
  )
}
