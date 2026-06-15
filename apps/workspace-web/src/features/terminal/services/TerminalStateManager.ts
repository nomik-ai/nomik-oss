/* eslint-disable no-control-regex -- parses ANSI escape sequences (\x1b) by design */
/**
 * Terminal State Manager - Prevents corruption and manages terminal modes
 * Implements proper state tracking for TUI applications
 */

import { log } from '@/shared/lib/logger'
import { Terminal } from '@xterm/xterm'

export interface TerminalState {
  mode: 'normal' | 'tui' | 'transitioning'
  applicationName?: string
  lastCleanState?: string
  corruptionDetected: boolean
  escapeSequenceBuffer: string[]
  dimensions: { cols: number; rows: number }
}

export class TerminalStateManager {
  private state: TerminalState = {
    mode: 'normal',
    corruptionDetected: false,
    escapeSequenceBuffer: [],
    dimensions: { cols: 120, rows: 30 }
  }

  private terminal?: Terminal
  private stateChangeCallbacks: ((state: TerminalState) => void)[] = []
  private corruptionPatterns = [
    /\x1b\[.*?m.*?\x1b\[.*?m.*?\x1b\[.*?m/g,  // Multiple overlapping color codes
    /(\x1b\[\d+;\d+H){3,}/g,                   // Multiple cursor position changes
    /(\x1b\[2J){2,}/g,                          // Multiple screen clears
    /Choose the text style.*Choose the text style/s,  // Duplicate Claude menus
  ]

  private tuiApplications = [
    'claude',
    'vim',
    'nano',
    'htop',
    'less',
    'tmux'
  ]

  constructor() {
    log.debug('🎮 Terminal State Manager initialized')
  }

  attachTerminal(terminal: Terminal) {
    this.terminal = terminal
    this.state.dimensions = {
      cols: terminal.cols,
      rows: terminal.rows
    }
  }

  /**
   * Process incoming data and detect TUI applications
   */
  processIncomingData(data: string): string {
    // Buffer escape sequences for analysis
    if (data.includes('\x1b')) {
      this.state.escapeSequenceBuffer.push(data)
      if (this.state.escapeSequenceBuffer.length > 100) {
        this.state.escapeSequenceBuffer.shift()
      }
    }

    // Detect TUI application launch
    if (this.detectTUIApplication(data)) {
      this.enterTUIMode(this.detectApplicationName(data))
      return this.cleanDataForTUI(data)
    }

    // Detect return to normal mode
    if (this.state.mode === 'tui' && this.detectTUIExit(data)) {
      this.exitTUIMode()
      return this.performFullReset()
    }

    // Check for corruption patterns
    if (this.detectCorruption(data)) {
      log.warn('🚨 Corruption detected, attempting recovery')
      this.state.corruptionDetected = true
      return this.attemptCorruptionRecovery(data)
    }

    return data
  }

  /**
   * Detect if a TUI application is starting
   */
  private detectTUIApplication(data: string): boolean {
    // Claude CLI specific detection
    if (data.includes('Choose the text style') ||
        data.includes('/theme') ||
        data.includes('Dark mode') ||
        data.includes('Light mode')) {
      return true
    }

    // Alternative screen buffer activation (common for TUIs)
    if (data.includes('\x1b[?1049h') || data.includes('\x1b[?47h')) {
      return true
    }

    // Application cursor mode
    if (data.includes('\x1b[?1h') || data.includes('\x1b[?25h')) {
      return true
    }

    return false
  }

  /**
   * Detect application name from data
   */
  private detectApplicationName(data: string): string {
    if (data.includes('Claude') || data.includes('Choose the text style')) {
      return 'claude'
    }

    for (const app of this.tuiApplications) {
      if (data.toLowerCase().includes(app)) {
        return app
      }
    }

    return 'unknown'
  }

  /**
   * Detect if TUI application is exiting
   */
  private detectTUIExit(data: string): boolean {
    // Return to main screen buffer
    if (data.includes('\x1b[?1049l') || data.includes('\x1b[?47l')) {
      return true
    }

    // Bash prompt detection
    if (data.includes('$') && !data.includes('claude') && !data.includes('CLI:')) {
      return true
    }

    return false
  }

  /**
   * Enter TUI mode with proper cleanup
   */
  private enterTUIMode(applicationName: string) {
    log.debug(`🎮 Entering TUI mode for: ${applicationName}`)

    this.state.mode = 'transitioning'
    this.state.applicationName = applicationName

    // Save current terminal state
    if (this.terminal) {
      this.state.lastCleanState = this.terminal.buffer.active.getLine(0)?.translateToString() || ''
    }

    // Clear terminal for clean TUI rendering
    setTimeout(() => {
      if (this.terminal) {
        this.terminal.reset()
        this.terminal.clear()
      }
      this.state.mode = 'tui'
      this.notifyStateChange()
    }, 50)
  }

  /**
   * Exit TUI mode and restore terminal
   */
  private exitTUIMode() {
    log.debug(`🎮 Exiting TUI mode from: ${this.state.applicationName}`)

    this.state.mode = 'transitioning'

    setTimeout(() => {
      this.state.mode = 'normal'
      this.state.applicationName = undefined
      this.state.corruptionDetected = false
      this.notifyStateChange()
    }, 100)
  }

  /**
   * Clean data for TUI applications
   */
  private cleanDataForTUI(data: string): string {
    if (this.state.applicationName === 'claude') {
      // Remove duplicate menus
      if (data.includes('Choose the text style')) {
        const firstOccurrence = data.indexOf('Choose the text style')
        const cleaned = data.substring(0, firstOccurrence + 100)
        if (cleaned !== data) {
          log.debug('🧹 Removed duplicate Claude menu')
        }
        return cleaned
      }
    }

    return data
  }

  /**
   * Detect corruption patterns
   */
  private detectCorruption(data: string): boolean {
    for (const pattern of this.corruptionPatterns) {
      if (pattern.test(data)) {
        return true
      }
    }

    // Check escape sequence buffer for rapid changes
    if (this.state.escapeSequenceBuffer.length > 10) {
      const recent = this.state.escapeSequenceBuffer.slice(-10).join('')
      const cursorMoves = (recent.match(/\x1b\[\d+;\d+H/g) || []).length
      if (cursorMoves > 20) {
        return true
      }
    }

    return false
  }

  /**
   * Attempt to recover from corruption
   */
  private attemptCorruptionRecovery(data: string): string {
    log.debug('🔧 Attempting corruption recovery')

    // Filter out duplicate escape sequences
    let cleaned = data

    // Remove duplicate screen clears
    cleaned = cleaned.replace(/(\x1b\[2J){2,}/g, '\x1b[2J')

    // Remove duplicate cursor positions
    cleaned = cleaned.replace(/(\x1b\[\d+;\d+H){2,}/g, (match) => {
      const positions = match.match(/\x1b\[\d+;\d+H/g)
      return positions ? positions[positions.length - 1] : ''
    })

    // For Claude, keep only the last menu
    if (this.state.applicationName === 'claude') {
      const menuPattern = /Choose the text style[\s\S]*?(?=Choose the text style|$)/g
      const menus = data.match(menuPattern)
      if (menus && menus.length > 1) {
        cleaned = data.replace(menuPattern, '') + menus[menus.length - 1]
      }
    }

    return cleaned
  }

  /**
   * Perform full terminal reset
   */
  private performFullReset(): string {
    log.debug('🔄 Performing full terminal reset')

    const resetSequence = [
      '\x1b[2J',     // Clear screen
      '\x1b[3J',     // Clear scrollback
      '\x1b[H',      // Home cursor
      '\x1bc',       // Full reset
      '\x1b[?1049l', // Exit alternate screen
      '\x1b[?25h',   // Show cursor
      '\x1b[0m',     // Reset colors
    ].join('')

    setTimeout(() => {
      if (this.terminal) {
        this.terminal.reset()
        this.terminal.clear()
        // Write a clean prompt
        this.terminal.write('\r\n$ ')
      }
    }, 100)

    return resetSequence
  }

  /**
   * Handle terminal resize
   */
  handleResize(cols: number, rows: number) {
    this.state.dimensions = { cols, rows }

    // If in TUI mode, we need special handling
    if (this.state.mode === 'tui') {
      log.debug(`📐 Resizing TUI application: ${cols}x${rows}`)
      // TUI applications need to be notified of resize
      // This is typically handled by the PTY layer
    }
  }

  /**
   * Register state change callback
   */
  onStateChange(callback: (state: TerminalState) => void) {
    this.stateChangeCallbacks.push(callback)
  }

  /**
   * Notify all listeners of state change
   */
  private notifyStateChange() {
    for (const callback of this.stateChangeCallbacks) {
      callback(this.state)
    }
  }

  /**
   * Get current state
   */
  getState(): TerminalState {
    return { ...this.state }
  }

  /**
   * Force recovery mode
   */
  forceRecovery() {
    log.debug('🚨 Force recovery initiated')
    this.state.mode = 'normal'
    this.state.applicationName = undefined
    this.state.corruptionDetected = false
    this.state.escapeSequenceBuffer = []
    return this.performFullReset()
  }
}