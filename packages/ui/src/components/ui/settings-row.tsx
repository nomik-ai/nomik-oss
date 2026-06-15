import * as React from "react"
import { cn } from "../../utils/cn"

// One row in a settings panel: a label (+ optional hint) on the left, the
// editable control on the right. Standardizes the grid that AutonomyDial,
// OracleModelOfYou, and MemberContextHome were each reinventing.
//
// Layout (matches existing audit-flagged ad-hoc pattern):
//   grid-cols-[10rem_1fr] on ≥sm; stacked on mobile
//   label + hint share the left column, hint at text-label-xs muted
//
// Two children: Label content goes in `label`/`hint` props; the control
// itself is `children`.
export interface SettingsRowProps {
  /** Label text (sits at the top of the left column). */
  label: React.ReactNode
  /** Optional hint below the label (text-label-xs, muted). */
  hint?: React.ReactNode
  /** htmlFor — passed to the underlying <label> when set. */
  htmlFor?: string
  /** The control itself (Slider, Switch, SimpleSelect, Input, …). */
  children: React.ReactNode
  className?: string
}

export function SettingsRow({ label, hint, htmlFor, children, className }: SettingsRowProps) {
  return (
    <div className={cn("grid grid-cols-1 sm:grid-cols-[10rem_1fr] items-start gap-3", className)}>
      <div className="space-y-0.5">
        <label htmlFor={htmlFor} className="text-sm font-medium leading-tight">{label}</label>
        {hint && <p className="text-label-xs text-muted-foreground">{hint}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  )
}
