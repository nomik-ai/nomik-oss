import * as React from "react"
import { cn } from "../utils/cn"

/**
 * RolePill — 9.5px uppercase chip showing "agent" or "operator" next to a
 * display name in a message row, member roster, etc. Brand-encoded per
 * DESIGN_SYSTEM.md §7:
 *
 *   agent    → text-brand-ink + border color-mix(--brand 40%)
 *   operator → text-ink-3     + border --ink-3
 *
 * Both use the same geometry: rounded border, 9.5px font, weight 700, uppercase,
 * 0.05em tracking, px-1 py-0.5. Pixel-perfect to the spec comp.
 *
 * @example
 *   <RolePill role="agent" />
 *   <RolePill role="operator">you</RolePill>     // custom label
 */
export interface RolePillProps extends React.HTMLAttributes<HTMLSpanElement> {
  /** Identity kind — picks the color recipe. */
  role: "agent" | "operator"
  /** Override the visible label. Defaults to the role name. */
  children?: React.ReactNode
}

export const RolePill = React.forwardRef<HTMLSpanElement, RolePillProps>(
  ({ role, children, className, style, ...props }, ref) => {
    const label = children ?? role
    return (
      <span
        ref={ref}
        className={cn(
          // Geometry per SPACING_AND_LAYOUT_SPEC.md §5/§7 + blueprint .role:
          // border + radius 5px + padding 1px 6px + font 700 9.5px upper .05em.
          "inline-block border font-bold uppercase",
          // Color recipe — agent uses brand-ink + 45% brand border (spec §5
          // gives 45% per §7; blueprint .role.ag confirms 45%).
          // Operator uses ink-3 for both text and border.
          role === "agent"
            ? "text-brand-ink"
            : "text-ink-3 border-current",
          className,
        )}
        style={{
          fontSize: "9.5px",
          letterSpacing: "0.05em",
          borderRadius: "5px",
          padding: "1px 6px",
          // Agent border carries brand tint at 45% via color-mix (no Tailwind
          // arbitrary-value support for color-mix). Operator uses border-current
          // → inherits the ink-3 text color above.
          borderColor:
            role === "agent" ? "color-mix(in srgb, var(--brand) 45%, transparent)" : undefined,
          ...style,
        }}
        {...props}
      >
        {label}
      </span>
    )
  },
)
RolePill.displayName = "RolePill"
