"use client"

import * as React from "react"
import * as CollapsiblePrimitive from "@radix-ui/react-collapsible"
import { ChevronDown } from "lucide-react"

import { cn } from "../../utils/cn"

// Radix Collapsible wrapper. Use for any "expand to reveal" disclosure
// (system prompts, tool details, error details) instead of the native
// `<details>/<summary>` — gives consistent chevron + smooth height
// animation + a11y (Space/Enter to toggle, proper aria-expanded).
//
// Standard composition:
//   <Collapsible>
//     <CollapsibleTrigger>…header…</CollapsibleTrigger>
//     <CollapsibleContent>…body…</CollapsibleContent>
//   </Collapsible>

const Collapsible = CollapsiblePrimitive.Root

const CollapsibleTrigger = React.forwardRef<
  React.ElementRef<typeof CollapsiblePrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
  <CollapsiblePrimitive.Trigger
    ref={ref}
    className={cn(
      "group inline-flex items-center gap-1.5 text-left text-sm text-muted-foreground hover:text-foreground transition-colors",
      className
    )}
    {...props}
  >
    <ChevronDown className="h-3.5 w-3.5 shrink-0 transition-transform duration-200 group-data-[state=open]:rotate-180" />
    {children}
  </CollapsiblePrimitive.Trigger>
))
CollapsibleTrigger.displayName = CollapsiblePrimitive.Trigger.displayName

const CollapsibleContent = React.forwardRef<
  React.ElementRef<typeof CollapsiblePrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof CollapsiblePrimitive.Content>
>(({ className, children, ...props }, ref) => (
  // Grid-template-rows animation (R4 / WORKSPACE-WEB-PERFORMANCE.md A3 — the
  // SOTA fix that supersedes height-keyframe accordion animations). The outer
  // grid animates `0fr → 1fr` (and the reverse) on the data-state change; the
  // inner div carries `overflow: hidden` + `min-h-0` so the content can shrink
  // without overflow-clip jank. Browser support: Chrome 117+ / Safari 18+ /
  // Firefox 127+ — all stable in 2026. GPU-friendly, no per-frame layout.
  <CollapsiblePrimitive.Content
    ref={ref}
    className={cn(
      "grid transition-[grid-template-rows] duration-200 ease-out",
      "data-[state=closed]:[grid-template-rows:0fr] data-[state=open]:[grid-template-rows:1fr]",
      className
    )}
    {...props}
  >
    <div className="overflow-hidden min-h-0">{children}</div>
  </CollapsiblePrimitive.Content>
))
CollapsibleContent.displayName = CollapsiblePrimitive.Content.displayName

export { Collapsible, CollapsibleContent, CollapsibleTrigger }
