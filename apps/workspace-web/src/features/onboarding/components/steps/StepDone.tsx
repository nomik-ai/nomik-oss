import { MessageSquare, Sparkles } from 'lucide-react'
import { Icon,
  Alert, AlertDescription,
  Button,
  Card, CardContent, CardDescription, CardHeader, CardTitle,
} from '@nomik/ui'
import type { SeedFirstGoalResult } from '../../api/seedFirstGoal'
import type { InstantiateResult } from '@/features/templates/api/instantiateTemplate'

interface Props {
  result: InstantiateResult | null
  goalResult: SeedFirstGoalResult | null
  savedGoalDraft?: string
  currentWorkspaceName?: string
  onOpenChat: () => void
  onGoToDashboard: () => void
  /** next-UX 05b — first-run entry into the Context Genesis sweep (build your
   *  personal & professional worlds before meeting the Oracle). */
  onSetupContext: () => void
}

// Step 4 — done; hand off to the Oracle in the workspace chat (now an INTERNAL
// navigation — this surface lives inside workspace-web, so the parent routes to
// /workspaces/:id/c/global rather than the old cross-app redirect).
// Three distinct outcomes for the seeded goal: posted ✓, attempted-but-
// failed ⚠, skipped ℹ. Each gets its own banner.
export function StepDone({
  result, goalResult, savedGoalDraft, currentWorkspaceName,
  onOpenChat, onGoToDashboard, onSetupContext,
}: Props) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>You're set</CardTitle>
        <CardDescription>
          {result && result.created.length > 0
            ? `${result.created.length} agents are ready in ${currentWorkspaceName ?? 'your workspace'}.`
            : `${currentWorkspaceName ?? 'Your workspace'} is ready.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {goalResult?.goalCreated && (
          <Alert>
            <AlertDescription>
              Your first goal is on the <span className="font-medium">Goals</span> board as a proposal — open Goals to align and activate it.
              {goalResult.posted && <> It’s also in <span className="font-mono">#{goalResult.channelName ?? 'general'}</span> for the Oracle to triage.</>}
            </AlertDescription>
          </Alert>
        )}
        {goalResult && !goalResult.goalCreated && (
          <Alert variant="warning">
            <AlertDescription>
              Your goal is saved{goalResult.error ? ` (${goalResult.error})` : ''}, but we couldn’t add it to the Goals board yet — you can propose it from the Goals page.
            </AlertDescription>
          </Alert>
        )}
        {!goalResult && savedGoalDraft && (
          <Alert variant="info">
            <AlertDescription>
              Your goal is saved locally — paste it into <span className="font-mono">#general</span> when you reach the chat.
            </AlertDescription>
          </Alert>
        )}
        <p className="text-sm text-muted-foreground">
          Open the workspace chat to meet the Oracle — it takes it from here. Or set up
          your context first, so the Oracle starts knowing who and what matters.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button variant="brand-glow" onClick={onOpenChat}>
            <Icon icon={MessageSquare} size="sm" className="mr-2" />Open workspace chat
          </Button>
          <Button variant="outline" onClick={onSetupContext}>
            <Icon icon={Sparkles} size="sm" className="mr-2" />Set up your context
          </Button>
          <Button variant="outline" onClick={onGoToDashboard}>Go to workspace</Button>
        </div>
      </CardContent>
    </Card>
  )
}
