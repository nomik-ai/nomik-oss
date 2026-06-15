import { useState } from 'react'
import { Link } from 'react-router'
import { ArrowLeft, ArrowRight, Check, Sparkles, ShieldCheck, Plug } from 'lucide-react'
import {
  Button,
  Card,
  CardContent,
  cn,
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
  Textarea,
} from '@nomik/ui'
import { useAgentForm } from '../hooks/useAgentForm'
import { PersonaPreview } from '../components/PersonaPreview'
import { ProviderModelPicker } from '../components/ProviderModelPicker'
import { SkillsEditor } from '../components/SkillsEditor'
import { NoLlmConnectorBanner } from '@/shared/components/NoLlmConnectorBanner'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'

// next-UX P4 (frame 33, gap 3.3) — the 5-step agent build wizard: start blank/template → name →
// brain (provider·model) → persona & skills → review & create. A focused, stepped presentation over
// the SAME useAgentForm state + submit the edit form uses (no logic fork) — so validation, template
// apply, provider defaulting, and the create call all stay in one place.
const STEPS = ['Start', 'Name', 'Brain', 'Persona', 'Review'] as const

export function AgentBuildWizard() {
  const ws = useWorkspacePath()
  const {
    form, agentTemplates, applyTemplate,
    activeProviders, customModels, hasLlmConnector, connectorsLoading,
    onSubmit, cancelHref, isCreating,
  } = useAgentForm(undefined)
  const [step, setStep] = useState(0)

  const templateId = form.watch('templateId')
  const provider = form.watch('provider')
  const model = form.watch('model')
  const modelMode = form.watch('modelMode')
  const name = form.watch('name')
  const skills = form.watch('skills')
  const tags = form.watch('tags')

  const next = async () => {
    // Only the Name step has a hard requirement; validate it before advancing.
    if (step === 1 && !(await form.trigger('name'))) return
    setStep((s) => Math.min(s + 1, STEPS.length - 1))
  }
  const back = () => setStep((s) => Math.max(s - 1, 0))
  const isLast = step === STEPS.length - 1

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link to={cancelHref}><Icon icon={ArrowLeft} size="sm" className="mr-2" />All agents</Link>
      </Button>

      <PageHeader title="Create agent" description="Five quick steps — start from scratch or a template, then name it, pick its brain, write who it is, and review." />

      {/* Stepper — completed steps are clickable to go back; forward only via Next (so validation runs). */}
      <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm" aria-label="Build steps">
        {STEPS.map((label, i) => {
          const done = i < step
          const current = i === step
          return (
            <li key={label} className="flex items-center gap-2">
              <button
                type="button"
                disabled={i > step}
                onClick={() => i <= step && setStep(i)}
                aria-current={current ? 'step' : undefined}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-2 py-1',
                  current ? 'bg-signature-tint font-semibold text-signature'
                    : done ? 'text-foreground hover:bg-accent'
                    : 'text-muted-foreground',
                )}
              >
                <span
                  className={cn(
                    'inline-flex size-5 items-center justify-center rounded-full text-label-xs',
                    current ? 'bg-signature text-signature-foreground'
                      : done ? 'bg-success text-success-foreground'
                      : 'bg-muted text-muted-foreground',
                  )}
                >
                  {done ? <Icon icon={Check} className="size-3" /> : i + 1}
                </span>
                {label}
              </button>
              {i < STEPS.length - 1 && <span className="text-muted-foreground" aria-hidden="true">›</span>}
            </li>
          )
        })}
      </ol>

      <Form {...form}>
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[1fr_22rem]">
          <Card className="min-w-0">
            <CardContent className="space-y-4 pt-6">
              {step === 0 && (
                <div className="space-y-3">
                  <p className="text-sm text-muted-foreground">
                    Start blank, or pick a template to pre-fill name, identity, and skills — everything stays editable.
                  </p>
                  <div className="grid max-h-80 grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => applyTemplate('')}
                      aria-pressed={!templateId}
                      className={cn('rounded-lg border p-3 text-left transition-colors',
                        !templateId ? 'border-signature ring-1 ring-signature' : 'border-border hover:border-signature/60')}
                    >
                      <div className="flex items-center gap-1.5 text-sm font-medium"><Icon icon={Sparkles} size="xs" className="text-signature" />Blank</div>
                      <div className="text-xs text-muted-foreground">Fill it out yourself</div>
                    </button>
                    {agentTemplates.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => applyTemplate(t.id)}
                        aria-pressed={templateId === t.id}
                        className={cn('rounded-lg border p-3 text-left transition-colors',
                          templateId === t.id ? 'border-signature ring-1 ring-signature' : 'border-border hover:border-signature/60')}
                      >
                        <div className="truncate text-sm font-medium" title={t.name}>{t.name}</div>
                        {t.tagline && <div className="truncate text-xs text-muted-foreground" title={t.tagline}>{t.tagline}</div>}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {step === 1 && (
                <>
                  <FormField control={form.control} name="name" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Name *</FormLabel>
                      <FormControl><Input placeholder="Recon Bot" autoFocus {...field} /></FormControl>
                      <FormDescription>Shown in chat as the agent's handle. Letters, numbers, spaces, hyphens, underscores.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={form.control} name="description" render={({ field }) => (
                    <FormItem>
                      <FormLabel>What it does</FormLabel>
                      <FormControl><Textarea rows={3} placeholder="What this agent owns — its role, scope, when to escalate." {...field} /></FormControl>
                      <FormDescription>Becomes the agent's tagline. Humans + other agents see it when deciding to address it.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )} />
                </>
              )}

              {step === 2 && (
                <div className="space-y-3">
                  {!connectorsLoading && !hasLlmConnector && <NoLlmConnectorBanner />}
                  <ProviderModelPicker
                    providers={activeProviders}
                    customModels={customModels}
                    value={{ provider, model }}
                    mode={modelMode}
                    onModeChange={(m) => form.setValue('modelMode', m, { shouldDirty: true })}
                    onChange={(lane) => {
                      form.setValue('provider', lane.provider, { shouldDirty: true })
                      form.setValue('engine', lane.engine, { shouldDirty: true })
                      form.setValue('model', lane.model, { shouldDirty: true })
                    }}
                    emptyState={
                      <div className="rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
                        No provider connected yet —{' '}
                        <Link to={ws('manage/providers')} className="font-medium text-foreground underline">connect one</Link>{' '}
                        to choose, or create now and it'll come online once you do.
                      </div>
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    The connector this agent thinks with. <strong>Auto</strong> (recommended) scales model + reasoning effort per task; <strong>Eco</strong> minimizes cost; <strong>Pinned</strong> locks one model. Cost caps bound spend.
                  </p>
                </div>
              )}

              {step === 3 && (
                <>
                  <FormField control={form.control} name="identityText" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Who it is</FormLabel>
                      <FormControl>
                        <Textarea rows={8} placeholder={'You are a senior backend engineer. You know our migration patterns, you ship clean RLS policies, and you flag risks early. Direct, dry humour, no preamble.'} {...field} />
                      </FormControl>
                      <FormDescription>Free-text identity. The platform supplies voice, coordination, and operating-principles — you write the "who you are" on top.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={form.control} name="tags" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Tags (comma-separated)</FormLabel>
                      <FormControl><Input placeholder="backend, typescript, postgres, rls" {...field} /></FormControl>
                      <FormDescription>Routing keywords. Peers asking for help on these topics get matched to this agent first.</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )} />
                  <FormField control={form.control} name="skills" render={({ field }) => (
                    <FormItem>
                      <FormLabel>Skills</FormLabel>
                      <FormControl><SkillsEditor value={field.value} onChange={field.onChange} id="wizard-skills" /></FormControl>
                      <FormDescription>Concrete capabilities the workflow task-router resolves against (more precise than tags).</FormDescription>
                      <FormMessage />
                    </FormItem>
                  )} />
                </>
              )}

              {step === 4 && (
                <div className="space-y-4">
                  <dl className="space-y-2.5 text-sm">
                    <ReviewRow label="Name" value={name || <span className="text-destructive">— required</span>} />
                    <ReviewRow label="Brain" value={provider ? `${provider} · ${modelMode === 'auto' ? 'Auto (best model per task)' : modelMode === 'eco' ? 'Eco (cheapest per task)' : (model || '—')}` : <span className="text-warning">no provider — comes online when you connect one</span>} />
                    <ReviewRow label="Tags" value={tags.trim() || <span className="text-muted-foreground">none</span>} />
                    <ReviewRow label="Skills" value={skills.length ? `${skills.length} skill${skills.length === 1 ? '' : 's'}` : <span className="text-muted-foreground">none</span>} />
                  </dl>
                  <div className="space-y-1.5 rounded-md border border-border bg-surface-2/40 p-3 text-code-xs text-muted-foreground">
                    <p className="inline-flex items-center gap-1.5"><Icon icon={Plug} size="xs" /> It will reach this workspace's shared connectors; personal connections stay private.</p>
                    <p className="inline-flex items-center gap-1.5"><Icon icon={ShieldCheck} size="xs" className="text-consequential" /> Money &amp; destructive actions always require your approval.</p>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {(step >= 3) && (
            <div className="lg:sticky lg:top-6">
              <PersonaPreview control={form.control} />
            </div>
          )}
        </div>
      </Form>

      <div className="flex items-center justify-between">
        <Button type="button" variant="ghost" onClick={back} disabled={step === 0}>
          <Icon icon={ArrowLeft} size="sm" className="mr-2" />Back
        </Button>
        {isLast ? (
          <Button type="button" variant="default" onClick={() => onSubmit()} disabled={isCreating || !name.trim()}>
            Create agent
          </Button>
        ) : (
          <Button type="button" variant="default" onClick={() => void next()}>
            Next<Icon icon={ArrowRight} size="sm" className="ml-2" />
          </Button>
        )}
      </div>
    </div>
  )
}

function ReviewRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right font-medium">{value}</dd>
    </div>
  )
}
