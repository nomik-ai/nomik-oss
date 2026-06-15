import { Check } from 'lucide-react'
import { cn, Icon } from '@nomik/ui'

// Compact horizontal progress for the onboarding wizard.
export function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <ol className="flex items-center gap-2 text-sm">
      {steps.map((label, i) => {
        const done = i < current
        const active = i === current
        return (
          <li key={label} className="flex items-center gap-2">
            <span
              className={cn(
                'flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold',
                done && 'bg-signature-tint text-signature-ink border border-signature',
                active && 'border border-signature text-signature bg-signature-tint',
                !done && !active && 'border border-border text-muted-foreground',
              )}
            >
              {done ? <Icon icon={Check} size="sm" /> : i + 1}
            </span>
            <span className={cn('hidden sm:inline', active ? 'text-foreground' : 'text-muted-foreground')}>
              {label}
            </span>
            {i < steps.length - 1 && <span className="mx-1 h-px w-6 bg-border" />}
          </li>
        )
      })}
    </ol>
  )
}
