import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { cn } from "../../utils/cn"

// Single wrapper for lucide-react icons. Standardizes the four sizes used
// across the apps (xs/sm/md/lg → 12/16/20/24 px) and the optional spinning
// state, so callers stop reinventing `h-4 w-4` / `h-3.5 w-3.5` / etc.
//
// Usage:
//   <Icon icon={Search} />          // sm = 16px default
//   <Icon icon={Loader2} spin />    // spinning loader
//   <Icon icon={Bot} size="lg" />   // 24px tile icon

const SIZE: Record<NonNullable<IconProps["size"]>, string> = {
  xs:  "h-3 w-3",
  sm:  "h-4 w-4",
  md:  "h-5 w-5",
  lg:  "h-6 w-6",
  xl:  "h-8 w-8",
  // `2xl` (40px) / `3xl` (64px) are for empty-state hero icons — the only
  // place where an icon stands alone as decorative emphasis above text.
  "2xl": "h-10 w-10",
  "3xl": "h-16 w-16",
}

export interface IconProps extends React.HTMLAttributes<SVGSVGElement> {
  icon: LucideIcon
  size?: "xs" | "sm" | "md" | "lg" | "xl" | "2xl" | "3xl"
  /** Spin the icon (use with Loader2 or any rotation-friendly icon). */
  spin?: boolean
}

export function Icon({ icon: I, size = "sm", spin, className, ...props }: IconProps) {
  return <I className={cn(SIZE[size], spin && "animate-spin", className)} aria-hidden="true" {...props} />
}
