"use client"

import * as React from "react"
import * as SliderPrimitive from "@radix-ui/react-slider"

import { cn } from "../../utils/cn"

// Slider — single-value or range, dragged thumb on a track.
// Use for: depth/intensity dials, autonomy intervals, anything continuous.
// For discrete steps with names (Suggest / One-click / Auto), use RadioGroup
// or a tab strip — sliders are wrong for named choices.
//
// A11y: each thumb is a span with `role="slider"` (per Radix). axe requires
// each one to have an accessible name. Pass `thumbAriaLabel="X"` for a single
// thumb or `thumbAriaLabels={["min","max"]}` for a range. The component's
// aria-label (on the Root) names the slider as a whole and is forwarded
// automatically via `...props`.
interface SliderProps extends React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root> {
  /** Accessible name for the thumb (single-value sliders). */
  thumbAriaLabel?: string
  /** Per-thumb accessible names for range sliders. */
  thumbAriaLabels?: string[]
}

const Slider = React.forwardRef<
  React.ElementRef<typeof SliderPrimitive.Root>,
  SliderProps
>(({ className, thumbAriaLabel, thumbAriaLabels, ...props }, ref) => {
  const thumbCount = Array.isArray(props.value ?? props.defaultValue)
    ? (props.value ?? props.defaultValue)!.length
    : 1
  return (
    <SliderPrimitive.Root
      ref={ref}
      className={cn("relative flex w-full touch-none select-none items-center", className)}
      {...props}
    >
      <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-muted">
        <SliderPrimitive.Range className="absolute h-full bg-signature" />
      </SliderPrimitive.Track>
      {/* Render one thumb per value — Slider may be single (one thumb) or range (two). */}
      {Array.from({ length: thumbCount }).map((_, i) => (
        <SliderPrimitive.Thumb
          key={i}
          aria-label={thumbAriaLabels?.[i] ?? thumbAriaLabel ?? (thumbCount > 1 ? `Value ${i + 1}` : "Value")}
          className="block h-4 w-4 rounded-full border border-signature bg-signature shadow-sm ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
        />
      ))}
    </SliderPrimitive.Root>
  )
})
Slider.displayName = SliderPrimitive.Root.displayName

export { Slider, type SliderProps }
