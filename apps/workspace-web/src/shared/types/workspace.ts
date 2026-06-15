// Matches workspaces-api Workspace shape.
export type WorkspaceType = 'standard' | 'collaborative' | 'enterprise' | 'sandbox'
export type WorkspaceVisibility = 'private' | 'internal' | 'public'

export interface Workspace {
  id: string
  name: string
  description?: string | null
  type: WorkspaceType
  // next-UX P1 (spaces) — spatial level. Returned by the workspaces-api list/by-id maps
  // (migration-199 column, NOT NULL DEFAULT 'team'). Optional here for back-compat with any
  // pre-spec cached payload; consumers default absent → 'team' via levelOf().
  kind?: 'team' | 'personal' | 'org'
  status?: string
  ownerId: string
  settings?: Record<string, any>
  visibility?: WorkspaceVisibility
  createdAt: string
  updatedAt: string
  lastAccessedAt?: string
  isArchived?: boolean
}

export interface WorkspaceListResponse {
  workspaces: Workspace[]
  pagination: {
    total: number
    page: number
    limit: number
    totalPages: number
  }
}

export interface CreateWorkspaceData {
  name: string
  description?: string
  type: WorkspaceType
  visibility?: WorkspaceVisibility
}

export interface CreateWorkspaceResponse {
  workspace: Workspace
  message: string
}

export interface WorkspaceState {
  currentWorkspace: Workspace | null
  workspaces: Workspace[]
  isLoading: boolean
  error: string | null
  fetchWorkspaces: () => Promise<void>
  createWorkspace: (data: CreateWorkspaceData) => Promise<Workspace>
  setCurrentWorkspace: (workspace: Workspace | null) => void
  reset: () => void
}

export const WORKSPACE_TYPES: WorkspaceType[] = ['standard', 'collaborative', 'enterprise', 'sandbox']
