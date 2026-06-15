import { log } from '@/shared/lib/logger'
import { create } from 'zustand'
import { devtools, subscribeWithSelector } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'
import type { Session, CreateSessionRequest, SessionStatus } from '@/shared/types/session'
import { sessionApi } from '@/shared/api/session-api'

interface SessionState {
  sessions: Map<string, Session>
  activeSessions: Set<string>
  activeSessionId: string | null
  loading: boolean
  error: string | null
  lastUpdated: Date | null
}

interface SessionActions {
  // Active session management
  setActiveSessionId: (sessionId: string | null) => void

  // Session CRUD operations
  createSession: (request: CreateSessionRequest) => Promise<Session>
  loadSessions: () => Promise<void>
  getSession: (sessionId: string) => Promise<Session | null>
  terminateSession: (sessionId: string) => Promise<void>
  removeSession: (sessionId: string) => void

  // Session management
  updateSessionStatus: (sessionId: string, status: SessionStatus) => void
  updateSessionActivity: (sessionId: string) => void
  incrementConnections: (sessionId: string) => void
  decrementConnections: (sessionId: string) => void

  // Session queries
  getSessionById: (sessionId: string) => Session | null
  getActiveSessionIds: () => string[]
  getSessionsByStatus: (status: SessionStatus) => Session[]
  getSessionCount: () => number

  // State management
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void
  clearSessions: () => void
  refreshSessions: () => Promise<void>
  cleanupTerminatedSessions: () => Promise<{ cleaned: number; message: string }>
  terminateAllSessions: () => Promise<{ terminated: number; message: string }>
}

type SessionStore = SessionState & SessionActions

export const useSessionStore = create<SessionStore>()(
  devtools(
    subscribeWithSelector(
      immer((set, get) => ({
        // Initial state
        sessions: new Map(),
        activeSessions: new Set(),
        activeSessionId: null,
        loading: false,
        error: null,
        lastUpdated: null,

        // Active session management
        setActiveSessionId: (sessionId: string | null) => {
          set((state) => {
            state.activeSessionId = sessionId
          })
        },

        // Session CRUD operations
        createSession: async (request: CreateSessionRequest): Promise<Session> => {
          set((state) => {
            state.loading = true
            state.error = null
          })

          try {
            log.debug('🚀 Creating new session:', request)

            // Let backend handle sandbox creation - don't send sandboxId if not provided
            const sessionRequest = { ...request }

            // Remove sandboxId if it's a special value - let backend auto-create
            if (sessionRequest.sandboxId === '__auto_assign__' ||
                sessionRequest.sandboxId === '__create_new__' ||
                !sessionRequest.sandboxId) {
              delete (sessionRequest as { sandboxId?: string }).sandboxId
              log.debug('🎲 Backend will auto-create AI runtime sandbox for agent:', request.agentId)
            }

            // Create session - backend handles sandbox creation
            const response = await sessionApi.createSession(sessionRequest)

            if (!response.success || !response.data) {
              throw new Error(response.detail || response.error?.message || 'Failed to create session')
            }

            // Create session object with backend-provided sandboxId
            const session: Session = {
              sessionId: response.data.sessionId,
              agentId: request.agentId,
              sandboxId: response.data.sandboxId, // Use the sandboxId returned by backend
              status: response.data.status,
              configuration: response.data.configuration,
              createdAt: response.data.createdAt,
              lastActivity: response.data.createdAt,
              connections: 0,
              isActive: response.data.status === 'active'
            }

            set((state) => {
              state.sessions.set(session.sessionId, session)
              if (session.isActive) {
                state.activeSessions.add(session.sessionId)
              }
              state.loading = false
              state.lastUpdated = new Date()
            })

            log.debug('✅ Session created successfully:', session.sessionId)
            return session

          } catch (error) {
            log.error('❌ Failed to create session:', error)

            set((state) => {
              state.loading = false
              state.error = error instanceof Error ? error.message : 'Failed to create session'
            })

            throw error
          }
        },

        loadSessions: async (): Promise<void> => {
          set((state) => {
            state.loading = true
            state.error = null
          })

          try {
            log.debug('📂 Loading sessions from API...')

            const sessions = await sessionApi.listSessions(true) // Load only active sessions

            set((state) => {
              state.sessions.clear()
              state.activeSessions.clear()

              sessions.forEach(session => {
                state.sessions.set(session.sessionId, session)
                if (session.isActive) {
                  state.activeSessions.add(session.sessionId)
                }
              })

              state.loading = false
              state.lastUpdated = new Date()
            })

            log.debug(`✅ Loaded ${sessions.length} sessions`)

          } catch (error) {
            log.error('❌ Failed to load sessions:', error)

            set((state) => {
              state.loading = false
              state.error = error instanceof Error ? error.message : 'Failed to load sessions'
            })
          }
        },

        getSession: async (sessionId: string): Promise<Session | null> => {
          try {
            log.debug(`🔍 Fetching session details: ${sessionId}`)

            const session = await sessionApi.getSession(sessionId)

            if (session) {
              set((state) => {
                state.sessions.set(session.sessionId, session)
                if (session.isActive) {
                  state.activeSessions.add(session.sessionId)
                } else {
                  state.activeSessions.delete(session.sessionId)
                }
                state.lastUpdated = new Date()
              })
            }

            return session

          } catch (error) {
            log.error(`❌ Failed to get session ${sessionId}:`, error)
            return null
          }
        },

        terminateSession: async (sessionId: string): Promise<void> => {
          try {
            log.debug(`🛑 Terminating session: ${sessionId}`)

            await sessionApi.terminateSession(sessionId)

            set((state) => {
              const session = state.sessions.get(sessionId)
              if (session) {
                session.status = 'terminated'
                session.isActive = false
                session.lastActivity = new Date().toISOString()
              }
              state.activeSessions.delete(sessionId)
              state.lastUpdated = new Date()
            })

            log.debug(`✅ Session terminated: ${sessionId}`)

          } catch (error) {
            log.error(`❌ Failed to terminate session ${sessionId}:`, error)
            throw error
          }
        },

        removeSession: (sessionId: string): void => {
          set((state) => {
            state.sessions.delete(sessionId)
            state.activeSessions.delete(sessionId)
            state.lastUpdated = new Date()
          })
          log.debug(`🗑️ Session removed from store: ${sessionId}`)
        },

        // Session management
        updateSessionStatus: (sessionId: string, status: SessionStatus): void => {
          set((state) => {
            const session = state.sessions.get(sessionId)
            if (session) {
              session.status = status
              session.isActive = status === 'active'
              session.lastActivity = new Date().toISOString()

              if (status === 'active') {
                state.activeSessions.add(sessionId)
              } else {
                state.activeSessions.delete(sessionId)
              }
            }
          })
        },

        updateSessionActivity: (sessionId: string): void => {
          set((state) => {
            const session = state.sessions.get(sessionId)
            if (session) {
              session.lastActivity = new Date().toISOString()
            }
          })
        },

        incrementConnections: (sessionId: string): void => {
          set((state) => {
            const session = state.sessions.get(sessionId)
            if (session) {
              session.connections = Math.max(0, session.connections + 1)
            }
          })
        },

        decrementConnections: (sessionId: string): void => {
          set((state) => {
            const session = state.sessions.get(sessionId)
            if (session) {
              session.connections = Math.max(0, session.connections - 1)
            }
          })
        },

        // Session queries
        getSessionById: (sessionId: string): Session | null => {
          return get().sessions.get(sessionId) || null
        },

        getActiveSessionIds: (): string[] => {
          return Array.from(get().activeSessions)
        },

        getSessionsByStatus: (status: SessionStatus): Session[] => {
          return Array.from(get().sessions.values()).filter(
            session => session.status === status
          )
        },

        getSessionCount: (): number => {
          return get().sessions.size
        },

        // State management
        setLoading: (loading: boolean): void => {
          set((state) => {
            state.loading = loading
          })
        },

        setError: (error: string | null): void => {
          set((state) => {
            state.error = error
          })
        },

        clearSessions: (): void => {
          set((state) => {
            state.sessions.clear()
            state.activeSessions.clear()
            state.error = null
            state.lastUpdated = null
          })
        },

        refreshSessions: async (): Promise<void> => {
          await get().loadSessions()
        },

        cleanupTerminatedSessions: async (): Promise<{ cleaned: number; message: string }> => {
          try {
            log.debug('🧹 Cleaning up terminated sessions from database...')

            const result = await sessionApi.cleanupTerminatedSessions()

            // Refresh sessions after cleanup
            await get().loadSessions()

            log.debug(`✅ Cleanup completed: ${result.message}`)
            return result

          } catch (error) {
            log.error('❌ Failed to cleanup terminated sessions:', error)

            set((state) => {
              state.error = error instanceof Error ? error.message : 'Failed to cleanup terminated sessions'
            })

            throw error
          }
        },

        terminateAllSessions: async (): Promise<{ terminated: number; message: string }> => {
          try {
            log.debug('🛑 Terminating all active sessions...')

            const result = await sessionApi.terminateAllSessions()

            // Refresh sessions after termination
            await get().loadSessions()

            log.debug(`✅ Termination completed: ${result.message}`)
            return result

          } catch (error) {
            log.error('❌ Failed to terminate all sessions:', error)

            set((state) => {
              state.error = error instanceof Error ? error.message : 'Failed to terminate all sessions'
            })

            throw error
          }
        }
      }))
    )
  )
)

// Selectors for better performance
export const useSessionById = (sessionId: string) =>
  useSessionStore(state => state.getSessionById(sessionId))

export const useActiveSessions = () =>
  useSessionStore(state =>
    state.getActiveSessionIds().map(id => state.sessions.get(id)).filter(Boolean) as Session[]
  )

export const useSessionsByStatus = (status: SessionStatus) =>
  useSessionStore(state => state.getSessionsByStatus(status))

// Subscribe to session changes for external components
export const subscribeToSessionChanges = (callback: (sessions: Session[]) => void) => {
  return useSessionStore.subscribe(
    (state) => Array.from(state.sessions.values()),
    callback,
    { equalityFn: (a, b) => a.length === b.length && a.every((session, i) => session.sessionId === b[i]?.sessionId) }
  )
}