import { useMemo, useState } from 'react'
import { buildWorlds, buildTicker } from '../lib/buildWorlds'
import { buildGraph, buildProfile, indexContexts } from '../lib/projectionView'
import { MOCK_EVENTS, MOCK_CONTEXTS, MOCK_VIEW, MOCK_NEEDS_YOU, MOCK_ONE_WIN, MOCK_TOOLS, MOCK_TICKS } from '../lib/genesisMockData'
import { ConsentCard } from './ConsentCard'
import { KickoffShape } from './KickoffShape'
import { DualWorldTree } from './DualWorldTree'
import { FindTicker } from './FindTicker'
import { RelationshipGraph } from './RelationshipGraph'
import { ProfilePanel } from './ProfilePanel'
import { NeedsYouPanel } from './NeedsYouPanel'
import { DiscoverConnect } from './DiscoverConnect'
import { LivingContextFeed } from './LivingContextFeed'
import { ClaimDayOne } from './ClaimDayOne'

// Context Genesis — the /__preview visual-diff surface. Feeds the REAL pure derivations
// (buildWorlds/buildGraph/buildProfile) with the shared demo data, then renders the REAL components —
// so the catalog reflects shipping output. Offline (no API); the in-app playground (ContextGenesisPage
// ?play=1) drives the same data with live phase navigation.

export function PreviewContextGenesis() {
  const [steer, setSteer] = useState({ dug: [] as string[], pinned: [] as string[], setAside: [] as string[] })
  const toggle = (set: 'dug' | 'pinned' | 'setAside', key: string): void =>
    setSteer((p) => ({ ...p, [set]: p[set].includes(key) ? p[set].filter((k) => k !== key) : [...p[set], key] }))

  const worlds = useMemo(() => buildWorlds(MOCK_EVENTS), [])
  const ticker = useMemo(() => buildTicker(MOCK_EVENTS), [])
  const idx = useMemo(() => indexContexts(MOCK_CONTEXTS), [])
  const graph = useMemo(() => buildGraph(MOCK_VIEW, idx), [idx])
  const profile = useMemo(() => buildProfile(MOCK_VIEW, idx), [idx])
  const noop = (): void => {}

  return (
    <div className="space-y-8">
      <Demo title="G1 · staged consent + connect"><ConsentCard connected={false} window="90d" onWindow={noop} onStart={noop} /></Demo>
      <Demo title="G3 · the dual-world hero (●○○ depth · dig/pin/set-aside)">
        <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
          <DualWorldTree worlds={worlds} steering={steer} onToggle={toggle} reading={false} />
          <div className="space-y-4">
            <KickoffShape messages={91280} threads={67312} totalSenders={2140} sendersRead={9} window="90d" widening="2024" reading />
            <div className="h-72"><FindTicker finds={ticker} reading /></div>
          </div>
        </div>
      </Demo>
      <Demo title="G4 · the resolved relationship graph"><RelationshipGraph graph={graph} clamp={MOCK_VIEW.clamp} onOpenEntity={noop} /></Demo>
      <Demo title="G5 · the profile, projected from the graph"><ProfilePanel properties={profile} onOpenEntity={noop} /></Demo>
      <Demo title="G7 · what needs you + the one gated win">
        <NeedsYouPanel list={MOCK_NEEDS_YOU} oneWin={MOCK_ONE_WIN} onChase={noop} onContinue={noop} />
      </Demo>
      <Demo title="G5b · discover & connect — the flywheel">
        <DiscoverConnect tools={MOCK_TOOLS} connectedKinds={new Set(['notion'])} onConnect={noop} onContinue={noop} />
      </Demo>
      <Demo title="CM4 · the living context — born / grows / supersedes / decays">
        <LivingContextFeed ticks={MOCK_TICKS} />
      </Demo>
      <Demo title="G7a · the earned claim → day one">
        <ClaimDayOne personalTotal={worlds.personal.total} professionalTotal={worlds.professional.total} contextCount={3} onKeep={noop} onNotNow={noop} />
      </Demo>
    </div>
  )
}

function Demo({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-2 font-mono text-[var(--text-size-label-xs)] uppercase tracking-wide text-muted-foreground">{title}</p>
      {children}
    </div>
  )
}
