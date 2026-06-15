// 🟢 DOMAIN LAYER — workspace kill-switch repository contract (G23).
//
// Pure interface + record shape. The Postgres implementation lives in
// infrastructure/repositories/PostgresKillswitchRepository.ts.

export interface KillswitchRecord {
  workspaceId: string;
  paused: boolean;
  pausedAt: Date | null;
  byPrincipalId: string | null;
  reason: string | null;
}

export interface KillswitchRepository {
  get(workspaceId: string): Promise<KillswitchRecord | null>;
  set(workspaceId: string, principalId: string, reason: string | null): Promise<KillswitchRecord | null>;
  clear(workspaceId: string): Promise<KillswitchRecord | null>;
}
