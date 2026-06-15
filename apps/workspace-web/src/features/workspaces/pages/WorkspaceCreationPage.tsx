import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { ArrowLeft, User, Users, Building } from 'lucide-react'
import {
  Alert, AlertDescription,
  Button, Card, CardContent, CardDescription, CardHeader, CardTitle,
  Form, FormControl, FormField, FormItem, FormLabel, FormMessage,
  Icon, Input, PageHeader, RadioGroup, RadioGroupItem, Spinner, Tag, Textarea,
} from '@nomik/ui'
import { workspaceApi } from '../api/workspaceApi'
import { setActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import type { WorkspaceType } from '@/shared/types/workspace'

const WORKSPACE_TYPES = ['standard', 'collaborative', 'enterprise'] as const satisfies readonly WorkspaceType[]

const workspaceSchema = z.object({
  name: z.string()
    .min(2, 'Workspace name must be at least 2 characters')
    .max(50, 'Workspace name must be less than 50 characters')
    .regex(/^[a-zA-Z0-9\s\-_]+$/, 'Workspace name can only contain letters, numbers, spaces, hyphens, and underscores'),
  description: z.string().max(200, 'Description must be less than 200 characters').default(''),
  type: z.enum(WORKSPACE_TYPES),
  isPublic: z.boolean().default(false),
})

type WorkspaceFormData = z.infer<typeof workspaceSchema>

const workspaceTypeOptions: ReadonlyArray<{
  value: WorkspaceType
  label: string
  description: string
  icon: React.ReactNode
  recommended?: boolean
}> = [
  { value: 'standard', label: 'Personal', description: 'For individual projects and experimentation', icon: <Icon icon={User} size="md" />, recommended: true },
  { value: 'collaborative', label: 'Team', description: 'For collaborative projects with team members', icon: <Icon icon={Users} size="md" /> },
  { value: 'enterprise', label: 'Enterprise', description: 'For organization-wide projects and resources', icon: <Icon icon={Building} size="md" /> },
]

export function WorkspaceCreationPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // workspace-web's store adapter is read-only (no createWorkspace/isLoading/
  // error); creation goes straight through workspaceApi with local UI state.
  const [isLoading, setIsLoading] = useState(false)
  const [submitError, setSubmitError] = useState('')

  const form = useForm<WorkspaceFormData>({
    resolver: zodResolver(workspaceSchema),
    defaultValues: { name: '', description: '', type: 'standard', isPublic: false },
  })

  // Inlined from console's useWorkspaceRedirect: make the new workspace active
  // (X-Workspace-Id header + store adapter resolve it), refresh the roster, and
  // route into it. workspace-web's index redirects to the global chat, so we
  // land there directly — there is no separate /dashboard route here.
  const redirectToWorkspace = (workspaceId: string) => {
    setActiveWorkspaceId(workspaceId)
    void queryClient.invalidateQueries({ queryKey: ['my-workspaces'] })
    navigate(`/workspaces/${workspaceId}/c/global`, { replace: true })
  }

  const onSubmit = async (data: WorkspaceFormData) => {
    try {
      setSubmitError('')
      setIsLoading(true)
      const { workspace } = await workspaceApi.createWorkspace({
        name: data.name,
        ...(data.description.trim() ? { description: data.description } : {}),
        type: data.type,
        visibility: data.isPublic ? 'public' : 'private',
      })
      redirectToWorkspace(workspace.id)
    } catch (err: unknown) {
      setSubmitError(extractApiErrorMessage(err))
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-background p-6">
      <div className="max-w-2xl mx-auto">
        <div className="mb-8">
          <Link
            to="/workspaces"
            className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground mb-4"
          >
            <Icon icon={ArrowLeft} size="sm" className="mr-1" />
            Back to workspaces
          </Link>
          <PageHeader
            title="Create new workspace"
            description="Set up your workspace to organize projects, files, and AI agents"
          />
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Workspace Details</CardTitle>
            <CardDescription>
              Configure your workspace settings and choose the right type for your needs
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
                {submitError && (
                  <Alert variant="destructive">
                    <AlertDescription>{submitError}</AlertDescription>
                  </Alert>
                )}

                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Workspace Name *</FormLabel>
                      <FormControl><Input placeholder="My Awesome Project" {...field} /></FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="description"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Description (Optional)</FormLabel>
                      <FormControl>
                        <Textarea placeholder="Brief description of your workspace..." rows={3} {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="type"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Workspace Type *</FormLabel>
                      <FormControl>
                        <RadioGroup
                          value={field.value}
                          onValueChange={field.onChange}
                          className="space-y-3"
                        >
                          {workspaceTypeOptions.map((option) => (
                            <div key={option.value} className="flex items-center space-x-3 p-4 border rounded-lg hover:bg-muted">
                              <RadioGroupItem value={option.value} id={option.value} />
                              <div className="flex-1">
                                <div className="flex items-center space-x-2">
                                  {option.icon}
                                  <FormLabel htmlFor={option.value} className="font-medium cursor-pointer">
                                    {option.label}
                                    {option.recommended && <Tag tone="brand" className="ml-2">Recommended</Tag>}
                                  </FormLabel>
                                </div>
                                <p className="text-sm text-muted-foreground mt-1">{option.description}</p>
                              </div>
                            </div>
                          ))}
                        </RadioGroup>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <div className="flex justify-end space-x-3 pt-6 border-t">
                  <Link to="/workspaces">
                    <Button type="button" variant="outline">Cancel</Button>
                  </Link>
                  {/* Brand-moment: creating a workspace is the genesis action.
                      Cyan halo per "two glows max" rule (other allowed glows on
                      this surface: none — the rest are routine secondaries). */}
                  <Button
                    type="submit"
                    variant="brand-glow"
                    disabled={isLoading || form.formState.isSubmitting}
                  >
                    {isLoading || form.formState.isSubmitting ? (
                      <>
                        <Spinner size="sm" className="mr-2" />
                        Creating...
                      </>
                    ) : (
                      'Create Workspace'
                    )}
                  </Button>
                </div>
              </form>
            </Form>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
