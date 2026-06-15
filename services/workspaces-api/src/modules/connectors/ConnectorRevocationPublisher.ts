// INFRASTRUCTURE LAYER — ConnectorRevocationPublisher.
//
// Publishes `t.<wsId>.connector.revoked` whenever a binding revoke succeeds
// in ConnectorsController.revokeBinding(). The mcp-agent-server's
// connectors-registry subscribes to this subject and re-runs its hot-load
// of `<kind>.<action>` MCP tools, dropping the revoked binding's actions.
// Sibling to ConnectorActivationPublisher (binding INSERT) — completes the
// activated/revoked pair the subscriber expects.
//
// Best-effort: a publish failure logs but never throws, so the revoke 200
// response is never blocked by NATS transport hiccups.

import type { Logger } from 'winston';
import { StringCodec, headers as natsHeaders, type Codec } from 'nats';
import { currentTraceHeaders } from '@nomik/platform';

import type { EventsBusPool } from './EventsBusPool';

export interface ConnectorRevokedEvent {
  readonly schema: 'nomik.connector.revoked.v1';
  readonly workspaceId: string;
  readonly bindingId: string;
  readonly kind: string;
  readonly revokedAt: string;
}

export function connectorRevokedSubject(workspaceId: string): string {
  return `t.${workspaceId}.connector.revoked`;
}

export class ConnectorRevocationPublisher {
  private readonly sc: Codec<string> = StringCodec();

  constructor(
    private readonly pool: EventsBusPool,
    private readonly logger: Logger,
  ) {}

  async publish(event: Omit<ConnectorRevokedEvent, 'schema' | 'revokedAt'>): Promise<void> {
    const envelope: ConnectorRevokedEvent = {
      schema: 'nomik.connector.revoked.v1',
      ...event,
      revokedAt: new Date().toISOString(),
    };
    try {
      const bus = await this.pool.getBus(event.workspaceId);
      if (!bus) {
        // Dev mode without a NATS account seed — pool returns null, no
        // subscribers exist anyway. Mirrors activation publisher behavior.
        this.logger.debug?.('ConnectorRevocationPublisher: no bus for workspace; skipping publish', {
          workspaceId: event.workspaceId,
        });
        return;
      }
      bus.nc.publish(connectorRevokedSubject(event.workspaceId), this.sc.encode(JSON.stringify(envelope)), { headers: currentTraceHeaders(natsHeaders()) });
    } catch (err) {
      this.logger.warn?.('ConnectorRevocationPublisher publish failed (best-effort)', {
        workspaceId: event.workspaceId,
        kind: event.kind,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
