// 🟢 OSS-CORE — the open-source NATS connection provider (Seam B, OSS impl).
//
// The Cloud edition gives every workspace its OWN NATS account + connection
// (WorkspaceNatsPool, ee/) — the multi-tenant isolation moat. A self-hosted (OSS)
// deploy talks to a plain NATS server (JetStream enabled, no operator/resolver,
// no per-tenant accounts), so all workspaces share ONE connection and are isolated
// only by subject (`t.<ws>.*`). That is the right trade for a single-operator
// self-host; SELF-HOSTING-SECURITY.md documents that per-tenant account federation
// is a Cloud-only property.
//
// Lifecycle mirrors WorkspaceNatsPool: lazy first-open, bootstrap callbacks fire
// once per distinct workspaceId, drainAll() on shutdown. There is no LRU eviction —
// the single shared connection lives for the process lifetime.

import {
  connect,
  StringCodec,
  type NatsConnection,
  type JetStreamClient,
  type JetStreamManager,
} from 'nats';
import { natsConnectionDefaults, createLogger } from '@nomik/platform';
import type {
  NatsConnectionProvider,
  WorkspaceNats,
  WorkspaceBootstrap,
} from './NatsConnectionProvider';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'SharedNatsConnectionProvider' });

interface SharedConn {
  nc: NatsConnection;
  js: JetStreamClient;
  jsm: JetStreamManager;
}

export class SharedNatsConnectionProvider implements NatsConnectionProvider {
  private readonly sc = StringCodec();
  private readonly bootstraps: WorkspaceBootstrap[] = [];
  // One bundle promise per workspaceId — concurrent .get() for the same workspace
  // share the same in-flight bootstrap, and `has`/`size` reflect active workspaces.
  private readonly handles = new Map<string, Promise<WorkspaceNats>>();
  // The single shared connection promise (in-flight-shared so concurrent first
  // .get()s don't open the broker twice).
  private conn?: Promise<SharedConn>;

  constructor(
    // REQUIRED — the DI container injects appConfig.nats.url (no hidden default,
    // matching WorkspaceNatsPool).
    private readonly servers: string,
  ) {}

  onFirstOpen(bootstrap: WorkspaceBootstrap): void {
    this.bootstraps.push(bootstrap);
  }

  get(workspaceId: string): Promise<WorkspaceNats> {
    if (!workspaceId) throw new Error('SharedNatsConnectionProvider.get requires a workspaceId');
    const cached = this.handles.get(workspaceId);
    if (cached) return cached;
    const fresh = this.open(workspaceId);
    this.handles.set(workspaceId, fresh);
    return fresh.catch((err) => {
      // Don't poison the map on bootstrap failure — let the next call retry.
      this.handles.delete(workspaceId);
      throw err;
    });
  }

  has(workspaceId: string): boolean {
    return this.handles.has(workspaceId);
  }

  size(): number {
    return this.handles.size;
  }

  async drainAll(): Promise<void> {
    this.handles.clear();
    const c = this.conn;
    this.conn = undefined;
    if (!c) return;
    try {
      const { nc } = await c;
      if (!nc.isClosed()) await nc.drain();
    } catch (err) {
      logger.debug('shared NATS drain on shutdown failed', err);
    }
  }

  private ensureConnection(): Promise<SharedConn> {
    if (!this.conn) {
      this.conn = this.connectShared().catch((err) => {
        // Allow a later .get() to retry a failed initial connect.
        this.conn = undefined;
        throw err;
      });
    }
    return this.conn;
  }

  private async connectShared(): Promise<SharedConn> {
    const connectTimeoutMs = Number(process.env.RUNTIME_WS_NATS_CONNECT_TIMEOUT_MS) || 10_000;
    const nc = await connect({
      ...natsConnectionDefaults(),
      servers: this.servers,
      name: 'runtime-api-oss',
      reconnect: true,
      maxReconnectAttempts: -1,
      // Reject (don't hang) if the first connect can't establish — matches the
      // pool's deadlock fix; a dropped connection still reconnects afterwards.
      waitOnFirstConnect: false,
      timeout: connectTimeoutMs,
    });
    const js = nc.jetstream();
    const jsm = await nc.jetstreamManager();
    logger.info('📡 shared NATS connection opened (OSS single-account mode)');
    (async () => {
      for await (const s of nc.status()) {
        logger.debug(`📡 shared NATS status: ${s.type}`);
      }
    })().catch(() => { /* status iterator ends on close */ });
    return { nc, js, jsm };
  }

  private async open(workspaceId: string): Promise<WorkspaceNats> {
    const { nc, js, jsm } = await this.ensureConnection();
    const ws: WorkspaceNats = {
      workspaceId,
      accountPublicKey: '', // no per-tenant account in OSS
      userPublicKey: '',
      connection: () => nc,
      jetstream: () => js,
      manager: () => jsm,
      sc: this.sc,
    };
    for (const bootstrap of this.bootstraps) {
      try {
        await bootstrap(ws);
      } catch (err) {
        logger.warn(`workspace bootstrap failed for ${workspaceId}`, err);
      }
    }
    return ws;
  }
}
