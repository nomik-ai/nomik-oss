import * as React from "react"
import { AlertCircle, AlertTriangle, Check, Hourglass, Info, type LucideIcon } from "lucide-react"

import { cn } from "../../utils/cn"
import { Button } from "./button"
import { Callout } from "./callout"
import { Icon } from "./icon"

// next-UX P1 (wireframe section 04, frames 17–20) — the structured state banner: ONE
// shape for waiting/blocked, warnings, errors, and success receipts. The doctrine each
// tone enforces:
//   waiting  — "blocked ≠ broken": name the dependency + who/what unblocks it; calm
//              (info hue, never error red); resolution is the one action.
//   warning  — "warn early, quietly": the soft threshold + the ONE fix attached.
//              Never a warning you can't act on.
//   error    — "name the cause, offer the fix": what happened, why, the one action.
//              A bare "something went wrong" is a bug, not a state.
//   success  — "close the loop visibly": outcome + a verifiable artifact (receipt id,
//              lineage) — receipts, not vibes.
// Built ON Callout (inherits tone surface + the role=alert/status a11y convention);
// this adds the structure: icon · title (the WHAT) · body (the WHY / the named
// dependency) · mono artifact line · right-aligned quiet meta · 1–2 actions.
export type StateBannerTone = "waiting" | "info" | "warning" | "error" | "success"

const TONE_VARIANT: Record<StateBannerTone, "info" | "warning" | "destructive" | "positive"> = {
  waiting: "info",
  info: "info",
  warning: "warning",
  error: "destructive",
  success: "positive",
}

const TONE_ICON: Record<StateBannerTone, LucideIcon> = {
  waiting: Hourglass,
  info: Info,
  warning: AlertTriangle,
  error: AlertCircle,
  success: Check,
}

export interface StateBannerAction {
  label: string
  onClick: () => void
}

export interface StateBannerProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  tone: StateBannerTone
  /** What happened / what this is waiting on — the bold lead. */
  title: React.ReactNode
  /** Why / the named dependency / what happens next. */
  body?: React.ReactNode
  /** Verifiable artifact line (receipt id, PR ref, lineage) — mono, success doctrine. */
  artifact?: React.ReactNode
  /** Quiet right-aligned context ("gated 8m", "resets Jun 12", "auto-retry on"). */
  meta?: React.ReactNode
  /** THE one fix. */
  action?: StateBannerAction
  /** The rare pair (frame 17 "Extend / Stop"). */
  secondaryAction?: StateBannerAction
  /** Override the tone's default icon. */
  icon?: LucideIcon
}

export function StateBanner({
  tone, title, body, artifact, meta, action, secondaryAction, icon, className, ...props
}: StateBannerProps) {
  return (
    <Callout variant={TONE_VARIANT[tone]} size="lg" className={cn("flex items-start gap-2.5", className)} {...props}>
      <Icon icon={icon ?? TONE_ICON[tone]} size="sm" className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="font-medium text-foreground">{title}</span>
          {meta && <span className="ml-auto shrink-0 text-code-xs text-muted-foreground">{meta}</span>}
        </div>
        {body && <p className="mt-0.5 text-sm text-muted-foreground">{body}</p>}
        {artifact && <p className="mt-1 font-mono text-code-xs text-muted-foreground">{artifact}</p>}
        {(action || secondaryAction) && (
          <div className="mt-2 flex items-center gap-2">
            {action && (
              <Button size="sm" variant="outline" onClick={action.onClick}>
                {action.label}
              </Button>
            )}
            {secondaryAction && (
              <Button size="sm" variant="ghost" onClick={secondaryAction.onClick}>
                {secondaryAction.label}
              </Button>
            )}
          </div>
        )}
      </div>
    </Callout>
  )
}
