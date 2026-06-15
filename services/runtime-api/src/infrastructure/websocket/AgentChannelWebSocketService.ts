// 🟡 INFRASTRUCTURE LAYER - Channel transcript WebSocket (live Slack-style stream).
//
// On connect, subscribes to a channel's live message events from the gateway and forwards
// each ChannelMessage to the browser. Covers operator posts, agent channel replies, and
// agent→operator DM replies (the gateway emits all three).

import { WebSocket, WebSocketServer } from 'ws';
import { Server } from 'http';
import { URL } from 'url';
import { createLogger } from '@nomik/platform';
import { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';
import type { WsUpgradeContext } from './upgradeAuth';
import { redactChannelMessageForViewer } from '../messaging/messageVisibility';
import { installWsExpiryGuard } from './installWsExpiryGuard';
import { appEnv } from '../config/environment';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'AgentChannelWebSocketService' });

// Per-client buffered-send ceiling. When the kernel can't drain frames as fast as we
// publish (slow link, throttled tab, dead client), `ws.bufferedAmount` grows. Channel
// transcripts MUST be totally ordered (UI sorts by seq), so we cannot silently drop
// a frame like the activity firehose does — close the slow client with code 1008.
// The browser pool reconnects with exponential backoff (sharedWebSocket.ts:18-20)
// and resyncs from REST history. 1 MB matches AgentChannelActivityWebSocketService:32.
// Env override for prod tuning without redeploy: WS_CHANNEL_MAX_BUFFERED.
// PERF-HOT-PATH §5.1, D-PERF-3/4.
const MAX_BUFFERED = appEnv.ws.channelMaxBuffered;
const WS_POLICY_VIOLATION = 1008;

const CHANNEL_PATH_RE = /^\/api\/sandbox\/channels\/([^/]+)\/stream$/;
const CHANNEL_ID_RE = /^[A-Za-z0-9._-]{1,160}$/;

export class AgentChannelWebSocketService {
  private wss?: WebSocketServer;
  private readonly unsubscribers = new Map<WebSocket, () => void>();

  constructor(private readonly app: AgentMessagingAppService) {}

  initialize(_server: Server): void {
    if (this.wss) return;
    // perMessageDeflate — per-frame gzip negotiated at the WS handshake. JSON
    // channel frames (50-2000 bytes) compress 60-80%. `level: 1` is the fastest
    // zlib preset (~5× faster than the default 6 for ~5-10% worse ratio);
    // worth it for a 50 Hz streaming socket on the event loop. `threshold:
    // 1024` skips compression for tiny frames where the dictionary overhead
    // would dominate. Browsers negotiate automatically — old clients that
    // don't advertise the extension stay uncompressed transparently.
    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 1 },
        threshold: 1024,
      },
    });
    logger.info('ws.channel.initialized');
  }

  static matchesPath(pathname: string): boolean {
    return CHANNEL_PATH_RE.test(pathname);
  }

  private extractChannelId(pathname: string): string | null {
    const m = pathname.match(CHANNEL_PATH_RE);
    return m ? decodeURIComponent(m[1]) : null;
  }

  handleUpgrade(request: any, socket: any, head: any, ctx: WsUpgradeContext): void {
    try {
      const url = new URL(request.url, `http://${request.headers.host}`);
      const channelId = this.extractChannelId(url.pathname);
      if (!channelId || !CHANNEL_ID_RE.test(channelId)) {
        socket.destroy();
        return;
      }
      // Cross-tenant guard. The upgrade authorizer proved caller membership of
      // ctx.workspaceId; verify the channel itself lives in that workspace
      // before subscribing. Async lookup happens before handing the socket to
      // ws — on failure we destroy the socket rather than upgrading to a dead
      // connection. Legacy channels with no workspaceId (pre-WS-ISO) are
      // admitted to avoid silently dropping pre-existing groups — matches the
      // gateway's listChannels behavior at NatsAgentMessagingGateway:919.
      (async () => {
        const channel = await this.app.getChannel(channelId).catch(() => null);
        if (!channel) {
          socket.destroy();
          return;
        }
        if (channel.workspaceId && channel.workspaceId !== ctx.workspaceId) {
          socket.destroy();
          return;
        }
        this.wss?.handleUpgrade(request, socket, head, (ws) => { installWsExpiryGuard(ws, ctx); this.handleConnection(ws, channelId, ctx); });
      })().catch(() => socket.destroy());
    } catch (error) {
      logger.error('ws.channel.upgrade.error', { err: error instanceof Error ? error.message : String(error) });
      socket.destroy();
    }
  }

  private handleConnection(ws: WebSocket, channelId: string, ctx: WsUpgradeContext): void {
    if (!this.app.isReady()) {
      ws.close(1013, 'messaging transport unavailable');
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'connected', channelId, timestamp: new Date().toISOString() }));
    }
    // Per-message filter — defense-in-depth on top of the upgrade-time channel
    // workspace check. The gateway's emitter fans channel messages across all
    // workspaces (process-global EventEmitter); rejecting any frame whose
    // channel no longer maps to ctx.workspaceId prevents a leak if the channel
    // is re-keyed mid-connection. Cached lookup: stale by at most one frame.
    let kicked = false;
    const unsubscribe = this.app.subscribeChannel(ctx.workspaceId, channelId, (_id, message, rawFrame) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (kicked) return;
      // PERF-HOT-PATH §5.1 — backpressure-kick: an unbounded send buffer behind
      // ONE slow client starves CPU + allocations for every fast client on the
      // same channel (the gateway fans the same JSON to all of them). Close +
      // log; the browser reconnects with backoff and resyncs from REST history.
      if (ws.bufferedAmount >= MAX_BUFFERED) {
        kicked = true;
        logger.warn('ws.channel.backpressure-kick', {
          workspaceId: ctx.workspaceId,
          channelId,
          bufferedAmount: ws.bufferedAmount,
        });
        try { ws.close(WS_POLICY_VIOLATION, 'slow client'); } catch { /* already closing */ }
        return;
      }
      // next-UX P1 (S3) — per-viewer scoped-message filter. The shared `rawFrame` was serialized
      // ONCE for the whole channel (PERF-HOT-PATH §5.1), so it carries the full body for everyone;
      // a viewer who can't see a scoped row must get a per-viewer placeholder frame, NEVER the
      // shared one. redact returns the SAME message ref for visible/channel-wide/system rows
      // (the fast path: forward the pre-serialized frame untouched); only a scoped row this viewer
      // can't see allocates a new (redacted) object → serialize a placeholder frame for it alone.
      const redacted = redactChannelMessageForViewer(message, ctx.principalId);
      if (redacted === message) { ws.send(rawFrame); return; }
      ws.send(JSON.stringify({ type: 'message', message: redacted }));
    });
    this.unsubscribers.set(ws, unsubscribe);

    ws.on('close', () => this.cleanup(ws));
    ws.on('error', () => this.cleanup(ws));
    logger.debug('ws.channel.connected', { channelId });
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
