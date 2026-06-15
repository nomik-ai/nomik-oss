// 🟡 INFRASTRUCTURE LAYER - per-workspace encrypted credential vault (WS-ISO PR5).
//
// All reads/writes run under the request's workspace RLS context (workspaceContext);
// workspace_id is taken from the GUC at INSERT so the FORCE WITH CHECK is automatically
// met. Ciphertext is AAD-bound to the workspaceId, so even a hypothetical row copy
// across tenants can't decrypt. The repo encrypts/decrypts in-process — plaintext never
// leaves the host VM.

import { Database, QueryResult, encryptSecret, decryptSecret } from '@nomik/platform';
import type { Logger } from 'winston';
import type { VaultSecretSummary, VaultRepository } from '../../domain/repositories/VaultRepository';

export type { VaultSecretSummary, VaultRepository } from '../../domain/repositories/VaultRepository';

export class PostgresVaultRepository implements VaultRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  // Encrypt + upsert. Returns the summary (never the plaintext).
  async setSecret(
    workspaceId: string,
    keyName: string,
    plaintext: string,
    principalId: string
  ): Promise<VaultSecretSummary> {
    const ciphertext = encryptSecret(plaintext, workspaceId);
    const result: QueryResult<{ key_name: string; created_at: Date; updated_at: Date }> =
      await this.db.query(
        `INSERT INTO workspace.vault_secrets
           (workspace_id, key_name, ciphertext, created_by_principal_id, updated_by_principal_id)
         VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3, $3)
         ON CONFLICT (workspace_id, key_name) DO UPDATE
           SET ciphertext = EXCLUDED.ciphertext,
               updated_at = now(),
               updated_by_principal_id = EXCLUDED.updated_by_principal_id
         RETURNING key_name, created_at, updated_at`,
        [keyName, ciphertext, principalId]
      );
    const row = result.rows[0];
    this.logger.info('Vault secret set', { workspaceId, keyName, principalId });
    return { keyName: row.key_name, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  // Key names only — never the value. For audit/UX listing.
  async listKeys(): Promise<VaultSecretSummary[]> {
    const result: QueryResult<{ key_name: string; created_at: Date; updated_at: Date }> =
      await this.db.query(
        `SELECT key_name, created_at, updated_at FROM workspace.vault_secrets ORDER BY key_name`
      );
    return result.rows.map((r) => ({
      keyName: r.key_name,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  // Decrypt + return plaintext. Internal use only (NEVER returned via HTTP routes);
  // called by services that need the actual credential (e.g. a model router).
  async getSecret(workspaceId: string, keyName: string): Promise<string | null> {
    const result: QueryResult<{ ciphertext: string }> = await this.db.query(
      `SELECT ciphertext FROM workspace.vault_secrets WHERE key_name = $1`,
      [keyName]
    );
    const row = result.rows[0];
    if (!row) return null;
    return decryptSecret(row.ciphertext, workspaceId);
  }

  async deleteSecret(keyName: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM workspace.vault_secrets WHERE key_name = $1`,
      [keyName]
    );
    return result.rowCount > 0;
  }
}
