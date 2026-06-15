import * as React from "react"
import { cn } from "../../utils/cn"

/**
 * Skeleton — loading placeholder. Inherits `bg-muted` with a pulse animation,
 * so the shape is the only decision callers need to make.
 *
 * Two ways to use:
 *   1. `<Skeleton className="h-4 w-32" />` — bare shape, any dimensions.
 *   2. `<Skeleton variant="text|circle|button|avatar" />` — semantic shape
 *      with sensible defaults that match the corresponding live primitive.
 *
 * The variant API exists so MessageListSkeleton / list placeholders / form
 * skeletons can compose recognizable shapes without re-typing the same
 * `h-N w-N rounded-X` triple at every call site. It also lets visual-regression
 * baselines tell "this is a placeholder for X" from "this is a generic box."
 *
 * `<SkeletonRow>` is the chat-message-shaped composite — one avatar + name +
 * one or two body lines, in the MessageRow geometry. Use it for any list of
 * message-shaped rows (channel feed, thread pane, search results).
 */
export interface SkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: "text" | "circle" | "button" | "avatar" | "block"
  /** For `variant="text"`: the line width as a Tailwind class (defaults to "w-32"). */
  width?: string
}

const VARIANT_CLASS: Record<NonNullable<SkeletonProps["variant"]>, string> = {
  // text = one line at body height (h-4 ≈ 16px ~ ~13px text + leading)
  text:   "h-4 w-32 rounded-sm",
  // circle = small status/avatar dot (sm avatar is 20px)
  circle: "h-5 w-5 rounded-full",
  // button = h-10 to match Button default-size hit area
  button: "h-10 w-24 rounded-md",
  // avatar = 32px (the chat-row recipe size — what MessageAvatar renders)
  avatar: "h-8 w-8 rounded-md",
  block:  "h-16 w-full rounded-md",
}

export function Skeleton({ className, variant, width, ...props }: SkeletonProps) {
  // When variant + width both passed, width wins for the `text` variant only —
  // the other variants are square-ish or fixed shapes where width override
  // doesn't make sense.
  const variantClass = variant ? VARIANT_CLASS[variant] : ""
  const widthClass = variant === "text" && width ? width : ""
  return (
    <div
      aria-hidden="true"
      className={cn(
        "animate-pulse bg-muted",
        // Bare-usage default — preserves back-compat for callers that just
        // pass `<Skeleton className="h-4 w-32" />` and expect rounded-md.
        !variant && "rounded-md",
        variantClass,
        // Width override comes after variantClass so it wins via Tailwind cascade.
        widthClass,
        className,
      )}
      {...props}
    />
  )
}

/**
 * SkeletonRow — chat-message-shaped placeholder. One avatar (32px) + a name
 * line + 1-2 body lines, laid out exactly like MessageRow (gap-[11px] · 32px
 * avatar · spec §5 anatomy). So `<SkeletonRow />` placeholders cross-fade
 * cleanly to real `<MessageRow />` rows without a layout jump.
 *
 * `lines` controls body density — single-line for short replies, two-line for
 * the typical multi-sentence rhythm. Width variation between lines is built in
 * (w-2/3 for the trailing line) so a list of SkeletonRows doesn't read as
 * suspiciously uniform — the same trick newspaper placeholders use.
 */
export interface SkeletonRowProps {
  lines?: 1 | 2
  className?: string
}

export function SkeletonRow({ lines = 2, className }: SkeletonRowProps) {
  return (
    <div className={cn("flex gap-[11px]", className)}>
      <Skeleton variant="avatar" className="shrink-0" />
      <div className="flex-1 space-y-2 min-w-0">
        <Skeleton variant="text" width="w-32" />
        <Skeleton variant="text" width="w-full" className="h-3" />
        {lines === 2 && <Skeleton variant="text" width="w-2/3" className="h-3" />}
      </div>
    </div>
  )
}
