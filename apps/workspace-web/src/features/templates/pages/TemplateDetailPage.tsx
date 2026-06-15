import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { ArrowLeft, Bot, CheckCircle2, Cpu, Rocket, Shield } from 'lucide-react'
import { Badge, Button, Icon, LoadingState, SimpleSelect, Spinner, StateBanner } from '@nomik/ui'
import { feLlmProvider, feDefaultModel } from '@nomik/widgets/connectors/llmProviders'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { useTemplate } from '../hooks/useTemplates'
import { SquadEditor, type SquadEditorEntry } from '../components/SquadEditor'
import { useInstantiateTemplate } from '../hooks/useInstantiateTemplate'
import { useLlmConnectors } from '@/features/agents/manage/hooks/useLlmConnectors'
import { NoLlmConnectorBanner } from '@/shared/components/NoLlmConnectorBanner'
import type { SquadTemplateSpec, AgentTemplateSpec } from '../types'
import type { AgentSpec } from '@/shared/types/agent'

// Squad template detail (review-first). The page leads with what the squad is,
// then a scannable roster the user can cherry-pick and inline-edit, with a
// sticky action bar that adds the selected agents to the workspace. Submits one
// POST /api/agents { templateId, agents: [...] } — the `agents` array overrides
// the template's canonical spec.agents (P3a). "Reset to template" puts the
// roster back to the original template state.
export function TemplateDetailPage() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const { data: template, isLoading, isError } = useTemplate(id)
  const { run, isInstantiating, result } = useInstantiateTemplate()
  const { activeProviders, customModels, hasLlmConnector, isLoading: connectorsLoading } = useLlmConnectors()

  // One provider for the whole squad — every agent created here runs on this
  // workspace connector. The operator's explicit pick wins; until then it falls
  // back to the first active provider (so the common single-connector workspace
  // is one-click). Empty only when nothing's connected (the banner warns + the
  // squad boots stuck-on-provider until a key is added). Derived at render — no
  // effect needed.
  const [squadProviderChoice, setSquadProviderChoice] = useState<string>('')
  const squadProvider = squadProviderChoice || activeProviders[0] || ''

  const initialEntries = useMemo<SquadEditorEntry[] | null>(() => {
    if (!template || template.kind !== 'squad') return null
    const spec = template.spec as SquadTemplateSpec
    return spec.agents.map((a) => ({ spec: agentSpecFromTemplate(a), selected: true }))
  }, [template])

  const [entries, setEntries] = useState<SquadEditorEntry[]>([])
  const [dirty, setDirty] = useState(false)

  // Seed once when the template loads; subsequent user edits live in state.
  useEffect(() => {
    if (initialEntries) {
      setEntries(initialEntries)
      setDirty(false)
    }
  }, [initialEntries])

  if (isLoading) {
    return <LoadingState label="Loading template…" block />
  }

  const isSquad = template && template.kind === 'squad'
  if (isError || !template || !isSquad || !template.available) {
    return (
      <div className="space-y-4">
        <Button variant="ghost" size="sm" asChild>
          <Link to={ws('templates')}><Icon icon={ArrowLeft} className="mr-2" />All templates</Link>
        </Button>
        <StateBanner
          tone="error"
          title={isError ? 'Could not load template' : 'Template unavailable'}
          body={isError ? 'Could not load template.' : "This template isn't available yet."}
        />
      </div>
    )
  }

  const spec = template.spec as SquadTemplateSpec
  const handleChange = (next: SquadEditorEntry[]) => {
    setEntries(next)
    setDirty(true)
  }
  const handleReset = () => {
    if (initialEntries) {
      setEntries(initialEntries)
      setDirty(false)
    }
  }

  const selected = entries.filter((e) => e.selected)
  const canInstantiate =
    selected.length > 0 && selected.every((e) => e.spec.badge.trim().length >= 2 && e.spec.role.trim().length > 0)

  // Always send the override array — even when the user hasn't touched
  // anything, sending the explicit list lets the backend honour the exact
  // selection. Skip provisionally if the list matches the template (no edits,
  // no skips, no additions): backend then runs its canonical path.
  const isCanonical =
    !dirty && selected.length === spec.agents.length && entries.every((e) => e.selected)

  // Rewrite an agent spec onto the chosen squad provider's lane. Keeps the
  // template's model if that provider offers it; otherwise swaps in the
  // provider's default. No-op when no provider is chosen.
  const laneFor = squadProvider ? feLlmProvider(squadProvider) : undefined
  const applyProvider = (s: AgentSpec): AgentSpec => {
    if (!squadProvider || !laneFor) return s
    const models = laneFor.models ?? []
    const model = models.some((m) => m.id === s.model)
      ? s.model
      : (feDefaultModel(squadProvider) ?? models[0]?.id ?? s.model)
    return { ...s, engine: laneFor.engine, model }
  }

  const onInstantiate = async () => {
    // Send the explicit list whenever a provider is pinned (so the lane rewrite
    // lands) OR the roster was edited; otherwise let the backend run canonical.
    const overrides: AgentSpec[] | undefined =
      isCanonical && !squadProvider
        ? undefined
        // Pinned agents keep the provider the operator chose in Customize; the
        // rest follow the squad-wide default.
        : selected.map((e) => (e.providerPinned ? e.spec : applyProvider(e.spec)))
    await run(template, overrides)
  }

  return (
    <div className="space-y-6 pb-4">
      <Button variant="ghost" size="sm" asChild className="-ml-2">
        <Link to={ws('templates')}><Icon icon={ArrowLeft} size="sm" className="mr-2" />All templates</Link>
      </Button>

      {/* Hero — what this squad is, before any form fields. */}
      <header className="space-y-4">
        <div className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-signature-tint text-signature">
            <Icon icon={Bot} size="lg" />
          </div>
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold leading-tight tracking-tight">{template.name}</h1>
            <p className="text-sm text-muted-foreground">{template.tagline}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Badge variant="secondary">
            {spec.agents.length} {spec.agents.length === 1 ? 'agent' : 'agents'}
          </Badge>
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Icon icon={Shield} size="xs" />
            {autonomyHint(spec.proposedAutonomy)}
          </span>
        </div>
        {spec.summary && (
          <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">{spec.summary}</p>
        )}
      </header>

      {!connectorsLoading && !hasLlmConnector && <NoLlmConnectorBanner />}

      {activeProviders.length > 0 && (
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface-2/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2.5">
            <Icon icon={Cpu} size="sm" className="mt-0.5 shrink-0 text-muted-foreground" />
            <div className="space-y-0.5">
              <p className="text-sm font-medium">LLM provider</p>
              <p className="text-xs text-muted-foreground">
                The default for every agent in this squad. Override any individual agent under its
                Customize → Runs on.
              </p>
            </div>
          </div>
          <SimpleSelect
            value={squadProvider}
            onValueChange={setSquadProviderChoice}
            options={activeProviders.map((k) => ({ value: k, label: feLlmProvider(k)?.displayName ?? k }))}
            className="w-full shrink-0 sm:w-52"
          />
        </div>
      )}

      <SquadEditor entries={entries} onChange={handleChange} providers={activeProviders} customModels={customModels} squadProvider={squadProvider} />

      {/* Sticky action bar — the primary action is always one glance away. */}
      <div className="sticky bottom-4 z-sticky">
        <div className="flex flex-col gap-3 rounded-lg border border-border bg-surface-2/95 px-4 py-3 shadow-lg backdrop-blur sm:flex-row sm:items-center sm:justify-between">
          {result ? (
            <div aria-live="polite" className="contents">
              {result.failed.length > 0 ? (
                <StateBanner
                  tone="warning"
                  title={`${result.failed.length} agent${result.failed.length === 1 ? '' : 's'} failed to create`}
                  body={`Created ${result.created.length} of ${selected.length}. Failed: ${result.failed.map((f) => f.badge).join(', ')}.`}
                />
              ) : (
                <p className="flex items-start gap-2 text-sm">
                  <Icon icon={CheckCircle2} size="sm" className="mt-0.5 text-success" />
                  <span>Created {result.created.length} of {selected.length} agents.</span>
                </p>
              )}
              <Button variant="default" onClick={() => navigate(ws('manage/agents'))} className="shrink-0">
                View agents
              </Button>
            </div>
          ) : (
            <>
              <p className="text-sm">
                <span className="font-medium text-foreground">{selected.length}</span>
                <span className="text-muted-foreground"> of {entries.length} agents selected</span>
                {selected.length === 0 ? (
                  <span className="ml-2 text-xs text-muted-foreground">· pick at least one to continue</span>
                ) : (
                  !canInstantiate && (
                    <span className="ml-2 text-xs text-warning">· each one needs a name and a role</span>
                  )
                )}
              </p>
              <div className="flex items-center gap-2">
                {dirty && (
                  <Button variant="ghost" size="sm" onClick={handleReset}>
                    Reset to template
                  </Button>
                )}
                <Button
                  variant="default"
                  onClick={onInstantiate}
                  disabled={!canInstantiate || isInstantiating}
                  className="shrink-0"
                >
                  {isInstantiating ? (
                    <>
                      <Spinner size="sm" className="mr-2" />
                      Creating {selected.length}…
                    </>
                  ) : (
                    <>
                      <Icon icon={Rocket} className="mr-2" />
                      Add {selected.length} {selected.length === 1 ? 'agent' : 'agents'} to workspace
                      {dirty && <span className="ml-2 text-xs opacity-70">(edited)</span>}
                    </>
                  )}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// Plain-language summary of the template's proposed autonomy posture (a
// per-action-class dial). We collapse it to one honest sentence for the hero;
// the full dial lives on the Autonomy page after the squad is created.
function autonomyHint(posture: SquadTemplateSpec['proposedAutonomy']): string {
  const levels = Object.values(posture)
  if (levels.length === 0) return 'Sensitive actions wait for your approval'
  const gated = levels.filter((l) => l === 'suggest' || l === 'one-click').length
  if (gated === levels.length) return 'Every action waits for your approval'
  if (gated === 0) return 'Agents act on their own'
  return 'Sensitive actions wait for your approval'
}

// Project the workspaces-api AgentTemplateSpec onto the wire AgentSpec the
// editor + endpoint speak. They're nearly identical — this is just a
// shape-narrowing copy so the editor isn't bound to the template type.
function agentSpecFromTemplate(t: AgentTemplateSpec): AgentSpec {
  return {
    badge: t.badge,
    role: t.role,
    model: t.model,
    engine: t.engine,
    type: t.type,
    expertise: [...t.expertise],
    skills: t.skills ? [...t.skills] : undefined,
    personality: t.personality
      ? { tone: t.personality.tone, traits: [...t.personality.traits] }
      : undefined,
    goals: t.goals ? [...t.goals] : undefined,
    contactFor: t.contactFor,
    instructions: t.instructions,
  }
}
