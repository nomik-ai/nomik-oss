// 🟢 OSS-CORE — the gateway orchestration seam (open-core Seam E).
//
// The messaging gateway runs a self-orchestration sweep (stall escalation + pending-
// approval reminders — SopSweeperService) on a timer. That sweep is a Cloud governance
// feature; a self-hosted (OSS) deploy runs without it. So the gateway no longer
// constructs the sweeper directly — it asks the edition-swapped factory
// (createGatewayOrchestration) for an orchestration port, which is the SopSweeperService
// in Cloud and `null` in OSS. The gateway only ever calls start()/stop() on it.

import type { NatsConnectionProvider } from './NatsConnectionProvider';
import type { KvBucketFactory } from './KvBucketFactory';
import type { BoardService } from './BoardService';
import type { DeliveryService } from './DeliveryService';
import type { ChannelService } from './ChannelService';

/** The surface the gateway calls on its orchestration. Minimal on purpose —
 *  exactly what NatsAgentMessagingGateway.start()/stop() invoke today. */
export interface GatewayOrchestrationPort {
  start(): void;
  stop(): void;
}

/** Gateway-internal collaborators the Cloud orchestration (SopSweeperService) needs.
 *  Constructed inside the gateway ctor, handed to the factory so the sweeper class
 *  itself can be stripped from the OSS build. */
export interface GatewayOrchestrationDeps {
  pool: NatsConnectionProvider;
  kv: KvBucketFactory;
  board: BoardService;
  delivery: DeliveryService;
  channels: ChannelService;
  aliasOf: (id: string) => string;
  postToChannel: (channelId: string, from: string, content: string) => Promise<unknown>;
}

export type CreateGatewayOrchestration = (
  deps: GatewayOrchestrationDeps,
) => GatewayOrchestrationPort | null;
