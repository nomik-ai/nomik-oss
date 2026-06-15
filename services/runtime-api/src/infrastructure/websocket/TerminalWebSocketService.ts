// 🟡 INFRASTRUCTURE LAYER - Terminal WebSocket Service (Backend Proxy for Frontend-Terminal)

import { WebSocket, WebSocketServer } from 'ws';
import { Server } from 'http';
import { v4 as uuidv4 } from 'uuid';
import { URL } from 'url';
import type { Logger } from 'winston';
import { SandboxSessionRepository } from '../../domain/repositories/SandboxSessionRepository';
import { PtyService } from '../pty/PtyService';
import { createSessionId, TerminalDimensions } from '../../domain/entities/SandboxSession';
import type { WsUpgradeContext } from './upgradeAuth';
import { installWsExpiryGuard } from './installWsExpiryGuard';

export interface WebSocketConnection {
  readonly id: string;
  readonly sessionId: string;
  readonly websocket: WebSocket;
  readonly connectedAt: Date;
  lastActivity: Date;
  dataHandler?: (data: string) => void;
  exitHandler?: (exitCode: number) => void;
}

export interface TerminalMessage {
  readonly type: 'input' | 'output' | 'resize' | 'ping' | 'error' | 'status';
  readonly data?: any;
  readonly timestamp?: number;
}

export class TerminalWebSocketService {
  private wss?: WebSocketServer;
  private readonly connections: Map<string, WebSocketConnection> = new Map();
  private readonly sessionConnections: Map<string, Set<string>> = new Map();
  private cleanupInterval?: NodeJS.Timeout;

  constructor(
    private readonly sessionRepository: SandboxSessionRepository,
    private readonly ptyService: PtyService,
    private readonly logger: Logger,
    private readonly heartbeatInterval: number = 30000
  ) {}

  initialize(server: Server): void {
    if (this.wss) {
      return; // Already initialized
    }

    // Create WebSocket server for workspace-web connections
    // Using RESTful WebSocket routing to match frontend expectations
    this.wss = new WebSocketServer({
      noServer: true // Handle routing manually for RESTful paths
    });

    this.setupEventHandlers();
    this.startHeartbeat();
    this.startCleanup();

    this.logger.info('ws.terminal.initialized');
  }

  private extractSessionIdFromPath(pathname: string): string | null {
    // Extract sessionId from RESTful path: /api/sandbox/sessions/{sessionId}/terminal
    const match = pathname.match(/\/api\/sandbox\/sessions\/([^\/]+)\/terminal$/);
    return match ? match[1] : null;
  }

  private verifyClient(info: any): boolean {
    try {
      const url = new URL(info.req.url, `http://${info.req.headers.host}`);
      const sessionId = this.extractSessionIdFromPath(url.pathname);

      if (!sessionId) {
        this.logger.debug('ws.terminal.rejected', { reason: 'missing_session_id' });
        return false;
      }

      return true;
    } catch (error) {
      this.logger.debug('ws.terminal.rejected', { reason: 'invalid_request' });
      return false;
    }
  }

  private setupEventHandlers(): void {
    // No default connection handler since we use noServer mode
    // Server will handle upgrade requests manually
  }

  // Handle WebSocket upgrade requests for RESTful routing. `ctx` is the
  // upgrade-time auth result (token verified + workspace membership confirmed);
  // we cross-check it against the session's workspace in handleConnection so a
  // user can't subscribe to another tenant's terminal by guessing sessionId.
  handleUpgrade(request: any, socket: any, head: any, ctx: WsUpgradeContext): void {
    try {
      const url = new URL(request.url, `http://${request.headers.host}`);
      const sessionId = this.extractSessionIdFromPath(url.pathname);

      if (!sessionId) {
        this.logger.debug('ws.terminal.upgrade.rejected', { reason: 'missing_session_id' });
        socket.destroy();
        return;
      }

      // Verify client before upgrade
      if (!this.verifyClient({ req: request })) {
        socket.destroy();
        return;
      }

      this.wss?.handleUpgrade(request, socket, head, (ws) => {
        installWsExpiryGuard(ws, ctx); // G-SM-5 — close on token expiry/revocation
        this.handleConnection(ws, sessionId, ctx);
      });
    } catch (error) {
      this.logger.error('ws.terminal.upgrade.error', {
        err: error instanceof Error ? error.message : String(error),
      });
      socket.destroy();
    }
  }

  private async handleConnection(ws: WebSocket, sessionId: string, ctx: WsUpgradeContext): Promise<void> {
    const connectionId = uuidv4();

    try {
      // Verify session exists and is active
      const session = await this.sessionRepository.findById(createSessionId(sessionId));
      if (!session) {
        ws.close(4004, `Session ${sessionId} not found`);
        return;
      }

      if (!session.isActive) {
        ws.close(4003, `Session ${sessionId} is not active`);
        return;
      }

      // Cross-tenant guard. The upgrade authorizer proved the caller is a
      // member of ctx.workspaceId; this proves the *session* lives there too.
      // Legacy sessions without a workspace_id (pre-WS-ISO) are allowed —
      // they're cleaned up by migration 005's backfill.
      if (session.workspaceId && session.workspaceId !== ctx.workspaceId) {
        ws.close(4403, 'Session belongs to a different workspace');
        return;
      }

      // Create connection record
      const connection: WebSocketConnection = {
        id: connectionId,
        sessionId,
        websocket: ws,
        connectedAt: new Date(),
        lastActivity: new Date()
      };

      this.connections.set(connectionId, connection);

      // Track session connections
      if (!this.sessionConnections.has(sessionId)) {
        this.sessionConnections.set(sessionId, new Set());
      }
      this.sessionConnections.get(sessionId)!.add(connectionId);

      // Create or get PTY process for this session
      let ptyProcess = this.ptyService.getPty(sessionId);
      this.logger.debug('pty.session.lookup', { sessionId, found: !!ptyProcess });

      if (!ptyProcess && session.containerId) {
        this.logger.info('pty.session.creating', {
          sessionId,
          containerId: session.containerId,
        });
        try {
          ptyProcess = await this.ptyService.createPty({
            containerId: session.containerId,
            sessionId,
            agentId: session.agentId || 'default',
            shell: session.configuration.shell,
            dimensions: { cols: 120, rows: 30 }, // Modern default dimensions for 2026
            environment: {
              ...session.configuration.environment,
              TERM: 'xterm-256color',
              COLORTERM: 'truecolor',
              LANG: 'C.UTF-8',
              LC_ALL: 'C.UTF-8'
            }
          });
          this.logger.info('pty.session.created', { sessionId });
        } catch (error) {
          this.logger.error('pty.session.create.failed', {
            sessionId,
            err: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (!session.containerId) {
        this.logger.warn('pty.session.no_container', { sessionId });
      }

      if (ptyProcess) {
        // Forward PTY output as pure binary for AttachAddon
        const dataHandler = (data: string) => {
          if (ws.readyState === WebSocket.OPEN) {
            // Send as binary buffer - AttachAddon handles it directly
            ws.send(Buffer.from(data, 'utf8'));
          }
        };

        const exitHandler = (exitCode: number) => {
          this.sendMessage(ws, {
            type: 'status',
            data: { status: 'exited', exitCode },
            timestamp: Date.now()
          });
          ws.close(4005, `Process exited with code ${exitCode}`);
        };

        // Store handlers for cleanup
        connection.dataHandler = dataHandler;
        connection.exitHandler = exitHandler;

        ptyProcess.onData(dataHandler);
        ptyProcess.onExit(exitHandler);
      }

      // Setup binary WebSocket handlers - AttachAddon mode
      ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
        connection.lastActivity = new Date();

        // Convert to string to check if it's JSON (resize message) or raw terminal input
        const inputData = Buffer.isBuffer(data)
          ? data
          : (data instanceof ArrayBuffer
            ? Buffer.from(data)
            : Buffer.concat(data));
        const str = inputData.toString('utf8');

        // Check if it's a JSON message (starts with '{')
        if (str.startsWith('{')) {
          try {
            const message = JSON.parse(str);
            if (message.type === 'resize' && message.data?.dimensions) {
              const { cols, rows } = message.data.dimensions;
              const ptyProcess = this.ptyService.getPty(connection.sessionId);
              if (ptyProcess) {
                ptyProcess.resize({ cols, rows });
                this.logger.debug('pty.terminal.resized', { sessionId, cols, rows });
              }
              return; // Don't send resize messages to PTY as input
            }
          } catch (e) {
            // Not JSON, treat as binary input
          }
        }

        // Regular terminal input - send to PTY
        const ptyProcess = this.ptyService.getPty(connection.sessionId);
        if (ptyProcess) {
          ptyProcess.write(str);
        } else {
          this.logger.warn('pty.session.input.no_pty', { sessionId });
        }
      });

      ws.on('close', () => {
        this.cleanupConnection(connectionId);
      });

      ws.on('error', (error) => {
        this.logger.error('ws.terminal.connection.error', {
          sessionId,
          err: error instanceof Error ? error.message : String(error),
        });
        this.cleanupConnection(connectionId);
      });

      this.logger.info('ws.terminal.connected', { sessionId, connectionId });

      // Removed initial newline that was causing double prompt
      // The shell will show its prompt naturally when the PTY is created

    } catch (error) {
      this.logger.error('ws.terminal.setup.error', {
        sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
      ws.close(4000, 'Failed to setup terminal connection');
    }
  }

  // Binary mode - no more JSON message handling needed
  // AttachAddon handles everything automatically

  private sendMessage(ws: WebSocket, message: TerminalMessage): void {
    // Keep for exit status only
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  private startHeartbeat(): void {
    // Heartbeat not needed in binary mode - TCP keepalive handles it
  }

  private startCleanup(): void {
    this.cleanupInterval = setInterval(() => {
      this.cleanupStaleConnections();
    }, 60000); // Cleanup every minute
  }

  private cleanupStaleConnections(): void {
    const now = new Date();
    const staleThreshold = 5 * 60 * 1000; // 5 minutes

    this.connections.forEach((connection, connectionId) => {
      if (now.getTime() - connection.lastActivity.getTime() > staleThreshold) {
        this.logger.debug('ws.terminal.stale_cleanup', { connectionId });
        this.cleanupConnection(connectionId);
      }
    });
  }

  private cleanupConnection(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (!connection) return;

    // Clean up PTY event handlers to prevent memory leaks
    if (connection.dataHandler || connection.exitHandler) {
      const ptyProcess = this.ptyService.getPty(connection.sessionId);
      if (ptyProcess) {
        if (connection.dataHandler) {
          ptyProcess.removeDataListener(connection.dataHandler);
        }
        if (connection.exitHandler) {
          ptyProcess.removeExitListener(connection.exitHandler);
        }
        this.logger.debug('pty.handlers.cleaned', { connectionId });
      }
    }

    // Remove from session connections
    const sessionConnections = this.sessionConnections.get(connection.sessionId);
    if (sessionConnections) {
      sessionConnections.delete(connectionId);
      if (sessionConnections.size === 0) {
        this.sessionConnections.delete(connection.sessionId);
      }
    }

    // Remove connection
    this.connections.delete(connectionId);

    // Close WebSocket if still open
    if (connection.websocket.readyState === WebSocket.OPEN) {
      connection.websocket.close();
    }

    this.logger.debug('ws.terminal.disconnected', {
      connectionId,
      sessionId: connection.sessionId,
    });
  }

  close(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }

    // Close all connections
    this.connections.forEach((connection) => {
      if (connection.websocket.readyState === WebSocket.OPEN) {
        connection.websocket.close();
      }
    });

    // Close WebSocket server
    if (this.wss) {
      this.wss.close();
    }

    this.connections.clear();
    this.sessionConnections.clear();
  }

  getStats() {
    return {
      totalConnections: this.connections.size,
      totalSessions: this.sessionConnections.size,
      connectionsBySession: Array.from(this.sessionConnections.entries()).map(([sessionId, connections]) => ({
        sessionId,
        connections: connections.size
      }))
    };
  }
}