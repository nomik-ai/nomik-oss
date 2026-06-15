import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, Navigate } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { Button, LoadingState, TooltipHint, cn } from '@nomik/ui'
import { workspaceApi } from '@/features/workspaces/api/workspaceApi'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { setActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { useTemplates } from '@/features/templates/hooks/useTemplates'
import type { FleetTemplate } from '@/features/templates/types'
import type { InstantiateResult } from '@/features/templates/api/instantiateTemplate'
import {
  DEFAULT_AUTONOMY,
  type AutonomyClass, type AutonomyLevel, type AutonomyPosture,
} from '@/features/autonomy/types'
// TODO(session-7): replace `autonomyClient` with the per-workspace autonomy-
// save API the platform will expose. Today this is local-only (the autonomy
// page reads the same localStorage row).
import { autonomyClient } from '@/features/autonomy/api/autonomyClient'
import { Stepper } from '../components/Stepper'
import { useOnboardingState } from '../hooks/useOnboardingState'
import { seedFirstGoal, type SeedFirstGoalResult } from '../api/seedFirstGoal'
import { sendHandoffContext } from '../api/sendHandoffContext'
import { draftGoalFromDescription } from '../lib/proposeTemplate'
import { StepNameWorkspace, type StepNameWorkspaceValues } from '../components/steps/StepNameWorkspace'
import { StepPickTemplate } from '../components/steps/StepPickTemplate'
import { StepAutonomy } from '../components/steps/StepAutonomy'
import { StepFirstGoal } from '../components/steps/StepFirstGoal'
import { StepDone } from '../components/steps/StepDone'

const STEPS = ['Workspace', 'Template', 'Autonomy', 'Goal', 'Done']

// URL-addressable step slugs (index ↔ slug). Keeping the wizard's position in
// the path means each step is a real, refresh-stable, back/forward-able route
// (/onboarding/template, …). localStorage still persists the wizard's DATA + a
// resume point; the URL is the source of truth for WHICH step is showing.
const STEP_SLUGS = ['workspace', 'template', 'autonomy', 'goal', 'done'] as const
// -1 when the slug is missing (bare /onboarding) or unrecognised.
const slugToStep = (slug?: string): number =>
  STEP_SLUGS.indexOf((slug ?? '') as (typeof STEP_SLUGS)[number])
const stepPath = (step: number): string => `/onboarding/${STEP_SLUGS[step] ?? STEP_SLUGS[0]}`
const clamp = (n: number, lo: number, hi: number): number => Math.min(Math.max(n, lo), hi)

// A starter prompt the operator can accept or rewrite — D23 says the Oracle
// proposes; here, the picked template's tagline doubles as that suggestion so
// step 4 is never a blank text box.
const goalDraftFromTemplate = (t: FleetTemplate | null): string =>
  t ? `Help me ${t.tagline.replace(/\.$/, '').toLowerCase()}.` : ''

// Wizard orchestrator. Owns all state; dispatches to the right step component.
// Each step lives under ../components/steps/ as a single-concern presentational
// piece. State stays here (cross-step: template informs posture default, goal
// pre-fills from template tagline, etc.).
export function OnboardingPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // workspace-web's store adapter exposes the active workspace read-only; it
  // has no createWorkspace (creation is a write the adapter doesn't own), so
  // the wizard creates via workspaceApi directly and seeds the active id below.
  const { currentWorkspace } = useWorkspaceStore()
  const { state, ready, patch, complete, reset } = useOnboardingState()
  const { step: stepSlug } = useParams()
  // Programmatic step move = a route change; the rendered step is derived from
  // the URL below, and the resume mirror is kept by an effect.
  const go = useCallback((n: number) => navigate(stepPath(n)), [navigate])

  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [template, setTemplate] = useState<FleetTemplate | null>(null)
  const [posture, setPosture] = useState<AutonomyPosture>({ ...DEFAULT_AUTONOMY })
  const [result, setResult] = useState<InstantiateResult | null>(null)
  const [goal, setGoal] = useState('')
  const [seedingGoal, setSeedingGoal] = useState(false)
  const [goalResult, setGoalResult] = useState<SeedFirstGoalResult | null>(null)

  // Templates served from workspaces-api (backend-canonical catalog so Nomik
  // can browse the same list via S2S). The query needs an active workspace —
  // by step-pick-template the workspace has been created.
  const { data: templates = [] } = useTemplates({ kind: 'squad' })

  // Rehydrate UI state from the persisted wizard state once it's loaded.
  useEffect(() => {
    if (!ready) return
    if (state.templateId && !template && templates.length > 0) {
      const t = templates.find((x) => x.id === state.templateId)
      if (t) {
        setTemplate(t)
        setPosture(state.autonomyPosture ?? { ...t.spec.proposedAutonomy })
      }
    }
    if (state.firstGoal && !goal) setGoal(state.firstGoal)
  }, [ready, state.templateId, state.autonomyPosture, state.firstGoal, template, goal, templates])

  const workspaceId = currentWorkspace?.id ?? state.workspaceId
  // The URL drives which step renders, clamped to what the wizard data allows:
  //  • floor at 1 once a workspace exists (the create step is one-shot — no
  //    going "back" to mint a second workspace), and
  //  • ceil at the furthest step whose prerequisites are met (autonomy/goal/done
  //    need a picked template; otherwise those steps render blank).
  // A bare/unknown slug falls back to the persisted resume point.
  const rawStep = slugToStep(stepSlug)
  const minStep = state.workspaceId ? 1 : 0
  const maxStep = !state.workspaceId ? 0 : !state.templateId ? 1 : STEPS.length - 1
  const step = clamp(rawStep < 0 ? (state.step ?? 0) : rawStep, minStep, maxStep)

  // Mirror the rendered step back into the persisted wizard state so a later
  // bare /onboarding (or a return visit in a new tab) resumes here. One-way
  // URL → state; transitions navigate, this just records where we landed.
  useEffect(() => {
    if (!ready || stepSlug === undefined) return
    if (state.step === step) return
    patch({ step })
  }, [ready, stepSlug, step, state.step, patch])

  // Step 0 bounce: free-tier users who already own their max_workspaces get a
  // 402 on create. If the user lands here with a workspace already and no
  // in-progress wizard, send them to the workspace list. One-shot check (ref
  // guard) so a transient API blip doesn't loop them away.
  const bounceChecked = useRef(false)
  useEffect(() => {
    if (!ready) return
    if (step !== 0) return
    if (state.workspaceId) return
    if (bounceChecked.current) return
    bounceChecked.current = true
    workspaceApi.hasWorkspaces()
      .then(({ hasWorkspaces }) => {
        if (hasWorkspaces) navigate('/workspaces', { replace: true })
      })
      .catch(() => { /* let the user attempt the wizard; backend will gate */ })
  }, [ready, step, state.workspaceId, navigate])

  // ── Step actions (parent owns all writes) ──────────────────────────────

  const createWs = async (values: StepNameWorkspaceValues) => {
    setCreating(true); setError('')
    try {
      const { workspace: ws } = await workspaceApi.createWorkspace({
        name: values.name.trim(),
        ...(values.description.trim() ? { description: values.description.trim() } : {}),
        type: 'standard',
      })
      // Make the new workspace active so the X-Workspace-Id header + the store
      // adapter resolve it, and refresh the roster so currentWorkspace fills in.
      setActiveWorkspaceId(ws.id)
      void queryClient.invalidateQueries({ queryKey: ['my-workspaces'] })
      patch({ workspaceId: ws.id })
      go(1)
    } catch (err: unknown) {
      // Surface the backend's problem+json `detail` (e.g. "Principal at free-tier
      // limit: max_workspaces=1/1.") instead of axios's generic message.
      const body = (err as { response?: { data?: { detail?: string; title?: string } } } | undefined)?.response?.data
      const message = body?.detail || body?.title || (err instanceof Error ? err.message : 'Could not create workspace')
      setError(message)
    } finally {
      setCreating(false)
    }
  }

  const pickTemplate = useCallback((t: FleetTemplate) => {
    setTemplate(t)
    const newPosture = { ...t.spec.proposedAutonomy }
    setPosture(newPosture)
    patch({ templateId: t.id, autonomyPosture: newPosture })
  }, [patch])
  const onInstantiated = (res: InstantiateResult) => {
    setResult(res); go(2)
  }

  // Default-select the proven template once the user reaches step 1 with no
  // choice yet, so the master/detail main pane previews a squad immediately.
  // Engineering is the recommended default; fall back to the first available
  // squad that ships agents.
  useEffect(() => {
    if (!ready || step !== 1) return
    if (template || state.templateId) return
    if (templates.length === 0) return
    const def =
      templates.find((t) => t.available && t.name === 'Engineering') ??
      templates.find((t) => t.available && t.spec.agents.length > 0) ??
      templates.find((t) => t.available) ??
      null
    if (def) pickTemplate(def)
    // pickTemplate is a stable store action — React Compiler treats it as
    // such; including it in deps is harmless if Compiler stabilizes it,
    // and lets the Compiler optimize this component overall.
  }, [ready, step, state.templateId, template, templates, pickTemplate])

  const setLevel = (cls: AutonomyClass, level: AutonomyLevel) => {
    setPosture((prev) => {
      const next = { ...prev, [cls]: level }
      patch({ autonomyPosture: next })
      return next
    })
  }
  const savePostureAndAdvance = () => {
    if (workspaceId) autonomyClient.save(workspaceId, posture)
    // D26 — pre-fill the first goal from the founder's own words when they used the magic input,
    // else fall back to the template tagline (so step 4 is never a blank box either way).
    if (!goal) {
      const fromDesc = state.description ? draftGoalFromDescription(state.description) : ''
      setGoal(fromDesc || (template ? goalDraftFromTemplate(template) : ''))
    }
    go(3)
  }

  const submitGoal = async () => {
    const text = goal.trim()
    if (!text || !workspaceId) return
    setSeedingGoal(true)
    try {
      const r = await seedFirstGoal(workspaceId, text)
      setGoalResult(r)
      patch({
        firstGoal: text,
        firstGoalSeeded: r.goalCreated,
        firstGoalPosted: r.posted,
        firstGoalChannelId: r.channelId,
      })
      go(4)
    } finally {
      setSeedingGoal(false)
    }
  }
  const skipGoal = () => {
    patch({ firstGoal: goal.trim() || undefined, firstGoalPosted: false })
    go(4)
  }

  // gaps/12 A2 — both exits report what the wizard learned so Nomik's opening
  // references the chosen template/goal. Fire-and-forget (keepalive survives the
  // navigation); server-side msg-id dedup makes a double exit harmless. Read the
  // values BEFORE complete() in the callers — this only captures, never blocks.
  const publishHandoff = () => {
    if (!workspaceId) return
    const templateKind = template?.name ?? state.templateId
    sendHandoffContext(workspaceId, {
      ...(templateKind ? { templateKind } : {}),
      ...(state.description ? { description: state.description } : {}),
      goalSeeded: state.firstGoalSeeded ?? state.firstGoalPosted ?? false,
    })
  }

  // Cross-app handoff is now INTERNAL navigation: this wizard lives inside
  // workspace-web, so "done" routes straight into the new workspace's chat
  // (the global channel) rather than the old console→workspace-web redirect.
  const handOff = () => {
    publishHandoff()
    complete()
    if (workspaceId) {
      setActiveWorkspaceId(workspaceId)
      navigate(`/workspaces/${workspaceId}/c/global`)
    } else {
      navigate('/workspaces')
    }
  }
  // No dashboard route in workspace-web — the workspace index redirects to the
  // chat. "Go to workspace" lands on that index for a sensible second exit.
  const goToDashboard = () => {
    publishHandoff()
    complete()
    if (workspaceId) {
      setActiveWorkspaceId(workspaceId)
      navigate(`/workspaces/${workspaceId}`)
    } else {
      navigate('/workspaces')
    }
  }
  // next-UX 05b — the third exit: into the Context Genesis sweep, so the Oracle
  // starts with the founder's worlds already built. Same complete()+handoff as
  // the other exits; only the destination differs.
  const setupContext = () => {
    publishHandoff()
    complete()
    if (workspaceId) {
      setActiveWorkspaceId(workspaceId)
      navigate(`/workspaces/${workspaceId}/genesis`)
    } else {
      navigate('/workspaces')
    }
  }

  // Wait for the persisted state to load before painting steps — otherwise the
  // wizard flashes step 0 even when the user is mid-flow.
  if (!ready) {
    return <LoadingState block size="md" label="Loading wizard…" />
  }

  // Normalise the URL to the canonical slug for the resolved step: a bare
  // /onboarding resumes at the persisted step; an unknown or over-reach slug
  // snaps to the clamped step. Paint only once the path matches what we'll show.
  if (stepSlug !== STEP_SLUGS[step]) {
    return <Navigate to={stepPath(step)} replace />
  }

  return (
    <div className="min-h-screen bg-background">
      <div className={cn('mx-auto px-6 py-10 space-y-8', step === 1 ? 'max-w-4xl' : 'max-w-2xl')}>
        <div className="space-y-1">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h1 className="text-2xl font-bold">Set up your workspace</h1>
              <p className="text-muted-foreground">
                A few steps, then you'll meet the Oracle in chat.
              </p>
            </div>
            {state.startedAt && step > 0 && (
              <TooltipHint label="Start the wizard over">
                <Button variant="ghost" size="sm" onClick={() => { reset(); go(0) }}>
                  Restart
                </Button>
              </TooltipHint>
            )}
          </div>
        </div>
        <Stepper steps={STEPS} current={step} />

        {step === 0 && (
          <StepNameWorkspace creating={creating} error={error} onSubmit={createWs} />
        )}

        {step === 1 && (
          <StepPickTemplate
            templates={templates}
            template={template}
            result={result}
            currentWorkspaceName={currentWorkspace?.name}
            onPick={pickTemplate}
            onInstantiated={onInstantiated}
            onAdvance={() => go(2)}
            description={state.description ?? ''}
            onDescribe={(d) => patch({ description: d })}
          />
        )}

        {step === 2 && template && (
          <StepAutonomy
            template={template}
            posture={posture}
            onLevelChange={setLevel}
            onBack={() => go(1)}
            onContinue={savePostureAndAdvance}
          />
        )}

        {step === 3 && (
          <StepFirstGoal
            goal={goal}
            seedingGoal={seedingGoal}
            onGoalChange={setGoal}
            onBack={() => go(2)}
            onSkip={skipGoal}
            onSubmit={submitGoal}
          />
        )}

        {step === 4 && (
          <StepDone
            result={result}
            goalResult={goalResult}
            savedGoalDraft={state.firstGoal}
            currentWorkspaceName={currentWorkspace?.name}
            onOpenChat={handOff}
            onGoToDashboard={goToDashboard}
            onSetupContext={setupContext}
          />
        )}
      </div>
    </div>
  )
}
