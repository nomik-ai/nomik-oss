import type { ReactNode } from "react"
import { StateBanner } from "./state-banner"

// next-UX UI-sanitization R4 — the ONE error renderer. Bundles the StateBanner error doctrine
// ("name the cause, offer the fix") so a surface can't reduce it to bare red text again: pass the
// cause as `message` (usually `extractApiErrorMessage(err)`) and the fix as `onRetry` (the refetch).
export interface ErrorStateProps {
  /** What this is — the bold lead. Defaults to a generic title; prefer a specific one. */
  title?: ReactNode
  /** The cause — pass `extractApiErrorMessage(err)`. */
  message: ReactNode
  /** THE one fix — usually the query's `refetch`. */
  onRetry?: () => void
  retryLabel?: string
  className?: string
}

export function ErrorState({
  title = "Something went wrong",
  message,
  onRetry,
  retryLabel = "Retry",
  className,
}: ErrorStateProps) {
  return (
    <StateBanner
      tone="error"
      title={title}
      body={message}
      action={onRetry ? { label: retryLabel, onClick: onRetry } : undefined}
      className={className}
    />
  )
}
