// 🟢 DOMAIN LAYER — Workspace repository contract.
//
// Pure interface (renamed from the banned I-prefixed IWorkspaceRepository) plus
// the row/DTO shapes. The Postgres implementation lives in
// infrastructure/repositories/PostgresWorkspaceRepository.ts.

export interface WorkspaceRow {
  id: string;
  name: string;
  description: string | null;
  type: string;
  // next-UX P1 spatial classifier: 'team' (default) | 'personal' | 'org'. See migration 199.
  kind: string;
  status: string;
  owner_id: string;
  settings: any;
  visibility: string;
  created_at: string;
  updated_at: string;
  last_accessed_at: string;
  is_archived: boolean;
  // next-UX P5 org tier (migration 212): the rollup parent, METADATA ONLY (never a
  // tenancy boundary). Null = not in an org. Only listAccessible (the roster) selects
  // it — other read queries omit it, hence optional.
  org_id?: string | null;
}

export interface WorkspaceCreateData {
  name: string;
  description?: string;
  type: string;
  // next-UX P1: omit → defaults to 'team'. Personal-ensure passes 'personal'.
  kind?: string;
  ownerId: string;
  settings?: any;
  visibility?: string;
}

export interface WorkspaceUpdateData {
  // `kind` is intentionally NOT updatable — it's set once at create, and the migration-200 partial-unique
  // index (one personal space per owner) relies on it being stable. Re-classification, if ever needed,
  // is a separate deliberate operation, not a field on the generic update path.
  name?: string;
  description?: string;
  type?: string;
  settings?: any;
  visibility?: string;
  status?: string;
}

export interface PaginationOptions {
  page: number;
  limit: number;
  search?: string;
  type?: string;
  status?: string;
  ownerId?: string;
}

export interface PaginatedWorkspaces {
  workspaces: WorkspaceRow[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

export interface CreateWorkspaceResult {
  readonly workspace: WorkspaceRow;
  /** Newly-minted NATS account JWT — the caller is responsible for pushing it
   *  into the broker's full resolver AFTER the workspace-create TX commits.
   *  Kept out of the repo so a broker outage never unwinds the workspace row. */
  readonly accountJwt: string;
}

export interface WorkspaceRepository {
  create(data: WorkspaceCreateData): Promise<CreateWorkspaceResult>;
  findById(id: string): Promise<WorkspaceRow | null>;
  /** next-UX P1 (spaces): the owner's single kind='personal' workspace, or null.
   *  Backs the idempotent personal-ensure endpoint. The migration-200 partial-unique
   *  index guarantees ≤1 personal space per owner, so this never returns more than one. */
  findPersonalByOwner(ownerId: string): Promise<WorkspaceRow | null>;
  listAccessible(options?: PaginationOptions): Promise<PaginatedWorkspaces>;
  update(id: string, data: WorkspaceUpdateData): Promise<WorkspaceRow>;
  delete(id: string): Promise<boolean>;
  updateLastAccessed(id: string): Promise<void>;
}
