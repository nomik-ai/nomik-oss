import * as React from "react"
import { Spinner } from "./spinner"
import { cn } from "../../utils/cn"

// Standardized "we're fetching" inline row. Replaces 16+ sites that hand-roll
// `<div className="flex items-center gap-2 text-muted-foreground"><Loader2 …>`.
//
// Use <LoadingState /> for inline (alongside other text); use
// <LoadingState block /> for full-section centered loading.
export interface LoadingStateProps {
  /** Visible label, defaults to "Loading…". Pass empty string to hide. */
  label?: React.ReactNode
  size?: "sm" | "md"
  /** Center on its own line (vertical) rather than rendering inline. */
  block?: boolean
  className?: string
}

export function LoadingState({ label = "Loading…", size = "sm", block, className }: LoadingStateProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "flex items-center gap-2 text-sm text-muted-foreground",
        block && "justify-center py-8",
        className,
      )}
    >
      <Spinner size={size} />
      {label !== "" && <span>{label}</span>}
    </div>
  )
}
