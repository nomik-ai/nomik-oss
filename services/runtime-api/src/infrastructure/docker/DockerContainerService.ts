// 🟡 INFRASTRUCTURE LAYER - Docker Container Service Implementation

import Docker from 'dockerode';
import { promisify } from 'util';
import { Writable } from 'stream';
import * as fs from 'fs/promises';
import { existsSync } from 'fs';
import * as path from 'path';
import { appEnv, liveEnv } from '../config/environment';
import {
  ContainerService,
  ContainerInfo,
  ContainerCreateOptions,
  LogOptions,
  ContainerFilters,
  NetworkOptions,
  VolumeOptions,
  VolumeInfo,
  DockerSystemInfo,
  CleanupResult,
  ImageInspectInfo
} from '../../domain/services/ContainerService';
import { SandboxMetrics } from '../../domain/entities/Sandbox';
import appConfig from '../../config/environment';
import { SHARED_WORKSPACE_CONFIG } from '../../config/SharedWorkspaceConfig';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { WORKSPACE_CANON_PROVISIONER } from '../fs/WorkspaceCanonProvisioner';
import { Database, decryptSecret, generateUser, agentPrincipalScopedUserPermissions, createLogger } from '@nomik/platform';
import type { NatsConnectionProvider } from '../messaging/NatsConnectionProvider';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'DockerContainerService' });

/** Services that must be reachable from sandbox tenant networks via Docker DNS — exactly the
 *  hub set in `docs/specs/TENANT-NETWORK-ISOLATION.md` D-TNI-5. Other services (`postgres`,
 *  `redis`, `*-api`) intentionally OFF tenant nets — agents reach them via runtime-api proxy,
 *  not directly. Override per host via `SHARED_HUB_SERVICES` env (comma-separated). */
const DEFAULT_HUB_SERVICES = ['nats', 'preview-proxy', 'runtime-api'] as const;

/** Per-tenant network name pattern. workspaceId is a UUID → safe as a Docker network name. */
function tenantNetworkName(workspaceId: string): string {
  return `tenant-${workspaceId}`;
}

/** BROWSER-CONTROL — a running per-agent browser unit (Chrome + Policy Broker under
 *  gVisor). The agent reaches the broker via the tenant-net alias; runtime-api keeps the
 *  handle to reap it (on checkin, agent teardown, or TTL-lease expiry). */
export interface BrowserUnitHandle {
  containerId: string;
  name: string;
  /** ws:// URL the agent uses to reach the broker over the tenant network. */
  brokerUrl: string;
  tenantNetwork: string;
}

export interface CreateBrowserUnitOptions {
  agentId: string;
  workspaceId: string;
  image?: string;
  /** workspaces-api evaluateGate endpoint the broker calls (fail-closed if unset). */
  gateUrl?: string;
  /** per-session bearer the broker presents to the gate. */
  gateToken?: string;
  /** runtime-api /internal/browser-capture endpoint the broker POSTs a captured credential to
   *  (T1.1). Authed by the same per-session gateToken; absent ⇒ capture fails closed. */
  captureUrl?: string;
  /** optional initial navigation (e.g. a provider login for takeover). */
  startUrl?: string;
  /** Device backend (BROWSER-EXTENSION-RELAY): mode='device' runs the unit's broker against the
   *  user's OWN browser via the runtime-api relay — NO Chrome launched. Requires the relay fields. */
  mode?: 'cloud' | 'device';
  relayUrl?: string;
  pairingCode?: string;
  relayToken?: string;
  leaseMs?: number;
  onLeaseExpiry?: (agentId: string) => void;
}

export class DockerContainerService implements ContainerService {
  /** Max time startContainer() waits for a freshly-started container to report 'running'
   *  before giving up. Tolerant of a loaded host (replaces a fixed 2s sleep); a healthy
   *  spawn reaches running in well under a second. */
  private static readonly START_READY_TIMEOUT_MS = 15_000;
  private readonly docker: Docker;
  /** In-process mutex for ensureTenantNetwork — multiple concurrent spawns for the same brand-new
   *  workspace must wait on a single createNetwork call instead of racing it. Per D-TNI-8. */
  private readonly tenantNetworkLocks = new Map<string, Promise<string>>();

  /** BROWSER-CONTROL — TTL-lease timers per agent, so a decrypted browser profile can
   *  never outlive its lease. removeBrowserUnit clears the matching timer. */
  private readonly browserUnitLeases = new Map<string, ReturnType<typeof setTimeout>>();

  /** Set lazily by DIContainer AFTER NatsAgentMessagingGateway has registered its
   *  `onFirstOpen` callback on the pool. Used by createContainer to EAGERLY trigger the
   *  per-workspace bootstrap before the sandbox is started, so AGENT_* streams exist when
   *  the in-container worker tries to bind. Optional so legacy test paths that skip the
   *  full DI graph still work. */
  private workspaceNatsPool?: NatsConnectionProvider;

  constructor(dockerOptions?: Docker.DockerOptions, private readonly db?: Database) {
    // Socket resolution order: explicit DOCKER_SOCKET env → DOCKER_HOST env →
    // probe the common local runtimes. Covers Docker Desktop, Colima, OrbStack
    // on macOS, and the standard Linux path.
    const socketPath = DockerContainerService.resolveSocketPath();
    this.docker = new Docker(dockerOptions || { socketPath });
    logger.info('docker.initialized', { socketPath });
  }

  /** Wired by DIContainer after NatsAgentMessagingGateway has registered its
   *  bootstrap callback. Calling this also lets test fixtures that do construct the full
   *  graph trigger eager bootstrap without rebuilding constructor positional args. */
  setWorkspaceNatsPool(pool: NatsConnectionProvider): void {
    this.workspaceNatsPool = pool;
  }

  private static resolveSocketPath(): string {
    if (appEnv.docker.socket) return appEnv.docker.socket;
    const dockerHost = appEnv.docker.host;
    if (dockerHost && dockerHost.startsWith('unix://')) return dockerHost.slice('unix://'.length);
    if (process.platform === 'darwin') {
      const home = appEnv.docker.home;
      const candidates = [
        `${home}/.docker/run/docker.sock`,   // Docker Desktop
        `${home}/.colima/docker.sock`,       // Colima
        `${home}/.orbstack/run/docker.sock`, // OrbStack
      ];
      for (const c of candidates) if (existsSync(c)) return c;
    }
    return '/var/run/docker.sock';
  }

  async createContainer(options: ContainerCreateOptions): Promise<ContainerInfo> {
    try {
      // Extract agent and sandbox IDs from environment
      const agentId = options.environment?.AGENT_ID || 'default-agent';
      const sandboxId = options.environment?.SANDBOX_ID || `sandbox-${Date.now()}`;
      // FIX-2 F-HIGH-1: workspaceId MUST resolve — either explicitly supplied by
      // the caller, cached at session-create, or backstopped by the PG lookup in
      // `getOrLoad`. The legacy flat path is removed at the SHARED_WORKSPACE_CONFIG
      // layer; resolving a real value here is the only way a container ever boots.
      const explicit = options.environment?.WORKSPACE_ID;
      const workspaceId = explicit && explicit.length > 0
        ? explicit
        : await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
      // PR4 P3 phase 2c: mint per-agent NATS user creds signed by THIS workspace's
      // account. Worker/mcp/persistent-daemon read NATS_CREDS via
      // `credsAuthenticator()`; their boot-guards refuse to start when it's missing
      // (no fallback token-mode).
      const natsCreds = await this.mintNatsCreds(workspaceId, agentId);

      // INCIDENT-2026-05-29-SANDBOX-RESTART-LOOP follow-up — eagerly open the workspace's
      // NATS account so NatsAgentMessagingGateway.onFirstOpen fires + provisionAgentStreams
      // runs BEFORE the in-container worker tries to bind to AGENT_INBOX. Without this, the
      // gateway's bootstrap is lazy ("opens on first publish/subscribe") — for a brand-new
      // workspace whose first activity is a sandbox create, the worker reaches `consumers.add`
      // BEFORE bootstrap has run → "stream not found" → restart-loop. The pool's LRU caches
      // the open connection so this is a no-op on subsequent sandboxes for the same workspace.
      // Failure here is logged but does NOT fail the sandbox create (the worker will OOM with
      // a loud "stream not found" anyway → operator already alerted by existing healthcheck).
      if (this.workspaceNatsPool) {
        // Best-effort: NatsConnectionProvider.open now fail-fasts (rejects, not hangs) when the
        // workspace account can't connect, so this .catch fires promptly instead of freezing
        // the spawn. Failure here is logged but does NOT fail the create — the worker also
        // bootstraps lazily.
        await this.workspaceNatsPool.get(workspaceId).catch((err) => {
          logger.warn('eager-bootstrap.failed', {
            workspaceId, agentId,
            err: err?.message ?? String(err),
            note: 'gateway bootstrapWorkspace did not run — worker may hit "stream not found" + restart-loop',
          });
        });
      }

      // Single immutable build of options.environment — pin the resolved
      // workspaceId (so buildDockerConfig doesn't re-resolve) and the freshly-minted
      // NATS_CREDS in one pass.
      options = {
        ...options,
        environment: {
          ...(options.environment || {}),
          WORKSPACE_ID: workspaceId,
          NATS_CREDS: natsCreds,
        },
      };

      // Ensure workspace directories exist (incl. the per-agent memory store dir) under the SAME
      // workspace-scoped path the bind mount will use.
      await this.ensureWorkspaceDirectories(agentId, sandboxId, workspaceId);

      // 🆕 Per-tenant Docker network isolation (`docs/specs/TENANT-NETWORK-ISOLATION.md`).
      // When TENANT_NETWORK_ISOLATION=true, lazy-provision `tenant-<workspaceId>` + attach the
      // hub services (NATS · preview-proxy · runtime-api). The resolved network name flows into
      // buildDockerConfig via the dedicated override. Fail-loud per D-TNI-9 — no fallback to the
      // shared network, that would silently re-create the cross-tenant affordance we're closing.
      let resolvedTenantNet: string | undefined;
      if (appEnv.docker.tenantNetworkIsolation) {
        resolvedTenantNet = await this.ensureTenantNetwork(workspaceId);
      }

      // 🛡 Image-identity guard (INCIDENT-2026-06-02 — Nomik permanently "offline").
      // The sandbox image MUST be the s6-supervised runtime (`ENTRYPOINT ["/init"]`). If
      // `AGENT_RUNTIME_IMAGE` / `agentworkspace/sandbox:latest` resolves to a stub or placeholder
      // (e.g. the manual bootstrap BusyBox `sleep infinity` image, which has no entrypoint), the
      // container starts fine but runs NO agent worker — the agent comes up permanently offline
      // with zero errors, and nothing reaps it (the container is "running", so the stuck-agent
      // reconciler never refires it). Fail CLOSED + LOUD here instead of spawning a brain-dead
      // sandbox. Only rejects when the image is present AND clearly not the sandbox runtime; a
      // missing/uninspectable image (imgInfo === null) falls through to docker's own create error.
      const imgInfo = await this.inspectImage(options.image).catch(() => null);
      if (imgInfo && !DockerContainerService._imageIsSpawnable(imgInfo)) {
        const ver = imgInfo.labels['org.opencontainers.image.version'] || 'unknown';
        throw new Error(
          `refusing to spawn agent ${agentId}: image '${options.image}' (${imgInfo.imageId.slice(0, 19)}, ` +
          `version=${ver}, entrypoint=${JSON.stringify(imgInfo.entrypoint)}) is not the s6 sandbox runtime. ` +
          `'${options.image}' likely points at a stub/placeholder — re-tag it to a real build ` +
          `(e.g. \`docker tag agentworkspace/sandbox:<sha> ${options.image}\`).`,
        );
      }

      // Prepare Docker container creation options with shared workspace
      const containerConfig = this.buildDockerConfig(options, resolvedTenantNet);

      // Create the container
      const container = await this.docker.createContainer(containerConfig);

      // Get container info
      const containerInfo = await container.inspect();

      return {
        containerId: containerInfo.Id,
        status: containerInfo.State.Status,
        workspacePath: options.volumes.workspacePath,
        ipAddress: this.extractIpAddress(containerInfo),
        ports: this.extractPorts(containerInfo)
      };

    } catch (error) {
      throw new Error(`Failed to create container: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async startContainer(containerId: string): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      await container.start();
      // Wait for the daemon to actually report the container 'running' — a fixed sleep
      // is a race: under a loaded host (e.g. CI running many jobs) docker's start() can
      // return before the container transitions to running, and a single downstream
      // readiness check then false-negatives. Polling also catches a container that
      // exits immediately and surfaces its exit code in the thrown error (the caller
      // turns this into a CONTAINER_NOT_AVAILABLE with a precise reason instead of an
      // opaque "not running").
      const deadlineMs = Date.now() + DockerContainerService.START_READY_TIMEOUT_MS;
      for (;;) {
        const info = await container.inspect();
        const status = info.State?.Status;
        if (status === 'running') return;
        if (status === 'exited' || status === 'dead') {
          throw new Error(
            `container exited immediately on start (status=${status}, exitCode=${info.State?.ExitCode}, ` +
            `oomKilled=${info.State?.OOMKilled}, error=${JSON.stringify(info.State?.Error ?? '')})`,
          );
        }
        if (Date.now() > deadlineMs) {
          throw new Error(`container did not reach 'running' within ${DockerContainerService.START_READY_TIMEOUT_MS}ms (status=${status})`);
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    } catch (error) {
      throw new Error(`Failed to start container ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async stopContainer(containerId: string, timeoutSeconds: number = 10): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      await container.stop({ t: timeoutSeconds });
    } catch (error) {
      // If container is already stopped, don't throw error
      if (error instanceof Error && (
        error.message.includes('not running') ||
        error.message.includes('already stopped')
      )) {
        return;
      }
      throw new Error(`Failed to stop container ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async removeContainer(containerId: string, force: boolean = false): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      await container.remove({ force });
    } catch (error) {
      throw new Error(`Failed to remove container ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  // ── BROWSER-CONTROL — per-agent browser-unit sidecar lifecycle ────────────────
  // A hardened, gVisor-isolated, ephemeral sidecar (Chrome + the Policy Broker) on the
  // agent's tenant network. The broker is the only reachable surface; Chrome's CDP is
  // loopback-only inside the unit. Reaped on checkin / agent teardown / TTL-lease expiry.
  // See docs/specs/BROWSER-CONTROL.md §7 + BROWSER-CONTROL-PRODUCTION-PLAN.md PR3.
  private static readonly BROWSER_UNIT_PORT = 9300;

  async createBrowserUnit(opts: CreateBrowserUnitOptions): Promise<BrowserUnitHandle> {
    const { agentId, workspaceId } = opts;
    const image = opts.image ?? appEnv.docker.browserUnitImage;
    const name = `browser-unit-${agentId}`;
    const alias = `${agentId}-browser`;
    const port = DockerContainerService.BROWSER_UNIT_PORT;

    // Same tenant-network boundary as the agent's sandbox (cross-tenant unreachable).
    const tenantNet = appEnv.docker.tenantNetworkIsolation
      ? await this.ensureTenantNetwork(workspaceId)
      : 'bridge';

    // Idempotent (ensure semantics): reuse a running unit for this agent; clear a stale one.
    const existing = await this.docker.getContainer(name).inspect().catch(() => null);
    if (existing?.State?.Running) {
      logger.info('browser-unit.reused', { agentId, name });
      return { containerId: existing.Id, name, brokerUrl: `ws://${alias}:${port}`, tenantNetwork: tenantNet };
    }
    if (existing) {
      await this.docker.getContainer(name).remove({ force: true }).catch(() => { /* stale, recreate */ });
    }

    // gVisor (runsc) is the kernel boundary in prod. Hosts without runsc (dev/Mac) set
    // BROWSER_UNIT_RUNTIME=runc to fall back to the default runtime.
    const runtime = appEnv.docker.browserUnitRuntime;

    // Device backend runs `device-main.js` (broker + relay client, NO Chrome): inject the relay
    // credentials instead of START_URL. Cloud backend is unchanged.
    const isDevice = opts.mode === 'device';
    const env = isDevice
      ? [
          `UNIT_PORT=${port}`,
          'MODE=device',
          ...(opts.relayUrl ? [`RELAY_URL=${opts.relayUrl}`] : []),
          ...(opts.pairingCode ? [`PAIRING_CODE=${opts.pairingCode}`] : []),
          ...(opts.relayToken ? [`RELAY_TOKEN=${opts.relayToken}`] : []),
          ...(opts.gateUrl ? [`GATE_URL=${opts.gateUrl}`] : []),
          ...(opts.gateToken ? [`GATE_TOKEN=${opts.gateToken}`] : []),
          ...(opts.captureUrl ? [`CAPTURE_URL=${opts.captureUrl}`] : []),
        ]
      : [
          `UNIT_PORT=${port}`,
          ...(opts.gateUrl ? [`GATE_URL=${opts.gateUrl}`] : []),
          ...(opts.gateToken ? [`GATE_TOKEN=${opts.gateToken}`] : []),
          ...(opts.captureUrl ? [`CAPTURE_URL=${opts.captureUrl}`] : []),
          ...(opts.startUrl ? [`START_URL=${opts.startUrl}`] : []),
        ];

    const config: Docker.ContainerCreateOptions = {
      name,
      Image: image,
      Labels: {
        'nomik.kind': 'browser-unit',
        'nomik.agent-id': agentId,
        'nomik.workspace-id': workspaceId,
      },
      Env: env,
      // Device mode skips Chrome — run the relay entrypoint instead of the cloud one.
      ...(isDevice ? { Cmd: ['node', 'dist/device-main.js'] } : {}),
      HostConfig: {
        Runtime: runtime,
        NetworkMode: tenantNet,
        // Linux compat for `host.docker.internal` (Mac/Win auto-resolve) — same
        // mapping as the main sandbox + docker-compose.yml infra containers.
        ExtraHosts: ['host.docker.internal:host-gateway'],
        // 1 CPU / 1 GiB, no swap (predictable OOM). Chrome needs a real /dev/shm.
        CpuPeriod: 100000,
        CpuQuota: 100000,
        Memory: 1024 * 1024 * 1024,
        MemorySwap: 1024 * 1024 * 1024,
        PidsLimit: 512,
        ShmSize: 1024 * 1024 * 1024,
        // Hardened: no caps, no privilege escalation, read-only rootfs + only the
        // writable tmpfs Chrome needs (user-data-dir under /tmp, $HOME for .config/.cache).
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        ReadonlyRootfs: true,
        Tmpfs: { '/tmp': 'size=512m', '/home/node': 'size=256m' },
        // Ephemeral: never auto-restart — lease/checkin reaps it.
        RestartPolicy: { Name: 'no' },
      },
      NetworkingConfig: {
        EndpointsConfig: {
          [tenantNet]: { Aliases: [alias] },
        },
      },
    };

    const container = await this.docker.createContainer(config);
    await container.start();
    const info = await container.inspect();

    // TTL lease: force-wipe on expiry so a decrypted profile can't outlive its lease.
    const leaseMs = opts.leaseMs ?? appEnv.docker.browserUnitLeaseMs;
    const lease = setTimeout(() => {
      void this.removeBrowserUnit(agentId).finally(() => opts.onLeaseExpiry?.(agentId));
    }, leaseMs);
    if (typeof lease.unref === 'function') lease.unref();
    this.browserUnitLeases.set(agentId, lease);

    logger.info('browser-unit.created', { agentId, workspaceId, name, tenantNet, runtime, image });
    return { containerId: info.Id, name, brokerUrl: `ws://${alias}:${port}`, tenantNetwork: tenantNet };
  }

  /** Idempotent: clears the lease + force-removes the unit. Safe to call repeatedly. */
  async removeBrowserUnit(agentId: string): Promise<void> {
    const lease = this.browserUnitLeases.get(agentId);
    if (lease) { clearTimeout(lease); this.browserUnitLeases.delete(agentId); }
    try {
      await this.docker.getContainer(`browser-unit-${agentId}`).remove({ force: true });
      logger.info('browser-unit.removed', { agentId });
    } catch (err: any) {
      if (err?.statusCode === 404) return; // already gone
      logger.warn('browser-unit.remove.failed', { agentId, err: err?.message ?? String(err) });
    }
  }

  /** Co-reap: remove browser-unit sidecars by label. forgetAgent passes {agentId};
   *  the orphan sweeper passes {} (or {workspaceId}) to clear leaked units. Best-effort
   *  per unit — a missing unit is success. Returns the count reaped. */
  async reapBrowserUnits(filter: { agentId?: string; workspaceId?: string } = {}): Promise<number> {
    const label = ['nomik.kind=browser-unit'];
    if (filter.agentId) label.push(`nomik.agent-id=${filter.agentId}`);
    if (filter.workspaceId) label.push(`nomik.workspace-id=${filter.workspaceId}`);
    let reaped = 0;
    try {
      const units = await this.docker.listContainers({ all: true, filters: { label } });
      for (const u of units) {
        try { await this.docker.getContainer(u.Id).remove({ force: true }); reaped++; }
        catch (err: any) { if (err?.statusCode !== 404) logger.warn('browser-unit.reap.failed', { id: u.Id.slice(0, 12), err: err?.message ?? String(err) }); }
      }
    } catch (err: any) {
      logger.warn('browser-unit.reap.list_failed', { err: err?.message ?? String(err) });
    }
    return reaped;
  }

  /** Orphan backstop: reap browser-unit sidecars older than maxAgeMs. The in-process
   *  TTL lease force-wipes a unit at ~10 min, but that timer is lost if runtime-api
   *  restarts — so the sweeper calls this to remove any unit that outlived its lease
   *  (a decrypted profile must not linger). Returns the count reaped. */
  async reapStaleBrowserUnits(maxAgeMs: number): Promise<number> {
    const cutoffSec = (Date.now() - maxAgeMs) / 1000; // docker `Created` is unix seconds
    let reaped = 0;
    try {
      const units = await this.docker.listContainers({ all: true, filters: { label: ['nomik.kind=browser-unit'] } });
      for (const u of units) {
        if (u.Created > cutoffSec) continue; // young enough — still within a valid lease
        try { await this.docker.getContainer(u.Id).remove({ force: true }); reaped++; }
        catch (err: any) { if (err?.statusCode !== 404) logger.warn('browser-unit.reap_stale.failed', { id: u.Id.slice(0, 12), err: err?.message ?? String(err) }); }
      }
      if (reaped > 0) logger.info('browser-unit.reaped_stale', { reaped, maxAgeMs });
    } catch (err: any) {
      logger.warn('browser-unit.reap_stale.list_failed', { err: err?.message ?? String(err) });
    }
    return reaped;
  }

  async inspectContainer(containerId: string): Promise<ContainerInfo | null> {
    try {
      const container = this.docker.getContainer(containerId);
      const containerInfo = await container.inspect();

      return {
        containerId: containerInfo.Id,
        status: containerInfo.State.Status,
        workspacePath: this.extractWorkspacePath(containerInfo),
        ipAddress: this.extractIpAddress(containerInfo),
        ports: this.extractPorts(containerInfo)
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes('No such container')) {
        return null;
      }
      throw new Error(`Failed to inspect container ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async inspectContainerImage(containerId: string): Promise<ImageInspectInfo | null> {
    try {
      const container = this.docker.getContainer(containerId);
      const info = await container.inspect();
      // `info.Image` is the content-addressed sha256:… of the image the container runs.
      // We inspect THAT (not the container's RepoTag, which can lag/rebuild) to read labels.
      return await this.inspectImage(info.Image);
    } catch (error) {
      if (error instanceof Error && error.message.includes('No such container')) return null;
      // Best-effort — image-identity capture is observability, never block container ops.
      logger.warn('docker.inspect_container_image.failed', {
        containerId: containerId.substring(0, 12),
        err: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async inspectImage(imageRef: string): Promise<ImageInspectInfo | null> {
    try {
      const image = this.docker.getImage(imageRef);
      const info: any = await image.inspect();
      // `Image.Id` is the content-addressed sha256 of the image layers — stable
      // for the same source, identical for local-only AND pushed images, and
      // never affected by re-tagging. Spec §3 calls this field `digest` (the
      // host-side "ground truth" identity); we use Id as the source because
      // RepoDigests (manifest digest) only exists after a registry push and
      // diverges from Id, which would break drift comparison across boots.
      const imageId: string = info.Id || '';
      const labels: Record<string, string> = (info.Config && info.Config.Labels) || {};
      const entrypoint: string[] | null =
        info.Config && Array.isArray(info.Config.Entrypoint) ? info.Config.Entrypoint : null;
      return { digest: imageId, imageId, labels, entrypoint };
    } catch (error) {
      if (error instanceof Error && (error.message.includes('No such image') || error.message.includes('no such image'))) {
        return null;
      }
      logger.warn('docker.inspect_image.failed', {
        imageRef,
        err: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async getContainerMetrics(containerId: string): Promise<SandboxMetrics> {
    try {
      const container = this.docker.getContainer(containerId);
      const stats = await container.stats({ stream: false });

      // Calculate CPU usage percentage
      const cpuUsage = this.calculateCpuUsage(stats);

      // Get memory usage
      const memoryUsage = stats.memory_stats.usage || 0;

      // Get network stats
      const networkRx = this.calculateNetworkRx(stats);
      const networkTx = this.calculateNetworkTx(stats);

      // Get disk usage (approximation from container size)
      const diskUsage = stats.storage_stats?.read_size_bytes || 0;

      return {
        cpuUsage,
        memoryUsage,
        networkRx,
        networkTx,
        diskUsage,
        timestamp: new Date()
      };

    } catch (error) {
      throw new Error(`Failed to get container metrics ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async getContainerLogs(containerId: string, options?: LogOptions): Promise<string> {
    try {
      const container = this.docker.getContainer(containerId);

      const logOptions: any = {
        stdout: true,
        stderr: true,
        timestamps: options?.timestamps || false,
        follow: options?.follow || false
      };

      if (options?.tail) {
        logOptions.tail = options.tail;
      }

      if (options?.since) {
        logOptions.since = Math.floor(options.since.getTime() / 1000);
      }

      const logs = await container.logs(logOptions) as unknown as any;
      return logs.toString('utf8');

    } catch (error) {
      throw new Error(`Failed to get container logs ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async listContainers(filters?: ContainerFilters): Promise<ContainerInfo[]> {
    try {
      const listOptions: any = { all: true };

      if (filters) {
        const dockerFilters: any = {};

        if (filters.status) {
          dockerFilters.status = filters.status;
        }

        if (filters.label) {
          dockerFilters.label = Object.entries(filters.label).map(([key, value]) => `${key}=${value}`);
        }

        if (filters.name) {
          dockerFilters.name = [filters.name];
        }

        listOptions.filters = dockerFilters;
      }

      const containers = await this.docker.listContainers(listOptions) as unknown as any[];

      return containers.map((container: any) => ({
        containerId: container.Id,
        status: container.Status,
        workspacePath: this.extractWorkspacePathFromContainer(container),
        ipAddress: this.extractIpAddressFromContainer(container),
        ports: container.Ports?.map((p: any) => p.PublicPort).filter(Boolean) || []
      }));

    } catch (error) {
      throw new Error(`Failed to list containers: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async listSandboxContainers(): Promise<import('../../domain/services/ContainerService').SandboxContainerRef[]> {
    // All agent sandbox containers (running OR stopped) carry the
    // agentworkspace.service=sandbox label (set at create, ~line 1144). Read the
    // agent/sandbox ids + Created off the cheap list response — no per-container
    // inspect. Errors bubble (the sweeper catches + skips the reap pass).
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: ['agentworkspace.service=sandbox'] },
    }) as unknown as Array<{ Id: string; Created?: number; Labels?: Record<string, string> }>;
    return containers.map((c) => ({
      containerId: c.Id,
      agentId: c.Labels?.['agentworkspace.agent-id'] ?? '',
      sandboxId: c.Labels?.['agentworkspace.sandbox-id'] ?? '',
      createdSec: typeof c.Created === 'number' ? c.Created : 0,
    }));
  }

  async isContainerRunning(containerId: string): Promise<boolean> {
    try {
      const containerInfo = await this.inspectContainer(containerId);
      logger.debug('docker.container.status', {
        containerId: containerId.substring(0, 12),
        status: containerInfo?.status,
      });
      return containerInfo?.status === 'running' || false;
    } catch (error) {
      logger.error('docker.container.check.error', {
        containerId: containerId.substring(0, 12),
        err: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async waitForContainer(containerId: string, condition: 'not-running' | 'next-exit'): Promise<number> {
    try {
      const container = this.docker.getContainer(containerId);
      const result = await container.wait({ condition });
      return result.StatusCode;
    } catch (error) {
      throw new Error(`Failed to wait for container ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async killContainer(containerId: string, signal: string = 'SIGTERM'): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      await container.kill({ signal });
    } catch (error) {
      throw new Error(`Failed to kill container ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async createNetwork(name: string, options?: NetworkOptions): Promise<void> {
    try {
      const networkConfig: any = {
        Name: name,
        Driver: options?.driver || 'bridge',
        Internal: options?.internal || false,
        Labels: options?.labels || {}
      };

      if (options?.ipam) {
        networkConfig.IPAM = {
          Config: [{
            Subnet: options.ipam.subnet,
            Gateway: options.ipam.gateway
          }]
        };
      }

      await this.docker.createNetwork(networkConfig);
    } catch (error) {
      throw new Error(`Failed to create network ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async removeNetwork(name: string): Promise<void> {
    try {
      const network = this.docker.getNetwork(name);
      await network.remove();
    } catch (error) {
      throw new Error(`Failed to remove network ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async connectContainerToNetwork(containerId: string, networkName: string): Promise<void> {
    try {
      const network = this.docker.getNetwork(networkName);
      await network.connect({ Container: containerId });
    } catch (error) {
      throw new Error(`Failed to connect container ${containerId} to network ${networkName}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async disconnectContainerFromNetwork(containerId: string, networkName: string): Promise<void> {
    try {
      const network = this.docker.getNetwork(networkName);
      await network.disconnect({ Container: containerId });
    } catch (error) {
      throw new Error(`Failed to disconnect container ${containerId} from network ${networkName}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /** Resolve (or lazily create) the tenant-scoped Docker bridge for `workspaceId`, and ensure the
   *  small set of "hub" services (NATS · preview-proxy · runtime-api) are attached to it.
   *  Returns the network name. Idempotent; concurrent calls for the same workspaceId share a
   *  single promise via the in-process mutex. Per `docs/specs/TENANT-NETWORK-ISOLATION.md` §3
   *  D-TNI-1..9. FAIL-LOUD on any error — NO silent fallback to the shared network (that would
   *  defeat the whole point). */
  async ensureTenantNetwork(workspaceId: string): Promise<string> {
    if (!workspaceId) throw new Error('ensureTenantNetwork: workspaceId is required');
    const existing = this.tenantNetworkLocks.get(workspaceId);
    if (existing) return existing;
    const promise = this._provisionTenantNetwork(workspaceId);
    this.tenantNetworkLocks.set(workspaceId, promise);
    // Clear the entry once the call SETTLES (success OR failure) so this is a pure in-flight
    // mutex — it dedups CONCURRENT spawns for the same workspace, but is NOT a permanent memo.
    // Every later spawn re-runs the idempotent _provisionTenantNetwork (inspect → create-on-404),
    // so a tenant network that was reaped after its last sandbox was swept gets RE-CREATED on the
    // next spawn instead of the caller inheriting a stale "it already exists" resolution.
    // BUG FIXED (INCIDENT 2026-06-02): the previous form deleted only on failure, so a resolved
    // promise was cached for the life of the process. After a runtime-api restart + orphan-session
    // sweep freed the sandboxes and the empty tenant networks were removed, every alwaysOn-Nomik
    // respawn hit the memo, skipped re-creation, and failed `container.start` with
    // "network tenant-… not found" → agents stayed dead until the process was bounced again.
    // The cleanup branch swallows its OWN copy of any rejection (`.catch`) so this floating chain
    // never becomes an unhandledRejection; the real caller still awaits `promise` and surfaces the
    // error. `.finally` then clears the lock on both success and failure.
    void promise
      .catch(() => { /* handled by the caller awaiting `promise` */ })
      .finally(() => {
        // Guard against deleting a newer in-flight call's entry (defensive; the map only ever holds
        // one promise per workspace at a time under this mutex).
        if (this.tenantNetworkLocks.get(workspaceId) === promise) {
          this.tenantNetworkLocks.delete(workspaceId);
        }
      });
    return promise;
  }

  private async _provisionTenantNetwork(workspaceId: string): Promise<string> {
    const name = tenantNetworkName(workspaceId);

    // 1. Try inspect first — fast path when the network already exists.
    let needsCreate = false;
    try {
      await this.docker.getNetwork(name).inspect();
    } catch (err: any) {
      if (err?.statusCode === 404) {
        needsCreate = true;
      } else {
        throw new Error(`ensureTenantNetwork(${workspaceId}): inspect failed: ${err?.message || err}`);
      }
    }

    // 2. Create (idempotent) — catch the 409 that fires when another runtime-api raced us.
    if (needsCreate) {
      try {
        await this.docker.createNetwork({
          Name: name,
          Driver: 'bridge',
          Internal: false, // D-TNI-4: outbound NAT permitted (apt/npm/model APIs); inbound-only isolation between tenants
          Attachable: false,
          Labels: {
            'nomik.managed': 'true',
            'nomik.tenant': workspaceId,
          },
        });
      } catch (err: any) {
        // 409 = network with this name already exists. Either the inspect-then-create raced another
        // process, or the label-less network was created by a prior tool. Treat as success.
        if (err?.statusCode !== 409) {
          throw new Error(`ensureTenantNetwork(${workspaceId}): createNetwork failed: ${err?.message || err}`);
        }
      }
    }

    // 3. Connect the hub services. Each connect is best-effort idempotent: 403 = "already
    // connected to this network" = success. Other failures propagate (e.g. service container
    // not running) — fail-loud per D-TNI-9.
    const hubServices = (liveEnv.sharedHubServices()?.split(',').map((s) => s.trim()).filter(Boolean))
      ?? [...DEFAULT_HUB_SERVICES];
    const resolved: Array<{ svc: string; containerId: string }> = [];
    for (const svc of hubServices) {
      // 🚨 Resolve the actual container ID — under Coolify, container names are
      // `<resource_uuid>-<deployment_id>`, NOT the service's human name. The platform tags
      // containers with `coolify.resourceName=<name>` / `com.docker.compose.service=<name>`,
      // so we look up by those labels first. Falls through to the literal name (dev compose,
      // which DOES use container_name: nats) and finally accepts 404 as "service not on this
      // host" (e.g. Mac dev where runtime-api is a host process, not a container).
      const containerId = await this._resolveHubContainerId(svc);
      if (!containerId) {
        logger.debug('tenantNet.hub.skip', { tenantNet: name, svc, reason: 'no container matches this hub service on this host' });
        continue;
      }
      try {
        // 🚨 Aliases:[svc] is load-bearing. Agents connect to NATS_URL=nats://nats:4222
        // (the SERVICE name), but under Coolify the container is named
        // `<uuid>-<deploy>`, so without an explicit alias `nats` does NOT resolve
        // on the tenant network — agents fail with `getaddrinfo EAI_AGAIN nats` and
        // restart-loop. Dev compose happened to work only because it sets
        // `container_name: nats` (hostname == service name). Bind each hub to its
        // service name so resolution is identical across dev + Coolify.
        await this.docker.getNetwork(name).connect({
          Container: containerId,
          EndpointConfig: { Aliases: [svc] },
        });
        resolved.push({ svc, containerId });
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (err?.statusCode === 403 || /already exists in network/i.test(msg)) {
          resolved.push({ svc, containerId });
          continue;
        }
        throw new Error(`ensureTenantNetwork(${workspaceId}): connect ${svc} (id=${containerId}) → ${name} failed: ${msg}`);
      }
    }

    logger.info('tenantNet.ready', { workspaceId, tenantNet: name, hubServices, resolved });
    return name;
  }

  /** Resolve a hub-service name (e.g. "nats") to a real Docker container ID on this host.
   *  Tries in order: (1) literal name (compose dev), (2) `coolify.resourceName=<name>` label
   *  (Coolify managed apps), (3) `com.docker.compose.service=<name>` label (other compose
   *  variants). Returns the FIRST running container's ID, or null when nothing matches —
   *  null is "service not on this host," which is a legitimate state (the caller skips). */
  private async _resolveHubContainerId(svc: string): Promise<string | null> {
    // 1. Literal name (compose dev where docker-compose.yml has `container_name: nats`).
    try {
      const inspect: any = await this.docker.getContainer(svc).inspect();
      if (inspect?.State?.Running) return inspect.Id;
    } catch (err: any) {
      if (err?.statusCode !== 404) throw err;
    }
    // 2. Coolify label.
    const coolifyMatches = await this.docker.listContainers({
      filters: { label: [`coolify.resourceName=${svc}`], status: ['running'] } as any,
    });
    if (coolifyMatches.length > 0 && coolifyMatches[0]?.Id) return coolifyMatches[0].Id;
    // 3. Other compose variants.
    const composeMatches = await this.docker.listContainers({
      filters: { label: [`com.docker.compose.service=${svc}`], status: ['running'] } as any,
    });
    if (composeMatches.length > 0 && composeMatches[0]?.Id) return composeMatches[0].Id;
    return null;
  }

  async createVolume(name: string, options?: VolumeOptions): Promise<void> {
    try {
      const volumeConfig: any = {
        Name: name,
        Driver: options?.driver || 'local',
        Labels: options?.labels || {},
        DriverOpts: options?.driverOpts || {}
      };

      await this.docker.createVolume(volumeConfig);
    } catch (error) {
      throw new Error(`Failed to create volume ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async removeVolume(name: string, force: boolean = false): Promise<void> {
    try {
      const volume = this.docker.getVolume(name);
      await volume.remove({ force });
    } catch (error) {
      throw new Error(`Failed to remove volume ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async listVolumes(): Promise<VolumeInfo[]> {
    try {
      const volumeList = await this.docker.listVolumes();

      return volumeList.Volumes?.map(volume => ({
        name: volume.Name,
        driver: volume.Driver,
        mountpoint: volume.Mountpoint,
        labels: volume.Labels || {},
        scope: volume.Scope || 'local'
      })) || [];
    } catch (error) {
      throw new Error(`Failed to list volumes: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async executeCommand(containerId: string, command: string[]): Promise<void> {
    try {
      const container = this.docker.getContainer(containerId);
      const exec = await container.exec({
        Cmd: command,
        AttachStdout: true,
        AttachStderr: true
      });
      await exec.start({});
    } catch (error) {
      throw new Error(`Failed to execute command in container ${containerId}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  // The running container id for an agent (matched by the label set in buildDockerConfig), or null.
  async findContainerIdByAgentId(agentId: string): Promise<string | null> {
    const containers = await this.docker.listContainers({
      filters: { label: [`agentworkspace.agent-id=${agentId}`], status: ['running'] },
    } as any) as unknown as any[];
    return containers[0]?.Id ?? null;
  }

  // Run a command in a container and capture stdout/stderr (demuxed) + exit code. Used by the
  // container-FS browser. Output is byte-capped to avoid pulling a huge file fully into memory.
  async execCapture(containerId: string, cmd: string[], maxBytes = 16 * 1024 * 1024): Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }> {
    const container = this.docker.getContainer(containerId);
    const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: false });
    const stream = await exec.start({ hijack: true, stdin: false });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let total = 0;
    const stdoutW = new Writable({ write(chunk, _enc, cb) { total += chunk.length; if (total <= maxBytes) stdoutChunks.push(chunk as Buffer); cb(); } });
    const stderrW = new Writable({ write(chunk, _enc, cb) { stderrChunks.push(chunk as Buffer); cb(); } });
    this.docker.modem.demuxStream(stream, stdoutW, stderrW);
    await new Promise<void>((resolve, reject) => { stream.on('end', resolve); stream.on('error', reject); });
    const info = await exec.inspect();
    return { stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks), exitCode: info.ExitCode ?? 0 };
  }

  // Lightweight liveness probe for /health — true iff the Docker daemon answers.
  async ping(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async getDockerInfo(): Promise<DockerSystemInfo> {
    try {
      const info = await this.docker.info();

      return {
        containers: info.Containers,
        containersRunning: info.ContainersRunning,
        containersPaused: info.ContainersPaused,
        containersStopped: info.ContainersStopped,
        images: info.Images,
        serverVersion: info.ServerVersion,
        totalMemory: info.MemTotal,
        cpus: info.NCPU,
        operatingSystem: info.OperatingSystem,
        architecture: info.Architecture
      };
    } catch (error) {
      throw new Error(`Failed to get Docker info: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async cleanupUnusedResources(): Promise<CleanupResult> {
    try {
      // Prune containers, networks, volumes, and images
      const [containerPrune, networkPrune, volumePrune, imagePrune] = await Promise.all([
        this.docker.pruneContainers(),
        this.docker.pruneNetworks(),
        this.docker.pruneVolumes(),
        this.docker.pruneImages()
      ]);

      return {
        containersDeleted: containerPrune.ContainersDeleted || [],
        networksDeleted: networkPrune.NetworksDeleted || [],
        volumesDeleted: volumePrune.VolumesDeleted || [],
        imagesDeleted: imagePrune.ImagesDeleted?.map((img: any) => img.Deleted).filter(Boolean) || [],
        spaceReclaimed: (containerPrune.SpaceReclaimed || 0) +
                       ((networkPrune as any).SpaceReclaimed || 0) +
                       (volumePrune.SpaceReclaimed || 0) +
                       (imagePrune.SpaceReclaimed || 0)
      };
    } catch (error) {
      throw new Error(`Failed to cleanup unused resources: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  // Private helper methods
  private buildDockerConfig(options: ContainerCreateOptions, tenantNetOverride?: string): any {
    // Extract agent ID
    const agentId = options.environment?.AGENT_ID || 'default-agent';

    // FIX-2 F-HIGH-1: createContainer pinned WORKSPACE_ID into options.environment
    // before calling here, so we can read it directly. No fallback to the legacy
    // flat layout — the path builder throws if workspaceId is missing.
    const workspaceId = options.environment?.WORKSPACE_ID;
    if (!workspaceId) {
      throw new Error(
        `buildDockerConfig: WORKSPACE_ID missing in options.environment for agent ${agentId}`,
      );
    }

    // Get shared workspace volume mounts
    const sharedVolumeMounts = SHARED_WORKSPACE_CONFIG.getVolumeMounts(agentId, workspaceId);

    // Combine existing bind mounts with shared workspace mounts
    const existingBinds = options.volumes.bindMounts?.map(mount =>
      `${mount.source}:${mount.target}${mount.readOnly ? ':ro' : ''}`
    ) || [];

    const config: any = {
      Image: options.image,
      name: options.name,
      WorkingDir: '/workspace',
      User: options.security.runAsNonRoot ? '1001:1001' : '0:0',

      // Graceful-shutdown contract (docs/specs/AGENT-RUNTIME/AGENT-GRACEFUL-LIFECYCLE.md). These are
      // TOP-LEVEL container Config fields in the Docker API — NOT HostConfig (Docker silently ignores
      // them there, which left the container at StopTimeout:1 → a bare `docker stop`/`compose down`
      // SIGKILLed the worker mid-drain). At top level, a bare `docker stop` honors this 300s grace, so
      // SIGTERM → s6 → the worker's beginDrain finishes the in-flight turn before SIGKILL. (The
      // recreate path passes an explicit `stop({t})` and is unaffected either way.)
      StopTimeout: 300,
      StopSignal: 'SIGTERM',

      HostConfig: {
        // Make `host.docker.internal` resolve on LINUX too (Docker 20.10+ maps
        // host-gateway to the host's bridge IP; Mac/Windows Docker Desktop
        // auto-resolves it regardless, where this entry is harmless). Mirrors
        // docker-compose.yml's extra_hosts for the infra containers. The dev
        // peer defaults (config/default.yaml peers.*ApiUrl) depend on it —
        // sandboxes call back to the HOST-run APIs via this name.
        ExtraHosts: ['host.docker.internal:host-gateway'],
        // Resource limits (per-spawn `options.resources` overridable by host-wide env knobs —
        // see _resolveSandboxLimits). MemorySwap=Memory is INTENTIONAL: matching the hard limit
        // means no swap, predictable OOM-kill (caught by RestartPolicy:always below) instead of
        // the old MemorySwap=-1 which let a hot agent thrash to disk forever, dragging every
        // sibling agent on the host with it. MemoryReservation is the soft limit — the kernel
        // tries to reclaim from this container first when total host memory gets tight.
        ...(() => {
          const limits = DockerContainerService._resolveSandboxLimits(options.resources);
          return {
            CpuPeriod: 100000,
            CpuQuota: Math.floor(limits.cpus * 100000),
            Memory: limits.memoryBytes,
            MemorySwap: limits.memoryBytes, // == Memory ⇒ swap disabled (predictable OOM behavior)
            MemoryReservation: Math.floor(limits.memoryBytes * 0.75), // soft limit at 75% of hard
            PidsLimit: limits.pidsLimit,
          };
        })(),
        ReadonlyRootfs: options.security.readOnlyRootFilesystem,

        // StopTimeout/StopSignal moved to the top-level Config above (Docker ignores them in
        // HostConfig — see the graceful-shutdown note). RestartPolicy correctly lives in HostConfig.
        RestartPolicy: {
          Name: 'always' // Always restart unless explicitly stopped
        },

        // Keep container alive with init system
        // WS-CONTAINER R3 (PR7): Init:true (Docker's tini) replaced by `dumb-init`
        // installed in the image and set as ENTRYPOINT in the Dockerfile. One
        // supervisor at PID 1, no inline-init dependence — matches the pattern
        // accounts-api/Dockerfile already uses.

        // Security options
        SecurityOpt: [],
        CapDrop: options.security.dropCapabilities,

        // Volume mounts - shared workspace + per-agent host bind (memory lives inside it now)
        Binds: [...sharedVolumeMounts, ...existingBinds],

        // Tmpfs mounts for writable directories. /tmp is cgroup-accounted against the container's
        // memory limit; 512m gives pandoc/ffmpeg/tesseract intermediates room without dominating
        // the 512 MiB cap by itself. /var/tmp stays at 100m (rarely touched).
        Tmpfs: {
          '/tmp': 'size=512m,noexec,nosuid,nodev',
          '/var/tmp': 'size=100m,noexec,nosuid,nodev'
        },

        // /dev/shm — Docker default is 64 MiB. The sandbox has no Chrome/Puppeteer/Playwright
        // (browser-QA runs out-of-sandbox via qa/browser). 16 MiB is plenty for the few native
        // libs that use shared memory; saves ~48 MiB of cap headroom.
        ShmSize: 16 * 1024 * 1024
      },

      // Environment variables
      Env: [
        ...Object.entries(options.environment || {}).map(([key, value]) => `${key}=${value}`),
        // Add default AI environment variables
        `AI_PROVIDER=${appEnv.docker.defaultAiProvider}`,
        `LOCAL_LLM_ENABLED=${appEnv.docker.localLlmEnabled}`,
        `DEFAULT_LOCAL_MODELS=${appEnv.docker.defaultLocalModels}`,
        `USE_ZSH=${appEnv.docker.useZsh}`,
        // AI API Keys — all 3 provider keys (ANTHROPIC/OPENAI/GOOGLE) come per-workspace
        // from the vault via CreateSessionUseCase → options.environment. WS-ISO #4: no host
        // env injection here (would re-leak fleet-wide), no legacy aliases (CLAUDE_API_KEY /
        // CODEX_API_KEY were dead duplicates of ANTHROPIC/OPENAI). The grep guard at
        // packages/platform/test/provider-key-purge-test.mjs fails CI on any reintroduction.
        // Claude Code auto-configuration
        `CLAUDE_CONFIG_AUTO=1`,
        `CLAUDE_SKIP_SETUP=1`,
        `CLAUDE_THEME=dark`,
        // ANTHROPIC_MODEL = the Claude CLI / back-compat shim (Claude Code honors it). The use case sets
        // it to a valid Claude model — the engine's REAL model (claude OR codex/gemini) travels in
        // AGENT_MODEL, which passes through options.environment. Default to the Haiku floor for cost:
        // NEVER a non-Claude model here (would break the CLI). Last line so it wins the dedup.
        `ANTHROPIC_MODEL=${options.environment?.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001'}`,
        `CLAUDE_WORKSPACE=/workspace`,
        // Skip tool installation since everything is pre-installed in Docker image
        `INSTALL_TOOLS=false`,
        // Agent communication via NATS — the sandbox-reachable broker URL
        // (tenant-network service alias `nats://nats:4222`). Same value the
        // exec'd PTY processes get (DockerPtyService), now config-driven.
        `NATS_URL=${appConfig.nats.sandboxUrl}`,
        // SECURITY (inbox-authority) — the s2s PUBLIC key so the in-container agent-worker can VERIFY
        // the bound-claim `authoritySig` on privileged inbox envelopes (from:system.* / operator /
        // wakeAuthorized / typed approval/user_answer) and strip any unsigned/forged privilege. PUBLIC
        // key only — the PRIVATE key never enters a sandbox. Absent ⇒ the worker fail-closes EVERY
        // privileged envelope to no-privilege (a misconfigured sandbox can't be tricked into honoring
        // a forgery). The PEM rides as a single Env entry (Docker passes it verbatim, newlines intact).
        ...(liveEnv.s2sPublicKey() ? [`SERVICE_S2S_PUBLIC_KEY=${liveEnv.s2sPublicKey()}`] : []),
        // NATS_CREDS is set per-agent in createContainer (PR4 P3 phase 2c) by minting
        // a user JWT signed by the workspace's account; it flows through via the
        // options.environment spread above. No fallback token mode — boot-guards in the
        // worker/mcp/daemon refuse to start when NATS_CREDS is unset.
        // Role taxonomy (P7): forward the host's SQUAD_* config so the in-container MCP server's
        // isOrchestrator() matches the gateway's role config. Empty → the dist default (orchestrat|lead).
        `SQUAD_ORCHESTRATOR_ROLES=${appEnv.docker.squadOrchestratorRoles}`,
        // Self-standby (AGENT-STANDBY-AND-WAKE-DESIGN.md + AGENT-RUNTIME-REFERENCE.md §17.5):
        // idle window before an agent rests its own attention. Empty → worker's built-in default
        // (300s). D-STBY-3: AGENT_STANDBY_EXEMPT_ROLES env regex is RETIRED — exemption is now a
        // per-agent persona attribute (neverSleep / alwaysOn / standbyIdleMinutes) delivered via
        // D-PERS; migration 014 backfilled neverSleep:true for every existing structure-role
        // agent. New agents whose persona doesn't carry the flag still get the hardcoded role-
        // regex fallback in the worker (derivePersonaStandby), so behavior is preserved.
        `AGENT_STANDBY_IDLE_MS=${appEnv.docker.agentStandbyIdleMs}`,
        // TOOL-ECONOMICS Phase 3 (docs/specs/TOOL-ECONOMICS.md §0.5 + §0.8). EMIT_ANALYTICS
        // defaults to ON per resolved ASK-LA-7 (operator chose aggressive rollout with
        // auto-revert via scripts/agents/latency-watch.sh). 'off' disables every emission
        // from the worker side; the latency-watch script flips it to 'off' fleet-wide on
        // P50/P95 regression beyond ±5ms over a 10-min window. Per-workspace override is
        // honored if the env is explicitly set on the host.
        `EMIT_ANALYTICS=${appEnv.docker.emitAnalytics}`,
        // TOOL-ECONOMICS Phase 3.5+ — sandbox region for cross-region latency analysis.
        // Forward the host's deploy-platform region so the worker can tag every
        // llm_call_event with where the sandbox actually runs. Empty default keeps
        // older deploys clean (worker leaves agent_region NULL).
        `AGENT_REGION=${appEnv.docker.agentRegion}`,
        // Shared workspace environment variables
        `AGENT_WORKSPACE=/workspace/agent`,
        `SHARED_TOOLS=/workspace/tools`,
        `SHARED_DATASETS=/workspace/datasets`,
        `SHARED_MODELS=/workspace/models`,
        // Path configuration for shared tools (include system paths first)
        `PATH=/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin:/workspace/tools/claude:/workspace/tools/common/node_modules/.bin:/workspace/tools/python-env/bin`,
        // Python path for shared libraries
        `PYTHONPATH=/workspace/tools/python-env/lib/python3.10/site-packages`,
        // Node.js module paths
        `NODE_PATH=/workspace/tools/common/node_modules`,
        // App preview (AGENT-PREVIEW-AND-SERVICE-EXPOSURE): the `serve` tool fills {port} into
        // PREVIEW_URL_TEMPLATE to build the URL it returns + the "Open preview" card. The per-host
        // template comes from PREVIEW_URL_TEMPLATE_HOST (agentId still a placeholder, substituted here):
        // dev → the *.localhost:8088 proxy; prod sets https://preview-{port}-{agentId}.nomik.ai.
        // PREVIEW_BASE is kept as the legacy alias (serve falls back to it; one release).
        `PREVIEW_URL_TEMPLATE=${appEnv.docker.previewUrlTemplateHost.replace('{agentId}', agentId)}`,
        `PREVIEW_BASE=${agentId}.localhost:8088`
      ],

      // Labels for identification. workspace-id added 2026-05-29 (INCIDENT-…-RESTART-LOOP):
      // the workspaces-api teardown sweeper resolves orphan sandboxes by mapping
      // container → workspace; without this label it had to round-trip through PG via the
      // sandbox-id label JOIN. The label is the cheap forward-compat fix; the DB JOIN
      // remains the transition fallback.
      Labels: {
        'agentworkspace.service': 'sandbox',
        'agentworkspace.agent-id': options.environment?.AGENT_ID || '',
        'agentworkspace.sandbox-id': options.environment?.SANDBOX_ID || '',
        'agentworkspace.workspace-id': workspaceId,
        'agentworkspace.shared': 'true'
      }
    };

    // Set command if provided (proper way to override CMD)
    if (options.command) {
      config.Cmd = options.command;
    }

    // Add security profiles
    if (appEnv.docker.enableSeccompProfiles) {
      if (options.security.seccompProfile) {
        config.HostConfig.SecurityOpt.push(`seccomp=${options.security.seccompProfile}`);
      }

      if (options.security.apparmorProfile) {
        config.HostConfig.SecurityOpt.push(`apparmor=${options.security.apparmorProfile}`);
      }
    }

    // Network configuration
    if (options.networking.mode === 'none') {
      config.HostConfig.NetworkMode = 'none';
    } else {
      // Network resolution precedence (highest → lowest):
      //   1. tenantNetOverride — pre-resolved by ensureTenantNetwork() in createContainer when
      //      TENANT_NETWORK_ISOLATION=true (per `docs/specs/TENANT-NETWORK-ISOLATION.md` §3 D-TNI-1).
      //   2. AGENT_DOCKER_NETWORK env — legacy single-shared-net mode (per-host operator override;
      //      `coolify` on Coolify hosts, `agent-v2-network` default on compose dev).
      //   3. customNetwork option (when ENABLE_CUSTOM_NETWORKS=true) — undocumented legacy escape hatch.
      //   4. 'agent-v2-network' — the docker-compose-provisioned default for local dev.
      // D-TNI-17 migration semantics: with the flag OFF, behavior is identical to today.
      const networkName = tenantNetOverride
        || appEnv.docker.agentDockerNetwork
        || ((options.networking.customNetwork && appEnv.docker.enableCustomNetworks)
          ? options.networking.customNetwork
          : 'agent-v2-network');
      config.HostConfig.NetworkMode = networkName;
      // Network alias = agentId, so peers AND the nginx preview proxy can resolve this container by
      // id via Docker's embedded DNS. That's what makes http://<port>.<agentId>.localhost:8088/ reach
      // ANY port the agent opens — no per-port/per-agent config, resolved per request.
      config.NetworkingConfig = {
        EndpointsConfig: { [networkName]: { Aliases: [agentId] } },
      };
    }

    return config;
  }

  private parseMemoryLimit(memoryStr: string): number {
    return DockerContainerService._parseMemoryLimit(memoryStr);
  }

  /** Image-identity guard (INCIDENT-2026-06-02). A spawnable sandbox image is the s6-supervised
   *  runtime — its `Config.Entrypoint` is `["/init"]` (s6-overlay's PID-1). A stub/placeholder
   *  image (the manual bootstrap BusyBox `sleep infinity`) has a null/empty or non-`/init`
   *  entrypoint and would run NO agent worker → a permanently-offline, un-reaped agent. Pure +
   *  static so `createContainer`'s pre-create check is unit-testable without a docker daemon.
   *  Returns true (spawnable) when the entrypoint resolves to `/init`; false otherwise. */
  static _imageIsSpawnable(info: ImageInspectInfo): boolean {
    return (info.entrypoint ?? []).some((e) => e === '/init' || e.endsWith('/init'));
  }

  /** Resolve sandbox cpu/memory/pids limits with this precedence:
   *  1. Host-wide env knobs (AGENT_SANDBOX_CPUS / AGENT_SANDBOX_MEMORY / AGENT_SANDBOX_PIDS_LIMIT)
   *     — operator's per-tier escape hatch; lets us right-size each Coolify host without code
   *     change. Sentinel `0` disables the env override (falls through to options/defaults).
   *  2. Per-spawn `options.resources` — what CreateSessionUseCase passes (today: DEFAULT_SANDBOX_CONFIG).
   *  3. Static defaults at the BOTTOM (0.5 CPU / 512 MiB / 1000 PIDs) — the operator-confirmed
   *     "agents should run on 200 MB + 0.5 CPU" worker floor with ~256 MiB headroom for the
   *     non-worker processes (persistent-daemon, 3 MCP servers). The s6
   *     run scripts pair this with V8 --max-old-space-size knobs (worker=200, daemon=80) so the
   *     worker self-bounds; the cgroup ceiling catches the rest. Was 256 MiB on 2026-05-29, bumped
   *     to 512 after silent OOM-kills under load (cgroup memory.events.oom_kill). 2026-06-04: the
   *     codegraph Rust binary (~80-100 MiB RSS) was removed, freeing that headroom — the 512 ceiling
   *     now has slack and could be revisited downward once a new peak is measured. Heavier
   *     workloads dial AGENT_SANDBOX_MEMORY.
   *  Pure + exported so it's unit-testable without an instance. */
  static _resolveSandboxLimits(optResources?: { cpus?: string; memory?: string; pids?: number }): {
    cpus: number; memoryBytes: number; pidsLimit: number;
  } {
    const envCpus = parseFloat(appEnv.sandbox.cpus);
    const envMem = appEnv.sandbox.memory;
    const envPids = parseInt(appEnv.sandbox.pidsLimit, 10);

    const optsCpus = parseFloat(optResources?.cpus ?? '');
    const optsMem = optResources?.memory;
    const optsPids = optResources?.pids;

    const cpus = (Number.isFinite(envCpus) && envCpus > 0) ? envCpus
      : (Number.isFinite(optsCpus) && optsCpus > 0) ? optsCpus
      : 0.5; // default: 0.5 CPU
    const memoryBytes = envMem ? DockerContainerService._parseMemoryLimit(envMem)
      : (optsMem ? DockerContainerService._parseMemoryLimit(optsMem) : 512 * 1024 * 1024); // default: 512 MiB (bumped from 256 — see Sandbox.ts:DEFAULT_SANDBOX_CONFIG)
    const pidsLimit = (Number.isFinite(envPids) && envPids > 0) ? envPids
      : (typeof optsPids === 'number' && optsPids > 0 ? optsPids : 1000);

    return { cpus, memoryBytes, pidsLimit };
  }

  static _parseMemoryLimit(memoryStr: string): number {
    const value = parseFloat(memoryStr);
    const unit = memoryStr.toLowerCase().slice(-2);
    switch (unit) {
      case 'gb': return value * 1024 * 1024 * 1024;
      case 'mb': return value * 1024 * 1024;
      case 'kb': return value * 1024;
      default: return value;
    }
  }

  private calculateCpuUsage(stats: any): number {
    const cpuDelta = stats.cpu_stats.cpu_usage.total_usage - stats.precpu_stats.cpu_usage.total_usage;
    const systemCpuDelta = stats.cpu_stats.system_cpu_usage - stats.precpu_stats.system_cpu_usage;
    const numCpus = stats.cpu_stats.online_cpus || 1;

    if (systemCpuDelta > 0 && cpuDelta > 0) {
      return (cpuDelta / systemCpuDelta) * numCpus * 100.0;
    }
    return 0;
  }

  private calculateNetworkRx(stats: any): number {
    if (!stats.networks) return 0;
    return Object.values(stats.networks).reduce((sum: number, net: any) => sum + (net.rx_bytes || 0), 0);
  }

  private calculateNetworkTx(stats: any): number {
    if (!stats.networks) return 0;
    return Object.values(stats.networks).reduce((sum: number, net: any) => sum + (net.tx_bytes || 0), 0);
  }

  private extractIpAddress(containerInfo: any): string | undefined {
    return containerInfo.NetworkSettings?.IPAddress || undefined;
  }

  private extractPorts(containerInfo: any): number[] {
    const ports = containerInfo.NetworkSettings?.Ports || {};
    return Object.keys(ports)
      .filter(port => ports[port])
      .map(port => parseInt(port.split('/')[0]))
      .filter(port => !isNaN(port));
  }

  private extractWorkspacePath(containerInfo: any): string {
    const mounts = containerInfo.Mounts || [];
    const workspaceMount = mounts.find((mount: any) => mount.Destination === '/workspace');
    return workspaceMount?.Source || '/workspace';
  }

  private extractWorkspacePathFromContainer(container: any): string {
    // This is a simplified extraction for container list
    return '/workspace';
  }

  private extractIpAddressFromContainer(container: any): string | undefined {
    return container.NetworkSettings?.Networks?.bridge?.IPAddress || undefined;
  }

  // Ensure directories exist before container creation
  private async ensureWorkspaceDirectories(agentId: string, sandboxId: string, workspaceId: string): Promise<void> {
    const baseDir = SHARED_WORKSPACE_CONFIG.getHostPath();
    const agentDir = SHARED_WORKSPACE_CONFIG.getAgentPath(agentId, workspaceId);

    // The agent's durable, host-visible working dir + its hidden memory store. (The agent's HOME is
    // /home/agent on the container overlay, so we do NOT provision .config/.cache/.local here — they
    // were vestigial. Throwaway scratch goes to /tmp in-container. See AGENT-SANDBOX-WORKSPACE.md.)
    const directories = [
      `${agentDir}/workspace`,
      // The durable per-agent memory store — a hidden dir inside the workspace bind. Created
      // host-side before boot so it exists when the container's init writes persona/session/log.
      `${agentDir}/workspace/.memory`
    ];

    for (const dir of directories) {
      await fs.mkdir(dir, { recursive: true, mode: 0o755 });
    }

    // D-SFI-1: per-workspace artifact dir (mounted rw into the sandbox at /workspace/projects).
    // Cross-agent handoff stays within the workspace — no fleet-wide bleed.
    // Mode 0o755: the container's `agent` user (UID 1001) is the only writer in this per-workspace
    // dir; world-writable (0o777) was for the prior shared-mount era and is now a needless attack
    // surface. The chmod fallback is also gone — the mkdir is host-side, so the mode sticks.
    const projectsDir = SHARED_WORKSPACE_CONFIG.getProjectsPath(workspaceId);
    await fs.mkdir(projectsDir, { recursive: true, mode: 0o755 });

    // FIX-2 (audit 2026-05-28): per-workspace system/logs dir for /var/log/agent mount.
    // Was {base}/system/logs (fleet-global); now {wsRoot}/system/logs. mkdir on first sandbox
    // boot per workspace so the rw mount target exists.
    const sysLogsDir = `${SHARED_WORKSPACE_CONFIG.getWorkspaceRoot(workspaceId)}/system/logs`;
    await fs.mkdir(sysLogsDir, { recursive: true, mode: 0o755 });

    // D-SFI-2 + D-SFI-5: per-workspace canon (knowledge/tools/datasets/models) mounted RO.
    // Lazy-provisioned from {base}/fleet/<sub>/. The provisioner is idempotent + race-safe
    // (D-SFI-11 mkdir-as-lock) so concurrent sandbox boots for a freshly-created workspace
    // converge on a single populated copy. The marker file ({base}/<wsId>/.provisioned)
    // makes subsequent boots a no-op fast path. Failure here is best-effort: if a fleet/<sub>/
    // is missing the provisioner creates an empty dir + logs the skip, so the mount target
    // always exists (an empty knowledge mount is better than a boot crash).
    await WORKSPACE_CANON_PROVISIONER.provision(workspaceId);

    logger.info('workspace.dirs.created', { agentId, sandboxId });
  }

  /** PR4 P3 phase 2c: mint per-agent NATS user creds signed by the workspace's
   *  account. Returns the canonical .creds string to be injected as NATS_CREDS
   *  in the container env. Throws if (a) no db dep was injected (misconfigured
   *  container) or (b) the workspace has no NATS account on file (pre-2a row).
   *  Routes through the SECURITY DEFINER helper from workspaces migration 031 —
   *  the host has no per-request workspace context here. */
  private async mintNatsCreds(workspaceId: string, agentId: string): Promise<string> {
    if (!this.db) {
      throw new Error('DockerContainerService: Database dep missing — cannot mint NATS creds for container');
    }
    const result = await this.db.query<{ cipher: string | null }>(
      `SELECT workspace.nats_account_seed_cipher_by_workspace($1) AS cipher`,
      [workspaceId],
    );
    const cipher = result.rows[0]?.cipher;
    if (!cipher) {
      throw new Error(`Workspace ${workspaceId} has no NATS account on file — cannot mint creds for agent ${agentId}`);
    }
    const accountSeed = decryptSecret(cipher, workspaceId);
    // Least-privilege (AUDIT-3): the agent worker + mcp-agent-server + daemon
    // all use these creds. Scope to the workspace's own NATS account namespace
    // (t.<ws>.agents.* messaging + board/approval KV) + JS/KV plumbing +
    // cost.recorded.<ws> (the worker JetStream-publishes cost events, which
    // live OUTSIDE t.<ws>.>). This is the achievable + valuable guarantee: a
    // leaked agent JWT is confined to its OWN workspace account — it cannot
    // reach another tenant.
    //
    // SECURITY-SWEEP: the SANDBOX runs untrusted model output and the agent's
    // Bash tool can read NATS_CREDS, so this principal is hostile-by-assumption.
    // `agentPrincipalScopedUserPermissions` (vs the singleton-service
    // `workspaceScopedUserPermissions`) adds a PUBLISH DENY for the control-plane
    // forge targets — `t.<ws>.agents.approval.transition` (would trip
    // HireMaterializer into provisioning an agent with no human approval) and
    // `t.<ws>.agents.control.>` (cancel/drain/wake of any peer) — and narrows the
    // cost ledger from `cost.recorded.>` to this workspace's subject. The agent's
    // legit subscribe + publish set (own inbox/control/persona subscribe;
    // inbox/dm/channel/activity/jwtctl publish) is UNCHANGED. Forged peer-INBOX
    // impersonation is NOT closed here (the agent legitimately publishes inbox.>
    // directly over NATS) — that needs the producer-signed-envelope backstop
    // (flagged follow-up).
    //
    // LIMITATION (documented, not solvable via user perms): intra-account
    // agent-vs-agent isolation is bounded by the SHARED JetStream streams
    // (AGENT_INBOX et al.). Any user with $JS.API.> can create a consumer
    // filtering another agent's inbox subject — NATS user permissions cannot
    // scope JetStream consumer filters. True per-agent isolation needs
    // per-agent streams or a non-shared-stream architecture (separate concern).
    const user = await generateUser(accountSeed, agentId, {
      name: `agent-${agentId}`,
      permissions: agentPrincipalScopedUserPermissions(workspaceId),
    });
    return user.creds;
  }
}