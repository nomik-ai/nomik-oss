// next-UX records-plane B2 · U2 — the §2 toolbar "Fields" control: toggle which promoted columns the
// grid shows (§4 visibleFields). Visibility only (drag-reorder is a later add); always keeps ≥1 column
// visible. The choice persists in the saved view's config.visibleFields.
import { Button, Checkbox, Popover, PopoverContent, PopoverTrigger } from '@nomik/ui'
import { SlidersHorizontal } from 'lucide-react'
import type { FieldDef } from '../api/types'

export function FieldsControl({ fields, visibleKeys, onToggle }: {
  fields: FieldDef[]              // the promoted (toggleable) fields, schema order
  visibleKeys: string[]          // the effective currently-visible set
  onToggle: (key: string) => void
}) {
  const hiddenCount = fields.length - visibleKeys.length
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant="outline" className="h-8" aria-label="Choose visible columns">
          <SlidersHorizontal className="mr-1.5 size-4" aria-hidden />
          Fields{hiddenCount > 0 ? ` · ${visibleKeys.length}/${fields.length}` : ''}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-56 p-1">
        <p className="px-2 py-1.5 text-code-xs font-medium text-muted-foreground">Visible columns</p>
        {fields.map((f) => {
          const on = visibleKeys.includes(f.key)
          const isLast = on && visibleKeys.length === 1 // never hide the last column
          return (
            <label key={f.key} className={`flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted/50 ${isLast ? 'opacity-60' : 'cursor-pointer'}`}>
              <Checkbox checked={on} disabled={isLast} onCheckedChange={() => onToggle(f.key)} aria-label={`Show ${f.label ?? f.key}`} />
              <span className="min-w-0 truncate">{f.label ?? f.key}</span>
            </label>
          )
        })}
      </PopoverContent>
    </Popover>
  )
}
