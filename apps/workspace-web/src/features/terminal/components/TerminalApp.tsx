import { log } from '@/shared/lib/logger'
import { useEffect } from 'react'
import { useTerminalStore } from '../stores/terminalStore'
import { useSessionStore } from '../../sessions/stores/sessionStore'
import { runtimeConfig } from '../../../lib/runtimeConfig'

/**
 * Terminal application component - manages terminal lifecycle without layout
 */
export const TerminalApp = () => {

  // Stores
  const {
    createTerminal,
    setActiveTerminal,
    getAllTerminals,
    clearTerminals
  } = useTerminalStore()

  const {
    loadSessions,
    sessions: sessionMap,
    activeSessionId,
    setActiveSessionId,
    terminateSession
  } = useSessionStore()

  // Convert session map to array and filter active sessions
  const sessions = Array.from(sessionMap.values()).filter(s => s.status === 'active')


  // Load sessions on mount
  useEffect(() => {
    loadSessions().catch(error => {
      log.error('Failed to load sessions:', error)
    })

    return () => {
      clearTerminals()
    }
  }, [loadSessions, clearTerminals])

  // Cleanup sessions on tab/window close or when page becomes hidden
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        // Page is being hidden (tab closed, minimized, or switched away)
        const activeSessions = Array.from(sessionMap.values()).filter(s => s.status === 'active')

        if (activeSessions.length > 0) {
          log.debug(`🧹 Page hidden - terminating ${activeSessions.length} sessions`)

          // Use sendBeacon for reliable cleanup
          activeSessions.forEach(session => {
            // Fire and forget - browsers ensure these requests complete. Target the
            // runtime-api origin (prod) — window.location.origin is the SPA host, which
            // has no /api/sandbox upstream. Falls back to the page origin in dev.
            const apiOrigin =
              runtimeConfig.runtimeApiUrl || import.meta.env.VITE_API_BASE_URL || window.location.origin
            const url = `${apiOrigin}/api/sandbox/sessions/${session.sessionId}`

            // Send DELETE request via beacon for reliable cleanup
            if (navigator.sendBeacon) {
              // For browsers that support sendBeacon, send a DELETE signal
              navigator.sendBeacon(url + '?method=DELETE')
            } else {
              // Fallback for older browsers
              terminateSession(session.sessionId).catch(log.warn)
            }
          })
        }
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [sessionMap, terminateSession])

  // Create terminals for loaded sessions
  useEffect(() => {
    sessions.forEach(session => {
      const existingTerminal = getAllTerminals().find(t => t.sessionId === session.sessionId)
      if (!existingTerminal) {
        createTerminal(session.sessionId, `Terminal ${session.sessionId.slice(0, 8)}`)
      }
    })

    // Set active session if none selected
    if (!activeSessionId && sessions.length > 0) {
      setActiveSessionId(sessions[0].sessionId)
      setActiveTerminal(sessions[0].sessionId)
    }
  }, [sessions, activeSessionId, createTerminal, setActiveTerminal, getAllTerminals, setActiveSessionId])

  // Watch for removed active sessions
  useEffect(() => {
    if (activeSessionId && !sessions.some(s => s.sessionId === activeSessionId)) {
      // Switch to another session if available
      if (sessions.length > 0) {
        setActiveSessionId(sessions[0].sessionId)
        setActiveTerminal(sessions[0].sessionId)
      } else {
        setActiveSessionId(null)
      }
    }
  }, [activeSessionId, sessions, setActiveTerminal, setActiveSessionId])

  return null // Component now only manages state, no UI
}

export default TerminalApp