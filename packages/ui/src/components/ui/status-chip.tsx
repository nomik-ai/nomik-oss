import * as React from "react"

import { cn } from "../../utils/cn"
import { Dot } from "./dot"

// next-UX P1 (wireframe section 04, frame 14) — THE status vocabulary: nine states, one
// language, the same dot+label on every entity (agent, goal, task, connector, approval,
// cap). Never color alone (a11y): the label always rides the hue, and `working` adds
// motion. Colors are EXISTING tokens only — the app's status conventions
// (success=running, warning=paused-ish, offline token, consequential=magenta for
// human-judgment states) centralized here instead of re-mapped per surface.
export type StatusKind =
  | "ok"        // online / healthy
  | "working"   // actively executing (pulses)
  | "live"      // you / streaming presence (brand signature)
  | "warning"   // soft threshold crossed
  | "blocked"   // waiting on a named dependency — calm, never error-red
  | "error"     // named failure with a fix
  | "approval"  // waiting on human judgment (consequential magenta)
  | "money"     // consequential spend — the spec's name for the magenta state; alias of `approval`'s hue
  | "resting"   // intentionally idle / standby
  | "offline"   // not running

const STATUS_DOT: Record<StatusKind, string> = {
  ok: "bg-success",
  working: "bg-success",
  live: "bg-signature",
  warning: "bg-warning",
  blocked: "bg-warning",
  error: "bg-destructive",
  approval: "bg-consequential",
  money: "bg-consequential",
  resting: "bg-muted-foreground/50",
  offline: "bg-offline",
}

const STATUS_TEXT: Record<StatusKind, string> = {
  ok: "text-foreground",
  working: "text-foreground",
  live: "text-foreground",
  warning: "text-foreground",
  blocked: "text-foreground",
  error: "text-destructive",
  approval: "text-foreground",
  money: "text-foreground",
  resting: "text-muted-foreground",
  offline: "text-muted-foreground",
}

const DEFAULT_LABEL: Record<StatusKind, string> = {
  ok: "ok",
  working: "working",
  live: "live",
  warning: "warning",
  blocked: "blocked",
  error: "error",
  approval: "needs approval",
  money: "spend",
  resting: "resting",
  offline: "offline",
}

export interface StatusChipProps extends React.HTMLAttributes<HTMLSpanElement> {
  status: StatusKind
  /** Override the default state word (e.g. "in review", "80%", "gated 8m"). */
  label?: string
}

/** Dot + label, one vocabulary. `<StatusChip status="working" />` ·
 *  `<StatusChip status="blocked" label="1 blocker" />` */
export function StatusChip({ status, label, className, ...props }: StatusChipProps) {
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 text-code-xs", STATUS_TEXT[status], className)}
      {...props}
    >
      <Dot className={STATUS_DOT[status]} pulse={status === "working"} />
      {label ?? DEFAULT_LABEL[status]}
    </span>
  )
}
