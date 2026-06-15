// Postgres-backed suppression list. Implements the SuppressionCheck hook
// installed via setSuppressionCheck() in the email module.
//
// Schema lives in accounts-api migration 006 (auth.email_suppressions). The
// table is in the shared agentworkspace_auth DB so workspaces-api can read it
// too — every service that sends mail should consult the same list.
//
// suppress() is what the Resend webhook calls on hard-bounce / complaint.
// isSuppressed() is the per-send lookup; a single PK probe.

import { Database } from '../db/Database';
import type { SuppressionCheck } from './index';

export type SuppressionReason = 'bounce' | 'complaint' | 'manual';
export type BounceType = 'permanent' | 'transient';

export interface SuppressionRecord {
  readonly email: string;
  readonly reason: SuppressionReason;
  readonly bounceType: BounceType | null;
  readonly source: string | null;
  readonly detail: string | null;
  readonly createdAt: Date;
}

export class PostgresSuppressionList implements SuppressionCheck {
  constructor(private readonly db: Database) {}

  async isSuppressed(email: string): Promise<boolean> {
    const r = await this.db.query<{ email: string }>(
      `SELECT email FROM auth.email_suppressions WHERE email = $1 LIMIT 1`,
      [email.trim().toLowerCase()]
    );
    return r.rowCount > 0;
  }

  // ON CONFLICT (email) DO NOTHING — a second hard-bounce on the same address
  // is information ops can derive from the ESP dashboard; we don't need to
  // rewrite the row. Transient bounces are intentionally NOT suppressed (the
  // webhook handler filters those out before calling here).
  async suppress(input: {
    email: string;
    reason: SuppressionReason;
    bounceType?: BounceType | null;
    source?: string | null;
    detail?: string | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO auth.email_suppressions (email, reason, bounce_type, source, detail)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO NOTHING`,
      [
        input.email.trim().toLowerCase(),
        input.reason,
        input.bounceType ?? null,
        input.source ?? null,
        input.detail ?? null
      ]
    );
  }

  async get(email: string): Promise<SuppressionRecord | null> {
    const r = await this.db.query<{
      email: string;
      reason: SuppressionReason;
      bounce_type: BounceType | null;
      source: string | null;
      detail: string | null;
      created_at: Date;
    }>(
      `SELECT email, reason, bounce_type, source, detail, created_at
         FROM auth.email_suppressions WHERE email = $1 LIMIT 1`,
      [email.trim().toLowerCase()]
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      email: row.email,
      reason: row.reason,
      bounceType: row.bounce_type,
      source: row.source,
      detail: row.detail,
      createdAt: row.created_at
    };
  }

  async remove(email: string): Promise<boolean> {
    const r = await this.db.query(
      `DELETE FROM auth.email_suppressions WHERE email = $1`,
      [email.trim().toLowerCase()]
    );
    return r.rowCount > 0;
  }
}
