// WS4 — connectors + automations module public surface.
//
// Construct one ConnectorsModule per process; wire its routes via
// createConnectorRoutes. Start the AutomationRunner via module.start() when
// NATS is available — it's dev-safe (no-op when unreachable).
//
// Per-connector signature verifiers + classifiers live under
// adapters/<kind>/webhook and are reached via the dispatcher — they are not
// re-exported here because no external service consumes them directly.

export { ConnectorsModule } from './ConnectorsModule';
export type { ConnectorsModuleOptions } from './ConnectorsModule';
export { EventsBusPool } from './EventsBusPool';
export type { EventsBus } from './EventsBusPool';
export { ConnectorsController } from './ConnectorsController';
export { createConnectorRoutes, createConnectorS2sRoutes } from './connectorRoutes';
export {
  AutomationRunner,
  matchesCondition,
  EVENT_SUBJECT_PATTERN,
} from './AutomationRunner';
export type { AutomationRunnerOptions } from './AutomationRunner';
export { ConnectorActionBroker } from './ConnectorActionBroker';
export type { ConnectorActionBrokerOptions, ExecutionOutcome } from './ConnectorActionBroker';
export {
  dispatchConnectorAction,
  DISPATCH_HTTP_STATUS,
} from './actionDispatcher';
export { ConnectionResolver } from './ConnectionResolver';
export type { ResolvedBinding, ResolveOutcome, ResolveErrorCode } from './ConnectionResolver';
export type {
  DispatchActionParams,
  DispatchResult,
  DispatchSuccess,
  DispatchFailure,
  DispatchErrorCode,
} from './actionDispatcher';
export { PostgresConnectorRepository } from './PostgresConnectorRepository';
export { PostgresAutomationRepository } from './PostgresAutomationRepository';
export { getConnector, listConnectors, isOAuthConfigured } from './registry';
export { mintOAuthState, verifyOAuthState } from './oauthState';

export type {
  Connector,
  ConnectorKind,
  ConnectorBindingRow,
  ConnectorBindingInsert,
  ConnectorEvent,
  AuthMethod,
  BindingStatus,
  GateClass,
  AutomationCondition,
  AutomationAction,
  AutomationRuleRow,
  AutomationRuleInsert,
} from './types';

// Re-export schemas + const unions for tests + cross-module consumers.
export {
  CONNECTOR_KINDS,
  AUTH_METHODS,
  BINDING_STATUSES,
  GATE_CLASSES,
  ConnectorKindSchema,
  AuthMethodSchema,
  BindingStatusSchema,
  ConnectorEventSchema,
  AutomationConditionSchema,
  AutomationActionSchema,
  AutomationRuleInsertSchema,
} from './types';
