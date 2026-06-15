// 🟢 DOMAIN LAYER — external-agent repository contract. The Postgres implementation runs every
// method under the request's app.current_workspace GUC (FORCEd RLS), so all reads/writes are
// workspace-isolated.

import type { ExternalAgent, RegisterExternalAgentInput } from './types';

export interface ExternalAgentRepository {
  /** Persist a bind. The endpoint URL is SSRF-validated by the caller BEFORE this is invoked. */
  register(input: RegisterExternalAgentInput): Promise<ExternalAgent>;
  list(): Promise<ExternalAgent[]>;
  findById(id: string): Promise<ExternalAgent | null>;
  /** Revoke a bind (status → revoked, revoked_at stamped). Returns null if not in-workspace. */
  revoke(id: string): Promise<ExternalAgent | null>;
}
