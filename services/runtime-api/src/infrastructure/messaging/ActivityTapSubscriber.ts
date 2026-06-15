// 🟡 INFRASTRUCTURE LAYER — Activity tap → global trace + tracker + image-identity check.
//
// Subscribes to `t.<ws>.agents.activity.>` and fans each event 4 ways:
//  • R14 hot-path: assistant_delta short-circuits the parse/emit pipeline,
//    only ticking roster.activityAt (keeps the 'working' badge alive across
//    long streams without paying parse+fan-out at 20 deltas/sec × 10 agents).
//  • non-standby events tick roster.activityAt (drives the RUNNING_WINDOW)
//  • parsed event → tracker.feed (in-progress turn for embed-on-relay)
//  • parsed event → emitter.emit('event', toAgentEvent(we)) for the live trace
//  • RUNTIME_IDENTITY events → assertImageIdentity callback (AGENT-RUNTIME-
//    IMAGE-VERSIONING.md §6.2 host-side OCI labels vs in-container env check)

import type { EventEmitter } from 'events';
import { subjAnyWs, parseSubject } from '@nomik/platform';
import type { WorkspaceNats } from './NatsConnectionProvider';
import type { RosterRepository } from './RosterRepository';
import {
  LiveTurnTracker,
  parseActivityLine,
  toAgentEvent,
  type WorkerEvent,
} from './ActivityTrace';
import { RUNTIME_IMAGE_EVENT } from '../../domain/messaging/AgentEvent';
import { onLoopDeath } from './loopDeath';

export class ActivityTapSubscriber {
  constructor(
    private readonly emitter: EventEmitter,
    private readonly roster: RosterRepository,
    private readonly tracker: LiveTurnTracker,
    private readonly assertImageIdentity: (agentId: string, we: WorkerEvent) => void,
  ) {}

  attach(ws: WorkspaceNats): void {
    const nc = ws.connection();
    const sc = ws.sc;
    const act = nc.subscribe(subjAnyWs('activity'));
    (async () => {
      for await (const m of act) {
        const parsed = parseSubject(m.subject);
        const id = parsed?.rest[0] ?? '';
        const raw = sc.decode(m.data);
        // R14 — hot-path short-circuit. assistant_delta is `isLiveOnlyEvent` —
        // explicitly filtered out of the durable trace + AgentEventsWebSocketService
        // doesn't surface per-token granularity. Substring match short-circuits
        // it: roster.activityAt still ticks (keeps the 'working' badge alive),
        // but the parse + fan-out are skipped.
        if (raw.indexOf('"event":"assistant_delta"') !== -1) {
          if (id) this.roster.markActivity(ws.workspaceId, id, Date.now());
          continue;
        }
        const we = parseActivityLine(raw);
        // markActivity skips the tick when event === 'standby' (the one-time
        // {event:'standby'} trace line is NOT real work — would mask the
        // standby badge for RUNNING_WINDOW_MS).
        if (id) this.roster.markActivity(ws.workspaceId, id, Date.now(), we?.event);
        if (we) {
          this.tracker.feed(we);
          this.emitter.emit('event', toAgentEvent(we));
          if (we.event === RUNTIME_IMAGE_EVENT.IDENTITY && id) {
            this.assertImageIdentity(id, we);
          }
        }
      }
    })().catch(onLoopDeath('activityTapSubscriber', { wsId: ws.workspaceId }));
  }
}
