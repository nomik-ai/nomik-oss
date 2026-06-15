import { useEffect } from 'react'
import { TerminalApp } from './TerminalApp'
import { TerminalLayout } from './TerminalLayout'
import { useSessionStore } from '@/features/sessions/stores/sessionStore'
import { terminalWebSocket } from '@/features/terminal/stores/terminalStore'

// Validate/clean cached sessions on entry to the terminal. Lives here (not in App) so the lazy
// /agents bundle never imports terminal state/websocket (G4 — clean route-splitting).
function useSessionCleanup() {
  const { loadSessions, clearSessions, setActiveSessionId } = useSessionStore()
  useEffect(() => {
    const run = async () => {
      terminalWebSocket.clearBlockedSessions()
      if (localStorage.getItem('activeSessionId')) localStorage.removeItem('activeSessionId')
      try {
        await loadSessions()
        setActiveSessionId(null)
      } catch {
        clearSessions()
        setActiveSessionId(null)
      }
    }
    run()
  }, [loadSessions, clearSessions, setActiveSessionId])
}

export default function TerminalRoute() {
  useSessionCleanup()
  return (
    <>
      <TerminalApp />
      <TerminalLayout />
    </>
  )
}
