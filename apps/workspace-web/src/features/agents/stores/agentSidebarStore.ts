// Cross-component dialog state for the channel sidebar. Both the sidebar
// itself (the "+" button, the inline recreate icons) and components outside
// the sidebar (e.g. AgentDashboard's recreate button on a profile view)
// need to open the same dialogs. A tiny Zustand store keeps that wiring out
// of prop-drill territory now that the sidebar is mounted on every surface,
// not just chat.
import { create } from 'zustand'

interface AgentSidebarState {
  /** Create-group dialog open. Triggered by the sidebar's "+" affordance. */
  createOpen: boolean
  /** Agent id to recreate (renders RecreateAgentDialog when non-null).
   *  Triggered by sidebar row hover-icons or AgentDashboard's button. */
  recreateTarget: string | null

  openCreate: () => void
  closeCreate: () => void
  openRecreate: (agentId: string) => void
  closeRecreate: () => void
}

export const useAgentSidebarStore = create<AgentSidebarState>((set) => ({
  createOpen: false,
  recreateTarget: null,
  openCreate: () => set({ createOpen: true }),
  closeCreate: () => set({ createOpen: false }),
  openRecreate: (agentId) => set({ recreateTarget: agentId }),
  closeRecreate: () => set({ recreateTarget: null }),
}))
