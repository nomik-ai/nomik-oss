import { useState } from 'react'
import { AlertCircle, Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { Icon,
  Badge,
  Button,
  Card,
  Checkbox,
  cn,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Field,
  Input,
  Label,
  SimpleSelect,
  Tag,
  Textarea,
} from '@nomik/ui'
import { feLlmProvider, feDefaultModel } from '@nomik/widgets/connectors/llmProviders'
import type { AgentSpec, AgentType } from '@/shared/types/agent'
import { AGENT_TYPES } from '@/shared/types/agent'
import { ProviderModelPicker, type RuntimeLane } from '@/features/agents/manage/components/ProviderModelPicker'
import type { ConnectedModel } from '@/features/agents/manage/hooks/useLlmConnectors'
import { providerForAgent } from '@/features/agents/manage/lib/providerRuntime'

// One agent in the editor. Carries the spec + whether the user has it
// selected for instantiation. Brand-new rows the user appended are flagged
// `isNew` so the row chrome can show "New" instead of "From template".
// `providerPinned` = the operator chose this agent's provider in Customize, so
// it opts OUT of the squad-wide default applied to everyone else.
export interface SquadEditorEntry {
  spec: AgentSpec
  selected: boolean
  isNew?: boolean
  providerPinned?: boolean
}

interface SquadEditorProps {
  entries: SquadEditorEntry[]
  onChange: (entries: SquadEditorEntry[]) => void
  /** Active LLM provider kinds — the per-agent picker's options. */
  providers: string[]
  /** Squad-wide default provider; an un-pinned agent runs on this. */
  squadProvider: string
  /** Per-kind model menus for editable-endpoint kinds (custom_llm / …), built
   *  from the workspace's bindings — passed straight to each per-agent picker. */
  customModels?: Record<string, ConnectedModel[]>
}

// Review-first roster drawn from a squad template. Each agent reads as a clean
// card — monogram, name, role, expertise tags — with an include/exclude
// checkbox. The full edit surface (type, model, engine, persona) hides behind a
// per-agent "Customize" disclosure so the default view stays scannable for
// non-technical operators. "Add agent" appends a brand-new, pre-opened row.
export function SquadEditor({ entries, onChange, providers, squadProvider, customModels }: SquadEditorProps) {
  const selectedCount = entries.filter((e) => e.selected).length

  const updateEntry = (index: number, next: Partial<SquadEditorEntry>) => {
    onChange(entries.map((e, i) => (i === index ? { ...e, ...next } : e)))
  }
  const updateSpec = (index: number, next: Partial<AgentSpec>) => {
    onChange(entries.map((e, i) => (i === index ? { ...e, spec: { ...e.spec, ...next } } : e)))
  }
  // Pin this agent to a specific provider/model — opts it out of the squad-wide
  // default and stamps the resolved (engine, model) lane onto the spec.
  const setProvider = (index: number, lane: RuntimeLane) => {
    onChange(
      entries.map((e, i) =>
        i === index ? { ...e, providerPinned: true, spec: { ...e.spec, engine: lane.engine, model: lane.model } } : e,
      ),
    )
  }
  const removeEntry = (index: number) => {
    onChange(entries.filter((_, i) => i !== index))
  }
  const addBlank = () => {
    onChange([...entries, { spec: blankAgentSpec(), selected: true, isNew: true }])
  }
  const setAllSelected = (selected: boolean) => {
    onChange(entries.map((e) => ({ ...e, selected })))
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-muted-foreground">
          {selectedCount} of {entries.length} included
        </h2>
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => setAllSelected(true)}>
            Select all
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setAllSelected(false)}>
            Select none
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        {entries.map((entry, i) => (
          <AgentRow
            // Key on position, not the (editable) name — keying on the name
            // remounts the row on every keystroke and steals input focus.
            key={i}
            entry={entry}
            providers={providers}
            customModels={customModels}
            squadProvider={squadProvider}
            onToggle={(selected) => updateEntry(i, { selected })}
            onSpecChange={(patch) => updateSpec(i, patch)}
            onProviderChange={(lane) => setProvider(i, lane)}
            onRemove={() => removeEntry(i)}
          />
        ))}
      </div>

      <Button type="button" variant="outline" size="sm" onClick={addBlank}>
        <Icon icon={Plus} size="sm" className="mr-2" />
        Add agent
      </Button>
    </section>
  )
}

function AgentRow({
  entry,
  providers,
  customModels,
  squadProvider,
  onToggle,
  onSpecChange,
  onProviderChange,
  onRemove,
}: {
  entry: SquadEditorEntry
  providers: string[]
  customModels?: Record<string, ConnectedModel[]>
  squadProvider: string
  onToggle: (selected: boolean) => void
  onSpecChange: (patch: Partial<AgentSpec>) => void
  onProviderChange: (lane: RuntimeLane) => void
  onRemove: () => void
}) {
  const { spec, selected, isNew } = entry
  const valid = spec.badge.trim().length >= 2 && spec.role.trim().length > 0
  // Open by default for brand-new rows and anything that still needs fixing —
  // the operator has to fill those in, so don't make them hunt for the editor.
  const [open, setOpen] = useState(() => Boolean(isNew) || !valid)

  const expertiseText = spec.expertise.join(', ')
  const goalsText = (spec.goals ?? []).join('\n')
  const traitsText = (spec.personality?.traits ?? []).join(', ')
  const tone = spec.personality?.tone ?? ''
  const shownExpertise = spec.expertise.slice(0, 4)
  const extraExpertise = spec.expertise.length - shownExpertise.length

  // What this agent WILL run on, shown in the picker so it's WYSIWYG: its own
  // pinned provider, else the squad-wide default (with that provider's matching
  // or default model). Editing the picker pins the agent to the chosen lane.
  const ownProvider = providerForAgent(spec.engine, spec.model) ?? ''
  const effProvider = entry.providerPinned ? ownProvider : (squadProvider || ownProvider)
  const effModel = (() => {
    if (entry.providerPinned || !effProvider) return spec.model
    const models = feLlmProvider(effProvider)?.models ?? []
    return models.some((m) => m.id === spec.model) ? spec.model : (feDefaultModel(effProvider) ?? spec.model)
  })()

  return (
    <Card className={cn('overflow-hidden', !selected && 'opacity-60')}>
      <Collapsible open={open} onOpenChange={setOpen}>
        {/* Summary row — scannable identity, no form fields. */}
        <div className="flex items-start gap-3 p-3">
          <Checkbox
            checked={selected}
            onCheckedChange={(v) => onToggle(!!v)}
            aria-label={`Include ${spec.badge || 'this agent'}`}
            className="mt-2"
          />
          <div
            className={cn(
              'flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
              spec.badge.trim() ? tintFor(spec.badge) : 'bg-muted text-muted-foreground',
            )}
            aria-hidden
          >
            {initials(spec.badge)}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className={cn('truncate font-medium', !spec.badge.trim() && 'text-muted-foreground')}>
                {spec.badge.trim() || 'Unnamed agent'}
              </span>
              <Badge variant={isNew ? 'secondary' : 'outline'} className="text-label-xs shrink-0">
                {isNew ? 'New' : 'From template'}
              </Badge>
            </div>
            <p className="truncate text-sm text-muted-foreground">
              {spec.role.trim() || 'No role set'}
            </p>
            {shownExpertise.length > 0 && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1">
                {shownExpertise.map((e) => (
                  <Tag key={e} tone="brand">{e}</Tag>
                ))}
                {extraExpertise > 0 && <Tag tone="neutral">+{extraExpertise}</Tag>}
              </div>
            )}
            {!valid && !open && (
              <p className="mt-1.5 flex items-center gap-1 text-xs text-warning">
                <Icon icon={AlertCircle} size="xs" />
                Needs a name and a role
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <CollapsibleTrigger className="rounded-md border border-border px-2 py-1 text-xs hover:bg-muted/50">
              <Icon icon={SlidersHorizontal} size="xs" className="mr-1" />
              Customize
            </CollapsibleTrigger>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onRemove}
              aria-label={`Remove ${spec.badge || 'this agent'}`}
            >
              <Icon icon={Trash2} size="sm" />
            </Button>
          </div>
        </div>

        {/* Edit surface — revealed on demand. */}
        <CollapsibleContent>
          <div className="space-y-4 border-t border-border bg-surface-2/40 p-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <Label htmlFor={`name-${spec.badge}`} className="text-xs">Name</Label>
                <Input
                  id={`name-${spec.badge}`}
                  value={spec.badge}
                  onChange={(e) => onSpecChange({ badge: e.target.value })}
                  placeholder="Agent name"
                />
              </Field>
              <Field>
                <Label htmlFor={`role-${spec.badge}`} className="text-xs">Role</Label>
                <Input
                  id={`role-${spec.badge}`}
                  value={spec.role}
                  onChange={(e) => onSpecChange({ role: e.target.value })}
                  placeholder="e.g. Backend engineer focused on Go"
                />
              </Field>
            </div>

            <Field>
              <Label htmlFor={`expertise-${spec.badge}`} className="text-xs">Expertise (comma-separated)</Label>
              <Input
                id={`expertise-${spec.badge}`}
                value={expertiseText}
                onChange={(e) =>
                  onSpecChange({
                    expertise: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                  })
                }
                placeholder="typescript, react, accessibility"
              />
            </Field>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <Label htmlFor={`type-${spec.badge}`} className="text-xs">Type</Label>
                <SimpleSelect
                  id={`type-${spec.badge}`}
                  value={spec.type}
                  onValueChange={(v) => onSpecChange({ type: v as AgentType })}
                  options={AGENT_TYPES.map((t) => ({ value: t, label: t }))}
                />
              </Field>
            </div>

            {/* Runs on — the same connected-provider dropdown as the agent card.
                Editing it pins this agent (it stops following the squad default). */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <Label className="text-xs">Runs on</Label>
                {entry.providerPinned && <Tag tone="signature">Pinned</Tag>}
              </div>
              <ProviderModelPicker
                providers={providers}
                customModels={customModels}
                value={{ provider: effProvider, model: effModel }}
                onChange={onProviderChange}
                idPrefix={`runtime-${spec.badge}`}
                emptyState={
                  <div className="rounded-md border border-dashed border-border px-3 py-2 text-sm text-muted-foreground">
                    No provider connected yet.
                  </div>
                }
              />
            </div>

            {/* Persona — shown inline so clicking Customize opens EVERYTHING
                (no second disclosure to hunt for). */}
            <div className="space-y-3 border-t border-border pt-3">
              <p className="text-xs font-medium text-muted-foreground">Persona — tone, traits, goals, instructions</p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field>
                    <Label htmlFor={`tone-${spec.badge}`} className="text-xs">Tone</Label>
                    <Input
                      id={`tone-${spec.badge}`}
                      value={tone}
                      onChange={(e) =>
                        onSpecChange({
                          personality: { tone: e.target.value, traits: spec.personality?.traits ?? [] },
                        })
                      }
                      placeholder="direct, warm, analytical, playful…"
                    />
                  </Field>
                  <Field>
                    <Label htmlFor={`traits-${spec.badge}`} className="text-xs">Traits (comma-separated)</Label>
                    <Input
                      id={`traits-${spec.badge}`}
                      value={traitsText}
                      onChange={(e) =>
                        onSpecChange({
                          personality: {
                            tone: spec.personality?.tone ?? '',
                            traits: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                          },
                        })
                      }
                      placeholder="pragmatic, calm-under-fire"
                    />
                  </Field>
                </div>
                <Field>
                  <Label htmlFor={`goals-${spec.badge}`} className="text-xs">Goals (one per line)</Label>
                  <Textarea
                    id={`goals-${spec.badge}`}
                    rows={2}
                    value={goalsText}
                    onChange={(e) =>
                      onSpecChange({
                        goals: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean),
                      })
                    }
                    placeholder={'Ship clean migrations\nKeep the CI gate green'}
                  />
                </Field>
                <Field>
                  <Label htmlFor={`contactFor-${spec.badge}`} className="text-xs">DM me about…</Label>
                  <Input
                    id={`contactFor-${spec.badge}`}
                    value={spec.contactFor ?? ''}
                    onChange={(e) => onSpecChange({ contactFor: e.target.value || undefined })}
                    placeholder="React performance, RLS policies, anything build-related"
                  />
                </Field>
                <Field>
                  <Label htmlFor={`instructions-${spec.badge}`} className="text-xs">Instructions</Label>
                  <Textarea
                    id={`instructions-${spec.badge}`}
                    rows={3}
                    value={spec.instructions ?? ''}
                    onChange={(e) => onSpecChange({ instructions: e.target.value || undefined })}
                    placeholder="Free-form persona instructions the worker bakes into every prompt."
                  />
                </Field>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  )
}

function blankAgentSpec(): AgentSpec {
  return {
    badge: '',
    role: '',
    model: 'claude-sonnet-4-6',
    engine: 'claude',
    type: 'task',
    expertise: [],
  }
}

// Two-letter monogram for the agent avatar: first + last initial, or the first
// two letters of a single-word name.
function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

// Stable soft-tint per agent so the roster reads as a set of distinct people,
// using the design-system -tint token pairs (no raw colors).
const AVATAR_TINTS = [
  'bg-signature-tint text-signature',
  'bg-brand-tint text-primary',
  'bg-info-tint text-info',
  'bg-success-tint text-success',
  'bg-warning-tint text-warning',
] as const

function tintFor(seed: string): string {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return AVATAR_TINTS[h % AVATAR_TINTS.length]
}
