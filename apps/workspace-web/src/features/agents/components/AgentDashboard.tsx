import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Activity, Cpu, MemoryStick, HardDrive, Coins, Hash, Inbox, AlertTriangle, Trash2, Users, X, Pause, PlayCircle, Square, Power, TimerReset, RotateCcw, MessageSquare, ChevronDown } from 'lucide-react'
import { cn, Collapsible, CollapsibleContent, CollapsibleTrigger, Dot, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, EmptyState, Icon, Tag, TooltipHint } from '@nomik/ui'
import { Avatar } from '@/shared/components/ui/avatar'
import { STATUS_DOT } from '@/shared/lib/status'
import { timeAgo } from '@/shared/lib/time'
import { useFormatters } from '@/shared/intl'
import { useAgentProfile, useAgentMetrics, useAgentSessions, useClearSession, useAgentLedger } from '../hooks/useAgentMessaging'
import { useEventStream } from '../hooks/useEventStream'
import { useRuntimeIdentityInvalidation } from '../hooks/useRuntimeIdentityInvalidation'
import { EventConsole } from './EventConsole'
import { ContextExplorer } from './ContextExplorer'
import { useConfirm } from '@/shared/hooks/useConfirm'
import { ContextWindowCard } from './ContextWindowCard'
import { RuntimeBuildCard } from './RuntimeBuildCard'
import { ReachSection } from './ReachSection'
import { PersonaHistorySection } from './PersonaHistorySection'
import { ExternalConnectionCard } from './ExternalConnectionCard'
import { WorkspaceView } from '@/features/workspace/components/WorkspaceView'
import { setWorkspaceRoot, setWorkspaceEmbedded } from '@/features/workspace/stores/workspacePanelStore'
import type { AgentLiveStatus, Task, Approval } from '../types'
import type { SessionSummary } from '../dashboardTypes'

const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))
const fmtBytes = (b: number) => (b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : `${(b / 1024).toFixed(0)} KB`)
const fmtUsd = (n: number) => `$${n.toFixed(2)}`

interface AgentDashboardProps {
  agentId: string
  labelOf: (id: string) => string
  statusOf: (id: string) => AgentLiveStatus
  onOpenChannel: (id: string) => void
  onOpenAgentTrace: (id: string) => void
  onOpenFleet: () => void
  onCancel: () => void
  onResume: () => void
  onRecreate: () => void
  onOpenDm: () => void
  // Lifecycle / operational state — added so this page is the SINGLE control surface for an agent
  // (matches the controls in the console fleet view). Cancel/Resume/Recreate stay; Pause/Wake hit
  // runtime-api, Stop/Start hit agents-api. Three semantic groups, separated visually below.
  onPause: () => void
  onWake: () => void
  onStop: () => void
  onStart: () => void
  tasks: Task[]
  approvals: Approval[]
}

type Tab = 'overview' | 'reach' | 'history' | 'sessions' | 'context' | 'activity' | 'board' | 'decisions' | 'workspace'

function Stat({ icon, label, value, sub, tone, chart }: { icon: ReactNode; label: string; value: ReactNode; sub?: ReactNode; tone?: 'warn' | 'bad'; chart?: ReactNode }) {
  return (
    <div className={cn('rounded-lg border bg-card p-3', tone === 'bad' && 'border-destructive/60', tone === 'warn' && 'border-warning/40')}>
      <div className="flex items-center gap-1.5 text-code-xs text-muted-foreground uppercase tracking-wide">{icon}{label}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
      {sub && <div className="text-code-xs text-muted-foreground">{sub}</div>}
      {chart && <div className="mt-1.5 text-primary/70">{chart}</div>}
    </div>
  )
}

// Inline SVG trend line over a rolling sample buffer (client-side time-series).
function Sparkline({ data }: { data: number[] }) {
  if (data.length < 2) return <div className="h-6" />
  const max = Math.max(...data), min = Math.min(...data)
  const range = max - min || 1
  const pts = data.map((v, i) => `${(i / (data.length - 1)) * 100},${100 - ((v - min) / range) * 100}`).join(' ')
  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="h-6 w-full">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

const SERIES_CAP = 40

export function AgentDashboard({ agentId, labelOf, statusOf, onOpenChannel, onOpenAgentTrace, onOpenFleet, onCancel, onResume, onRecreate, onOpenDm, onPause, onWake, onStop, onStart, tasks, approvals }: AgentDashboardProps) {
  const fmt = useFormatters()
  const [tab, setTab] = useState<Tab>('overview')
  const [selectedTid, setSelectedTid] = useState<string | null>(null)
  const { data: profile } = useAgentProfile(agentId)
  const { data: metrics } = useAgentMetrics(agentId)
  const { data: sessions = [] } = useAgentSessions(agentId)
  const events = useEventStream(tab === 'activity', agentId)
  const { data: ledger = [] } = useAgentLedger(agentId, tab === 'decisions')
  const clear = useClearSession(agentId)
  // AGENT-RUNTIME-IMAGE-VERSIONING.md §7 — invalidate the profile query on
  // worker self-report / fleet-wide latest-image refresh. Only while the
  // overview tab is mounted (the image is shown there, not on other tabs).
  useRuntimeIdentityInvalidation(agentId, tab === 'overview')

  // Client-side rolling time-series — sample each metrics poll into sparkline buffers (reset per agent).
  const [series, setSeries] = useState<{ cpu: number[]; tokens: number[]; cost: number[]; inbox: number[] }>({ cpu: [], tokens: [], cost: [], inbox: [] })
  const stamp = useRef('')
  useEffect(() => {
    if (!metrics) return
    const key = `${metrics.tokens.total}-${metrics.resource?.cpuPct ?? 0}-${metrics.inbox.pending}`
    if (key === stamp.current) return // de-dupe identical poll
    stamp.current = key
    setSeries((s) => {
      const cap = (a: number[], v: number) => [...a, v].slice(-SERIES_CAP)
      return { cpu: cap(s.cpu, metrics.resource?.cpuPct ?? 0), tokens: cap(s.tokens, metrics.tokens.total), cost: cap(s.cost, metrics.cost.lifetimeUsd), inbox: cap(s.inbox, metrics.inbox.pending) }
    })
  }, [metrics])
  useEffect(() => { setSeries({ cpu: [], tokens: [], cost: [], inbox: [] }); stamp.current = '' }, [agentId])
  // Embed the workspace in THIS profile: re-root the explorer at this agent and mark it embedded so the
  // floating side panel stays closed (the IDE is already shown here). Cleared when leaving the tab.
  useEffect(() => {
    if (tab !== 'workspace') return
    setWorkspaceRoot('agent', agentId)
    setWorkspaceEmbedded(true)
    return () => setWorkspaceEmbedded(false)
  }, [tab, agentId])

  const confirm = useConfirm()
  const onClearSession = async (tid: string, label: string) => {
    if (await confirm({ title: `Clear the context for "${label}"?`, body: 'This deletes its transcript + resume — the thread starts fresh next message.', tone: 'destructive', confirmLabel: 'Clear context' })) {
      clear.mutate(tid, { onSuccess: () => { if (selectedTid === tid) setSelectedTid(null) } })
    }
  }

  const status = statusOf(agentId)
  const persona = (profile?.persona ?? {}) as Record<string, any>
  const redeliverBad = (metrics?.inbox.redelivered ?? 0) > 0
  // 🧭 AUTO MODEL ROUTING — show the routing STRATEGY (auto/eco/fixed), not a bare "model n/a".
  // Auto/eco append the live routed model when a session has reported one. Fleet default is auto, so
  // an agent with no explicit choice (incl. the oracle) reads "Auto". See docs/specs/AUTO-MODEL-ROUTING.md.
  const modelMode: 'auto' | 'eco' | 'fixed' = persona.modelMode ?? (persona.autoModel === false ? 'fixed' : 'auto')
  const liveModel = profile?.model ?? sessions[0]?.model
  const modelLabel = modelMode === 'auto' ? `Auto${liveModel ? ` · ${liveModel}` : ''}`
    : modelMode === 'eco' ? `Eco${liveModel ? ` · ${liveModel}` : ''}`
    : (liveModel ?? 'model n/a')

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Header */}
      <div className="h-14 px-4 border-b flex items-center gap-3 bg-muted/10">
        <TooltipHint label="All agents (fleet overview)">
          <button onClick={onOpenFleet} aria-label="Open fleet overview (all agents)" className="shrink-0 p-1.5 -ml-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent">
            <Icon icon={Users} />
          </button>
        </TooltipHint>
        <Avatar id={agentId} label={labelOf(agentId)} status={status} />
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-semibold truncate">{labelOf(agentId)}</span>
            <Dot className={STATUS_DOT[status]} />
            <span className="text-xs text-muted-foreground">{status}</span>
          </div>
          <div className="text-code-xs text-muted-foreground truncate">
            {persona.role ?? '—'} · {modelLabel}
            {profile?.runtime.containerStatus && ` · container ${profile.runtime.containerStatus}`}
          </div>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {/*
            One primary action (Message) + one Actions dropdown — replaces the previous row of
            cryptic icon buttons. Each dropdown item shows icon + label + a short description so
            the operator never has to guess what they're about to do. Grouped by blast radius:
              1. Per-turn                 — Cancel current turn
              2. Operational state        — Pause / Wake (cheap, reversible)
              3. Maintenance              — Clear throttle, Recreate (session-level resets)
              4. Lifecycle (destructive)  — Stop the container (separator + destructive color + confirm)
          */}
          <button
            onClick={onOpenDm}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium border bg-background hover:bg-accent"
          >
            <Icon icon={MessageSquare} size="xs" /> Message
          </button>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium border bg-background hover:bg-accent"
                aria-label="Agent actions"
              >
                Actions <Icon icon={ChevronDown} size="xs" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <DropdownMenuLabel className="text-code-xs font-normal uppercase tracking-wide text-muted-foreground">Per-turn</DropdownMenuLabel>
              <DropdownMenuItem onClick={onCancel} className="items-start gap-2.5">
                <Icon icon={X} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-sm">Cancel current turn</div>
                  <div className="text-code-xs text-muted-foreground">Interrupt the LLM call — container untouched.</div>
                </div>
              </DropdownMenuItem>

              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-code-xs font-normal uppercase tracking-wide text-muted-foreground">Standby</DropdownMenuLabel>
              <DropdownMenuItem onClick={onPause} className="items-start gap-2.5">
                <Icon icon={Pause} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-sm">Pause (standby)</div>
                  <div className="text-code-xs text-muted-foreground">Worker sleeps; container stays running. Wakes on the next message.</div>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onWake} className="items-start gap-2.5">
                <Icon icon={PlayCircle} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-sm">Wake</div>
                  <div className="text-code-xs text-muted-foreground">Rouse from standby (instant; no container restart).</div>
                </div>
              </DropdownMenuItem>

              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-code-xs font-normal uppercase tracking-wide text-muted-foreground">Maintenance</DropdownMenuLabel>
              <DropdownMenuItem onClick={onResume} className="items-start gap-2.5">
                <Icon icon={TimerReset} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-sm">Clear rate-limit throttle</div>
                  <div className="text-code-xs text-muted-foreground">Reset the per-thread turn budget (different from Wake).</div>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onRecreate} className="items-start gap-2.5">
                <Icon icon={RotateCcw} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-sm">Recreate agent</div>
                  <div className="text-code-xs text-muted-foreground">Fresh container; optional wipe of memory / chat.</div>
                </div>
              </DropdownMenuItem>

              <DropdownMenuSeparator />
              {/*
                Toggle Stop ↔ Start on the agent's live status. `statusOf === 'offline'` means the
                container is down (no heartbeat) — Start is what the operator can do. Anything else
                (working/online/standby/connecting) means there's a container — Stop is the action.
                Same single slot in the menu, so the destructive Stop never sits next to a confusing
                Start in the same view.
              */}
              {statusOf(agentId) === 'offline' ? (
                <DropdownMenuItem onClick={onStart} className="items-start gap-2.5">
                  <Icon icon={Power} className="mt-0.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="text-sm">Start</div>
                    <div className="text-code-xs text-muted-foreground">Spin up a fresh container for this agent.</div>
                  </div>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  onClick={async () => { if (await confirm({ title: 'Stop this agent?', body: 'The container will be terminated; you can bring it back with Start.', tone: 'destructive', confirmLabel: 'Stop' })) onStop() }}
                  className="items-start gap-2.5 text-destructive focus:text-destructive focus:bg-destructive-tint"
                >
                  <Icon icon={Square} className="mt-0.5 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-sm">Stop</div>
                    <div className="text-code-xs text-muted-foreground/90">Terminate the container — irreversible without Start.</div>
                  </div>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <div className="flex items-center rounded-md border bg-background p-0.5 text-xs">
            {(['overview', 'reach', 'history', 'sessions', 'context', 'workspace', 'activity', 'board', 'decisions'] as Tab[]).map((t) => (
              <button key={t} onClick={() => setTab(t)} className={cn('px-3 py-1 rounded capitalize', tab === t ? 'bg-accent text-accent-foreground font-medium' : 'text-muted-foreground hover:text-foreground')}>
                {t}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* OVERVIEW */}
      {tab === 'overview' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Stat icon={<Icon icon={Cpu} size="xs" />} label="CPU" value={metrics?.resource ? `${metrics.resource.cpuPct.toFixed(1)}%` : '—'} chart={<Sparkline data={series.cpu} />} />
            <Stat icon={<Icon icon={MemoryStick} size="xs" />} label="Memory" value={metrics?.resource ? fmtBytes(metrics.resource.memBytes) : '—'} />
            <Stat icon={<Icon icon={HardDrive} size="xs" />} label="Disk" value={metrics ? fmtBytes(metrics.disk.totalBytes) : '—'} sub={metrics ? `${fmtBytes(metrics.disk.transcriptsBytes)} transcripts` : undefined} />
            <Stat icon={<Icon icon={Coins} size="xs" />} label="Cost" value={metrics ? fmtUsd(metrics.cost.lifetimeUsd) : '—'} sub={metrics?.cost.estimated ? 'estimated' : 'metered'} chart={<Sparkline data={series.cost} />} />
            <Stat icon={<Icon icon={Hash} size="xs" />} label="Tokens" value={metrics ? fmtTok(metrics.tokens.total) : '—'} sub={metrics ? `${fmtTok(metrics.tokens.cacheRead)} cache-read · ${fmtTok(metrics.tokens.output)} out` : undefined} chart={<Sparkline data={series.tokens} />} />
            <Stat icon={<Icon icon={Activity} size="xs" />} label="Turns" value={metrics?.turns ?? '—'} sub={metrics ? `${metrics.sessions.durable} sessions` : undefined} />
            <Stat icon={redeliverBad ? <Icon icon={AlertTriangle} size="xs" /> : <Icon icon={Inbox} size="xs" />} label="Inbox" value={metrics ? metrics.inbox.pending : '—'} sub={metrics ? `${metrics.inbox.redelivered} redelivered` : undefined} tone={redeliverBad ? 'warn' : undefined} />
          </div>

          <ContextWindowCard snapshot={metrics?.contextWindow ?? null} />

          <RuntimeBuildCard
            image={profile?.runtime.image}
            latestImage={profile?.runtime.latestImage}
            isLatest={profile?.runtime.isLatest}
            agentAlias={labelOf(agentId)}
          />

          {/* next-UX P4 frame 22 (A5) — external-brain agents also show where their brain lives + its
              reach. Self-renders null for in-sandbox agents. */}
          <ExternalConnectionCard agentId={agentId} />

          <div className="rounded-lg border bg-card p-3">
            <div className="text-code-xs text-muted-foreground uppercase tracking-wide mb-1">Context · persona, skills & system prompt</div>
            <div className="text-sm font-medium">{persona.name ?? labelOf(agentId)} — {persona.role ?? '—'}</div>
            {Array.isArray(persona.expertise) && persona.expertise.length > 0 && (
              <div className="mt-1.5"><span className="text-label-xs uppercase text-muted-foreground mr-1">expertise</span>{persona.expertise.map((e: string) => <Tag key={e} className="mr-1">{e}</Tag>)}</div>
            )}
            {Array.isArray(profile?.skills) && profile.skills.length > 0 && (
              <div className="mt-1.5"><span className="text-label-xs uppercase text-muted-foreground mr-1">skills</span>{profile.skills.map((s) => <Tag key={s} tone="brand" mono className="mr-1">{s}</Tag>)}</div>
            )}
            {profile?.systemPrompt && (
              <Collapsible className="mt-2 text-code-xs">
                <CollapsibleTrigger>System prompt — {(profile.systemPrompt.length / 1024).toFixed(1)}KB of agent context (persona + rules) the engine runs with</CollapsibleTrigger>
                <CollapsibleContent>
                  <pre className="mt-1 max-h-72 overflow-auto rounded bg-code border border-border p-2 text-[10.5px] leading-snug whitespace-pre-wrap break-words font-mono">{profile.systemPrompt}</pre>
                </CollapsibleContent>
              </Collapsible>
            )}
            <div className="mt-2 text-code-xs text-muted-foreground">
              {profile?.runtime.containerId ? `container ${profile.runtime.containerId.slice(0, 12)}` : 'no container'}
              {profile?.lastActivityAt && ` · active ${timeAgo(profile.lastActivityAt, fmt.ctx)}`}
            </div>
          </div>
        </div>
      )}

      {/* SESSIONS (+ Context Explorer split) */}
      {tab === 'sessions' && (
        <div className="flex-1 flex min-h-0">
          <div className={cn('overflow-y-auto p-3 space-y-1.5', selectedTid ? 'w-1/2 border-r' : 'flex-1')}>
            {sessions.length === 0 && <EmptyState variant="bare" title="No sessions yet" className="py-6" />}
            {sessions.map((s) => <SessionRow key={s.tid} s={s} active={selectedTid === s.tid} onClick={() => setSelectedTid(s.tid)} onClear={() => onClearSession(s.tid, s.label)} />)}
          </div>
          {selectedTid && (
            <div className="w-1/2 min-h-0">
              <ContextExplorer agentId={agentId} tid={selectedTid} onClose={() => setSelectedTid(null)} />
            </div>
          )}
        </div>
      )}

      {/* CONTEXT — agent-level window snapshot + per-session deep-dive */}
      {tab === 'context' && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="p-3 border-b">
            <ContextWindowCard snapshot={metrics?.contextWindow ?? null} />
          </div>
          <div className="flex-1 min-h-0 flex">
            {(() => {
              const tid = selectedTid ?? sessions[0]?.tid
              return tid
                ? <ContextExplorer agentId={agentId} tid={tid} onClose={() => setTab('sessions')} />
                : <EmptyState variant="bare" title="No session yet" description="Once this agent has a conversation, its context appears here." className="flex-1 justify-center" />
            })()}
          </div>
        </div>
      )}

      {tab === 'reach' && <ReachSection agentId={agentId} active={tab === 'reach'} />}

      {tab === 'history' && <PersonaHistorySection agentId={agentId} active={tab === 'history'} />}

      {tab === 'workspace' && <WorkspaceView className="flex-1 min-h-0" treeStorageKey="ws-dash" />}

      {tab === 'activity' && (
        <EventConsole
          events={events.events}
          connected={events.connected}
          onClear={events.clear}
          labelOf={labelOf}
          onOpenAgentTrace={onOpenAgentTrace}
          onOpenChannel={onOpenChannel}
          className="flex-1"
        />
      )}

      {tab === 'board' && (
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {(() => {
            const myTasks = tasks.filter((t) => t.owners?.includes(agentId) || t.reviewers?.includes(agentId))
            const myApprovals = approvals.filter((a) => a.requesterId === agentId)
            return (
              <>
                <div>
                  <div className="text-code-xs uppercase tracking-wide text-muted-foreground mb-1.5">Tasks ({myTasks.length})</div>
                  {myTasks.length === 0 && <div className="text-xs text-muted-foreground">No tasks owned or in review.</div>}
                  <div className="space-y-1">
                    {myTasks.map((t) => (
                      <button key={t.id} onClick={() => onOpenChannel(t.channelId)} className="w-full text-left rounded-md border border-border/60 bg-card/40 px-3 py-2 hover:bg-accent">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium truncate flex-1">{t.title}</span>
                          {t.reviewers?.includes(agentId) && !t.owners?.includes(agentId) && <Tag tone="signature">reviewing</Tag>}
                          <Tag>{t.state}</Tag>
                          <Tag tone={t.priority === 'high' ? 'danger' : 'neutral'}>{t.priority}</Tag>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="text-code-xs uppercase tracking-wide text-muted-foreground mb-1.5">Approvals requested ({myApprovals.length})</div>
                  {myApprovals.length === 0 && <div className="text-xs text-muted-foreground">None.</div>}
                  <div className="space-y-1">
                    {myApprovals.map((a) => (
                      <div key={a.id} className="rounded-md border border-border/60 bg-card/40 px-3 py-2 text-sm flex items-center gap-2">
                        <span className="font-medium truncate flex-1">{a.action.summary || a.evidence?.summary || a.id}</span>
                        <Tag tone={a.status === 'pending' ? 'warning' : a.status === 'approved' ? 'brand' : 'neutral'}>{a.status}</Tag>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )
          })()}
        </div>
      )}

      {tab === 'decisions' && (
        <div className="flex-1 overflow-y-auto p-3 space-y-1">
          {ledger.length === 0 && <div className="text-xs text-muted-foreground p-4 text-center">No decisions recorded yet (decisions/ledger.ndjson).</div>}
          {ledger.map((e, i) => (
            <div key={i} className="rounded-md border border-border/60 bg-card/40 px-3 py-1.5">
              <div className="flex items-center gap-2 text-code-xs">
                <Tag tone="brand" mono>{e.kind}</Tag>
                <span className="ml-auto text-muted-foreground tabular-nums">{e.ts ? fmt.instant(e.ts) : ''}</span>
              </div>
              {e.payload != null && (
                <pre className="mt-1 text-code-xs text-muted-foreground whitespace-pre-wrap break-words font-mono line-clamp-6">{typeof e.payload === 'string' ? e.payload : JSON.stringify(e.payload, null, 2)}</pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function SessionRow({ s, active, onClick, onClear }: { s: SessionSummary; active: boolean; onClick: () => void; onClear: () => void }) {
  const fmt = useFormatters()
  const total = s.tokensTotal || 1
  const seg = (v: number, cls: string) => (v > 0 ? <span className={cn('h-full', cls)} style={{ width: `${(v / total) * 100}%` }} /> : null)
  return (
    <div className={cn('group relative rounded-md border transition-colors', active ? 'border-transparent bg-signature-tint text-signature font-bold' : 'border-border/60 hover:bg-accent')}>
      <button onClick={onClick} className="w-full text-left px-3 py-2">
        <div className="flex items-center gap-2 pr-6">
          <span className="text-sm font-medium truncate flex-1">{s.label}</span>
          {s.state === 'stale' && <Tag>stale</Tag>}
          <span className="text-code-xs text-muted-foreground tabular-nums">{fmtTok(s.tokensTotal)} tok</span>
        </div>
        {s.title && <div className="text-code-xs text-muted-foreground truncate">{s.title}</div>}
        <div className="mt-1 flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
          {seg(s.bySource.toolResults, 'bg-warning')}
          {seg(s.bySource.messages, 'bg-primary')}
          {seg(s.bySource.thinking, 'bg-signature')}
          {seg(s.bySource.overhead, 'bg-muted-foreground/40')}
        </div>
        <div className="mt-1 text-label-xs text-muted-foreground">{s.turns} turns · {s.toolCalls} tools · {fmtBytes(s.transcriptBytes)}{s.lastAt ? ` · ${timeAgo(s.lastAt, fmt.ctx)}` : ''}</div>
      </button>
      <button
        onClick={(e) => { e.stopPropagation(); onClear() }}
        title="Clear this session's context (transcript + resume)"
        aria-label="Clear session"
        className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 p-1 rounded text-muted-foreground hover:text-destructive hover:bg-background"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
