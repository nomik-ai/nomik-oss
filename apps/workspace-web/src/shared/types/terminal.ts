// Terminal domain types
export interface Terminal {
  id: string
  sessionId: string
  title: string
  status: TerminalStatus
  isActive: boolean
  lastActivity: Date
  createdAt: Date
}

export type TerminalStatus =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error'
  | 'terminated'

export interface TerminalDimensions {
  cols: number
  rows: number
}

export interface TerminalMessage {
  type: 'input' | 'output' | 'resize' | 'ping' | 'error' | 'status'
  data?: unknown
  timestamp?: number
}

export interface TerminalConnection {
  sessionId: string
  websocket: WebSocket | null
  status: TerminalStatus
  reconnectAttempts: number
  lastPing: Date
}

// xterm color theme is sourced live from T5 `--terminal-*` CSS vars in
// useXterm.ts via getComputedStyle — a parallel hex theme here would drift.
export interface TerminalConfig {
  fontSize: number
  fontFamily: string
  cursorBlink: boolean
  cursorStyle: 'block' | 'underline' | 'bar'
  scrollback: number
  allowTransparency: boolean
  bellSound: boolean
  fastScrollModifier: 'alt' | 'ctrl' | 'shift'
}

export const DEFAULT_TERMINAL_CONFIG: TerminalConfig = {
  fontSize: 14,
  fontFamily: 'JetBrains Mono, Fira Code, Consolas, Monaco, monospace',
  cursorBlink: true,
  cursorStyle: 'block',
  scrollback: 10000,
  allowTransparency: false,
  bellSound: false,
  fastScrollModifier: 'alt',
}
