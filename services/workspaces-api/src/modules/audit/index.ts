// 🟢 MODULE INDEX - WS11 §4 audit module public surface.

export { AuditLogService } from './AuditLogService';
export { AuditController } from './AuditController';
export { PostgresAuditLogRepository } from './PostgresAuditLogRepository';
export { createAuditRoutes } from './auditRoutes';
export { AUDIT_PRIMITIVES } from './types';
export type {
  AuditEmitInput,
  AuditEntry,
  AuditListQuery,
  AuditOutcome,
  AuditPrimitive,
} from './types';
