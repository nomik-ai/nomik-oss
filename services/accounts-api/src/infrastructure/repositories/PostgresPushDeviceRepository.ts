// 🟡 INFRASTRUCTURE — Postgres-backed push-device registry (auth.push_device).
//
// No RLS here: the table is identity-scoped (keyed by user_id directly, not a
// workspace GUC), and every method already filters by the authenticated user_id
// the caller passes in. The s2s delivery path is the only caller that reads across
// the whole table for one user — it's pinned to workspaces-api at the route.

import type { Logger } from 'winston';
import { Database } from '@nomik/platform';
import type { PushDevice, RegisterPushDeviceInput } from '@domain/entities/PushDevice';
import type { PushDeviceRepository } from '@domain/repositories/PushDeviceRepository';

interface DeviceRow {
  id: string;
  user_id: string;
  kind: 'web' | 'ios' | 'android';
  endpoint: string;
  p256dh: string | null;
  auth: string | null;
  user_agent: string | null;
  label: string | null;
  created_at: Date;
  last_seen_at: Date;
  last_success_at: Date | null;
  failure_count: number;
  revoked_at: Date | null;
}

function toEntity(r: DeviceRow): PushDevice {
  return {
    id: r.id,
    userId: r.user_id,
    kind: r.kind,
    endpoint: r.endpoint,
    p256dh: r.p256dh,
    auth: r.auth,
    userAgent: r.user_agent,
    label: r.label,
    createdAt: r.created_at.toISOString(),
    lastSeenAt: r.last_seen_at.toISOString(),
    lastSuccessAt: r.last_success_at ? r.last_success_at.toISOString() : null,
    failureCount: r.failure_count,
    revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
  };
}

export class PostgresPushDeviceRepository implements PushDeviceRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
  ) {}

  async register(input: RegisterPushDeviceInput): Promise<PushDevice> {
    // UPSERT: same device re-subscribes → refresh keys + clear revoke/failure.
    const result = await this.db.query<DeviceRow>(
      `INSERT INTO auth.push_device
         (user_id, kind, endpoint, p256dh, auth, user_agent, label)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, endpoint) DO UPDATE SET
         kind          = EXCLUDED.kind,
         p256dh        = EXCLUDED.p256dh,
         auth          = EXCLUDED.auth,
         user_agent    = COALESCE(EXCLUDED.user_agent, auth.push_device.user_agent),
         label         = COALESCE(EXCLUDED.label, auth.push_device.label),
         last_seen_at  = now(),
         failure_count = 0,
         revoked_at    = NULL
       RETURNING *`,
      [
        input.userId,
        input.kind ?? 'web',
        input.endpoint,
        input.p256dh ?? null,
        input.auth ?? null,
        input.userAgent ?? null,
        input.label ?? null,
      ],
    );
    return toEntity(result.rows[0]!);
  }

  async listLiveForUser(userId: string): Promise<PushDevice[]> {
    const result = await this.db.query<DeviceRow>(
      `SELECT * FROM auth.push_device
        WHERE user_id = $1 AND revoked_at IS NULL
        ORDER BY last_seen_at DESC`,
      [userId],
    );
    return result.rows.map(toEntity);
  }

  async listForUser(userId: string): Promise<PushDevice[]> {
    const result = await this.db.query<DeviceRow>(
      `SELECT * FROM auth.push_device
        WHERE user_id = $1 AND revoked_at IS NULL
        ORDER BY created_at DESC`,
      [userId],
    );
    return result.rows.map(toEntity);
  }

  async removeOwned(userId: string, id: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM auth.push_device WHERE id = $1 AND user_id = $2`,
      [id, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async removeOwnedByEndpoint(userId: string, endpoint: string): Promise<boolean> {
    const result = await this.db.query(
      `DELETE FROM auth.push_device WHERE endpoint = $1 AND user_id = $2`,
      [endpoint, userId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async markSuccess(id: string): Promise<void> {
    await this.db.query(
      `UPDATE auth.push_device
          SET last_success_at = now(), last_seen_at = now(), failure_count = 0
        WHERE id = $1`,
      [id],
    );
  }

  async markFailure(id: string): Promise<number> {
    const result = await this.db.query<{ failure_count: number }>(
      `UPDATE auth.push_device
          SET failure_count = failure_count + 1
        WHERE id = $1
        RETURNING failure_count`,
      [id],
    );
    return result.rows[0]?.failure_count ?? 0;
  }

  async revoke(id: string): Promise<void> {
    await this.db.query(
      `UPDATE auth.push_device SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`,
      [id],
    );
  }
}
