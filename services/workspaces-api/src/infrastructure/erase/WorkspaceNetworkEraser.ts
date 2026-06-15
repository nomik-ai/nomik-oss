// 🟡 INFRASTRUCTURE LAYER - GDPR network plane drop (TENANT-NETWORK-ISOLATION D-TNI-10).
//
// Disconnects the small set of "hub" services (NATS · preview-proxy · runtime-api) from
// the workspace's tenant Docker bridge (`tenant-<workspaceId>`), then removes the bridge.
// Parallel to WorkspaceFilesEraser; called from PostgresGdprRepository after the PG
// transaction commits.
//
// IDEMPOTENT BY DESIGN: if the network was never created (TENANT_NETWORK_ISOLATION never
// flipped, or workspace had no agent activity), inspect returns 404 → no-op. If a hub
// service is already disconnected, the per-service disconnect returns 403/404 → continue.
// Removing an empty bridge is the only step that strictly requires the network to exist.
//
// Spec: docs/specs/TENANT-NETWORK-ISOLATION.md §3 D-TNI-10 + §5 Phase 2.

import { appEnv, liveEnv } from '../config/environment';

// Minimal structural Docker-network interface — kept inline so workspaces-api doesn't need a
// dockerode dep (heavy + the only consumer is this one eraser). Real wiring at production time
// uses `new Docker().getNetwork(name)`; tests pass a fake conforming to the same shape.
export interface NetworkHandle {
  inspect(): Promise<unknown>;
  disconnect(opts: { Container: string; Force?: boolean }): Promise<unknown>;
  remove(): Promise<unknown>;
}
export interface NetworkProvider {
  getNetwork(name: string): NetworkHandle;
}

export interface NetworkEraseResult {
  network: string;
  removed: boolean;
  /** Hub services that were disconnected during the erase (informational; idempotent on re-run). */
  disconnected: string[];
  /** Reason the erase didn't fully complete, or undefined if it did. */
  skippedReason?: string;
}

const DEFAULT_HUB_SERVICES = ['nats', 'preview-proxy', 'runtime-api'] as const;

/** Lazily construct a dockerode-backed NetworkProvider. The require is intentional — keeps the
 *  dockerode dep out of workspaces-api's package.json (only loaded when erase runs, and only on
 *  hosts that have dockerode installed via the runtime-api workspace). Falls back to a no-op
 *  provider that throws on use if dockerode isn't reachable, so the caller surfaces a clear error. */
function defaultProvider(): NetworkProvider {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    // gate:missing-deps:ignore — dockerode is an intentional optional peer (see header comment)
    const Docker: any = require('dockerode');
    const socket = liveEnv.dockerSocket();
    const docker = new Docker(socket ? { socketPath: socket } : undefined);
    return { getNetwork: (name: string) => docker.getNetwork(name) };
  } catch {
    return {
      getNetwork: () => {
        throw new Error('WorkspaceNetworkEraser: dockerode not installed; pass an explicit NetworkProvider');
      },
    };
  }
}

export class WorkspaceNetworkEraser {
  private readonly provider: NetworkProvider;
  private readonly hubServices: readonly string[];

  constructor(provider?: NetworkProvider, hubServices?: readonly string[]) {
    this.provider = provider ?? defaultProvider();
    this.hubServices = hubServices
      ?? appEnv.sharedHubServices
      ?? [...DEFAULT_HUB_SERVICES];
  }

  async erase(workspaceId: string): Promise<NetworkEraseResult> {
    const name = `tenant-${workspaceId}`;
    const network = this.provider.getNetwork(name);

    // 1. Inspect — fast path when the network was never created (flag was off, or workspace empty).
    try {
      await network.inspect();
    } catch (err: any) {
      if (err?.statusCode === 404) {
        return { network: name, removed: false, disconnected: [], skippedReason: 'network did not exist' };
      }
      throw new Error(`WorkspaceNetworkEraser: inspect ${name} failed: ${err?.message || err}`);
    }

    // 2. Disconnect every hub service. 403 / 404 from Docker = "not connected to this network" =
    // success-equivalent (idempotent). Other failures we surface, since something is genuinely off.
    const disconnected: string[] = [];
    for (const svc of this.hubServices) {
      try {
        await network.disconnect({ Container: svc, Force: true });
        disconnected.push(svc);
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (err?.statusCode === 403 || err?.statusCode === 404 || /is not connected to/i.test(msg) || /No such container/i.test(msg)) {
          continue;
        }
        throw new Error(`WorkspaceNetworkEraser: disconnect ${svc} from ${name} failed: ${msg}`);
      }
    }

    // 3. Remove the network. If any unexpected endpoint still hangs around (e.g. a sandbox container
    // that wasn't reaped first), Docker returns 403; surface so the caller can take corrective action
    // (kill the container, then retry the erase — the function is idempotent).
    try {
      await network.remove();
    } catch (err: any) {
      const msg = err?.message || String(err);
      throw new Error(`WorkspaceNetworkEraser: remove ${name} failed: ${msg}`);
    }

    return { network: name, removed: true, disconnected };
  }
}
