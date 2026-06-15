import * as React from "react"
import { cn } from "../../utils/cn"

// Subsection header — smaller than PageHeader, sits inside a route between
// cards/sections. Replaces 27+ ad-hoc `<h2 className="text-lg font-semibold">`
// + description blocks.
export interface SectionHeaderProps {
  title: React.ReactNode
  description?: React.ReactNode
  /** Optional right-aligned actions. */
  actions?: React.ReactNode
  /** Render the heading as h2 (default) or h3. */
  as?: "h2" | "h3"
  className?: string
}

export function SectionHeader({ title, description, actions, as: As = "h2", className }: SectionHeaderProps) {
  return (
    <div className={cn("flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between", className)}>
      <div className="space-y-0.5">
        <As className="text-base font-semibold leading-tight">{title}</As>
        {description && (
          <p className="text-xs text-muted-foreground">{description}</p>
        )}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
    </div>
  )
}
