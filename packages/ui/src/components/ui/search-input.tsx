import * as React from "react"
import { Search, X } from "lucide-react"
import { Input, type InputProps } from "./input"
import { Icon } from "./icon"
import { cn } from "../../utils/cn"

// Input + search icon (left) + optional clear button (right). Wraps Input
// so callers stop hand-rolling the icon-wrap + clear-button pattern (3
// occurrences this week — IntegrationsIndex, WorkspaceView, MembersPage…).
//
// Controlled: pass `value` + `onValueChange`. Internal state for clear button.
export interface SearchInputProps extends Omit<InputProps, "startIcon" | "endIcon" | "onChange" | "value" | "type"> {
  value: string
  onValueChange: (next: string) => void
  /** Override the placeholder. Default: "Search…". */
  placeholder?: string
  /** Allow callers to suppress the X clear button. Default: shows when value is non-empty. */
  hideClear?: boolean
}

export const SearchInput = React.forwardRef<HTMLInputElement, SearchInputProps>(
  ({ value, onValueChange, placeholder = "Search…", hideClear, className, size, ...props }, ref) => {
    return (
      <div className={cn("relative", className)}>
        <Input
          ref={ref}
          type="search"
          role="searchbox"
          value={value}
          onChange={(e) => onValueChange(e.target.value)}
          placeholder={placeholder}
          size={size}
          startIcon={<Icon icon={Search} size="sm" />}
          // type="search" gives us role/semantics + the Esc-to-clear UA behaviour, but WebKit also
          // paints its own ✕ cancel button — suppress it so our styled clear button is the only one.
          className={cn("[&::-webkit-search-cancel-button]:hidden", value && !hideClear && "pr-10")}
          {...props}
        />
        {value && !hideClear && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => onValueChange("")}
            className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Icon icon={X} size="sm" />
          </button>
        )}
      </div>
    )
  },
)
SearchInput.displayName = "SearchInput"
