// A terminal pane for the full IDE, attached to a sandbox session for the current agent. Reuses the
// existing terminal stack (useTerminal + TerminalInstance, which self-fits via FitAddon/ResizeObserver).
// Mounted only on explicit user action (it can create a session), and only for an agent root.
import { useEffect, useRef, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import { Spinner, Icon } from '@nomik/ui'
import { useSessionStore } from '@/features/sessions/stores/sessionStore'
import { useTerminalStore } from '@/features/terminal/stores/terminalStore'
import { useTerminal } from '@/features/terminal/hooks/useTerminal'
import { TerminalInstance } from '@/features/terminal/components/TerminalInstance'

function BoundTerminal({ sessionId }: { sessionId: string }) {
  const { terminalRef, websocket, resize } = useTerminal({ sessionId })
  return (
    <div className="h-full bg-terminal-background">
      <TerminalInstance ref={terminalRef} sessionId={sessionId} websocket={websocket} onResize={resize} className="h-full" />
    </div>
  )
}

export function WorkspaceTerminal({ agentId }: { agentId: string }) {
  const createSession = useSessionStore((s) => s.createSession)
  const createTerminal = useTerminalStore((s) => s.createTerminal)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const startedRef = useRef(false)

  // Reuse an existing active session for this agent, else create one (once).
  useEffect(() => {
    startedRef.current = false
    setSessionId(null)
    setError(null)
  }, [agentId])

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    const existing = Array.from(useSessionStore.getState().sessions.values()).find(
      (s) => s.agentId === agentId && s.status === 'active',
    )
    if (existing) { setSessionId(existing.sessionId); return }
    createSession({ agentId, sandboxId: '__create_new__' })
      .then((s) => setSessionId(s.sessionId))
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to start session'))
  }, [agentId, createSession])

  useEffect(() => { if (sessionId) createTerminal(sessionId) }, [sessionId, createTerminal])

  if (error) {
    return (
      <div className="flex h-full items-center justify-center gap-2 p-3 text-xs text-muted-foreground">
        <Icon icon={TriangleAlert} /> Terminal unavailable: {error}
      </div>
    )
  }
  if (!sessionId) {
    return (
      <div className="flex h-full items-center justify-center gap-2 p-3 text-xs text-muted-foreground">
        <Spinner size="sm" /> Starting terminal for {agentId}…
      </div>
    )
  }
  return <BoundTerminal sessionId={sessionId} />
}
