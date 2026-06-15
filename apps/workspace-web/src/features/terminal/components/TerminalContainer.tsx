import { useEffect, useState } from 'react'
import { useTerminal } from '../hooks/useTerminal'
import { TerminalInstance } from './TerminalInstance'
import { cn } from '@nomik/ui'

interface TerminalContainerProps {
  sessionId: string
  isActive: boolean
  className?: string
}

/**
 * Container component that manages terminal lifecycle and visibility.
 * Each terminal stays mounted and connected, using CSS to show/hide.
 */
export const TerminalContainer = ({ sessionId, isActive, className }: TerminalContainerProps) => {
  // Initialize as active if it starts as the active terminal
  const [hasBeenActive, setHasBeenActive] = useState(isActive)

  // Track if terminal has ever been active
  useEffect(() => {
    if (isActive && !hasBeenActive) {
      setHasBeenActive(true)
    }
  }, [isActive, hasBeenActive])

  // Only connect terminals that have been active at least once
  // This prevents all terminals from connecting at once on page load
  const terminal = useTerminal({
    sessionId,
    autoConnect: hasBeenActive,
    autoReconnect: hasBeenActive,
    isActive // Pass active state for proper resize handling
  })

  return (
    <div
      className={cn(
        "h-full w-full absolute inset-0",
        className
      )}
      style={{
        // CSS-only visibility switching - terminal NEVER unmounts
        visibility: isActive ? 'visible' : 'hidden',
        pointerEvents: isActive ? 'auto' : 'none'
      }}
      data-session-id={sessionId}
    >
      <TerminalInstance
        ref={terminal.terminalRef}
        sessionId={sessionId}
        websocket={terminal.websocket}
        onResize={terminal.resize}
        isActive={isActive}
        className="h-full"
      />
    </div>
  )
}