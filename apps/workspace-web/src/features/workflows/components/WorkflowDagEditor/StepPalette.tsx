import { GripVertical } from 'lucide-react'
import type { StepKind } from '../../api/types'
import { STEP_KIND_META, STEP_KIND_ORDER } from './stepIconography'

// dataTransfer MIME for palette → canvas drops. The DagCanvas handler checks
// for this in `dataTransfer.types` and ignores any other drag origin (e.g. an
// OS file drag).
export const STEP_KIND_DRAG_MIME = 'application/x-nomik-step-kind'

// HTML5 dataTransfer.getData() returns '' during dragover/dragenter for
// security. To drive the live preview (which needs to know WHICH kind is
// being dragged BEFORE the drop), the palette also stashes the kind in this
// module-level ref on dragStart; the canvas reads it during dragOver and
// clears it on dragEnd. This is the standard workaround used by react-dnd,
// dnd-kit, and Figma's own internal drag system.
let currentDragKind: StepKind | null = null

// eslint-disable-next-line react-refresh/only-export-components -- co-located with the palette that owns the DnD contract
export function getCurrentDragKind(): StepKind | null {
  return currentDragKind
}

interface Props {
  onAdd: (kind: StepKind) => void
  disabled?: boolean
}

// Left rail — one chip per step kind. TWO ways to add:
//   1. Click → appends at the end (fast for "add to end")
//   2. Drag onto the canvas → drops at the cursor position (visual placement)
//
// We render real <button> elements (not @nomik/ui Button) because we need
// draggable + onDragStart, which the Radix-backed Button strips. The chip
// is still token-driven via Tailwind v4 utility classes.
export function StepPalette({ onAdd, disabled }: Props) {
  return (
    <aside className="w-56 shrink-0 overflow-y-auto border-r border-border bg-card/40 p-3">
      <h3 className="px-2 pb-2 text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">
        Step kinds
      </h3>
      <p className="px-2 pb-2 text-label-xs leading-snug text-muted-foreground">
        Click to add at end, or drag onto the canvas.
      </p>
      <ul className="space-y-1">
        {STEP_KIND_ORDER.map((kind) => {
          const meta = STEP_KIND_META[kind]
          const IconCmp = meta.icon
          return (
            <li key={kind}>
              <button
                type="button"
                draggable={!disabled}
                disabled={disabled}
                aria-label={`Add ${meta.label} step`}
                onClick={() => onAdd(kind)}
                onDragStart={(e) => {
                  e.dataTransfer.setData(STEP_KIND_DRAG_MIME, kind)
                  e.dataTransfer.effectAllowed = 'copy'
                  currentDragKind = kind
                }}
                onDragEnd={() => {
                  currentDragKind = null
                }}
                className="group flex h-auto w-full cursor-grab items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent active:cursor-grabbing disabled:cursor-not-allowed disabled:opacity-50"
              >
                <GripVertical aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground/60 group-hover:text-muted-foreground" />
                <IconCmp className="mt-0.5 h-4 w-4 shrink-0" style={{ color: meta.accent }} />
                <span className="flex min-w-0 flex-col">
                  <span className="text-xs font-medium leading-tight text-foreground">{meta.label}</span>
                  <span className="text-label-xs leading-tight text-muted-foreground line-clamp-2">
                    {meta.description}
                  </span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </aside>
  )
}
