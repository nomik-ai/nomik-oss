import { useMemo } from 'react'
import { useParams } from 'react-router'
import { Bot, Check, ListChecks, Sparkles } from 'lucide-react'
import { Button, Card, CardContent, Icon, Spinner } from '@nomik/ui'
import { useAgents } from '@/features/agents/manage/hooks/useAgents'
import { useBoardTasks } from '@/features/board/hooks/useBoardTasks'

// gaps/12 A1 (frame 24d) — the D46 starter-context card: a freshly-arrived member's first
// land answers "who works for me · what do I own · what's the ONE thing waiting" without a
// tour. Shown while onboarded_at IS NULL; "Got it" stamps the once-only guard and this home
// becomes the ordinary member-context surface. Pure composition over existing reads (agents
// roster + the board read-model) — no new data plane.
export function StarterContextCard({
  displayName, memberId, onDismiss, dismissing,
}: { displayName: string; memberId: string; onDismiss: () => void; dismissing: boolean }) {
  const { wsId = '' } = useParams()
  const { agents } = useAgents()
  const { data: tasks } = useBoardTasks(wsId)

  const squad = agents ?? []
  const mine = useMemo(() => (tasks ?? []).filter((t) => t.owners.includes(memberId) && t.state !== 'done'), [tasks, memberId])
  // The ONE waiting item — your own oldest open item first, else the oldest unclaimed task on
  // the board (something concrete to pick up, never a list).
  const waiting = useMemo(() => {
    const open = (tasks ?? []).filter((t) => t.state === 'open')
    return mine[0] ?? open[open.length - 1] ?? null
  }, [tasks, mine])

  return (
    <Card className="border-signature/40 bg-signature-tint/30">
      <CardContent className="space-y-3 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <Icon icon={Sparkles} size="sm" className="text-signature" />
            <p className="text-sm font-semibold">Welcome, {displayName} — your lay of the land</p>
          </div>
          <Button size="sm" variant="outline" disabled={dismissing} onClick={onDismiss}>
            {dismissing ? <Spinner size="sm" /> : <Icon icon={Check} size="xs" className="mr-1" />}
            Got it
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <p className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Your squad</p>
            <p className="mt-1 flex items-center gap-1.5 text-sm">
              <Icon icon={Bot} size="xs" className="text-muted-foreground" />
              {squad.length === 0
                ? 'No agents yet — Nomik can staff one'
                : squad.map((a) => a.name).slice(0, 4).join(', ') + (squad.length > 4 ? ` +${squad.length - 4}` : '')}
            </p>
          </div>
          <div>
            <p className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">What you own</p>
            <p className="mt-1 flex items-center gap-1.5 text-sm">
              <Icon icon={ListChecks} size="xs" className="text-muted-foreground" />
              {mine.length === 0 ? 'Nothing assigned yet' : `${mine.length} open item${mine.length === 1 ? '' : 's'} on the board`}
            </p>
          </div>
          <div>
            <p className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">One thing waiting</p>
            <p className="mt-1 truncate text-sm">
              {waiting ? waiting.title : 'Nothing waiting — say hi in #general and Nomik takes it from there'}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
