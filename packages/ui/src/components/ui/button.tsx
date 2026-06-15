import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "../../utils/cn"

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md font-semibold ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 disabled:cursor-not-allowed [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        // CYAN workhorse — focus, mention, default CTA. Text is DARK
        // (--primary-foreground, the near-black ink token) because cyan needs
        // dark text for AA.
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        // BRAND-GLOW — cyan + cyan halo + inset top highlight. Spec §7 exact:
        // `box-shadow: var(--shadow-glow), inset 0 1px 0 rgb(255 255 255/.4)`.
        // The canonical "routine primary action that wants presence" — composer
        // Send button, marquee CTA on landing/empty states. ONE of the two
        // allowed glows per viewport per DESIGN_SYSTEM.md §1 / §7 (the other
        // being variant="consequential" magenta on ApprovalCard's Approve).
        "brand-glow": "bg-primary text-primary-foreground hover:bg-primary/90 shadow-[var(--shadow-glow),inset_0_1px_0_rgb(255_255_255/.4)]",
        // TEAL SIGNATURE — brand-moment celebration CTA (rare). Use sparingly;
        // for routine primary actions prefer "default" or "brand-glow".
        signature: "bg-signature text-signature-foreground hover:bg-signature/85 shadow-[var(--signature-glow)]",
        // Subdued signature — same hue, no glow, transparent fill. For
        // secondary signature actions on the same surface as a primary
        // signature CTA (avoid two glows in one viewport). Text uses -ink
        // so it reads on BOTH cream (light) and warm-near-black (dark).
        "signature-ghost": "border border-signature bg-signature/5 text-signature-ink hover:bg-signature/15",
        // MAGENTA CONSEQUENTIAL — irreversible operations ONLY (ApprovalCard's
        // Approve, kill switch, destructive confirms). Spec §7 exact:
        // `box-shadow: var(--shadow-glow-consequential), inset 0 1px 0 rgb(255 255 255/.22)`.
        // The SECOND of two allowed glows per viewport. Distinct from
        // `destructive` (red, used for form validation / "delete draft").
        consequential: "bg-consequential text-consequential-foreground hover:bg-consequential-hover shadow-[var(--shadow-glow-consequential),inset_0_1px_0_rgb(255_255_255/.22)]",
        destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90",
        outline: "border border-input bg-background hover:bg-accent hover:text-accent-foreground",
        secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        link: "text-primary underline-offset-4 hover:underline",
        success: "bg-success text-success-foreground hover:bg-success/90",
        // TERMINAL SUCCESS (inert) — a *resolved* action releases its CTA fill.
        // Doctrine: DESIGN_SYSTEM.md §1 (a resolved action releases its fill) + §7
        // (button lifecycle). Distinct from `success`, which is an affirmative green
        // CTA you still click ("Save"). `done` is the completed *state* ("Connected"
        // / "Submitted") rendered as an inert status that occupies the button slot:
        // positive tint + border + green ink, no glow, no hover, cursor-default.
        // Render WITHOUT `disabled` (the base `disabled:opacity-50` would mute the
        // green) — set `aria-disabled` for AT and omit onClick.
        done: "cursor-default border border-success/30 bg-success/15 text-success shadow-none hover:bg-success/15",
        warning: "bg-warning text-warning-foreground hover:bg-warning/90",
      },
      // Height scale ALIGNED with Input + SimpleSelect (both h-10 at default),
      // so a Button placed next to either in a form row sits at the same height.
      // `icon-*` variants pair with the corresponding text-button heights.
      //
      // T5 SPACING_AND_LAYOUT_SPEC.md introduced three role-specific sizes that
      // encode spec §7/§8 padding (the canonical Approve/Dismiss/Send buttons).
      // Use these whenever ApprovalCard or Composer renders, so the spec rhythm
      // (9×16 / 9×14 / 8×16 + weight hierarchy) lives in the Button API instead
      // of getting reproduced inline at every call site.
      size: {
        xs: "h-7 px-2 text-xs",
        sm: "h-8 px-3 text-sm",
        default: "h-10 px-4 text-sm",
        lg: "h-11 px-6 text-base",
        xl: "h-12 px-8 text-base",
        icon: "h-10 w-10",
        "icon-xs": "h-7 w-7",
        "icon-sm": "h-8 w-8",
        // Spec §7 Approve button — magenta confirm CTA.
        approve: "py-[9px] px-4 text-[12.5px] font-bold",
        // Spec §7 Dismiss button — ghost escape route, 2px less side padding +
        // weight 600 (vs Approve's 700) so the destructive-of-nothing reads
        // visibly lighter than the commit action.
        dismiss: "py-[9px] px-[14px] text-[12.5px] font-semibold",
        // Spec §8 Send button — composer cyan CTA, slightly shorter than Approve
        // (8 vs 9 vertical) so it sits cleanly in the composer's single-line height.
        send: "py-2 px-4 text-[12.5px] font-bold",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
