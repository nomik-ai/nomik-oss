import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { Icon } from "./icon"
import { cn } from "../../utils/cn"

// Standard page-level header: optional icon + title + description, with a
// right-aligned actions slot. Replaces 36+ hand-rolled `<header><h1>…</h1>…`
// blocks across the apps.
//
// Use <PageHeader> for routes (the title at the top of a screen) and
// <SectionHeader> for subsections within a route.

export interface PageHeaderProps {
  title: React.ReactNode
  description?: React.ReactNode
  icon?: LucideIcon
  /** Optional right-aligned actions (buttons, links, badges). */
  actions?: React.ReactNode
  className?: string
}

export function PageHeader({ title, description, icon, actions, className }: PageHeaderProps) {
  return (
    <header className={cn("flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between", className)}>
      <div className="flex items-start gap-3">
        {icon && <Icon icon={icon} size="lg" className="mt-1 shrink-0" />}
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold leading-tight tracking-tight">{title}</h1>
          {description && (
            <p className="text-sm text-muted-foreground">{description}</p>
          )}
        </div>
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
    </header>
  )
}
