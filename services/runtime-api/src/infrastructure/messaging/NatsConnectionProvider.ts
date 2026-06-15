// 🟢 OSS-CORE — the NATS connection seam (open-core Seam B).
//
// runtime-api serves many workspaces in one process and needs a NATS bundle per
// workspace. HOW that bundle is obtained differs by edition:
//
//   OSS   (SharedNatsConnectionProvider): ONE shared connection to a plain NATS
//         server; every workspace rides the same connection, isolated only by
//         subject (`t.<ws>.*`). No per-tenant accounts, no operator/resolver.
//   Cloud (WorkspaceNatsPool, ee/): a FEDERATED connection per workspace — each
//         workspace is its own NATS account (account-signed user creds), the
//         broker enforces the account boundary at the connection level. This is
//         the multi-tenant isolation moat and is stripped from the OSS build.
//
// Every messaging consumer depends on THIS interface (and the WorkspaceNats /
// WorkspaceBootstrap shapes below), never on the concrete pool — so the cloud
// federation impl can be swapped out of the OSS export. The composition root
// picks the impl via the ee/ factory (createNatsConnectionProvider).

import type {
  NatsConnection,
  JetStreamClient,
  JetStreamManager,
  Codec,
} from 'nats';

/** Per-workspace NATS bundle. Methods are sync because the connection is already
 *  opened by `NatsConnectionProvider.get()`. In Cloud each bundle is account-scoped;
 *  in OSS every bundle wraps the one shared connection (accountPublicKey/userPublicKey
 *  are empty in that case — there is no per-tenant account). */
export interface WorkspaceNats {
  readonly workspaceId: string;
  readonly accountPublicKey: string;
  readonly userPublicKey: string;
  connection(): NatsConnection;
  jetstream(): JetStreamClient;
  manager(): JetStreamManager;
  readonly sc: Codec<string>;
}

/** Side-effect a gateway registers ON FIRST OPEN of a workspace's connection
 *  (heartbeat tap, activity tap, channelctl listener, KV watchers, …). Called
 *  once per workspace per process lifetime (re-fires if a connection is evicted
 *  and reopened). Callers SHOULD be idempotent. */
export type WorkspaceBootstrap = (ws: WorkspaceNats) => Promise<void> | void;

/** The connection authority every messaging consumer depends on. Implemented by
 *  the OSS SharedNatsConnectionProvider and the Cloud WorkspaceNatsPool (ee/). */
export interface NatsConnectionProvider {
  /** Register a per-workspace bootstrap. Multiple callers supported; each fires
   *  sequentially on the first .get() for each workspace. */
  onFirstOpen(bootstrap: WorkspaceBootstrap): void;
  /** Get (or lazily open) the NATS bundle for a workspace. */
  get(workspaceId: string): Promise<WorkspaceNats>;
  /** Is there a live (or being-opened) bundle for this workspace? */
  has(workspaceId: string): boolean;
  /** Current number of cached workspace bundles (surfaced via /health/nats). */
  size(): number;
  /** Drain every cached connection — call on process shutdown. */
  drainAll(): Promise<void>;
}
