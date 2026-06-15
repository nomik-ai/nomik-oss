// 🟡 INFRASTRUCTURE — standing-grant repo (verb-scoped, revocable).
//
// "Approve once, future calls pass through." A grant authorizes a specific
// (workspace, agent, connector_kind, action_name, verb) tuple to execute
// without re-prompting the operator. The dispatcher checks for an active
// grant BEFORE deciding to hold; on approve+execute success, a fresh grant
// is created (idempotent per the partial-unique active-scope index).
//
// Reads bypass the gate entirely (resolveRiskCategory returns null for
// read verbs); only writes/sends/admin paths consult the grant table.
//
// RLS: every query runs inside db.runInWorkspace(...). The partial unique
// index ensures a duplicate INSERT structurally fails 23505, which we
// translate to "grant already exists" silently (the caller's idempotent
// create-after-approve path doesn't care).

import type { Database } from '@nomik/platform';

/** The optional budget envelope that turns a grant into a MANDATE (migration
 *  179). `any` = pay anyone; `allowlist` = only the named payees. (`pattern` is
 *  reserved for a follow-up — createSignedMandate rejects it for now.) */
export interface PayeeMatch {
  mode: 'any' | 'allowlist';
  payees?: string[];
}

export interface ActionGrant {
  id: string;
  workspaceId: string;
  requesterId: string;
  connectorKind: string;
  actionName: string;
  verb: string;
  grantedAt: string;
  grantedBy: string;
  approvalId?: string;
  expiresAt?: string;
  revokedAt?: string;
  revokeReason?: string;
  /** 'auto' = a grant implied by an approval; 'signed' = an explicitly
   *  authorized mandate. A capped row is always 'signed' (DB CHECK). */
  source: 'auto' | 'signed';
  /** Budget envelope — present only on a mandate (source='signed'). */
  amountCap?: number; // max per single payment
  windowCap?: number; // max per window
  windowKind?: 'day' | 'week' | 'month';
  windowStarted?: string;
  consumed: number; // running total within the current window
  currency?: string;
  payeeMatch?: PayeeMatch;
  authorizedBy?: string;
}

interface ActionGrantDbRow {
  id: string;
  workspace_id: string;
  requester_id: string;
  connector_kind: string;
  action_name: string;
  verb: string;
  granted_at: Date | string;
  granted_by: string;
  approval_id: string | null;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  revoke_reason: string | null;
  source: string;
  amount_cap: string | number | null; // pg returns numeric as string
  window_cap: string | number | null;
  window_kind: string | null;
  window_started: Date | string | null;
  consumed: string | number;
  currency: string | null;
  payee_match: PayeeMatch | null; // jsonb
  authorized_by: string | null;
}

const iso = (v: Date | string | null | undefined): string | undefined => {
  if (v == null) return undefined;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
};

const num = (v: string | number | null | undefined): number | undefined =>
  v == null ? undefined : Number(v);

function toGrant(r: ActionGrantDbRow): ActionGrant {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    requesterId: r.requester_id,
    connectorKind: r.connector_kind,
    actionName: r.action_name,
    verb: r.verb,
    grantedAt: iso(r.granted_at)!,
    grantedBy: r.granted_by,
    ...(r.approval_id ? { approvalId: r.approval_id } : {}),
    ...(iso(r.expires_at) ? { expiresAt: iso(r.expires_at) } : {}),
    ...(iso(r.revoked_at) ? { revokedAt: iso(r.revoked_at) } : {}),
    ...(r.revoke_reason ? { revokeReason: r.revoke_reason } : {}),
    source: r.source === 'signed' ? 'signed' : 'auto',
    ...(num(r.amount_cap) != null ? { amountCap: num(r.amount_cap) } : {}),
    ...(num(r.window_cap) != null ? { windowCap: num(r.window_cap) } : {}),
    ...(r.window_kind ? { windowKind: r.window_kind as 'day' | 'week' | 'month' } : {}),
    ...(iso(r.window_started) ? { windowStarted: iso(r.window_started) } : {}),
    consumed: num(r.consumed) ?? 0,
    ...(r.currency ? { currency: r.currency } : {}),
    ...(r.payee_match ? { payeeMatch: r.payee_match } : {}),
    ...(r.authorized_by ? { authorizedBy: r.authorized_by } : {}),
  };
}

const SELECT_COLS = `id, workspace_id, requester_id, connector_kind, action_name,
  verb, granted_at, granted_by, approval_id, expires_at, revoked_at, revoke_reason,
  source, amount_cap, window_cap, window_kind, window_started, consumed, currency,
  payee_match, authorized_by`;

/** A mandate spend that was reserved but never confirmed past the action timeout
 *  — a likely crash-leak the operator should verify at the provider. */
export interface StaleReservation {
  grantId: string;
  dispatchId: string;
  reservedAt: string;
  /** When the sweep surfaced it (set on the "needs attention" list, not the flag-emit). */
  flaggedAt?: string;
  requesterId: string;
  amount: number | null;
  currency?: string;
  payee?: string;
  connectorKind?: string;
}

/** One payment in the workspace-wide payments feed (a positive grant_debit, with
 *  the mandate + acting agent it belongs to). */
export interface WorkspacePayment {
  id: string;
  grantId: string;
  requesterId: string;
  amount: number;
  currency?: string;
  payee?: string;
  connectorKind: string;
  actionName: string;
  createdAt: string;
  reversed: boolean;
}

/** One settled (or reversed) payment a mandate made — the spend-ledger row. */
export interface DebitRecord {
  id: string;
  amount: number;
  currency?: string;
  payee?: string;
  connectorKind: string;
  actionName: string;
  createdAt: string;
  reversed: boolean;
}

/** The standing-grant + mandate persistence contract (SERVICE-ARCHITECTURE-CANONICAL §7).
 *  `ActionGrantRepository` (the Postgres class below) implements it; consumers
 *  (actionDispatcher, ActionApprovalService, ApprovalSweepScheduler) TYPE their
 *  dependency as this interface. The class name is retained (not Postgres-prefixed)
 *  so the existing construction sites stay stable; the interface carries the
 *  `Contract` suffix to disambiguate from the implementing class. Pure TS — the
 *  DTO types it references are data shapes, no pg/express. */
export interface ActionGrantRepositoryContract {
  findActive(args: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
  }): Promise<ActionGrant | null>;

  create(input: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
    grantedBy: string;
    approvalId?: string;
    expiresAt?: string;
  }): Promise<ActionGrant>;

  revoke(args: { grantId: string; revokedBy: string; reason?: string }): Promise<ActionGrant | null>;

  revokeByApproval(args: { approvalId: string; revokedBy: string; reason?: string }): Promise<string[]>;

  listActive(args: { workspaceId: string; requesterId?: string }): Promise<ActionGrant[]>;

  createSignedMandate(input: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
    grantedBy: string;
    authorizedBy: string;
    amountCap?: number;
    windowCap?: number;
    windowKind?: 'day' | 'week' | 'month';
    currency?: string;
    payeeMatch?: PayeeMatch;
    authHash?: string;
    expiresAt?: string;
  }): Promise<ActionGrant>;

  findActiveMandate(args: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
  }): Promise<ActionGrant | null>;

  tryConsume(args: {
    grantId: string;
    workspaceId: string;
    amount: number;
    dispatchId: string;
    currency?: string;
    payee?: string;
    approvalId?: string;
  }): Promise<
    { ok: true; debitId: string; consumed: number } | { ok: false; reason: string; duplicate?: boolean }
  >;

  reverseConsume(args: {
    grantId: string;
    workspaceId: string;
    amount: number;
    dispatchId: string;
    payee?: string;
    approvalId?: string;
  }): Promise<{ reversed: boolean; debitId?: string }>;

  rolloverDueWindows(): Promise<string[]>;

  confirmDispatch(args: { grantId: string; workspaceId: string; dispatchId: string }): Promise<void>;

  flagStaleReservations(olderThanSeconds: number): Promise<StaleReservation[]>;

  listDebits(grantId: string, limit?: number): Promise<DebitRecord[]>;

  listRecentDebits(workspaceId: string, limit?: number): Promise<WorkspacePayment[]>;

  listFlaggedReservations(workspaceId: string): Promise<StaleReservation[]>;
}

export class ActionGrantRepository implements ActionGrantRepositoryContract {
  constructor(private readonly db: Database) {}

  /** Hot-path lookup — does this agent have an ACTIVE grant for this
   *  (kind, action, verb)? Returns the grant on hit, null on miss. The
   *  partial-unique active-scope index makes this an indexed equality
   *  lookup (very fast). */
  async findActive(args: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
  }): Promise<ActionGrant | null> {
    const r = await this.db.query<ActionGrantDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_grant
        WHERE workspace_id = $1
          AND requester_id = $2
          AND connector_kind = $3
          AND action_name = $4
          AND verb = $5
          AND source = 'auto'
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > now())
        LIMIT 1`,
      [args.workspaceId, args.requesterId, args.connectorKind, args.actionName, args.verb],
    );
    return r.rows[0] ? toGrant(r.rows[0]) : null;
  }

  /** Create a grant on successful approve+execute. Idempotent: a duplicate
   *  INSERT under the partial-unique active-scope index fails 23505; we
   *  translate that to "grant already exists" by re-reading + returning it.
   *  Either way the caller gets back an active grant for the scope. */
  async create(input: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
    grantedBy: string;
    approvalId?: string;
    expiresAt?: string;
  }): Promise<ActionGrant> {
    // id is a uuid (migration 158 column type); DEFAULT gen_random_uuid()
    // handles generation server-side so we don't have to mint client-side.
    try {
      const r = await this.db.query<ActionGrantDbRow>(
        `INSERT INTO workspace.action_grant
           (workspace_id, requester_id, connector_kind, action_name, verb,
            granted_by, approval_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING ${SELECT_COLS}`,
        [
          input.workspaceId,
          input.requesterId,
          input.connectorKind,
          input.actionName,
          input.verb,
          input.grantedBy,
          input.approvalId ?? null,
          input.expiresAt ?? null,
        ],
      );
      return toGrant(r.rows[0]);
    } catch (err) {
      // 23505 = unique_violation — duplicate active grant for this scope.
      // The grant table's partial-unique index makes this structurally
      // impossible at the SQL level; re-read the existing grant.
      const code = (err as { code?: string })?.code;
      if (code === '23505') {
        const existing = await this.findActive(input);
        if (existing) return existing;
      }
      throw err;
    }
  }

  /** Revoke an active grant by id. Records the revoker + reason. Idempotent:
   *  revoking an already-revoked grant returns it unchanged. */
  async revoke(args: {
    grantId: string;
    revokedBy: string;
    reason?: string;
  }): Promise<ActionGrant | null> {
    const r = await this.db.query<ActionGrantDbRow>(
      `UPDATE workspace.action_grant
          SET revoked_at = now(),
              revoke_reason = $2
        WHERE id = $1 AND revoked_at IS NULL
        RETURNING ${SELECT_COLS}`,
      [args.grantId, args.reason ?? `revoked by ${args.revokedBy}`],
    );
    return r.rows[0] ? toGrant(r.rows[0]) : null;
  }

  /** Revoke all active grants tied to a source approval id. Used when an
   *  operator cancels the original approval — the standing grant created
   *  from that approval becomes revoked too (no orphaned standing access). */
  async revokeByApproval(args: {
    approvalId: string;
    revokedBy: string;
    reason?: string;
  }): Promise<string[]> {
    const r = await this.db.query<{ id: string }>(
      `UPDATE workspace.action_grant
          SET revoked_at = now(),
              revoke_reason = $2
        WHERE approval_id = $1 AND revoked_at IS NULL
        RETURNING id`,
      [args.approvalId, args.reason ?? `cascaded from approval cancel by ${args.revokedBy}`],
    );
    return r.rows.map((row) => row.id);
  }

  /** List active grants for an agent (operator UI for the "Granted
   *  permissions" panel). Most-recent-first. */
  async listActive(args: {
    workspaceId: string;
    requesterId?: string;
  }): Promise<ActionGrant[]> {
    const params: unknown[] = [args.workspaceId];
    let where = `workspace_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`;
    if (args.requesterId) {
      params.push(args.requesterId);
      where += ` AND requester_id = $${params.length}`;
    }
    const r = await this.db.query<ActionGrantDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_grant
        WHERE ${where}
        ORDER BY granted_at DESC`,
      params,
    );
    return r.rows.map(toGrant);
  }

  // ── Mandates (a grant WITH a budget — migration 179) ──────────────────────

  /** Create a SIGNED mandate: a capped, explicitly-authorized standing spend
   *  authority. Unlike create() (an auto-grant implied by an approval), a
   *  mandate carries a budget envelope a human signed (step-up auth). The DB
   *  CHECK guarantees a capped row is always source='signed'. */
  async createSignedMandate(input: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
    grantedBy: string;
    authorizedBy: string;
    amountCap?: number;
    windowCap?: number;
    windowKind?: 'day' | 'week' | 'month';
    currency?: string;
    payeeMatch?: PayeeMatch;
    authHash?: string;
    expiresAt?: string;
  }): Promise<ActionGrant> {
    if (input.payeeMatch && input.payeeMatch.mode !== 'any' && input.payeeMatch.mode !== 'allowlist') {
      throw new Error(`unsupported payee_match mode: ${(input.payeeMatch as { mode: string }).mode}`);
    }
    // A mandate must bound spend (else it's unlimited authority) and a window cap
    // is meaningless without a window kind to roll it over. The DB mirrors both.
    if (input.amountCap == null && input.windowCap == null) {
      throw new Error('a mandate needs at least one of amountCap or windowCap');
    }
    if ((input.windowCap == null) !== (input.windowKind == null)) {
      throw new Error('windowCap and windowKind must be set together');
    }
    // window_started anchors the first spend window; computed at creation
    // (day/week/month skew from the DB clock is immaterial for the anchor).
    const windowStarted = input.windowKind ? new Date().toISOString() : null;
    const r = await this.db.query<ActionGrantDbRow>(
      `INSERT INTO workspace.action_grant
         (workspace_id, requester_id, connector_kind, action_name, verb, granted_by,
          source, amount_cap, window_cap, window_kind, window_started, currency,
          payee_match, authorized_by, auth_hash, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'signed',$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
       RETURNING ${SELECT_COLS}`,
      [
        input.workspaceId,
        input.requesterId,
        input.connectorKind,
        input.actionName,
        input.verb,
        input.grantedBy,
        input.amountCap ?? null,
        input.windowCap ?? null,
        input.windowKind ?? null,
        windowStarted,
        input.currency ?? null,
        input.payeeMatch ? JSON.stringify(input.payeeMatch) : null,
        input.authorizedBy,
        input.authHash ?? null,
        input.expiresAt ?? null,
      ],
    );
    return toGrant(r.rows[0]);
  }

  /** Find the active mandate covering this (kind, action, verb) for an agent,
   *  if any. Returns null when there's no signed spend authority — the caller
   *  then falls back to the normal approval hold. */
  async findActiveMandate(args: {
    workspaceId: string;
    requesterId: string;
    connectorKind: string;
    actionName: string;
    verb: string;
  }): Promise<ActionGrant | null> {
    const r = await this.db.query<ActionGrantDbRow>(
      `SELECT ${SELECT_COLS}
         FROM workspace.action_grant
        WHERE workspace_id = $1 AND requester_id = $2 AND connector_kind = $3
          AND action_name = $4 AND verb = $5
          AND source = 'signed'
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > now())
        LIMIT 1`,
      [args.workspaceId, args.requesterId, args.connectorKind, args.actionName, args.verb],
    );
    return r.rows[0] ? toGrant(r.rows[0]) : null;
  }

  /** THE keystone — atomically consume `amount` from a mandate AND append the
   *  immutable debit, in ONE statement. The UPDATE's predicate IS the guard:
   *  it matches only when the mandate is active, the amount is within the
   *  per-tx cap, the window cap won't be breached, and the payee is allowed.
   *  Zero matched rows → the CTE is empty → no debit is inserted → {ok:false}.
   *  Overspend is therefore structurally impossible (no app-level lock, no
   *  TOCTOU) and every consume has exactly one matching ledger row. */
  async tryConsume(args: {
    grantId: string;
    workspaceId: string;
    amount: number;
    dispatchId: string;
    currency?: string;
    payee?: string;
    approvalId?: string;
  }): Promise<
    { ok: true; debitId: string; consumed: number } | { ok: false; reason: string; duplicate?: boolean }
  > {
    // Three guards, ONE atomic statement:
    //   • grant_dispatch INSERT is the idempotency LOCK — a retry of the same
    //     dispatchId hits the PK → ON CONFLICT DO NOTHING → nothing downstream
    //     runs (no double-consume, no double-pay); concurrent attempts can't both
    //     win the lock.
    //   • the SELECT feeding that INSERT (reads action_grant g) IS the cap /
    //     window / currency / payee gate — 0 rows → no lock → no consume → denied.
    //   • on success: consume (UPDATE) + append the debit, both gated on the lock
    //     row, in the same snapshot → overspend stays structurally impossible.
    // A REVERSED dispatch is freed by reverseConsume (it DELETEs the lock), so a
    // genuinely-failed payment stays retryable. Tenant is explicit ($2) + RLS.
    const r = await this.db.query<{ debit_id: string; consumed: string | number }>(
      // CONCURRENCY (money-safety): the cap gate (here) and the consume (upd
      // below) MUST be atomic, or two concurrent dispatches both read a stale
      // `consumed`, both pass the gate, and both apply their increment —
      // overspending the cap by an unbounded amount (PROVEN: 8×60 against a
      // cap of 100 → consumed 480). `locked` takes a FOR UPDATE row lock on the
      // grant FIRST (MATERIALIZED so it runs once, up front), so concurrent
      // consumes of the SAME mandate serialize: each blocks until the prior
      // commits, then re-reads the COMMITTED consumed and gates against it. The
      // gate moves off `action_grant g` onto the locked row `l`. Different
      // mandates (different rows) never block each other, so throughput is
      // unaffected — only same-mandate concurrent payments serialize, which is
      // exactly the invariant ("can't concurrently overspend one mandate").
      `WITH locked AS MATERIALIZED (
         SELECT g.id, g.workspace_id, g.amount_cap, g.window_cap, g.consumed,
                g.currency, g.payee_match
           FROM workspace.action_grant g
          WHERE g.id = $1
            AND g.workspace_id = $2
            AND g.source = 'signed'
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > now())
          FOR UPDATE
       ), disp AS (
         INSERT INTO workspace.grant_dispatch (workspace_id, grant_id, dispatch_id)
         SELECT l.workspace_id, l.id, $4
           FROM locked l
          WHERE (l.amount_cap IS NOT NULL OR l.window_cap IS NOT NULL)
            AND ($3 <= l.amount_cap OR l.amount_cap IS NULL)
            AND (l.window_cap IS NULL OR l.consumed + $3 <= l.window_cap)
            AND (l.currency IS NULL OR l.currency = $5)
            AND (
              l.payee_match IS NULL
              OR l.payee_match->>'mode' = 'any'
              OR ($6::text IS NOT NULL AND l.payee_match->>'mode' = 'allowlist'
                  AND $6::text = ANY (SELECT jsonb_array_elements_text(l.payee_match->'payees')))
            )
         ON CONFLICT (workspace_id, dispatch_id) DO NOTHING
         RETURNING grant_id
       ), upd AS (
         UPDATE workspace.action_grant ag
            SET consumed = ag.consumed + $3
           FROM disp
          WHERE ag.id = disp.grant_id
         RETURNING ag.consumed, ag.workspace_id, ag.connector_kind, ag.action_name, ag.currency, ag.window_started
       ), debit AS (
         INSERT INTO workspace.grant_debit
           (workspace_id, grant_id, amount, currency, payee, connector_kind, action_name,
            approval_id, dispatch_id, window_anchor)
         SELECT workspace_id, $1, $3, COALESCE($5, currency), $7, connector_kind, action_name, $8, $4,
                COALESCE(window_started, now())
           FROM upd
         RETURNING id AS debit_id
       )
       SELECT debit.debit_id, (SELECT consumed FROM upd) AS consumed FROM debit`,
      [
        args.grantId,
        args.workspaceId,
        args.amount,
        args.dispatchId,
        args.currency ?? null,
        args.payee ?? null,
        args.payee ?? null,
        args.approvalId ?? null,
      ],
    );
    if (r.rows[0]) {
      return { ok: true, debitId: r.rows[0].debit_id, consumed: Number(r.rows[0].consumed) };
    }
    // 0 rows → a genuine cap/payee/currency denial OR a retry whose lock already
    // exists (idempotent duplicate). A lock row present = the dispatch already ran
    // and wasn't reversed → "already executed"; absent = a real denial (retryable).
    const dup = await this.db.query<{ ok: boolean }>(
      `SELECT true AS ok FROM workspace.grant_dispatch WHERE workspace_id = $1 AND grant_id = $2 AND dispatch_id = $3 LIMIT 1`,
      [args.workspaceId, args.grantId, args.dispatchId],
    );
    if (dup.rows[0]) return { ok: false, duplicate: true, reason: 'duplicate dispatch — already executed' };
    return { ok: false, reason: await this.diagnoseConsumeFailure(args.grantId, args.amount, args.payee) };
  }

  /** Compensating reversal — restore the budget a tryConsume reserved when the
   *  action it was reserved for FAILED to execute, so a flaky connector can't
   *  permanently eat the cap (and a retry storm can't drain it). The ledger
   *  stays append-only: the reversal is a NEW debit with a NEGATIVE amount, so
   *  SUM(amount) over grant_debit always equals the true net spend, and
   *  `consumed` is decremented (floored at 0). One atomic statement.
   *
   *  IDEMPOTENT: the `restore` decrement is GATED on `del` actually deleting the
   *  dispatch lock (`FROM del WHERE ag.id = del.grant_id`). The grant_dispatch row
   *  is the proof a consume happened and hasn't been reversed — so a SECOND
   *  reverse of the same dispatch (the lock already gone) decrements NOTHING and
   *  writes NO debit, returning reversed:false. Without this gate a double-reverse
   *  decremented `consumed` twice (freeing OTHER dispatches' budget) and wrote a
   *  second negative debit (corrupting the ledger). The DELETE is also the
   *  concurrency serialization point: of two concurrent reverses only one wins it. */
  async reverseConsume(args: {
    grantId: string;
    workspaceId: string;
    amount: number;
    dispatchId: string;
    payee?: string;
    approvalId?: string;
  }): Promise<{ reversed: boolean; debitId?: string }> {
    const r = await this.db.query<{ debit_id: string }>(
      `WITH del AS (
         DELETE FROM workspace.grant_dispatch
          WHERE workspace_id = $2 AND grant_id = $1 AND dispatch_id = $4
         RETURNING grant_id
       ), restore AS (
         UPDATE workspace.action_grant ag
            SET consumed = GREATEST(0, ag.consumed - $3)
           FROM del
          WHERE ag.id = del.grant_id AND ag.workspace_id = $2 AND ag.source = 'signed'
          RETURNING ag.id, ag.workspace_id, ag.connector_kind, ag.action_name, ag.currency, ag.window_started
       )
       INSERT INTO workspace.grant_debit
         (workspace_id, grant_id, amount, currency, payee, connector_kind, action_name,
          approval_id, dispatch_id, window_anchor)
       SELECT workspace_id, id, -$3, currency, $5, connector_kind, action_name, $6, $4,
              COALESCE(window_started, now())
         FROM restore
       RETURNING id AS debit_id`,
      [args.grantId, args.workspaceId, args.amount, args.dispatchId, args.payee ?? null, args.approvalId ?? null],
    );
    return r.rows[0] ? { reversed: true, debitId: r.rows[0].debit_id } : { reversed: false };
  }

  /** Roll over windowed mandates whose current window has elapsed: reset
   *  `consumed` to 0 and re-anchor `window_started` to now, so a fresh budget is
   *  available each period. Run by the ApprovalSweepScheduler. Rolling windows
   *  (`window_started + window_kind`); calendar alignment (reset on the 1st) is
   *  the open D-MAND-1 refinement. Idempotent — a not-yet-due row is left
   *  untouched by the WHERE guard. Returns the ids that rolled over. */
  async rolloverDueWindows(): Promise<string[]> {
    const r = await this.db.query<{ id: string }>(
      `UPDATE workspace.action_grant
          SET consumed = 0, window_started = now()
        WHERE source = 'signed'
          AND window_kind IS NOT NULL
          AND window_started IS NOT NULL
          AND revoked_at IS NULL
          AND window_started + (CASE window_kind
                                  WHEN 'day'   THEN interval '1 day'
                                  WHEN 'week'  THEN interval '1 week'
                                  WHEN 'month' THEN interval '1 month'
                                  ELSE interval '1000 years' END) <= now()
        RETURNING id`,
    );
    return r.rows.map((x) => x.id);
  }

  /** Stamp a reservation CONFIRMED once its payment handler succeeded. This is the
   *  completion signal the leak-detector needs: an unconfirmed dispatch past the
   *  action timeout was either crash-leaked or is genuinely stuck. Best-effort,
   *  fire-and-forget from the dispatcher — a missed confirm only causes a benign
   *  stale-reservation flag for the operator, never affects the (already-done)
   *  payment. Idempotent (only sets it once). */
  async confirmDispatch(args: { grantId: string; workspaceId: string; dispatchId: string }): Promise<void> {
    await this.db.query(
      `UPDATE workspace.grant_dispatch
          SET confirmed_at = now()
        WHERE workspace_id = $2 AND grant_id = $1 AND dispatch_id = $3 AND confirmed_at IS NULL`,
      [args.grantId, args.workspaceId, args.dispatchId],
    );
  }

  /** Leak detector: find reservations that committed but never CONFIRMED and are
   *  older than the action could legitimately still be running — i.e. crash-leaked
   *  (or genuinely stuck) mandate spends — and FLAG them (set flagged_at) so each
   *  surfaces to the operator EXACTLY ONCE. We do NOT auto-reverse: post-hoc a
   *  leaked reservation is indistinguishable from a real payment, so reversing
   *  could free already-spent budget. The operator verifies at the provider and
   *  revokes/adjusts. Joins the +reservation debit + the grant for the detail the
   *  alert needs. RLS-scoped (run per workspace by the sweep). */
  async flagStaleReservations(olderThanSeconds: number): Promise<StaleReservation[]> {
    const r = await this.db.query<{
      grant_id: string;
      dispatch_id: string;
      reserved_at: string;
      requester_id: string;
      amount: string | number | null;
      currency: string | null;
      payee: string | null;
      connector_kind: string | null;
    }>(
      `WITH stale AS (
         UPDATE workspace.grant_dispatch d
            SET flagged_at = now()
          WHERE d.confirmed_at IS NULL
            AND d.flagged_at IS NULL
            AND d.created_at < now() - make_interval(secs => $1::int)
          RETURNING d.grant_id, d.dispatch_id, d.created_at
       )
       SELECT s.grant_id, s.dispatch_id, s.created_at AS reserved_at,
              g.requester_id,
              db.amount, db.currency, db.payee, db.connector_kind
         FROM stale s
         JOIN workspace.action_grant g ON g.id = s.grant_id
         LEFT JOIN workspace.grant_debit db
                ON db.grant_id = s.grant_id AND db.dispatch_id = s.dispatch_id AND db.amount > 0`,
      [Math.max(1, Math.floor(olderThanSeconds))],
    );
    return r.rows.map((x) => ({
      grantId: x.grant_id,
      dispatchId: x.dispatch_id,
      reservedAt: typeof x.reserved_at === 'string' ? x.reserved_at : new Date(x.reserved_at).toISOString(),
      requesterId: x.requester_id,
      amount: x.amount == null ? null : typeof x.amount === 'string' ? parseFloat(x.amount) : x.amount,
      currency: x.currency ?? undefined,
      payee: x.payee ?? undefined,
      connectorKind: x.connector_kind ?? undefined,
    }));
  }

  /** Spend ledger for ONE mandate — the operator's audit view. The grant_debit
   *  table is append-only: a consume writes a +amount row; a reverseConsume
   *  writes a matching -amount row with the SAME dispatch_id. So we return one
   *  row per PAYMENT (the positive debits) and flag it `reversed` when a negative
   *  twin exists. RLS scopes to the caller's workspace, so a foreign grant id
   *  simply yields no rows. Newest first, bounded. */
  async listDebits(grantId: string, limit = 100): Promise<DebitRecord[]> {
    const r = await this.db.query<{
      id: string;
      amount: string | number;
      currency: string | null;
      payee: string | null;
      connector_kind: string;
      action_name: string;
      created_at: string;
      reversed: boolean;
    }>(
      `SELECT d.id, d.amount, d.currency, d.payee, d.connector_kind, d.action_name, d.created_at,
              EXISTS (
                SELECT 1 FROM workspace.grant_debit r
                 WHERE r.grant_id = d.grant_id AND r.dispatch_id IS NOT NULL
                   AND r.dispatch_id = d.dispatch_id AND r.amount < 0
              ) AS reversed
         FROM workspace.grant_debit d
        WHERE d.grant_id = $1 AND d.amount > 0
        ORDER BY d.created_at DESC
        LIMIT $2`,
      [grantId, Math.min(Math.max(1, limit), 500)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      amount: typeof x.amount === 'string' ? parseFloat(x.amount) : x.amount,
      currency: x.currency ?? undefined,
      payee: x.payee ?? undefined,
      connectorKind: x.connector_kind,
      actionName: x.action_name,
      createdAt: x.created_at,
      reversed: x.reversed,
    }));
  }

  /** Workspace-wide PAYMENTS feed — every payment any signed mandate made (newest
   *  first), each `reversed`-flagged + carrying the acting agent's principal id so
   *  the UI can name it. Powers the operator's "Payments" view across all mandates.
   *  RLS-scoped + an explicit signed-source join. */
  async listRecentDebits(workspaceId: string, limit = 100): Promise<WorkspacePayment[]> {
    const r = await this.db.query<{
      id: string; grant_id: string; requester_id: string;
      amount: string | number; currency: string | null; payee: string | null;
      connector_kind: string; action_name: string; created_at: string; reversed: boolean;
    }>(
      `SELECT d.id, d.grant_id, g.requester_id, d.amount, d.currency, d.payee,
              d.connector_kind, d.action_name, d.created_at,
              EXISTS (SELECT 1 FROM workspace.grant_debit r
                       WHERE r.grant_id = d.grant_id AND r.dispatch_id IS NOT NULL
                         AND r.dispatch_id = d.dispatch_id AND r.amount < 0) AS reversed
         FROM workspace.grant_debit d
         JOIN workspace.action_grant g ON g.id = d.grant_id AND g.source = 'signed'
        WHERE d.workspace_id = $1 AND d.amount > 0
        ORDER BY d.created_at DESC
        LIMIT $2`,
      [workspaceId, Math.min(Math.max(1, limit), 500)],
    );
    return r.rows.map((x) => ({
      id: x.id,
      grantId: x.grant_id,
      requesterId: x.requester_id,
      amount: typeof x.amount === 'string' ? parseFloat(x.amount) : x.amount,
      currency: x.currency ?? undefined,
      payee: x.payee ?? undefined,
      connectorKind: x.connector_kind,
      actionName: x.action_name,
      createdAt: x.created_at,
      reversed: x.reversed,
    }));
  }

  /** The "needs attention" list: reservations the sweep FLAGGED (flagged_at set)
   *  that are still UNCONFIRMED — i.e. surfaced to the operator but not yet
   *  resolved (Confirm sets confirmed_at; Reverse deletes the row). Both actions
   *  drop a row off this list. Carries the spend detail + flaggedAt. RLS-scoped. */
  async listFlaggedReservations(workspaceId: string): Promise<StaleReservation[]> {
    const r = await this.db.query<{
      grant_id: string; dispatch_id: string; reserved_at: string; flagged_at: string;
      requester_id: string; amount: string | number | null; currency: string | null;
      payee: string | null; connector_kind: string | null;
    }>(
      `SELECT d.grant_id, d.dispatch_id, d.created_at AS reserved_at, d.flagged_at,
              g.requester_id, db.amount, db.currency, db.payee, db.connector_kind
         FROM workspace.grant_dispatch d
         JOIN workspace.action_grant g ON g.id = d.grant_id
         LEFT JOIN workspace.grant_debit db
                ON db.grant_id = d.grant_id AND db.dispatch_id = d.dispatch_id AND db.amount > 0
        WHERE d.workspace_id = $1 AND d.flagged_at IS NOT NULL AND d.confirmed_at IS NULL
        ORDER BY d.created_at ASC`,
      [workspaceId],
    );
    return r.rows.map((x) => ({
      grantId: x.grant_id,
      dispatchId: x.dispatch_id,
      reservedAt: typeof x.reserved_at === 'string' ? x.reserved_at : new Date(x.reserved_at).toISOString(),
      flaggedAt: typeof x.flagged_at === 'string' ? x.flagged_at : new Date(x.flagged_at).toISOString(),
      requesterId: x.requester_id,
      amount: x.amount == null ? null : typeof x.amount === 'string' ? parseFloat(x.amount) : x.amount,
      currency: x.currency ?? undefined,
      payee: x.payee ?? undefined,
      connectorKind: x.connector_kind ?? undefined,
    }));
  }

  /** Why did tryConsume match zero rows? A non-atomic read used only to phrase
   *  the fall-back approval card ("exceeds your €500 cap" vs "payee not on the
   *  allowlist"). Never gates execution — tryConsume already did. */
  private async diagnoseConsumeFailure(
    grantId: string,
    amount: number,
    payee?: string,
  ): Promise<string> {
    const r = await this.db.query<ActionGrantDbRow>(
      `SELECT ${SELECT_COLS} FROM workspace.action_grant WHERE id = $1 LIMIT 1`,
      [grantId],
    );
    const g = r.rows[0] ? toGrant(r.rows[0]) : null;
    if (!g) return 'mandate not found';
    if (g.revokedAt) return 'mandate revoked';
    if (g.expiresAt && new Date(g.expiresAt) <= new Date()) return 'mandate expired';
    if (g.amountCap != null && amount > g.amountCap) {
      return `exceeds the per-payment cap of ${g.amountCap}${g.currency ? ' ' + g.currency : ''}`;
    }
    if (g.windowCap != null && g.consumed + amount > g.windowCap) {
      return `would exceed the per-${g.windowKind ?? 'window'} limit of ${g.windowCap}${g.currency ? ' ' + g.currency : ''} (${g.consumed} already used)`;
    }
    if (payee && g.payeeMatch?.mode === 'allowlist' && !(g.payeeMatch.payees ?? []).includes(payee)) {
      return 'payee is not on the mandate allowlist';
    }
    return 'outside the mandate envelope';
  }
}
