// 🟡 INFRASTRUCTURE LAYER - Global event-trace WebSocket (the live "see everything" tap).
//
// On connect it subscribes to the gateway's normalized AgentEvent stream (activity +
// presence + channel posts) and forwards each event to the browser. Mirrors the
// noServer/upgrade pattern of the other WS services. History backfill is GET /events;
// this socket is live-only and drops events for a backpressured client (dev console).

import { WebSocket, WebSocketServer } from 'ws';
import { Server } from 'http';
import { createLogger } from '@nomik/platform';
import { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import type { WsUpgradeContext } from './upgradeAuth';
import { installWsExpiryGuard } from './installWsExpiryGuard';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'AgentEventsWebSocketService' });

const EVENTS_PATH = '/api/sandbox/events';
const MAX_BUFFERED = 1 << 20; // 1 MB: if the client can't keep up, drop rather than grow unbounded

export class AgentEventsWebSocketService {
  private wss?: WebSocketServer;
  private readonly unsubscribers = new Map<WebSocket, () => void>();

  constructor(private readonly app: AgentMessagingAppService) {}

  initialize(_server: Server): void {
    if (this.wss) return;
    // perMessageDeflate — board provider + connectors panel both ride this
    // socket. Events arrive in bursts (run starts, approval cards), JSON-y
    // and repetitive; fastest zlib preset keeps event-loop cost negligible.
    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 1 },
        threshold: 1024,
      },
    });
    logger.info('ws.events.initialized');
  }

  static matchesPath(pathname: string): boolean {
    return pathname === EVENTS_PATH;
  }

  handleUpgrade(request: any, socket: any, head: any, ctx: WsUpgradeContext): void {
    try {
      this.wss?.handleUpgrade(request, socket, head, (ws) => { installWsExpiryGuard(ws, ctx); this.handleConnection(ws, ctx); });
    } catch (error) {
      logger.error('ws.events.upgrade.error', { err: error instanceof Error ? error.message : String(error) });
      socket.destroy();
    }
  }

  private handleConnection(ws: WebSocket, ctx: WsUpgradeContext): void {
    if (!this.app.isReady()) {
      ws.close(1013, 'messaging transport unavailable');
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() }));
    }
    // Per-event workspace filter. The gateway's `subscribeEvents` fans the
    // global cross-workspace stream (process-global emitter); without filtering
    // here, a member of workspace A would see B's agents' activity.
    //
    // Two-tier filter (BUG.2 fix-forward 2026-05-26):
    //  1. `event.workspaceId` if stamped at the emit site (the watchBoard
    //     KV watchers + future emit sites). Direct match — no lookup.
    //  2. Fallback: resolve via AGENT_WORKSPACE_RESOLVER from `event.agentId`.
    //     This used to be the only path; on a cache miss (post-boot agent,
    //     evicted entry) the resolver returned undefined and the event was
    //     silently dropped → "Approvals waiting on you" dock stayed stale
    //     after approve. The workspaceId stamp closes that whole class.
    //
    // Events with neither workspaceId nor a resolvable agentId stay DROPPED
    // (fail-closed — no cross-tenant leak). Update emit sites to stamp
    // workspaceId so this path goes unused over time.
    const unsubscribe = this.app.subscribeEvents((event) => {
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount >= MAX_BUFFERED) return;
      const eventWs = event.workspaceId
        ?? (event.agentId ? AGENT_WORKSPACE_RESOLVER.get(event.agentId) : undefined);
      if (!eventWs || eventWs !== ctx.workspaceId) return;
      ws.send(JSON.stringify({ type: 'event', event }));
    });
    this.unsubscribers.set(ws, unsubscribe);

    ws.on('close', () => this.cleanup(ws));
    ws.on('error', () => this.cleanup(ws));
    logger.debug('ws.events.connected');
  }

  private cleanup(ws: WebSocket): void {
    const unsubscribe = this.unsubscribers.get(ws);
    if (unsubscribe) {
      unsubscribe();
      this.unsubscribers.delete(ws);
    }
    if (ws.readyState === WebSocket.OPEN) ws.close();
  }

  close(): void {
    for (const unsubscribe of this.unsubscribers.values()) unsubscribe();
    this.unsubscribers.clear();
    this.wss?.close();
  }
}
