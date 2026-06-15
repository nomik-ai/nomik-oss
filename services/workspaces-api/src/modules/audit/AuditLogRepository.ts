// 🔵 DOMAIN LAYER — audit log repository contract.
//
// The TS interface for the WS11 §4 audit log persistence. Consumers
// (AuditLogService) type their dependency as this interface;
// PostgresAuditLogRepository is the concrete implementation. Pure — no pg /
// express imports. Per SERVICE-ARCHITECTURE-CANONICAL §7.

import type { AuditEmitInput, AuditEntry, AuditListQuery } from './types';

export interface AuditLogRepository {
  insert(input: AuditEmitInput): Promise<AuditEntry>;
  list(workspaceId: string, opts?: AuditListQuery): Promise<AuditEntry[]>;
  getById(workspaceId: string, id: string): Promise<AuditEntry | null>;
}
