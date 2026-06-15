import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "../../utils/cn"

// <Tag> — a dense, squared, soft-tinted inline chip: skills, tools,
// priority/state/status markers, trigger modes, tag lists. Distinct from
// <Badge>, which is the rounded-full, solid-fill status pill. The shape
// language is deliberately different so the two don't blur together:
//   Badge → rounded-full, solid color, "this thing's status"
//   Tag   → squared (rounded), soft tint, "a label on this thing"
//
// `tone` sets a soft bg-tint + matching foreground (the same color pairs the
// status -tint tokens encode). `mono` switches to the code typeface for
// identifier-like values (skill names, tool names, event kinds).
//
//   <Tag tone="danger">high</Tag>
//   <Tag tone="brand" mono>python</Tag>
const tagVariants = cva(
  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-label-xs font-medium",
  {
    variants: {
      tone: {
        neutral:   "bg-muted text-muted-foreground",
        brand:     "bg-brand-tint text-primary",
        success:   "bg-success-tint text-success",
        warning:   "bg-warning-tint text-warning",
        danger:    "bg-destructive-tint text-destructive",
        info:      "bg-info-tint text-info",
        signature: "bg-signature-tint text-signature",
      },
      mono: { true: "font-mono", false: "" },
    },
    defaultVariants: { tone: "neutral", mono: false },
  },
)

export interface TagProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof tagVariants> {}

const Tag = React.forwardRef<HTMLSpanElement, TagProps>(
  ({ className, tone, mono, ...props }, ref) => (
    <span ref={ref} className={cn(tagVariants({ tone, mono }), className)} {...props} />
  ),
)
Tag.displayName = "Tag"

export { Tag, tagVariants }
