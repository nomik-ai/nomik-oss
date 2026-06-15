// Global state for the slide-in Workspace panel: which files are open (tabs), which is focused, and
// whether the panel is showing. A single global store (not per-route) so a file link clicked anywhere —
// a chat message, a thread, the full IDE — opens into the same panel.
import { create } from 'zustand'
import { devtools, persist, createJSONStorage } from 'zustand/middleware'
import type { FsScope } from '@/shared/lib/fs-provider'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { looksLikeDir, type WsTarget } from '@/shared/lib/workspacePath'
import type { FileTab } from '../components/FileTabs'

const tabKey = (t: WsTarget): string => `${t.scope}:${t.id ?? ''}:${t.path}`

// Which tree the explorer is rooted at — independent of the open file, so you can browse one agent's
// files while a different file is open in a tab (the VS-Code "workspace folder vs active editor" split).
export interface WorkspaceRoot { scope: FsScope; id: string | null }
const SHARED_ROOT: WorkspaceRoot = { scope: 'shared', id: null }

interface WorkspacePanelState {
  open: boolean
  root: WorkspaceRoot
  tabs: FileTab[]
  activeKey: string | null
  // Unsaved edits, keyed by tab. An entry exists ONLY while the draft differs from the saved file, so
  // `key in drafts` IS the tab's dirty flag — and drafts survive tab switches (edits aren't lost).
  drafts: Record<string, string>
  // A 1-based line the active file should scroll to (set by a search-hit click), consumed once.
  gotoLine: number | null
  // id → display alias for the scope switcher; pushed in by the agents layer (keeps workspace decoupled).
  agentLabels: Record<string, string>
  // A directory to reveal+expand in the explorer (set by clicking a folder link). Directories aren't
  // files, so they must NOT become a tab/viewer — they open the explorer instead.
  pendingReveal: { scope: FsScope; id: string | null; path: string } | null
  // True while the workspace is embedded in the main view (e.g. an agent profile's Workspace tab). The
  // floating side panel is suppressed then, so the IDE isn't shown twice.
  embedded: boolean
  openFile: (target: WsTarget) => void
  openFileAtLine: (target: WsTarget, line: number) => void
  openDir: (target: WsTarget) => void
  openWorkspace: (root?: WorkspaceRoot) => void
  setRoot: (root: WorkspaceRoot) => void
  setEmbedded: (embedded: boolean) => void
  setActive: (key: string) => void
  setDraft: (key: string, text: string) => void
  clearDraft: (key: string) => void
  clearGoto: () => void
  setAgentLabels: (labels: Record<string, string>) => void
  closeTab: (key: string) => void
  close: () => void
}

export const useWorkspacePanelStore = create<WorkspacePanelState>()(
  devtools(
    persist(
    (set) => ({
      open: false,
      root: SHARED_ROOT,
      tabs: [],
      activeKey: null,
      drafts: {},
      gotoLine: null,
      agentLabels: {},
      pendingReveal: null,
      embedded: false,

      openFile: (target) =>
        set((s) => {
          const key = tabKey(target)
          const exists = s.tabs.some((t) => t.key === key)
          const tab: FileTab = { key, scope: target.scope, id: target.id, path: target.path }
          return {
            open: true,
            activeKey: key,
            gotoLine: null, // a plain open doesn't jump to a line
            pendingReveal: null,
            tabs: exists ? s.tabs : [...s.tabs, tab],
            root: { scope: target.scope, id: target.id }, // explorer follows the opened file
          }
        }, false, 'openFile'),

      openFileAtLine: (target, line) => {
        useWorkspacePanelStore.getState().openFile(target)
        set({ gotoLine: line }, false, 'openFileAtLine')
      },

      // Open the explorer at a DIRECTORY: root at its scope, reveal+expand it. No tab/viewer (it's a dir).
      openDir: (target) =>
        set({
          open: true,
          root: { scope: target.scope, id: target.id },
          pendingReveal: { scope: target.scope, id: target.id, path: target.path },
        }, false, 'openDir'),

      // Open the panel without opening a file — optionally re-rooting the explorer (e.g. an agent's dir).
      openWorkspace: (root) => set((s) => ({ open: true, root: root ?? s.root, pendingReveal: null }), false, 'openWorkspace'),

      // Re-root the explorer WITHOUT opening the floating panel — for an embedded WorkspaceView.
      setRoot: (root) => set({ root, pendingReveal: null }, false, 'setRoot'),

      setEmbedded: (embedded) => set((s) => (s.embedded === embedded ? s : { embedded }), false, 'setEmbedded'),

      setActive: (key) => set({ activeKey: key, gotoLine: null, pendingReveal: null }, false, 'setActive'),

      clearGoto: () => set((s) => (s.gotoLine === null ? s : { gotoLine: null }), false, 'clearGoto'),

      setAgentLabels: (labels) => set({ agentLabels: labels }, false, 'setAgentLabels'),

      setDraft: (key, text) => set((s) => ({ drafts: { ...s.drafts, [key]: text } }), false, 'setDraft'),

      clearDraft: (key) =>
        set((s) => {
          if (!(key in s.drafts)) return s
          const { [key]: _, ...rest } = s.drafts
          return { drafts: rest }
        }, false, 'clearDraft'),

      closeTab: (key) =>
        set((s) => {
          const idx = s.tabs.findIndex((t) => t.key === key)
          if (idx < 0) return s
          const tabs = s.tabs.filter((t) => t.key !== key)
          let activeKey = s.activeKey
          if (activeKey === key) {
            const neighbor = tabs[idx] ?? tabs[idx - 1] ?? null
            activeKey = neighbor?.key ?? null
          }
          const { [key]: _, ...drafts } = s.drafts // drop any unsaved draft for the closed tab
          return { tabs, activeKey, drafts, open: tabs.length > 0 && s.open }
        }, false, 'closeTab'),

      close: () => set({ open: false }, false, 'close'),
    }),
    // Persist ONLY unsaved edits, so closing the tab/reloading the page doesn't lose work (parity with
    // the chat composer). Tabs/panel-open/root are session UI and intentionally not persisted.
    // Explicit `createJSONStorage(() => localStorage)` — Zustand v5 still defaults to localStorage,
    // but explicit removes the SSR-detection branch that delayed writes in some test environments.
    {
      name: STORAGE_KEYS.workspaceEditDrafts,
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({ drafts: s.drafts }),
    },
    ),
    { name: 'workspace-panel' },
  ),
)

// Stable module-level actions for non-hook callers (e.g. ChatMarkdown links / MessageRow actions inside
// a memoized row) — their identity never changes, so passing them as props won't bust React.memo.
// A clicked workspace link → open the file in a tab, OR (if it points at a folder) reveal it in the
// explorer. Directories aren't files, so opening one as a file would 404 ("not found").
export const openWorkspaceFile = (target: WsTarget): void => {
  const store = useWorkspacePanelStore.getState()
  if (looksLikeDir(target.path)) store.openDir(target)
  else store.openFile(target)
}
// The generic nav entry always opens the shared root, so there's always a way back to it from an
// agent-rooted view.
export const openWorkspacePanel = (): void => useWorkspacePanelStore.getState().openWorkspace(SHARED_ROOT)
export const openAgentWorkspace = (agentId: string): void =>
  useWorkspacePanelStore.getState().openWorkspace({ scope: 'agent', id: agentId })
// Re-root an EMBEDDED explorer at an agent (no floating panel) — used by the profile's Workspace tab.
export const setWorkspaceRoot = (scope: FsScope, id: string | null): void =>
  useWorkspacePanelStore.getState().setRoot({ scope, id })
export const setWorkspaceEmbedded = (embedded: boolean): void =>
  useWorkspacePanelStore.getState().setEmbedded(embedded)
// The agents layer pushes id→alias labels here so the explorer's scope switcher can show names, without
// the workspace feature importing the agents roster (dependency stays agents → workspace).
export const setWorkspaceAgentLabels = (labels: Record<string, string>): void =>
  useWorkspacePanelStore.getState().setAgentLabels(labels)
