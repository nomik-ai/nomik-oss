import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "../../utils/cn"

// Inline soft-emphasis message. Lighter than <Alert> (which is p-4 with /50
// + /10 colors and an absolute-positioned svg layout for a notification box).
// Callout is for the inline pattern that emerged across the codebase:
// `border-X/(30|40) + bg-X/5 + text-X` — a faint wash + matching text color
// for governance notes, YAML error lists, run-detail error banners, etc.
//
// When to use which:
//   <Alert>   — full notification surface with optional icon, title,
//               description; uses role="alert"/role="status" automatically;
//               heavier visual weight (p-4, /10 bg).
//   <Callout> — inline note attached to a flow (under an editor, inside a
//               card, next to a row); lighter weight, no icon-positioning
//               magic, sized for density.
const calloutVariants = cva(
  "border",
  {
    variants: {
      variant: {
        positive:    "border-positive/30    bg-positive/5    text-positive",
        destructive: "border-destructive/40 bg-destructive/5 text-destructive",
        warning:     "border-warning/40     bg-warning/5     text-warning",
        info:        "border-info/40        bg-info/5        text-info",
        negative:    "border-negative/40    bg-negative/5    text-negative",
      },
      size: {
        // Dense — list items, status badges in flow.
        sm: "rounded-md p-2 text-xs",
        // Default — inline notes under inputs / editors.
        md: "rounded-md px-3 py-2 text-sm",
        // Hero — page-level callout (similar density to a small Card).
        lg: "rounded-lg p-3 text-sm",
      },
    },
    defaultVariants: {
      variant: "info",
      size: "md",
    },
  }
)

export interface CalloutProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof calloutVariants> {}

// `destructive` + `warning` interrupt the AT user (role="alert"); other
// variants are non-urgent and default to role="status". Mirrors Alert's
// convention so callers can pick the primitive on visual weight alone.
const Callout = React.forwardRef<HTMLDivElement, CalloutProps>(
  ({ className, variant, size, role, ...props }, ref) => (
    <div
      ref={ref}
      role={role ?? (variant === 'destructive' || variant === 'warning' ? 'alert' : 'status')}
      className={cn(calloutVariants({ variant, size }), className)}
      {...props}
    />
  )
)
Callout.displayName = "Callout"

export { Callout, calloutVariants }
