// CONNECTOR-PRINCIPAL-BINDING §7.0 — the ConnectionResolver: the SINGLE place the
// binding-scope rule lives (D-CPB-19). Both dispatch paths consult it:
//   - explicit bindingId (the dispatcher) → checkScope() enforces the rule on a row
//     it already looked up by id;
//   - by-kind (the automation broker; future MCP list dry-run) → resolveByKind()
//     selects with precedence: my-personal (default first) > workspace-shared > deny.
//
// This replaces the SHIPPED scope-bypass findFirstActiveBinding (actionDispatcher.ts,
// `ORDER BY created_at ASC`, NO scope filter) — once principal rows exist, that
// would hand an automation rule a member's PERSONAL token autonomously (spec §0.5 B5).
//
// Precedence + fail-closed (D-CPB-4/12): a NULL actingPrincipalId (autonomous: cron,
// alwaysOn self-check, automation rule — no human waker) can ONLY ever match a
// workspace-shared binding; personal bindings are unreachable. The agent-facing
// caller collapses the rich `principal_binding_mismatch` to a generic
// `binding_required` to avoid enumerating which colleagues connected (§7.2 / D-CPB-24).
//
// Pure selection logic over a minimal query surface → unit-testable with a fake db.

import type { QueryResultRow } from 'pg';
import type { AuthMethod, ConnectorKind } from './types';

/** The binding columns the scope rule + downstream dispatch need. Superset of the
 *  dispatcher's BindingLookupRow + the principal-scope columns from migration 166. */
export interface ResolvedBinding {
  id: string;
  workspace_id: string;
  kind: ConnectorKind;
  status: string;
  auth_mode: AuthMethod;
  credentials_vault_ref: string | null;
  bound_principal_id: string | null;
  label: string | null;
  is_default_for_principal: boolean;
}

export type ResolveErrorCode =
  | 'binding_required' // no usable binding (or — to an agent — a foreign personal one; anti-enumeration)
  | 'principal_binding_mismatch' // explicit bindingId belongs to a different principal (human-facing only)
  | 'connection_not_active'
  | 'connection_ambiguous'; // >1 personal account of the kind, none defaulted

export type ResolveOutcome =
  | { ok: true; binding: ResolvedBinding }
  | { ok: false; code: ResolveErrorCode; detail: string; labels?: string[] };

/** Minimal structural DB surface — the platform `Database` satisfies it; tests pass a fake.
 *  Constrained to QueryResultRow to match pg/Database.query's generic bound. */
export interface ResolverDb {
  query<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

const SELECT_COLS =
  'id, workspace_id, kind, status, auth_mode, credentials_vault_ref, bound_principal_id, label, is_default_for_principal';

export class ConnectionResolver {
  constructor(private readonly db: ResolverDb) {}

  /**
   * The ONE scope rule, applied to a binding already loaded by id. Pure — no IO.
   * - workspace binding (bound_principal_id NULL) → always allowed.
   * - personal binding → allowed ONLY when it belongs to the (trusted) acting principal.
   * A NULL actingPrincipalId therefore can never use a personal binding (fail-closed).
   */
  static checkScope(binding: ResolvedBinding, actingPrincipalId: string | null | undefined): ResolveOutcome {
    if (binding.status !== 'active') {
      return { ok: false, code: 'connection_not_active', detail: `binding is ${binding.status}` };
    }
    if (binding.bound_principal_id !== null && binding.bound_principal_id !== (actingPrincipalId ?? null)) {
      return { ok: false, code: 'principal_binding_mismatch', detail: 'binding belongs to a different principal' };
    }
    return { ok: true, binding };
  }

  /** Explicit-bindingId path (the dispatcher). RLS makes a cross-tenant id invisible. */
  async resolveByBindingId(
    workspaceId: string,
    bindingId: string,
    actingPrincipalId: string | null | undefined,
  ): Promise<ResolveOutcome> {
    const r = await this.db.query<ResolvedBinding>(
      `SELECT ${SELECT_COLS} FROM workspace.connector_binding WHERE id = $1 LIMIT 1`,
      [bindingId],
    );
    const binding = r.rows[0];
    if (!binding || binding.workspace_id !== workspaceId) {
      return { ok: false, code: 'binding_required', detail: 'binding not found' };
    }
    return ConnectionResolver.checkScope(binding, actingPrincipalId);
  }

  /** By-kind path (automation broker, future MCP list dry-run). Precedence selection. */
  async resolveByKind(
    workspaceId: string,
    kind: ConnectorKind,
    actingPrincipalId: string | null | undefined,
  ): Promise<ResolveOutcome> {
    const r = await this.db.query<ResolvedBinding>(
      `SELECT ${SELECT_COLS} FROM workspace.connector_binding
         WHERE workspace_id = $1 AND kind = $2 AND status = 'active'`,
      [workspaceId, kind],
    );
    return ConnectionResolver.select(r.rows, actingPrincipalId);
  }

  /** Pure precedence selection over candidate active rows. Exposed for unit tests. */
  static select(candidates: ResolvedBinding[], actingPrincipalId: string | null | undefined): ResolveOutcome {
    const active = candidates.filter((b) => b.status === 'active');
    const acting = actingPrincipalId ?? null;

    // 1) my-personal (default first when a principal holds >1 account of the kind).
    const mine = acting ? active.filter((b) => b.bound_principal_id === acting) : [];
    if (mine.length > 1) {
      const def = mine.find((m) => m.is_default_for_principal);
      if (def) return { ok: true, binding: def };
      return {
        ok: false,
        code: 'connection_ambiguous',
        detail: 'multiple personal accounts; pick one',
        labels: mine.map((m) => m.label ?? '(unlabeled)'),
      };
    }
    if (mine.length === 1) return { ok: true, binding: mine[0] };

    // 2) workspace-shared.
    const shared = active.find((b) => b.bound_principal_id === null);
    if (shared) return { ok: true, binding: shared };

    // 3) deny. If a personal binding of another member exists, the rich code is for
    //    audit / authorized humans; agent-facing callers collapse it to binding_required.
    if (active.some((b) => b.bound_principal_id !== null)) {
      return { ok: false, code: 'principal_binding_mismatch', detail: 'personal to another member' };
    }
    return { ok: false, code: 'binding_required', detail: 'no usable binding' };
  }
}
