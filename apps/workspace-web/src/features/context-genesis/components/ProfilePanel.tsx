import { Card, cn, Icon } from '@nomik/ui'
import { Search } from 'lucide-react'
import type { ProfileProperty } from '../lib/types'
import { WORLD_STYLE, SENSITIVITY_STYLE } from '../lib/worldStyle'

// Context Genesis (B2 · G5) — the profile: the properties we defined, PROJECTED from the graph. Every
// value carries bucket (world) · sensitivity · confidence · source. A value under full confidence reads
// as "proposed" (F1: low-trust never auto-confirmed). Tapping a row opens its provenance — "why did it
// know?" — keeping the trust contract one tap away.
export function ProfilePanel({ properties, onOpenEntity, loading }: {
  properties: ProfileProperty[]
  onOpenEntity: (recordId: string, label: string) => void
  loading?: boolean
}) {
  if (!loading && properties.length === 0) {
    return (
      <Card padding="none" className="p-8 text-center">
        <p className="text-sm text-foreground">No profile values yet.</p>
        <p className="mt-1 text-sm text-muted-foreground">Values project here from the relationship graph as your worlds are built and confirmed.</p>
      </Card>
    )
  }
  return (
    <Card padding="none">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-[var(--text-size-label-xs)]">
        <span className="font-semibold text-foreground">Legend:</span>
        <Chip className={WORLD_STYLE.personal.tint + ' ' + WORLD_STYLE.personal.text}>Personal</Chip>
        <Chip className={WORLD_STYLE.professional.tint + ' ' + WORLD_STYLE.professional.text}>Professional</Chip>
        <Chip className="bg-warning-tint text-warning">financial</Chip>
        <Chip className="bg-persona-3/10 text-persona-3">owner-only</Chip>
        <span className="text-muted-foreground">· under-confidence values read as proposed</span>
      </div>
      <ul className="divide-y divide-border">
        {properties.map((p) => {
          const w = p.world ? WORLD_STYLE[p.world] : null
          const sens = SENSITIVITY_STYLE[p.sensitivity]
          const proposed = p.confidence != null && p.confidence < 0.75
          return (
            <li key={p.id} className="flex items-center gap-2 px-3 py-2">
              <button
                type="button" onClick={() => onOpenEntity(p.subjectRecordId, p.value)}
                aria-label={`${p.predicate}: ${p.value} — why did it know?`}
                className="flex min-w-0 flex-1 items-center gap-2 text-left hover:opacity-80"
              >
                <span className="w-28 shrink-0 truncate text-[var(--text-size-label-xs)] uppercase tracking-wide text-muted-foreground">{p.predicate}</span>
                <span className="min-w-0 truncate text-sm font-medium text-foreground">{p.value}</span>
                <Icon icon={Search} size="xs" className="shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
              <div className="flex shrink-0 items-center gap-1">
                {w && <Chip className={cn(w.tint, w.text)}>{w.label}</Chip>}
                {p.sensitivity !== 'normal' && <Chip className={sens.cls}>{sens.label}</Chip>}
                {proposed && <Chip className="bg-muted text-muted-foreground">proposed {p.confidence!.toFixed(2)}</Chip>}
              </div>
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

function Chip({ children, className }: { children: React.ReactNode; className?: string }) {
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[var(--text-size-label-xs)] font-medium', className)}>{children}</span>
}
