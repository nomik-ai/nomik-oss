// INTERACTION-TRACE — the dev-gated Inspector (/__inspect). Paste any id (run / trace / message /
// thread) and get the whole human↔agent interaction as a causal DAG: trigger messages → turns →
// the per-turn LLM/tool waterfall → downstream turns. Anomalous turns light up. One click promotes
// the interaction to a QA regression scenario.
//
// Default lens = Trace/Saga (operator-chosen). The data is metrics + structure (no bodies); body
// drill-down lives in the activity view.

import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { Card, cn, Icon, Input, Spinner } from '@nomik/ui'
import {
  Search,
  AlertTriangle,
  Wrench,
  Brain,
  CornerDownRight,
  MessageSquare,
  Copy,
  FileDown,
  Bot,
} from 'lucide-react'
import { useTrace } from './useTrace'
import { traceToScenario } from './scenario'
import type { InteractionTrace, TraceAction, TraceFlag, TraceTurnNode } from './types'

const FLAG_LABEL: Record<TraceFlag, string> = {
  error: 'error',
  tool_loop_max: 'tool-loop max',
  partial: 'partial',
  interrupted: 'interrupted',
  retried: 'retried',
  history_repaired: 'history repaired',
  cost_outlier: 'cost outlier',
  slow: 'slow',
}
const FLAG_BAD = new Set<TraceFlag>(['error', 'tool_loop_max', 'interrupted'])

const fmtCost = (n: number) => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`
const fmtMs = (n: number | null) => (n == null ? '—' : n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${n}ms`)
const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const shortId = (s: string) => (s.length > 12 ? `${s.slice(0, 8)}…` : s)

function CopyChip({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(value)
        setDone(true)
        setTimeout(() => setDone(false), 1200)
      }}
      className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-code-xs text-muted-foreground hover:bg-muted"
      title={`Copy ${label}: ${value}`}
    >
      <span className="text-ink-3">{label}</span>
      <span className="font-mono">{shortId(value)}</span>
      <Icon icon={Copy} size="xs" className={cn(done && 'text-positive')} />
    </button>
  )
}

function ActionRow({ a }: { a: TraceAction }) {
  if (a.kind === 'tool') {
    return (
      <div className="flex items-center gap-2 py-0.5 text-code-xs">
        <Icon icon={Wrench} size="xs" className={a.isError ? 'text-negative' : 'text-positive'} />
        <span className="font-mono text-foreground">{a.toolName}</span>
        <span className="text-ink-3">{a.toolSource}</span>
        <span className="ml-auto tabular-nums text-muted-foreground">{fmtMs(a.execMs)}</span>
        {a.errorCode && <span className="text-negative">[{a.errorCode}]</span>}
        {!a.ok && !a.errorCode && <span className="text-negative">failed</span>}
      </div>
    )
  }
  return (
    <div className="flex items-center gap-2 py-0.5 text-code-xs">
      <Icon icon={Brain} size="xs" className={a.apiErrorClass ? 'text-negative' : 'text-info'} />
      <span className="font-mono text-foreground">{a.model}</span>
      <span className="text-ink-3">
        {fmtTok(a.tokensInput)}→{fmtTok(a.tokensOutput)}
        {a.tokensReasoning > 0 && ` (+${fmtTok(a.tokensReasoning)} think)`}
      </span>
      {a.effort && <span className="text-ink-3">· {a.effort}</span>}
      <span className="ml-auto tabular-nums text-muted-foreground">
        {fmtMs(a.latencyMs)}
        {a.ttftMs != null && ` · ttft ${fmtMs(a.ttftMs)}`}
      </span>
      {a.apiErrorClass && <span className="text-negative">{a.apiErrorClass}</span>}
    </div>
  )
}

function TurnCard({ turn, depth }: { turn: TraceTurnNode; depth: number }) {
  const bad = turn.flags.some((f) => FLAG_BAD.has(f))
  const warn = turn.flags.length > 0 && !bad
  return (
    <div style={{ marginLeft: depth * 20 }} className="relative">
      {depth > 0 && (
        <Icon icon={CornerDownRight} size="xs" className="absolute -left-4 top-3 text-ink-3" />
      )}
      <div
        className={cn(
          'rounded-lg border bg-card p-3',
          bad ? 'border-negative/40' : warn ? 'border-warning/40' : 'border-border',
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Icon icon={Bot} size="xs" className="text-brand-ink" />
          <span className="font-medium text-foreground">{turn.agentId}</span>
          {turn.agentKind && <span className="text-code-xs text-ink-3">{turn.agentKind}</span>}
          <span className="rounded-full border border-border bg-muted/40 px-1.5 text-code-xs text-muted-foreground">
            {turn.model}
          </span>
          {turn.outcome && turn.outcome !== 'success' && (
            <span className="text-code-xs text-negative">{turn.outcome}</span>
          )}
          <span className="ml-auto flex items-center gap-2 text-code-xs tabular-nums text-muted-foreground">
            <span>{fmtCost(turn.costUsd)}</span>
            <span>{fmtMs(turn.latencyMs)}</span>
            <span>
              {fmtTok(turn.tokensInput)}→{fmtTok(turn.tokensOutput)}
            </span>
          </span>
        </div>

        {turn.flags.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {turn.flags.map((f) => (
              <span
                key={f}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-code-xs',
                  FLAG_BAD.has(f) ? 'bg-negative-tint text-negative' : 'bg-warning-tint text-warning-ink',
                )}
              >
                <Icon icon={AlertTriangle} size="xs" /> {FLAG_LABEL[f]}
              </span>
            ))}
          </div>
        )}

        {turn.actions.length > 0 && (
          <details className="mt-2 group">
            <summary className="cursor-pointer select-none text-code-xs text-muted-foreground hover:text-foreground">
              {turn.actions.length} action{turn.actions.length === 1 ? '' : 's'} ·{' '}
              {turn.toolCallsCount ?? 0} tools · {turn.llmCallsCount ?? 0} llm
            </summary>
            <div className="mt-1 border-l border-border pl-3">
              {turn.actions.map((a, i) => (
                <ActionRow key={i} a={a} />
              ))}
            </div>
          </details>
        )}

        <div className="mt-2 flex flex-wrap gap-1.5">
          <CopyChip label="run" value={turn.runId} />
          <CopyChip label="span" value={turn.spanId} />
          {turn.goalId && <CopyChip label="goal" value={turn.goalId} />}
        </div>
      </div>
    </div>
  )
}

// Build the causal forest: roots are turns whose parent is outside the saga (human/self-start);
// children hang off `causes` edges. Falls back to chronological order if there are no edges.
function buildForest(trace: InteractionTrace): { turn: TraceTurnNode; depth: number }[] {
  const byId = new Map(trace.turns.map((t) => [t.runId, t]))
  const childrenOf = new Map<string, string[]>()
  for (const e of trace.edges) {
    if (e.type !== 'causes') continue
    if (!childrenOf.has(e.from)) childrenOf.set(e.from, [])
    childrenOf.get(e.from)!.push(e.to)
  }
  const out: { turn: TraceTurnNode; depth: number }[] = []
  const seen = new Set<string>()
  const walk = (runId: string, depth: number) => {
    const t = byId.get(runId)
    if (!t || seen.has(runId)) return
    seen.add(runId)
    out.push({ turn: t, depth })
    for (const c of childrenOf.get(runId) ?? []) walk(c, depth + 1)
  }
  for (const t of trace.turns) {
    if (!t.parentRunId || !byId.has(t.parentRunId)) walk(t.runId, 0)
  }
  // Any turn not reached (cycle / orphan) — append flat so nothing is hidden.
  for (const t of trace.turns) if (!seen.has(t.runId)) out.push({ turn: t, depth: 0 })
  return out
}

function TraceView({ trace, matchedAs }: { trace: InteractionTrace; matchedAs: string }) {
  const forest = useMemo(() => buildForest(trace), [trace])
  const s = trace.summary
  const [copied, setCopied] = useState(false)

  const promote = () => {
    const { json } = traceToScenario(trace)
    void navigator.clipboard?.writeText(JSON.stringify(json, null, 2))
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div className="space-y-4">
      <Card padding="default">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="font-mono text-code-xs text-ink-3">trace {shortId(trace.traceId)}</span>
          <span className="text-code-xs text-ink-3">matched as {matchedAs}</span>
          {s.anomalies > 0 && (
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-code-xs',
                'bg-warning-tint text-warning-ink',
              )}
            >
              <Icon icon={AlertTriangle} size="xs" /> {s.anomalies} anomal{s.anomalies === 1 ? 'y' : 'ies'}
            </span>
          )}
          <button
            type="button"
            onClick={promote}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md border border-brand/40 bg-brand-tint px-2.5 py-1 text-code-xs text-brand-ink hover:bg-brand/10"
            title="Generate a qa/agents-training T-*.json regression scenario from this interaction (copied to clipboard)"
          >
            <Icon icon={copied ? FileDown : Copy} size="xs" /> {copied ? 'copied scenario' : 'promote to QA scenario'}
          </button>
        </div>
        <div className="mt-3 grid grid-cols-3 gap-3 text-center sm:grid-cols-6">
          <Stat label="turns" value={String(s.turns)} />
          <Stat label="agents" value={String(s.agents.length)} />
          <Stat label="cost" value={fmtCost(s.costUsd)} />
          <Stat label="tokens" value={`${fmtTok(s.tokensIn)}→${fmtTok(s.tokensOut)}`} />
          <Stat label="tools/llm" value={`${s.toolCalls}/${s.llmCalls}`} />
          <Stat label="wall" value={fmtMs(s.wallMs)} bad={s.errors > 0} />
        </div>
      </Card>

      <div className="space-y-2">
        {forest.map(({ turn, depth }) => (
          <div key={turn.runId}>
            {depth === 0 && turn.triggeredByMessageIds.length > 0 && (
              <div className="mb-1 flex items-center gap-1.5 text-code-xs text-ink-3">
                <Icon icon={MessageSquare} size="xs" />
                triggered by {turn.triggeredByMessageIds.map(shortId).join(', ')}
              </div>
            )}
            <TurnCard turn={turn} depth={depth} />
          </div>
        ))}
      </div>
    </div>
  )
}

function Stat({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <div>
      <div className={cn('text-sm font-semibold tabular-nums', bad ? 'text-negative' : 'text-foreground')}>{value}</div>
      <div className="text-code-xs text-ink-3">{label}</div>
    </div>
  )
}

export function InspectPage() {
  const [params, setParams] = useSearchParams()
  const urlKey = params.get('key') ?? ''
  const [input, setInput] = useState(urlKey)
  const [activeKey, setActiveKey] = useState<string | null>(urlKey || null)

  useEffect(() => {
    setInput(urlKey)
    setActiveKey(urlKey || null)
  }, [urlKey])

  const { data, isFetching, error } = useTrace(activeKey)

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    const k = input.trim()
    setActiveKey(k || null)
    setParams(k ? { key: k } : {}, { replace: true })
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8">
      <h1 className="text-lg font-semibold text-foreground">Interaction Inspector</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Paste a trace id, run id, message id, or thread/channel id — see the whole human↔agent interaction.
      </p>

      <form onSubmit={submit} className="mt-4 flex gap-2">
        <div className="relative flex-1">
          <Icon icon={Search} size="xs" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-3" />
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="run / trace / message / thread id"
            className="w-full pl-9 font-mono"
            autoFocus
          />
        </div>
        <button type="submit" className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          Inspect
        </button>
      </form>

      <div className="mt-6">
        {isFetching && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> assembling interaction…
          </div>
        )}
        {!isFetching && error && (
          <Card padding="default" className="text-sm text-muted-foreground">
            No interaction found for <span className="font-mono text-foreground">{activeKey}</span>. It may
            predate trace capture, or the agents haven&apos;t run the trace-enabled runtime yet.
          </Card>
        )}
        {!isFetching && !error && data && <TraceView trace={data.trace} matchedAs={data.resolved.matchedAs} />}
        {!isFetching && !error && !activeKey && (
          <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-ink-3">
            Tip: hover any agent message in a channel and click the 🔍 to land here.
          </div>
        )}
      </div>
    </div>
  )
}
