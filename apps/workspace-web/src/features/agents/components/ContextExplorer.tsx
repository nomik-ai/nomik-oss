import { useMemo, useState } from 'react'
import { X, MessageSquare, Brain, Wrench, FileText, ChevronDown, ChevronRight, Copy, Scissors } from 'lucide-react'
import { cn, Collapsible, CollapsibleContent, CollapsibleTrigger, Input, Spinner, Icon, Tag } from '@nomik/ui'
import { estimateTokens } from '@nomik/text'
import { useSessionContext, useAgentProfile } from '../hooks/useAgentMessaging'
import { useFormatters } from '@/shared/intl'
import type { ContextBySource, ContextTurn } from '../dashboardTypes'

const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))

// bySource → display order + color + the timeline kinds it covers (for click-to-filter).
const SOURCES: { key: keyof ContextBySource; label: string; cls: string; kinds: ContextTurn['kind'][] }[] = [
  { key: 'toolResults', label: 'tool results', cls: 'bg-warning', kinds: ['tool_result'] },
  { key: 'messages', label: 'messages', cls: 'bg-primary', kinds: ['text', 'tool_use'] },
  { key: 'thinking', label: 'thinking', cls: 'bg-signature', kinds: ['thinking'] },
  { key: 'overhead', label: 'system + tools', cls: 'bg-muted-foreground/40', kinds: [] },
]

const KIND_ICON = { text: MessageSquare, thinking: Brain, tool_use: Wrench, tool_result: FileText, compact: Scissors } as const
const KIND_CLS: Record<ContextTurn['kind'], string> = {
  text: 'text-primary',
  thinking: 'text-signature',
  tool_use: 'text-info',
  tool_result: 'text-warning',
  compact: 'text-warning',
}

interface ContextExplorerProps {
  agentId: string
  tid: string
  onClose: () => void
}

// Navigate the actual context of one session: a token-attribution map + a searchable turn timeline.
export function ContextExplorer({ agentId, tid, onClose }: ContextExplorerProps) {
  const { data: ctx, isLoading } = useSessionContext(agentId, tid)
  const { data: profile } = useAgentProfile(agentId) // the shared foundation: system prompt + skills
  const [q, setQ] = useState('')
  const [showSys, setShowSys] = useState(false)
  const [kindFilter, setKindFilter] = useState<Set<ContextTurn['kind']>>(new Set())
  const [bigOnly, setBigOnly] = useState(false)

  const total = ctx?.window.tokensTotal ?? 0
  const sysTok = profile?.systemPrompt ? estimateTokens(profile.systemPrompt) : 0
  const turns = useMemo(() => {
    if (!ctx) return []
    const ql = q.trim().toLowerCase()
    return ctx.timeline.filter(
      (t) =>
        t.kind === 'compact' || // boundaries always show — they anchor the live-window vs history view
        ((kindFilter.size === 0 || kindFilter.has(t.kind)) &&
          (!bigOnly || t.tokens >= 1000) &&
          (!ql || t.preview.toLowerCase().includes(ql) || (t.toolName ?? '').toLowerCase().includes(ql)))
    )
  }, [ctx, q, kindFilter, bigOnly])
  const ALL_KINDS: ContextTurn['kind'][] = ['text', 'thinking', 'tool_use', 'tool_result']

  const toggleKind = (kinds: ContextTurn['kind'][]) => {
    if (kinds.length === 0) return
    setKindFilter((prev) => {
      const next = new Set(prev)
      const allOn = kinds.every((k) => next.has(k))
      kinds.forEach((k) => (allOn ? next.delete(k) : next.add(k)))
      return next
    })
  }

  return (
    <aside className="flex flex-col min-h-0 h-full w-full border-l bg-background">
      <header className="h-12 shrink-0 border-b flex items-center gap-2 px-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold leading-tight truncate">{ctx?.label ?? 'Context'}</div>
          <div className="text-code-xs text-muted-foreground truncate">
            {ctx?.title ?? tid} · {fmtTok(total)} tok · {ctx?.turns ?? 0} turns{ctx?.model ? ` · ${ctx.model}` : ''}
          </div>
        </div>
        <button onClick={onClose} aria-label="Close context" className="h-8 w-8 inline-flex items-center justify-center rounded hover:bg-accent">
          <Icon icon={X} size="sm" />
        </button>
      </header>

      {isLoading || !ctx ? (
        <div className="flex-1 flex items-center justify-center text-muted-foreground">
          {isLoading ? <Spinner size="md" /> : 'No context'}
        </div>
      ) : (
        <>
          {/* Context-map bar — where the tokens go (click a segment to filter the timeline). */}
          <div className="px-3 pt-3">
            <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted">
              {SOURCES.map((s) => {
                const v = ctx.window.bySource[s.key]
                const pct = total > 0 ? (v / total) * 100 : 0
                if (pct <= 0) return null
                return (
                  <button
                    key={s.key}
                    title={`${s.label}: ${fmtTok(v)} (${pct.toFixed(0)}%)`}
                    onClick={() => toggleKind(s.kinds)}
                    className={cn(s.cls, 'h-full', s.kinds.length === 0 ? 'cursor-default' : 'cursor-pointer hover:opacity-80')}
                    style={{ width: `${pct}%` }}
                  />
                )
              })}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-code-xs text-muted-foreground">
              {SOURCES.map((s) => {
                const v = ctx.window.bySource[s.key]
                if (v <= 0) return null
                const active = s.kinds.length > 0 && s.kinds.every((k) => kindFilter.has(k))
                return (
                  <span key={s.key} className={cn('inline-flex items-center gap-1', active && 'text-foreground font-medium')}>
                    <span className={cn('h-2 w-2 rounded-sm', s.cls)} /> {s.label} {fmtTok(v)}
                  </span>
                )
              })}
            </div>
          </div>

          {/* Window composition — the worker shares ONE foundation (system prompt + skills + tools) across
              all of this agent's threads; this thread adds the conversation. Together = the live window. */}
          <div className="px-3 pt-2 text-code-xs">
            <div className="text-muted-foreground">
              <span className="font-semibold text-foreground">{fmtTok(total)} tok</span> live window — foundation shared across this agent's threads + this thread's conversation
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
              {sysTok > 0 && (
                <button onClick={() => setShowSys((s) => !s)} className="inline-flex items-center gap-1 hover:text-foreground">
                  <span className="h-2 w-2 rounded-sm bg-muted-foreground/50" /> system prompt ~{fmtTok(sysTok)}
                </button>
              )}
              {ctx.tools.length > 0 && <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-info" /> {ctx.tools.length} tools</span>}
              {Array.isArray(profile?.skills) && profile.skills.length > 0 && <span>{profile.skills.length} skills</span>}
            </div>
            {showSys && profile?.systemPrompt && (
              <pre className="mt-1 max-h-60 overflow-auto rounded bg-code border border-border p-2 text-[10.5px] leading-snug whitespace-pre-wrap break-words font-mono">{profile.systemPrompt}</pre>
            )}
          </div>

          <div className="px-3 py-2 space-y-2">
            <Input
              size="sm"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search this context…"
            />
            <div className="flex flex-wrap items-center gap-1 text-code-xs">
              {ALL_KINDS.map((k) => (
                <button key={k} onClick={() => toggleKind([k])} className={cn('rounded px-1.5 py-0.5 border', kindFilter.has(k) ? 'border-signature text-signature bg-signature-tint font-bold' : 'border-border text-muted-foreground hover:text-foreground')}>{k}</button>
              ))}
              <button onClick={() => setBigOnly((b) => !b)} className={cn('rounded px-1.5 py-0.5 border', bigOnly ? 'border-warning text-warning' : 'border-border text-muted-foreground hover:text-foreground')}>≥1k tok</button>
              {(kindFilter.size > 0 || bigOnly || q) && (
                <button onClick={() => { setKindFilter(new Set()); setBigOnly(false); setQ('') }} className="text-muted-foreground hover:text-foreground underline ml-1">clear</button>
              )}
            </div>
            {ctx.tools.length > 0 && (
              <Collapsible className="text-code-xs">
                <CollapsibleTrigger>{ctx.tools.length} tool{ctx.tools.length > 1 ? 's' : ''} used</CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {ctx.tools.map((t) => <Tag key={t} mono title={t}>{t.replace(/^mcp__squad__/, '')}</Tag>)}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            )}
            {ctx.files.length > 0 && (
              <Collapsible className="text-code-xs">
                <CollapsibleTrigger>{ctx.files.length} file{ctx.files.length > 1 ? 's' : ''} loaded into context</CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="mt-1 space-y-0.5 max-h-32 overflow-auto rounded border border-border/60 p-1.5">
                    {ctx.files.map((f) => <div key={f} className="font-mono text-muted-foreground truncate" title={f}>{f}</div>)}
                  </div>
                </CollapsibleContent>
              </Collapsible>
            )}
          </div>

          {/* Turn timeline — a trace of spans (with a duration waterfall); click to drill into the full I/O. */}
          <div className="flex-1 overflow-y-auto px-3 pb-3 space-y-1">
            {turns.length === 0 && <div className="text-xs text-muted-foreground py-6 text-center">No matching turns.</div>}
            {turns.map((t) => t.kind === 'compact'
              ? <CompactDivider key={t.id} t={t} />
              : <TurnSpan key={t.id} t={t} maxDur={Math.max(1, ...turns.map((x) => x.durationMs ?? 0))} />)}
          </div>
        </>
      )}
    </aside>
  )
}

const fmtMs = (ms?: number) => (ms == null ? '' : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`)

// A compaction boundary: everything ABOVE was summarized to free the window; the live context the
// model re-reads is the summary + the turns BELOW. Click to read the summary.
function CompactDivider({ t }: { t: ContextTurn }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="my-1.5">
      <button onClick={() => setOpen((o) => !o)} className="w-full flex items-center gap-2 text-code-xs text-warning/90 hover:text-warning">
        <span className="flex-1 border-t border-dashed border-warning/40" />
        <Icon icon={Scissors} size="xs" />
        <span className="whitespace-nowrap">compacted{t.tokens ? ` · ${fmtTok(t.tokens)} tok summarized` : ''}</span>
        <span className="flex-1 border-t border-dashed border-warning/40" />
      </button>
      {open && t.body && <pre className="mt-1 max-h-48 overflow-auto rounded bg-code border border-warning/30 p-2 text-code-xs whitespace-pre-wrap break-words font-mono">{t.body}</pre>}
    </div>
  )
}

function TurnSpan({ t, maxDur }: { t: ContextTurn; maxDur: number }) {
  const fmt = useFormatters()
  const [open, setOpen] = useState(false)
  const IconCmp = KIND_ICON[t.kind]
  const copy = (e: React.MouseEvent) => { e.stopPropagation(); navigator.clipboard?.writeText(t.body).catch(() => {}) }
  const durPct = t.durationMs ? Math.min(100, (t.durationMs / maxDur) * 100) : 0
  return (
    <div className={cn('rounded-md border bg-card/40', open ? 'border-border' : 'border-border/60')}>
      <button onClick={() => setOpen((o) => !o)} className="w-full text-left px-2.5 py-1.5 hover:bg-accent/40 rounded-md">
        <div className="flex items-center gap-2 text-code-xs">
          {open ? <Icon icon={ChevronDown} size="xs" className="shrink-0 text-muted-foreground" /> : <Icon icon={ChevronRight} size="xs" className="shrink-0 text-muted-foreground" />}
          <IconCmp className={cn('h-3.5 w-3.5 shrink-0', KIND_CLS[t.kind])} />
          <span className="font-medium truncate">{t.toolName ?? t.kind}</span>
          <span className="text-muted-foreground">{t.role}</span>
          {t.durationMs != null && t.durationMs > 0 && <span className="text-muted-foreground tabular-nums">· {fmtMs(t.durationMs)}</span>}
          <span className="ml-auto text-muted-foreground tabular-nums">{fmtTok(t.tokens)} tok</span>
        </div>
        {/* Duration waterfall — bar width = this turn's latency relative to the trace's slowest turn. */}
        {durPct > 0 && (
          <div className="mt-1 ml-5 h-1 w-full rounded-full bg-muted overflow-hidden">
            <span className={cn('block h-full rounded-full', durPct > 66 ? 'bg-destructive/70' : durPct > 33 ? 'bg-warning/70' : 'bg-primary/50')} style={{ width: `${durPct}%` }} />
          </div>
        )}
        {!open && t.preview && <div className="mt-1 text-xs text-muted-foreground line-clamp-2 break-words font-mono pl-5">{t.preview}</div>}
      </button>
      {open && (
        <div className="px-2.5 pb-2">
          <div className="flex items-center justify-between text-label-xs text-muted-foreground mb-1">
            <span>{t.ts ? fmt.instant(t.ts, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''}</span>
            <button onClick={copy} className="inline-flex items-center gap-1 hover:text-foreground"><Icon icon={Copy} size="xs" /> copy</button>
          </div>
          <pre className="max-h-80 overflow-auto rounded bg-code border border-border p-2 text-code-xs leading-snug whitespace-pre-wrap break-words font-mono text-foreground">{t.body || t.preview}</pre>
        </div>
      )}
    </div>
  )
}
