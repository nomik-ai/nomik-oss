// 🟢 DOMAIN LAYER — per-workspace encrypted credential vault contract (WS-ISO PR5).
//
// Pure interface + summary shape (key names + audit timestamps only, never the
// plaintext value). The Postgres implementation lives in
// infrastructure/repositories/PostgresVaultRepository.ts.

export interface VaultSecretSummary {
  readonly keyName: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface VaultRepository {
  setSecret(workspaceId: string, keyName: string, plaintext: string, principalId: string): Promise<VaultSecretSummary>;
  listKeys(): Promise<VaultSecretSummary[]>;
  getSecret(workspaceId: string, keyName: string): Promise<string | null>;
  deleteSecret(keyName: string): Promise<boolean>;
}
