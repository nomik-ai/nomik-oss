import { useState, useEffect } from 'react'
import { Plus, X, Terminal, Maximize2, Minimize2, PanelLeft } from 'lucide-react'
import { Badge, Button, EmptyState, Icon, StatusChip } from '@nomik/ui'
import { TerminalContainer } from './TerminalContainer'
import { CreateSessionDialog } from '@/features/sessions/components/CreateSessionDialog'
import { useSessionStore } from '@/features/sessions/stores/sessionStore'
import { useTerminalStore } from '@/features/terminal/stores/terminalStore'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useChannelNavigation } from '@/features/agents/hooks/useChannelNavigation'
import { cn } from '@nomik/ui'

/**
 * KISS Terminal Layout - Clean, minimal, UX-friendly
 * Focus on terminal experience, not IDE features
 */
export const TerminalLayout = () => {
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const { returnToChat } = useChannelNavigation()

  const {
    sessions,
    activeSessionId,
    setActiveSessionId,
    loadSessions,
    terminateSession,
    cleanupTerminatedSessions
  } = useSessionStore()

  const getConnectionStatus = useTerminalStore((s) => s.getConnectionStatus)

  // Load sessions on mount
  useEffect(() => {
    loadSessions()
  }, [loadSessions])

  // Get active sessions
  const activeSessions = Array.from(sessions.values()).filter(s => s.status === 'active')

  // Derive real connection status for the active session
  const rawConnStatus = activeSessionId ? getConnectionStatus(activeSessionId) : 'disconnected'
  const connChip: { status: 'ok' | 'working' | 'offline'; label: string } =
    rawConnStatus === 'connected'
      ? { status: 'ok', label: 'Connected' }
      : rawConnStatus === 'connecting'
        ? { status: 'working', label: 'Connecting…' }
        : { status: 'offline', label: 'Disconnected' }

  // Handle session creation
  const handleSessionCreated = (sessionId: string) => {
    setActiveSessionId(sessionId)
    loadSessions()
  }

  // Handle close session
  const handleCloseSession = async (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    await terminateSession(sessionId)

    // Switch to another session if this was active
    if (activeSessionId === sessionId) {
      const remaining = activeSessions.filter(s => s.sessionId !== sessionId)
      if (remaining.length > 0) {
        setActiveSessionId(remaining[0].sessionId)
      }
    }

    await loadSessions()
  }

  const footer = (
    <div className="h-6 border-t border-border flex items-center px-4 text-xs bg-muted/30">
      <div className="flex items-center gap-4">
        <StatusChip status={connChip.status} label={connChip.label} />
        <span>{activeSessions.length} active sessions</span>
      </div>

      <div className="flex-1" />

      <span className="text-muted-foreground">
        {activeSessionId ? `Session: ${activeSessionId.slice(0, 8)}` : 'No session selected'}
      </span>
    </div>
  )

  return (
    <WorkspaceShell
      subpath="terminal"
      footer={footer}
      hideSidebar={fullscreen}
      className={cn(fullscreen && 'fixed inset-0 z-modal')}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {/* View header — under the shared top bar, same pattern as files/board/approvals/workflows. */}
        <div className="shrink-0 border-b border-border-highlight-soft px-4 py-2 flex items-center gap-2">
          <Icon icon={Terminal} className="text-primary" />
          <span className="font-semibold">Terminal</span>
          <Badge variant="secondary">{activeSessions.length}</Badge>
          <div className="flex-1" />
          <Button variant="ghost" size="sm" onClick={() => setSidebarOpen(!sidebarOpen)} title="Toggle sessions list" aria-label="Toggle sessions list">
            <Icon icon={PanelLeft} />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setFullscreen(!fullscreen)} title={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}>
            {fullscreen ? <Icon icon={Minimize2} size="sm" /> : <Icon icon={Maximize2} size="sm" />}
          </Button>
          <Button variant="default" onClick={() => setCreateDialogOpen(true)} size="sm">
            <Icon icon={Plus} className="mr-1" />
            New Session
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={returnToChat}>
            <Icon icon={X} />
          </Button>
        </div>
        <div className="flex-1 flex min-h-0">
          {/* Optional Sessions list (intra-terminal navigation, NOT workspace nav) */}
          {sidebarOpen && (
            <div className="w-64 border-r bg-muted/30 p-4">
              <h3 className="font-semibold mb-4">Active Sessions</h3>
              <div className="space-y-2">
                {activeSessions.map(session => (
                  <div
                    key={session.sessionId}
                    className={cn(
                      "p-3 rounded-lg transition-colors",
                      "hover:bg-accent/50",
                      session.sessionId === activeSessionId && "bg-accent"
                    )}
                  >
                    <div className="flex items-center justify-between">
                      <button
                        type="button"
                        className="flex items-center gap-2 flex-1 text-left"
                        onClick={() => setActiveSessionId(session.sessionId)}
                        aria-label={`Switch to session ${session.sessionId.slice(0, 8)}`}
                      >
                        <Icon icon={Terminal} />
                        <span className="text-sm font-medium">
                          Session {session.sessionId.slice(0, 8)}
                        </span>
                      </button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 w-6 p-0"
                        onClick={(e) => handleCloseSession(session.sessionId, e)}
                        aria-label={`Close session ${session.sessionId.slice(0, 8)}`}
                      >
                        <Icon icon={X} size="xs" />
                      </Button>
                    </div>
                    <div className="text-xs text-muted-foreground mt-1">
                      Agent: {session.agentId}
                    </div>
                  </div>
                ))}

                {activeSessions.length === 0 && (
                  <div className="text-sm text-muted-foreground text-center py-8">
                    No active sessions
                  </div>
                )}
              </div>

              <Button
                variant="outline"
                size="sm"
                className="w-full mt-4"
                onClick={cleanupTerminatedSessions}
              >
                Cleanup Terminated
              </Button>
            </div>
          )}

          {/* Main Terminal Area */}
          <div className="flex-1 flex flex-col min-w-0">
            {/* Session Tabs */}
            {activeSessions.length > 0 && (
              <div role="tablist" aria-label="Terminal sessions" className="h-10 border-b flex items-center px-2 gap-1 bg-muted/20">
                {activeSessions.map(session => {
                  const isActive = session.sessionId === activeSessionId
                  return (
                    <div
                      key={session.sessionId}
                      role="tab"
                      aria-selected={isActive}
                      tabIndex={isActive ? 0 : -1}
                      className={cn(
                        "h-8 px-3 rounded-t-md flex items-center gap-2 transition-all",
                        "hover:bg-accent/50",
                        isActive
                          ? "bg-background border-t border-x border-border"
                          : "bg-muted/50"
                      )}
                    >
                      <button
                        type="button"
                        className="flex items-center gap-2 flex-1 text-left"
                        onClick={() => setActiveSessionId(session.sessionId)}
                        aria-label={`Switch to session ${session.sessionId.slice(0, 8)}`}
                      >
                        <Icon icon={Terminal} size="xs" />
                        <span className="text-sm">
                          {session.sessionId.slice(0, 8)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="ml-2 hover:bg-destructive-tint rounded p-0.5"
                        onClick={(e) => handleCloseSession(session.sessionId, e)}
                        aria-label={`Close session ${session.sessionId.slice(0, 8)}`}
                      >
                        <Icon icon={X} size="xs" />
                      </button>
                    </div>
                  )
                })}

                <button
                  type="button"
                  onClick={() => setCreateDialogOpen(true)}
                  aria-label="New session"
                  className="h-8 w-8 rounded-md flex items-center justify-center hover:bg-accent/50"
                >
                  <Icon icon={Plus} />
                </button>
              </div>
            )}

            {/* Terminal Content — bg-black is mode-invariant on purpose.
                xterm.js paints its own canvas with --terminal-background
                (gray-950), and the terminal palette stays dark in light
                mode per index.css convention. */}
            <div className="flex-1 relative bg-black">
              {activeSessions.length === 0 ? (
                <div className="h-full flex items-center justify-center p-8">
                  <EmptyState
                    icon={Terminal}
                    title="No active sessions"
                    description="Create a new terminal session to get started."
                    action={
                      <Button variant="default" onClick={() => setCreateDialogOpen(true)} size="lg">
                        <Icon icon={Plus} size="md" className="mr-2" />
                        Create First Session
                      </Button>
                    }
                  />
                </div>
              ) : (
                // Render ALL terminals at once - CSS handles visibility
                // This ensures terminals never unmount and content persists
                <>
                  {activeSessions.map(session => (
                    <TerminalContainer
                      key={session.sessionId}
                      sessionId={session.sessionId}
                      isActive={session.sessionId === activeSessionId}
                    />
                  ))}
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Create Session Dialog */}
      <CreateSessionDialog
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        onSessionCreated={handleSessionCreated}
      />
    </WorkspaceShell>
  )
}
