import { useRef, useImperativeHandle, forwardRef } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { TerminalConfig, TerminalDimensions } from '@/shared/types/terminal'
import { DEFAULT_TERMINAL_CONFIG } from '@/shared/types/terminal'
import { useXterm } from '../hooks/useXterm'
import { cn } from '@nomik/ui'
import '@xterm/xterm/css/xterm.css'

export interface TerminalInstanceRef {
  terminal: Terminal | null
  focus: () => void
  clear: () => void
  selectAll: () => void
  copy: () => string
  paste: (text: string) => void
  search: (query: string) => boolean
  resize: (dimensions: TerminalDimensions) => void
  write: (data: string) => void
  writeln: (data: string) => void
  getContent: () => string
}

interface TerminalInstanceProps {
  sessionId: string
  config?: Partial<TerminalConfig>
  className?: string
  onResize?: (dimensions: TerminalDimensions) => void
  // onBell?: () => void
  // onTitleChange?: (title: string) => void
  isActive?: boolean
  websocket?: WebSocket | null
}

export const TerminalInstance = forwardRef<TerminalInstanceRef, TerminalInstanceProps>(({
  sessionId,
  config = {},
  className,
  onResize,
  isActive = true,
  websocket = null
}, ref) => {
  const containerRef = useRef<HTMLDivElement>(null)

  // Merge config with defaults
  const terminalConfig = { ...DEFAULT_TERMINAL_CONFIG, ...config }

  // Use the xterm hook with proper initialization
  const { terminal, focus, clear, write } = useXterm(containerRef, {
    sessionId,
    websocket,
    onResize,
    isActive
  })

  // Imperative handle for parent component control
  useImperativeHandle(ref, () => ({
    terminal,

    focus: () => {
      focus()
    },

    clear: () => {
      clear()
    },

    selectAll: () => {
      terminal?.selectAll()
    },

    copy: () => {
      return terminal?.getSelection() || ''
    },

    paste: (text: string) => {
      if (websocket && websocket.readyState === WebSocket.OPEN) {
        websocket.send(text)
      }
    },

    search: (query: string) => {
      if (!terminal || !query.trim()) return false
      // Search functionality would need to be added to useXterm hook
      return false
    },

    resize: (dimensions: TerminalDimensions) => {
      if (terminal) {
        terminal.resize(dimensions.cols, dimensions.rows)
        onResize?.(dimensions)
      }
    },

    write: (data: string) => {
      write(data)
    },

    writeln: (data: string) => {
      terminal?.writeln(data)
    },

    getContent: () => {
      if (!terminal) return ''

      const buffer = terminal.buffer.active
      let content = ''

      for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i)
        if (line) {
          content += line.translateToString(true) + '\n'
        }
      }

      return content.trim()
    }
  }), [terminal, focus, clear, write, onResize, websocket])

  return (
    <div
      ref={containerRef}
      className={cn(
        'terminal-container w-full h-full min-h-0',
        'bg-terminal-background text-terminal-foreground',
        'overflow-hidden',
        className
      )}
      style={{
        fontSize: terminalConfig.fontSize,
        fontFamily: terminalConfig.fontFamily,
      }}
    />
  )
})

TerminalInstance.displayName = 'TerminalInstance'