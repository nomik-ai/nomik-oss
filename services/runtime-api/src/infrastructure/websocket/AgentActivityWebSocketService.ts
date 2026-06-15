// 🟡 INFRASTRUCTURE LAYER - Agent Activity WebSocket (live "what's happening now" feed).
//
// Mirrors TerminalWebSocketService's noServer/upgrade pattern. On connect it (1) replays
// the durable AGENT_ACTIVITY history (optionally from ?since) so what the operator was
// watching survives a refresh, then (2) subscribes to the agent's live activity tap —
// one continuous replay-then-tail stream (AGENT-NATS-PROTOCOL Appendix D.1). The data was
// always durable (7d JetStream); previously the socket only read the live core pub/sub.

import { WebSocket, WebSocketServer } from 'ws';
import { Server } from 'http';
import { URL } from 'url';
import { createLogger } from '@nomik/platform';
import { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { makeActivityChannelFilter } from '../messaging/activityChannelFilter';
import type { WsUpgradeContext } from './upgradeAuth';
import { installWsExpiryGuard } from './installWsExpiryGuard';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'AgentActivityWebSocketService' });

const ACTIVITY_PATH_RE = /^\/api\/sandbox\/agents\/([^/]+)\/activity$/;
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export class AgentActivityWebSocketService {
  private wss?: WebSocketServer;
  private readonly unsubscribers = new Map<WebSocket, () => void>();

  constructor(private readonly app: AgentMessagingAppService) {}

  initialize(_server: Server): void {
    if (this.wss) return;
    // perMessageDeflate — see AgentChannelActivityWebSocketService for the
    // rationale. Same trade: streaming activity frames are JSON-y and
    // repetitive, so even zlib level 1 nets 60-80% wire reduction.
    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 1 },
        threshold: 1024,
      },
    });
    logger.info('ws.activity.initialized');
  }

  static matchesPath(pathname: string): boolean {
    return ACTIVITY_PATH_RE.test(pathname);
  }

  private extractAgentId(pathname: string): string | null {
    const m = pathname.match(ACTIVITY_PATH_RE);
    return m ? decodeURIComponent(m[1]) : null;
  }

  handleUpgrade(request: any, socket: any, head: any, ctx: WsUpgradeContext): void {
    try {
      const url = new URL(request.url, `http://${request.headers.host}`);
      const agentId = this.extractAgentId(url.pathname);
      if (!agentId || !AGENT_ID_RE.test(agentId)) {
        socket.destroy();
        return;
      }
      // Cross-tenant guard. The upgrade authorizer proved the caller is a member
      // of ctx.workspaceId; this proves the *agent* lives there too. Use
      // getOrLoad (async + PG-backed) rather than the sync .get — the resolver
      // cache has a 60s TTL, so a sync miss after expiry would falsely reject
      // a legit reconnect for an agent the user just wasn't actively running.
      // Unknown agentIds (no PG row either) fail closed.
      (async () => {
        let agentWs: string | undefined;
        try { agentWs = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId); }
        catch { agentWs = undefined; }
        if (!agentWs || agentWs !== ctx.workspaceId) {
          socket.destroy();
          return;
        }
        // ?since=<ISO> lets a reconnecting client resume exactly where it left
        // off (replay only newer events); absent = replay the recent tail.
        const since = url.searchParams.get('since') || undefined;
        // D-ACT-CHANNEL-SCOPE — ?channelId=<id> scopes the stream to one channel.
        // When set, BOTH the replay backfill AND the live tail filter out events
        // whose `channel` field doesn't match — the channel-timeline UI sees only
        // this channel's turns, not the agent's work in other channels. Events
        // without a `channel` field are LIFECYCLE events (worker_start, persona_*,
        // runtime_identity, control-plane standby/wake) and are ALWAYS forwarded
        // — they belong to the agent globally, not any channel. Channel-id format
        // matches the gateway's `Channel.id` (dm.<a>.<b>, channel.global, grp.<uuid>).
        const channelId = url.searchParams.get('channelId') || undefined;
        this.wss?.handleUpgrade(request, socket, head, (ws) => { installWsExpiryGuard(ws, ctx); this.handleConnection(ws, agentId, since, channelId); });
      })().catch(() => socket.destroy());
    } catch (error) {
      logger.error('ws.activity.upgrade.error', { err: error instanceof Error ? error.message : String(error) });
      socket.destroy();
    }
  }

  private makeChannelFilter(channelId?: string): ((line: string) => boolean) {
    return makeActivityChannelFilter(channelId);
  }

  private handleConnection(ws: WebSocket, agentId: string, sinceISO?: string, channelId?: string): void {
    if (!this.app.isReady()) {
      ws.close(1013, 'messaging transport unavailable');
      return;
    }

    this.send(ws, { type: 'connected', agentId, timestamp: new Date().toISOString() });
    ws.on('close', () => this.cleanup(ws));
    ws.on('error', () => this.cleanup(ws));

    const passesChannelFilter = this.makeChannelFilter(channelId);

    // Replay-then-tail (App D.1): backfill durable history first, THEN go live.
    // The replay lines are byte-identical to live lines, so the client sees one
    // continuous ordered stream across the reload boundary.
    void (async () => {
      try {
        const replay = await this.app.getAgentActivityReplay(agentId, { sinceISO, limit: 200 });
        for (const line of replay) {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (!passesChannelFilter(line)) continue;
          ws.send(line);
        }
      } catch {
        // best-effort backfill — never block going live on a replay hiccup
      }
      if (ws.readyState !== WebSocket.OPEN) return; // closed during backfill
      const unsubscribe = this.app.subscribeActivity(agentId, (line: string) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!passesChannelFilter(line)) return;
        ws.send(line);
      });
      this.unsubscribers.set(ws, unsubscribe);
    })();

    logger.debug('ws.activity.connected', { agentId, channelId: channelId ?? undefined });
  }

  private cleanup(ws: WebSocket): void {
    const unsubscribe = this.unsubscribers.get(ws);
    if (unsubscribe) {
      unsubscribe();
      this.unsubscribers.delete(ws);
    }
    if (ws.readyState === WebSocket.OPEN) ws.close();
  }

  private send(ws: WebSocket, obj: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  close(): void {
    for (const unsubscribe of this.unsubscribers.values()) unsubscribe();
    this.unsubscribers.clear();
    this.wss?.close();
  }
}
