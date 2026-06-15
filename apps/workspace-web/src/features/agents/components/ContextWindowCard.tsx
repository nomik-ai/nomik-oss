import { cn, Tag, TooltipHint } from '@nomik/ui'
import type { ContextWindowSnapshot, ContextBySource } from '../dashboardTypes'

const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n))

// 4 × 25 = 100 squares; each square = 1% of the model's context window. Order matters: overhead
// (system + tool schemas) fills first, then conversation, then thinking, then tool results.
// Free space tails — operator sees the runway directly.
const GRID_COLS = 25
const GRID_ROWS = 4
const TOTAL_CELLS = GRID_COLS * GRID_ROWS
const STEP = 1 / TOTAL_CELLS // 1%

type LayerKey = keyof ContextBySource | 'free'
const LAYERS: { key: LayerKey; label: string; cls: string; outline?: boolean }[] = [
  { key: 'overhead', label: 'system + tools', cls: 'bg-muted-foreground/50' },
  { key: 'messages', label: 'messages', cls: 'bg-primary' },
  { key: 'thinking', label: 'thinking', cls: 'bg-signature' },
  { key: 'toolResults', label: 'tool results', cls: 'bg-warning' },
  { key: 'free', label: 'free', cls: 'border border-border bg-transparent', outline: true },
]

function classifyCell(idx: number, fractions: Record<LayerKey, number>): typeof LAYERS[number] {
  const cellPos = (idx + 0.5) * STEP
  let cum = 0
  for (const layer of LAYERS) {
    cum += fractions[layer.key]
    if (cellPos <= cum) return layer
  }
  return LAYERS[LAYERS.length - 1]!
}

interface Props {
  snapshot: ContextWindowSnapshot | null
  className?: string
}

export function ContextWindowCard({ snapshot, className }: Props) {
  if (!snapshot) {
    return (
      <div className={cn('rounded-md border bg-card px-3 py-2 text-code-xs text-muted-foreground', className)}>
        <span className="uppercase tracking-wide mr-2">Context window</span>
        No live session yet.
      </div>
    )
  }

  const { model, max, used, free, pctUsed, bySource } = snapshot
  const pctFree = 1 - pctUsed
  const fractions: Record<LayerKey, number> = {
    overhead: max > 0 ? bySource.overhead / max : 0,
    messages: max > 0 ? bySource.messages / max : 0,
    thinking: max > 0 ? bySource.thinking / max : 0,
    toolResults: max > 0 ? bySource.toolResults / max : 0,
    free: pctFree,
  }
  const sourceSum = fractions.overhead + fractions.messages + fractions.thinking + fractions.toolResults
  if (sourceSum > pctUsed && sourceSum > 0) {
    const scale = pctUsed / sourceSum
    fractions.overhead *= scale; fractions.messages *= scale; fractions.thinking *= scale; fractions.toolResults *= scale
  }

  const cells = Array.from({ length: TOTAL_CELLS }, (_, i) => classifyCell(i, fractions))
  const pctFreeStr = `${(pctFree * 100).toFixed(0)}%`
  const tone = pctFree < 0.1 ? 'danger' : pctFree < 0.2 ? 'warn' : 'ok'
  const headlineCls = tone === 'danger' ? 'text-destructive' : tone === 'warn' ? 'text-warning' : 'text-foreground'

  return (
    <div className={cn('rounded-md border bg-card px-3 py-2', tone === 'danger' && 'border-destructive/60', tone === 'warn' && 'border-warning/40', className)}>
      <div className="flex items-center gap-3 flex-wrap">
        <span className="text-code-xs text-muted-foreground uppercase tracking-wide">Context</span>
        <span className={cn('text-sm font-semibold tabular-nums', headlineCls)}>{pctFreeStr} free</span>
        <span className="text-code-xs text-muted-foreground tabular-nums">{fmtTok(free)} / {fmtTok(max)}</span>
        <span className="text-code-xs text-muted-foreground truncate flex-1 text-right" title={model}>{model}</span>
      </div>

      <div
        className="mt-1.5 grid gap-[2px]"
        style={{ gridTemplateColumns: `repeat(${GRID_COLS}, minmax(0, 1fr))` }}
        aria-label={`${pctFreeStr} of context window free`}
      >
        {cells.map((layer, i) => (
          <TooltipHint key={i} label={`${layer.label} · ${((i + 0.5) * STEP * 100).toFixed(0)}%`} side="top">
            <span className={cn('h-1.5 rounded-[1px]', layer.cls, layer.outline && 'opacity-50')} />
          </TooltipHint>
        ))}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10.5px] text-muted-foreground">
        {LAYERS.map((l) => {
          const v = l.key === 'free' ? free : bySource[l.key as keyof ContextBySource]
          if (v <= 0 && l.key !== 'free') return null
          return (
            <span key={l.key} className="inline-flex items-center gap-1">
              <span className={cn('h-1.5 w-1.5 rounded-[1px]', l.cls, l.outline && 'opacity-50')} />
              <span>{l.label}</span>
              <span className="tabular-nums text-foreground/80">{fmtTok(v)}</span>
            </span>
          )
        })}
        {tone !== 'ok' && (
          <Tag tone={tone === 'danger' ? 'danger' : 'warning'} className="ml-auto">
            {tone === 'danger' ? 'near cap' : 'approaching cap'}
          </Tag>
        )}
      </div>
    </div>
  )
}
