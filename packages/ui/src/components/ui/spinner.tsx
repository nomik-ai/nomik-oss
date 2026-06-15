import { Loader2 } from "lucide-react"
import { Icon } from "./icon"
import { cn } from "../../utils/cn"

// Tiny convenience over <Icon icon={Loader2} spin /> for the 16+ sites
// that hand-roll `<Loader2 className="h-4 w-4 animate-spin">`.
export interface SpinnerProps {
  size?: "xs" | "sm" | "md" | "lg" | "xl"
  className?: string
  /** Screen-reader label. Defaults to "Loading". */
  label?: string
}

export function Spinner({ size = "sm", className, label = "Loading" }: SpinnerProps) {
  return (
    <span role="status" aria-label={label} className={cn("inline-flex", className)}>
      <Icon icon={Loader2} size={size} spin />
    </span>
  )
}
