// Remembers the last *real* chat URL per workspace, so every non-chat surface (board, approvals,
// terminal, files, workflows) — and the "Chat" surface tab — can return you to the channel you were
// actually on instead of a hardcoded #global. sessionStorage: survives surface switches + reloads,
// scoped per browser tab. Best-effort — if storage is unavailable the call sites fall back to #global.
const key = (wsId: string) => `nomik:last-chat:${wsId}`

export function rememberChatLocation(wsId: string, pathname: string): void {
  try {
    sessionStorage.setItem(key(wsId), pathname)
  } catch {
    /* storage disabled (private mode / quota) — return-to-chat just falls back to #global */
  }
}

export function recallChatLocation(wsId: string): string | null {
  try {
    return sessionStorage.getItem(key(wsId))
  } catch {
    return null
  }
}
