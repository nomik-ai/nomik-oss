// 🟠 INFRASTRUCTURE — the owner-confirmed household address list (mig 240, FORCE-RLS). The owner's
// correction to the structural own-side rule: a blessed address is "you" everywhere, so it is never the
// counterpart. All reads/writes ride the request's workspace GUC.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';

export class PostgresHouseholdStore {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  /** The confirmed household addresses (lower-cased) for the active workspace. */
  async list(): Promise<string[]> {
    const r = await this.db.query<{ email: string }>(
      `SELECT email FROM workspace.context_household
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid ORDER BY email`,
    );
    return r.rows.map((x) => x.email);
  }

  /** Bless an address as own-side (idempotent). */
  async add(email: string, principalId: string | null): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.context_household (workspace_id, email, created_by_principal_id)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2)
       ON CONFLICT (workspace_id, email) DO NOTHING`,
      [email.trim().toLowerCase(), principalId],
    );
  }

  /** Remove a household address. */
  async remove(email: string): Promise<void> {
    await this.db.query(
      `DELETE FROM workspace.context_household
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid AND email = $1`,
      [email.trim().toLowerCase()],
    );
  }
}
