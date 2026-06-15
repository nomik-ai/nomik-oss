"use client"

import * as React from "react"
import { Monitor, Moon, Sun } from "lucide-react"
import { useTheme, type ThemePref } from "../../utils/theme"
import { cn } from "../../utils/cn"

/**
 * ThemeToggle — 3-state segmented control: auto | dark | light.
 *
 * Compact (h-7) so it drops into sidebar footers + profile menus without
 * stealing chrome real estate. Icons only at default size; `showLabel` opt
 * surfaces the text in wider menus. The active segment uses the brand-tint
 * recipe — same look as `.nav-pill-active` for consistency.
 */
export interface ThemeToggleProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Show "Auto / Dark / Light" labels next to icons (wider menus). */
  showLabel?: boolean
}

const SEGMENTS: Array<{ value: ThemePref; icon: typeof Monitor; label: string; aria: string }> = [
  { value: "auto", icon: Monitor, label: "Auto", aria: "Match system theme" },
  { value: "dark", icon: Moon, label: "Dark", aria: "Dark theme" },
  { value: "light", icon: Sun, label: "Light", aria: "Light theme" },
]

export function ThemeToggle({ showLabel = false, className, ...props }: ThemeToggleProps) {
  const { theme, setTheme } = useTheme()
  return (
    <div
      role="radiogroup"
      aria-label="Theme"
      className={cn(
        "inline-flex h-7 items-center gap-0.5 rounded-md border border-border bg-fill-1 p-0.5",
        className,
      )}
      {...props}
    >
      {SEGMENTS.map(({ value, icon: Icon, label, aria }) => {
        const active = theme === value
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={aria}
            onClick={() => setTheme(value)}
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-sm px-2 text-label-xs font-medium transition-colors",
              active
                ? "bg-brand text-primary-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-fill-2",
            )}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            {showLabel && <span>{label}</span>}
          </button>
        )
      })}
    </div>
  )
}
