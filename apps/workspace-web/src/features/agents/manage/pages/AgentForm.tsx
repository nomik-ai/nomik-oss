import { useParams, Link } from 'react-router'
import { ArrowLeft } from 'lucide-react'
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Icon,
  Input,
  PageHeader,
  SimpleSelect,
  StateBanner,
  Textarea,
} from '@nomik/ui'
import { AGENT_TYPES, AGENT_PRIORITIES } from '@/shared/types/agent'
import { useAgentForm } from '../hooks/useAgentForm'
import { SkillsEditor } from '../components/SkillsEditor'

// Edit one existing agent. Creating a new agent goes through the 5-step
// AgentBuildWizard (next-UX P4 gap 3.3) — this form is the edit surface: tweak
// identity + priority. Provider/model/type/skills are set at create-time (the
// update path doesn't carry them), so they're not editable here. State + submit
// + the persona If-Match PATCH live in useAgentForm (shared with the wizard).
export function AgentForm() {
  const { id } = useParams()
  const { form, onSubmit, cancelHref, isUpdating, personaError } = useAgentForm(id)

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link to={cancelHref}><Icon icon={ArrowLeft} size="sm" className="mr-2" />All agents</Link>
      </Button>

      <PageHeader
        title="Edit agent"
        description="Tweak identity, skills, and priority. The provider and model are set at create-time — use “Switch provider” on the agent to change its brain."
      />

      <Form {...form}>
        <form onSubmit={onSubmit} className="max-w-2xl space-y-6">
          <Card>
            <CardHeader><CardTitle className="text-base">Identity</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Name *</FormLabel>
                    <FormControl><Input placeholder="Recon Bot" {...field} /></FormControl>
                    <FormDescription>
                      Shown in chat as the agent's handle. Letters, numbers, spaces, hyphens, underscores.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="description"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>What it does</FormLabel>
                    <FormControl>
                      <Textarea
                        rows={3}
                        placeholder="What this agent owns — its role, scope, when to escalate."
                        {...field}
                      />
                    </FormControl>
                    <FormDescription>
                      Becomes the agent's tagline. Humans + other agents see it when deciding to address it.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="text-base">Identity &amp; routing</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <FormField
                control={form.control}
                name="identityText"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Who it is</FormLabel>
                    <FormControl>
                      <Textarea
                        rows={8}
                        placeholder={
                          'You are a senior backend engineer. You know our migration patterns, you ship clean RLS policies, and you flag risks early. Direct, dry humour, no preamble.'
                        }
                        {...field}
                      />
                    </FormControl>
                    <FormDescription>
                      Free-text identity. The platform supplies voice, coordination, and operating-principles —
                      you write the "who you are" on top. Plain prose.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="tags"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Tags (comma-separated)</FormLabel>
                    <FormControl><Input placeholder="backend, typescript, postgres, rls" {...field} /></FormControl>
                    <FormDescription>
                      Routing keywords. Peers asking for help on these topics get matched to this agent first.
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="skills"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Skills</FormLabel>
                    <FormControl>
                      <SkillsEditor value={field.value} onChange={field.onChange} id="agent-skills" />
                    </FormControl>
                    <FormDescription>
                      Concrete capabilities the workflow task-router resolves against (more precise than tags).
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </CardContent>
          </Card>

          {/* Advanced — priority (type is locked after create). */}
          <Card>
            <Collapsible>
              <CollapsibleTrigger className="w-full px-4 py-3 text-sm font-medium">
                Advanced — type &amp; priority
              </CollapsibleTrigger>
              <CollapsibleContent>
                <CardContent className="space-y-4 pt-0">
                  <FormField
                    control={form.control}
                    name="type"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Type</FormLabel>
                        <FormControl>
                          <SimpleSelect
                            value={field.value}
                            onValueChange={field.onChange}
                            disabled
                            options={AGENT_TYPES.map((t) => ({ value: t, label: t }))}
                          />
                        </FormControl>
                        <FormDescription>
                          <span className="font-medium">task</span> one-shot work ·{' '}
                          <span className="font-medium">assistant</span> conversational ·{' '}
                          <span className="font-medium">automation</span> triggers ·{' '}
                          <span className="font-medium">monitor</span> observers. Locked after create.
                        </FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="priority"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Priority</FormLabel>
                        <FormControl>
                          <SimpleSelect
                            value={field.value}
                            onValueChange={field.onChange}
                            options={AGENT_PRIORITIES.map((p) => ({ value: p, label: p }))}
                          />
                        </FormControl>
                        <FormDescription>
                          How the orchestrator triages this agent's work. <span className="font-medium">medium</span> is fine for most.
                        </FormDescription>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </CardContent>
              </CollapsibleContent>
            </Collapsible>
          </Card>

          {/* Identity-collapse F2: surface persona PATCH errors (most notably the
              If-Match 412 — another writer beat us to it; refresh + retry). */}
          {personaError && (
            <StateBanner tone="error" title="Couldn't save persona" body={personaError} />
          )}

          <div className="flex items-center gap-2">
            <Button type="submit" variant="default" disabled={isUpdating}>
              Save changes
            </Button>
            <Button type="button" variant="ghost" asChild>
              <Link to={cancelHref}>Cancel</Link>
            </Button>
          </div>
        </form>
      </Form>
    </div>
  )
}
