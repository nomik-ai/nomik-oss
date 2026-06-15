import { Link } from 'react-router'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Users, Plus } from 'lucide-react'
import {
  Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  EmptyState,
  Form, FormControl, FormField, FormItem, FormMessage,
  Icon, Input, LoadingState, PageHeader, StateBanner,
} from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useTeams, useCreateTeam } from '../hooks/useTeams'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'

// Mutation errors surface via the global toast (main.tsx). Inline error JSX
// removed because it duplicated and was less informative than the toast.
const createTeamSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Team name must be at least 2 characters')
    .max(100, 'Team name must be 100 characters or fewer'),
  description: z.string().max(1000).default(''),
})
type CreateTeamValues = z.infer<typeof createTeamSchema>

export function TeamsListPage() {
  const { data: teams, isLoading, isError, error, refetch } = useTeams()
  const ws = useWorkspacePath()
  const createTeam = useCreateTeam()
  const form = useForm<CreateTeamValues>({
    resolver: zodResolver(createTeamSchema),
    defaultValues: { name: '', description: '' },
    mode: 'onBlur',
  })

  const submit = form.handleSubmit((values) => {
    createTeam.mutate(
      {
        name: values.name.trim(),
        ...(values.description.trim() ? { description: values.description.trim() } : {}),
      },
      { onSuccess: () => form.reset({ name: '', description: '' }) },
    )
  })

  return (
    <div className="space-y-6">
      <PageHeader icon={Users} title="Teams" description="Organize people into teams." />

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Create a team</CardTitle>
          <CardDescription>You'll be added as the owner.</CardDescription>
        </CardHeader>
        <CardContent>
          <Form {...form}>
            <form onSubmit={submit} className="flex flex-col gap-3 sm:flex-row sm:items-start">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem className="flex-1">
                    <FormControl><Input placeholder="Team name" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="description"
                render={({ field }) => (
                  <FormItem className="flex-1">
                    <FormControl><Input placeholder="Description (optional)" {...field} /></FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <Button type="submit" variant="default" disabled={createTeam.isPending}>
                <Icon icon={Plus} size="sm" className="mr-2" />
                Create
              </Button>
            </form>
          </Form>
        </CardContent>
      </Card>

      {isLoading && <LoadingState label="Loading teams…" block />}
      {isError && <StateBanner tone="error" title="Couldn't load teams" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: () => void refetch() }} />}

      <div className="grid gap-3 sm:grid-cols-2">
        {teams?.map((team) => (
          <Link key={team.id} to={ws(`teams/${team.id}`)}>
            <Card className="hover:border-primary transition-colors">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Icon icon={Users} className="text-primary" />
                  {team.name}
                </CardTitle>
                <CardDescription>
                  {team.member_count ?? 0} member{(team.member_count ?? 0) === 1 ? '' : 's'}
                </CardDescription>
              </CardHeader>
            </Card>
          </Link>
        ))}
      </div>

      {teams && teams.length === 0 && !isLoading && (
        <EmptyState icon={Users} title="No teams yet" description="Create your first one above." />
      )}
    </div>
  )
}
