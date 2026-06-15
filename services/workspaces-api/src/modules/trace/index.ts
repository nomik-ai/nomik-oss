// INTERACTION-TRACE module barrel — the human↔agent interaction debug surface.
//
// Phase 1 landed the saga span spine on cost_event (trace_id + parent_run_id +
// triggered_by_message_ids; migration 267). Phase 2 (here) assembles that spine + the child
// tool_event / llm_call_event rows into one navigable InteractionTrace DAG, exposed read-only
// at GET /v1/api/trace/*. See docs/specs/INTERACTION-TRACE.md.

export * from './domain/types';
export { PostgresTraceRepository } from './infrastructure/PostgresTraceRepository';
export { TraceController } from './presentation/TraceController';
export { createTraceRoutes } from './presentation/traceRoutes';
