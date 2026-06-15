// 🔵 DOMAIN LAYER — SSO audit-log repository interface.
// Implementation: src/infrastructure/repositories/PostgresSsoAuditRepository.ts.

import type { ProviderKind } from '@domain/sso/SSOProvider';

export type SsoAuditKind = 'signin' | 'signup' | 'link' | 'unlink' | 'callback_error';

export interface SsoAuditRecord {
  userId: string | null;
  provider: ProviderKind | null;
  kind: SsoAuditKind;
  ipAddress: string | null;
  userAgent: string | null;
  /** Free-form JSONB detail. Must NOT contain IdP access/refresh tokens.
   *  Sanitized at the call site. */
  detail: Record<string, unknown>;
}

export interface SsoAuditRepository {
  /** Append a single audit row. Best-effort: callers SHOULD await the write
   *  but a failure must not fail the user-facing flow (the controller logs
   *  + returns success); the row is structured logging at the same time. */
  append(record: SsoAuditRecord): Promise<void>;
}
