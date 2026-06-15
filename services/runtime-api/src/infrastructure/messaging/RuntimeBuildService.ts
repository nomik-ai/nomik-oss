// 🟡 INFRASTRUCTURE LAYER — runtime image drift cache.
//
// AGENT-RUNTIME-IMAGE-VERSIONING.md §8. Holds the host-wide "latest built
// image" identity in memory; refreshed lazily on boot + on demand from the
// build script (POST /api/sandbox/runtime/build/refresh) so the drift surface
// (`AgentProfile.runtime.isLatest`) flips fleet-wide within ~1s of a fresh
// build completing. Extends EventEmitter — the gateway subscribes once at DI
// wiring time and fans `change` events out as `latest_image_updated` to every
// connected workspace-web client. No NATS dependency from this file.

import { EventEmitter } from 'events';
import { createLogger } from '@nomik/platform';
import type { ContainerService } from '../../domain/services/ContainerService';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'RuntimeBuildService' });
import type { ImageIdentity } from '../../domain/messaging/AgentProfile';
import type { LatestImageProvider } from './AgentDashboardService';
import { appEnv } from '../config/environment';

const AGENT_IMAGE_REF = appEnv.runtimeImage;

/**
 * Events:
 *   `change` — fired when `refresh()` resolves a digest different from the
 *              cached one (including the first non-empty resolve). Listener
 *              receives the new `ImageIdentity`.
 */
export class RuntimeBuildService extends EventEmitter implements LatestImageProvider {
  private latest: ImageIdentity | undefined;
  private lastRefreshAt: Date | undefined;

  constructor(private readonly containerService: ContainerService) {
    super();
  }

  /**
   * Inspect `$AGENT_RUNTIME_IMAGE` and update the cached identity. Idempotent —
   * safe on boot AND after every build. The `change` event fires only when the
   * resolved digest changes (no-op refresh = no fan-out). Image-inspect failures
   * surface as `undefined` from the inner ContainerService impl (which logs);
   * we trust that contract here and don't wrap a second try/catch.
   */
  async refresh(): Promise<ImageIdentity | undefined> {
    const info = await this.containerService.inspectImage(AGENT_IMAGE_REF);
    if (!info) {
      logger.warn(`runtime-build: ${AGENT_IMAGE_REF} not present locally — drift surface disabled`);
      return undefined;
    }
    const next: ImageIdentity = {
      semver: info.labels['org.opencontainers.image.version'] || '0.0.0',
      gitSha: info.labels['org.opencontainers.image.revision'] || 'unknown',
      builtAt: info.labels['org.opencontainers.image.created'] || '1970-01-01T00:00:00Z',
      digest: info.digest,
      ref: AGENT_IMAGE_REF,
    };
    const changed = !this.latest || this.latest.digest !== next.digest;
    this.latest = next;
    this.lastRefreshAt = new Date();
    if (changed) {
      logger.info(`runtime-build: latest image is ${next.semver}+${next.gitSha} (${next.digest.slice(0, 19)}…)`);
      this.emit('change', next);
    }
    return next;
  }

  getLatestImage(): ImageIdentity | undefined {
    return this.latest;
  }

  getLastRefreshAt(): Date | undefined {
    return this.lastRefreshAt;
  }
}
