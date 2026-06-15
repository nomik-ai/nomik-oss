import { useNavigate, useParams, Link } from 'react-router'
import { ArrowLeft, Box, Pause, Pencil, Play, Plug, Sparkles, Square, Trash2 } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useAgent, useAgents } from '../hooks/useAgents'
import { useLlmConnectors } from '../hooks/useLlmConnectors'
import { agentApi } from '../api/agentApi'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'
import { AgentStatusPill } from '@/shared/components/AgentStatusPill'
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Icon, LoadingState, StateBanner, TooltipHint } from '@nomik/ui'
import { useConfirm } from '@/shared/hooks/useConfirm'
import { useFormatters } from '@/shared/intl'

export function AgentDetail() {
  const fmt = useFormatters()
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  const { data: agent, isLoading, isError } = useAgent(id)
  const { startAgent, stopAgent, pauseAgent, deleteAgent, isStarting, isStopping, isPausing } = useAgents()
  const { hasLlmConnector, isLoading: connectorsLoading } = useLlmConnectors()
  const confirm = useConfirm()
  // AGENT-RUNTIME-IMAGE-VERSIONING.md §9.2 — small runtime build chip in the
  // AgentDetail header strip. Single read from runtime-api; refreshed every 8s
  // (image is immutable per sandbox lifetime so this is essentially one-shot).
  const { data: runtime } = useQuery({
    queryKey: ['agent-runtime-snapshot', id],
    queryFn: () => agentApi.getRuntimeSnapshot(id),
    enabled: !!id,
    refetchInterval: 8000,
  })

  return (
    <div className="space-y-6">
      <Button variant="ghost" size="sm" asChild>
        <Link to={ws('manage/agents')}><Icon icon={ArrowLeft} className="mr-2" />All agents</Link>
      </Button>

      {isLoading && <LoadingState label="Loading agent..." block />}
      {isError && <StateBanner tone="error" title="Couldn't load agent" body="Agent not found." />}

      {agent && (() => {
        // Same split as AgentCard: session-less + no provider = a setup gap the
        // operator fixes by connecting (not a per-agent retry); Oracle bypasses
        // the gate so it's never "awaiting a provider".
        const isOracle = agent.kind === 'oracle' || agent.role === 'oracle'
        const stuck = !isOracle && agent.status === 'active' && !agent.runtimeSessionId
        const awaitingProvider = stuck && !connectorsLoading && !hasLlmConnector
        return (
        <Card>
          <CardHeader>
            <div className="flex items-start justify-between">
              <div>
                <CardTitle>{agent.name}</CardTitle>
                <div className="flex gap-2 mt-2 flex-wrap">
                  <AgentStatusPill agent={agent} awaitingProvider={awaitingProvider} />
                  <Badge variant="outline">{agent.type}</Badge>
                  <Badge variant="secondary">{agent.priority}</Badge>
                  {runtime?.image && (
                    <TooltipHint
                      label={
                        runtime.isLatest === false && runtime.latestImage
                          ? `Outdated — latest built image is ${runtime.latestImage.semver}+${runtime.latestImage.gitSha}. Recreate this agent to upgrade.`
                          : `Runtime ${runtime.image.semver}+${runtime.image.gitSha} · built ${runtime.image.builtAt}`
                      }
                    >
                      <Badge variant={runtime.isLatest === false ? 'warning' : 'outline'} className="font-mono inline-flex items-center gap-1">
                        <Icon icon={Box} className="h-3 w-3" />
                        {runtime.image.semver}+{runtime.image.gitSha}
                        {runtime.isLatest === false && <span>· outdated</span>}
                      </Badge>
                    </TooltipHint>
                  )}
                  {/* 🧭 AUTO MODEL ROUTING — visible routing-strategy status (auto/eco/pinned).
                      Shown for the oracle too (Nomik auto-routes within its DeepSeek lane) — read-only
                      transparency; the editable control (AgentCard switch) stays non-oracle. */}
                  {(() => {
                    const mm = agent.modelMode ?? (agent.autoModel === false ? 'fixed' : 'auto')
                    const meta = mm === 'auto'
                      ? { label: 'Auto model', variant: 'success' as const, tip: 'Auto — picks the best model + reasoning effort per task within its provider. Per-message badges show which model wrote each reply.' }
                      : mm === 'eco'
                        ? { label: 'Eco model', variant: 'secondary' as const, tip: 'Eco — picks the cheapest model + lowest effort that still does the job, escalating only when needed.' }
                        : { label: agent.model ?? 'Pinned', variant: 'outline' as const, tip: `Pinned to ${agent.model ?? 'a fixed model'} — every turn uses this model.` }
                    return (
                      <TooltipHint label={meta.tip}>
                        <Badge variant={meta.variant} className="inline-flex items-center gap-1">
                          <Icon icon={Sparkles} className="h-3 w-3" />
                          {meta.label}
                        </Badge>
                      </TooltipHint>
                    )
                  })()}
                </div>
              </div>
              <div className="flex gap-2">
                {awaitingProvider && (
                  <Button size="sm" variant="brand-glow" asChild>
                    <Link to={ws('manage/providers')} title="This workspace has no active LLM provider. Connecting one brings this agent online automatically.">
                      <Icon icon={Plug} className="mr-1" />Connect a provider
                    </Link>
                  </Button>
                )}
                {stuck && !awaitingProvider && (
                  <Button size="sm" variant="outline" disabled={isStarting} onClick={() => startAgent(agent.id)}
                    title="Coming online automatically — click to retry now.">
                    <Icon icon={Play} className="mr-1" />Bring online
                  </Button>
                )}
                {(agent.status === 'stopped' || agent.status === 'paused') && (
                  <Button size="sm" variant="brand-glow" disabled={isStarting} onClick={() => startAgent(agent.id)}>
                    <Icon icon={Play} className="mr-1" />Start
                  </Button>
                )}
                {agent.status === 'active' && !stuck && (
                  <Button size="sm" variant="outline" disabled={isPausing} onClick={() => pauseAgent(agent.id)}
                    title="Put the agent into standby — container keeps running, wakes on the next message">
                    <Icon icon={Pause} className="mr-1" />Pause
                  </Button>
                )}
                {agent.status === 'active' && !stuck && (
                  <Button size="sm" variant="outline" disabled={isStopping} onClick={() => stopAgent(agent.id)}
                    title="Stop the agent container (irreversible without Start)">
                    <Icon icon={Square} className="mr-1" />Stop
                  </Button>
                )}
                <Button size="sm" variant="outline" asChild>
                  <Link to={ws(`agents/${agent.id}/edit`)} aria-label={`Edit ${agent.name}`}>
                    <Icon icon={Pencil} />
                  </Link>
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  aria-label={`Delete ${agent.name}`}
                  onClick={async () => { if (await confirm({ title: `Delete ${agent.name}?`, body: 'This permanently removes the agent.', tone: 'destructive', confirmLabel: 'Delete' })) deleteAgent(agent.id, { onSuccess: () => navigate(ws('manage/agents')) }) }}
                >
                  <Icon icon={Trash2} />
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-muted-foreground">{agent.description || 'No description'}</p>
            {(agent.tags?.length ?? 0) > 0 && (
              <p className="text-muted-foreground">{agent.tags.map((t) => `#${t}`).join(' ')}</p>
            )}
            {/* Identity-collapse Phase 2: identity_text is the operator-editable
                "who you are" blob (mig 021). NULL = force-re-edit signal for
                specialists whose pre-collapse persona fields were stripped. */}
            {agent.identityText ? (
              <div className="rounded-md border border-border bg-muted/30 p-3">
                <p className="text-code-xs uppercase tracking-wide text-muted-foreground mb-1">Identity</p>
                <p className="whitespace-pre-wrap">{agent.identityText}</p>
              </div>
            ) : (
              <div className="rounded-md border border-warning bg-warning-tint/40 p-3">
                <p className="text-code-xs uppercase tracking-wide text-warning mb-1">Identity needs re-editing</p>
                <p className="text-warning-ink">
                  This agent has no identity text. The persona-collapse refactor stripped its legacy fields —
                  open <Link to={ws(`agents/${agent.id}/edit`)} className="underline">edit</Link> and write a
                  short "who you are" blob to bring it back online.
                </p>
              </div>
            )}
            <div className="pt-2 text-muted-foreground">
              Created {fmt.instant(agent.createdAt)}
            </div>
          </CardContent>
        </Card>
        )
      })()}
    </div>
  )
}
