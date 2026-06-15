import { describe, it, expect, beforeEach } from 'vitest'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'
import { useWorkspacePanelStore, openWorkspaceFile } from './workspacePanelStore'

const reset = () =>
  useWorkspacePanelStore.setState({
    open: false, root: { scope: 'shared', id: null }, tabs: [], activeKey: null, drafts: {}, gotoLine: null, agentLabels: {},
  })

const shared = (path: string) => ({ scope: 'shared' as const, id: null, path })

describe('workspacePanelStore', () => {
  beforeEach(reset)

  it('openFile opens the panel, adds a tab, focuses it, and roots the explorer at the file', () => {
    const s = useWorkspacePanelStore.getState()
    s.openFile(shared('projects/a.md'))
    const st = useWorkspacePanelStore.getState()
    expect(st.open).toBe(true)
    expect(st.tabs).toHaveLength(1)
    expect(st.tabs[0].path).toBe('projects/a.md')
    expect(st.activeKey).toBe(st.tabs[0].key)
    expect(st.root).toEqual({ scope: 'shared', id: null })
    expect(st.gotoLine).toBeNull()
  })

  it('opening the same file twice does not duplicate the tab', () => {
    const s = useWorkspacePanelStore.getState()
    s.openFile(shared('projects/a.md'))
    s.openFile(shared('projects/a.md'))
    expect(useWorkspacePanelStore.getState().tabs).toHaveLength(1)
  })

  it('openFileAtLine sets the goto line; a plain open clears it', () => {
    const s = useWorkspacePanelStore.getState()
    s.openFileAtLine(shared('projects/a.md'), 42)
    expect(useWorkspacePanelStore.getState().gotoLine).toBe(42)
    s.openFile(shared('projects/b.md'))
    expect(useWorkspacePanelStore.getState().gotoLine).toBeNull()
  })

  it('setDraft/clearDraft track unsaved edits by tab key (the dirty source)', () => {
    const s = useWorkspacePanelStore.getState()
    s.openFile(shared('projects/a.md'))
    const key = useWorkspacePanelStore.getState().tabs[0].key
    s.setDraft(key, 'edited')
    expect(useWorkspacePanelStore.getState().drafts[key]).toBe('edited')
    s.clearDraft(key)
    expect(key in useWorkspacePanelStore.getState().drafts).toBe(false)
  })

  it('closeTab removes the tab, drops its draft, and falls back to a neighbor', () => {
    const s = useWorkspacePanelStore.getState()
    s.openFile(shared('a.md'))
    s.openFile(shared('b.md'))
    const [tabA, tabB] = useWorkspacePanelStore.getState().tabs
    s.setDraft(tabB.key, 'wip')
    s.closeTab(tabB.key)
    const st = useWorkspacePanelStore.getState()
    expect(st.tabs.map((t) => t.path)).toEqual(['a.md'])
    expect(tabB.key in st.drafts).toBe(false)        // draft dropped with the tab
    expect(st.activeKey).toBe(tabA.key)              // active fell back to the neighbor
  })

  it('persists unsaved drafts to localStorage (survives a reload)', () => {
    const s = useWorkspacePanelStore.getState()
    s.openFile(shared('projects/a.md'))
    const key = useWorkspacePanelStore.getState().tabs[0].key
    s.setDraft(key, 'unsaved work')
    const raw = localStorage.getItem(STORAGE_KEYS.workspaceEditDrafts)
    expect(raw).toBeTruthy()
    expect(raw).toContain('unsaved work') // the draft is written to storage, so a reload restores it
  })

  it('openWorkspaceFile opens a directory in the explorer (no tab), not as a file', () => {
    openWorkspaceFile(shared('projects')) // a folder link
    const st = useWorkspacePanelStore.getState()
    expect(st.open).toBe(true)
    expect(st.tabs).toHaveLength(0) // a dir must NOT become a file tab (that would 404)
    expect(st.root).toEqual({ scope: 'shared', id: null })
    expect(st.pendingReveal).toEqual({ scope: 'shared', id: null, path: 'projects' })
  })

  it('openWorkspaceFile opens an actual file as a tab', () => {
    openWorkspaceFile(shared('projects/spec.md'))
    const st = useWorkspacePanelStore.getState()
    expect(st.tabs).toHaveLength(1)
    expect(st.tabs[0].path).toBe('projects/spec.md')
  })

  it('openWorkspace re-roots the explorer without opening a file', () => {
    const s = useWorkspacePanelStore.getState()
    s.openWorkspace({ scope: 'agent', id: 'atlas' })
    const st = useWorkspacePanelStore.getState()
    expect(st.open).toBe(true)
    expect(st.root).toEqual({ scope: 'agent', id: 'atlas' })
    expect(st.tabs).toHaveLength(0)
  })
})
