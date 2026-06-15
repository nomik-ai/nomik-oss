// @nomik/platform/gate — the Action Gate primitive (spec: ACTION-APPROVAL-GATE.md).
//
// The policy + types live here; persistence + enforcement live in the consuming
// services (workspaces-api owns the PG store + the actionDispatcher chokepoint).
// One catalog, many consumers — the same shape as events/ and capabilities/.

export {
  RISK_CATEGORIES,
  RiskCategorySchema,
  GATE_LEVELS,
  GateLevelSchema,
  RECORDED_GATE_LEVELS,
  RecordedGateLevelSchema,
  AUTONOMY_LEVELS,
  AutonomyLevelSchema,
  AUTONOMY_KEYS,
  AutonomyPostureSchema,
  ACTION_KINDS,
  TypedActionSchema,
  APPROVAL_STATUSES,
  ApprovalStatusSchema,
  APPROVAL_AUDIT_EVENTS,
  ApprovalAuditEntrySchema,
  ApprovalEvidenceSchema,
  ApprovalRecordSchema,
  // v0.2 — REDESIGN §4.2 / §4.4 additions
  APPROVAL_BACKENDS,
  ApprovalBackendSchema,
  ApprovalSchema,
  ApprovalCreateInputSchema,
  ApprovalTransitionEventSchema,
} from './types';

export type {
  RiskCategory,
  GateLevel,
  RecordedGateLevel,
  AutonomyLevel,
  AutonomyKey,
  AutonomyPosture,
  ActionKind,
  TypedAction,
  ApprovalStatus,
  ApprovalAuditEvent,
  ApprovalAuditEntry,
  ApprovalEvidence,
  ApprovalRecord,
  GateDecision,
  GateContext,
  GatePrincipal,
  // v0.2 additions
  ApprovalBackend,
  Approval,
  ApprovalCreateInput,
  ApprovalTransitionEvent,
} from './types';

export {
  DEFAULT_GATE_POLICY,
  ACTION_KIND_RISK,
  riskCategoryForActionKind,
  evaluateGate,
  approvalExpiry,
  DEFAULT_APPROVAL_TTL_MS,
  // F6 — egress clamp + §10.4-a action lock
  clampEgress,
  isSpecialCategory,
  specialCategoryBlocksAction,
  evaluateEgressCoupling,
} from './policy';

export {
  CONNECTOR_RISK,
  connectorRiskCategory,
  isPassthroughReadVerb,
  passthroughMethod,
  connectorRiskForCall,
} from './connectorRisk';

export type { EvaluateGateInput } from './policy';
export type { EgressContext, EgressClamp, EgressSensitivity, EgressDecision } from './policy';
