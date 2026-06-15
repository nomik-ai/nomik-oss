import { ArrowRight } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import {
  Alert, AlertDescription,
  Button,
  Card, CardContent, CardDescription, CardHeader, CardTitle,
  Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage,
  Icon, Input, Textarea,
} from '@nomik/ui'

const schema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Workspace name must be at least 2 characters')
    .max(100, 'Workspace name must be 100 characters or fewer'),
  description: z.string().max(1000).default(''),
})

export type StepNameWorkspaceValues = z.infer<typeof schema>

interface Props {
  creating: boolean
  // Backend errors from the parent's createWorkspace call (free-tier 402, etc.).
  // Kept inline on the wizard rather than via global toast because attention is
  // locked to the step card — a top-right toast would be missed mid-flow.
  error: string
  onSubmit: (values: StepNameWorkspaceValues) => void
}

// Step 0 of the onboarding wizard — create the workspace. Owns its own form
// state via RHF + zod; parent no longer carries name/description across steps.
export function StepNameWorkspace({ creating, error, onSubmit }: Props) {
  const form = useForm<StepNameWorkspaceValues>({
    resolver: zodResolver(schema),
    defaultValues: { name: '', description: '' },
    mode: 'onBlur',
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>Name your workspace</CardTitle>
        <CardDescription>This is your org — its own agents, members and isolation boundary.</CardDescription>
      </CardHeader>
      <CardContent>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Workspace name *</FormLabel>
                  <FormControl><Input placeholder="Acme Inc." autoFocus {...field} /></FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Description (optional)</FormLabel>
                  <FormControl>
                    <Textarea rows={2} placeholder="What this workspace is for…" {...field} />
                  </FormControl>
                  <FormDescription>Helps Nomik frame suggestions to your team.</FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="flex justify-end">
              <Button type="submit" variant="default" disabled={creating}>
                {creating ? 'Creating…' : <>Continue<Icon icon={ArrowRight} size="sm" className="ml-2" /></>}
              </Button>
            </div>
          </form>
        </Form>
      </CardContent>
    </Card>
  )
}
