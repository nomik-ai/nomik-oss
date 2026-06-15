import * as React from "react"
import { NomikMark } from "../components/NomikLogo"
import { cn } from "../utils/cn"

/**
 * Avatar — monogram avatar with optional live-status dot and brand tone.
 *
 * SINGLE SHAPE across the design system: `rounded-md` (Slack pattern — square
 * with slight corner radius). Identity reads via colour (operator gets a
 * neutral gray wash, agents get persona-derived colours OR the brand-tinted
 * `tone="agent"` recipe for chat rows) and the display name, not shape.
 *
 * Two ways to use:
 *   1. `<Avatar name="X" color="var(--persona-N)" />` — generic persona-coloured
 *      avatar. Use for roster, sidebar, profile, member chips.
 *   2. `<Avatar name="X" size="chat" tone="agent|operator|oracle" />` — the
 *      chat-row recipe from SPACING_AND_LAYOUT_SPEC.md §5. Same primitive,
 *      branded-tint backplate for agents (color-mix(--brand 16%) + 32% ring),
 *      neutral wash for operators. The Oracle tone renders the inline NomikMark
 *      instead of initials — the one place the brand mark and agent identity
 *      collapse to the same surface.
 *
 * Status dot reads via COLOUR only: green = live/working, amber = waiting,
 * gray = idle/offline. The dot is small + STATIC (no pulse) so a busy fleet
 * doesn't fill the chrome with motion. The dot's ring matches the surface
 * behind the avatar so it reads as "notched into" the surface, not "pasted
 * onto" it (Slack pattern). Spec §3 says 7px presence dot — h-[7px] w-[7px]
 * is the explicit pixel value (one of the named optical exceptions to the
 * 4px grid, like the 11px avatar→body gap).
 *
 * Size scale (one source of truth):
 *   - `sm`   (20px) — sidebar lists, member rows, mention chips, dense tables
 *   - `chat` (32px) — chat row anchors (spec §5: 32px = 8×4, holds 18px mark)
 *   - `md`   (36px) — generic chat / profile menu trigger / non-spec contexts
 *   - `lg`   (40px) — agent dashboard hero, profile pages
 */
export type AgentStatus = "live" | "work" | "wait" | "idle" | "offline"
export type AvatarTone = "default" | "agent" | "operator" | "oracle"

export interface AvatarProps extends React.HTMLAttributes<HTMLSpanElement> {
  /** Display name — initials are derived from it. */
  name: string
  /** Optional override label (1-2 chars). Defaults to name initials. */
  initials?: string
  /**
   * OKLCH / hex / HSL / CSS color expression for the avatar fill.
   * Ignored when `tone` is set (the tone recipe owns the surface).
   */
  color?: string
  size?: "sm" | "chat" | "md" | "lg"
  status?: AgentStatus
  /**
   * Brand tone — overrides `color` with the spec recipe.
   *   - `default`  — explicit `color` prop fills the avatar (persona / neutral)
   *   - `agent`    — color-mix(--brand 16%) bg + 32% ring + brand-ink text
   *   - `operator` — color-mix(--ink-2 22%) bg + ink-1 text (neutral wash)
   *   - `nomik`    — same recipe as `agent`, BUT renders the inline NomikMark
   *                  instead of initials (spec §6 brand collapse for the
   *                  chief-of-staff agent — the only place the mark and an
   *                  agent identity share a surface)
   *
   * Use `tone="agent|operator|nomik"` for chat-row anchors (combine with
   * `size="chat"`). Use the default `color` API for roster/sidebar avatars.
   */
  tone?: AvatarTone
  /** Surface behind the avatar — picks the status-dot's ring color. */
  surface?: "background" | "sidebar" | "popover" | "channel-header" | "card"
  /** Optional photo URL. When set, renders an <img> on top of the monogram. */
  imageUrl?: string | null
}

const SIZE: Record<NonNullable<AvatarProps["size"]>, string> = {
  sm:   "h-5 w-5 text-label-xs",
  // 32px = spec §5 message-row avatar. h-8 w-8 in Tailwind 4px base.
  chat: "h-8 w-8 text-sm",
  md:   "h-9 w-9 text-sm",
  lg:   "h-10 w-10 text-[14px]",
}

// Corner radius scales with avatar size so the "lightly-rounded square" reads
// consistently at every size. `sm` gets light rounding (4px on a 20px tile);
// chat/md/lg keep --radius-md (9px in T5) for the spec recipe.
const RADIUS: Record<NonNullable<AvatarProps["size"]>, string> = {
  sm:   "rounded",
  chat: "rounded-md",
  md:   "rounded-md",
  lg:   "rounded-md",
}

const STATUS_COLOR: Record<AgentStatus, string> = {
  live:    "bg-positive",
  work:    "bg-positive",
  wait:    "bg-warning",
  idle:    "bg-offline",
  offline: "bg-offline",
}

const RING_FOR_SURFACE: Record<NonNullable<AvatarProps["surface"]>, string> = {
  background:       "ring-background",
  sidebar:          "ring-sidebar",
  popover:          "ring-popover",
  "channel-header": "ring-channel-header",
  card:             "ring-card",
}

// Spec §5 tone recipes — color-mix can't be a Tailwind arbitrary-value, so
// these are inline style objects. The Oracle tone shares agent's recipe; the
// mark-vs-initials distinction is rendered separately in the body.
const TONE_STYLE: Record<Exclude<AvatarTone, "default">, React.CSSProperties> = {
  agent: {
    background: "color-mix(in srgb, var(--brand) 16%, transparent)",
    boxShadow:  "inset 0 0 0 1px color-mix(in srgb, var(--brand) 32%, transparent)",
    color:      "var(--brand-ink)",
  },
  operator: {
    background: "color-mix(in srgb, var(--ink-2) 22%, transparent)",
    color:      "var(--ink-1)",
  },
  oracle: {
    background: "color-mix(in srgb, var(--brand) 16%, transparent)",
    boxShadow:  "inset 0 0 0 1px color-mix(in srgb, var(--brand) 32%, transparent)",
    color:      "var(--brand-ink)",
  },
}

function deriveInitials(name: string): string {
  const parts = name.trim().split(/\s+/)
  if (parts.length === 0) return "?"
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

export const Avatar = React.forwardRef<HTMLSpanElement, AvatarProps>(
  ({ name, initials, color, size = "md", status, surface = "background", imageUrl, tone = "default", className, style, ...props }, ref) => {
    const label = initials ?? deriveInitials(name)
    // tone="oracle" renders the brand mark inside the agent recipe — the one
    // place the chief-of-staff agent and the brand workhorse share a surface.
    // Mark size 18px clears the 32px avatar with even ~7px padding (spec §5).
    const isOracleTone = tone === "oracle"
    const surfaceStyle: React.CSSProperties = tone !== "default"
      ? TONE_STYLE[tone]
      : { background: color ?? "var(--brand)" }

    // Two-layer structure: OUTER span is relative + inline-flex (no overflow,
    // holds the dot); INNER span carries the monogram/image with overflow-hidden
    // so the photo gets clipped to the avatar's shape. Without this split, a
    // corner-anchored dot disappears (clipped along with the photo).
    return (
      <span
        ref={ref}
        // role="img" makes the outer span a valid landing point for
        // aria-label (axe: aria-label is prohibited on a generic span; here
        // the avatar IS an image conveying identity). title also passes
        // through as the native tooltip on hover.
        role="img"
        title={name}
        aria-label={name}
        className={cn("relative inline-flex shrink-0", SIZE[size], className)}
        style={style}
        {...props}
      >
        <span
          aria-hidden="true"
          className={cn(
            "flex h-full w-full select-none items-center justify-center overflow-hidden font-semibold tracking-tight",
            // text-white only when no tone — tones own their text color.
            tone === "default" && "text-white",
            RADIUS[size],
          )}
          style={surfaceStyle}
        >
          {isOracleTone ? <NomikMark size={Math.round(parseSize(size) * 0.56)} title="Nomik" /> : label}
          {imageUrl && (
            <img
              src={imageUrl}
              alt=""
              className="absolute inset-0 h-full w-full object-cover"
              draggable={false}
            />
          )}
        </span>
        {status && (
          <span
            // role="img" + aria-label so axe accepts the label on a span:
            // `aria-label` is prohibited on a generic span (no role), but
            // permitted on `role="img"`. The dot IS an image that conveys
            // a status word; this is the semantically correct labeling.
            role="img"
            aria-label={`status: ${status}`}
            className={cn(
              // Spec §12 row 415: presence dot = 7px. h-[7px] w-[7px] is the
              // explicit pixel value (one of the named optical exceptions to
              // the 4px grid, like the 11px avatar→body gap).
              "absolute -bottom-0.5 -right-0.5 h-[7px] w-[7px] rounded-full ring-2",
              RING_FOR_SURFACE[surface],
              STATUS_COLOR[status],
            )}
          />
        )}
      </span>
    )
  },
)
Avatar.displayName = "Avatar"

// Pixel sizes for the Nomik mark sizing — matches the SIZE table above.
function parseSize(size: NonNullable<AvatarProps["size"]>): number {
  switch (size) {
    case "sm":   return 20
    case "chat": return 32
    case "md":   return 36
    case "lg":   return 40
  }
}

// Back-compat aliases — call sites still importing `AgentAvatar` keep working.
export type AgentAvatarProps = AvatarProps
export const AgentAvatar = Avatar
