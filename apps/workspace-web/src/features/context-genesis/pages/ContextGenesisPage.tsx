import { useEffect, useMemo, useState } from 'react'
import { Navigate, useNavigate, useParams } from 'react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button, Card, Icon, StateBanner, cn } from '@nomik/ui'
import { ListTree, Share2, UserRound, ArrowRight, Lock } from 'lucide-react'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useGenesisState } from '../hooks/useGenesisState'
import { useSweepStream } from '../hooks/useSweepStream'
import { useGmailConnect } from '../hooks/useGmailConnect'
import { useContexts, useContextProject, useNeedsYou } from '../hooks/useContextProject'
import { contextGenesisApi } from '../api/contextGenesisApi'
import { NeedsYouPanel } from '../components/NeedsYouPanel'
import { DiscoverConnect } from '../components/DiscoverConnect'
import { discoverSaasTools } from '../lib/saasClient'
import type { ChaseResult, NeedsYouList, OverdueInvoice, SaasTool, SenderProfile } from '../lib/types'
import { buildWorlds, buildTicker } from '../lib/buildWorlds'
import { buildGraph, buildProfile, indexContexts } from '../lib/projectionView'
import type { SweepEvent } from '../lib/types'
import { ConsentCard, type SweepWindow } from '../components/ConsentCard'
import { KickoffShape } from '../components/KickoffShape'
import { DualWorldTree } from '../components/DualWorldTree'
import { FindTicker } from '../components/FindTicker'
import { RelationshipGraph } from '../components/RelationshipGraph'
import { ProfilePanel } from '../components/ProfilePanel'
import { ProvenanceDrawer } from '../components/ProvenanceDrawer'
import { ConfirmWorlds } from '../components/ConfirmWorlds'
import { ClaimDayOne } from '../components/ClaimDayOne'

// Context Genesis (B2 · 05b G1–G8a) — the dual-world onboarding hero, against the owner's REAL Gmail.
// Phases: consent + connect (G1) → sweeping (G2/G3 + G4/G5/G6) → confirm (G5a) → discover (G5b) →
// needs-you (G7) → claim (G7a). The tree streams from the live SSE sweep; the graph/profile read the
// FROZEN project() lens. Workspace-scoped (the owner's "My Space").

type SubView = 'worlds' | 'graph' | 'profile'
const WINDOW_LABEL: Record<SweepWindow, string> = { '90d': 'last 90 days', '1y': 'last year', all: 'all time' }
const EMPTY_NEEDS_YOU: NeedsYouList = { needsYou: [], admin: [], waitingOnThem: [] }

export function ContextGenesisPage() {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const { state, ready, patch, toggle, setAnswer } = useGenesisState(wsId)
  const [view, setView] = useState<SubView>('worlds')
  const [prov, setProv] = useState<{ recordId: string; label: string } | null>(null)
  const [win, setWin] = useState<SweepWindow>('90d')

  const gmail = useGmailConnect(wsId)

  const sweepActive = state.consented && state.phase !== 'consent' && state.phase !== 'done'
  const sweep = useSweepStream(wsId, sweepActive, { window: win, allowSensitive: state.readonlyGranted })

  // The sweep persists the resolved graph + contexts at the FIRST window and announces it with `saved`
  // (before the widen finishes). Refetch the read surfaces on that durable checkpoint — they now have
  // real data — rather than waiting for the terminal `done`.
  const qc = useQueryClient()
  useEffect(() => {
    // ctx-genesis keys are `['ctx-genesis', <subkey>, wsId]` (workspace id LAST),
    // so scope the refresh to THIS workspace with a tail-matching predicate — the
    // bare `['ctx-genesis']` prefix swept every workspace's genesis surfaces.
    if (sweep.saved?.ok) {
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'ctx-genesis' && q.queryKey[q.queryKey.length - 1] === wsId,
      })
    }
  }, [sweep.saved?.ok, qc, wsId])

  const worlds = useMemo(() => buildWorlds(sweep.events), [sweep.events])
  const ticker = useMemo(() => buildTicker(sweep.events), [sweep.events])
  const shape = useMemo(() => lastOf(sweep.events, 'shape'), [sweep.events])
  const widening = useMemo(() => lastOf(sweep.events, 'widening')?.window ?? null, [sweep.events])
  const hasWorlds = worlds.personal.branches.length + worlds.professional.branches.length > 0

  const livePoll: number | false = worlds.reading && sweep.status !== 'error' && sweep.status !== 'no-binding' ? 4_000 : false
  const contextsEnabled = state.consented && state.phase !== 'consent'
  const { data: contexts = [] } = useContexts(wsId, contextsEnabled, livePoll)
  const idx = useMemo(() => indexContexts(contexts), [contexts])

  const activeContextCount = useMemo(() => contexts.filter((c) => c.status === 'active').length, [contexts])
  const projectEnabled = contextsEnabled && activeContextCount > 0
  const { data: view0, isLoading: projLoading } = useContextProject(wsId, { depth: 'facts' }, projectEnabled, livePoll)
  const graph = useMemo(() => (view0 ? buildGraph(view0, idx) : { nodes: [], links: [], width: 720, height: 380, hidden: 0 }), [view0, idx])
  const profile = useMemo(() => (view0 ? buildProfile(view0, idx) : []), [view0, idx])

  const topProfessional = useMemo(
    () => contexts.find((c) => c.kind !== 'personal' && c.kind !== 'household' && c.status !== 'archived')?.label ?? null,
    [contexts],
  )

  // B3 (G7) — needs-you + the one gated win.
  const needsYouEnabled = state.phase === 'needs-you'
  const { data: needsYouList } = useNeedsYou(wsId, needsYouEnabled)
  const [chase, setChase] = useState<ChaseResult | null>(null)
  const chaseMut = useMutation({
    mutationFn: (invoice: OverdueInvoice) => contextGenesisApi.chaseInvoice(wsId, invoice),
    onSuccess: (r) => setChase(r),
  })

  // B4 (G5b) — discover-&-connect.
  const senders = useMemo(() => ((lastOf(sweep.events, 'done') ?? lastOf(sweep.events, 'snapshot'))?.senders ?? []) as SenderProfile[], [sweep.events])
  const tools = useMemo<SaasTool[]>(() => discoverSaasTools(senders, Date.now()), [senders])
  const enrichContextId = useMemo(
    () => contexts.find((c) => c.kind !== 'personal' && c.kind !== 'household' && c.status === 'active')?.id ?? contexts.find((c) => c.status === 'active')?.id ?? null,
    [contexts],
  )
  const [connectedKinds, setConnectedKinds] = useState<Set<string>>(new Set())
  const [connectingDomain, setConnectingDomain] = useState<string | null>(null)
  const connectMut = useMutation({
    mutationFn: (tool: SaasTool) => contextGenesisApi.connectMore(wsId, enrichContextId ?? '', tool.connectorKind ?? ''),
    onMutate: (tool: SaasTool) => setConnectingDomain(tool.domain),
    onSuccess: (_r, tool) => { if (tool.connectorKind) setConnectedKinds((s) => new Set(s).add(tool.connectorKind!)) },
    onSettled: () => setConnectingDomain(null),
  })

  // Consent → connect Gmail if needed, then start the sweep.
  const start = async (): Promise<void> => {
    if (!gmail.connected) {
      const ok = await gmail.connect()
      if (!ok) return
    }
    patch({ consented: true, phase: 'sweeping' })
  }
  const reSweep = (): void => { patch({ phase: 'consent' }); setTimeout(() => patch({ consented: true, phase: 'sweeping' }), 0) }

  if (state.phase === 'done') return <Navigate to={`/workspaces/${wsId}`} replace />

  return (
    <WorkspaceShell subpath="genesis">
      <div className="overflow-y-auto">
        <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
          {!ready ? (
            <div className="grid place-items-center py-24 text-muted-foreground">Loading…</div>
          ) : (
          <>
        {state.phase === 'consent' && (
          <ConsentCard
            connected={gmail.connected} account={gmail.account} checking={gmail.checking} connecting={gmail.connecting} error={gmail.error}
            window={win} onWindow={setWin} onStart={() => void start()}
          />
        )}

        {state.phase === 'sweeping' && (
          <div className="space-y-5">
            <header className="flex flex-wrap items-center gap-3">
              <div className="min-w-0">
                <h1 className="text-xl font-bold text-foreground">Your world, building live</h1>
                <p className="text-sm text-muted-foreground">
                  {sweep.status === 'streaming' || sweep.status === 'connecting'
                    ? `Reading ${worlds.sendersRead.toLocaleString()}${worlds.totalSenders ? ` of ~${worlds.totalSenders.toLocaleString()}` : ''} senders · ${WINDOW_LABEL[win]}${widening ? ` · widening ⟳ ${widening}` : ''}`
                    : sweep.status === 'done' ? `Mapped — ${WINDOW_LABEL[win]}.` : 'Personal and Professional, kept separate.'}
                  {sweep.ttfr != null && <span className="font-mono text-[var(--text-size-label-xs)]"> · first reveal {(sweep.ttfr / 1000).toFixed(1)}s</span>}
                </p>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <WindowPicker value={win} onChange={(w) => { setWin(w); reSweep() }} />
                <Button disabled={!hasWorlds} onClick={() => patch({ phase: 'confirm' })}>
                  Confirm my worlds <Icon icon={ArrowRight} size="sm" className="ml-1" aria-hidden="true" />
                </Button>
              </div>
            </header>

            {sweep.status === 'no-binding' ? (
              <StateBanner
                tone="info" title="Connect Gmail to begin"
                body="The sweep reads your connected Google account (headers only to start)."
                action={{ label: 'Connect Gmail', onClick: () => void gmail.connect() }}
              />
            ) : sweep.status === 'error' ? (
              <StateBanner tone="error" title="The sweep hit a problem" body={sweep.error ?? 'Something went wrong reading your inbox.'}
                action={{ label: 'Retry', onClick: reSweep }} />
            ) : (
              <>
                {sweep.escalation && !state.readonlyGranted && (
                  <StateBanner
                    tone="warning" title="Read the details of your top threads?"
                    body={`I can see who and how much from headers. ${sweep.escalation.reason === 'sensitive' ? 'This is a sensitive thread — ' : ''}let me read the bodies of your top threads to surface money and commitments (${sweep.escalation.scope}).`}
                    action={{ label: 'Allow deeper read', onClick: () => patch({ readonlyGranted: true }) }}
                  />
                )}

                {sweep.saved && !sweep.saved.ok && (
                  <StateBanner
                    tone="error" title="We couldn't save your map"
                    body={sweep.saved.message ?? 'The sweep ran but saving failed — retry to rebuild your map.'}
                    action={{ label: 'Retry', onClick: reSweep }}
                  />
                )}

                {!hasWorlds && (sweep.status === 'streaming' || sweep.status === 'connecting') && (
                  <Card padding="none" className="p-8 text-center text-sm text-muted-foreground" aria-busy="true">
                    Reading your inbox headers… your two worlds appear here in a few seconds.
                  </Card>
                )}

                {hasWorlds && (
                  <div className="grid gap-5 lg:grid-cols-[1fr_300px]">
                    <div className="space-y-4">
                      <SubViewTabs view={view} onChange={setView} />
                      {view === 'worlds' && <DualWorldTree worlds={worlds} steering={state} onToggle={toggle} reading={worlds.reading} />}
                      {view === 'graph' && <RelationshipGraph graph={graph} clamp={view0?.clamp ?? { contextsDropped: [], hopsClamped: 0 }} onOpenEntity={(recordId, label) => setProv({ recordId, label })} loading={projLoading} />}
                      {view === 'profile' && <ProfilePanel properties={profile} onOpenEntity={(recordId, label) => setProv({ recordId, label })} loading={projLoading} />}
                    </div>
                    <aside className="space-y-4">
                      <KickoffShape
                        messages={shape?.messages ?? null} threads={shape?.threads ?? null}
                        totalSenders={worlds.totalSenders} sendersRead={worlds.sendersRead}
                        window={win} widening={widening} reading={worlds.reading}
                      />
                      <div className="h-80"><FindTicker finds={ticker} reading={worlds.reading} /></div>
                    </aside>
                  </div>
                )}
                <p className="flex items-center gap-1.5 text-[var(--text-size-label-xs)] text-muted-foreground">
                  <Icon icon={Lock} size="xs" aria-hidden="true" /> Personal stays owner-only. Read-only — nothing is sent, moved, or deleted during onboarding.
                </p>
              </>
            )}
          </div>
        )}

        {state.phase === 'confirm' && (
          <ConfirmWorlds
            wsId={wsId} contexts={contexts} topProfessional={topProfessional}
            answers={state.answers} onAnswer={setAnswer} onDone={() => patch({ phase: 'discover' })}
          />
        )}

        {state.phase === 'discover' && (
          <DiscoverConnect
            tools={tools} connectedKinds={connectedKinds} connecting={connectingDomain}
            onConnect={(tool) => { if (enrichContextId && tool.connectorKind) connectMut.mutate(tool) }}
            onContinue={() => patch({ phase: 'needs-you' })}
          />
        )}

        {state.phase === 'needs-you' && (
          <NeedsYouPanel
            list={needsYouList ?? EMPTY_NEEDS_YOU} oneWin={null} chase={chase} chasing={chaseMut.isPending}
            onChase={(invoice) => chaseMut.mutate(invoice)} onContinue={() => patch({ phase: 'claim' })}
          />
        )}

        {state.phase === 'claim' && (
          <ClaimDayOne
            personalTotal={worlds.personal.total} professionalTotal={worlds.professional.total}
            contextCount={contexts.filter((c) => c.status !== 'archived').length} keeping={false}
            onKeep={() => patch({ claimed: true, phase: 'done', completedAt: new Date().toISOString() })}
            onNotNow={() => navigate(`/workspaces/${wsId}`)}
          />
        )}
          </>
          )}
        </div>
      </div>

      {prov && <ProvenanceDrawer wsId={wsId} recordId={prov.recordId} label={prov.label} contexts={contexts} onClose={() => setProv(null)} />}
    </WorkspaceShell>
  )
}

function WindowPicker({ value, onChange }: { value: SweepWindow; onChange: (w: SweepWindow) => void }) {
  const opts: { id: SweepWindow; label: string }[] = [{ id: '90d', label: '90d' }, { id: '1y', label: '1y' }, { id: 'all', label: 'All' }]
  return (
    <Card role="group" aria-label="Search timeframe" padding="none" className="inline-flex items-center p-0.5">
      {opts.map((o) => (
        <button
          key={o.id} type="button" aria-pressed={value === o.id} onClick={() => onChange(o.id)}
          className={cn('rounded-md px-2.5 py-1 text-[var(--text-size-label-xs)] font-medium', value === o.id ? 'bg-brand/15 text-brand-ink' : 'text-muted-foreground hover:bg-muted')}
        >
          {o.label}
        </button>
      ))}
    </Card>
  )
}

function SubViewTabs({ view, onChange }: { view: SubView; onChange: (v: SubView) => void }) {
  const tabs: { id: SubView; label: string; icon: typeof ListTree }[] = [
    { id: 'worlds', label: 'Worlds', icon: ListTree },
    { id: 'graph', label: 'Graph', icon: Share2 },
    { id: 'profile', label: 'Profile', icon: UserRound },
  ]
  return (
    <Card role="tablist" aria-label="Context view" padding="none" className="inline-flex gap-1 p-1">
      {tabs.map((t) => (
        <button
          key={t.id} role="tab" aria-selected={view === t.id} type="button" onClick={() => onChange(t.id)}
          className={cn('inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium', view === t.id ? 'bg-brand/10 text-brand-ink' : 'text-muted-foreground hover:bg-muted')}
        >
          <Icon icon={t.icon} size="xs" aria-hidden="true" />{t.label}
        </button>
      ))}
    </Card>
  )
}

function lastOf(events: SweepEvent[], type: SweepEvent['type']): SweepEvent | null {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].type === type) return events[i]
  return null
}
