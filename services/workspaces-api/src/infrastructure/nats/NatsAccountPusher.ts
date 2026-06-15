// 🟡 INFRASTRUCTURE LAYER - WS-ISO PR4 P3 (NATS-Based Resolver push path).
//
// The broker now runs with `resolver: { type: full }` (per spec
// docs/specs/WS-ISO-NATS-ACCOUNTS.md §"Updated Phase 2a config"). Workspace
// account JWTs are NO LONGER pulled by the broker via HTTP — they must be
// PUSHED into the resolver via `$SYS.REQ.CLAIMS.UPDATE` over a NATS connection
// authenticated as the SYS account. This class is that push path.
//
// Mirror shape of NatsWorkspaceEraser (which pushes the inverse —
// $SYS.REQ.CLAIMS.DELETE — for GDPR erase). Both rely on the same SYS-account
// connection pattern; both decode the broker's JSON envelope reply the same way.
//
// Concurrency: keep one transient SYS connection per push call (open → push →
// drain). This is the simplest correct shape — pushes are infrequent (workspace
// create + one-shot startup backfill), so a long-lived pooled connection would
// add lifecycle complexity (re-auth on rotated SYS creds, reconnect storms on
// broker restart) for ~no perf win.

import { Database, generateUser, systemClaimsUserPermissions, withSuperuserClient, natsConnectionDefaults } from '@nomik/platform';
import { connect, credsAuthenticator, StringCodec } from 'nats';
import type { NatsConnection } from 'nats';

export interface NatsAccountPusherConfig {
  /** System account NKey seed (`SA…`). Mints the user that publishes on
   *  `$SYS.REQ.CLAIMS.UPDATE`. Required — without it pushes are skipped. */
  systemAccountSeed?: string;
}

export interface PushResult {
  pushed: number;
  skipped: number;
  errors: string[];
}

export class NatsAccountPusher {
  constructor(
    private readonly db: Database,
    private readonly servers: string,
    private readonly config: NatsAccountPusherConfig = {}
  ) {}

  /** Push a single account JWT into the broker. The broker's full resolver
   *  validates the operator signature, stores in /data/jwt + memory, and
   *  starts admitting clients signed by this account on next connect. */
  async pushOne(accountJwt: string, label: string): Promise<void> {
    const { systemAccountSeed } = this.config;
    if (!systemAccountSeed) {
      throw new Error('NATS_SYS_ACCOUNT_SEED not configured — cannot push account JWT to broker');
    }
    // Least-privilege (AUDIT-3): only issues $SYS.REQ.CLAIMS.UPDATE.
    const sysUser = await generateUser(systemAccountSeed, `pusher:${label}`, {
      name: `pusher-${label}`,
      permissions: systemClaimsUserPermissions(),
    });

    let nc: NatsConnection | undefined;
    try {
      nc = await connect({
        ...natsConnectionDefaults(),
        servers: this.servers,
        name: `nats-account-pusher-${label}`,
        authenticator: credsAuthenticator(new TextEncoder().encode(sysUser.creds)),
        timeout: 5000,
      });
      const sc = StringCodec();
      const reply = await nc.request('$SYS.REQ.CLAIMS.UPDATE', sc.encode(accountJwt), {
        timeout: 5000,
      });
      const body = sc.decode(reply.data);
      const parsed = safeJson(body);
      // The full resolver replies with `{ data: { code: 200, account: "<pubkey>" } }`
      // on success. Older versions returned `{ code: 200 }` at the top level.
      // Tolerate either shape.
      const code = parsed?.code ?? parsed?.data?.code;
      if (code !== 200) {
        throw new Error(`broker rejected $SYS.REQ.CLAIMS.UPDATE: ${body.slice(0, 300)}`);
      }
    } finally {
      if (nc) await nc.drain().catch(() => undefined);
    }
  }

  /** One-shot startup backfill: scan PG for every workspace with a stored
   *  account JWT, push each into the broker. Idempotent — pushing an existing
   *  account JWT is a no-op for the full resolver if the JWT hasn't changed.
   *  Returns counts so the boot log can surface the result without a per-row
   *  log line per workspace. */
  async backfillFromDatabase(): Promise<PushResult> {
    const result: PushResult = { pushed: 0, skipped: 0, errors: [] };
    if (!this.config.systemAccountSeed) {
      // Quiet skip — operator may have wired the env vars in a follow-up but
      // doesn't want the pusher running yet (legitimate during phased rollout).
      result.skipped = -1;
      return result;
    }

    // Cross-tenant enumeration via SUPERUSER_DATABASE_URL (app role is
    // NOSUPERUSER NOBYPASSRLS — no-context query returns 0 rows). Quiet skip
    // when unset; identical pattern to CostConsumer + DigestScheduler.
    const rows = await withSuperuserClient((c) =>
      c.query<{ id: string; jwt: string }>(
        `SELECT id, nats_account_jwt AS jwt
         FROM workspace.workspaces
         WHERE nats_account_jwt IS NOT NULL
           AND is_archived = false`
      )
    );
    if (rows === null) {
      result.skipped = -1;
      return result;
    }
    if (rows.rows.length === 0) return result;

    // One SYS connection covers the whole pass — opening per-row would
    // multiply boot time by N workspaces.
    const sysUser = await generateUser(this.config.systemAccountSeed, 'pusher:backfill', {
      name: 'pusher-backfill',
      permissions: systemClaimsUserPermissions(),
    });

    let nc: NatsConnection | undefined;
    try {
      nc = await connect({
        ...natsConnectionDefaults(),
        servers: this.servers,
        name: 'nats-account-pusher-backfill',
        authenticator: credsAuthenticator(new TextEncoder().encode(sysUser.creds)),
        timeout: 5000,
      });
      const sc = StringCodec();
      for (const row of rows.rows) {
        try {
          const reply = await nc.request('$SYS.REQ.CLAIMS.UPDATE', sc.encode(row.jwt), {
            timeout: 5000,
          });
          const body = sc.decode(reply.data);
          const parsed = safeJson(body);
          const code = parsed?.code ?? parsed?.data?.code;
          if (code === 200) {
            result.pushed++;
          } else {
            result.errors.push(`ws=${row.id}: ${body.slice(0, 200)}`);
          }
        } catch (e) {
          result.errors.push(`ws=${row.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } finally {
      if (nc) await nc.drain().catch(() => undefined);
    }

    return result;
  }
}

function safeJson(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
