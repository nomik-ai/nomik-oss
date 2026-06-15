// 'mod+shift+k' → ['⌘', '⇧', 'K'] on macOS, ['Ctrl', '⇧', 'K'] elsewhere.
// Pulled out of ShortcutsOverlay so the formatting is testable independent
// of React rendering.
export function comboParts(combo: string, isMac = detectMac()): string[] {
  return combo.split('+').map((p) => {
    const part = p.trim().toLowerCase()
    if (part === 'mod') return isMac ? '⌘' : 'Ctrl'
    if (part === 'shift') return '⇧'
    if (part === 'alt') return isMac ? '⌥' : 'Alt'
    if (part === 'escape') return 'Esc'
    if (part === 'enter') return '↵'
    if (part === 'arrowup') return '↑'
    if (part === 'arrowdown') return '↓'
    if (part === 'arrowleft') return '←'
    if (part === 'arrowright') return '→'
    return part.length === 1 ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)
  })
}

function detectMac(): boolean {
  if (typeof navigator === 'undefined') return false
  return /mac|ipad|iphone/i.test(navigator.platform)
}
