import { useCallback, useMemo } from 'react'
import { DollarSign } from 'lucide-react'
import { Card, Icon } from '@nomik/ui'
import { useFormatters } from '@/shared/intl'
import type { StepRunRow } from '../api/types'

interface Props {
  steps: StepRunRow[]
  totalUsdCents: number
}

// Per-step cost breakdown for a run. Shows total + a stacked bar broken
// out by step + a sorted list (most expensive first) so the operator can
// answer "which step ate the budget?" without scanning every row.
export function RunCostBreakdown({ steps, totalUsdCents }: Props) {
  const fmt = useFormatters()
  // USD cost (integer cents). Preserve the sub-cent affordance, but localize the number per the viewer.
  const formatCents = useCallback((c: number): string => {
    if (c === 0) return fmt.currencyMinor(0, 'USD')
    if (c < 1) return `<${fmt.currencyMinor(1, 'USD')}`
    return fmt.currencyMinor(c, 'USD')
  }, [fmt])
  const sorted = useMemo(() => {
    return [...steps]
      .filter((s) => s.costUsdCents > 0)
      .sort((a, b) => b.costUsdCents - a.costUsdCents)
  }, [steps])

  if (totalUsdCents === 0 && sorted.length === 0) return null

  return (
    <Card>
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="inline-flex items-center gap-1.5 text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <Icon icon={DollarSign} size="xs" />
          Cost
        </div>
        <div className="text-sm tabular-nums font-medium">{formatCents(totalUsdCents)}</div>
      </div>
      {sorted.length > 0 ? (
        <>
          {/* Stacked bar */}
          <div className="flex h-1.5 w-full overflow-hidden border-b border-border">
            {sorted.map((s, i) => (
              <div
                key={s.id}
                className={`${BAR_COLOR[i % BAR_COLOR.length]} h-full`}
                style={{ width: `${(s.costUsdCents / totalUsdCents) * 100}%` }}
                title={`${s.stepId}: ${formatCents(s.costUsdCents)}`}
              />
            ))}
          </div>
          <ul className="divide-y divide-border">
            {sorted.map((s, i) => (
              <li key={s.id} className="grid grid-cols-[0.75rem_1fr_5rem_4rem] items-center gap-2 px-3 py-1.5 text-xs">
                <span className={`inline-block h-2 w-2 rounded-sm ${BAR_COLOR[i % BAR_COLOR.length]}`} />
                <span className="truncate font-medium">{s.stepId}</span>
                <span className="truncate text-right text-muted-foreground">{s.kind}</span>
                <span className="text-right tabular-nums">{formatCents(s.costUsdCents)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div className="px-3 py-2 text-xs text-muted-foreground">
          No paid steps yet. Cost rolls in as connector / agent_task steps run.
        </div>
      )}
    </Card>
  )
}

// Six neutral hues that play nicely with the design tokens; cycled when the
// step count exceeds the palette. Kept inline (not in stepIconography) since
// these are cost-bar fills not per-kind accents.
const BAR_COLOR = [
  'bg-chart-1',
  'bg-chart-2',
  'bg-chart-3',
  'bg-chart-4',
  'bg-chart-5',
  'bg-primary',
]
