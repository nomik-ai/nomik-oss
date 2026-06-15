import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "../../utils/cn"

// <Dot> — a small round status/indicator dot. Shape-only: the COLOR stays a
// caller concern (the status→color maps like STATUS_DOT / STAGE_DOT live in
// app code), passed via className. This primitive owns the one thing that was
// copy-pasted ~16 times: the `h-1.5 w-1.5 rounded-full` (sm) / `h-2 w-2` (md)
// shape, plus the optional `animate-pulse` for live/working states.
//
//   <Dot className={STATUS_DOT[status]} pulse={status === 'working'} />
//   <Dot size="md" className={connected ? 'bg-success' : 'bg-offline'} />
const dotVariants = cva("inline-block rounded-full shrink-0", {
  variants: {
    size: {
      sm: "h-1.5 w-1.5",   // agent status, list rows
      md: "h-2 w-2",       // connection/stage/unread markers
    },
    pulse: { true: "animate-pulse", false: "" },
  },
  defaultVariants: { size: "sm", pulse: false },
})

export interface DotProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof dotVariants> {}

const Dot = React.forwardRef<HTMLSpanElement, DotProps>(
  ({ className, size, pulse, ...props }, ref) => (
    <span ref={ref} className={cn(dotVariants({ size, pulse }), className)} {...props} />
  ),
)
Dot.displayName = "Dot"

export { Dot, dotVariants }
