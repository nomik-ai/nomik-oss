/**
 * Terminal palette + font resolution.
 *
 * xterm.js consumes the theme as plain hex strings at Terminal construction
 * time — its WebGL/canvas renderer doesn't read CSS at runtime. So we resolve
 * the `--terminal-*` vars once via `getComputedStyle()` and fall back to the
 * named TERMINAL_PALETTE_FALLBACK below if a var is missing (SSR-rendered
 * iframe, theme-stylesheet load race).
 *
 * The fallback values MIRROR the live `--terminal-*` tokens in
 * `apps/workspace-web/src/index.css`. Keep both in sync — a divergence means
 * the xterm render diverges from the rest of the chrome.
 *
 * This file is the ONE place hex literals for terminal colors live; the
 * `no-hex` CI gate (P4) whitelists this file specifically. useXterm.ts
 * imports `getTerminalPalette()` so its body stays declarative.
 */

export interface TerminalPalette {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  black: string
  red: string
  green: string
  yellow: string
  blue: string
  magenta: string
  cyan: string
  white: string
  brightBlack: string
  brightRed: string
  brightGreen: string
  brightYellow: string
  brightBlue: string
  brightMagenta: string
  brightCyan: string
  brightWhite: string
}

// MIRROR of --terminal-* tokens in apps/workspace-web/src/index.css. Hex
// literals are unavoidable here — xterm requires concrete colors. Any token
// change in index.css must be reflected here too.
export const TERMINAL_PALETTE_FALLBACK: TerminalPalette = {
  background:          '#0a070d',
  foreground:          '#f2ebee',
  cursor:              '#22d3ee',   // --brand cyan — signature touch
  cursorAccent:        '#0a070d',
  selectionBackground: '#22d3ee47',
  black:               '#251b29',
  red:                 '#f43f5e',
  green:               '#34d399',
  yellow:              '#f59e0b',
  blue:                '#22d3ee',
  magenta:             '#d61f9c',
  cyan:                '#2dd4bf',
  white:               '#f2ebee',
  brightBlack:         '#251b29',
  brightRed:           '#f43f5e',
  brightGreen:         '#34d399',
  brightYellow:        '#f59e0b',
  brightBlue:          '#22d3ee',
  brightMagenta:       '#d61f9c',
  brightCyan:          '#2dd4bf',
  brightWhite:         '#f2ebee',
}

/** Resolve `--terminal-*` CSS vars off `<html>`, falling back per-key. */
export function getTerminalPalette(): TerminalPalette {
  if (typeof document === 'undefined' || typeof getComputedStyle === 'undefined') {
    return TERMINAL_PALETTE_FALLBACK
  }
  const css = getComputedStyle(document.documentElement)
  const v = (cssName: string, fallback: string): string => css.getPropertyValue(cssName).trim() || fallback

  return {
    background:          v('--terminal-background', TERMINAL_PALETTE_FALLBACK.background),
    foreground:          v('--terminal-foreground', TERMINAL_PALETTE_FALLBACK.foreground),
    cursor:              v('--terminal-cursor', TERMINAL_PALETTE_FALLBACK.cursor),
    cursorAccent:        v('--terminal-background', TERMINAL_PALETTE_FALLBACK.cursorAccent),
    selectionBackground: v('--terminal-selection', TERMINAL_PALETTE_FALLBACK.selectionBackground),
    black:               v('--terminal-black', TERMINAL_PALETTE_FALLBACK.black),
    red:                 v('--terminal-red', TERMINAL_PALETTE_FALLBACK.red),
    green:               v('--terminal-green', TERMINAL_PALETTE_FALLBACK.green),
    yellow:              v('--terminal-yellow', TERMINAL_PALETTE_FALLBACK.yellow),
    blue:                v('--terminal-blue', TERMINAL_PALETTE_FALLBACK.blue),
    magenta:             v('--terminal-magenta', TERMINAL_PALETTE_FALLBACK.magenta),
    cyan:                v('--terminal-cyan', TERMINAL_PALETTE_FALLBACK.cyan),
    white:               v('--terminal-white', TERMINAL_PALETTE_FALLBACK.white),
    brightBlack:         v('--terminal-black', TERMINAL_PALETTE_FALLBACK.brightBlack),
    brightRed:           v('--terminal-red', TERMINAL_PALETTE_FALLBACK.brightRed),
    brightGreen:         v('--terminal-green', TERMINAL_PALETTE_FALLBACK.brightGreen),
    brightYellow:        v('--terminal-yellow', TERMINAL_PALETTE_FALLBACK.brightYellow),
    brightBlue:          v('--terminal-blue', TERMINAL_PALETTE_FALLBACK.brightBlue),
    brightMagenta:       v('--terminal-magenta', TERMINAL_PALETTE_FALLBACK.brightMagenta),
    brightCyan:          v('--terminal-cyan', TERMINAL_PALETTE_FALLBACK.brightCyan),
    brightWhite:         v('--terminal-white', TERMINAL_PALETTE_FALLBACK.brightWhite),
  }
}

/** Resolve the terminal font family + size from tokens, with safe fallbacks. */
export function getTerminalFont(): { fontFamily: string; fontSize: number } {
  if (typeof document === 'undefined' || typeof getComputedStyle === 'undefined') {
    return { fontFamily: 'ui-monospace, Menlo, Monaco, Consolas, monospace', fontSize: 14 }
  }
  const css = getComputedStyle(document.documentElement)
  const fontFamily =
    (css.getPropertyValue('--font-mono').trim() || 'ui-monospace, Menlo, Monaco, Consolas, monospace')
      .replace(/['"]/g, '')
  const fontSize =
    parseInt(css.getPropertyValue('--terminal-font-size').trim() || '14px', 10) || 14
  return { fontFamily, fontSize }
}
