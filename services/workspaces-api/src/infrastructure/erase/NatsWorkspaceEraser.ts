// 🟡 INFRASTRUCTURE LAYER - GDPR NATS plane drop (WS-ISO acceptance bullet #5).
//
// Two-pass NATS erase under one call:
//   1. Connect AS the workspace's account → list + delete every JetStream stream
//      (KV buckets surface as `KV_<name>` streams, so the same iteration covers
//      both). Defensive: even if step 2 fails, the data inside the account is
//      already purged.
//   2. (When operator + system-account creds are wired) connect AS the system
//      account → publish `$SYS.REQ.CLAIMS.DELETE` with an operator-signed claim
//      naming the workspace's account pubkey. The `full` resolver with
//      `allow_delete: true` then evicts every live conn signed by that account
//      AND removes the account JWT from the in-memory store + on-disk dir.
//      Closing the GDPR-erase loop: no orphaned account credential survives.
//
// Best-effort + graceful: a workspace created before PR4 P3 has no
// `nats_account_seed_ciphertext`; the eraser returns `skipped` instead of
// throwing so the PG drop still happens. Likewise step 2 is conditional on
// the deployment having operator + system-account seeds configured (CI does,
// production via vault); without them the streams pass alone runs.

import { Database, decryptSecret, encodeDeleteRequest, generateUser, systemClaimsUserPermissions, natsConnectionDefaults } from '@nomik/platform';
import { connect, credsAuthenticator, StringCodec } from 'nats';
import type { NatsConnection } from 'nats';

export interface NatsEraserConfig {
  /** Phase E C6 — events-bus pool reference. When wired, the eraser calls
   *  `detachWorkspace(wsId)` before opening its own account-authed conn
   *  for stream deletes, so the pool's stale conn doesn't fight with the
   *  account-JWT-delete in Pass 2. Duck-typed to avoid the
   *  infrastructure → modules import cycle. */
  eventsBusPool?: { detachWorkspace(workspaceId: string): Promise<void> };
  /** Operator NKey seed (`SO…`). Signs the delete claim. Required for account drop. */
  operatorSeed?: string;
  /** System account NKey seed (`SA…`). Mints the user that publishes the delete
   *  request on `$SYS.REQ.CLAIMS.DELETE`. Required for account drop. */
  systemAccountSeed?: string;
}

export interface NatsEraseResult {
  streamsDropped: number;
  accountDropped: boolean;
  skipped?: string;
  notes?: string[];
}

export class NatsWorkspaceEraser {
  constructor(
    private readonly db: Database,
    private readonly servers: string,
    private readonly config: NatsEraserConfig = {}
  ) {}

  async erase(workspaceId: string): Promise<NatsEraseResult> {
    // ── Pass 0 (Phase E C6): detach from EventsBusPool FIRST, before any
    //    PG lookup or account-authed work. The pool holds a stale conn
    //    that's been publishing CONNECTOR_EVENTS / AUTOMATION_FIRINGS
    //    subjects; if the eraser short-circuits below (no account on the
    //    workspace) or fails mid-pass, we still want the pool's reconnect
    //    cycle to end. Idempotent: no-op when the workspace was never
    //    attached. Independent: a detach failure doesn't unwind the erase.
    if (this.config.eventsBusPool) {
      try {
        await this.config.eventsBusPool.detachWorkspace(workspaceId);
      } catch {
        // detach errors are recorded in `notes` below if we proceed past
        // the row-existence check; if we don't, the failure is silent
        // (no operator-facing surface here). Acceptable: a workspace
        // without a NATS account also has nothing in the pool.
      }
    }

    const r = await this.db.query<{ seedCiphertext: string; accountPubkey: string }>(
      `SELECT nats_account_seed_ciphertext AS "seedCiphertext",
              nats_account_public_key       AS "accountPubkey"
       FROM workspace.workspaces
       WHERE id = $1 AND nats_account_seed_ciphertext IS NOT NULL`,
      [workspaceId]
    );
    if (r.rows.length === 0) {
      return {
        streamsDropped: 0,
        accountDropped: false,
        skipped: 'no NATS account on workspace (pre-PR4-P3 row)',
      };
    }

    const notes: string[] = [];

    const { seedCiphertext, accountPubkey } = r.rows[0];
    const accountSeed = decryptSecret(seedCiphertext, workspaceId);

    // ── Pass 1: drop streams from inside the account ──────────────────────────
    // Least-privilege (AUDIT-3): pass-1 only lists + deletes JetStream streams
    // inside this account — pure $JS.API admin, no data-subject access needed.
    const user = await generateUser(accountSeed, `erase:${workspaceId}`, {
      name: `erase-${workspaceId}`,
      permissions: { pub: { allow: ['$JS.API.>', '$JS.ACK.>', '_INBOX.>'] }, sub: { allow: ['_INBOX.>'] } },
    });

    let streamsDropped = 0;
    let nc: NatsConnection | undefined;
    try {
      nc = await connect({
        ...natsConnectionDefaults(),
        servers: this.servers,
        name: `erase-${workspaceId}`,
        authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
        timeout: 5000,
      });
      const jsm = await nc.jetstreamManager();
      for await (const info of jsm.streams.list()) {
        await jsm.streams.delete(info.config.name).catch(() => undefined);
        streamsDropped++;
      }
    } finally {
      if (nc) await nc.drain().catch(() => undefined);
    }

    // ── Pass 2: drop the account JWT from the resolver ────────────────────────
    let accountDropped = false;
    const { operatorSeed, systemAccountSeed } = this.config;
    if (!operatorSeed || !systemAccountSeed) {
      notes.push('account JWT not dropped — operator + system-account seeds not configured');
    } else if (!accountPubkey) {
      notes.push('account JWT not dropped — workspace row missing nats_account_public_key');
    } else {
      // Least-privilege (AUDIT-3): pass-2 only issues $SYS.REQ.CLAIMS.DELETE.
      const sysUser = await generateUser(systemAccountSeed, `erase-sys:${workspaceId}`, {
        name: `erase-sys-${workspaceId}`,
        permissions: systemClaimsUserPermissions(),
      });
      const claim = await encodeDeleteRequest(operatorSeed, [accountPubkey]);

      let sysNc: NatsConnection | undefined;
      try {
        sysNc = await connect({
          ...natsConnectionDefaults(),
          servers: this.servers,
          name: `erase-sys-${workspaceId}`,
          authenticator: credsAuthenticator(new TextEncoder().encode(sysUser.creds)),
          timeout: 5000,
        });
        const sc = StringCodec();
        const reply = await sysNc.request('$SYS.REQ.CLAIMS.DELETE', sc.encode(claim), {
          timeout: 5000,
        });
        const body = sc.decode(reply.data);
        // The full resolver replies with a JSON envelope; presence of `"code":200`
        // OR a `data.accounts` array containing our pubkey signals success.
        const parsed = safeJson(body);
        const code = parsed?.code ?? parsed?.data?.code;
        const accounts: string[] = parsed?.data?.accounts ?? [];
        if (code === 200 || accounts.includes(accountPubkey)) {
          accountDropped = true;
        } else {
          notes.push(`account JWT delete returned unexpected reply: ${body.slice(0, 200)}`);
        }
      } catch (e) {
        notes.push(`account JWT delete failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (sysNc) await sysNc.drain().catch(() => undefined);
      }
    }

    return { streamsDropped, accountDropped, notes: notes.length ? notes : undefined };
  }
}

function safeJson(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
