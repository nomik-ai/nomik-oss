// 🟡 INFRASTRUCTURE LAYER - identity.principals reader/writer for the human
// principal owned by the authenticated user.
//
// D45: each human carries an OPTIONAL personal context_default; D-LOC-3 adds locale_prefs. Humans-only —
// enforced by the `*_human_only` CHECK constraints (migrations 004 + 021). NULL means "no value set".
//
// RLS (D50): identity.principals is FORCE row-level-security with `principals_select` / `principals_update`
// both keyed on `id = current_setting('app.current_principal')`. The pooled `db.query` path these /me
// endpoints use never binds that GUC, so under the demoted app role every read/write on the caller's OWN
// principal silently filtered to 0 rows. `onPrincipal` runs the row op inside a transaction that binds
// app.current_principal transaction-locally (auto-reset on COMMIT) to the resolved id, so the policy
// matches exactly the caller's own row — nothing wider. (Surfaced wiring locale_prefs; context_default
// had the same latent break, fixed here too.)

import { Database, ensureHumanPrincipal, type ContextPrefs, type LocalePrefs } from '@nomik/platform';
import type { Logger } from 'winston';
import type { PrincipalRepository } from '@domain/repositories/PrincipalRepository';

// The pg PoolClient type, derived from Database.transaction's callback so we don't add a direct `pg` dep.
type TxClient = Parameters<Parameters<Database['transaction']>[0]>[0];

export class PostgresPrincipalRepository implements PrincipalRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  // Resolve (lazily minting) the caller's human principal id. The GDPR personal-erase
  // use-case needs it to drive the cross-workspace connector-credential erase, which is
  // keyed by bound_principal_id (the principal), not the user. SECURITY-FIXES Ticket 1.
  async ensurePrincipalId(userId: string): Promise<string> {
    const principal = await ensureHumanPrincipal(this.db, userId);
    if (!principal) throw new Error(`Failed to ensure principal for user ${userId}`);
    return principal.id;
  }

  // Run a scoped row op on the caller's own principal: resolve (lazily mint) the id, then bind
  // app.current_principal inside a transaction so the FORCE-RLS policies match the row (see header).
  private async onPrincipal<T>(
    userId: string,
    fn: (client: TxClient, principalId: string) => Promise<T>
  ): Promise<T> {
    const principal = await ensureHumanPrincipal(this.db, userId);
    if (!principal) throw new Error(`Failed to ensure principal for user ${userId}`);
    return this.db.transaction(async (client) => {
      await client.query(`SELECT set_config('app.current_principal', $1, true)`, [principal.id]);
      return fn(client, principal.id);
    });
  }

  // Read the user's personal context default. NULL = "no personal default set".
  async getContextDefault(userId: string): Promise<ContextPrefs | null> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query<{ context_default: ContextPrefs | null }>(
        `SELECT context_default FROM identity.principals WHERE id = $1 LIMIT 1`,
        [principalId]
      );
      return r.rows[0]?.context_default ?? null;
    });
  }

  // Set/clear the user's personal context default. Pass `null` to clear.
  async setContextDefault(userId: string, value: ContextPrefs | null): Promise<ContextPrefs | null> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query<{ context_default: ContextPrefs | null }>(
        `UPDATE identity.principals SET context_default = $2::jsonb WHERE id = $1 RETURNING context_default`,
        [principalId, value === null ? null : JSON.stringify(value)]
      );
      this.logger.info('Principal context_default updated', { userId, principalId, cleared: value === null });
      return r.rows[0]?.context_default ?? null;
    });
  }

  // D-LOC-3 — read the human's personal locale preference. NULL = "no explicit preference"
  // (the client falls back to browser-detected locale/timezone/currency).
  async getLocalePrefs(userId: string): Promise<LocalePrefs | null> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query<{ locale_prefs: LocalePrefs | null }>(
        `SELECT locale_prefs FROM identity.principals WHERE id = $1 LIMIT 1`,
        [principalId]
      );
      return r.rows[0]?.locale_prefs ?? null;
    });
  }

  // D-LOC-3 — set/clear the human's personal locale preference. Pass `null` to clear.
  async setLocalePrefs(userId: string, value: LocalePrefs | null): Promise<LocalePrefs | null> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query<{ locale_prefs: LocalePrefs | null }>(
        `UPDATE identity.principals SET locale_prefs = $2::jsonb WHERE id = $1 RETURNING locale_prefs`,
        [principalId, value === null ? null : JSON.stringify(value)]
      );
      this.logger.info('Principal locale_prefs updated', { userId, principalId, cleared: value === null });
      return r.rows[0]?.locale_prefs ?? null;
    });
  }

  // DEEP-AUDIT-2026-06-15 §2.1 — per-user wizard resume state, a JSONB map keyed by scope
  // ('onboarding' | 'context-genesis:<wsId>'). `scope` is passed as a BIND PARAM into the jsonb
  // path (ARRAY[$2]) — it never interpolates into SQL.
  async getWizardState(userId: string, scope: string): Promise<Record<string, unknown> | null> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query<{ state: Record<string, unknown> | null }>(
        `SELECT wizard_state -> $2 AS state FROM identity.principals WHERE id = $1 LIMIT 1`,
        [principalId, scope]
      );
      return r.rows[0]?.state ?? null;
    });
  }

  async setWizardState(userId: string, scope: string, state: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query<{ state: Record<string, unknown> | null }>(
        `UPDATE identity.principals
            SET wizard_state = jsonb_set(COALESCE(wizard_state, '{}'::jsonb), ARRAY[$2], $3::jsonb, true)
          WHERE id = $1
        RETURNING wizard_state -> $2 AS state`,
        [principalId, scope, JSON.stringify(state)]
      );
      return r.rows[0]?.state ?? null;
    });
  }

  // GDPR — personal data snapshot the user owns at the global (cross-workspace)
  // identity layer. Per-workspace context_prefs are exported by workspaces-api
  // under the workspace owner's export (each workspace is its own boundary).
  async exportPersonal(userId: string): Promise<{
    principal: { id: string; type: 'human'; displayName: string | null };
    contextDefault: ContextPrefs | null;
    localePrefs: LocalePrefs | null;
    exportedAt: string;
  }> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query<{ display_name: string | null; context_default: ContextPrefs | null; locale_prefs: LocalePrefs | null }>(
        `SELECT display_name, context_default, locale_prefs FROM identity.principals WHERE id = $1 LIMIT 1`,
        [principalId]
      );
      const row = r.rows[0];
      return {
        principal: { id: principalId, type: 'human', displayName: row?.display_name ?? null },
        contextDefault: row?.context_default ?? null,
        localePrefs: row?.locale_prefs ?? null,
        exportedAt: new Date().toISOString()
      };
    });
  }

  // GDPR — clear the user's personal context default. The principal row itself is
  // NOT deleted (it's the global identity referenced by workspace_members across
  // tenants — destroying it would break audit history); destruction of the user is
  // a separate account-deletion flow that cascades via auth.users.
  async erasePersonal(userId: string): Promise<{ cleared: boolean }> {
    return this.onPrincipal(userId, async (client, principalId) => {
      const r = await client.query(
        `UPDATE identity.principals SET context_default = NULL WHERE id = $1 AND context_default IS NOT NULL`,
        [principalId]
      );
      this.logger.warn('Principal context_default erased', { userId, principalId });
      return { cleared: (r.rowCount ?? 0) > 0 };
    });
  }
}
