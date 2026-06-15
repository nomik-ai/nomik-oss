import { Avatar } from '@nomik/ui/patterns'
import { cn } from '@nomik/ui'
import { colorFor, isOracle } from '@/shared/lib/identity'

// next-UX UI-sanitization R6 — the ONE crew/owner renderer. Replaces bespoke `name.slice(0,2)` monograms
// and the "N crew" count text with an overlapping avatar stack: agents carry the brand wash (the Oracle
// its mark), humans a per-identity persona colour, so ● human / ▢ agent reads at a glance. Composes the
// @nomik/ui Avatar pattern + shared/lib/identity — no new colour or initials logic. Presentational +
// pure (resolved crew in, no hooks); call sites build `crew` from useDirectory().nameFor(id).
export interface CrewMember {
  id: string
  label: string
  kind: 'human' | 'agent'
}

export function CrewStack({
  crew,
  max = 4,
  className,
}: {
  crew: ReadonlyArray<CrewMember>
  /** How many avatars before collapsing to "+N". */
  max?: number
  className?: string
}) {
  if (crew.length === 0) {
    return <span className={cn('text-code-xs text-muted-foreground', className)}>Unassigned</span>
  }
  const shown = crew.slice(0, max)
  const extra = crew.length - shown.length
  // Never colour-alone: the full crew is named for assistive tech.
  const names = crew.map((c) => c.label).join(', ')

  return (
    <span className={cn('inline-flex items-center', className)} aria-label={`Crew: ${names}`}>
      {shown.map((c, i) => (
        <span
          key={c.id}
          className={cn('rounded-full ring-2 ring-background', i > 0 && '-ml-1.5')}
          title={c.label}
          aria-hidden
        >
          <Avatar
            name={c.label}
            size="sm"
            tone={c.kind === 'agent' ? (isOracle(c.label) ? 'oracle' : 'agent') : 'default'}
            color={c.kind === 'human' ? colorFor(c.id, c.label).bg : undefined}
          />
        </span>
      ))}
      {extra > 0 && (
        <span
          className="-ml-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-label-xs font-medium text-muted-foreground ring-2 ring-background"
          aria-hidden
        >
          +{extra}
        </span>
      )}
    </span>
  )
}
