import * as React from "react"

import { cn } from "../../utils/cn"
import { FIELD_CLASS } from "./input"

export interface TextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {}

const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, ...props }, ref) => {
    return (
      <textarea
        className={cn(
          FIELD_CLASS,
          "flex min-h-[80px] w-full px-3 py-2 text-sm resize-vertical",
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }
)
Textarea.displayName = "Textarea"

export { Textarea }
