// 🟡 INFRASTRUCTURE LAYER - Channel-scoped Agent Activity WebSocket (Wave D).
//
// Replaces N per-agent activity sockets with ONE per-channel socket on the
// frontend. The worker stamps `channel` on every activity event payload
// (D-ACT-CHANNEL-SCOPE), so the backend filters server-side instead of the
// frontend opening N subscriptions and filtering N times.
//
// Mirrors `AgentActivityWebSocketService` (the per-agent endpoint) in shape:
// noServer upgrade pattern, replay-then-tail (App D.1), since cursor, single
// continuous ordered stream across reconnect. Only the subject scope differs.
//
// Path: GET /api/sandbox/channels/{channelId}/activity?since={ISO}
//
// See docs/specs/WORKSPACE-WEB-PERFORMANCE.md §6.4 D1.

import { WebSocket, WebSocketServer } from 'ws';
import { Server } from 'http';
import { URL } from 'url';
import * as Sentry from '@sentry/node';
import { createLogger } from '@nomik/platform';
import { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';
import type { WsUpgradeContext } from './upgradeAuth';
import { installWsExpiryGuard } from './installWsExpiryGuard';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'AgentChannelActivityWebSocketService' });

// Per-client TCP send-buffer ceiling. When the kernel can't drain frames as fast as we publish
// (slow/lossy link, congested mobile network, throttled tab), `ws.bufferedAmount` grows. Without
// a ceiling the queue grows unbounded; with it, we drop the delta. Self-heals via the channel-WS
// committed `ChannelMessage` (D-RFS-2 §2.1: "a dropped delta still self-heals on commit") — the
// final body always arrives. Mirrors `AgentEventsWebSocketService` to keep policy uniform.
const MAX_BUFFERED = 1 << 20; // 1 MB

const CHANNEL_ACTIVITY_PATH_RE = /^\/api\/sandbox\/channels\/([^/]+)\/activity$/;
// Same conservative shape as the per-agent endpoint — `dm.<a>.<b>`,
// `channel.global`, `grp.<uuid>`, plus the synthetic scopes the frontend uses
// for non-chat surfaces (`board.<...>`, `agent.<id>`). The regex is intentionally
// permissive within URL-safe chars; the upgrade auth + channel-membership
// checks downstream are the real gates.
const CHANNEL_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;

export class AgentChannelActivityWebSocketService {
  private wss?: WebSocketServer;
  private readonly unsubscribers = new Map<WebSocket, () => void>();

  constructor(private readonly app: AgentMessagingAppService) {}

  initialize(_server: Server): void {
    if (this.wss) return;
    // perMessageDeflate — the load-bearing fix for streaming. Activity events
    // arrive at ~50/s during a reply (assistant_delta token chunks), each
    // 200-2000 bytes of JSON; compression knocks them to 60-400 bytes on the
    // wire. `level: 1` (fastest zlib) keeps the event-loop cost in the
    // single-digit µs per frame. `threshold: 1024` skips small lifecycle
    // frames (worker_start / persona_*).
    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 1 },
        threshold: 1024,
      },
    });
    logger.info('ws.channel-activity.initialized');
  }

  static matchesPath(pathname: string): boolean {
    return CHANNEL_ACTIVITY_PATH_RE.test(pathname);
  }

  private extractChannelId(pathname: string): string | null {
    const m = pathname.match(CHANNEL_ACTIVITY_PATH_RE);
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
      // The upgrade authorizer already proved the caller is a member of
      // ctx.workspaceId. Channel-level membership isn't gated at the per-agent
      // activity endpoint either (the per-message guards in the channel
      // service handle authoritative scoping); we mirror that here. The
      // workspace-scope is the load-bearing isolation gate.
      const since = url.searchParams.get('since') || undefined;
      this.wss?.handleUpgrade(request, socket, head, (ws) => {
        installWsExpiryGuard(ws, ctx);
        this.handleConnection(ws, ctx.workspaceId, channelId, since);
      });
    } catch (error) {
      logger.error('ws.channel-activity.upgrade.error', { err: error instanceof Error ? error.message : String(error) });
      Sentry.captureException(error, { tags: { path: 'channelActivity.upgrade', wsId: ctx.workspaceId } });
      socket.destroy();
    }
  }

  private handleConnection(ws: WebSocket, workspaceId: string, channelId: string, sinceISO?: string): void {
    if (!this.app.isReady()) {
      ws.close(1013, 'messaging transport unavailable');
      return;
    }

    this.send(ws, { type: 'connected', channelId, timestamp: new Date().toISOString() });
    ws.on('close', () => this.cleanup(ws));
    ws.on('error', () => this.cleanup(ws));

    // Replay-then-tail (App D.1): backfill durable history filtered by channel
    // first, THEN go live. Replay lines are byte-identical to live lines so
    // the client sees one continuous ordered stream across reload boundaries.
    void (async () => {
      try {
        const replay = await this.app.getChannelActivityReplay(workspaceId, channelId, { sinceISO, limit: 200 });
        for (const line of replay) {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(line);
        }
      } catch {
        // best-effort backfill — never block going live on a replay hiccup
      }
      if (ws.readyState !== WebSocket.OPEN) return; // closed during backfill
      // Per-client backpressure: track dropped frames per connection so a noisy log doesn't
      // suppress the signal (logged at warn when first crossed, then sampled).
      let droppedSinceLog = 0;
      const unsubscribe = this.app.subscribeChannelActivity(workspaceId, channelId, (line: string) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (ws.bufferedAmount >= MAX_BUFFERED) {
          droppedSinceLog += 1;
          if (droppedSinceLog === 1 || droppedSinceLog % 100 === 0) {
            logger.warn('ws.channel-activity.backpressure-drop', {
              workspaceId, channelId, bufferedAmount: ws.bufferedAmount, droppedSinceLog,
            });
          }
          return;
        }
        ws.send(line);
      });
      this.unsubscribers.set(ws, unsubscribe);
    })();

    logger.debug('ws.channel-activity.connected', { workspaceId, channelId });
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
