import { ArrowLeft, ArrowRight, Target } from 'lucide-react'
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Textarea, Icon } from '@nomik/ui'

interface Props {
  goal: string
  seedingGoal: boolean
  onGoalChange: (v: string) => void
  onBack: () => void
  onSkip: () => void
  onSubmit: () => void
}

// Step 3 — D23, Nomik proposes / operator accepts-or-edits the first goal.
// Drops into #general on submit; "Skip for now" stores the draft and advances.
export function StepFirstGoal({ goal, seedingGoal, onGoalChange, onBack, onSkip, onSubmit }: Props) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Icon icon={Target} size="md" />State your first goal</CardTitle>
        <CardDescription>
          One real thing you want done. Atlas will triage it; the squad picks it up. This drops into <span className="font-mono">#general</span>.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Textarea
          rows={4}
          placeholder="e.g. Spin up a public landing page for our beta waitlist."
          value={goal}
          onChange={(e) => onGoalChange(e.target.value)}
        />
        <div className="flex justify-between">
          <Button variant="ghost" onClick={onBack}>
            <Icon icon={ArrowLeft} size="sm" className="mr-2" />Back
          </Button>
          <div className="flex gap-2">
            <Button variant="outline" onClick={onSkip} disabled={seedingGoal}>Skip for now</Button>
            <Button variant="default" onClick={onSubmit} disabled={!goal.trim() || seedingGoal}>
              {seedingGoal ? 'Posting…' : <>Post to #general<Icon icon={ArrowRight} size="sm" className="ml-2" /></>}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}
