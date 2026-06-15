import { useState } from 'react'
import { ArrowRight, Sparkles } from 'lucide-react'
import { Icon, Button, Badge, Checkbox, Spinner, TooltipHint } from '@nomik/ui'
import { feLlmProvider } from '@nomik/widgets/connectors/llmProviders'
import { providerForAgent } from '@/features/agents/manage/lib/providerRuntime'
import { useInstantiateTemplate } from '../hooks/useInstantiateTemplate'
import type { InstantiateResult } from '../api/instantiateTemplate'
import type { FleetTemplate } from '../types'

interface Props {
  template: FleetTemplate
  ctaLabel?: string
  onComplete: (result: InstantiateResult) => void
}

// The workspace default lane — what Nomik (the oracle) runs on (OracleSeeder).
// During onboarding the operator hasn't connected their own provider yet, so
// every template agent that sits on this lane is shown as "Auto" rather than a
// fixed model/provider the user never chose. They pick a real provider later.
const DEFAULT_ENGINE = 'claude'
const DEFAULT_MODEL = 'claude-sonnet-4-6'

// A blank/legacy engine is the claude lane (the seed + template default).
const isDefaultLane = (engine?: string, model?: string): boolean =>
  (engine ?? DEFAULT_ENGINE).toLowerCase() === DEFAULT_ENGINE && (model ?? DEFAULT_MODEL) === DEFAULT_MODEL

// Compact model label from the catalog ("Claude Haiku 4.5 — fastest / cheapest"
// → "Claude Haiku 4.5"), falling back to the raw wire id.
const modelLabel = (engine?: string, model?: string): string => {
  if (!model) return DEFAULT_MODEL
  const kind = providerForAgent(engine, model)
  const opt = kind ? feLlmProvider(kind)?.models.find((m) => m.id === model) : undefined
  return (opt?.label ?? model).split(' — ')[0]
}

// Provider display name — only when it deviates from the default (Anthropic).
const nonDefaultProvider = (engine?: string, model?: string): string | null => {
  const kind = providerForAgent(engine, model)
  if (!kind || kind === 'anthropic') return null
  return feLlmProvider(kind)?.displayName ?? kind
}

// What an agent runs on, shown per row. Hidden behind "Auto" while it sits on
// the workspace default (same as Nomik) — only a deliberate template deviation
// (e.g. a cheap Haiku monitor, or a non-Anthropic lane) surfaces a concrete
// chip. The operator switches models later in Manage once a provider is
// connected; onboarding never pins a provider the user didn't choose.
function AgentRuntimeTag({ engine, model }: { engine?: string; model?: string }) {
  if (isDefaultLane(engine, model)) {
    return (
      <TooltipHint label="Runs on the workspace default — Claude Sonnet 4.6, same as Nomik. Connect your own provider later to choose a model.">
        <Badge variant="outline" className="gap-1 text-label-xs text-muted-foreground">
          <Icon icon={Sparkles} size="xs" />
          Auto
        </Badge>
      </TooltipHint>
    )
  }
  const provider = nonDefaultProvider(engine, model)
  return (
    <div className="flex items-center gap-1.5">
      {provider && <Badge variant="outline" className="text-label-xs">{provider}</Badge>}
      <Badge variant="secondary" className="text-label-xs">{modelLabel(engine, model)}</Badge>
    </div>
  )
}

// Onboarding's per-agent picker: every agent in the squad gets an
// include/exclude checkbox (all pre-checked). Only the selected subset is
// instantiated — the backend accepts a hand-picked `agents` override, so
// deselecting an agent simply means it isn't created. No inline editing here;
// the gallery's SquadEditor owns the heavier customize-and-add flow.
export function SquadPicker({ template, ctaLabel, onComplete }: Props) {
  const { run, isInstantiating } = useInstantiateTemplate()
  const agents = template.spec.agents
  const [selected, setSelected] = useState<Set<string>>(() => new Set(agents.map((a) => a.badge)))

  const toggle = (badge: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(badge)) next.delete(badge)
      else next.add(badge)
      return next
    })
  const allOn = selected.size === agents.length
  const setAll = (on: boolean) => setSelected(on ? new Set(agents.map((a) => a.badge)) : new Set())

  const count = selected.size
  const onCreate = async () => {
    const res = await run(template, agents.filter((a) => selected.has(a.badge)))
    onComplete(res)
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{count} of {agents.length} selected</p>
        <Button variant="ghost" size="sm" onClick={() => setAll(!allOn)}>
          {allOn ? 'Clear all' : 'Select all'}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Agents run on the workspace default model (same as Nomik) until you connect your own
        provider — you can change any agent's model later in Manage.
      </p>
      <div className="space-y-1.5">
        {agents.map((a) => (
          <label
            key={a.badge}
            className="flex items-center gap-3 border-b border-border py-2 last:border-0 cursor-pointer"
          >
            <Checkbox
              checked={selected.has(a.badge)}
              onCheckedChange={() => toggle(a.badge)}
              aria-label={`Include ${a.badge}`}
            />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{a.badge}</p>
              <p className="text-xs text-muted-foreground truncate">{a.role}</p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <AgentRuntimeTag engine={a.engine} model={a.model} />
            </div>
          </label>
        ))}
      </div>
      <Button variant="default" onClick={onCreate} disabled={isInstantiating || count === 0}>
        {isInstantiating ? (
          <>
            <Spinner size="sm" className="mr-2" />
            Creating {count} agent{count === 1 ? '' : 's'}…
          </>
        ) : (
          <>
            {ctaLabel ?? `Create ${count} agent${count === 1 ? '' : 's'}`}
            <Icon icon={ArrowRight} size="sm" className="ml-2" />
          </>
        )}
      </Button>
    </div>
  )
}
