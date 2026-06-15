import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "../../utils/cn"

// Badges are small inline labels. Two axes: visual variant (semantic color)
// and size. The default size matches form-control density; xs is for very
// dense rows (chat reactions, kbd hints, tag chips). Pill variant collapses
// the border + bumps the rounding for chip-like uses.
const badgeVariants = cva(
  "inline-flex items-center font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2",
  {
    variants: {
      variant: {
        default:
          "border border-transparent bg-primary text-primary-foreground hover:bg-primary/80",
        secondary:
          "border border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/80",
        destructive:
          "border border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/80",
        success:
          "border border-transparent bg-success text-success-foreground hover:bg-success/80",
        warning:
          "border border-transparent bg-warning text-warning-foreground hover:bg-warning/80",
        outline:
          "border border-border text-foreground hover:bg-accent hover:text-accent-foreground",
        // Pill variant — for inline tag-chips/reactions. Same color slots as
        // outline but with a subtle background tint. Use with `size="xs"` for
        // dense chat surfaces; default size for cards.
        pill:
          "border border-border bg-card/50 text-muted-foreground hover:bg-accent",
      },
      size: {
        xs: "rounded-full px-1.5 py-0 text-label-xs",
        sm: "rounded-full px-2 py-0.5 text-xs",
        default: "rounded-full px-2.5 py-0.5 text-xs",
        lg: "rounded-md px-3 py-1 text-sm",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

// forwardRef so a Badge can be a Radix trigger (TooltipHint/Popover `asChild`).
const Badge = React.forwardRef<HTMLDivElement, BadgeProps>(
  ({ className, variant, size, ...props }, ref) => (
    <div ref={ref} className={cn(badgeVariants({ variant, size }), className)} {...props} />
  ),
)
Badge.displayName = "Badge"

export { Badge, badgeVariants }
