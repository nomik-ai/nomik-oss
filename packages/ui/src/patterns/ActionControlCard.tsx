import * as React from "react"
import { Button } from "../components/ui/button"
import { Textarea } from "../components/ui/textarea"
import { cn } from "../utils/cn"
import type { LucideIcon } from "lucide-react"

/**
 * ActionControlCard — high-stakes irreversible action wrapper.
 *
 * Used for actions where the operator needs to deliberate before confirming:
 * trip kill-switch, revoke a credential, soft-archive a workspace. Inline
 * only (never modal), per feedback-inline-over-notifications memory.
 *
 * ─── T5 doctrine (DESIGN_SYSTEM.md §1) ───────────────────────────────────
 * Default `tone="consequential"` = MAGENTA. Irreversible business actions
 * (kill-switch, revoke key, delete workspace) live here — semantically
 * distinct from `--negative` (red, used for "wrong/invalid").
 *
 * The "blast radius" line is required — the operator must see what the
 * action touches before they confirm.
 *
 * @example
 *   <ActionControlCard
 *     title="Trip the kill-switch"
 *     blastRadius="workspace · all agents · immediate"
 *     icon={ShieldAlert}
 *     requiresReason
 *     confirmLabel="Trip kill-switch"
 *     onConfirm={(reason) => trip(reason)}
 *   />
 */

export interface ActionControlCardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  title: React.ReactNode
  /** REQUIRED — what this action touches. "production · all agents · immediate". */
  blastRadius: React.ReactNode
  /** Optional summary paragraph. */
  description?: React.ReactNode
  /** When true, a reason textarea is shown and onConfirm receives its value. */
  requiresReason?: boolean
  reasonPlaceholder?: string
  confirmLabel: string
  cancelLabel?: string
  /**
   * Tone of the action:
   *   "consequential" — DEFAULT. magenta · irreversible business action
   *   "destructive"   — DEPRECATED ALIAS · maps to consequential.
   *                     (red is reserved for --negative/error states, not actions.)
   *   "signature"     — teal · "ship to staging"-class brand moment (rare)
   */
  tone?: "consequential" | "destructive" | "signature"
  /** Optional Lucide icon — renders as a tinted chip beside the title per §7. */
  icon?: LucideIcon
  onConfirm: (reason?: string) => void
  onCancel?: () => void
  busy?: boolean
}

const TONE_TO_BUTTON = {
  consequential: "consequential",
  destructive: "consequential",   // legacy alias — destructive=red was wrong semantics
  signature: "signature",
} as const

export const ActionControlCard = React.forwardRef<HTMLDivElement, ActionControlCardProps>(
  ({
    title,
    blastRadius,
    description,
    requiresReason,
    reasonPlaceholder = "Reason (recorded in audit log)",
    confirmLabel,
    cancelLabel = "Cancel",
    tone = "consequential",
    icon: IconComp,
    onConfirm,
    onCancel,
    busy,
    className,
    ...props
  }, ref) => {
    const [reason, setReason] = React.useState("")
    const canConfirm = !requiresReason || reason.trim().length > 0
    const submit = () => onConfirm(requiresReason ? reason.trim() : undefined)
    const isConsequential = tone === "consequential" || tone === "destructive"
    const buttonVariant = TONE_TO_BUTTON[tone]

    return (
      <div
        ref={ref}
        className={cn(
          "rounded-lg border bg-surface-3 p-[13px_14px]",
          isConsequential
            ? "border-consequential-border border-l-2 border-l-consequential shadow-[var(--shadow-glow-consequential),inset_0_0_0_1px_var(--consequential-tint)]"
            : "border-border border-l-2 border-l-signature shadow-md",
          className,
        )}
        role="region"
        aria-label="Action control"
        {...props}
      >
        <div className="mb-2 flex items-start gap-2.5">
          {IconComp && (
            <div
              aria-hidden="true"
              className={cn(
                "shrink-0 grid place-items-center h-7 w-7 rounded-md",
                isConsequential
                  ? "bg-consequential text-consequential-foreground"
                  : "bg-signature text-signature-foreground",
              )}
            >
              <IconComp className="h-4 w-4" />
            </div>
          )}
          <div className="flex-1 min-w-0">
            <div className="font-display font-bold tracking-tight text-foreground" style={{ letterSpacing: "-0.01em" }}>
              {title}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              {/* Metadata pill — shares RolePill geometry (spec §12 row 421):
                  9.5px upper .05em · 5px radius · 1px 6px padding. Keeps the
                  card's two pill surfaces (RolePill in chat, this pill on the
                  action card) on the same typographic rung. */}
              <span
                className={cn(
                  "inline-block border font-bold uppercase",
                  isConsequential
                    ? "border-consequential-border text-consequential-ink"
                    : "border-border text-muted-foreground",
                )}
                style={{ fontSize: "9.5px", letterSpacing: ".05em", borderRadius: 5, padding: "1px 6px" }}
              >
                {isConsequential ? "Irreversible" : "Blast radius"}
              </span>
              <span className="font-mono text-code-xs text-muted-foreground">{blastRadius}</span>
            </div>
          </div>
        </div>

        {description && (
          <div className="mb-3 text-sm text-muted-foreground">{description}</div>
        )}

        {requiresReason && (
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={reasonPlaceholder}
            rows={2}
            className="mb-3 min-h-0 resize-none"
          />
        )}

        {/* Action buttons — spec §7 weight hierarchy: commit gets `approve`
            (9V/16H/700), escape gets `dismiss` (9V/14H/600). Same recipe as
            ApprovalCard so the two HITL surfaces share button rhythm. */}
        <div className="flex justify-end gap-[9px]">
          {onCancel && (
            <Button variant="outline" size="dismiss" onClick={onCancel} disabled={busy}>
              {cancelLabel}
            </Button>
          )}
          <Button
            variant={buttonVariant}
            size="approve"
            onClick={submit}
            disabled={!canConfirm || busy}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    )
  },
)
ActionControlCard.displayName = "ActionControlCard"
