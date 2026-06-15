import { createContext, useContext, type ReactNode } from 'react'
import { useBoard, type BoardState } from './useBoard'

// One workspace-wide board subscription, mounted at WorkspaceLayout. Every surface's top-bar
// Board/Approvals nav reads its pending count from this single source — so the badge stays live on
// every surface (Files, Workflows, …) without each one opening its own board websocket. The chat
// board view + operator-notification toasts read the same instance (no duplicate subscription).
const BoardContext = createContext<BoardState | null>(null)

// `enabled` (default true) gates the board fetch + events WS. Off-workspace shells
// (AccountLayout: account / organization pages) still mount the provider so the
// rail's approvals context resolves, but pass enabled={false} — there's no active
// workspace board to read there, and fetching one 403s/500s noisily (see useBoard).
export function BoardProvider({ children, enabled = true }: { children: ReactNode; enabled?: boolean }) {
  const board = useBoard(enabled)
  return <BoardContext.Provider value={board}>{children}</BoardContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components -- Provider + hook is the canonical React Context pattern; splitting is artificial
export function useSharedBoard(): BoardState {
  const ctx = useContext(BoardContext)
  if (!ctx) throw new Error('useSharedBoard must be used within <BoardProvider> (mounted at WorkspaceLayout)')
  return ctx
}
