import { log } from '@/shared/lib/logger'
import { create } from 'zustand'
import { castDraft } from 'immer'
import { devtools, subscribeWithSelector } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { Terminal as XtermTerminal } from '@xterm/xterm'
import type { Terminal, TerminalStatus, TerminalConfig, TerminalDimensions } from '@/shared/types/terminal'
import { DEFAULT_TERMINAL_CONFIG } from '@/shared/types/terminal'
import { TerminalWebSocket } from '@/shared/api/terminal-websocket'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'

interface TerminalState {
  terminals: Map<string, Terminal>
  activeTerminalId: string | null
  connections: Map<string, TerminalStatus>
  terminalInstances: Map<string, XtermTerminal> // xterm.js Terminal instances
  config: TerminalConfig
  isConnecting: boolean
  error: string | null
}

interface TerminalActions {
  // Terminal lifecycle
  createTerminal: (sessionId: string, title?: string) => void
  removeTerminal: (sessionId: string) => void
  setActiveTerminal: (sessionId: string) => void
  registerTerminalInstance: (sessionId: string, instance: XtermTerminal) => void
  unregisterTerminalInstance: (sessionId: string) => void

  // Terminal management
  updateTerminalStatus: (sessionId: string, status: TerminalStatus) => void
  updateTerminalTitle: (sessionId: string, title: string) => void
  updateLastActivity: (sessionId: string) => void

  // Connection management
  connectToSession: (sessionId: string) => Promise<void>
  disconnectFromSession: (sessionId: string) => void
  reconnectToSession: (sessionId: string) => Promise<void>

  // Terminal operations
  sendInput: (sessionId: string, data: string) => void
  resizeTerminal: (sessionId: string, dimensions: TerminalDimensions) => void

  // Configuration
  updateConfig: (config: Partial<TerminalConfig>) => void
  resetConfig: () => void

  // Queries
  getTerminal: (sessionId: string) => Terminal | null
  getActiveTerminal: () => Terminal | null
  getAllTerminals: () => Terminal[]
  getConnectionStatus: (sessionId: string) => TerminalStatus
  getWebSocket: (sessionId: string) => WebSocket | null

  // State management
  setConnecting: (connecting: boolean) => void
  setError: (error: string | null) => void
  clearTerminals: () => void
}

type TerminalStore = TerminalState & TerminalActions

// WebSocket client instance - exported for debugging
export const terminalWebSocket = new TerminalWebSocket()

const TERMINAL_SESSIONS_KEY = STORAGE_KEYS.terminalSessions

const saveSessionState = (terminals: Map<string, Terminal>) => {
  try {
    const sessionsData = Array.from(terminals.entries()).map(([id, terminal]) => ({
      id,
      sessionId: terminal.sessionId,
      title: terminal.title,
      lastActivity: terminal.lastActivity.toISOString(),
      createdAt: terminal.createdAt.toISOString()
    }))
    localStorage.setItem(TERMINAL_SESSIONS_KEY, JSON.stringify(sessionsData))
  } catch (error) {
    log.warn('Failed to save terminal session state:', error)
  }
}

const loadSessionState = (): Map<string, Terminal> => {
  try {
    const saved = localStorage.getItem(TERMINAL_SESSIONS_KEY)
    if (!saved) return new Map()

    const sessionsData = JSON.parse(saved)
    const terminals = new Map<string, Terminal>()

    sessionsData.forEach((data: { id: string; sessionId: string; title: string; lastActivity: string; createdAt: string }) => {
      terminals.set(data.id, {
        id: data.id,
        sessionId: data.sessionId,
        title: data.title,
        status: 'disconnected', // Start disconnected, will reconnect automatically
        isActive: false, // Will be set properly later
        lastActivity: new Date(data.lastActivity),
        createdAt: new Date(data.createdAt)
      })
    })

    log.debug(`📚 Loaded ${terminals.size} terminal sessions from storage`)
    return terminals
  } catch (error) {
    log.warn('Failed to load terminal session state:', error)
    return new Map()
  }
}

export const useTerminalStore = create<TerminalStore>()(
  devtools(
    subscribeWithSelector(
      immer((set, get) => ({
        // Initial state - load from persistence
        terminals: loadSessionState(),
        activeTerminalId: null,
        connections: new Map(),
        terminalInstances: new Map(),
        config: DEFAULT_TERMINAL_CONFIG,
        isConnecting: false,
        error: null,

        // Terminal lifecycle
        createTerminal: (sessionId: string, title?: string): void => {
          set((state) => {
            const terminal: Terminal = {
              id: sessionId,
              sessionId,
              title: title || `Terminal ${sessionId.slice(0, 8)}`,
              status: 'disconnected',
              isActive: false,
              lastActivity: new Date(),
              createdAt: new Date()
            }

            state.terminals.set(sessionId, terminal)
            state.connections.set(sessionId, 'disconnected')

            // Set as active if it's the first terminal
            if (state.terminals.size === 1) {
              state.activeTerminalId = sessionId
              terminal.isActive = true
            }

            // Persist session state
            saveSessionState(state.terminals)
          })

          log.debug(`🖥️ Created terminal: ${sessionId}`)
        },

        removeTerminal: (sessionId: string): void => {
          set((state) => {
            state.terminals.delete(sessionId)
            state.connections.delete(sessionId)
            state.terminalInstances.delete(sessionId)

            // If this was the active terminal, switch to another
            if (state.activeTerminalId === sessionId) {
              const remainingTerminals = Array.from(state.terminals.keys())
              state.activeTerminalId = remainingTerminals.length > 0 ? remainingTerminals[0] : null

              // Update active status
              state.terminals.forEach((terminal, id) => {
                terminal.isActive = id === state.activeTerminalId
              })
            }

            // Persist session state
            saveSessionState(state.terminals)
          })

          // Disconnect WebSocket
          terminalWebSocket.disconnect(sessionId)
          log.debug(`🗑️ Removed terminal: ${sessionId}`)
        },

        setActiveTerminal: (sessionId: string): void => {
          set((state) => {
            if (state.terminals.has(sessionId)) {
              state.activeTerminalId = sessionId

              // Update active status for all terminals
              state.terminals.forEach((terminal, id) => {
                terminal.isActive = id === sessionId
              })
            }
          })

          log.debug(`🎯 Set active terminal: ${sessionId}`)
        },

        registerTerminalInstance: (sessionId: string, instance: XtermTerminal): void => {
          set((state) => {
            state.terminalInstances.set(sessionId, castDraft(instance))
          })
          log.debug(`📝 Registered terminal instance: ${sessionId}`)
        },

        unregisterTerminalInstance: (sessionId: string): void => {
          set((state) => {
            state.terminalInstances.delete(sessionId)
          })
          log.debug(`📝 Unregistered terminal instance: ${sessionId}`)
        },

        // Terminal management
        updateTerminalStatus: (sessionId: string, status: TerminalStatus): void => {
          set((state) => {
            const terminal = state.terminals.get(sessionId)
            if (terminal) {
              terminal.status = status
              terminal.lastActivity = new Date()
            }
            state.connections.set(sessionId, status)
          })
        },

        updateTerminalTitle: (sessionId: string, title: string): void => {
          set((state) => {
            const terminal = state.terminals.get(sessionId)
            if (terminal) {
              terminal.title = title
              terminal.lastActivity = new Date()
            }
          })
        },

        updateLastActivity: (sessionId: string): void => {
          set((state) => {
            const terminal = state.terminals.get(sessionId)
            if (terminal) {
              terminal.lastActivity = new Date()
            }
          })
        },

        // Connection management
        connectToSession: async (sessionId: string): Promise<void> => {
          const { updateTerminalStatus, updateLastActivity, setError, getTerminal } = get()

          try {
            set((state) => {
              state.isConnecting = true
              state.error = null
            })

            updateTerminalStatus(sessionId, 'connecting')

            // Check if terminal exists, create if needed
            const terminal = getTerminal(sessionId)
            if (!terminal) {
              log.debug(`🖥️ Creating terminal for session: ${sessionId}`)
              get().createTerminal(sessionId, `Terminal ${sessionId.slice(0, 8)}`)
            }

            log.debug(`🔌 Connecting to session: ${sessionId}`)

            await terminalWebSocket.connect(
              sessionId,
              (message) => {
                // Handle terminal messages
                log.debug(`🎯 TERMINAL STORE: Received message type ${message.type} for ${sessionId}`)
                updateLastActivity(sessionId)

                switch (message.type) {
                  case 'output':
                    // AttachAddon handles output automatically in binary mode
                    // No need to manually write to terminal
                    log.debug(`📺 AttachAddon handling output for ${sessionId}`)
                    break

                  case 'status': {
                    const statusData = message.data as { status?: string } | undefined
                    log.debug(`🔍 Status message data:`, statusData)
                    if (statusData?.status) {
                      const newStatus = statusData.status === 'connected' ? 'connected' : 'disconnected'
                      log.debug(`🔄 Updating terminal status from ${statusData.status} to ${newStatus}`)
                      updateTerminalStatus(sessionId, newStatus)
                    }
                    break
                  }

                  case 'error': {
                    const errorData = message.data as { message?: string } | undefined
                    log.error(`Terminal error for session ${sessionId}:`, errorData?.message)
                    setError(errorData?.message || 'Terminal error occurred')
                    break
                  }
                }
              },
              (status) => {
                // Handle connection status changes
                log.debug(`🔄 DEBUG: WebSocket status callback triggered for ${sessionId}: ${status}`)
                updateTerminalStatus(sessionId, status)

                if (status === 'connected') {
                  log.debug(`✅ Connected to session: ${sessionId}`)
                } else if (status === 'error') {
                  log.error(`❌ Connection error for session: ${sessionId}`)
                } else if (status === 'terminated') {
                  log.debug(`🔌 Session ${sessionId} terminated - keeping tab open for manual closure`)
                  // Keep tab open but mark as disconnected instead of removing
                  // User requested manual control over tab closure
                  updateTerminalStatus(sessionId, 'error') // Use error status to show disconnected state
                  // DO NOT remove from stores - let user manually close the tab
                }
              }
            )

            set((state) => {
              state.isConnecting = false
            })

          } catch (error) {
            log.error(`❌ Failed to connect to session ${sessionId}:`, error)

            set((state) => {
              state.isConnecting = false
              state.error = error instanceof Error ? error.message : 'Connection failed'
            })

            updateTerminalStatus(sessionId, 'error')
            throw error
          }
        },

        disconnectFromSession: (sessionId: string): void => {
          terminalWebSocket.disconnect(sessionId)
          get().updateTerminalStatus(sessionId, 'disconnected')
          log.debug(`🔌 Disconnected from session: ${sessionId}`)
        },

        reconnectToSession: async (sessionId: string): Promise<void> => {
          const { disconnectFromSession, connectToSession } = get()

          log.debug(`🔄 Reconnecting to session: ${sessionId}`)
          disconnectFromSession(sessionId)

          // Wait a moment before reconnecting
          await new Promise(resolve => setTimeout(resolve, 1000))

          await connectToSession(sessionId)
        },

        // Terminal operations
        sendInput: (sessionId: string, data: string): void => {
          const isConnected = terminalWebSocket.isConnected(sessionId)
          const connectionStatus = get().getConnectionStatus(sessionId)
          log.debug(`🔍 DEBUG: sendInput check for ${sessionId}:`, {
            isConnected,
            connectionStatus,
            data: JSON.stringify(data)
          })

          if (isConnected) {
            log.debug(`📤 Sending input to ${sessionId}:`, JSON.stringify(data))
            terminalWebSocket.sendInput(sessionId, data)
            get().updateLastActivity(sessionId)
          } else {
            log.warn(`Cannot send input to session ${sessionId}: not connected`)
          }
        },

        resizeTerminal: (sessionId: string, dimensions: TerminalDimensions): void => {
          if (terminalWebSocket.isConnected(sessionId)) {
            terminalWebSocket.resizeTerminal(sessionId, dimensions.cols, dimensions.rows)
            get().updateLastActivity(sessionId)
            log.debug(`📏 Resized terminal ${sessionId}: ${dimensions.cols}x${dimensions.rows}`)
          }
        },

        // Configuration
        updateConfig: (newConfig: Partial<TerminalConfig>): void => {
          set((state) => {
            state.config = { ...state.config, ...newConfig }
          })
        },

        resetConfig: (): void => {
          set((state) => {
            state.config = DEFAULT_TERMINAL_CONFIG
          })
        },

        // Queries
        getTerminal: (sessionId: string): Terminal | null => {
          return get().terminals.get(sessionId) || null
        },

        getActiveTerminal: (): Terminal | null => {
          const { activeTerminalId, terminals } = get()
          return activeTerminalId ? terminals.get(activeTerminalId) || null : null
        },

        getAllTerminals: (): Terminal[] => {
          return Array.from(get().terminals.values())
        },

        getConnectionStatus: (sessionId: string): TerminalStatus => {
          return get().connections.get(sessionId) || 'disconnected'
        },

        getWebSocket: (sessionId: string): WebSocket | null => {
          return terminalWebSocket.getWebSocket(sessionId)
        },

        // State management
        setConnecting: (connecting: boolean): void => {
          set((state) => {
            state.isConnecting = connecting
          })
        },

        setError: (error: string | null): void => {
          set((state) => {
            state.error = error
          })
        },

        clearTerminals: (): void => {
          const { terminals } = get()

          // Disconnect all WebSocket connections
          terminals.forEach((_, sessionId) => {
            terminalWebSocket.disconnect(sessionId)
          })

          set((state) => {
            state.terminals.clear()
            state.connections.clear()
            state.terminalInstances.clear()
            state.activeTerminalId = null
            state.error = null
          })

          log.debug('🧹 Cleared all terminals')
        }
      }))
    )
  )
)

// Selectors for better performance
export const useTerminalById = (sessionId: string) =>
  useTerminalStore(state => state.getTerminal(sessionId))

export const useActiveTerminal = () =>
  useTerminalStore(state => state.getActiveTerminal())

export const useTerminalConfig = () =>
  useTerminalStore(state => state.config)

export const useConnectionStatus = (sessionId: string) =>
  useTerminalStore(state => state.getConnectionStatus(sessionId))

// Cleanup function for unmounting
export const cleanupTerminalStore = () => {
  useTerminalStore.getState().clearTerminals()
}