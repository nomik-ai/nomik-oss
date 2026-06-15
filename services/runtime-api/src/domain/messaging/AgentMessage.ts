// 🔵 DOMAIN LAYER - Agent Messaging Types

// working  = actively processing a turn (recent activity)
// online   = connected on NATS (recent heartbeat), idle
// standby  = self-rested to save load; reachable, woken by an authority/operator or @mention (see AGENT-STANDBY-AND-WAKE-DESIGN.md)
// connecting = session active but not yet heard on NATS (starting up / unreachable)
// offline  = no heartbeat, no active session
export type AgentLiveStatus = 'working' | 'online' | 'standby' | 'connecting' | 'offline';

// MENTIONS-PROTOCOL.md — a mention is a TYPED routing intent, not a substring. Reserved tokens
// (@nomik, @everyone, …) are expanded server-side to concrete kind:'agent' / kind:'human' refs
// BEFORE publication, so the wire envelope never carries the parse-time 'reserved' kind. The
// source field records whether the ref came from the structured tool param, the body regex, or
// a merge of both — used by audit + the ghost-chip renderer (D-MEN-12), not by routing.
export type AgentRefKind = 'agent' | 'human';
export interface AgentRef {
  readonly kind: AgentRefKind;
  readonly id: string;        // agent id OR human principalId
  readonly alias: string;     // display handle as resolved at publish time
  readonly source: 'body' | 'structured' | 'merged';
}

export interface AgentMessage {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly threadId: string;
  readonly content: string;
  readonly timestamp: string;
  // MESSAGE-CORRECTION-SPEC — id of a prior message this one corrects (DM transcript). Lets the UI
  // link a DM correction to its original on read, same as the channel path. Optional + back-compat.
  readonly correctsId?: string;
}

export interface AgentSummary {
  readonly id: string;
  readonly alias?: string;
  readonly status: AgentLiveStatus;
  readonly autonomous: boolean;
  readonly containerId?: string;
  readonly sessionStatus?: string;
  readonly lastActivityAt?: string;
  readonly lastHeartbeatAt?: string;
  readonly lastSeenAt?: string;
  /** PR4 fix-forward — true when the agent has a PG row (status='active')
   *  but no runtime session. Surfaces as the amber "Needs LLM connector"
   *  badge in workspace-web AgentsFleet. The hire-flow's
   *  BLOCKED_FLEET_DORMANT state is the dominant producer; resolves when
   *  StuckAgentReviver fires after a connector activate. */
  readonly stuckOnProvider?: boolean;
}

export interface ConversationRef {
  readonly peerId: string;
  readonly subject: string;
  readonly messageCount: number;
}

export interface BroadcastResult {
  readonly recipients: string[];
  readonly count: number;
}
