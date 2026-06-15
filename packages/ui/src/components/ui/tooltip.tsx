import * as React from "react"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"
import { cn } from "../../utils/cn"

// Thin wrapper over Radix Tooltip. Pair with `<TooltipProvider>` at the app
// root once (already wrapped via main.tsx if used). For one-off uses,
// `<Tooltip>` self-provides via `delayDuration` default.
//
// Use for hover-only informational tips — NOT for menus (DropdownMenu),
// NOT for floating panels (Popover), NOT for modal surfaces (Dialog).
const TooltipProvider = TooltipPrimitive.Provider
const Tooltip = TooltipPrimitive.Root
const TooltipTrigger = TooltipPrimitive.Trigger

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        "z-tooltip overflow-hidden rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
        className,
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName

// Convenience wrapper — collapses the 4-component Radix dance into a single
// line for the common "icon-only button needs a hover hint" case:
//
//   <TooltipHint label="Recreate agent">
//     <Button variant="ghost" size="icon" aria-label="Recreate agent">…</Button>
//   </TooltipHint>
//
// Use this for the 95% case. Reach for the raw Tooltip / TooltipTrigger /
// TooltipContent trio only when you need custom side, alignment, or content
// that isn't a single label string.
//
// IMPORTANT — pair with aria-label on the underlying control. The visual
// tooltip is hover-only (keyboard-accessible via focus, but not announced
// to AT). The aria-label is what screen readers actually use; the tooltip
// is decoration for sighted users.
export interface TooltipHintProps {
  label: React.ReactNode
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  /** Delay before the tip appears (ms). Radix default is 700; we default
   *  to 250 because most usage is for dense toolbars where 700ms feels
   *  unresponsive. */
  delayDuration?: number
  children: React.ReactElement
}

function TooltipHint({ label, side = 'top', align = 'center', delayDuration = 250, children }: TooltipHintProps) {
  return (
    <Tooltip delayDuration={delayDuration}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} align={align}>{label}</TooltipContent>
    </Tooltip>
  )
}

export { Tooltip, TooltipContent, TooltipHint, TooltipProvider, TooltipTrigger }
