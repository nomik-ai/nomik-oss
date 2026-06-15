// 🔵 APPLICATION — connector risk classification for the Action Gate.
//
// ACTION-APPROVAL-GATE.md P2. The spec's clean per-typed-action risk model meets
// reality: most connectors are GENERIC PASSTHROUGH (`slack.api`, `stripe.api`,
// `brex.request`) — one action covering a whole provider API — so the action
// NAME doesn't reveal the risk. Risk is inherent to the connector KIND (Stripe
// moves money, Slack sends outbound, GitHub publishes). So v1 resolves risk
// per-kind via this central map (one place, not 31 edited adapters), with an
// optional per-action override on ConnectorActionDefinition.riskCategory for the
// rare connector that needs finer granularity.
//
// Coarse-by-kind DOES over-gate reads on passthrough connectors (a Slack
// `conversations.list` is gated like a `chat.postMessage`). That's the safe v1
// tradeoff: no ungated external-effect path. The AutonomyDial relaxes it
// per-workspace, and an action-level override sharpens it later.
//
// Kinds absent from the map have no risk category → `free` (e.g. the LLM
// `cost_card` action is a read-only internal aggregation).

import {
  CONNECTOR_RISK,
  connectorRiskForCall,
  isPassthroughReadVerb,
  passthroughMethod,
  type RiskCategory,
} from '@nomik/platform';
import type { ConnectorActionDefinition, ConnectorKind } from './types';

// CONNECTOR_RISK (the connector-kind → risk-category map), the passthrough
// read-verb detector, and the kind+method risk floor (connectorRiskForCall) are
// the SINGLE source of truth in @nomik/platform/gate — re-exported here for the
// dispatcher + tests + the document byte-route (documentDelivery) that already
// import them from this module. The per-action override layers on top of that
// kind+method floor.
export { CONNECTOR_RISK, isPassthroughReadVerb };

/**
 * Resolve the risk category for a connector action. Precedence:
 *   1. Per-CALL `classifyRisk(input)` (custom adapter logic). Returning `null` means free.
 *   2. UNIVERSAL passthrough read/write split — if `input.method` is a read
 *      verb (list/get/search/query/…), return null (gate bypass). Reads get
 *      this for free across all 12+ passthrough connectors with no per-
 *      adapter wiring needed.
 *   3. Static per-action `riskCategory` override.
 *   4. Connector-kind default.
 *   5. `null` (non-consequential → the gate lets it run free).
 *
 * THE FIX (2026-05-31): step 2 makes reads free on every passthrough
 * connector. Operators were drowning in `users.messages.list` /
 * `conversations.history` / `rest.issues.list` approvals — pure reads that
 * the coarse kind-default treated as outbound/release/data.
 */
export function resolveRiskCategory(
  kind: ConnectorKind,
  action: Pick<ConnectorActionDefinition, 'name' | 'riskCategory' | 'classifyRisk'>,
  input?: unknown,
): RiskCategory | null {
  if (action.classifyRisk && input !== undefined) {
    return (action.classifyRisk as (i: unknown) => RiskCategory | null)(input);
  }
  // UNIVERSAL passthrough read/write split — delegated to @nomik/platform's
  // connectorRiskForCall so the dispatcher gate AND the workflow author-time
  // lint (lintSpec) downgrade reads on money/destructive connectors the SAME
  // way (one source of truth — they can never disagree on whether a read needs
  // an approval gate). A read verb wins over the per-action `riskCategory`
  // override: a read is a read regardless of how the adapter tags its surface.
  const method = passthroughMethod(input);
  if (method && isPassthroughReadVerb(method)) {
    return connectorRiskForCall(kind, input);
  }
  // 3. Static per-action override. 4. Connector-kind default. 5. free.
  return action.riskCategory ?? CONNECTOR_RISK[kind] ?? null;
}

/** A one-line, credential-safe summary for the approval card + audit. Never
 *  includes the decrypted credential; the input preview rides in evidence.preview
 *  (the dispatcher decides whether to attach it). */
export function buildEvidenceSummary(kind: ConnectorKind, actionName: string): string {
  return `Connector action ${kind}.${actionName}`;
}
