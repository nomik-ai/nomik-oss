import { Field, Label, SimpleSelect } from '@nomik/ui'
import { feLlmProvider, feDefaultModel } from '@nomik/widgets/connectors/llmProviders'
import { ProviderLogo } from '@/features/connectors/manage/components/ProviderLogo'
import type { ConnectorKind } from '@/features/connectors/manage/api/connectionsApi'
import type { ConnectedModel } from '../hooks/useLlmConnectors'

// The single "Runs on" control — provider + model. Replaces the three
// divergent provider pickers that used to live in AgentForm (form fields),
// SwitchProviderDialog (radio + select), and the squad-template page. One
// concept, one place that derives the (engine, model) lane from the descriptor.
//
// Controlled: the parent stores whatever it likes (RHF fields, local state),
// passes the current {provider, model}, and gets the full resolved lane back on
// every change so it never has to recompute the engine or the default model.

export interface RuntimeLane {
  provider: string
  engine: string
  model: string
}

interface ProviderModelPickerProps {
  /** Active LLM provider kinds the workspace can pick from. */
  providers: string[]
  value: { provider: string; model: string }
  onChange: (lane: RuntimeLane) => void
  idPrefix?: string
  disabled?: boolean
  /** Rendered in place of the provider select when `providers` is empty. */
  emptyState?: React.ReactNode
  className?: string
  /** Per-kind model menus for editable-endpoint kinds (custom_llm / self_hosted
   *  / azure_openai), built from the workspace's bindings (see useLlmConnectors).
   *  When present for the selected provider, these REPLACE the static catalog
   *  models — the only way a custom endpoint's model(s) appear at all, since the
   *  catalog can't enumerate operator-supplied models. */
  customModels?: Record<string, ConnectedModel[]>
  /** 🧭 AUTO MODEL ROUTING — when `onAutoChange` is provided, an "Auto" switch is rendered. Auto
   *  on ⇒ the agent scales model + reasoning effort PER TURN within the chosen provider's lane
   *  (the model select is disabled; `value.model` is kept as the provider's default anchor). 'fixed'
   *  ⇒ the model select pins a specific model. Other consumers omit these props → no selector. */
  mode?: 'auto' | 'eco' | 'fixed'
  onModeChange?: (mode: 'auto' | 'eco' | 'fixed') => void
}

export function ProviderModelPicker({
  providers,
  value,
  onChange,
  idPrefix = 'runtime',
  disabled,
  emptyState,
  className,
  customModels,
  mode,
  onModeChange,
}: ProviderModelPickerProps) {
  const modeEnabled = !!onModeChange
  const effectiveMode: 'auto' | 'eco' | 'fixed' = mode ?? 'auto'
  const isFixed = !modeEnabled || effectiveMode === 'fixed'
  // Brand logo + name in the option label — Radix mirrors the selected item's
  // content into the trigger, so the closed select shows the logo too (the
  // "who runs on what" glance the card relied on, now built into the control).
  const providerOptions = providers.map((k) => ({
    value: k,
    label: (
      <span className="flex items-center gap-2">
        <ProviderLogo kind={k as ConnectorKind} size={16} />
        {feLlmProvider(k)?.displayName ?? k}
      </span>
    ),
  }))
  // Editable-endpoint kinds (custom_llm / …) list the workspace's own bound
  // models; every other kind lists the static catalog. `modelsFor` unifies the
  // two so the rest of the control is source-agnostic.
  const modelsFor = (kind: string): ConnectedModel[] => {
    const custom = customModels?.[kind]
    if (custom && custom.length > 0) return custom
    return (feLlmProvider(kind)?.models ?? []).map((m) => ({ id: m.id, label: m.label }))
  }
  // A custom endpoint's engine was chosen at connect time, so it rides on the
  // selected model; fixed providers fall back to the catalog's kind engine.
  const engineFor = (kind: string, model: string): string =>
    modelsFor(kind).find((m) => m.id === model)?.engine || feLlmProvider(kind)?.engine || 'claude'

  const modelOptions = modelsFor(value.provider || 'anthropic').map((m) => ({
    value: m.id,
    label: m.label,
  }))

  // Provider change derives the engine lane + re-defaults the model, unless the
  // current model already belongs to the new provider (so picking the same
  // model across compatible providers is preserved).
  const handleProvider = (kind: string) => {
    const models = modelsFor(kind)
    const keepModel = models.some((m) => m.id === value.model)
    const model = keepModel ? value.model : (customModels?.[kind]?.[0]?.id ?? feDefaultModel(kind) ?? models[0]?.id ?? '')
    onChange({ provider: kind, engine: engineFor(kind, model), model })
  }
  const handleModel = (model: string) => {
    onChange({ provider: value.provider, engine: engineFor(value.provider, model), model })
  }

  return (
    <div className={className}>
      {modeEnabled && (
        <div className="mb-3 rounded-md border border-border bg-muted/30 px-3 py-2">
          <Label htmlFor={`${idPrefix}-mode`} className="text-sm font-medium">Model strategy</Label>
          <p className="mb-2 text-xs text-muted-foreground">
            How this agent picks its model — like Claude Code & GPT-5. <strong>Auto</strong> = best model + reasoning effort per task; <strong>Eco</strong> = cheapest that does the job; <strong>Pinned</strong> = always one model.
          </p>
          <SimpleSelect
            id={`${idPrefix}-mode`}
            value={effectiveMode}
            onValueChange={(m) => onModeChange?.(m as 'auto' | 'eco' | 'fixed')}
            options={[
              { value: 'auto', label: 'Auto — best model per task (recommended)' },
              { value: 'eco', label: 'Eco — cheapest model + effort that works' },
              { value: 'fixed', label: 'Pinned — always one model' },
            ]}
            disabled={disabled || providers.length === 0}
          />
        </div>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <Label htmlFor={`${idPrefix}-provider`} className="text-xs">Provider</Label>
          {providers.length > 0 ? (
            <SimpleSelect
              id={`${idPrefix}-provider`}
              value={value.provider}
              onValueChange={handleProvider}
              options={providerOptions}
              disabled={disabled}
              placeholder="Choose a provider"
            />
          ) : (
            emptyState ?? (
              <div className="rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
                No provider connected yet.
              </div>
            )
          )}
        </Field>
        <Field>
          <Label htmlFor={`${idPrefix}-model`} className="text-xs">Model</Label>
          {!isFixed ? (
            <div className="flex h-9 items-center rounded-md border border-dashed border-border px-3 text-sm text-muted-foreground">
              {effectiveMode === 'eco' ? 'Eco — cheapest per task' : 'Auto — scales per task'}
            </div>
          ) : (
            <SimpleSelect
              id={`${idPrefix}-model`}
              value={value.model}
              onValueChange={handleModel}
              options={modelOptions}
              disabled={disabled || modelOptions.length === 0 || providers.length === 0}
              placeholder="Choose a model"
            />
          )}
        </Field>
      </div>
    </div>
  )
}
