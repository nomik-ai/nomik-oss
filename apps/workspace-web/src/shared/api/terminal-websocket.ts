import { log } from '@/shared/lib/logger'
import { wsUrl as runtimeWsUrl } from '@/shared/lib/ws'
import { useAuthStore } from '@/features/auth/stores/authStore'
import type { TerminalMessage, TerminalConnection, TerminalStatus } from '@/shared/types/terminal'

// App convention (G-SM-5): the server's expiry guard closes a live socket with
// 4401 when the access token expires/revokes mid-session. Same contract the
// shared WebSocket pool honours — refresh the cookie, then reconnect.
const WS_AUTH_EXPIRED = 4401

export class TerminalWebSocket {
  private connections = new Map<string, TerminalConnection>()
  private blockedSessions = new Set<string>() // Sessions that should never reconnect
  private sessionErrors = new Map<string, number>() // Error count per session
  private maxReconnectAttempts = 10 // Increased from 5
  private maxErrorsBeforeBlock = 10 // Increased from 3 to be more tolerant
  private heartbeatInterval = 30000
  private reconnectDelay = 1000

  constructor() {
    // Heartbeat disabled - TCP keepalive handles connection health in binary mode
  }


  // Public method to unblock a specific session
  unblockSession(sessionId: string): void {
    log.debug(`🔓 Unblocking session ${sessionId}`)
    this.blockedSessions.delete(sessionId)
    this.sessionErrors.delete(sessionId)
  }

  /**
   * Connect to a terminal session via WebSocket
   */
  async connect(
    sessionId: string,
    onMessage: (message: TerminalMessage) => void,
    onStatusChange: (status: TerminalStatus) => void
  ): Promise<WebSocket> {
    // Check if session is blocked
    if (this.blockedSessions.has(sessionId)) {
      log.debug(`🚫 Session ${sessionId} is blocked - not attempting connection`)
      onStatusChange('terminated')
      throw new Error(`Session ${sessionId} is permanently blocked`)
    }

    return new Promise((resolve, reject) => {
      try {
        const wsUrl = this.buildWebSocketUrl(sessionId)
        const websocket = new WebSocket(wsUrl)
        websocket.binaryType = 'arraybuffer' // Enable binary mode for performance

        const connection: TerminalConnection = {
          sessionId,
          websocket,
          status: 'connecting',
          reconnectAttempts: 0,
          lastPing: new Date()
        }

        this.connections.set(sessionId, connection)

        websocket.onopen = () => {
          log.debug(`🔌 Terminal WebSocket connected: ${sessionId}`)
          // A clean open clears the retry/error budget so a long-lived session
          // that reconnects (e.g. after a 4401 refresh) doesn't accumulate
          // attempts toward the circuit breaker across unrelated hiccups.
          connection.reconnectAttempts = 0
          this.sessionErrors.delete(sessionId)
          connection.status = 'connected'
          onStatusChange('connected')
          resolve(websocket)
        }

        // IMPORTANT: Do NOT set onmessage handler here
        // AttachAddon needs direct access to the WebSocket
        // Setting onmessage here interferes with AttachAddon's binary data handling
        // The terminal will receive data through AttachAddon instead

        websocket.onclose = (event) => {
          log.debug(`🔌 Terminal WebSocket closed: ${sessionId}`, event.code, event.reason)

          // Auth expired/revoked mid-session (G-SM-5): refresh the session cookie,
          // THEN reconnect — the reconnect's upgrade re-validates against the
          // fresh cookie. If refresh itself fails the session is truly gone:
          // clearSession flips isAuthenticated, and ProtectedRoute bounces to
          // login. Don't count 4401 toward the circuit breaker — it's expected.
          if (event.code === WS_AUTH_EXPIRED) {
            connection.status = 'disconnected'
            onStatusChange('disconnected')
            void useAuthStore.getState().refresh()
              .then(() => this.attemptReconnect(sessionId, onMessage, onStatusChange))
              .catch(() => { /* session gone — ProtectedRoute handles the redirect */ })
            return
          }

          // Track errors for circuit breaker
          const currentErrors = this.sessionErrors.get(sessionId) || 0
          this.sessionErrors.set(sessionId, currentErrors + 1)

          // Check for terminal session errors that should not reconnect
          const shouldNotReconnect = this.isTerminalError(event.code, event.reason)

          if (shouldNotReconnect) {
            log.debug(`🚫 Session ${sessionId} connection failed permanently (code: ${event.code}, reason: "${event.reason}") - keeping tab open for manual closure`)
            this.blockedSessions.add(sessionId) // Block permanently
            connection.status = 'error' // Use 'error' instead of 'terminated' to keep tab open
            onStatusChange('error') // Keep tab open for manual user control
            // Don't delete connection - keep it for error display and manual closure
            return
          }

          // Circuit breaker: if too many errors, block the session
          if (currentErrors >= this.maxErrorsBeforeBlock) {
            log.debug(`🚨 Session ${sessionId} has ${currentErrors} errors - keeping tab open for manual closure`)
            this.blockedSessions.add(sessionId)
            connection.status = 'error' // Use 'error' instead of 'terminated' to keep tab open
            onStatusChange('error') // Keep tab open for manual user control
            // Don't delete connection - keep it for manual closure
            return
          }

          connection.status = 'disconnected'
          onStatusChange('disconnected')

          // For code 1001 specifically, don't penalize as heavily
          if (event.code === 1001) {
            log.warn(`🔍 Code 1001 detected for session ${sessionId}, will attempt reconnect...`)
            // Don't penalize 1001 errors heavily - they're often temporary
          }

          // Attempt reconnection if not intentionally closed and not a terminal error
          if (event.code !== 1000 && connection.reconnectAttempts < this.maxReconnectAttempts) {
            this.attemptReconnect(sessionId, onMessage, onStatusChange)
          } else if (connection.reconnectAttempts >= this.maxReconnectAttempts) {
            log.debug(`🚫 Session ${sessionId} exceeded max reconnect attempts (${this.maxReconnectAttempts}) - keeping tab open for manual closure`)
            this.blockedSessions.add(sessionId)
            connection.status = 'error' // Use 'error' instead of 'terminated' to keep tab open
            onStatusChange('error') // Keep tab open for manual user control
            // Don't delete connection - keep it for manual closure
          }
        }

        websocket.onerror = (error) => {
          log.error(`🔌 Terminal WebSocket error: ${sessionId}`, error)
          connection.status = 'error'
          onStatusChange('error')
          reject(error)
        }

      } catch (error) {
        log.error('Failed to create WebSocket connection:', error)
        reject(error)
      }
    })
  }

  /**
   * Send input to terminal session (optimized for performance)
   */
  sendInput(sessionId: string, data: string): void {
    const connection = this.connections.get(sessionId)
    if (!connection?.websocket || connection.websocket.readyState !== WebSocket.OPEN) {
      log.warn(`Cannot send input to session ${sessionId}: WebSocket not connected`)
      return
    }

    // Use binary mode for performance if enabled
    if (import.meta.env.VITE_TERMINAL_BINARY_MODE === 'true') {
      // Send as binary for optimal performance
      const encoder = new TextEncoder()
      connection.websocket.send(encoder.encode(data))
    } else {
      // JSON mode for backwards compatibility
      const message: TerminalMessage = {
        type: 'input',
        data,
        timestamp: Date.now()
      }
      connection.websocket.send(JSON.stringify(message))
    }
  }

  /**
   * Resize terminal session
   */
  resizeTerminal(sessionId: string, cols: number, rows: number): void {
    const connection = this.connections.get(sessionId)
    if (!connection?.websocket || connection.websocket.readyState !== WebSocket.OPEN) {
      log.warn(`Cannot resize session ${sessionId}: WebSocket not connected`)
      return
    }

    const message: TerminalMessage = {
      type: 'resize',
      data: { dimensions: { cols, rows } },
      timestamp: Date.now()
    }

    connection.websocket.send(JSON.stringify(message))
  }

  /**
   * Disconnect from terminal session
   */
  disconnect(sessionId: string): void {
    const connection = this.connections.get(sessionId)
    if (connection?.websocket) {
      connection.websocket.close(1000, 'Client disconnect')
    }
    this.connections.delete(sessionId)
  }

  /**
   * Get connection status for session
   */
  getConnectionStatus(sessionId: string): TerminalStatus {
    const connection = this.connections.get(sessionId)
    return connection?.status || 'disconnected'
  }

  /**
   * Check if session is connected
   */
  isConnected(sessionId: string): boolean {
    const connection = this.connections.get(sessionId)
    const hasConnection = !!connection
    const statusCheck = connection?.status === 'connected'
    const readyStateCheck = connection?.websocket?.readyState === WebSocket.OPEN
    const result = statusCheck && readyStateCheck

    log.debug(`🔍 DEBUG: isConnected(${sessionId}):`, {
      hasConnection,
      status: connection?.status,
      readyState: connection?.websocket?.readyState,
      readyStateOpen: WebSocket.OPEN,
      statusCheck,
      readyStateCheck,
      result
    })

    return result
  }

  /**
   * Get the WebSocket for a session (for AttachAddon)
   */
  getWebSocket(sessionId: string): WebSocket | null {
    const connection = this.connections.get(sessionId)
    return connection?.websocket || null
  }

  /**
   * Get all active connections
   */
  getActiveConnections(): string[] {
    return Array.from(this.connections.keys()).filter(sessionId =>
      this.isConnected(sessionId)
    )
  }

  /**
   * Disconnect all sessions
   */
  disconnectAll(): void {
    for (const sessionId of this.connections.keys()) {
      this.disconnect(sessionId)
    }
  }

  /**
   * Block a session from further connection attempts
   */
  blockSession(sessionId: string): void {
    log.debug(`🚫 Manually blocking session: ${sessionId}`)
    this.blockedSessions.add(sessionId)
    this.disconnect(sessionId)
  }

  /**
   * Get blocked sessions list
   */
  getBlockedSessions(): string[] {
    return Array.from(this.blockedSessions)
  }

  /**
   * Clear all blocked sessions (for debugging)
   */
  clearBlockedSessions(): void {
    log.debug(`🧹 Clearing ${this.blockedSessions.size} blocked sessions`)
    this.blockedSessions.clear()
    this.sessionErrors.clear()
  }

  private buildWebSocketUrl(sessionId: string): string {
    // Origin/protocol + ?workspaceId= are handled centrally by wsUrl: the runtime-api
    // origin (wss://runtime.nomik.ai) in prod, the page origin (Vite proxy) in dev.
    // Previously hardcoded window.location.hostname:3104, which in prod pointed at the
    // SPA host on a port that isn't exposed → the terminal WS never connected.
    const url = runtimeWsUrl(`/api/sandbox/sessions/${encodeURIComponent(sessionId)}/terminal`)
    log.debug(`🔗 WebSocket URL: ${url}`)
    return url
  }

  private async attemptReconnect(
    sessionId: string,
    onMessage: (message: TerminalMessage) => void,
    onStatusChange: (status: TerminalStatus) => void
  ): Promise<void> {
    const connection = this.connections.get(sessionId)
    if (!connection || connection.reconnectAttempts >= this.maxReconnectAttempts) {
      return
    }

    connection.reconnectAttempts++
    // Exponential backoff capped at 30s + ±25% jitter — keeps the existing
    // 2^n behaviour but stops the wait blowing past 1024s on attempt 10 and
    // breaks thundering-herd when the backend comes back up.
    const exp = Math.min(this.reconnectDelay * Math.pow(2, connection.reconnectAttempts - 1), 30_000)
    const delay = Math.round(exp + Math.random() * exp * 0.25)

    log.debug(`🔄 Attempting to reconnect session ${sessionId} (${connection.reconnectAttempts}/${this.maxReconnectAttempts}) in ${delay}ms`)

    setTimeout(async () => {
      try {
        await this.connect(sessionId, onMessage, onStatusChange)
        log.debug(`✅ Successfully reconnected session ${sessionId}`)
      } catch (error) {
        log.error(`❌ Failed to reconnect session ${sessionId}:`, error)
      }
    }, delay)
  }

  private sendHeartbeat(): void {
    // Heartbeat disabled - TCP keepalive handles connection health in binary mode
    // AttachAddon with binary WebSocket doesn't need application-level heartbeat
  }

  /**
   * Check if the WebSocket error indicates a terminal session error that should not reconnect
   */
  private isTerminalError(code: number, reason?: string): boolean {
    // Terminal-specific error codes that should not trigger reconnection
    const terminalErrorCodes = [4004, 4001, 4003] // Specific terminal errors
    if (terminalErrorCodes.includes(code)) return true

    // Check for PTY not found errors - this is the key fix for infinite loops
    if (reason) {
      const reasonLower = reason.toLowerCase()

      // PTY process not found (backend can't create terminal)
      if (reasonLower.includes('terminal pty-') && reasonLower.includes('not found')) return true

      // General PTY errors
      if (reasonLower.includes('pty') && reasonLower.includes('not found')) return true

      // Session already terminated
      if (reasonLower.includes('terminated')) return true

      // Session not accessible
      if (reasonLower.includes('not accessible')) return true

      // Container or sandbox errors
      if (reasonLower.includes('container') && reasonLower.includes('not found')) return true

      // TTY-related errors that should be treated as recoverable
      if (reasonLower.includes('not a tty') || reasonLower.includes('input device is not a tty')) {
        log.debug(`🔧 TTY error detected - treating as recoverable: ${reason}`)
        return false // Don't block - these are fixable
      }
    }

    // Code 1001 with empty reason often indicates server errors we shouldn't retry
    if (code === 1001 && (!reason || reason.trim() === '')) {
      log.debug(`🚫 Code 1001 with empty reason detected for permanent session error`)
      return true
    }

    return false
  }
}