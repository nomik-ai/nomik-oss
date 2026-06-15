// 🟢 DOMAIN LAYER — model-of-you store contract (WS7 §2.6 — D44/D46/D47).
//
// Pure interface + the versioned row shape. The Postgres implementation lives in
// infrastructure/repositories/PostgresMemberContextModelRepository.ts (reads/writes
// workspace.member_context_model under FORCEd workspace RLS).

export interface MemberContextModelRow {
  id: string;
  workspace_id: string;
  principal_id: string;
  version: number;
  model: Record<string, unknown>;
  reason: string;
  author: string;
  created_at: string;
}

export interface MemberContextModelRepository {
  getCurrent(workspaceId: string, principalId: string): Promise<MemberContextModelRow | null>;
  listVersions(workspaceId: string, principalId: string, limit?: number): Promise<MemberContextModelRow[]>;
  append(args: {
    workspaceId: string;
    principalId: string;
    model: Record<string, unknown>;
    reason: string;
    author?: string;
  }): Promise<MemberContextModelRow>;
}
