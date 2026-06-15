import * as React from "react"
import type { LucideIcon } from "lucide-react"
import { Button } from "../components/ui/button"
import { cn } from "../utils/cn"

/**
 * ApprovalCard — inline human-in-the-loop approval surface.
 *
 * Per feedback-inline-over-notifications memory: HITL approvals are always
 * inline in the activity timeline, never toasts. Per the T5 brand contract
 * (DESIGN_SYSTEM.md §7), the irreversible-approval card carries the MAGENTA
 * `--consequential` semantic — border + glow + Approve button all read as
 * magenta. This is one of the two allowed glows per viewport (the other
 * being the cyan Send button). Magenta is reserved for irreversible decisions —
 * distinct from `--negative` (red, validation/errors only).
 *
 * For non-irreversible inline approvals (informational sign-off, "ack this
 * report"), pass `tone="informational"` to switch the card to cyan (--brand).
 *
 * Use in: workspace-web /agents activity stream, console-web /agents action
 * history, anywhere an agent requests human sign-off.
 */
export interface ApprovalCardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** Headline question — "Approve auth-schema migration to staging?". */
  title: React.ReactNode
  /** Subhead: scope + reversibility, e.g. "staging · reversible". */
  blastRadius?: React.ReactNode
  /** Free-form metadata — file paths, diff summary, ID. Rendered in mono. */
  meta?: React.ReactNode
  /** Pre-flight checks: each shown with a checkmark. */
  checks?: { label: string; ok?: boolean }[]
  /** Custom action labels. Defaults: "Deny" / "Approve". */
  approveLabel?: string
  denyLabel?: string
  onApprove: () => void
  onDeny: () => void
  /** Disable buttons while an action is in flight. */
  busy?: boolean
  /**
   * `consequential` (default) — magenta, irreversible.
   * `informational`           — cyan, routine sign-off (no glow).
   */
  tone?: "consequential" | "informational"
  /** Optional Lucide icon — renders as a tinted chip beside the title (§7). */
  icon?: LucideIcon
  /** Override the pill label. Default: "Irreversible" / "Sign-off". */
  pillLabel?: string
}

export const ApprovalCard = React.forwardRef<HTMLDivElement, ApprovalCardProps>(
  ({
    title,
    blastRadius,
    meta,
    checks,
    approveLabel = "Approve",
    denyLabel = "Deny",
    onApprove,
    onDeny,
    busy,
    tone = "consequential",
    icon: IconComp,
    pillLabel,
    className,
    ...props
  }, ref) => {
    const isCons = tone === "consequential"
    const defaultPill = isCons ? "Irreversible" : "Sign-off"

    return (
      <div
        ref={ref}
        className={cn(
          // Spec §7: rounded-lg, padding 13×14, surface-3 bg.
          "rounded-lg p-[13px_14px]",
          isCons
            // Spec §7: `box-shadow: 0 0 0 1px var(--consequential-tint),
            // var(--shadow-glow-consequential)`. Tint ring listed FIRST (paints
            // on top in CSS box-shadow stacking) so the crisp 1px tint reads
            // as a chamfer against the outer halo. Border + L-stripe define
            // the card's edge; the glow + ring stack defines its presence.
            ? "bg-surface-3 border border-consequential-border border-l-2 border-l-consequential shadow-[inset_0_0_0_1px_var(--consequential-tint),var(--shadow-glow-consequential)]"
            // Informational: cyan, no glow (routine approval).
            : "bg-surface-3 border border-brand-tint border-l-2 border-l-brand shadow-md",
          className,
        )}
        role="region"
        aria-label={isCons ? "Pending consequential approval" : "Pending approval"}
        {...props}
      >
        {/* Header row — SPACING_AND_LAYOUT_SPEC.md §7 + blueprint .apt:
            flex align-items:center gap:9px. Icon chip is 19px square @ 6px
            radius (optical exception per §0: 20px reads a hair too big against
            the 13px title's cap height). "Irreversible" pill `margin-left:auto`
            so it parks at the right edge — identity left, status right (§10 law 4). */}
        <div className="flex items-center gap-[9px]">
          {IconComp && (
            // T5 spec quick-ref §12: icon chip = 19px square · 6px radius ·
            // magenta fill · 12px font / 800 weight (Montserrat ExtraBold) for
            // the inner glyph. font-extrabold (800) here matches the comp;
            // font-bold (700) would render a lighter cut on systems where
            // Montserrat is actually loaded.
            <div
              aria-hidden="true"
              className={cn(
                "shrink-0 grid place-items-center font-display font-extrabold",
                isCons
                  ? "bg-consequential text-consequential-foreground"
                  : "bg-primary text-primary-foreground",
              )}
              style={{ width: 19, height: 19, borderRadius: 6, fontSize: 12 }}
            >
              <IconComp className="h-3 w-3" />
            </div>
          )}
          <div className="font-bold text-ink-1" style={{ fontSize: 13 }}>
            {title}
          </div>
          <span
            className={cn(
              "ml-auto font-bold uppercase",
              isCons
                ? "border border-consequential-border text-consequential-ink"
                : "border border-brand-tint text-brand-ink",
            )}
            style={{ fontSize: "9.5px", letterSpacing: ".05em", borderRadius: 5, padding: "1px 6px" }}
          >
            {pillLabel ?? defaultPill}
          </span>
        </div>

        {blastRadius && (
          <div className="font-mono text-code-xs text-ink-3" style={{ margin: "8px 0 0" }}>
            {blastRadius}
          </div>
        )}

        {meta && (
          <div className="font-mono text-code-xs text-ink-3" style={{ margin: "8px 0 11px" }}>
            {meta}
          </div>
        )}

        {checks && checks.length > 0 && (
          <ul className="mb-3 flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
            {checks.map((c, i) => (
              <li key={i} className="inline-flex items-center gap-1">
                <span className={cn("font-bold", c.ok === false ? "text-negative-ink" : "text-positive-ink")}>
                  {c.ok === false ? "✗" : "✓"}
                </span>
                {c.label}
              </li>
            ))}
          </ul>
        )}

        {/* Actions — gap 9 (§7). Dismiss uses size="dismiss" (9V/14H 600/12.5px,
            visibly lighter than Approve via padding + weight). Approve uses
            size="approve" (9V/16H 700/12.5px) — the most important button in
            the app gets the widest hit area and the most visual weight. */}
        <div className="flex justify-end gap-[9px]">
          <Button variant="outline" size="dismiss" onClick={onDeny} disabled={busy}>
            {denyLabel}
          </Button>
          <Button
            variant={isCons ? "consequential" : "brand-glow"}
            size="approve"
            onClick={onApprove}
            disabled={busy}
          >
            {approveLabel}
          </Button>
        </div>
      </div>
    )
  },
)
ApprovalCard.displayName = "ApprovalCard"
