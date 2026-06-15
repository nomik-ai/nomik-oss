// 🟡 INFRASTRUCTURE LAYER — Presence (announce) → global-trace bridge.
//
// Heartbeats stay liveness-only (too chatty to surface every ~10s); the
// `announce` subject carries the meaningful presence signal (join/leave/
// status). This subscriber forwards each announce envelope as a single
// AgentEvent on the gateway's global event stream.

import type { EventEmitter } from 'events';
import { subjAnyWsBare } from '@nomik/platform';
import type { WorkspaceNats } from './NatsConnectionProvider';
import type { AgentEvent } from '../../domain/messaging/AgentEvent';
import { onLoopDeath } from './loopDeath';

export class AnnounceSubscriber {
  constructor(private readonly emitter: EventEmitter) {}

  /** Attach to a workspace's NATS account. Returns the lifetime promise of
   *  the consumer loop; gateway fires-and-forgets per bootstrap convention. */
  attach(ws: WorkspaceNats): void {
    const nc = ws.connection();
    const sc = ws.sc;
    const ann = nc.subscribe(subjAnyWsBare('announce'));
    (async () => {
      for await (const m of ann) {
        try {
          const a = JSON.parse(sc.decode(m.data));
          const id = String(a?.id ?? a?.agentId ?? '');
          const kind = String(a?.event ?? a?.status ?? 'announce');
          if (id) {
            this.emitter.emit('event', {
              ts: new Date().toISOString(),
              kind: 'presence',
              agentId: id,
              event: kind,
            } as AgentEvent);
          }
        } catch { /* ignore */ }
      }
    })().catch(onLoopDeath('announceSubscriber', { wsId: ws.workspaceId }));
  }
}
