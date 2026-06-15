// 🟢 DOMAIN LAYER — autonomy dial repository contract (D4 + D14).
//
// Pure interface + the shared posture vocabulary. The Postgres implementation
// lives in infrastructure/repositories/PostgresAutonomyRepository.ts and
// re-exports these types (plus the runtime helpers DEFAULT_AUTONOMY /
// withAutonomyDefaults) so existing value imports keep resolving.

export type AutonomyLevel = 'suggest' | 'one-click' | 'auto';
export type AutonomyClass = 'money' | 'releases' | 'outbound' | 'code' | 'data' | 'routine';
export type AutonomyPosture = Record<AutonomyClass, AutonomyLevel>;

export interface AutonomyRecord {
  workspaceId: string;
  posture: AutonomyPosture;
  updatedByPrincipalId: string | null;
  updatedAt: Date;
}

export interface AutonomyRepository {
  get(workspaceId: string): Promise<AutonomyRecord>;
  put(workspaceId: string, principalId: string, posture: AutonomyPosture): Promise<AutonomyRecord>;
}
