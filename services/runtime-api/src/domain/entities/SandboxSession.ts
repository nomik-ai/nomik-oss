// 🔵 DOMAIN LAYER - Sandbox Session Entity (Backend API with Frontend-Terminal Compatibility)

import { v4 as uuidv4 } from 'uuid';

export interface SandboxSessionId {
  readonly value: string;
}

export function createSessionId(value?: string): SandboxSessionId {
  return { value: value || uuidv4() };
}

export enum SessionStatus {
  CREATING = 'creating',
  CONNECTING = 'connecting',
  ACTIVE = 'active',
  DISCONNECTED = 'disconnected',
  TERMINATED = 'terminated'
}

export interface TerminalDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface SessionConfiguration {
  readonly shell: string; // '/bin/bash', '/bin/zsh', etc.
  readonly workingDirectory: string;
  readonly environment: Record<string, string>;
  readonly dimensions: TerminalDimensions;
}

export class SandboxSession {
  private constructor(
    private readonly _id: SandboxSessionId,
    private readonly _sandboxId: string,
    private readonly _agentId: string,
    private _status: SessionStatus,
    private readonly _configuration: SessionConfiguration,
    private readonly _createdAt: Date,
    private _lastActivity: Date,
    private _containerId?: string,
    private _ptyId?: string,
    private readonly _connections: Set<string> = new Set(),
    // Control-plane ownership (Phase 2). Optional during the auth-migration window;
    // populated from the JWT userId + the request workspaceId once callers send tokens.
    private readonly _userId?: string,
    private readonly _workspaceId?: string
  ) {}

  // Getters
  get id(): SandboxSessionId { return this._id; }
  get sandboxId(): string { return this._sandboxId; }
  get agentId(): string { return this._agentId; }
  get userId(): string | undefined { return this._userId; }
  get workspaceId(): string | undefined { return this._workspaceId; }
  get status(): SessionStatus { return this._status; }
  get configuration(): SessionConfiguration { return this._configuration; }
  get createdAt(): Date { return this._createdAt; }
  get lastActivity(): Date { return this._lastActivity; }
  get containerId(): string | undefined { return this._containerId; }
  get ptyId(): string | undefined { return this._ptyId; }
  get connectionCount(): number { return this._connections.size; }
  get isActive(): boolean {
    return this._status === SessionStatus.ACTIVE;
  }
  get hasConnections(): boolean {
    return this._connections.size > 0;
  }

  // Factory method
  static create(
    sessionId: SandboxSessionId,
    sandboxId: string,
    agentId: string,
    configuration: SessionConfiguration,
    userId?: string,
    workspaceId?: string
  ): SandboxSession {
    return new SandboxSession(
      sessionId,
      sandboxId,
      agentId,
      SessionStatus.CREATING,
      configuration,
      new Date(),
      new Date(),
      undefined,
      undefined,
      new Set(),
      userId,
      workspaceId
    );
  }

  // Business logic: Start session with container
  startSession(containerId: string, ptyId?: string): void {
    if (this._status !== SessionStatus.CREATING) {
      throw new Error(`Cannot start session in ${this._status} status`);
    }

    this._containerId = containerId;
    if (ptyId) {
      this._ptyId = ptyId;
    }
    this._status = SessionStatus.CONNECTING;
    this._lastActivity = new Date();
  }

  // Business logic: Mark session as active
  markActive(): void {
    if (this._status !== SessionStatus.CONNECTING) {
      throw new Error(`Cannot mark active from ${this._status} status`);
    }
    this._status = SessionStatus.ACTIVE;
    this._lastActivity = new Date();
  }

  // Business logic: Terminal Management
  attachPty(ptyId: string): void {
    if (this._ptyId) {
      throw new Error(`Session already has PTY attached: ${this._ptyId}`);
    }
    this._ptyId = ptyId;
    this.updateActivity();
  }

  detachPty(): void {
    this._ptyId = undefined;
    this.updateActivity();
  }

  // Business logic: Connection Management (for workspace-web)
  addConnection(connectionId: string): void {
    this._connections.add(connectionId);
    this.updateActivity();
  }

  removeConnection(connectionId: string): void {
    this._connections.delete(connectionId);
    this.updateActivity();
  }

  // Business logic: Update activity timestamp
  updateActivity(): void {
    this._lastActivity = new Date();
  }

  // Business logic: Terminate session
  terminate(): void {
    if (this._status === SessionStatus.TERMINATED) {
      throw new Error('Session is already terminated');
    }
    this._status = SessionStatus.TERMINATED;
    this._lastActivity = new Date();
    this._connections.clear();
  }

  // Business logic: Disconnect (temporary state)
  disconnect(): void {
    if (this._status === SessionStatus.TERMINATED) {
      throw new Error('Cannot disconnect terminated session');
    }
    this._status = SessionStatus.DISCONNECTED;
    this._lastActivity = new Date();
  }

  // Business logic: Reconnect from disconnected state
  reconnect(): void {
    if (this._status !== SessionStatus.DISCONNECTED) {
      throw new Error(`Cannot reconnect from ${this._status} status`);
    }
    this._status = SessionStatus.ACTIVE;
    this._lastActivity = new Date();
  }

  // Business logic: Check if session is expired
  isExpired(timeoutMinutes: number): boolean {
    const now = new Date();
    const timeoutMs = timeoutMinutes * 60 * 1000;
    return (now.getTime() - this._lastActivity.getTime()) > timeoutMs;
  }

  // Business logic: Update terminal dimensions
  updateDimensions(dimensions: TerminalDimensions): void {
    // Note: This would typically trigger PTY resize in infrastructure layer
    this.updateActivity();
  }

}

export const DEFAULT_SESSION_CONFIG: SessionConfiguration = {
  shell: '/bin/bash',
  workingDirectory: '/workspace/agent/workspace',  // per-agent durable, host-visible dir (see AGENT-SANDBOX-WORKSPACE.md)
  environment: {
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8'
  },
  dimensions: {
    cols: 80,
    rows: 24
  }
};