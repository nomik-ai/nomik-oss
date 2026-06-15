import { ArrowLeft, ArrowRight } from 'lucide-react'
import { Icon, Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@nomik/ui'
import { AutonomyEditor } from '@/features/autonomy/components/AutonomyEditor'
import type { AutonomyClass, AutonomyLevel, AutonomyPosture } from '@/features/autonomy/types'
import type { FleetTemplate } from '@/features/templates/types'

interface Props {
  template: FleetTemplate
  posture: AutonomyPosture
  onLevelChange: (cls: AutonomyClass, level: AutonomyLevel) => void
  onBack: () => void
  onContinue: () => void
}

// Step 2 — D14 owner-set autonomy posture, Nomik-tunable. The dial below
// edits in-place; savePostureAndAdvance() in the parent persists + bumps step.
export function StepAutonomy({ template, posture, onLevelChange, onBack, onContinue }: Props) {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Starting autonomy</CardTitle>
          <CardDescription>
            The Nomik proposes this posture for {template.name}. Adjust anything — you can change it later on the Autonomy page.
          </CardDescription>
        </CardHeader>
        <CardContent><AutonomyEditor posture={posture} onChange={onLevelChange} /></CardContent>
      </Card>
      <div className="flex justify-between">
        <Button variant="ghost" onClick={onBack}><Icon icon={ArrowLeft} size="sm" className="mr-2" />Back</Button>
        <Button variant="default" onClick={onContinue}>Continue<Icon icon={ArrowRight} size="sm" className="ml-2" /></Button>
      </div>
    </div>
  )
}
