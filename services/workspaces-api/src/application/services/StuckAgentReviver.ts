// 🟢 APPLICATION LAYER — StuckAgentReviver.
//
// Event-driven companion to StuckAgentReconciler. Subscribes to
// `t.<wsId>.connector.activated` on each workspace's NATS account (via
// EventsBusPool.onAttach + per-attach subscription). When a connector
// activates, fires reconciler.reconcileWorkspace(wsId) so every stuck agent
// in that workspace re-attempts /_s2s/start within ms — replaces the
// up-to-5-min wait for the periodic sweep that the operator's repro hit.
//
// Why event-driven AND periodic: the periodic sweep is the backstop for
// scenarios the event misses (NATS outage during the publish, workspace
// added after process boot before the observer fires, manual binding INSERT
// from an admin tool). Belt and suspenders.
//
// Idempotency: reconcileWorkspace's StartAgentUseCase R2-F6 guard
// short-circuits if the agent already has a runtime_session_id. Duplicate
// events (e.g., the operator pastes a key, revokes it, pastes again) are
// safe — the second event finds nothing to retry.
//
// Lives in workspaces-api alongside the reconciler (which already has the
// agents-api s2s_start call wired). No code duplication.

import type { Logger } from 'winston';
import { StringCodec, type Subscription } from 'nats';
import { withNatsTrace } from '@nomik/platform';

import type { EventsBusPool, EventsBus } from '../../modules/connectors/EventsBusPool';
import type { StuckAgentReconciler } from './StuckAgentReconciler';
import {
  connectorActivatedSubject,
  type ConnectorActivatedEvent,
} from '../../modules/connectors/ConnectorActivationPublisher';

export class StuckAgentReviver {
  private readonly sc = StringCodec();
  private readonly subs = new Map<string, Subscription>();
  private unobserve: (() => void) | null = null;
  /** Unsubscribe handle from EventsBusPool.onDetach — drops a reaped
   *  workspace's connector.activated subscription. */
  private unobserveDetach: (() => void) | null = null;

  constructor(
    private readonly pool: EventsBusPool,
    private readonly reconciler: StuckAgentReconciler,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.unobserve) return;
    // Subscribe on every workspace that the pool already attached AND every
    // future attach. The pool's onAttach fires AFTER the connection +
    // streams are ready so .subscribe() is safe immediately.
    for (const [workspaceId, bus] of this.pool.entries()) {
      this.subscribeWorkspace(workspaceId, bus);
    }
    this.unobserve = this.pool.onAttach((workspaceId, bus) => {
      this.subscribeWorkspace(workspaceId, bus);
    });
    // Reap: drop a detached/self-evicted workspace's subscription so it doesn't
    // dangle on a dead connection.
    this.unobserveDetach = this.pool.onDetach((workspaceId) => this.unsubscribeWorkspace(workspaceId));
    this.logger.info('StuckAgentReviver: started (subscribed to connector.activated events)');
  }

  stop(): void {
    if (this.unobserve) {
      this.unobserve();
      this.unobserve = null;
    }
    if (this.unobserveDetach) {
      this.unobserveDetach();
      this.unobserveDetach = null;
    }
    for (const [wsId, sub] of this.subs) {
      try { sub.unsubscribe(); } catch { /* already closed */ }
      this.subs.delete(wsId);
    }
  }

  /** Reaped-workspace teardown — drop the workspace's connector.activated
   *  subscription. No-op when not subscribed. */
  private unsubscribeWorkspace(workspaceId: string): void {
    const sub = this.subs.get(workspaceId);
    if (!sub) return;
    try { sub.unsubscribe(); } catch { /* already closed */ }
    this.subs.delete(workspaceId);
  }

  private subscribeWorkspace(workspaceId: string, bus: EventsBus): void {
    if (this.subs.has(workspaceId)) return; // idempotent re-attach
    const subject = connectorActivatedSubject(workspaceId);
    const sub = bus.nc.subscribe(subject);
    this.subs.set(workspaceId, sub);
    // Detached consumer loop — errors log and the loop exits; a workspace
    // re-attach (eviction + reopen) would re-subscribe via onAttach.
    void (async () => {
      try {
        for await (const msg of sub) {
          // D-OBS-21 — join the connector-activation publisher's trace so the
          // reconcile-and-retry-start work appears under the activate span.
          await withNatsTrace(msg, 'nats.handle.connector_activated', async () => {
            await this.handle(workspaceId, msg.data);
          });
        }
      } catch (err) {
        this.logger.warn('StuckAgentReviver: subscription ended', {
          workspaceId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    this.logger.debug?.('StuckAgentReviver: subscribed to', { workspaceId, subject });
  }

  private async handle(workspaceId: string, data: Uint8Array): Promise<void> {
    let event: ConnectorActivatedEvent | null = null;
    try {
      event = JSON.parse(this.sc.decode(data)) as ConnectorActivatedEvent;
    } catch (err) {
      this.logger.warn('StuckAgentReviver: malformed event', {
        workspaceId, err: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!event || event.workspaceId !== workspaceId) {
      // Defense in depth — pool subjects are per-workspace, but reject
      // anything that doesn't match the subscription's workspace.
      return;
    }
    try {
      const result = await this.reconciler.reconcileWorkspace(workspaceId);
      this.logger.info('StuckAgentReviver: connector.activated → reconciled', {
        workspaceId,
        kind: event.kind,
        bindingId: event.bindingId,
        attempted: result.attempted,
        succeeded: result.succeeded,
        failed: result.failed,
      });
    } catch (err) {
      this.logger.warn('StuckAgentReviver: reconcileWorkspace failed', {
        workspaceId, err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
