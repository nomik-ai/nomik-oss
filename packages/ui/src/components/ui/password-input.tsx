import * as React from "react"
import { Eye, EyeOff } from "lucide-react"
import { cn } from "../../utils/cn"
import { Input, type InputProps } from "./input"

export interface PasswordInputProps extends Omit<InputProps, 'type' | 'endIcon'> {
  /** Whether password is visible by default */
  defaultVisible?: boolean
  /** Callback when visibility changes */
  onVisibilityChange?: (visible: boolean) => void
}

const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ className, defaultVisible = false, onVisibilityChange, ...props }, ref) => {
    const [isVisible, setIsVisible] = React.useState(defaultVisible)

    const toggleVisibility = React.useCallback(() => {
      const newVisibility = !isVisible
      setIsVisible(newVisibility)
      onVisibilityChange?.(newVisibility)
    }, [isVisible, onVisibilityChange])

    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        toggleVisibility()
      }
    }

    return (
      <Input
        ref={ref}
        type={isVisible ? "text" : "password"}
        className={className}
        endIcon={
          <button
            type="button"
            onClick={toggleVisibility}
            onKeyDown={handleKeyDown}
            className={cn(
              "flex items-center justify-center p-1 rounded-sm",
              "text-muted-foreground hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
              "transition-colors duration-200",
              "cursor-pointer"
            )}
            aria-label={isVisible ? "Hide password" : "Show password"}
            aria-pressed={isVisible}
            tabIndex={0}
          >
            {isVisible ? (
              <EyeOff className="h-4 w-4" />
            ) : (
              <Eye className="h-4 w-4" />
            )}
          </button>
        }
        {...props}
      />
    )
  }
)

PasswordInput.displayName = "PasswordInput"

export { PasswordInput }
