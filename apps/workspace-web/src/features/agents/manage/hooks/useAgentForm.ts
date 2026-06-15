import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useForm, type UseFormReturn } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useMutation } from '@tanstack/react-query'
import { useAgents, useAgent } from './useAgents'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { useTemplates } from '@/features/templates/hooks/useTemplates'
import { feLlmProvider, feDefaultModel } from '@nomik/widgets/connectors/llmProviders'
import { AGENT_TYPES, AGENT_PRIORITIES } from '@/shared/types/agent'
import type { CreateAgentRequest } from '@/shared/types/agent'
import type { AgentTemplateSpec, FleetTemplate } from '@/features/templates/types'
import { toast } from 'sonner'
import { personaApi, PersonaVersionMismatchError } from '../api/personaApi'
import { providerForAgent } from '../lib/providerRuntime'
import { useLlmConnectors, type ConnectedModel } from './useLlmConnectors'
import { extractApiProblem } from '@/shared/api/extractError'

// Turn a create failure into one plain sentence. The most common gated cases
// (plan limit, model-tier) get a tailored line; everything else falls back to
// the server's problem detail.
function createErrorMessage(err: unknown): string {
  const { status, detail } = extractApiProblem(err, 'Something went wrong — try again.')
  if (status === 402) return "You've reached your plan's agent limit. Upgrade or remove an agent first."
  if (status === 422) return detail || 'That model or configuration was rejected.'
  return detail
}

// State + submit + template-apply logic for AgentForm. Owns the RHF form
// instance + the zod schema + the post-submit redirect. The page component
// renders FormField primitives against `form.control` and the PersonaPreview
// subscribes to `control` directly via useWatch (one subscription, one
// preview re-render per keystroke — the rest of the form stays still).
//
// Identity-collapse Phase 4: the 6 retired persona fields (skills / tone /
// traits / contactFor / goals / instructions) are GONE from the editable
// surface. The operator's surface is now: identityText (the free-text "who
// you are" blob, mig 021) + tags (comma-separated routing keywords). The
// platform's locked Voice / Coordination / Operating-Principles base supplies
// everything else. Template-apply concatenates the legacy structured fields
// into identityText so existing templates keep working.

const NAME_RE = /^[A-Za-z0-9 _-]+$/

export const agentFormSchema = z.object({
  templateId: z.string().optional().default(''),
  name: z
    .string()
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(100, 'Name must be 100 characters or fewer')
    .regex(NAME_RE, 'Letters, numbers, spaces, hyphens, or underscores only'),
  description: z.string().max(1000, 'Description must be 1000 characters or fewer').default(''),
  type: z.enum(AGENT_TYPES).default('task'),
  priority: z.enum(AGENT_PRIORITIES).default('medium'),
  model: z.string().max(128).default('claude-sonnet-4-6'),
  engine: z.string().max(32).default('claude'),
  /** LLM provider connector kind this agent runs on (anthropic / openai / …).
   *  Drives engine + the model menu, and is pinned as persona.provider on a
   *  direct create so runtime-api resolves the right binding. Empty when the
   *  workspace has no active LLM connector (the agent boots stuck-on-provider). */
  provider: z.string().max(64).default(''),
  /** 🧭 AUTO MODEL ROUTING — routing strategy (fleet-wide default 'auto'): 'auto' scales model +
   *  effort per task, 'eco' minimizes cost, 'fixed' pins `model`. Persisted as persona.modelMode;
   *  runtime maps it to AGENT_MODEL_MODE. */
  modelMode: z.enum(['auto', 'eco', 'fixed']).default('auto'),
  /** Free-text "who you are" — the editor's primary persona field. Bound to
   *  agents.identity_text (mig 021). Length capped to match the backend bound. */
  identityText: z.string().max(4096, 'Identity text must be 4096 characters or fewer').default(''),
  /** Comma-separated routing keywords. Bound to agents.tags. Empty → no
   *  routing signal beyond identityText word-overlap. */
  tags: z.string().default(''),
  /** Machine-routing skills (agents.skills TEXT[], GIN-indexed) — what the
   *  Workflow agent_task selector matches against. A first-class array (the
   *  SkillsEditor chip input), distinct from the free-text `tags` and the
   *  identityText prose. */
  skills: z.array(z.string().trim().min(1).max(64)).max(64).default([]),
})

export type AgentFormValues = z.infer<typeof agentFormSchema>

const DEFAULT_VALUES: AgentFormValues = {
  templateId: '',
  name: '',
  description: '',
  type: 'task',
  priority: 'medium',
  model: 'claude-sonnet-4-6',
  engine: 'claude',
  provider: '',
  modelMode: 'auto',
  identityText: '',
  tags: '',
  skills: [],
}

const parseList = (s: string, sep: string | RegExp = ','): string[] =>
  s.split(sep).map((x) => x.trim()).filter(Boolean)

/** Concat a template spec's legacy structured fields into one identity_text
 *  paragraph. Mirrors agents-api CreateAgentUseCase.composeIdentityFromSpec
 *  so the same template renders the same identity on both sides of the wire. */
function composeIdentityFromSpec(spec: AgentTemplateSpec): string {
  const parts: string[] = []
  if (spec.personality?.traits?.length || spec.personality?.tone) {
    const traits = (spec.personality?.traits ?? []).filter(Boolean).join(', ')
    const tone = spec.personality?.tone || ''
    parts.push(`Personality: ${[traits, tone && `Tone: ${tone}`].filter(Boolean).join('. ')}.`)
  }
  if (spec.expertise?.length) parts.push(`Expertise: ${spec.expertise.filter(Boolean).join(', ')}.`)
  if (spec.skills?.length) parts.push(`Skills: ${spec.skills.filter(Boolean).join(', ')}.`)
  if (spec.goals?.length) parts.push(`Goals: ${spec.goals.filter(Boolean).join(', ')}.`)
  if (spec.contactFor) parts.push(`Contact you for: ${spec.contactFor}.`)
  if (spec.instructions) parts.push(String(spec.instructions))
  return parts.join('\n')
}

export interface UseAgentFormResult {
  form: UseFormReturn<AgentFormValues>
  isEdit: boolean
  agentTemplates: FleetTemplate[]
  applyTemplate: (tplId: string) => void
  /** Pin the agent to an active LLM provider connector — sets provider + engine,
   *  and resets the model to that provider's default unless the current model
   *  already belongs to it. The form's single entry point for provider choice. */
  selectProvider: (kind: string) => void
  /** Distinct active LLM provider kinds in the workspace (the picker's options). */
  activeProviders: string[]
  /** Per-kind model menus for editable-endpoint kinds (custom_llm / …), built
   *  from the workspace's bindings. Passed straight to the "Runs on" picker. */
  customModels: Record<string, ConnectedModel[]>
  /** False → render the NoLlmConnectorBanner (create mode). */
  hasLlmConnector: boolean
  /** Connectors query still in flight — suppress the banner until resolved. */
  connectorsLoading: boolean
  onSubmit: (e?: React.BaseSyntheticEvent) => void
  cancelHref: string
  isCreating: boolean
  isUpdating: boolean
  /** Surfaced UI error from the persona PATCH path — non-null on 412
   *  (someone else updated this persona since you opened it). The form
   *  stays mounted so the operator can refresh + retry. */
  personaError: string | null
}

export function useAgentForm(id: string | undefined): UseAgentFormResult {
  const isEdit = !!id
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const workspaceId = useWorkspaceStore((s) => s.currentWorkspace?.id)
  const { createAgent, updateAgent, isCreating, isUpdating } = useAgents()
  const { data: existing } = useAgent(id || '')
  const [personaError, setPersonaError] = useState<string | null>(null)

  // Identity-collapse F2: the persona-PATCH path is concurrency-checked via
  // If-Match. We stash the version we OPENED with so we can detect another
  // writer landing in between (an MCP `update_persona` call from Nomik, or
  // another operator session). agents-api's getById already returns
  // personaVersion (toPublicData() addition in P2a), so we read it from there
  // rather than a second GET against workspaces-api.
  const personaPatch = useMutation({
    mutationFn: async (input: { identityText: string }) => {
      if (!workspaceId || !id) throw new Error('workspaceId + agentId required for persona PATCH')
      return personaApi.patch({
        workspaceId,
        agentId: id,
        identityText: input.identityText,
        ifMatch: existing?.personaVersion ?? null,
        reason: 'console-web edit form',
      })
    },
  })

  const { data: agentTemplates = [] } = useTemplates({ kind: 'agent', availableOnly: true })
  const { activeProviders, hasLlmConnector, customModels, isLoading: connectorsLoading } = useLlmConnectors()

  const form = useForm<AgentFormValues>({
    resolver: zodResolver(agentFormSchema),
    defaultValues: DEFAULT_VALUES,
    mode: 'onBlur',
  })

  // Point the agent at a real LLM connector. Sets provider + the engine lane,
  // and re-defaults the model UNLESS the current model already belongs to the
  // provider (so applying a Sonnet template then auto-selecting Anthropic keeps
  // Sonnet, but falling back to Groq swaps in a Groq model).
  const selectProvider = (kind: string) => {
    const prov = feLlmProvider(kind)
    // Editable-endpoint kinds (custom_llm / …) list the workspace's own bound
    // models; the static catalog can't enumerate them. For everything else the
    // catalog is the source. Engine rides on the chosen model for custom
    // endpoints (it was set at connect time), else the kind's catalog engine.
    const custom = customModels[kind]
    const models: ConnectedModel[] = custom && custom.length > 0
      ? custom
      : (prov?.models ?? []).map((m) => ({ id: m.id, label: m.label, engine: prov?.engine }))
    const currentModel = form.getValues('model')
    const keepModel = models.some((m) => m.id === currentModel)
    const model = keepModel ? currentModel : (models[0]?.id ?? feDefaultModel(kind) ?? '')
    const engine = models.find((m) => m.id === model)?.engine ?? prov?.engine ?? 'claude'
    form.setValue('provider', kind, { shouldDirty: true })
    form.setValue('engine', engine, { shouldDirty: true })
    form.setValue('model', model, { shouldDirty: true })
  }

  // Create mode: once the workspace's active connectors resolve, default the
  // provider to the first active one so the common single-connector workspace
  // needs zero clicks. Runs once (guarded on empty provider) and never on edit
  // or once the operator/template has chosen.
  const activeKey = activeProviders.join('|')
  useEffect(() => {
    if (isEdit || connectorsLoading || activeProviders.length === 0) return
    // Only fill an UNSET provider — never override a template- or operator-chosen
    // one. (No templateId guard: if a template was applied before connectors
    // resolved, its reconcile was a no-op, so we still want to default here.)
    if (form.getValues('provider')) return
    selectProvider(activeProviders[0])
    // selectProvider + form are stable for this purpose; re-run only when the
    // active-connector set changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, connectorsLoading, activeKey])

  // Hydrate from the existing agent on edit. Identity-collapse Phase 4:
  // pre-fill identityText from the agent row (NULL → empty, "force re-edit"
  // signal for specialists whose old fields were stripped by mig 021).
  useEffect(() => {
    if (!existing) return
    form.reset({
      ...DEFAULT_VALUES,
      name: existing.name,
      // description is nullable on the row; the form field is a non-null string
      // (Zod default '') — coalesce so values.description.trim() can't crash on save.
      description: existing.description ?? '',
      type: existing.type,
      priority: existing.priority,
      identityText: existing.identityText ?? '',
      tags: (existing.tags ?? []).join(', '),
      skills: existing.skills ?? [],
    })
  }, [existing, form])

  // Template-apply: fold the spec's structured fields into identityText.
  const applyTemplate = (tplId: string) => {
    if (!tplId) {
      form.setValue('templateId', '', { shouldDirty: true })
      return
    }
    const tpl = agentTemplates.find((t) => t.id === tplId)
    if (!tpl) return
    const spec = tpl.spec as unknown as AgentTemplateSpec
    const current = form.getValues()
    form.reset({
      ...current,
      templateId: tplId,
      name: current.name.trim() || spec.badge,
      description: spec.role,
      type: spec.type ?? current.type,
      model: spec.model ?? current.model,
      engine: spec.engine ?? current.engine,
      // Identity text: keep operator's edit if non-empty; otherwise fold the spec's structured fields.
      identityText: current.identityText.trim() || composeIdentityFromSpec(spec),
      // Tags: keep operator's edit if non-empty; otherwise inherit the spec's expertise.
      tags: current.tags.trim() || (spec.expertise?.join(', ') ?? ''),
      // Skills: keep operator's edits if any; otherwise inherit the spec's skills array (the
      // backend's CreateAgentUseCase persists spec.skills the same way → parity on both sides).
      skills: current.skills.length ? current.skills : (spec.skills ?? []),
    })
    // Reconcile the provider against what the workspace actually has connected.
    // If the template's model maps to an active provider, keep it; otherwise
    // fall back to the first active provider (selectProvider swaps the model to
    // that provider's default). No active connectors → leave provider empty and
    // let the banner warn.
    const derived = providerForAgent(spec.engine, spec.model)
    if (derived && activeProviders.includes(derived)) selectProvider(derived)
    else if (activeProviders.length > 0) selectProvider(activeProviders[0])
  }

  const submit = form.handleSubmit(async (values) => {
    if (isEdit && id) {
      setPersonaError(null)
      // Edit-mode submit splits across two services:
      //   1. PUT /api/agents/:id        (agents-api) — name/description/priority
      //   2. PATCH /v1/.../persona      (workspaces-api) — identityText (only when changed),
      //      with If-Match against the version we opened with.
      // Run them sequentially so a 412 on persona doesn't leave name/desc half-updated in
      // the operator's mental model — the agents-api UPDATE landing first is the visible
      // change; the persona PATCH is the "also save my identity" addendum.
      updateAgent(
        {
          id,
          name: values.name.trim(),
          ...(values.description.trim() ? { description: values.description.trim() } : {}),
          priority: values.priority,
          // Skills (gap 3.5 edit path) — always sent so clearing the last chip persists.
          skills: values.skills,
        },
        {
          onSuccess: async () => {
            const newIdentity = values.identityText.trim()
            const oldIdentity = (existing?.identityText ?? '').trim()
            if (newIdentity === oldIdentity) {
              navigate(ws(`agents/${id}`))
              return
            }
            try {
              await personaPatch.mutateAsync({ identityText: newIdentity || null as unknown as string })
              navigate(ws(`agents/${id}`))
            } catch (err) {
              if (err instanceof PersonaVersionMismatchError) {
                setPersonaError(err.message)
                return
              }
              const detail = err instanceof Error ? err.message : 'persona save failed'
              setPersonaError(detail)
            }
          },
        },
      )
      return
    }

    const tagList = parseList(values.tags)
    const payload: CreateAgentRequest = {
      name: values.name.trim(),
      type: values.type,
      priority: values.priority,
      tags: tagList,
      ...(values.skills.length ? { skills: values.skills } : {}),
      ...(values.description.trim() ? { description: values.description.trim() } : {}),
      ...(values.model.trim() ? { model: values.model.trim() } : {}),
      ...(values.engine.trim() ? { engine: values.engine.trim() } : {}),
      // Pin the LLM provider on a DIRECT create so runtime-api resolves the
      // right binding (covers the openai-compatible top-20, not just the
      // claude lane). On a template create the spec's (engine, model) already
      // carries the lane and the merge takes persona wholesale, so we skip the
      // pin there to avoid clobbering the template's persona.
      // 🧭 AUTO MODEL ROUTING — persist the routing strategy alongside the provider pin so
      // runtime-api maps persona.modelMode → AGENT_MODEL_MODE (auto/eco/fixed).
      ...(values.provider && !values.templateId ? { persona: { provider: values.provider, modelMode: values.modelMode } } : {}),
      ...(values.identityText.trim() ? { identityText: values.identityText.trim() } : {}),
      ...(values.templateId ? { templateId: values.templateId } : {}),
    }

    createAgent(payload, {
      onSuccess: (agents) => {
        const created = Array.isArray(agents) ? agents[0] : undefined
        // Plain confirmation + an honest next-step: an agent created without a
        // provider is real but inert until the workspace connects one (the
        // reconciler brings it online automatically the moment you do).
        toast.success(`${created?.name ?? values.name.trim()} created`, {
          description: hasLlmConnector
            ? 'Coming online now.'
            : 'Connect a provider to bring it online.',
        })
        navigate(ws('manage/agents'))
      },
      onError: (err) => {
        toast.error('Could not create agent', { description: createErrorMessage(err) })
      },
    })
  })

  return {
    form,
    isEdit,
    agentTemplates,
    applyTemplate,
    selectProvider,
    activeProviders,
    customModels,
    hasLlmConnector,
    connectorsLoading,
    onSubmit: submit,
    cancelHref: ws('manage/agents'),
    isCreating,
    isUpdating: isUpdating || personaPatch.isPending,
    personaError,
  }
}
