import { useMemo, useRef, useState } from 'react'
import { Pause, Play, Trash2, ArrowDownToLine, Eye, EyeOff } from 'lucide-react'
import { Button, cn, Dot, Input, SimpleSelect, Icon, TooltipHint } from '@nomik/ui'
import { StickyList } from '@/shared/components/StickyList'
import { EventRow } from './EventRow'
import { eventMeta } from '../lib/eventMeta'
import type { AgentEvent, AgentEventKind } from '../types'

interface EventConsoleProps {
  events: AgentEvent[]
  connected: boolean
  onClear: () => void
  labelOf: (id: string) => string
  onOpenAgentTrace?: (agentId: string) => void
  onOpenChannel?: (channelId: string) => void
  className?: string
}

export function EventConsole({ events, connected, onClear, labelOf, onOpenAgentTrace, onOpenChannel, className }: EventConsoleProps) {
  const [agentFilter, setAgentFilter] = useState('')
  const [kindFilter, setKindFilter] = useState<'' | AgentEventKind>('')
  const [query, setQuery] = useState('')
  const [paused, setPaused] = useState(false)
  const [follow, setFollow] = useState(true)
  const [hideNoise, setHideNoise] = useState(true) // hide heartbeats / skips by default

  const agentIds = useMemo(() => {
    const s = new Set<string>()
    for (const e of events) if (e.agentId) s.add(e.agentId)
    return [...s]
  }, [events])

  // When paused, freeze on the snapshot taken at pause time.
  const frozen = useRef<AgentEvent[]>([])
  if (!paused) frozen.current = events
  const source = paused ? frozen.current : events

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return source.filter((e) => {
      if (hideNoise && eventMeta(e).noise) return false
      if (agentFilter && e.agentId !== agentFilter) return false
      if (kindFilter && e.kind !== kindFilter) return false
      if (q && !((e.event ?? '').toLowerCase().includes(q) || (e.agentId ?? '').toLowerCase().includes(q))) return false
      return true
    })
  }, [source, agentFilter, kindFilter, query, hideNoise])

  return (
    <div className={cn('flex flex-col min-h-0 bg-background', className)}>
      <div className="shrink-0 border-b p-2 space-y-2">
        <div className="flex items-center gap-2">
          <Dot size="md" pulse={connected} className={connected ? 'bg-success' : 'bg-offline'} title={connected ? 'live' : 'reconnecting'} />
          <span className="text-xs text-muted-foreground">{connected ? 'Live' : 'Reconnecting'} · {filtered.length} events</span>
          <div className="flex-1" />
          <TooltipHint label={hideNoise ? 'Show heartbeats/noise' : 'Hide heartbeats/noise'}>
            <Button variant="ghost" size="icon" className={cn('h-7 w-7', !hideNoise && 'text-primary')} aria-label={hideNoise ? 'Show heartbeats' : 'Hide heartbeats'} onClick={() => setHideNoise((h) => !h)}>
              {hideNoise ? <Icon icon={EyeOff} size="sm" /> : <Icon icon={Eye} size="sm" />}
            </Button>
          </TooltipHint>
          <TooltipHint label={paused ? 'Resume' : 'Pause'}>
            <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={paused ? 'Resume' : 'Pause'} onClick={() => setPaused((p) => !p)}>
              {paused ? <Icon icon={Play} size="sm" /> : <Icon icon={Pause} size="sm" />}
            </Button>
          </TooltipHint>
          <TooltipHint label="Follow newest">
            <Button variant="ghost" size="icon" className={cn('h-7 w-7', follow && 'text-primary')} aria-label="Follow tail" onClick={() => setFollow((f) => !f)}>
              <Icon icon={ArrowDownToLine} size="sm" />
            </Button>
          </TooltipHint>
          <TooltipHint label="Clear">
            <Button variant="ghost" size="icon" className="h-7 w-7" aria-label="Clear events" onClick={onClear}>
              <Icon icon={Trash2} size="xs" />
            </Button>
          </TooltipHint>
        </div>
        <div className="flex items-center gap-2">
          <SimpleSelect
            className="h-7 px-2 text-xs max-w-[40%]"
            aria-label="Filter by agent"
            value={agentFilter || '__all__'}
            onValueChange={(v) => setAgentFilter(v === '__all__' ? '' : v)}
            options={[{ value: '__all__', label: 'all agents' }, ...agentIds.map((id) => ({ value: id, label: labelOf(id) }))]}
          />
          <SimpleSelect
            className="h-7 px-2 text-xs"
            aria-label="Filter by kind"
            value={kindFilter || '__all__'}
            onValueChange={(v) => setKindFilter(v === '__all__' ? '' : v as AgentEventKind)}
            options={[
              { value: '__all__', label: 'all kinds' },
              { value: 'activity', label: 'activity' },
              { value: 'message', label: 'message' },
              { value: 'presence', label: 'presence' },
              { value: 'board', label: 'board' },
              { value: 'approval', label: 'approval' },
              { value: 'floor', label: 'floor' },
              { value: 'workflow', label: 'workflow' },
            ]}
          />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="filter…" aria-label="Filter events" className="h-7 text-xs flex-1" />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="flex-1 text-muted-foreground text-center py-8 text-sm">No events{query || agentFilter || kindFilter ? ' match the filter' : ' yet'}.</div>
      ) : (
        <StickyList
          data={filtered}
          follow={follow && !paused}
          itemContent={(_i, e) => <EventRow e={e} labelOf={labelOf} onOpenAgentTrace={onOpenAgentTrace} onOpenChannel={onOpenChannel} />}
        />
      )}
    </div>
  )
}
