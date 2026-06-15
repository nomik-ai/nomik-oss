// next-UX records-plane B2 · U2 — the layout switcher. Picks the active record_view `kind`; the choice
// is what "Save view" persists. Built on the same tablist pattern as the saved-view bar (no segmented-
// control primitive in @nomik/ui), so it inherits the design system.
import { cn } from '@nomik/ui'
import { Calendar, Columns3, LayoutGrid, SquarePen, Table2 } from 'lucide-react'
import type { ViewKind } from '../api/types'

const LAYOUTS: { kind: ViewKind; label: string; icon: typeof Table2 }[] = [
  { kind: 'table', label: 'Table', icon: Table2 },
  { kind: 'kanban', label: 'Board', icon: Columns3 },
  { kind: 'calendar', label: 'Calendar', icon: Calendar },
  { kind: 'gallery', label: 'Gallery', icon: LayoutGrid },
  { kind: 'form', label: 'Form', icon: SquarePen },
]

export function LayoutSwitcher({ value, onChange }: { value: ViewKind; onChange: (kind: ViewKind) => void }) {
  return (
    <div role="tablist" aria-label="Record layout" className="inline-flex h-8 items-center gap-0.5 rounded-md border border-border p-0.5">
      {LAYOUTS.map((l) => {
        const active = value === l.kind
        return (
          <button
            key={l.kind} type="button" role="tab" aria-selected={active} title={l.label} aria-label={l.label}
            onClick={() => onChange(l.kind)}
            className={cn(
              'inline-flex h-full items-center rounded px-2 transition-colors',
              active ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
            )}
          >
            <l.icon className="size-4" aria-hidden />
          </button>
        )
      })}
    </div>
  )
}
