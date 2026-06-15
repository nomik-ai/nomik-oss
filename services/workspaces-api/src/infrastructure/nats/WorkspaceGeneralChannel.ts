// 🟡 INFRASTRUCTURE LAYER — Slack-faithful #general channel lifecycle.
//
// workspaces-api is authoritative for workspace creation + membership; the
// chat-metadata system of record is the per-workspace `CHAT_GROUPS` NATS KV
// bucket inside the workspace's NATS account (see runtime-api's ChannelStore,
// closes CHAT-LEAK). This helper bridges the two: when workspaces-api creates
// a workspace OR adds/removes a member, it directly opens the workspace's
// NATS connection (same per-account pattern as CostConsumer) and writes the
// updated #general channel record.
//
// Why direct write (vs. an event runtime-api subscribes to):
//   - Synchronous semantics — the API response can promise "you're in #general"
//     instead of "eventually you'll be in #general".
//   - Symmetric isolation — every write goes through the workspace's own NATS
//     account (account-boundary-enforced at the broker).
//   - Existing pattern — CostConsumer already opens per-workspace connections
//     from inside workspaces-api; no new architectural primitive.
//
// Best-effort semantics: failures are LOGGED, not raised. A NATS outage at
// workspace-create or member-add shouldn't unwind the PG transaction — the
// membership row is the source of truth; the chat record can be reconciled
// (runtime-api's globalChannel() lazy-creates on first listChannels if
// missing). Operator-visible via the warn log line.

import { connect, credsAuthenticator, StringCodec, type NatsConnection } from 'nats';
import { Database, decryptSecret, generateUser, workspaceScopedUserPermissions, natsConnectionDefaults } from '@nomik/platform';
import type { Logger } from 'winston';

const CHAT_GROUPS_BUCKET = 'CHAT_GROUPS';
const GENERAL_ID = 'global';
const sc = StringCodec();

/** Member of a Channel — mirrors runtime-api's domain.messaging.Channel.Member shape.
 *  `kind: 'human'` carries the principalId; `kind: 'agent'` carries the agent.id. */
export interface GeneralMember {
  readonly id: string;
  readonly kind: 'human' | 'agent';
}

/** Subset of the runtime-api Channel shape we own here. The full Channel type
 *  also has `kind` (channel-kind), `policy`, etc — set to Slack-faithful
 *  defaults on createGeneral; updateChannel from runtime-api can mutate them. */
interface GeneralChannelRecord {
  id: string;
  kind: 'global';
  title: string;
  members: GeneralMember[];
  policy: {
    trigger: 'all' | 'mention';
    maxFanout: number;
    allowAgentCascade: boolean;
    responder: 'all' | 'lead';
  };
  createdAt: string;
  createdBy: string;
  workspaceId: string;
}

const DEFAULT_POLICY: GeneralChannelRecord['policy'] = {
  trigger: 'all',
  maxFanout: 25,
  allowAgentCascade: false,
  // #general is the town square — a plain post reaches every live member, not just the lead.
  // runtime-api's globalChannel() also pins this on read, so legacy records heal forward.
  responder: 'all',
};

export class WorkspaceGeneralChannel {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    // REQUIRED — the container injects appConfig.nats.url. No default on purpose:
    // a hidden fallback is a second config path (this exact field used to read
    // process.env directly and silently bypassed the config system).
    private readonly natsUrl: string,
  ) {}

  /** Create #general at workspace-create with the owner (+ Oracle agent if
   *  seeded) as initial members. Idempotent — re-creating overwrites with the
   *  fresh members list, matching what an admin would expect after a retry. */
  async createGeneral(
    workspaceId: string,
    ownerPrincipalId: string,
    oracleAgentId: string | null,
  ): Promise<void> {
    const members: GeneralMember[] = [{ id: ownerPrincipalId, kind: 'human' }];
    if (oracleAgentId) members.push({ id: oracleAgentId, kind: 'agent' });

    const record: GeneralChannelRecord = {
      id: GENERAL_ID,
      kind: 'global',
      title: 'general',
      members,
      policy: DEFAULT_POLICY,
      createdAt: new Date().toISOString(),
      createdBy: ownerPrincipalId,
      workspaceId,
    };

    await this.write(workspaceId, record, 'createGeneral');
  }

  /** Add a member to #general (idempotent — adding the same principal twice
   *  is a no-op). Called from MembershipController.addMember and
   *  InviteController.accept after the workspace_members upsert succeeds. */
  async addToGeneral(
    workspaceId: string,
    principalId: string,
    kind: 'human' | 'agent' = 'human',
  ): Promise<void> {
    await this.mutate(workspaceId, 'addToGeneral', (current) => {
      if (current.members.some((m) => m.id === principalId)) return current; // no-op
      return { ...current, members: [...current.members, { id: principalId, kind }] };
    });
  }

  /** Remove a principal from #general. Idempotent — removing a non-member
   *  is a no-op. Called from MembershipController.removeMember. */
  async removeFromGeneral(workspaceId: string, principalId: string): Promise<void> {
    await this.mutate(workspaceId, 'removeFromGeneral', (current) => {
      const next = current.members.filter((m) => m.id !== principalId);
      if (next.length === current.members.length) return current; // no-op
      return { ...current, members: next };
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  /** Open the workspace's NATS account, run `fn` against the KV handle, drain.
   *  Each call is a fresh short-lived connection — chat-metadata writes are
   *  rare (workspace-create + membership ops), so per-call connect amortizes
   *  cheaper than maintaining a per-process pool here (which would duplicate
   *  runtime-api's WorkspaceNatsPool). */
  private async withWorkspaceKv<T>(
    workspaceId: string,
    label: string,
    fn: (kv: any) => Promise<T>,
  ): Promise<T | null> {
    const r = await this.db.query<{ pubkey: string | null; cipher: string | null }>(
      `SELECT workspace.nats_account_pubkey_by_workspace($1)        AS pubkey,
              workspace.nats_account_seed_cipher_by_workspace($1)   AS cipher`,
      [workspaceId],
    );
    const row = r.rows[0];
    if (!row?.cipher) {
      this.logger.warn(`WorkspaceGeneralChannel.${label}: workspace has no NATS account on file — skipping`, { workspaceId });
      return null;
    }
    const accountSeed = decryptSecret(row.cipher, workspaceId);
    // Least-privilege (AUDIT-3): per-workspace singleton; only touches the
    // CHAT_GROUPS KV bucket. Scoped to this workspace's namespace + JS/KV plumbing.
    const user = await generateUser(accountSeed, `general-channel:${workspaceId}`, {
      name: `chat-meta-${workspaceId}`,
      permissions: workspaceScopedUserPermissions(workspaceId),
    });
    let nc: NatsConnection | undefined;
    try {
      nc = await connect({
        ...natsConnectionDefaults(),
        servers: this.natsUrl,
        name: `chat-meta-${workspaceId}-${label}`,
        authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
        timeout: 5000,
      });
      const kv = await nc.jetstream().views.kv(CHAT_GROUPS_BUCKET, { history: 1 });
      return await fn(kv);
    } finally {
      if (nc) await nc.drain().catch(() => undefined);
    }
  }

  /** Write (or overwrite) the #general record. Caller is responsible for
   *  building the full record (createGeneral) or for read-modify-write
   *  serialization (mutate). */
  private async write(workspaceId: string, record: GeneralChannelRecord, label: string): Promise<void> {
    try {
      await this.withWorkspaceKv(workspaceId, label, async (kv) => {
        await kv.put(GENERAL_ID, sc.encode(JSON.stringify(record)));
      });
    } catch (err) {
      this.logger.warn(`WorkspaceGeneralChannel.${label}: chat-meta write failed (membership PG row still authoritative)`, {
        workspaceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Read-modify-write for member-list mutations. If #general is missing
   *  (legacy workspace pre-fix), this is a no-op — runtime-api's globalChannel
   *  lazy-creates on first read; the member-add will be reflected because
   *  members are seeded from `workspace_members` at lazy-create time. */
  private async mutate(
    workspaceId: string,
    label: string,
    transform: (current: GeneralChannelRecord) => GeneralChannelRecord,
  ): Promise<void> {
    try {
      await this.withWorkspaceKv(workspaceId, label, async (kv) => {
        const entry = await kv.get(GENERAL_ID);
        if (!entry) {
          this.logger.debug(`WorkspaceGeneralChannel.${label}: no persisted #general (lazy-create will pick up new members)`, { workspaceId });
          return;
        }
        let current: GeneralChannelRecord;
        try { current = JSON.parse(sc.decode(entry.value)); }
        catch {
          this.logger.warn(`WorkspaceGeneralChannel.${label}: malformed #general record — skipping`, { workspaceId });
          return;
        }
        const next = transform(current);
        if (next === current) return; // no-op (idempotent path)
        await kv.put(GENERAL_ID, sc.encode(JSON.stringify(next)));
      });
    } catch (err) {
      this.logger.warn(`WorkspaceGeneralChannel.${label}: chat-meta mutate failed (membership PG row still authoritative)`, {
        workspaceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
