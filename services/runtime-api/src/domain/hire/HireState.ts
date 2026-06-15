// DOMAIN LAYER — Hire lifecycle state machine.
//
// A HireRequest moves through this state machine from the moment Nomik (or any
// agent) calls MCP `request_agent` until the new agent is either running, denied,
// or visibly blocked on a missing provider.
//
// Replaces the previous implicit 4-service chain (approval KV → /_s2s/hire → PG →
// notifyBoard free-text instruction telling Nomik to call oracle.suggest_connector)
// which had no owner and no audit trail. Every transition here publishes a NATS
// event on `t.<wsId>.hire.<id>.<state>`; subscribers (UI, StuckAgentReviver,
// HireBlockedHandler) replace what used to be prompt-engineered control flow.

export const HireState = {
  REQUESTED: 'REQUESTED',
  AWAITING_APPROVAL: 'AWAITING_APPROVAL',
  APPROVED: 'APPROVED',
  DENIED: 'DENIED',
  PROVISIONING: 'PROVISIONING',
  BLOCKED_FLEET_DORMANT: 'BLOCKED_FLEET_DORMANT',
  ACTIVE: 'ACTIVE',
  FAILED: 'FAILED',
} as const;

export type HireStateValue = (typeof HireState)[keyof typeof HireState];

export const TERMINAL_STATES: ReadonlySet<HireStateValue> = new Set([
  HireState.DENIED,
  HireState.ACTIVE,
  HireState.FAILED,
]);

// BLOCKED_FLEET_DORMANT is NOT terminal — StuckAgentReviver can retry once a
// connector is activated, transitioning PROVISIONING again.
const VALID_TRANSITIONS: Readonly<Record<HireStateValue, ReadonlySet<HireStateValue>>> = {
  REQUESTED: new Set([HireState.AWAITING_APPROVAL, HireState.FAILED]),
  AWAITING_APPROVAL: new Set([HireState.APPROVED, HireState.DENIED, HireState.FAILED]),
  APPROVED: new Set([HireState.PROVISIONING, HireState.FAILED]),
  DENIED: new Set(),
  PROVISIONING: new Set([HireState.ACTIVE, HireState.BLOCKED_FLEET_DORMANT, HireState.FAILED]),
  BLOCKED_FLEET_DORMANT: new Set([HireState.PROVISIONING, HireState.FAILED]),
  ACTIVE: new Set(),
  FAILED: new Set(),
};

export function isTerminal(state: HireStateValue): boolean {
  return TERMINAL_STATES.has(state);
}

export function canTransition(from: HireStateValue, to: HireStateValue): boolean {
  return VALID_TRANSITIONS[from].has(to);
}

export class InvalidHireTransitionError extends Error {
  constructor(public readonly from: HireStateValue, public readonly to: HireStateValue) {
    super(`Invalid hire transition: ${from} → ${to}`);
    this.name = 'InvalidHireTransitionError';
  }
}
