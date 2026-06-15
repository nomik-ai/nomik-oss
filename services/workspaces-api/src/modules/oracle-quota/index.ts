// ORACLE-UNIFICATION P1 (2026-06-03) — oracle_quota module public surface (renamed from
// modules/warden-quota/). The DB table renamed `workspace.warden_quota` → `workspace.oracle_quota`
// in migration 182 (operator final pass — overrides the original D-ORC-11 "stays unchanged"
// decision). Operator HTTP route renamed to /v1/workspaces/:id/oracle-quota per operator §10 Q7.
//
// Construct one PostgresOracleQuotaRepository per process; wire its routes via
// createOracleQuotaRoutes. The operator quota route is the only PROD consumer
// today; the repo's write methods (incrementTokens / markWarningSent / updateCaps
// / resetPeriod) are the contract proven by the oracle-quota acceptance test —
// their prod callers (cost subscriber / plan-tier-sync / reset cron) aren't wired yet.
//
// Per the WS2 module-first pattern (see modules/notifications/ as the gold standard).

export { PostgresOracleQuotaRepository } from './PostgresOracleQuotaRepository';
export type { OracleQuotaRepository } from './OracleQuotaRepository';
export { OracleQuotaController } from './OracleQuotaController';
export { createOracleQuotaRoutes } from './oracleQuotaRoutes';
export type { OracleQuotaRow, OracleQuotaResponse, OracleQuotaStatus } from './types';
export { computeStatus } from './types';
