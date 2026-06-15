// Templates are first-class data (D9). A template is workspace-agnostic seed
// the user instantiates into a workspace (here, in the webapp) and the Oracle
// can instantiate at runtime (WS7). The base schema is { kind, name, spec };
// the gallery deals in org/squad templates that carry a fleet of agents.

import type { AgentType } from '@/shared/types/agent'

// Autonomy posture (D4 + D14): a per-workspace dial set per action class.
// console-web sources these from `@/features/autonomy/types`; that feature
// isn't ported into workspace-web, so the minimal shape the template gallery
// needs (the proposed-posture map carried on a squad spec) is inlined here.
// Mirrors services/workspaces-api templates types + console autonomy types.
export type AutonomyLevel = 'suggest' | 'one-click' | 'auto'
export type AutonomyClass = 'money' | 'releases' | 'outbound' | 'code' | 'data' | 'routine'
export type AutonomyPosture = Record<AutonomyClass, AutonomyLevel>

// Aligned with the backend enum (workspaces-api/src/modules/templates/types.ts).
// 'org' is dropped — workspace IS the org for our purposes.
export type TemplateKind = 'squad' | 'agent' | 'connector' | 'trigger'

// One agent as seeded by a template. Mirrors the workspaces-api Zod schema
// (services/workspaces-api/src/modules/templates/types.ts). The richer
// persona fields (skills, personality, goals, contactFor, instructions) are
// optional — system templates populate them, blank slots leave them undefined.
export interface AgentTemplateSpec {
  badge: string
  role: string
  model: string
  engine?: string
  type: AgentType
  expertise: string[]
  skills?: string[]
  personality?: { traits: string[]; tone: string }
  goals?: string[]
  contactFor?: string
  instructions?: string
}

export interface SquadTemplateSpec {
  summary: string
  proposedAutonomy: AutonomyPosture
  agents: AgentTemplateSpec[]
}

export interface FleetTemplate {
  id: string
  kind: TemplateKind
  name: string
  tagline: string
  // false = authored later, shown as "coming soon" in the gallery (D11: engine
  // + Engineering template first; other verticals are data, non-blocking).
  available: boolean
  spec: SquadTemplateSpec
}
