// 🧭 AUTO MODEL ROUTING — barrel. Engine-internal (reached by direct path from the
// engines); re-exported here so the routing unit tests import one module.
export type { ModelTier, EffortTier, ReasoningWire, RouteSignals, RoutingDecision } from './types';
export { ladderFor, tierOf, hasLadder, rankOf, providerFor } from './ladders';
export { extractSignals, complexityScore, recommend, type RoutingMode } from './signals';
export { createRouter, type Router } from './router';
export { reasoningParamsFor } from './adapters';
export {
  classifierEnabled,
  shouldClassify,
  buildClassifyRequest,
  parseClassification,
} from './classifier';
