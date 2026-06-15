import { log } from '@/shared/lib/logger'
import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { AttachAddon } from '@xterm/addon-attach'
import { useTerminalStore } from '../stores/terminalStore'
import { TerminalStateManager } from '../services/TerminalStateManager'
import { getTerminalPalette, getTerminalFont } from '../lib/palette'
import type { TerminalDimensions } from '@/shared/types/terminal'
import '@xterm/xterm/css/xterm.css'

interface UseXtermOptions {
  sessionId?: string
  websocket?: WebSocket | null
  onResize?: (dimensions: TerminalDimensions) => void
  isActive?: boolean
}

type AttachAddonWithSocket = AttachAddon & { socket?: WebSocket }
type TerminalWithManualFlag = Terminal & { _manualHandlerAttached?: boolean }

export function useXterm(containerRef: React.RefObject<HTMLDivElement | null>, options: UseXtermOptions = {}) {
  // Snapshot options in a ref — the mount effect captures the INITIAL options
  // (sessionId, theme, etc.); deferred callbacks (onResize, etc.) read live
  // via the ref so the latest closure always wins. Lets the mount effect
  // carry an empty deps list cleanly (Compiler-friendly).
  const optionsRef = useRef(options)
  optionsRef.current = options
  const terminalRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const attachAddonRef = useRef<AttachAddon | null>(null)
  const stateManagerRef = useRef<TerminalStateManager | null>(null)
  const [isReady, setIsReady] = useState(false)
  const [, setResizeReady] = useState(false)

  // Get store functions for registration if sessionId provided
  const { registerTerminalInstance } = useTerminalStore()

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    // Ensure container has dimensions before initializing
    const checkAndInitialize = () => {
      const rect = container.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) {
        // Container not ready, try again after a short delay
        setTimeout(checkAndInitialize, 50)
        return
      }

      // Prevent double initialization
      if (terminalRef.current) return

      try {
        // Initialize state manager
        const stateManager = new TerminalStateManager()
        stateManagerRef.current = stateManager

        // Honour OS reduced-motion for cursor blink. xterm reads cursorBlink at
        // init only, so this is JS-gated (CSS @media doesn't reach the canvas
        // renderer). Defaults to true if matchMedia is unavailable.
        const reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          && window.matchMedia('(prefers-reduced-motion: reduce)').matches

        // Pull theme + font from design tokens via the palette helper (which
        // resolves --terminal-* vars off <html>, with fallback hex values
        // mirroring index.css). The helper isolates the ONE place hex literals
        // are required (xterm consumes plain hex at construct time, not CSS
        // vars). Cursor lands on --brand (T5 cyan) — the signature touch that
        // makes the embedded xterm read as Nomik.
        const palette = getTerminalPalette()
        const { fontFamily, fontSize } = getTerminalFont()

        const terminal = new Terminal({
          theme: palette,
          fontSize,
          fontFamily,
          cursorBlink: !reduceMotion,
          scrollback: 10000,
          allowProposedApi: true,
          // Terminal mode settings to fix escape sequences
          convertEol: true,
          macOptionIsMeta: true,
          rightClickSelectsWord: false,
        })

        // Create and load addons
        const fitAddon = new FitAddon()
        terminal.loadAddon(fitAddon)
        terminal.loadAddon(new SearchAddon())
        terminal.loadAddon(new WebLinksAddon())
        terminal.loadAddon(new Unicode11Addon())

        // Try WebGL for performance
        try {
          terminal.loadAddon(new WebglAddon())
          log.debug('✅ WebGL renderer loaded')
        } catch {
          log.debug('WebGL not available, using canvas renderer')
        }

        // Set up resize handler
        if (optionsRef.current.onResize) {
          terminal.onResize(({ cols, rows }) => {
            stateManager.handleResize(cols, rows)
            optionsRef.current.onResize!({ cols, rows })
          })
        }

        // REMOVED: Fallback handler was causing duplication with AttachAddon
        // AttachAddon will handle input/output when properly attached below

        // Attach state manager to terminal
        stateManager.attachTerminal(terminal)

        // Intercept writes to prevent corruption
        const originalWrite = terminal.write.bind(terminal)
        terminal.write = function(data: string | Uint8Array) {
          if (typeof data === 'string') {
            // Process through state manager
            const cleanedData = stateManager.processIncomingData(data)
            if (cleanedData !== data) {
              log.debug('🧹 State manager cleaned terminal data')
            }
            originalWrite(cleanedData)
          } else {
            // Binary data - pass through
            originalWrite(data)
          }
        }

        // Monitor state changes
        stateManager.onStateChange((state) => {
          log.debug(`🎮 Terminal state changed:`, state.mode, state.applicationName)

          // Handle corruption detection
          if (state.corruptionDetected) {
            log.warn('🚨 Corruption detected, recovery in progress')
          }
        })

        // TEMPORARILY DISABLED: Context menu handler
        // Let the terminal handle copy/paste through its default mechanisms

        // Open terminal
        terminal.open(container)
        log.debug(`📺 Terminal opened in container for session: ${optionsRef.current.sessionId}`)

        // Initial fit
        setTimeout(() => {
          if (fitAddon) {
            fitAddon.fit()
            log.debug(`📏 Terminal fitted to container dimensions`)
            setResizeReady(true)
          }
        }, 100)

        // Store refs
        terminalRef.current = terminal
        fitAddonRef.current = fitAddon

        // Register with store if sessionId provided
        if (optionsRef.current.sessionId) {
          registerTerminalInstance(optionsRef.current.sessionId, terminal)
        }

        setIsReady(true)
      } catch (error) {
        log.error(`Failed to initialize terminal for session ${optionsRef.current.sessionId}:`, error)
        // Retry after delay
        setTimeout(checkAndInitialize, 500)
      }
    }

    // Start initialization check with a small delay
    setTimeout(checkAndInitialize, 10)

    // Handle window resize with debouncing
    let resizeTimer: NodeJS.Timeout | null = null
    const handleResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        if (fitAddonRef.current && (optionsRef.current.isActive ?? true)) {
          fitAddonRef.current.fit()
          if (terminalRef.current && optionsRef.current.onResize) {
            const { cols, rows } = terminalRef.current
            optionsRef.current.onResize({ cols, rows })
          }
        }
      }, 150)
    }

    // Use ResizeObserver if available
    let resizeObserver: ResizeObserver | null = null
    if (container && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(handleResize)
      resizeObserver.observe(container)
    } else {
      // Fallback to window resize
      window.addEventListener('resize', handleResize)
    }

    // Cleanup - ONLY dispose when component actually unmounts
    return () => {
      if (resizeTimer) clearTimeout(resizeTimer)
      if (resizeObserver) {
        resizeObserver.disconnect()
      } else {
        window.removeEventListener('resize', handleResize)
      }

      // DO NOT dispose terminal here - we want it to persist!
      // Terminal should only be disposed when the session is terminated
      // attachAddonRef.current?.dispose() // Keep attachment
      // terminalRef.current?.dispose() // Keep terminal

      // Only cleanup observers, not the terminal itself
    }
    // Mount-only. Initial options (sessionId, theme, etc.) captured via
    // optionsRef.current; later callbacks read live from the ref so identity
    // churn on the parent doesn't tear down + rebuild the terminal.
  }, [containerRef, registerTerminalInstance])

  // Handle WebSocket attachment with reconnection intelligence
  useEffect(() => {
    if (!terminalRef.current || !options.websocket || !isReady) return

    const attachWebSocket = () => {
      if (!terminalRef.current || !options.websocket) return

      // Check if this is a reconnection to the same session
      const existingSocket = (attachAddonRef.current as AttachAddonWithSocket | null)?.socket
      const isReconnection = !!existingSocket && existingSocket.readyState === WebSocket.CLOSED

      // Only dispose old AttachAddon if WebSocket actually changed
      if (attachAddonRef.current && (attachAddonRef.current as AttachAddonWithSocket).socket !== options.websocket) {
        log.debug('🔄 WebSocket changed, disposing old AttachAddon')
        attachAddonRef.current.dispose()
        attachAddonRef.current = null
      }

      // Skip if already attached to this WebSocket
      if (attachAddonRef.current && (attachAddonRef.current as AttachAddonWithSocket).socket === options.websocket) {
        log.debug('✅ Already attached to this WebSocket, skipping')
        return
      }

      // Attach new WebSocket
      if (options.websocket.readyState === WebSocket.OPEN) {
        log.debug(`🔌 WebSocket OPEN - ${isReconnection ? 'Reconnecting' : 'Connecting'} AttachAddon...`)
        try {
          const attachAddon = new AttachAddon(options.websocket)
          terminalRef.current.loadAddon(attachAddon)
          attachAddonRef.current = attachAddon
          log.debug('✅ AttachAddon loaded - terminal I/O ready')
        } catch (error) {
          log.error('❌ Failed to load AttachAddon:', error)
          // Fallback: manually handle input/output ONLY if AttachAddon fails
          log.debug('⚠️ Using manual WebSocket handling as fallback')

          // Flag to prevent duplicate handlers
          if (!(terminalRef.current as TerminalWithManualFlag)._manualHandlerAttached) {
            (terminalRef.current as TerminalWithManualFlag)._manualHandlerAttached = true

            // Capture the WebSocket in a local — Compiler doesn't allow
            // mutating prop properties directly (`options.websocket.onmessage =`).
            // The `onmessage` assignment is the WebSocket API — legitimate
            // browser-level mutation. We use `Reflect.set` so the Compiler
            // sees a generic API call, not a prop-property write.
            const ws = options.websocket
            terminalRef.current.onData((data) => {
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(data)
              }
            })

            // Remove any existing onmessage handler first
            if (ws.onmessage) {
              Reflect.set(ws, 'onmessage', null)
            }

            Reflect.set(ws, 'onmessage', (event: MessageEvent) => {
              if (terminalRef.current) {
                terminalRef.current.write(
                  typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data)
                )
              }
            })
          }
        }
      }
    }

    // Try to attach immediately if already open
    if (options.websocket.readyState === WebSocket.OPEN) {
      attachWebSocket()
    } else if (options.websocket.readyState === WebSocket.CONNECTING) {
      // Wait for WebSocket to open
      log.debug('⏳ WebSocket is CONNECTING, waiting for open event...')
      const handleOpen = () => {
        log.debug('🎉 WebSocket opened, attaching now!')
        attachWebSocket()
      }
      options.websocket.addEventListener('open', handleOpen)

      return () => {
        options.websocket?.removeEventListener('open', handleOpen)
        if (attachAddonRef.current) {
          attachAddonRef.current.dispose()
          attachAddonRef.current = null
        }
      }
    }

    return () => {
      // DO NOT dispose AttachAddon on cleanup - keep connection alive
      // We want persistent terminals with persistent connections
    }
  }, [options.websocket, isReady])

  return {
    terminal: terminalRef.current,
    isReady,
    fit: () => fitAddonRef.current?.fit(),
    focus: () => terminalRef.current?.focus(),
    clear: () => terminalRef.current?.clear(),
    write: (data: string) => terminalRef.current?.write(data),
    forceRecovery: () => stateManagerRef.current?.forceRecovery() || ''
  }
}