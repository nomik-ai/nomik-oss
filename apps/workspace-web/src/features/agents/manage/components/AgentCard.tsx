import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { Button, Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, Icon, Spinner } from '@nomik/ui'
import { Pause, Play, Square, Pencil, ArrowLeftRight, Trash2, AlertTriangle, Plug, Moon, Sunrise, Archive } from 'lucide-react'
import { feLlmProvider, feDefaultModel } from '@nomik/widgets/connectors/llmProviders'
import { AgentStatusPill } from '@/shared/components/AgentStatusPill'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { useMemberContext } from '@/features/member-context/hooks/useMemberContext'
import type { Agent } from '@/shared/types/agent'
import { providerForAgent } from '../lib/providerRuntime'
import { useLlmConnectors } from '../hooks/useLlmConnectors'
import { useAgentActions } from '../hooks/useAgentActions'
import { ProviderModelPicker, type RuntimeLane } from './ProviderModelPicker'

// PR4.2 — an agent that's PG-active but has no runtime session is "stuck":
// usually the hire flow created the row but runtime-api 412'd because the
// workspace has no LLM connector. It looks green but can't receive or respond.
// Two honest sub-states:
//   • awaiting a provider (no connector) → Connect CTA (workspace-level fix).
//   • a connector exists, session still provisioning → "Starting…" + a manual
//     "Bring online" retry (the reconciler also heals it automatically).
// Oracles use Nomik's hosted credential, so a session-less Oracle is never a
// provider problem — drop them from the predicate.
function isStuckOnProvider(agent: Agent): boolean {
  if (agent.kind === 'oracle' || agent.role === 'oracle') return false
  // External-brain agents (frame 22) run on their own endpoint, never a workspace LLM connector — a
  // session-less one isn't "stuck on a provider", so it never shows the Connect-a-provider CTA.
  if (agent.engine === 'external') return false
  return agent.status === 'active' && !agent.runtimeSessionId
}

// Identity-collapse Phase 2: specialists with NULL identity_text need re-editing.
function needsIdentityReedit(agent: Agent): boolean {
  if (agent.kind === 'oracle') return false
  return !agent.identityText || agent.identityText.trim().length === 0
}

interface AgentCardProps {
  agent: Agent
}

// One self-contained card. It owns its lifecycle + provider-switch + delete
// mutations (via useAgentActions, scoped to THIS agent id) so a click only ever
// spins this card's buttons. Provider selection is inline (no dialog); Edit /
// Delete are inline buttons (no overflow menu). Card is a flex column so the
// footer's lifecycle actions pin to the bottom regardless of body height.
export function AgentCard({ agent }: AgentCardProps) {
  const ws = useWorkspacePath()
  const navigate = useNavigate()
  const { activeProviders, customModels, hasLlmConnector, isLoading: connectorsLoading } = useLlmConnectors()
  const { start, stop, pause, rest, wake, retire, recreate, remove } = useAgentActions(agent.id)
  const { data: memberCtx } = useMemberContext()
  const isAdmin = memberCtx?.profile.role === 'founder' || memberCtx?.profile.role === 'lead'

  const isOracle = agent.kind === 'oracle' || agent.role === 'oracle'
  // next-UX P4 frame 22 — an external-brain agent runs on an off-sandbox endpoint, not a workspace LLM
  // provider, so the provider picker doesn't apply (it shows a "brain: external" note instead).
  const isExternal = agent.engine === 'external'
  const stuck = isStuckOnProvider(agent)
  const awaitingProvider = stuck && !connectorsLoading && !hasLlmConnector
  const canStart = !stuck && (agent.status === 'stopped' || agent.status === 'paused')
  const canStop = !stuck && agent.status === 'active'
  const canPause = !stuck && agent.status === 'active'
  // Domain lifecycle gates. rest = park an active agent (persisted standby); wake =
  // rouse a resting one. retire = terminal decommission, admin-only and never on an
  // already-retired row (the server also gates it; this hides the affordance).
  const canRest = !stuck && agent.status === 'active'
  const canWake = agent.status === 'resting'
  const canRetire = isAdmin && agent.status !== 'retired'
  const isRetired = agent.status === 'retired'

  // Inline provider switch. `lane` is the staged selection; it seeds from the
  // agent's actual (engine, model) lane and re-syncs whenever that changes (e.g.
  // after a switch lands) or the connector set changes. The "Switch" button only
  // appears when the staged lane differs from what the agent runs on now.
  const current = providerForAgent(agent.engine, agent.model)
  const activeKey = activeProviders.join('|')
  const seedLane = (): RuntimeLane => {
    const provider = current && activeProviders.includes(current) ? current : (activeProviders[0] ?? current ?? '')
    return {
      provider,
      engine: feLlmProvider(provider)?.engine ?? agent.engine ?? 'claude',
      model: agent.model ?? feDefaultModel(provider) ?? '',
    }
  }
  const [lane, setLane] = useState<RuntimeLane>(seedLane)
  // 🧭 AUTO MODEL ROUTING — the agent's routing strategy (auto/eco/fixed); auto is the fleet default.
  const seedMode: 'auto' | 'eco' | 'fixed' = agent.modelMode ?? (agent.autoModel === false ? 'fixed' : 'auto')
  const [mode, setMode] = useState<'auto' | 'eco' | 'fixed'>(seedMode)
  // Re-seed the staged lane whenever the agent's actual lane (or the connector
  // set) changes — e.g. after a switch lands. React's "reset state on prop
  // change" pattern: a render-phase setState when the signature moves (no effect,
  // so no stale-closure dance and no re-render lag).
  const laneSig = `${agent.engine ?? ''}|${agent.model ?? ''}|${activeKey}|${seedMode}`
  const [seenSig, setSeenSig] = useState(laneSig)
  if (laneSig !== seenSig) {
    setSeenSig(laneSig)
    setLane(seedLane())
    setMode(seedMode)
  }
  const modeChanged = mode !== seedMode
  // In auto/eco mode the model is router-chosen, so a model change isn't a "switch"; provider still is.
  const laneChanged = !!lane.provider && (lane.provider !== (current ?? '') || (mode === 'fixed' && lane.model !== (agent.model ?? '')))

  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmRetire, setConfirmRetire] = useState(false)

  return (
    <Card className="flex h-full flex-col">
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="text-lg">
              <Link to={ws(`agents/${agent.id}`)} className="hover:underline">{agent.name}</Link>
            </CardTitle>
            <CardDescription className="mt-1 line-clamp-2">{agent.description}</CardDescription>
          </div>
          {/* Inline actions — no overflow menu. Delete asks for confirmation in
              place (two visible buttons) rather than a native popup. */}
          <div className="flex shrink-0 items-center gap-0.5">
            {confirmDelete ? (
              <>
                <Button
                  size="sm"
                  variant="destructive"
                  className="h-8 px-2 text-xs"
                  onClick={() => remove.mutate()}
                  disabled={remove.isPending}
                >
                  {remove.isPending ? <Spinner size="sm" className="mr-1" /> : <Icon icon={Trash2} className="mr-1 size-3.5" />}
                  Delete
                </Button>
                <Button size="sm" variant="ghost" className="h-8 px-2 text-xs" onClick={() => setConfirmDelete(false)} disabled={remove.isPending}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-foreground"
                  onClick={() => navigate(ws(`agents/${agent.id}/edit`))}
                  aria-label={`Edit ${agent.name}`}
                  title="Edit identity & priority"
                >
                  <Icon icon={Pencil} className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={() => setConfirmDelete(true)}
                  aria-label={`Delete ${agent.name}`}
                  title="Delete agent"
                >
                  <Icon icon={Trash2} className="size-4" />
                </Button>
              </>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="flex-1 space-y-3">
        {/* Status line — pill carries live state; type · priority as quiet meta. */}
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <AgentStatusPill agent={agent} awaitingProvider={awaitingProvider} />
          {isExternal && (
            <span
              className="inline-flex items-center gap-1 rounded-md border border-border bg-surface-2/40 px-1.5 py-0.5 text-code-xs font-medium text-foreground/80"
              title="This agent's brain runs on an external endpoint you connected (not a workspace LLM provider)."
            >
              <Icon icon={Plug} className="size-3" /> External
            </span>
          )}
          <span>{agent.type} · {agent.priority}</span>
        </div>

        {/* Provider — external-brain agents run on their own endpoint (no workspace LLM provider);
            Oracle is fixed to Nomik's hosted credential; everyone else gets the inline provider picker. */}
        {isExternal ? (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2/40 px-2 py-1 text-sm">
            <Icon icon={Plug} className="size-3.5 text-muted-foreground" />
            <span className="font-medium">External brain</span>
            <span className="text-muted-foreground">
              · {(agent.grantedTools?.length ?? 0)} tool{(agent.grantedTools?.length ?? 0) === 1 ? '' : 's'} granted
            </span>
          </div>
        ) : isOracle ? (
          <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-2/40 px-2 py-1 text-sm">
            <span className="font-medium">Nomik-hosted</span>
            <span className="text-muted-foreground">· managed</span>
          </div>
        ) : activeProviders.length > 0 ? (
          <div className="space-y-2">
            <ProviderModelPicker
              idPrefix={`agent-${agent.id}`}
              providers={activeProviders}
              customModels={customModels}
              value={{ provider: lane.provider, model: lane.model }}
              onChange={setLane}
              mode={mode}
              onModeChange={setMode}
              disabled={recreate.isPending}
            />
            {(laneChanged || modeChanged) && (
              <Button
                size="sm"
                variant="outline"
                className="w-full"
                onClick={() => recreate.mutate({ ...lane, modelMode: mode })}
                disabled={recreate.isPending}
                title="Recreate this agent's session with the selected model strategy (make-before-break — no downtime)."
              >
                {recreate.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={ArrowLeftRight} className="mr-2 size-4" />}
                {laneChanged
                  ? `Switch to ${feLlmProvider(lane.provider)?.displayName ?? lane.provider}`
                  : mode === 'fixed' ? `Pin to ${lane.model}` : mode === 'eco' ? 'Switch to Eco mode' : 'Switch to Auto mode'}
              </Button>
            )}
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-border px-2.5 py-2 text-sm text-muted-foreground">
            No provider connected —{' '}
            <Link to={ws('manage/providers')} className="font-medium text-foreground underline">connect one</Link>.
          </div>
        )}

        {/* tags is NOT NULL in the schema, but guard defensively: a single
            malformed/stale agent object must not crash the whole roster route. */}
        {(agent.tags?.length ?? 0) > 0 && (
          <p className="text-sm text-muted-foreground line-clamp-1">
            {agent.tags.map((t) => `#${t}`).join('  ')}
          </p>
        )}

        {needsIdentityReedit(agent) && (
          <div className="flex items-start gap-1.5 text-xs text-warning">
            <Icon icon={AlertTriangle} className="mt-0.5 size-3.5 shrink-0" />
            <span>No identity text — open Edit and write a short “who you are” to bring it back online.</span>
          </div>
        )}
      </CardContent>

      {/* Lifecycle — pinned to the bottom (Card is a flex column, content grows).
          Top row = run controls; the terminal Retire sits on its own quieter row.
          Loading is scoped to this card's own mutations. */}
      <CardFooter className="flex flex-col items-stretch gap-2">
        {confirmRetire ? (
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="destructive"
              className="flex-1"
              onClick={() => retire.mutate(undefined, { onSettled: () => setConfirmRetire(false) })}
              disabled={retire.isPending}
              title="Decommission this agent — terminates its session and marks it historical. Not reversible (recreate makes a fresh agent)."
            >
              {retire.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={Archive} className="mr-2 size-4" />}
              Retire permanently
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmRetire(false)} disabled={retire.isPending}>
              Cancel
            </Button>
          </div>
        ) : (
          <>
            <div className="flex gap-2">
              {awaitingProvider && (
                <Button asChild size="sm" className="flex-1">
                  <Link to={ws('manage/providers')} title="This workspace has no active LLM provider. Connecting one brings this agent (and the rest of the fleet) online automatically.">
                    <Icon icon={Plug} className="mr-2" />
                    Connect a provider
                  </Link>
                </Button>
              )}

              {stuck && !awaitingProvider && (
                <Button
                  variant="outline"
                  onClick={() => start.mutate()}
                  disabled={start.isPending}
                  size="sm"
                  className="flex-1"
                  title="Coming online automatically — click to retry now."
                >
                  {start.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={Play} className="mr-2" />}
                  Bring online
                </Button>
              )}

              {canStart && (
                <Button onClick={() => start.mutate()} disabled={start.isPending} size="sm" className="flex-1">
                  {start.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={Play} className="mr-2" />}
                  Start
                </Button>
              )}

              {canPause && (
                <Button
                  variant="outline"
                  onClick={() => pause.mutate()}
                  disabled={pause.isPending}
                  size="sm"
                  className="flex-1"
                  title="Put the agent into standby — container keeps running, wakes on the next message"
                >
                  {pause.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={Pause} className="mr-2" />}
                  Pause
                </Button>
              )}

              {canRest && (
                <Button
                  variant="outline"
                  onClick={() => rest.mutate()}
                  disabled={rest.isPending}
                  size="sm"
                  className="flex-1"
                  title="Rest — persisted standby. The agent stays parked (status: resting) across restarts until you wake it."
                >
                  {rest.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={Moon} className="mr-2 size-4" />}
                  Rest
                </Button>
              )}

              {canWake && (
                <Button
                  onClick={() => wake.mutate()}
                  disabled={wake.isPending}
                  size="sm"
                  className="flex-1"
                  title="Wake a resting agent back to active."
                >
                  {wake.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={Sunrise} className="mr-2 size-4" />}
                  Wake
                </Button>
              )}

              {canStop && (
                <Button
                  variant="outline"
                  onClick={() => stop.mutate()}
                  disabled={stop.isPending}
                  size="sm"
                  className="flex-1"
                  title="Stop the agent container (irreversible without Start)"
                >
                  {stop.isPending ? <Spinner size="sm" className="mr-2" /> : <Icon icon={Square} className="mr-2" />}
                  Stop
                </Button>
              )}
            </div>

            {canRetire && (
              <Button
                size="sm"
                variant="ghost"
                className="justify-start px-2 text-muted-foreground hover:text-destructive"
                onClick={() => setConfirmRetire(true)}
                title="Retire (decommission) this agent — admin only"
              >
                <Icon icon={Archive} className="mr-2 size-4" />
                Retire agent
              </Button>
            )}

            {isRetired && (
              <span className="px-1 text-xs text-muted-foreground">Retired — historical record.</span>
            )}
          </>
        )}
      </CardFooter>
    </Card>
  )
}
