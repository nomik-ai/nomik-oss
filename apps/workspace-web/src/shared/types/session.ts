// Session domain types matching runtime-api backend
export interface Session {
  sessionId: string
  agentId: string
  sandboxId: string
  status: SessionStatus
  configuration: SessionConfiguration
  createdAt: string
  lastActivity: string
  connections: number
  isActive: boolean
  ptyId?: string
}

export type SessionStatus =
  | 'creating'
  | 'connecting'
  | 'active'
  | 'disconnected'
  | 'terminated'

export interface SessionConfiguration {
  shell: string
  workingDirectory: string
  environment: Record<string, string>
  dimensions: TerminalDimensions
}

export interface TerminalDimensions {
  cols: number
  rows: number
}

// Agent persona (identity / skills / org). Fully discoverable to peers.
export interface AgentPersona {
  name?: string
  role?: string
  personality?: { traits?: string[]; tone?: string }
  expertise?: string[]
  skills?: string[]
  goals?: string[]
  constraints?: string[]
  contactFor?: string
  instructions?: string
}

// API request/response types
export interface CreateSessionRequest {
  agentId: string
  name?: string
  sandboxId: string
  autonomous?: boolean
  persona?: AgentPersona
  model?: string  // ANTHROPIC_MODEL for both the CLI and the worker (cost/capability choice)
  configuration?: Partial<SessionConfiguration>
}

export interface CreateSessionResponse {
  success: boolean
  data?: {
    sessionId: string
    sandboxId: string
    status: SessionStatus
    configuration: SessionConfiguration
    createdAt: string
  }
  detail?: string
  error?: {
    code: string
    message: string
  }
}

export interface ListSessionsResponse {
  success: boolean
  data?: {
    sessions: Session[]
    totalSessions: number
    totalConnections: number
    activeSessions: number
  }
  detail?: string
  error?: {
    code: string
    message: string
  }
}

export interface SessionDetailsResponse {
  success: boolean
  data?: {
    sessionId: string
    agentId: string
    sandboxId: string
    status: SessionStatus
    configuration: SessionConfiguration
    createdAt: string
    lastActivity: string
    connections: {
      current: number
      total: number
    }
    ptyId?: string
  }
  detail?: string
  error?: {
    code: string
    message: string
  }
}

export interface TerminateSessionResponse {
  success: boolean
  data?: {
    sessionId: string
    status: SessionStatus
    terminatedAt: string
  }
  detail?: string
  error?: {
    code: string
    message: string
  }
}

export interface ResizeTerminalRequest {
  cols: number
  rows: number
}

export interface ResizeTerminalResponse {
  success: boolean
  data?: {
    sessionId: string
    dimensions: TerminalDimensions
    notifiedConnections: number
  }
  detail?: string
  error?: {
    code: string
    message: string
  }
}

// Default session configuration
export const DEFAULT_SESSION_CONFIG: SessionConfiguration = {
  shell: '/bin/bash',
  workingDirectory: '/workspace/agent/workspace',
  environment: {
    'TERM': 'xterm-256color'
  },
  dimensions: {
    cols: 120,
    rows: 30
  }
}

// Session utilities
export const isSessionActive = (status: SessionStatus): boolean => {
  return status === 'active' || status === 'connecting'
}

export const canTerminateSession = (status: SessionStatus): boolean => {
  return status !== 'terminated'
}

export const getSessionStatusColor = (status: SessionStatus): string => {
  switch (status) {
    case 'active':
      return 'text-positive'
    case 'connecting':
      return 'text-warning'
    case 'disconnected':
      return 'text-warning'
    case 'terminated':
      return 'text-negative'
    case 'creating':
      return 'text-info'
    default:
      return 'text-muted-foreground'
  }
}

export const getSessionStatusBadgeVariant = (status: SessionStatus): 'default' | 'secondary' | 'destructive' | 'outline' => {
  switch (status) {
    case 'active':
      return 'default'
    case 'connecting':
    case 'creating':
      return 'secondary'
    case 'terminated':
      return 'destructive'
    case 'disconnected':
    default:
      return 'outline'
  }
}