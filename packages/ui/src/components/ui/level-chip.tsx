import * as React from "react"
import { Building2, Hexagon, Lock } from "lucide-react"
import { cn } from "../../utils/cn"

/**
 * LevelChip — the 3-level spatial-context chip (next-UX frame #f3): tells the
 * member which LEVEL the surface they're on belongs to, everywhere, at a glance.
 *
 *   ORG     — Hexagon,  purple (--persona-6)
 *   TEAM    — Building, teal   (--signature)
 *   PRIVATE — Lock,     blue   (--info)
 *
 * Color rides the ICON only — the visible label carries the meaning (states-UX
 * "never color-alone"), and the text stays `text-muted-foreground`, an already
 * WCAG-audited pair. All three hues are existing T5 tokens with light-mode
 * counterparts; no new tokens (design-system doctrine: spec first).
 */
export type ChipLevel = "org" | "team" | "personal"

const LEVELS: Record<ChipLevel, { label: string; icon: typeof Lock; iconClass: string }> = {
  org: { label: "Org", icon: Hexagon, iconClass: "text-[var(--persona-6)]" },
  team: { label: "Team", icon: Building2, iconClass: "text-[var(--signature)]" },
  personal: { label: "Private", icon: Lock, iconClass: "text-[var(--info)]" },
}

export interface LevelChipProps extends React.HTMLAttributes<HTMLSpanElement> {
  level: ChipLevel
}

export function LevelChip({ level, className, ...props }: LevelChipProps) {
  const meta = LEVELS[level]
  const IconCmp = meta.icon
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-border px-1.5",
        "text-label-xs font-semibold uppercase tracking-wider text-muted-foreground",
        className,
      )}
      {...props}
    >
      <IconCmp className={cn("h-3 w-3", meta.iconClass)} aria-hidden="true" />
      {meta.label}
    </span>
  )
}
