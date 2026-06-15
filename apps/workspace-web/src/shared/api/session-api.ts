import { log } from '@/shared/lib/logger'
import { withAuth } from '@/shared/api/auth-headers'
import type {
  CreateSessionRequest,
  CreateSessionResponse,
  ListSessionsResponse,
  SessionDetailsResponse,
  TerminateSessionResponse,
  ResizeTerminalRequest,
  ResizeTerminalResponse,
  Session
} from '@/shared/types/session'

class SessionApiClient {
  private baseUrl: string

  constructor() {
    // Use relative path to leverage Vite proxy in development
    // In production, this should be set to the actual API base URL
    this.baseUrl = import.meta.env.VITE_API_BASE_URL || ''
  }

  /**
   * Create a new terminal session
   */
  async createSession(request: CreateSessionRequest): Promise<CreateSessionResponse> {
    try {
      const response = await fetch(`${this.baseUrl}/api/sandbox/sessions`, {
        method: 'POST',
        headers: withAuth({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify(request),
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data?.detail || data.error?.message || `HTTP ${response.status}: ${response.statusText}`)
      }

      return data
    } catch (error) {
      log.error('Failed to create session:', error)
      throw error
    }
  }

  /**
   * Get all terminal sessions
   */
  async listSessions(activeOnly: boolean = false): Promise<Session[]> {
    try {
      const url = activeOnly
        ? `${this.baseUrl}/api/sandbox/sessions?status=active`
        : `${this.baseUrl}/api/sandbox/sessions`

      const response = await fetch(url, { headers: withAuth() })

      const data: ListSessionsResponse = await response.json()

      if (!response.ok) {
        throw new Error(data?.detail || data.error?.message || `HTTP ${response.status}: ${response.statusText}`)
      }

      const items = (data.data?.sessions ?? []) as Array<Session & { id?: string }>
      return items.map((session) => ({
        ...session,
        sessionId: session.id ?? session.sessionId,
        connections: 0,  // Default value
        ptyId: session.ptyId || undefined
      }))
    } catch (error) {
      log.error('Failed to list sessions:', error)
      throw error
    }
  }

  /**
   * Get session details by ID
   */
  async getSession(sessionId: string): Promise<Session | null> {
    try {
      const response = await fetch(`${this.baseUrl}/api/sandbox/sessions/${sessionId}`, { headers: withAuth() })

      const data: SessionDetailsResponse = await response.json()

      if (!response.ok) {
        if (response.status === 404) {
          return null
        }
        throw new Error(data?.detail || data.error?.message || `HTTP ${response.status}: ${response.statusText}`)
      }

      // Transform API response to Session interface
      if (data.data) {
        return {
          sessionId: data.data.sessionId,
          agentId: data.data.agentId,
          sandboxId: data.data.sandboxId,
          status: data.data.status,
          configuration: data.data.configuration,
          createdAt: data.data.createdAt,
          lastActivity: data.data.lastActivity,
          connections: data.data.connections?.current || 0,
          isActive: data.data.status === 'active',
          ptyId: data.data.ptyId
        }
      }

      return null
    } catch (error) {
      log.error('Failed to get session:', error)
      throw error
    }
  }

  /**
   * Terminate a terminal session
   */
  async terminateSession(sessionId: string): Promise<TerminateSessionResponse> {
    try {
      const response = await fetch(`${this.baseUrl}/api/sandbox/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: withAuth(),
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data?.detail || data.error?.message || `HTTP ${response.status}: ${response.statusText}`)
      }

      return data
    } catch (error) {
      log.error('Failed to terminate session:', error)
      throw error
    }
  }

  /**
   * Resize terminal session
   */
  async resizeTerminal(sessionId: string, request: ResizeTerminalRequest): Promise<ResizeTerminalResponse> {
    try {
      const response = await fetch(`${this.baseUrl}/api/sandbox/sessions/${sessionId}/resize`, {
        method: 'POST',
        headers: withAuth({
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify(request),
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data?.detail || data.error?.message || `HTTP ${response.status}: ${response.statusText}`)
      }

      return data
    } catch (error) {
      log.error('Failed to resize terminal:', error)
      throw error
    }
  }


  /**
   * Health check for the sandbox service
   */
  async healthCheck(): Promise<{ status: string; service: string }> {
    try {
      const response = await fetch(`${this.baseUrl}/health`)
      const data = await response.json()

      if (!response.ok) {
        throw new Error(`Health check failed: HTTP ${response.status}`)
      }

      return {
        status: data.status,
        service: data.service
      }
    } catch (error) {
      log.error('Health check failed:', error)
      throw error
    }
  }

  /**
   * Get session statistics
   */
  async getSessionStats(): Promise<{
    totalActiveSessions: number
    totalConnections: number
    averageConnectionsPerSession: number
    uniqueAgents: number
    uniqueSandboxes: number
  }> {
    try {
      const response = await fetch(`${this.baseUrl}/api/sandbox/sessions/stats`, { headers: withAuth() })
      const data = await response.json()

      if (!response.ok) {
        throw new Error(data?.detail || data.error?.message || `HTTP ${response.status}: ${response.statusText}`)
      }

      return data.data.summary
    } catch (error) {
      log.error('Failed to get session stats:', error)
      throw error
    }
  }

  /**
   * Clean up terminated sessions from database
   */
  async cleanupTerminatedSessions(): Promise<{ cleaned: number; message: string }> {
    try {
      const response = await fetch(`${this.baseUrl}/api/sandbox/sessions/cleanup`, {
        method: 'POST',
        headers: withAuth({
          'Content-Type': 'application/json',
        }),
      })

      const data = await response.json()

      if (!response.ok) {
        throw new Error(data?.detail || data.error?.message || `HTTP ${response.status}: ${response.statusText}`)
      }

      return {
        cleaned: data.data?.cleaned || 0,
        message: data.data?.message || 'Cleanup completed'
      }
    } catch (error) {
      log.error('Failed to cleanup terminated sessions:', error)
      throw error
    }
  }

  /**
   * Terminate all sessions (cleanup utility)
   */
  async terminateAllSessions(): Promise<{ terminated: number; message: string }> {
    try {
      const sessions = await this.listSessions()
      let terminated = 0

      for (const session of sessions) {
        if (session.status !== 'terminated') {
          try {
            await this.terminateSession(session.sessionId)
            terminated++
            log.debug(`✅ Terminated session: ${session.sessionId}`)
          } catch (error) {
            log.warn(`⚠️ Failed to terminate session ${session.sessionId}:`, error)
          }
        }
      }

      return {
        terminated,
        message: `Terminated ${terminated} sessions`
      }
    } catch (error) {
      log.error('Failed to terminate all sessions:', error)
      throw error
    }
  }
}

// Export singleton instance
export const sessionApi = new SessionApiClient()