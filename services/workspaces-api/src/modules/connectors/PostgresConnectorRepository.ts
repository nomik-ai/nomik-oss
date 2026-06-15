// 🟡 INFRASTRUCTURE LAYER - WS4 Phase 1: connector_binding repo.
//
// Backs the workspace.connector_binding table (migration 080). Reads/writes go
// through the RLS-scoped Database connection — the per-request workspaceContext
// middleware binds `app.current_workspace` before the controller calls into the
// repo, so a cross-tenant binding id is structurally invisible (FORCE RLS).
//
// Cleartext is NEVER stored here; the row carries a vault_ref (key_name in
// workspace.vault_secrets — PR5 vault, AES-256-GCM AAD-bound to workspace_id).

import { Database, withSuperuserClient } from '@nomik/platform';
import type {
  AuthMethod,
  BindingStatus,
  ConnectorBindingInsert,
  ConnectorBindingRow,
  ConnectorKind,
} from './types';
import type { ConnectorRepository, PersonalConnectionRow } from './domain/ConnectorRepository';

// Re-exported from the domain contract so existing `import { PersonalConnectionRow }
// from './PostgresConnectorRepository'` call sites keep resolving.
export type { PersonalConnectionRow };

/** Minimal query surface shared by pg.Client (withSuperuserClient) and pg.PoolClient
 *  — lets the GDPR-erase helpers run on a CALLER-OWNED connection so the connector
 *  + notification deletes share one transaction. Avoids importing pg's overload types. */
type SuperuserQueryClient = {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
};

interface ConnectorBindingDbRow {
  id: string;
  workspace_id: string;
  kind: ConnectorKind;
  auth_mode: AuthMethod;
  status: BindingStatus;
  credentials_vault_ref: string | null;
  tier_detected: string | null;
  last_validated_at: string | null;
  last_used_at: string | null;
  created_by_principal_id: string;
  created_at: string;
  bound_principal_id: string | null;
  installed_for: Record<string, unknown> | null;
  label: string | null;
  is_default_for_principal: boolean;
}

function toRow(r: ConnectorBindingDbRow): ConnectorBindingRow {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    kind: r.kind,
    authMode: r.auth_mode,
    status: r.status,
    credentialsVaultRef: r.credentials_vault_ref,
    tierDetected: r.tier_detected,
    lastValidatedAt: r.last_validated_at ? new Date(r.last_validated_at) : null,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at) : null,
    createdByPrincipalId: r.created_by_principal_id,
    createdAt: new Date(r.created_at),
    boundPrincipalId: r.bound_principal_id,
    installedFor: r.installed_for,
    label: r.label,
    isDefaultForPrincipal: r.is_default_for_principal,
  };
}

// SQL fragment used by every SELECT to keep the column list in one place. The
// shape mirrors workspace.connector_binding after migrations 101 + 166's additive
// columns. Order matches `toRow()` for review-friendliness.
const SELECT_COLS = `id, workspace_id, kind, auth_mode, status, credentials_vault_ref,
                     tier_detected, last_validated_at, last_used_at,
                     created_by_principal_id, created_at,
                     bound_principal_id, installed_for, label, is_default_for_principal`;

export class PostgresConnectorRepository implements ConnectorRepository {
  constructor(private readonly db: Database) {}

  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-9/10/11 — destroy vault secrets by key_name(s)
   *  within a workspace. The ONE place the "delete the ciphertext" SQL lives, shared by every
   *  personal-binding teardown path (/me disconnect, operator revoke, re-OAuth rotation, GDPR erase)
   *  so a revoked/erased personal token can never be left behind in just one of them. `client` is
   *  either the repo's RLS-bound Database or a `withSuperuserClient` connection — both satisfy the
   *  structural `query()` shape. Returns the deleted row count; no-op (0) on an empty key list. */
  private static async deleteVaultSecrets(
    client: { query(sql: string, params?: unknown[]): Promise<{ rowCount?: number | null }> },
    workspaceId: string,
    keyNames: string[],
  ): Promise<number> {
    if (keyNames.length === 0) return 0;
    const r = await client.query(
      `DELETE FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = ANY($2::text[])`,
      [workspaceId, keyNames],
    );
    return r.rowCount ?? 0;
  }

  /** Insert a binding row in `pending` (OAuth start) or `active` (LLM api-key
   *  paste, post live-validate). Returns the new row. RLS-scoped —
   *  workspaceContext must be bound on the connection.
   *
   *  When `status='active'`, `last_validated_at` auto-stamps to now() (the
   *  paste path validates inline before inserting). When `status='pending'`,
   *  `last_validated_at` stays null until activate() runs after the OAuth
   *  callback's token exchange. */
  async insert(input: ConnectorBindingInsert): Promise<ConnectorBindingRow> {
    const r = await this.db.query<ConnectorBindingDbRow>(
      `INSERT INTO workspace.connector_binding
         (workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id,
          tier_detected, bound_principal_id, installed_for, last_validated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
               CASE WHEN $4 = 'active' THEN now() ELSE NULL END)
       RETURNING ${SELECT_COLS}`,
      [
        input.workspaceId,
        input.kind,
        input.authMode,
        input.status,
        input.credentialsVaultRef,
        input.createdByPrincipalId,
        input.tierDetected ?? null,
        input.boundPrincipalId ?? null,
        input.installedFor ? JSON.stringify(input.installedFor) : null,
      ],
    );
    return toRow(r.rows[0]);
  }

  /** List active+pending+broken bindings for the request's workspace. Skips
   *  revoked rows so the API surface reflects current state; an admin view
   *  that wants the audit trail can call a separate listAll() (future).
   *
   *  🔒 The `workspace_id = current_setting('app.current_workspace')` filter is LOAD-BEARING, not
   *  belt-and-suspenders: this query previously relied ONLY on RLS for tenant scoping, but RLS is
   *  INERT whenever the app connects as a superuser/BYPASSRLS role (the prod app role is `nomik`,
   *  rolbypassrls=t — D50). With RLS bypassed and no explicit predicate, it returned EVERY
   *  workspace's bindings → the console "shared connections" card leaked other tenants' providers.
   *  The explicit GUC predicate scopes it at the SQL layer regardless of role; an empty/unbound GUC
   *  yields `workspace_id = NULL` → zero rows (fail-closed). Mirrors lines ~319/360 in this repo. */
  async listForWorkspace(): Promise<ConnectorBindingRow[]> {
    const r = await this.db.query<ConnectorBindingDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.connector_binding
         WHERE workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
           AND status IN ('pending','active','broken')
         ORDER BY created_at DESC`,
    );
    return r.rows.map(toRow);
  }

  /** CONNECTOR-PRINCIPAL-BINDING §11.1 — list a viewer's PERSONAL bindings across EVERY workspace
   *  they hold one in (the `/me/connections` card). Cross-workspace by design, so it cannot run under
   *  the per-request workspace RLS GUC — uses the superuser client and filters strictly by
   *  `bound_principal_id = $principal` (never returns a shared/workspace binding, never another
   *  member's). Read-only; the viewer's principal id is the only selector. */
  async listPersonalForPrincipal(principalId: string): Promise<PersonalConnectionRow[]> {
    // withSuperuserClient → null when SUPERUSER_DATABASE_URL is unset (phased-rollout quiet skip):
    // the cross-workspace card degrades to empty rather than erroring. `?? []` folds that in.
    const rows = await withSuperuserClient(async (c) => {
      const r = await c.query<{
        id: string;
        workspace_id: string;
        workspace_name: string;
        kind: ConnectorKind;
        last_used_at: string | null;
        label: string | null;
      }>(
        `SELECT b.id, b.workspace_id, w.name AS workspace_name, b.kind,
                b.last_used_at, b.label
           FROM workspace.connector_binding b
           JOIN workspace.workspaces w ON w.id = b.workspace_id
          WHERE b.bound_principal_id = $1 AND b.status = 'active'
          ORDER BY b.created_at DESC`,
        [principalId],
      );
      return r.rows.map((row) => ({
        id: row.id,
        workspaceId: row.workspace_id,
        workspaceName: row.workspace_name,
        kind: row.kind,
        lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
        label: row.label,
      }));
    });
    return rows ?? [];
  }

  /** CONNECTOR-PRINCIPAL-BINDING §11.5 — the viewer revokes one of THEIR OWN personal bindings from
   *  the `/me` card (cross-workspace). Ownership is enforced in SQL: the UPDATE only matches a row
   *  whose `bound_principal_id` is the caller — a viewer can never revoke a shared binding or another
   *  member's. The binding row is soft-revoked (kept for audit) BUT the stored OAuth token is
   *  DESTROYED (§11.5 "your token is destroyed") — we delete the vault row by the binding's vault key,
   *  which works regardless of the historically-unpopulated vault_secrets.binding_id FK. Returns
   *  {id, workspaceId, kind} so the controller can publish the revocation event, or null if nothing matched. */
  async revokePersonalBindingOwnedBy(
    bindingId: string,
    principalId: string,
  ): Promise<{ id: string; workspaceId: string; kind: ConnectorKind } | null> {
    return withSuperuserClient(async (c) => {
      const r = await c.query<{ id: string; workspace_id: string; kind: ConnectorKind; credentials_vault_ref: string | null }>(
        `UPDATE workspace.connector_binding
            SET status = 'revoked'
          WHERE id = $1 AND bound_principal_id = $2 AND status = 'active'
        RETURNING id, workspace_id, kind, credentials_vault_ref`,
        [bindingId, principalId],
      );
      const row = r.rows[0];
      if (!row) return null;
      // Destroy the credential. Revoke happens first (binding is immediately unusable); a failed
      // vault delete only leaves an orphan ciphertext for a revoked binding — never a usable token.
      if (row.credentials_vault_ref) {
        await PostgresConnectorRepository.deleteVaultSecrets(c, row.workspace_id, [row.credentials_vault_ref]);
      }
      return { id: row.id, workspaceId: row.workspace_id, kind: row.kind };
    });
  }

  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-11 — GDPR right-to-erasure, connector layer.
   *  Destroy ALL of a principal's PERSONAL connector bindings + their stored OAuth tokens, across
   *  EVERY workspace they hold one in — the cross-workspace generalization of the member-leave sweep
   *  (D-CPBH-9). Cross-workspace by design → superuser client, filtered strictly to the principal id.
   *  Hard-DELETE the bindings (this is erasure, not a revocation we keep for audit); the migration-166
   *  vault binding_id FK cascade destroys vault rows whose binding_id is populated, and we ALSO delete
   *  by key_name to catch legacy NULL-binding_id rows — robust either way.
   *
   *  This is the load-bearing primitive the account-erase / GDPR flow invokes. NOTE (the §12.2 claim):
   *  a FULL `DELETE FROM identity.principals` (so the bound_principal_id FK fires by cascade rather
   *  than this explicit sweep) is blocked today by ~5 authorship FKs that reference principals with
   *  ON DELETE RESTRICT / NO ACTION (vault_secrets.created_by, connector_binding.created_by, knowledge,
   *  automation_rule, invitation_tokens.invited_by) — it needs a migration flipping those to SET NULL
   *  plus an account-delete trigger. Until that lands, THIS method is the atomic connector-credential
   *  erase; see the LIVE-HARDENING spec §3/§9 for the principal-row-delete decision. */
  async erasePersonalBindingsForPrincipal(
    principalId: string,
  ): Promise<{ bindingsDeleted: number; vaultRowsDeleted: number }> {
    return (
      (await withSuperuserClient((c) =>
        PostgresConnectorRepository.eraseBindingsForPrincipalWithClient(c, principalId),
      )) ?? { bindingsDeleted: 0, vaultRowsDeleted: 0 }
    );
  }

  /** The client-bound body of erasePersonalBindingsForPrincipal. Factored out so the
   *  account-erase use-case (SECURITY-FIXES Ticket 1) can run it INSIDE the same
   *  superuser transaction as the cross-workspace notification delete — one atomic
   *  GDPR erase. The instance method above wraps it in its own superuser connection for its one
   *  standalone caller, the connector-erase test (member-leave is handled inline in
   *  PostgresMembershipRepository.removeMember, not via this method). */
  static async eraseBindingsForPrincipalWithClient(
    client: SuperuserQueryClient,
    principalId: string,
  ): Promise<{ bindingsDeleted: number; vaultRowsDeleted: number }> {
    const gone = await client.query<{ workspace_id: string; credentials_vault_ref: string | null }>(
      `DELETE FROM workspace.connector_binding
        WHERE bound_principal_id = $1
      RETURNING workspace_id, credentials_vault_ref`,
      [principalId],
    );
    // Explicitly destroy the vault rows (FK cascade handles populated binding_id; this also
    // covers legacy NULL-binding_id rows). Group by workspace so the (workspace_id, key_name)
    // delete is precise. Vault rows for populated-binding_id rows are already gone by cascade;
    // the IN-list delete is idempotent over those.
    const byWorkspace = new Map<string, string[]>();
    for (const r of gone.rows) {
      if (!r.credentials_vault_ref) continue;
      const list = byWorkspace.get(r.workspace_id) ?? [];
      list.push(r.credentials_vault_ref);
      byWorkspace.set(r.workspace_id, list);
    }
    let vaultRowsDeleted = 0;
    for (const [ws, refs] of byWorkspace) {
      vaultRowsDeleted += await PostgresConnectorRepository.deleteVaultSecrets(client, ws, refs);
    }
    return { bindingsDeleted: gone.rowCount ?? 0, vaultRowsDeleted };
  }

  /** Fetch by id within the request's workspace (RLS-scoped — cross-tenant ids
   *  return null). */
  async findById(id: string): Promise<ConnectorBindingRow | null> {
    const r = await this.db.query<ConnectorBindingDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.connector_binding
         WHERE id = $1`,
      [id],
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  /** Transition a pending binding to `active`, writing the vault_ref + the
   *  validator-detected tier + the first lastValidatedAt timestamp. Used by
   *  the OAuth callback after a successful token exchange AND by the API-key
   *  paste flow after the live validator call returns 2xx. Returns the
   *  updated row, or null if the binding isn't in `pending`. */
  async activate(
    id: string,
    credentialsVaultRef: string,
    opts: {
      tierDetected?: string | null;
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D5/D6 — multi-account + installer snapshot.
      // `label` (the provider-account identifier) discriminates a principal's >1 accounts of a
      // kind (the unique index keys on it); `isDefaultForPrincipal` marks the one resolveByKind
      // prefers; `installedFor` is the enriched, drift-detecting account snapshot. All optional
      // (COALESCE) so the workspace/api-key paths that don't set them keep working.
      label?: string | null;
      isDefaultForPrincipal?: boolean;
      installedFor?: Record<string, unknown> | null;
    } = {},
  ): Promise<ConnectorBindingRow | null> {
    const r = await this.db.query<ConnectorBindingDbRow>(
      `UPDATE workspace.connector_binding
          SET status = 'active',
              credentials_vault_ref = $2,
              tier_detected = COALESCE($3, tier_detected),
              label = COALESCE($4, label),
              is_default_for_principal = COALESCE($5, is_default_for_principal),
              installed_for = COALESCE($6::jsonb, installed_for),
              last_validated_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING ${SELECT_COLS}`,
      [
        id,
        credentialsVaultRef,
        opts.tierDetected ?? null,
        opts.label ?? null,
        opts.isDefaultForPrincipal ?? null,
        opts.installedFor ? JSON.stringify(opts.installedFor) : null,
      ],
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D5 — does the principal already hold a DEFAULT
   *  active personal binding of this kind? Used at activate to set is_default first-wins: when
   *  none exists (first account, OR a re-OAuth that just revoked the prior default), the new
   *  binding becomes the default; otherwise it joins as a non-default account. RLS-scoped. */
  async hasDefaultPersonalBindingOfKind(kind: string, boundPrincipalId: string): Promise<boolean> {
    const r = await this.db.query(
      `SELECT 1 FROM workspace.connector_binding
        WHERE kind = $1 AND bound_principal_id = $2 AND status = 'active' AND is_default_for_principal
          AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
        LIMIT 1`,
      [kind, boundPrincipalId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  /** Re-OAuth credential rotation: revoke any existing active binding(s) for
   *  the same (current-workspace, kind, auth_mode) so the unique partial index
   *  `uniq_connector_binding_active` releases its slot before a fresh
   *  pending row is activated. Returns the count of rows revoked (0 on
   *  first-time connect, ≥1 when the user re-OAuths an already-connected
   *  provider).
   *
   *  The WHERE explicitly includes `workspace_id = current_setting(...)`
   *  rather than relying only on RLS. Defense in depth: a privileged role
   *  (migration runner, owner) bypasses RLS, and a missing explicit filter
   *  would let this method silently revoke ACROSS tenants. The
   *  current_setting() value is bound by `runInWorkspace` at the connection
   *  level — `set_config` resets to '' when not in a workspace context,
   *  which CAST to uuid → NULL → matches no row. */
  async revokePriorActive(
    kind: string,
    authMode: string,
    boundPrincipalId: string | null = null,
    label: string | null = null,
  ): Promise<number> {
    // CONNECTOR-PRINCIPAL-BINDING: the active unique index includes bound_principal_id, so
    // rotation must release ONLY the SAME scope's slot — re-OAuthing a personal binding must not
    // revoke the workspace one (and vice versa). LIVE-HARDENING D5: the index ALSO includes
    // `label`, so rotation is per-ACCOUNT — re-OAuth of account A (same label) revokes A's prior
    // row, while connecting a SECOND account B (different label) revokes nothing (B coexists).
    // `IS NOT DISTINCT FROM` matches NULL=NULL (workspace + legacy unlabeled) and value=value.
    const r = await this.db.query<{ workspace_id: string; credentials_vault_ref: string | null }>(
      `UPDATE workspace.connector_binding
          SET status = 'revoked'
        WHERE kind = $1
          AND auth_mode = $2
          AND status = 'active'
          AND bound_principal_id IS NOT DISTINCT FROM $3
          AND label IS NOT DISTINCT FROM $4
          AND workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid
      RETURNING workspace_id, credentials_vault_ref`,
      [kind, authMode, boundPrincipalId, label],
    );
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-10 — re-OAuth of a PERSONAL binding
    // supersedes the prior token; destroy the prior ciphertext (the revoked row is kept for
    // audit). Only for personal scope — a workspace re-OAuth keeps the prior ciphertext (existing
    // behavior; no per-person privacy risk). Every revoked row is in the current workspace (the
    // UPDATE pins workspace_id = current GUC), so they share one workspace_id for the vault delete.
    if (boundPrincipalId) {
      const refs = r.rows.map((x) => x.credentials_vault_ref).filter((k): k is string => !!k);
      if (refs.length > 0) {
        await PostgresConnectorRepository.deleteVaultSecrets(this.db, r.rows[0]!.workspace_id, refs);
      }
    }
    return r.rowCount ?? 0;
  }

  /** Revoke a binding (operator-initiated disconnect). The row stays for audit;
   *  the unique partial index releases the (workspace, kind, auth_mode) slot so
   *  a re-connect is possible.
   *
   *  CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-10 — for a PERSONAL binding
   *  the stored OAuth token is also DESTROYED (the status='revoked' row is kept for
   *  audit). A revoked personal-mailbox token lingering in the vault is exactly the
   *  GDPR Art.32 liability /me-disconnect already closes — mirror it on operator
   *  revoke. Workspace-shared bindings keep their ciphertext (no per-person privacy
   *  risk; an operator may re-enable). Runs on the request's RLS-bound connection. */
  async revoke(id: string): Promise<ConnectorBindingRow | null> {
    const r = await this.db.query<ConnectorBindingDbRow>(
      `UPDATE workspace.connector_binding
          SET status = 'revoked'
        WHERE id = $1 AND status <> 'revoked'
        RETURNING ${SELECT_COLS}`,
      [id],
    );
    const row = r.rows[0] ? toRow(r.rows[0]) : null;
    if (row && row.boundPrincipalId && row.credentialsVaultRef) {
      // Revoke is committed above (binding immediately unusable); a failed vault delete
      // only leaves an orphan ciphertext for a revoked binding — never a usable token.
      await PostgresConnectorRepository.deleteVaultSecrets(this.db, row.workspaceId, [row.credentialsVaultRef]);
    }
    return row;
  }

  /** Stamp last_validated_at on a binding after a re-validation test call
   *  (the soft-on-rotate path per D57). Also refreshes tier_detected if the
   *  validator returned a new tier. Returns the updated row, or null if the
   *  binding doesn't exist or has been revoked. */
  async markValidated(
    id: string,
    opts: { tierDetected?: string | null } = {},
  ): Promise<ConnectorBindingRow | null> {
    const r = await this.db.query<ConnectorBindingDbRow>(
      `UPDATE workspace.connector_binding
          SET last_validated_at = now(),
              tier_detected = COALESCE($2, tier_detected)
        WHERE id = $1 AND status <> 'revoked'
        RETURNING ${SELECT_COLS}`,
      [id, opts.tierDetected ?? null],
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  /** WhatsApp Tech-Provider (Model A) routing index. UPSERT a phone_number_id
   *  → (workspace, binding) entry so the app-level receiver can resolve which
   *  tenant an inbound event belongs to. Writes run under a bound workspace
   *  context (connect flow). The table IS `FORCE` RLS'd (migration 189 superseded
   *  the older mig-127 stance), so RLS already blocks a cross-tenant repoint — but
   *  the `WHERE` guard below makes it an explicit, clean no-op (mirrors the voice
   *  V-06 guard in VoiceNumberRepository) instead of relying on an RLS error, and
   *  is defense-in-depth if the table is ever read under the owner role. */
  async upsertWhatsappRouting(input: {
    phoneNumberId: string;
    workspaceId: string;
    bindingId: string;
    displayPhoneNumber?: string | null;
    wabaId?: string | null;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.whatsapp_inbound_routing
         (phone_number_id, workspace_id, binding_id, display_phone_number, waba_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (phone_number_id) DO UPDATE
         SET workspace_id = EXCLUDED.workspace_id,
             binding_id = EXCLUDED.binding_id,
             display_phone_number = EXCLUDED.display_phone_number,
             waba_id = EXCLUDED.waba_id,
             updated_at = now()
         WHERE whatsapp_inbound_routing.workspace_id = EXCLUDED.workspace_id`,
      [input.phoneNumberId, input.workspaceId, input.bindingId,
       input.displayPhoneNumber ?? null, input.wabaId ?? null],
    );
  }

  /** Remove every routing entry for a binding (revoke path). Hard binding /
   *  workspace deletion is covered by the FK ON DELETE CASCADE; this handles
   *  the soft revoke (status='revoked') which leaves the binding row intact. */
  async deleteWhatsappRoutingForBinding(bindingId: string): Promise<void> {
    await this.db.query(
      `DELETE FROM workspace.whatsapp_inbound_routing WHERE binding_id = $1`,
      [bindingId],
    );
  }

  /** Stamp last_used_at on a binding when the runtime draws on its credential
   *  (a fleet session boots with this kind+auth_mode, a connector action call
   *  fires). Called by runtime-api via WorkspaceVaultReader. Best-effort —
   *  failure to update doesn't block the credential use. */
  async markUsed(id: string): Promise<ConnectorBindingRow | null> {
    const r = await this.db.query<ConnectorBindingDbRow>(
      `UPDATE workspace.connector_binding
          SET last_used_at = now()
        WHERE id = $1 AND status = 'active'
        RETURNING ${SELECT_COLS}`,
      [id],
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }
}
