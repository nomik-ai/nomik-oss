// 🟢 APPLICATION — GDPR right-to-erasure orchestration.
//
// Before SECURITY-FIXES Ticket 1, "Erase my account" only nulled context_default —
// vaulted OAuth tokens + PII notifications survived. This use-case makes erase actually
// erase. Order is load-bearing:
//   1. resolve the caller's principal id (lazily mint if needed).
//   2. call workspaces-api over s2s to destroy — in one superuser transaction — the
//      principal's personal connector bindings + vault ciphertext + notification PII,
//      across every workspace. The HIGH-VALUE erase (credentials + PII).
//   3. THEN clear context_default (the low-value "how I want to be served" pref).
// If step 2 fails we THROW before clearing context_default — the user retries, the whole
// operation is idempotent, and nothing reports a false "erased". The credential/PII erase
// lives in workspaces-api because that service owns the connector + notification tables.

import type { Logger } from 'winston';
import type { S2sFetch } from '@nomik/platform';
import { PostgresPrincipalRepository } from '@infrastructure/repositories/PostgresPrincipalRepository';

export interface PersonalEraseResult {
  cleared: boolean;
  bindingsDeleted: number;
  vaultRowsDeleted: number;
  notificationsDeleted: number;
}

export class ErasePersonalDataUseCase {
  constructor(
    private readonly principals: PostgresPrincipalRepository,
    private readonly s2sFetch: S2sFetch,
    private readonly workspacesApiUrl: string,
    private readonly logger: Logger,
  ) {}

  async execute(userId: string): Promise<PersonalEraseResult> {
    const principalId = await this.principals.ensurePrincipalId(userId);

    const base = this.workspacesApiUrl.replace(/\/+$/, '');
    const res = await this.s2sFetch(
      `${base}/v1/internal/_s2s/principals/${principalId}/erase-personal-data`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`workspaces-api personal-data erase failed: ${res.status} ${detail.slice(0, 200)}`);
    }
    const payload = (await res.json()) as {
      data?: { bindingsDeleted?: number; vaultRowsDeleted?: number; notificationsDeleted?: number };
    };
    const remote = payload.data ?? {};

    // Low-value pref cleared LAST — only after the high-value erase succeeded.
    const local = await this.principals.erasePersonal(userId);

    this.logger.warn('gdpr.personal-erase complete', {
      userId,
      principalId,
      bindingsDeleted: remote.bindingsDeleted ?? 0,
      vaultRowsDeleted: remote.vaultRowsDeleted ?? 0,
      notificationsDeleted: remote.notificationsDeleted ?? 0,
    });
    return {
      cleared: local.cleared,
      bindingsDeleted: remote.bindingsDeleted ?? 0,
      vaultRowsDeleted: remote.vaultRowsDeleted ?? 0,
      notificationsDeleted: remote.notificationsDeleted ?? 0,
    };
  }
}
