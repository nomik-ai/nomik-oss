// WS7 roster cutover — the workspace's fleet is now sourced from agents-api
// (`useFleetRoster`); the static `agentRoster.json` was deleted day-1 (locked
// decision: no JSON fallback). What stays here are the FORM OPTIONS — engine
// and model choices the create-session UI offers — and the default model.
// These are not workspace-specific identity, they're operator-facing pickers.

// Autonomous-worker engine choices. Each engine needs its provider key seeded in the workspace vault
// (ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY) — the runtime loads them per-workspace at
// session-create (WS-ISO #4). Missing key → agent fails at first API call, a visible signal.
export const ENGINE_AUTO = '__auto__'
export const ENGINE_OPTIONS: { value: string; label: string; hint: string }[] = [
  { value: ENGINE_AUTO, label: 'Auto (per-agent default)', hint: 'use the agent’s configured engine' },
  { value: 'claude', label: 'Claude', hint: 'Claude Agent SDK · top tool-use reliability · leads · needs ANTHROPIC_API_KEY' },
  { value: 'codex', label: 'Codex', hint: 'OpenAI Codex SDK · execution/terminal · needs OPENAI_API_KEY' },
  { value: 'gemini', label: 'Gemini', hint: 'Google Gen AI · long-context/multimodal/cheap · needs GOOGLE_API_KEY' },
]

// The fallback model for any agent the roster doesn't yet have a row for
// (P9.2 — one source, env-overridable). Sonnet ceiling; never Opus.
export const DEFAULT_MODEL = import.meta.env.VITE_SQUAD_DEFAULT_MODEL || 'claude-sonnet-4-6'

// Model choices offered in the create form. '__auto__' = use the per-agent default
// (Radix Select forbids empty-string item values, so Auto uses a sentinel).
export const MODEL_AUTO = '__auto__'
export const MODEL_OPTIONS: { value: string; label: string; hint: string }[] = [
  { value: MODEL_AUTO, label: 'Auto (per-agent default)', hint: 'use the agent’s recommended model' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6', hint: 'balanced · $$ · ceiling — most dev/agent work' },
  { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', hint: 'fastest/cheapest · $ · simple, high-volume tasks' },
]

// Re-export the roster hook so consumers have one import path that mirrors
// the old "agentCatalog has everything" shape — see `useFleetRoster` for the
// React Query mechanics. Agent identity (persona / role / model / engine)
// comes from agents-api now.
export { useFleetRoster, getPersonaForAgent, getModelForAgent } from './hooks/useFleetRoster'
export type { UseFleetRosterResult } from './hooks/useFleetRoster'
export type { FleetAgent } from './api/fleetRosterClient'
