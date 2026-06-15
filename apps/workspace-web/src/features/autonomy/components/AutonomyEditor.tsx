import { AUTONOMY_CLASSES, type AutonomyClass, type AutonomyLevel, type AutonomyPosture } from '../types'
import { AutonomyDial } from './AutonomyDial'

interface AutonomyEditorProps {
  posture: AutonomyPosture
  onChange: (cls: AutonomyClass, level: AutonomyLevel) => void
}

// The full per-class dial set for one workspace.
export function AutonomyEditor({ posture, onChange }: AutonomyEditorProps) {
  return (
    <div>
      {AUTONOMY_CLASSES.map((def) => (
        <AutonomyDial
          key={def.id}
          def={def}
          value={posture[def.id]}
          onChange={(level) => onChange(def.id, level)}
        />
      ))}
    </div>
  )
}
