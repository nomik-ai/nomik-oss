import { Icon, cn } from '@nomik/ui'
import { Lock } from 'lucide-react'
import {
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_LABEL,
  AUTONOMY_LEVEL_HINT,
  GATE_FLOORED_CLASSES,
  type AutonomyClassDef,
  type AutonomyLevel,
} from '../types'

interface AutonomyDialProps {
  def: AutonomyClassDef
  value: AutonomyLevel
  onChange: (level: AutonomyLevel) => void
}

// One action class with a 3-stop dial: suggest → one-click → auto.
// next-UX f40 — gate-floored classes (money) lock the `auto` stop: the gate never relaxes
// spend below approval, so the dial mustn't imply it can. The lock is shown, never hidden.
export function AutonomyDial({ def, value, onChange }: AutonomyDialProps) {
  const floored = GATE_FLOORED_CLASSES.has(def.id)
  return (
    <div className="space-y-2 border-b border-border py-4 last:border-0">
      <div className="flex items-baseline justify-between gap-3">
        <div>
          <p className="text-sm font-medium">{def.label}</p>
          <p className="text-xs text-muted-foreground">{def.description}</p>
        </div>
      </div>
      <div role="radiogroup" aria-label={`${def.label} autonomy`} className="flex gap-1">
        {AUTONOMY_LEVELS.map((level) => {
          const locked = floored && level === 'auto'
          const active = level === value && !locked
          return (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={active}
              aria-disabled={locked || undefined}
              disabled={locked}
              aria-label={
                locked
                  ? `${AUTONOMY_LEVEL_LABEL[level]} — locked; ${def.label.toLowerCase()} always needs a human`
                  : `${AUTONOMY_LEVEL_LABEL[level]} — ${AUTONOMY_LEVEL_HINT[level]}`
              }
              onClick={() => { if (!locked) onChange(level) }}
              title={locked ? `Floored — ${def.label.toLowerCase()} always needs human approval` : AUTONOMY_LEVEL_HINT[level]}
              className={cn(
                // Match the design-preview .topbar button.on recipe EXACTLY:
                // transparent border (layout-only), tint bg + lime text + bold on active.
                'flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-transparent px-3 py-1.5 text-xs transition-colors',
                active
                  ? 'nav-pill-active'
                  : locked
                    ? 'cursor-not-allowed bg-transparent text-muted-foreground/50'
                    : 'bg-transparent text-muted-foreground font-medium hover:bg-muted hover:text-foreground',
              )}
            >
              {locked && <Icon icon={Lock} size="xs" />}
              {AUTONOMY_LEVEL_LABEL[level]}
            </button>
          )
        })}
      </div>
      {floored && (
        <p className="flex items-center gap-1 text-label-xs text-muted-foreground">
          <Icon icon={Lock} size="xs" /> Floor: approval — {def.label.toLowerCase()} always waits for a human, even at the top stop (enforced server-side).
        </p>
      )}
    </div>
  )
}
