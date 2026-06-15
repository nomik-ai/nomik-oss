import { cn } from '@nomik/ui'
import type { DepthLevel } from '../lib/types'
import { depthLabel } from '../lib/worldStyle'

// Context Genesis (B2 · G3) — the honest depth cue. ●○○ coarse → ●●○ deepening → ●●● deep. A filled
// dot is inference already spent here; an empty dot is depth still available. `live` pulses the dot
// being read right now. Never a percentage — depth is a count of how deep the read actually went.
export function DepthDots({ depth, live = false, className }: { depth: DepthLevel; live?: boolean; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-0.5', className)} role="img" aria-label={`depth: ${depthLabel(depth)}`}>
      {[1, 2, 3].map((i) => {
        const filled = i <= depth
        return (
          <span
            key={i}
            aria-hidden="true"
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              filled ? 'bg-foreground' : 'bg-transparent ring-1 ring-inset ring-border',
              live && i === depth && 'motion-safe:animate-pulse bg-brand',
            )}
          />
        )
      })}
    </span>
  )
}
