// 🔵 DOMAIN LAYER - Sandbox Entity (Pure Business Logic)

import { ImageIdentity } from '../messaging/AgentProfile';

export interface SandboxId {
  readonly value: string;
}

export interface SandboxConfiguration {
  readonly image: string;
  readonly workspaceSize: string; // e.g., "20GB"
  readonly resources: ResourceLimits;
  readonly security: SecurityPolicy;
  readonly networking: NetworkPolicy;
}

export interface ResourceLimits {
  readonly cpus: string; // e.g., "2.0"
  readonly memory: string; // e.g., "4GB"
  readonly storage: string; // e.g., "20GB"
  readonly pids: number; // e.g., 100
}

export interface SecurityPolicy {
  readonly runAsNonRoot: boolean;
  readonly readOnlyRootFilesystem: boolean;
  readonly noNewPrivileges: boolean;
  readonly dropCapabilities: string[];
  readonly seccompProfile?: string;
  readonly apparmorProfile?: string;
}

export interface NetworkPolicy {
  readonly mode: 'isolated' | 'bridge' | 'none';
  readonly allowedEgress: string[];
  readonly customNetwork?: string;
}

export enum SandboxStatus {
  CREATING = 'creating',
  STARTING = 'starting',
  RUNNING = 'running',
  STOPPING = 'stopping',
  STOPPED = 'stopped',
  ERROR = 'error',
  DESTROYED = 'destroyed'
}

export interface SandboxMetrics {
  readonly cpuUsage: number; // Percentage
  readonly memoryUsage: number; // Bytes
  readonly networkRx: number; // Bytes
  readonly networkTx: number; // Bytes
  readonly diskUsage: number; // Bytes
  readonly timestamp: Date;
}

export class Sandbox {
  private constructor(
    private readonly _id: SandboxId,
    private readonly _agentId: string,
    private readonly _configuration: SandboxConfiguration,
    private _status: SandboxStatus,
    private readonly _createdAt: Date,
    private _updatedAt: Date,
    private _containerId?: string,
    private _workspacePath?: string,
    private _metrics?: SandboxMetrics,
    private _imageIdentity?: ImageIdentity
  ) {}

  // Factory method for creating new sandbox
  static create(
    id: SandboxId,
    agentId: string,
    configuration: SandboxConfiguration
  ): Sandbox {
    const now = new Date();
    return new Sandbox(
      id,
      agentId,
      configuration,
      SandboxStatus.CREATING,
      now,
      now
    );
  }

  // Factory method for restoring existing sandbox
  static restore(
    id: SandboxId,
    agentId: string,
    configuration: SandboxConfiguration,
    status: SandboxStatus,
    createdAt: Date,
    updatedAt: Date,
    containerId?: string,
    workspacePath?: string,
    metrics?: SandboxMetrics,
    imageIdentity?: ImageIdentity
  ): Sandbox {
    return new Sandbox(
      id,
      agentId,
      configuration,
      status,
      createdAt,
      updatedAt,
      containerId,
      workspacePath,
      metrics,
      imageIdentity
    );
  }

  // Business logic: Can the sandbox be started?
  canStart(): boolean {
    return this._status === SandboxStatus.STOPPED || this._status === SandboxStatus.CREATING;
  }

  // Business logic: Can the sandbox be stopped?
  canStop(): boolean {
    return this._status === SandboxStatus.RUNNING || this._status === SandboxStatus.STARTING;
  }

  // Business logic: Can the sandbox be destroyed?
  canDestroy(): boolean {
    return this._status !== SandboxStatus.DESTROYED;
  }

  // Business logic: Is sandbox running?
  get isRunning(): boolean {
    return this._status === SandboxStatus.RUNNING;
  }

  // Business logic: Is sandbox healthy?
  isHealthy(): boolean {
    if (!this._metrics) return false;

    const cpuThreshold = 90; // 90% CPU usage is unhealthy
    const memoryThreshold = 0.9; // 90% of memory limit
    const maxMemory = this.getMemoryLimitBytes();

    return (
      this._metrics.cpuUsage < cpuThreshold &&
      this._metrics.memoryUsage < (maxMemory * memoryThreshold)
    );
  }

  // State transition methods
  markAsStarting(containerId: string): void {
    if (!this.canStart()) {
      throw new Error(`Cannot start sandbox in ${this._status} state`);
    }
    this._status = SandboxStatus.STARTING;
    this._containerId = containerId;
    this._updatedAt = new Date();
  }

  markAsRunning(workspacePath: string): void {
    if (this._status !== SandboxStatus.STARTING) {
      throw new Error(`Cannot mark as running from ${this._status} state`);
    }
    this._status = SandboxStatus.RUNNING;
    this._workspacePath = workspacePath;
    this._updatedAt = new Date();
  }

  markAsStopping(): void {
    if (!this.canStop()) {
      throw new Error(`Cannot stop sandbox in ${this._status} state`);
    }
    this._status = SandboxStatus.STOPPING;
    this._updatedAt = new Date();
  }

  markAsStopped(): void {
    if (this._status !== SandboxStatus.STOPPING) {
      throw new Error(`Cannot mark as stopped from ${this._status} state`);
    }
    this._status = SandboxStatus.STOPPED;
    this._updatedAt = new Date();
  }

  markAsError(error: string): void {
    this._status = SandboxStatus.ERROR;
    this._updatedAt = new Date();
    // In a real implementation, we might store the error message
  }

  markAsDestroyed(): void {
    this._status = SandboxStatus.DESTROYED;
    this._containerId = undefined;
    this._workspacePath = undefined;
    this._updatedAt = new Date();
  }

  updateMetrics(metrics: SandboxMetrics): void {
    this._metrics = metrics;
    this._updatedAt = new Date();
  }

  /**
   * Record the runtime image identity for this sandbox (AGENT-RUNTIME-IMAGE-VERSIONING.md §6).
   * Called exactly once at session-create time by `CreateSessionUseCase.captureImageIdentity`,
   * which reads the host-side OCI labels via `ContainerService.inspectContainerImage`. The
   * worker's later self-report (Invariant 2) is compared by the application layer (the
   * mismatch handler in NatsAgentMessagingGateway) — it does NOT call this method. The
   * entity allows reassignment so a future feature can refresh the row safely, but
   * production paths today write once.
   */
  markImageIdentity(identity: ImageIdentity): void {
    this._imageIdentity = identity;
    this._updatedAt = new Date();
  }

  // Private helper method
  private getMemoryLimitBytes(): number {
    const memory = this._configuration.resources.memory;
    const value = parseFloat(memory);
    const unit = memory.toLowerCase().slice(-2);

    switch (unit) {
      case 'gb': return value * 1024 * 1024 * 1024;
      case 'mb': return value * 1024 * 1024;
      case 'kb': return value * 1024;
      default: return value; // Assume bytes
    }
  }

  // Getters (immutable access to internal state)
  get id(): SandboxId { return this._id; }
  get agentId(): string { return this._agentId; }
  get configuration(): SandboxConfiguration { return this._configuration; }
  get status(): SandboxStatus { return this._status; }
  get createdAt(): Date { return this._createdAt; }
  get updatedAt(): Date { return this._updatedAt; }
  get containerId(): string | undefined { return this._containerId; }
  get workspacePath(): string | undefined { return this._workspacePath; }
  get metrics(): SandboxMetrics | undefined { return this._metrics; }
  get imageIdentity(): ImageIdentity | undefined { return this._imageIdentity; }
}

// Value object for Sandbox ID
export const createSandboxId = (value: string): SandboxId => {
  if (!value || value.trim().length === 0) {
    throw new Error('Sandbox ID cannot be empty');
  }

  // Validate UUID format (simple validation)
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(value)) {
    throw new Error('Sandbox ID must be a valid UUID');
  }

  return { value };
};

// Default configurations
//
// Resource sizing (2026-05-30 — bumped from 256 MiB → 512 MiB): the 256 MiB cap set 2026-05-29
// was undersized in practice and the worker hit silent cgroup OOM kills under load (no
// uncaughtException, no Sentry — just SIGKILL → s6 restart), which surfaced as scenario
// timeouts in the QA probes (cgroup memory.events.oom_kill counter confirms). The sandbox runs
// worker + persistent-daemon + 3 MCP servers (mcp-agent-server, mcp-shell-server,
// mcp-skills-server). Floor stays "200 MB + 0.5 CPU" via the V8 --max-old-space-size=200 in the
// s6 worker run script; the 512 MiB cgroup ceiling gives ~256 MiB headroom for the non-worker
// processes. (2026-06-04: the codegraph Rust binary, ~80-100 MiB RSS, was removed — that headroom
// is now slack; the ceiling could be revisited downward once a new peak is measured.)
// Each Coolify host can still override per-tier via AGENT_SANDBOX_CPUS / AGENT_SANDBOX_MEMORY
// / AGENT_SANDBOX_PIDS_LIMIT env knobs (DockerContainerService._resolveSandboxLimits) — env
// wins. Density: at 0.5 CPU / 512 MiB the prod 4-CPU / 23 GiB Oracle host still fits ~8
// concurrent agents (CPU-bound) and ~40+ (memory-bound — half the prior 80+ ceiling).
export const DEFAULT_SANDBOX_CONFIG: SandboxConfiguration = {
  image: 'agentworkspace/sandbox:latest',
  workspaceSize: '20GB',
  resources: {
    cpus: '0.5',
    memory: '512MB',
    storage: '20GB',
    pids: 1000,
  },
  security: {
    runAsNonRoot: false, // Allow root for development tools installation
    readOnlyRootFilesystem: false, // Need writable filesystem for development
    noNewPrivileges: true,
    dropCapabilities: ['NET_ADMIN', 'SYS_ADMIN'], // Keep some capabilities for development
    seccompProfile: '/etc/docker/seccomp-agent.json',
    apparmorProfile: 'docker-agent-secure'
  },
  networking: {
    mode: 'bridge', // Allow network access for package downloads and AI APIs
    allowedEgress: ['*'], // Allow all egress for development
    customNetwork: 'agent-network'
  }
};
