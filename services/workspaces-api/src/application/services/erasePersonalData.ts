// 🟢 APPLICATION — GDPR right-to-erasure, the cross-module destructive core.
//
// One atomic superuser transaction that destroys a principal's PERSONAL connector
// credentials (connector_binding rows + their vault_secrets ciphertext, across every
// workspace) AND their PII-bearing notification rows (workspace.notification, across
// every workspace). Invoked by the accounts-api erase route over s2s
// (internalEraseS2sRoutes); accounts-api owns identity.principals.context_default and
// clears it LAST, after this high-value erase succeeds.
//
// Why superuser + one transaction: both tables are FORCE-RLS'd on workspace_id, so a
// cross-workspace sweep needs the BYPASSRLS bootstrap role (same rationale + pattern as
// retireWorkspaceAgents and the connector member-leave sweep). One transaction so a
// half-erase can't "succeed" — either all of a principal's personal data dies or the
// idempotent retry converges. SECURITY-FIXES.md Ticket 1.

import type { Logger } from 'winston';
import { withSuperuserClient } from '@nomik/platform';
import { PostgresConnectorRepository } from '../../modules/connectors/PostgresConnectorRepository';
import { PostgresNotificationRepository } from '../../modules/notifications';

export interface PersonalDataEraseResult {
  bindingsDeleted: number;
  vaultRowsDeleted: number;
  notificationsDeleted: number;
}

/** Destroy a principal's personal connector credentials + notification PII across every
 *  workspace, in one transaction. Throws if SUPERUSER_DATABASE_URL is unset — unlike
 *  fail-soft background jobs, a GDPR erase that silently does nothing is a compliance
 *  failure; the caller must surface the error and the user must retry. Idempotent:
 *  re-running converges to the same zero-row end state. */
export async function erasePersonalData(
  principalId: string,
  userId: string,
  logger: Logger,
): Promise<PersonalDataEraseResult> {
  const result = await withSuperuserClient(async (c) => {
    await c.query('BEGIN');
    try {
      const conn = await PostgresConnectorRepository.eraseBindingsForPrincipalWithClient(c, principalId);
      const notificationsDeleted = await PostgresNotificationRepository.deleteAllForUserWithClient(c, userId);
      await c.query('COMMIT');
      return { ...conn, notificationsDeleted };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });
  if (result === null) {
    throw new Error('erasePersonalData: SUPERUSER_DATABASE_URL unset — cannot complete GDPR erase');
  }
  logger.warn('gdpr.personal-data-erased', {
    principalId,
    userId,
    bindingsDeleted: result.bindingsDeleted,
    vaultRowsDeleted: result.vaultRowsDeleted,
    notificationsDeleted: result.notificationsDeleted,
  });
  return result;
}
