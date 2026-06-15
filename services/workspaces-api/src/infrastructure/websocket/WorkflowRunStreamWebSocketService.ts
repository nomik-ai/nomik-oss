// 🟡 INFRASTRUCTURE LAYER — workflow-run live event stream.
//
// On WS upgrade at GET /v1/workspaces/:wsId/workflow-runs/:runId/stream we:
//   1. authorizeWsUpgrade — verify JWT + workspace membership (handled by the
//      dispatcher in server.ts before this service sees the upgrade event)
//   2. Confirm the run belongs to the same workspace as the caller
//      (cross-tenant guard — defense in depth)
//   3. NATS subscribe to:
//        t.<ws>.workflows.<runId>.step.>   (two trailing tokens: <stepId>.<event>)
//        t.<ws>.workflows.<runId>.completed
//      and forward each message body verbatim as a JSON frame
//   4. On client close → unsubscribe both subjects
//
// The runner already holds the NatsConnection; we acquire it via the
// WorkflowsModule getter so we don't open a second broker connection per
// upgrade. If the runner is detached (NATS unreachable at boot) we close
// with code 1013 (service-unavailable) so the client can back off + retry.

import type { Server, IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { URL } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import type { Subscription } from 'nats';
import { createLogger, type Database } from '@nomik/platform';
import type { WorkflowsModule } from '../../modules/workflows';

const logger = createLogger({ service: 'workspaces-api' }).child({ component: 'WorkflowRunStreamWebSocketService' });
import type { WsUpgradeContext } from './upgradeAuth';
import { installWsExpiryGuard } from './installWsExpiryGuard';

const STREAM_PATH_RE = /^\/v1\/workspaces\/([^/]+)\/workflow-runs\/([^/]+)\/stream$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Subs {
  step: Subscription;
  completed: Subscription;
}

export class WorkflowRunStreamWebSocketService {
  private wss?: WebSocketServer;
  private readonly subs = new Map<WebSocket, Subs>();

  constructor(
    private readonly workflowsModule: WorkflowsModule,
    private readonly db: Database,
  ) {}

  initialize(_server: Server): void {
    if (this.wss) return;
    this.wss = new WebSocketServer({ noServer: true });
    logger.info('ws.workflow_run_stream.initialized');
  }

  static matchesPath(pathname: string): boolean {
    return STREAM_PATH_RE.test(pathname);
  }

  private parsePath(pathname: string): { wsId: string; runId: string } | null {
    const m = pathname.match(STREAM_PATH_RE);
    if (!m) return null;
    const wsId = decodeURIComponent(m[1]);
    const runId = decodeURIComponent(m[2]);
    if (!UUID_RE.test(wsId) || !UUID_RE.test(runId)) return null;
    return { wsId, runId };
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, ctx: WsUpgradeContext): void {
    try {
      const url = new URL(request.url!, `http://${request.headers.host}`);
      const parsed = this.parsePath(url.pathname);
      if (!parsed) {
        socket.destroy();
        return;
      }

      // Cross-tenant guard. The upgrade authorizer proved the caller is a
      // member of ctx.workspaceId; the wsId in the URL MUST equal it (so the
      // run we subscribe to lives in the caller's workspace).
      if (parsed.wsId !== ctx.workspaceId) {
        socket.destroy();
        return;
      }

      // Verify the run exists + belongs to this workspace under a scoped
      // client. Without scoped GUCs the FORCEd RLS on workflow_run admits
      // 0 rows. Confirms the run is real before opening the stream — keeps
      // us from leaking "this run id doesn't exist yet" via a successful
      // upgrade vs. a stream-with-no-frames.
      (async () => {
        const client = await this.db.acquireScopedClient({
          principalId: ctx.principalId,
          workspaceId: ctx.workspaceId,
        });
        let exists = false;
        try {
          const r = await client.query<{ exists: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM workspace.workflow_run
               WHERE id = $1 AND workspace_id = $2
             ) AS exists`,
            [parsed.runId, parsed.wsId],
          );
          exists = Boolean(r.rows[0]?.exists);
        } finally {
          await this.db.releaseScopedClient(client);
        }
        if (!exists) {
          socket.destroy();
          return;
        }
        this.wss?.handleUpgrade(request, socket, head, (ws) =>
          this.handleConnection(ws, parsed.wsId, parsed.runId, ctx),
        );
      })().catch(() => socket.destroy());
    } catch (error) {
      logger.error('ws.workflow_run_stream.upgrade.error', { err: error instanceof Error ? error.message : String(error) });
      socket.destroy();
    }
  }

  private handleConnection(ws: WebSocket, workspaceId: string, runId: string, ctx: WsUpgradeContext): void {
    // G-SM-5 — close the socket on token expiry/revocation. The upgrade
    // authorizer validated the token once; this stream can outlive its 30m
    // access TTL and any logout/family-kill, so the guard re-checks exp + the
    // shared denylist on an interval and closes 4401 (refresh + reconnect).
    installWsExpiryGuard(ws, ctx);

    const runner = this.workflowsModule.getRunner();
    // Resolve the NatsConnection backing THIS workspace's account (per-tenant
    // pool mode — WORKFLOW-RUNNER-NATS-ISOLATION). The run's events are
    // published on that account's bus, so we subscribe on the same connection.
    const nc = runner?.getNatsConnectionForWorkspace(workspaceId) ?? null;
    if (!nc) {
      // Runner detached or this workspace's bus not attached — close with 1013
      // so the client can back off + retry. Same code AgentActivity uses.
      try { ws.close(1013, 'workflow runner unavailable'); } catch { /* ignore */ }
      return;
    }

    this.send(ws, { type: 'connected', runId, ts: new Date().toISOString() });

    // `step.>` (NOT `step.*`): the runner publishes two trailing tokens —
    // `...step.<stepId>.<event>` — and a single `*` matches exactly ONE token, so
    // `step.*` silently matched NOTHING and the live stream never delivered a step
    // frame (only run.completed + the FE's poll fallback worked).
    const stepSubject = `t.${workspaceId}.workflows.${runId}.step.>`;
    const completedSubject = `t.${workspaceId}.workflows.${runId}.completed`;
    const step = nc.subscribe(stepSubject);
    const completed = nc.subscribe(completedSubject);
    this.subs.set(ws, { step, completed });

    // Forward step events. Subject suffix (started|completed|failed|gated)
    // is the discriminator — clients use it to route frames into timeline state.
    void (async () => {
      for await (const msg of step) {
        if (ws.readyState !== WebSocket.OPEN) break;
        const phase = msg.subject.split('.').pop()!;
        let payload: unknown = null;
        try { payload = JSON.parse(new TextDecoder().decode(msg.data)); } catch { /* tolerate */ }
        this.send(ws, { type: 'step', phase, subject: msg.subject, payload });
      }
    })().catch(() => { /* subscription closed */ });

    void (async () => {
      for await (const msg of completed) {
        if (ws.readyState !== WebSocket.OPEN) break;
        let payload: unknown = null;
        try { payload = JSON.parse(new TextDecoder().decode(msg.data)); } catch { /* tolerate */ }
        this.send(ws, { type: 'run.completed', subject: msg.subject, payload });
        // The run is terminal — there is exactly one completed frame. Tear down
        // server-side instead of leaking the subscriptions + socket until the
        // client happens to disconnect (agent-driven runs may have no live tab).
        this.cleanup(ws);
        try { ws.close(1000, 'run complete'); } catch { /* already closing */ }
        break;
      }
    })().catch(() => { /* subscription closed */ });

    ws.on('close', () => this.cleanup(ws));
    ws.on('error', () => this.cleanup(ws));

    logger.debug('ws.workflow_run_stream.connected', { workspaceId, runId });
  }

  private cleanup(ws: WebSocket): void {
    const s = this.subs.get(ws);
    if (s) {
      try { s.step.unsubscribe(); } catch { /* tolerate */ }
      try { s.completed.unsubscribe(); } catch { /* tolerate */ }
      this.subs.delete(ws);
    }
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.close(); } catch { /* tolerate */ }
    }
  }

  private send(ws: WebSocket, obj: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(obj)); } catch { /* tolerate */ }
    }
  }

  close(): void {
    for (const ws of this.subs.keys()) this.cleanup(ws);
    this.subs.clear();
    this.wss?.close();
  }
}
