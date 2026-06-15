// 🟡 INFRASTRUCTURE LAYER — NATS implementation of HireEventPublisher.
//
// Publishes hire state events on `t.<wsId>.hire.<id>.<state>` via the
// workspace's account-scoped NATS connection. Best-effort: a publish failure
// logs but does NOT throw, so a NATS outage cannot block the use case's PG
// save. (The aggregate is the source of truth; subscribers re-derive state
// from a periodic sweep + the live event stream.)

import { StringCodec } from 'nats';
import { createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'NatsHireEventPublisher' });

import { HireEvent, hireEventSubject } from '../../domain/hire/HireEvent';
import { HireEventPublisher } from '../../application/hire/HireEventPublisher';
import type { NatsConnectionProvider } from './NatsConnectionProvider';

export class NatsHireEventPublisher implements HireEventPublisher {
  private readonly sc = StringCodec();

  constructor(private readonly pool: NatsConnectionProvider) {}

  async publish(event: HireEvent): Promise<void> {
    try {
      const ws = await this.pool.get(event.workspaceId);
      const subject = hireEventSubject(event.workspaceId, event.hireId, event.state);
      ws.connection().publish(subject, this.sc.encode(JSON.stringify(event)));
    } catch (err) {
      logger.warn('NatsHireEventPublisher publish failed (best-effort)', {
        subject: hireEventSubject(event.workspaceId, event.hireId, event.state),
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
