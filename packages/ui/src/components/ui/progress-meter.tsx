import * as React from "react"

import { cn } from "../../utils/cn"

// next-UX P1 (wireframe section 04 + section 10) — the accessible progress meter:
// ONE primitive for every "X of Y" bar — cost cap gauges, mandate spend, quota,
// budget-vs-actual. Replaces the ~hand-rolled `<div style={{width}}>` meters that
// shipped WITHOUT `role="progressbar"` (the cost cap gauge and the mandate spend bar),
// so screen readers got only the adjacent dollar text and never the proportion.
//
// The doctrine: never proportion-by-color-alone. The fill hue signals state (ok /
// warning / over) but the `aria-valuetext` always carries the human reading
// ("$240 of $500 · 48%"), and callers pair it with a visible label/number.
export type ProgressMeterTone = "default" | "ok" | "warning" | "over"

const FILL: Record<ProgressMeterTone, string> = {
  default: "bg-signature",
  ok: "bg-success",
  warning: "bg-warning",
  over: "bg-destructive",
}

export interface ProgressMeterProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "children"> {
  /** Current value (clamped to 0..max for the fill; aria-valuenow reports the raw value). */
  value: number
  /** Denominator. Defaults to 100 (so a bare `value` reads as a percent). */
  max?: number
  tone?: ProgressMeterTone
  /** Accessible name for the bar, e.g. "Spend against the monthly cap". REQUIRED — a
   *  progressbar with no name is invisible to AT. */
  label: string
  /** Human reading for AT + optional inline display, e.g. "$240 of $500". When omitted,
   *  the computed `NN%` is used. */
  valueText?: React.ReactNode
  /** Optional marker (same 0..max scale as `value`) — e.g. a soft-cap threshold notch.
   *  Decorative (aria-hidden); the state it implies rides `tone` + `valueText`. */
  threshold?: number
  /** Bar thickness. */
  size?: "sm" | "md"
}

export function ProgressMeter({
  value,
  max = 100,
  tone = "default",
  label,
  valueText,
  threshold,
  size = "md",
  className,
  ...props
}: ProgressMeterProps) {
  const safeMax = max > 0 ? max : 1
  const pct = Math.min(100, Math.max(0, (value / safeMax) * 100))
  const thresholdPct =
    threshold != null ? Math.min(100, Math.max(0, (threshold / safeMax) * 100)) : null
  const ariaValueText = typeof valueText === "string" ? valueText : `${Math.round(pct)}%`
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={Math.round(safeMax)}
      aria-valuetext={ariaValueText}
      aria-label={label}
      className={cn(
        "relative w-full overflow-hidden rounded-full bg-muted",
        size === "sm" ? "h-1.5" : "h-2",
        className,
      )}
      {...props}
    >
      <div
        className={cn("h-full rounded-full transition-[width] duration-300", FILL[tone])}
        style={{ width: `${pct}%` }}
      />
      {thresholdPct != null && (
        <span
          aria-hidden="true"
          className="absolute inset-y-0 w-px bg-foreground/30"
          style={{ left: `${thresholdPct}%` }}
        />
      )}
    </div>
  )
}
