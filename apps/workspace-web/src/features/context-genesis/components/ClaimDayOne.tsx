import { Button, Card, Icon } from '@nomik/ui'
import { CheckCircle2, Layers, Users, RefreshCw } from 'lucide-react'

// Context Genesis (B2 · G7a) — the claim, then day one. We ask for commitment only after a real win:
// the worlds are mapped, the contexts are live, the fleet is staffed. "Keep this workspace?" — earned,
// not asked. Onboarding doesn't end, it HANDS OFF: a daily sweep keeps every context current (the
// living-context flywheel is B4). The one gated win that precedes this claim (chase the overdue
// invoice) is wired by B3's engagement layer.

interface ClaimDayOneProps {
  personalTotal: number
  professionalTotal: number
  contextCount: number
  onKeep: () => void
  onNotNow: () => void
  keeping?: boolean
}

export function ClaimDayOne({ personalTotal, professionalTotal, contextCount, onKeep, onNotNow, keeping }: ClaimDayOneProps) {
  return (
    <Card className="mx-auto w-full max-w-2xl p-6 sm:p-8">
      <div className="flex items-center gap-2 rounded-lg border border-[color:var(--positive-border)] bg-success-tint px-3 py-2 text-sm text-success">
        <Icon icon={CheckCircle2} size="sm" aria-hidden="true" />
        Your inbox is mapped into two clean worlds — and it&apos;s already working for you.
      </div>

      <h1 className="mt-5 text-2xl font-bold text-foreground">That&apos;s your real inbox, organized.</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Two worlds mapped · {contextCount} context{contextCount === 1 ? '' : 's'} · {personalTotal + professionalTotal} senders
        that matter. This workspace is yours — keep it?
      </p>

      <div className="mt-4 flex flex-wrap gap-3">
        <Button onClick={onKeep} disabled={keeping}>{keeping ? 'Keeping…' : 'Keep my workspace'}</Button>
        <Button variant="outline" onClick={onNotNow} disabled={keeping}>Not now</Button>
      </div>

      <div className="mt-6 grid gap-3 sm:grid-cols-3">
        <DayOneTile icon={Layers} label="contexts · live" sub={`${contextCount} worlds ready to work in`} />
        <DayOneTile icon={Users} label="fleet · ready" sub="your agents are staffed and standing by" />
        <DayOneTile icon={RefreshCw} label="keep it fresh" sub="a daily sweep keeps every context current" />
      </div>
    </Card>
  )
}

function DayOneTile({ icon, label, sub }: { icon: typeof Layers; label: string; sub: string }) {
  return (
    <Card padding="compact">
      <Icon icon={icon} size="sm" className="text-brand-ink" aria-hidden="true" />
      <p className="mt-2 text-[var(--text-size-label-xs)] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm text-foreground">{sub}</p>
    </Card>
  )
}
