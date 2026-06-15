import { log } from '@/shared/lib/logger'
import { useRef, useCallback, useEffect } from 'react'
import { useTerminalStore } from '../stores/terminalStore'
import { useSessionStore } from '../../sessions/stores/sessionStore'
import type { TerminalInstanceRef } from '../components/TerminalInstance'
import type { TerminalDimensions, Terminal } from '@/shared/types/terminal'
import type { Session } from '@/shared/types/session'

export interface UseTerminalOptions {
  sessionId: string
  autoConnect?: boolean
  autoReconnect?: boolean
  isActive?: boolean
}

export interface UseTerminalReturn {
  // Terminal instance reference
  terminalRef: React.RefObject<TerminalInstanceRef | null>

  // Connection state
  isConnected: boolean
  isConnecting: boolean
  status: string
  error: string | null

  // Terminal operations
  connect: () => Promise<void>
  disconnect: () => void
  reconnect: () => Promise<void>
  sendInput: (data: string) => void
  resize: (dimensions: TerminalDimensions) => void
  clear: () => void
  focus: () => void

  // Terminal data
  terminal: Terminal | null
  session: Session | null
  websocket: WebSocket | null
}

export const useTerminal = ({ sessionId, autoConnect = true, autoReconnect = true }: UseTerminalOptions): UseTerminalReturn => {
  const terminalRef = useRef<TerminalInstanceRef>(null)

  // Terminal store
  const {
    connectToSession,
    disconnectFromSession,
    reconnectToSession,
    sendInput: storeSendInput,
    resizeTerminal,
    updateLastActivity,
    getTerminal,
    getConnectionStatus,
    getWebSocket,
    isConnecting,
    error: terminalError
  } = useTerminalStore()

  // Session store
  const {
    getSessionById,
    updateSessionActivity
  } = useSessionStore()

  const terminal = getTerminal(sessionId)
  const session = getSessionById(sessionId)
  const connectionStatus = getConnectionStatus(sessionId)
  const isConnected = connectionStatus === 'connected'

  // Debug logging for connection status
  useEffect(() => {
    log.debug(`🔍 DEBUG: useTerminal hook for ${sessionId}:`, {
      connectionStatus,
      isConnected,
      terminal: !!terminal,
      session: !!session
    })
  }, [sessionId, connectionStatus, isConnected, terminal, session])

  // Terminal operations
  const connect = useCallback(async (): Promise<void> => {
    try {
      await connectToSession(sessionId)
    } catch (error) {
      log.error(`Failed to connect terminal ${sessionId}:`, error)
      throw error
    }
  }, [sessionId, connectToSession])

  const disconnect = useCallback((): void => {
    disconnectFromSession(sessionId)
  }, [sessionId, disconnectFromSession])

  const reconnect = useCallback(async (): Promise<void> => {
    try {
      await reconnectToSession(sessionId)
    } catch (error) {
      log.error(`Failed to reconnect terminal ${sessionId}:`, error)
      throw error
    }
  }, [sessionId, reconnectToSession])

  const sendInput = useCallback((data: string): void => {
    // Always get fresh connection status from store
    const currentConnectionStatus = getConnectionStatus(sessionId)
    const currentIsConnected = currentConnectionStatus === 'connected'

    log.debug(`🔍 DEBUG: sendInput callback called for ${sessionId}:`, {
      currentIsConnected,
      currentConnectionStatus,
      data: JSON.stringify(data)
    })

    if (currentIsConnected) {
      log.debug(`📤 Sending input via callback for ${sessionId}:`, JSON.stringify(data))
      storeSendInput(sessionId, data)
      updateSessionActivity(sessionId)
      updateLastActivity(sessionId)
    } else {
      log.warn(`Cannot send input to terminal ${sessionId}: not connected`)
    }
  }, [sessionId, getConnectionStatus, storeSendInput, updateSessionActivity, updateLastActivity])

  const clear = useCallback((): void => {
    if (terminalRef.current) {
      terminalRef.current.clear()
    }
  }, [])

  const focus = useCallback((): void => {
    if (terminalRef.current) {
      terminalRef.current.focus()
    }
  }, [])

  // Handle terminal input from xterm.js
  const handleTerminalInput = useCallback((data: string) => {
    sendInput(data)
  }, [sendInput])

  // Handle terminal resize from xterm.js
  const handleTerminalResize = useCallback((dimensions: TerminalDimensions) => {
    if (isConnected) {
      resizeTerminal(sessionId, dimensions)
    }
  }, [sessionId, isConnected, resizeTerminal])

  // Auto-connect on mount
  useEffect(() => {
    if (autoConnect && !isConnected && !isConnecting && sessionId && session && connectionStatus === 'disconnected') {
      log.debug(`🔌 Auto-connecting to terminal: ${sessionId}`)
      connectToSession(sessionId).catch(error => {
        log.error(`Auto-connect failed for terminal ${sessionId}:`, error)
        // Don't retry if connection fails - respect blocked sessions
      })
    }
  }, [sessionId, autoConnect, isConnected, isConnecting, session, connectionStatus, connectToSession])

  // Auto-focus terminal when connected
  useEffect(() => {
    if (isConnected && terminalRef.current) {
      log.debug(`🎯 Terminal connected, focusing terminal: ${sessionId}`)
      setTimeout(() => {
        if (terminalRef.current) {
          terminalRef.current.focus()
        }
      }, 300) // Give time for terminal initialization to complete
    }
  }, [isConnected, sessionId])

  // Auto-reconnect on connection loss
  useEffect(() => {
    if (autoReconnect && connectionStatus === 'disconnected' && terminal && !isConnecting && session) {
      const reconnectTimer = setTimeout(() => {
        log.debug(`🔄 Auto-reconnecting to terminal: ${sessionId}`)
        reconnectToSession(sessionId).catch(error => {
          log.error(`Auto-reconnect failed for terminal ${sessionId}:`, error)
          // Don't retry indefinitely if reconnection fails - respect blocked sessions
        })
      }, 3000) // Wait 3 seconds before auto-reconnecting

      return () => clearTimeout(reconnectTimer)
    }
    // Skip auto-reconnect for error states - they should remain in error state until manually reconnected
  }, [sessionId, connectionStatus, terminal, isConnecting, autoReconnect, session, reconnectToSession])

  // Cleanup on unmount — reads `isConnected`/`disconnect` live via refs so
  // the effect runs exactly once (mount) and at unmount. Listing them in deps
  // would re-fire the effect every time the connection status flipped.
  const isConnectedRef = useRef(isConnected)
  isConnectedRef.current = isConnected
  const disconnectRef = useRef(disconnect)
  disconnectRef.current = disconnect
  useEffect(() => {
    return () => {
      if (isConnectedRef.current) {
        disconnectRef.current()
      }
    }
  }, [])

  // Get WebSocket from terminal store
  const websocket = getWebSocket(sessionId)

  return {
    terminalRef,

    // Connection state
    isConnected,
    isConnecting,
    status: connectionStatus,
    error: terminalError,

    // Terminal operations
    connect,
    disconnect,
    reconnect,
    sendInput: handleTerminalInput,
    resize: handleTerminalResize,
    clear,
    focus,

    // Terminal data
    terminal,
    session,
    websocket
  }
}