// Aggregate "deciding" presence line. In a fan-out channel every live member receives a message and
// runs a turn to decide whether to answer; the per-agent placeholder only appears once an agent
// actually starts producing output (pendingRows.hasStarted). Until then the deciders collapse into
// this one faint line instead of N "thinking…" rows. It promotes naturally: as each agent starts it
// drops out of `ids` and surfaces as its own MessageRow, and the line clears when the last decider
// resolves (replied or stayed silent).
import { Spinner } from '@nomik/ui'
import { readingLabel } from '../lib/readingLabel'

interface ReadingRowProps {
  ids: string[]
  labelOf: (id: string) => string
}

export function ReadingRow({ ids, labelOf }: ReadingRowProps) {
  if (ids.length === 0) return null
  return (
    <div role="status" className="flex items-center gap-1.5 px-4 py-1 text-code-xs text-muted-foreground">
      <Spinner size="xs" />
      <span>{readingLabel(ids.map((id) => labelOf(id)))}</span>
    </div>
  )
}
