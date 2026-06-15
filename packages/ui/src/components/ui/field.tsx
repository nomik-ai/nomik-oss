import * as React from "react"
import { cn } from "../../utils/cn"

// Standard form-field wrapper: Label + control (Input / Textarea / Select /
// native <select>) get a consistent vertical gap from the T5 spacing
// scale (tokens.css §form-rhythm). Replaces ad-hoc `space-y-{n}` patterns
// that drifted across forms — every form-field gap should now route through
// this component so shifting the entire app's form rhythm is a one-file
// change (the CSS variable in tokens.css).
//
// Variants — pick by relationship, not by feel:
//   default  →  --space-field         (8px)  · standard Label → Input
//   tight    →  --space-field-tight   (4px)  · checkbox + label, metadata pair
//   compact  →  --space-field-compact (6px)  · Label + Input + help text cluster
//   loose    →  --space-field-loose   (12px) · Label wrapping a RadioGroup
//
// Use:
//   <Field>
//     <Label htmlFor="x">…</Label>
//     <Input id="x" … />
//   </Field>
export interface FieldProps extends React.HTMLAttributes<HTMLDivElement> {
  tight?: boolean
  compact?: boolean
  loose?: boolean
}

// One arbitrary-value class per variant — Tailwind v4 will read the CSS
// variable from tokens.css at runtime. Generating arbitrary classes (vs
// `space-y-2`) keeps the spacing scale authoritative in CSS, not duplicated
// in JS code.
const GAP_CLASS = {
  tight: "[&>*+*]:mt-[var(--space-field-tight)]",
  compact: "[&>*+*]:mt-[var(--space-field-compact)]",
  default: "[&>*+*]:mt-[var(--space-field)]",
  loose: "[&>*+*]:mt-[var(--space-field-loose)]",
} as const

const Field = React.forwardRef<HTMLDivElement, FieldProps>(
  ({ className, tight, compact, loose, ...props }, ref) => {
    const gap = tight
      ? GAP_CLASS.tight
      : compact
        ? GAP_CLASS.compact
        : loose
          ? GAP_CLASS.loose
          : GAP_CLASS.default
    return <div ref={ref} className={cn(gap, className)} {...props} />
  }
)
Field.displayName = "Field"

export { Field }
