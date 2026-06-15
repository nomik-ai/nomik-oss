// 🔵 DOMAIN LAYER - Container Service Interface (Business Rules)

import { SandboxConfiguration, SandboxMetrics } from '../entities/Sandbox';

export interface ContainerInfo {
  readonly containerId: string;
  readonly status: string;
  readonly workspacePath: string;
  readonly ipAddress?: string;
  readonly ports: number[];
}

/** An agent sandbox container's identity, read off its `agentworkspace.*`
 *  labels — enough to decide whether it's still the agent's live container or a
 *  superseded orphan. `createdSec` is the Docker unix-second create time. */
export interface SandboxContainerRef {
  readonly containerId: string;
  readonly agentId: string;
  readonly sandboxId: string;
  readonly createdSec: number;
}

/**
 * Result of inspecting a Docker image (by ref or by digest). Powers the
 * AGENT-RUNTIME-IMAGE-VERSIONING.md §6 capture path — runtime-api reads the
 * OCI labels off the host-side image record WITHOUT entering the container,
 * so the identity is known the instant a sandbox is created. Used both for
 * the per-sandbox identity (inspect by the resolved digest of the running
 * container's image) and for the §8 drift cache (inspect by `:latest` ref).
 */
export interface ImageInspectInfo {
  /** Content-addressed digest from RepoDigests, e.g. `sha256:9f2e…`. */
  readonly digest: string;
  /** The Image field from container inspect, format `sha256:…` (256 hex chars). */
  readonly imageId: string;
  /** OCI labels — caller picks `org.opencontainers.image.version`/`.revision`/`.created`. */
  readonly labels: Record<string, string>;
  /** Image `Config.Entrypoint`, or null when unset. The real sandbox image is s6-supervised
   *  (`["/init"]`); a null / non-`/init` entrypoint means a stub or placeholder image that
   *  would run no agent worker (INCIDENT-2026-06-02 — see `createContainer`'s image guard). */
  readonly entrypoint: string[] | null;
}

export interface ContainerCreateOptions {
  readonly image: string;
  readonly name: string;
  readonly command?: string[]; // Optional command to override default CMD
  readonly resources: {
    readonly cpus: string;
    readonly memory: string;
    readonly storage: string;
  };
  readonly security: {
    readonly runAsNonRoot: boolean;
    readonly readOnlyRootFilesystem: boolean;
    readonly dropCapabilities: string[];
    readonly seccompProfile?: string;
    readonly apparmorProfile?: string;
  };
  readonly networking: {
    readonly mode: 'isolated' | 'bridge' | 'none';
    readonly customNetwork?: string;
    readonly allowedEgress?: string[];
  };
  readonly volumes: {
    readonly workspacePath: string;
    readonly bindMounts?: Array<{
      readonly source: string;
      readonly target: string;
      readonly readOnly?: boolean;
    }>;
  };
  readonly environment?: Record<string, string>;
}

export interface ContainerService {
  // Container lifecycle operations
  createContainer(options: ContainerCreateOptions): Promise<ContainerInfo>;
  startContainer(containerId: string): Promise<void>;
  stopContainer(containerId: string, timeoutSeconds?: number): Promise<void>;
  removeContainer(containerId: string, force?: boolean): Promise<void>;

  // Container inspection and monitoring
  inspectContainer(containerId: string): Promise<ContainerInfo | null>;
  getContainerMetrics(containerId: string): Promise<SandboxMetrics>;
  getContainerLogs(containerId: string, options?: LogOptions): Promise<string>;
  listContainers(filters?: ContainerFilters): Promise<ContainerInfo[]>;

  /**
   * List every AGENT sandbox container (label `agentworkspace.service=sandbox`)
   * with the identity needed to reap orphans: the agent + sandbox it belongs to
   * and when it was created. The OrphanSessionSweeper uses this for the
   * container→session direction — removing a sandbox container no active
   * session references (the twin-container case the session→container pass
   * structurally can't see).
   */
  listSandboxContainers(): Promise<SandboxContainerRef[]>;

  /**
   * Read the host-side image identity for a container (AGENT-RUNTIME-IMAGE-VERSIONING.md §6.1).
   * Returns the running container's image digest + OCI labels. Null when the
   * container doesn't exist or the image cannot be inspected. Used at session
   * create time to seed `Sandbox.imageIdentity` without entering the container.
   */
  inspectContainerImage(containerId: string): Promise<ImageInspectInfo | null>;

  /**
   * Read the host-side identity of an image by ref (e.g. `agentworkspace/sandbox:latest`).
   * Used by the §8 drift cache to learn what a freshly-created sandbox would run right now.
   * Null when the image is not present locally.
   */
  inspectImage(imageRef: string): Promise<ImageInspectInfo | null>;

  // Health and status operations
  isContainerRunning(containerId: string): Promise<boolean>;
  waitForContainer(containerId: string, condition: 'not-running' | 'next-exit'): Promise<number>;
  killContainer(containerId: string, signal?: string): Promise<void>;
  executeCommand(containerId: string, command: string[]): Promise<void>;
  // Run a command and capture stdout/stderr + exit code (unlike executeCommand, which ignores
  // the exit code). Used by the make-before-break readiness probe (AGENT-GRACEFUL-LIFECYCLE.md §8.2)
  // to poll the new container's /tmp/agent-worker.ready marker, and by the container-FS browser.
  execCapture(containerId: string, cmd: string[], maxBytes?: number): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>;

  // Network operations
  createNetwork(name: string, options?: NetworkOptions): Promise<void>;
  removeNetwork(name: string): Promise<void>;
  connectContainerToNetwork(containerId: string, networkName: string): Promise<void>;
  disconnectContainerFromNetwork(containerId: string, networkName: string): Promise<void>;

  // Volume operations
  createVolume(name: string, options?: VolumeOptions): Promise<void>;
  removeVolume(name: string, force?: boolean): Promise<void>;
  listVolumes(): Promise<VolumeInfo[]>;

  // System operations
  getDockerInfo(): Promise<DockerSystemInfo>;
  cleanupUnusedResources(): Promise<CleanupResult>;

  // BROWSER-CONTROL — co-reap per-agent browser-unit sidecars by label. Optional so
  // non-Docker / test implementations need not provide it; teardown paths call it
  // best-effort. The full create/remove lifecycle lives on DockerContainerService.
  reapBrowserUnits?(filter?: { agentId?: string; workspaceId?: string }): Promise<number>;
  /** Reap browser-unit sidecars older than maxAgeMs (orphan backstop — see the sweeper). */
  reapStaleBrowserUnits?(maxAgeMs: number): Promise<number>;
  /** Lazily spawn (or return the existing) per-agent browser unit; returns the tenant-net
   *  broker URL the agent connects to. Optional — only DockerContainerService implements it. */
  createBrowserUnit?(opts: {
    agentId: string;
    workspaceId: string;
    gateUrl?: string;
    gateToken?: string;
    captureUrl?: string;
    startUrl?: string;
    // BROWSER-EXTENSION-RELAY device backend: drive the user's OWN browser through the relay.
    mode?: 'cloud' | 'device';
    relayUrl?: string;
    pairingCode?: string;
    relayToken?: string;
  }): Promise<{ brokerUrl: string; containerId: string }>;
  removeBrowserUnit?(agentId: string): Promise<void>;
}

export interface LogOptions {
  readonly tail?: number; // Number of lines to show from the end
  readonly since?: Date; // Show logs since timestamp
  readonly follow?: boolean; // Follow log output
  readonly timestamps?: boolean; // Include timestamps
}

export interface ContainerFilters {
  readonly status?: string[]; // Filter by status (running, stopped, etc.)
  readonly label?: Record<string, string>; // Filter by labels
  readonly name?: string; // Filter by container name pattern
}

export interface NetworkOptions {
  readonly driver?: string; // Network driver (bridge, overlay, etc.)
  readonly internal?: boolean; // Internal network (no external connectivity)
  readonly ipam?: {
    readonly subnet: string;
    readonly gateway?: string;
  };
  readonly labels?: Record<string, string>;
}

export interface VolumeOptions {
  readonly driver?: string; // Volume driver
  readonly labels?: Record<string, string>;
  readonly driverOpts?: Record<string, string>;
}

export interface VolumeInfo {
  readonly name: string;
  readonly driver: string;
  readonly mountpoint: string;
  readonly labels: Record<string, string>;
  readonly scope: string;
}

export interface DockerSystemInfo {
  readonly containers: number;
  readonly containersRunning: number;
  readonly containersPaused: number;
  readonly containersStopped: number;
  readonly images: number;
  readonly serverVersion: string;
  readonly totalMemory: number;
  readonly cpus: number;
  readonly operatingSystem: string;
  readonly architecture: string;
}

export interface CleanupResult {
  readonly containersDeleted: string[];
  readonly networksDeleted: string[];
  readonly volumesDeleted: string[];
  readonly imagesDeleted: string[];
  readonly spaceReclaimed: number; // Bytes
}

