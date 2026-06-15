import { Check } from 'lucide-react'
import { cn, Icon } from '@nomik/ui'

// Multi-select agent picker: a wrapping row of toggle chips. Supports 0/1/many
// — clicking a chip adds/removes that agent from the array. Used for both
// owners and reviewers (soft assignment, never enforced by the tool layer).
export interface MultiAgentPickerProps {
  people: { id: string; label: string }[]
  selected: string[]
  onToggle: (id: string) => void
  emptyLabel: string
}

export function MultiAgentPicker({ people, selected, onToggle, emptyLabel }: MultiAgentPickerProps) {
  if (people.length === 0) {
    return <span className="text-code-xs text-muted-foreground">{emptyLabel}</span>
  }
  return (
    <div className="flex flex-wrap gap-1">
      {people.map((p) => {
        const on = selected.includes(p.id)
        return (
          <button
            key={p.id}
            type="button"
            onClick={() => onToggle(p.id)}
            title={p.id}
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-code-xs transition-colors',
              on
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border text-muted-foreground hover:text-foreground hover:border-primary/50',
            )}
          >
            {on && <Icon icon={Check} size="xs" />}
            {p.label}
          </button>
        )
      })}
    </div>
  )
}
