// 🟡 INFRASTRUCTURE LAYER — live workspace change feed for the IDE.
//
// Watches the host workspace root with chokidar and pushes structural change events over a WebSocket at
// /api/sandbox/fs/watch, so the IDE's file tree updates as agents create/modify/delete files. The watcher
// is lazy: it only runs while at least one client is connected (no cost when no IDE is open). Heavy/noisy
// trees (node_modules, .git, backups) are ignored. Host abs paths are mapped back to {scope,id,relPath}.
import { Server } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import * as path from 'path';
import chokidar, { FSWatcher } from 'chokidar';
import { createLogger } from '@nomik/platform';
import { SHARED_WORKSPACE_CONFIG } from '../../config/SharedWorkspaceConfig';
import type { WsUpgradeContext } from './upgradeAuth';
import { installWsExpiryGuard } from './installWsExpiryGuard';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'WorkspaceWatchWebSocketService' });

const WATCH_PATH_RE = /^\/api\/sandbox\/fs\/watch$/;
const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
// Mirror WorkspaceFileService's noise/secret exclusions + the big cost (node_modules).
// Backup-dir patterns (_nats-backups, _volume-backup*) removed — those don't belong
// inside SHARED_WORKSPACE_PATH per the per-workspace layout.
const IGNORE_RE = /(^|[/\\])(node_modules|\.git|\.DS_Store)([/\\]|$)/;

type FsChangeType = 'change' | 'add' | 'unlink' | 'addDir' | 'unlinkDir';
interface FsChange { type: FsChangeType; scope: 'shared' | 'agent'; id: string | null; path: string }

export class WorkspaceWatchWebSocketService {
  private wss?: WebSocketServer;
  private watcher?: FSWatcher;
  // Per-client workspaceId — set at upgrade so broadcasts can filter to events
  // that belong to the client's claimed workspace. Without this every viewer
  // would see every other tenant's fs activity.
  private readonly clients = new Map<WebSocket, string>();
  private readonly base = SHARED_WORKSPACE_CONFIG.getHostPath();

  initialize(_server: Server): void {
    if (this.wss) return;
    // perMessageDeflate — fs watch events fire on every save in the IDE; a
    // single edit can fan out 5-20 frames. Same fastest-zlib config as the
    // chat/activity sockets; threshold skips tiny "deleted" frames.
    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        zlibDeflateOptions: { level: 1 },
        threshold: 1024,
      },
    });
    logger.info('ws.workspace_watch.initialized');
  }

  static matchesPath(pathname: string): boolean {
    return WATCH_PATH_RE.test(pathname);
  }

  handleUpgrade(request: any, socket: any, head: any, ctx: WsUpgradeContext): void {
    try {
      this.wss?.handleUpgrade(request, socket, head, (ws) => { installWsExpiryGuard(ws, ctx); this.onConnection(ws, ctx); });
    } catch (error) {
      logger.error('ws.workspace_watch.upgrade.error', { err: error instanceof Error ? error.message : String(error) });
      socket.destroy();
    }
  }

  private onConnection(ws: WebSocket, ctx: WsUpgradeContext): void {
    this.clients.set(ws, ctx.workspaceId);
    this.ensureWatcher();
    ws.on('close', () => this.onClose(ws));
    ws.on('error', () => this.onClose(ws));
  }

  private onClose(ws: WebSocket): void {
    this.clients.delete(ws);
    if (this.clients.size === 0) this.stopWatcher(); // nobody's watching → stop the fs watcher
  }

  private ensureWatcher(): void {
    if (this.watcher) return;
    this.watcher = chokidar.watch(this.base, {
      ignoreInitial: true,
      ignored: (p: string) => IGNORE_RE.test(p),
      awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
      depth: 12,
    });
    const on = (type: FsChangeType) => (abs: string) => this.broadcast(type, abs);
    this.watcher
      .on('add', on('add'))
      .on('change', on('change'))
      .on('unlink', on('unlink'))
      .on('addDir', on('addDir'))
      .on('unlinkDir', on('unlinkDir'))
      .on('error', () => { /* transient fs errors — ignore */ });
  }

  private stopWatcher(): void {
    this.watcher?.close().catch(() => {});
    this.watcher = undefined;
  }

  private broadcast(type: FsChangeType, abs: string): void {
    const mapped = this.toEvent(type, abs);
    if (!mapped) return;
    const { evt, workspaceId } = mapped;
    // D-SFI-1 (docs/specs/SHARED-FOLDER-TENANT-ISOLATION.md): per-workspace
    // events are routed only to clients of THAT workspace. Events that can't be
    // attributed to a workspace (fleet-global {base}/shared/* or {base}/system/*)
    // are dropped — they aren't tenant-visible activity.
    if (!workspaceId) return;
    const msg = JSON.stringify(evt);
    for (const [ws, clientWs] of this.clients) {
      if (clientWs !== workspaceId) continue;
      if (ws.readyState === WebSocket.OPEN) ws.send(msg);
    }
  }

  // Host abs path → { evt, workspaceId }. Only emits events that can be attributed to a
  // specific workspace; the host layout is `<base>/<wsId>/<root>/…` (D-SFI-1):
  //   - <wsId>/projects/…              → scope=shared (rw, the artifact dir)
  //   - <wsId>/agents/<agentId>/…      → scope=agent  (per-agent private dir)
  // Top-level names that AREN'T workspace ids (`shared`/`system`/`fleet`/`agents`-flat) are dropped:
  // they hold fleet-global content (Phase 1 ro mounts) or legacy unscoped agent dirs (F-HIGH-1,
  // commit 2cdabcf3) with no tenant attribution.
  private toEvent(type: FsChangeType, abs: string): { evt: FsChange; workspaceId: string } | null {
    const rel = path.relative(this.base, abs);
    if (!rel || rel.startsWith('..')) return null;
    const parts = rel.split(path.sep);
    if (parts.length < 2) return null;
    const top = parts[0];
    if (top === 'shared' || top === 'system' || top === 'fleet' || top === 'agents') return null;
    const wsId = top;
    const root = parts[1];
    if (root === 'projects') {
      return { evt: { type, scope: 'shared', id: null, path: parts.slice(1).join('/') }, workspaceId: wsId };
    }
    if (root === 'agents' && parts[2] && AGENT_ID_RE.test(parts[2])) {
      return { evt: { type, scope: 'agent', id: parts[2], path: parts.slice(3).join('/') }, workspaceId: wsId };
    }
    // Phase 2 will add: <wsId>/{knowledge,tools,datasets,models}/… (D-SFI-2).
    return null;
  }

  close(): void {
    this.stopWatcher();
    for (const ws of this.clients.keys()) { try { ws.close(); } catch { /* noop */ } }
    this.clients.clear();
    this.wss?.close();
  }
}
