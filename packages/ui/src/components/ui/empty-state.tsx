import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { Icon } from "./icon"
import { cn } from "../../utils/cn"

// "No data yet" surface. Replaces 8+ hand-rolled
// `<div className="rounded-lg border border-dashed …">` blocks with icon +
// title + description + optional CTA.
//
// Use inside Cards (compact) or as a top-level standalone (block).
export interface EmptyStateProps {
  icon?: LucideIcon
  title: React.ReactNode
  description?: React.ReactNode
  /** Primary CTA (usually a <Button>). */
  action?: React.ReactNode
  /** Variant: `card` = bordered dashed surface (default).
   *  `bare` = no border, transparent (sits inside a parent Card already). */
  variant?: "card" | "bare"
  className?: string
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  variant = "card",
  className,
}: EmptyStateProps) {
  return (
    <div
      // a11y: announce when an empty state replaces a loading state (the common
      // "loaded → nothing here" transition) so AT users aren't left on a silent screen.
      role="status"
      className={cn(
        "flex flex-col items-center justify-center gap-3 px-4 py-10 text-center",
        variant === "card" && "rounded-lg border border-dashed border-border/60",
        className,
      )}
    >
      {icon && (
        <div className="text-muted-foreground/60">
          <Icon icon={icon} size="xl" />
        </div>
      )}
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {description && (
          <p className="text-xs text-muted-foreground max-w-prose">{description}</p>
        )}
      </div>
      {action && <div className="pt-1">{action}</div>}
    </div>
  )
}
