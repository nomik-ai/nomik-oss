// 🟡 INFRASTRUCTURE LAYER — ConnectorActivationPublisher.
//
// Publishes `t.<wsId>.connector.activated` whenever a binding insert succeeds
// in ConnectorsController.createConnection(). Subscribers (agents-api's
// StuckAgentReviver, PR3.2) react by retrying StartAgentUseCase for every
// agent in that workspace that's status='active' AND runtime_session_id IS NULL.
// Replaces the operator-as-trigger workflow ("connect provider, manually
// nudge the agent to restart") with deterministic event-driven recovery.
//
// Best-effort: a publish failure logs but never throws, so the binding
// insert + 201 response are never blocked by NATS transport hiccups. The
// existing periodic StuckAgentReconciler (PR3.3) is the backstop.

import type { Logger } from 'winston';
import { StringCodec, headers as natsHeaders, type Codec } from 'nats';
import { currentTraceHeaders } from '@nomik/platform';

import type { EventsBusPool } from './EventsBusPool';

export interface ConnectorActivatedEvent {
  readonly schema: 'nomik.connector.activated.v1';
  readonly workspaceId: string;
  readonly bindingId: string;
  readonly kind: string;
  readonly authMode: string;
  readonly tierDetected?: string;
  readonly activatedAt: string;
}

export function connectorActivatedSubject(workspaceId: string): string {
  return `t.${workspaceId}.connector.activated`;
}

export class ConnectorActivationPublisher {
  private readonly sc: Codec<string> = StringCodec();

  constructor(
    private readonly pool: EventsBusPool,
    private readonly logger: Logger,
  ) {}

  async publish(event: Omit<ConnectorActivatedEvent, 'schema' | 'activatedAt'>): Promise<void> {
    const envelope: ConnectorActivatedEvent = {
      schema: 'nomik.connector.activated.v1',
      ...event,
      activatedAt: new Date().toISOString(),
    };
    try {
      const bus = await this.pool.getBus(event.workspaceId);
      if (!bus) {
        // Dev mode without a NATS account seed — pool returns null, no
        // subscribers exist anyway. Log at debug; the periodic reconciler
        // still recovers stuck agents.
        this.logger.debug?.('ConnectorActivationPublisher: no bus for workspace; skipping publish', {
          workspaceId: event.workspaceId,
        });
        return;
      }
      bus.nc.publish(connectorActivatedSubject(event.workspaceId), this.sc.encode(JSON.stringify(envelope)), { headers: currentTraceHeaders(natsHeaders()) });
    } catch (err) {
      this.logger.warn?.('ConnectorActivationPublisher publish failed (best-effort)', {
        workspaceId: event.workspaceId,
        kind: event.kind,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
