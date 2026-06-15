// 🟡 INFRASTRUCTURE LAYER — JetStream stream names for the runtime-api agent transport.
//
// These are the per-account JetStream stream identifiers runtime-api owns: it provisions them in
// the per-workspace bootstrap (provisionAgentStreamsWithRetry) and reads / consumes / purges them
// via these names. The agent-runtime side (mcp-agent-server, agent-worker) writes to the same
// streams via subjects (e.g. `t.<ws>.agents.inbox.<to>`); it does not import these constants
// because it lives in a separate codebase. A change here must be matched by a fresh-stream migration
// on every workspace.
//
// Hoisted out of 9 duplicate per-file declarations per Doctrine §2 LEAN "three callers = consider"
// (this is 4 + 4 + 3 + 1 = 12 declarations across NatsAgentMessagingGateway, AgentLifecycleService,
// AgentDashboardService, ActivityTraceService, ChannelService, ConversationService,
// ChannelRelayConsumer, InboxIngestConsumer).

export const MESSAGES_STREAM = 'AGENT_MESSAGES';
export const INBOX_STREAM    = 'AGENT_INBOX';
export const CHANNELS_STREAM = 'AGENT_CHANNELS';
export const ACTIVITY_STREAM = 'AGENT_ACTIVITY';
// Dead-letter stream (`t.<ws>.dlq.>`) every durable consumer publishes to at the redelivery cap.
// Drained by DlqDrainConsumer, which surfaces a `delivery_failed` system row for dead-lettered
// channel replies so a permanently-failed message is never silently lost.
export const DLQ_STREAM       = 'AGENT_DLQ';
