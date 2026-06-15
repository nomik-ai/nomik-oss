import { Card, Icon, cn } from '@nomik/ui'
import { Sparkles, TrendingUp, RefreshCw, Moon, AlertTriangle, type LucideIcon } from 'lucide-react'
import type { ContextDeltaTick, ContextDeltaType } from '../lib/types'

// Context Genesis (B4 · CM4) — the living-context feed. A context is born → grows → sharpens →
// supersedes → decays over time, visibly, under the owner's control. The standing daily sweep streams
// each change as a gentle tick (never a blocking re-scan): a new world born, a context grown by a
// connector, a fact superseded (old kept in history), an idle venture gone dormant (recoverable). Read
// off the audit feed (context.delta.*). Presentational.

const TICK: Record<ContextDeltaType, { icon: LucideIcon; cls: string }> = {
  born: { icon: Sparkles, cls: 'text-brand-ink' },
  grows: { icon: TrendingUp, cls: 'text-success' },
  supersedes: { icon: RefreshCw, cls: 'text-warning' },
  decays: { icon: Moon, cls: 'text-muted-foreground' },
  dormant_tool: { icon: AlertTriangle, cls: 'text-warning' },
}

export function LivingContextFeed({ ticks, title = 'The living context' }: { ticks: ContextDeltaTick[]; title?: string }) {
  return (
    <Card role="region" aria-label="Living context feed" padding="none">
      <header className="border-b border-border px-3 py-2">
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <p className="text-[var(--text-size-label-xs)] text-muted-foreground">born → grows → supersedes → decays — a daily sweep keeps every context current</p>
      </header>
      {ticks.length === 0 ? (
        <p className="px-3 py-6 text-center text-sm text-muted-foreground">No changes yet — the daily sweep streams updates here.</p>
      ) : (
        <ol className="divide-y divide-border">
          {ticks.map((t, i) => {
            const m = TICK[t.type]
            return (
              <li key={i} className="flex items-start gap-2.5 px-3 py-2">
                <Icon icon={m.icon} size="sm" className={cn('mt-0.5 shrink-0', m.cls)} aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-foreground"><strong>{t.label}</strong> <span className="text-muted-foreground">— {t.detail}</span></span>
                  {t.when && <span className="block text-[var(--text-size-label-xs)] text-muted-foreground">{t.when}</span>}
                </span>
              </li>
            )
          })}
        </ol>
      )}
    </Card>
  )
}
