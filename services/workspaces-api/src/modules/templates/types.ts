// Backend-canonical template types. Mirrors what the frontend used to define
// statically in apps/console-web/src/features/templates/types.ts — but with
// the additional persona richness the agent-runtime expects (skills,
// personality, goals, instructions).
//
// One row, two shapes by kind. The `spec` JSONB column is discriminated by
// the row's `kind` column. Validate with the schemas exported below.

import { z } from 'zod';

export const TEMPLATE_KINDS = ['squad', 'agent', 'connector', 'trigger'] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const TEMPLATE_VISIBILITIES = ['system', 'workspace', 'private'] as const;
export type TemplateVisibility = (typeof TEMPLATE_VISIBILITIES)[number];

// Agent types map onto agents-api's CreateAgentRequest.type field.
const AgentTypeSchema = z.enum(['task', 'assistant', 'automation', 'monitor']);

// Per-action autonomy level — duplicated here from
// apps/console-web/src/features/autonomy/types.ts so backend doesn't depend
// on the frontend bundle. The shapes MUST stay in sync — when one changes
// the other does too (single test enforces it in @nomik/platform).
const AutonomyLevelSchema = z.enum(['suggest', 'one-click', 'auto']);
const AutonomyPostureSchema = z.object({
  money: AutonomyLevelSchema,
  releases: AutonomyLevelSchema,
  outbound: AutonomyLevelSchema,
  code: AutonomyLevelSchema,
  data: AutonomyLevelSchema,
  routine: AutonomyLevelSchema,
});

// Single-agent template spec. Richer than the frontend's original — adds
// skills/personality/goals/instructions so backend can author canonical
// personas without the runtime synthesizing them at boot.
export const AgentTemplateSpecSchema = z.object({
  badge: z.string().min(1).max(64),
  role: z.string().min(1).max(128),
  model: z.string().min(1).max(128),
  engine: z.string().min(1).max(32).optional(),
  type: AgentTypeSchema,
  expertise: z.array(z.string().min(1).max(64)).max(32),
  // Richer persona fields — optional, populated for system templates that
  // ship a canonical personality. Runtime reads these via persona.json.
  skills: z.array(z.string().min(1).max(64)).max(64).optional(),
  personality: z
    .object({
      traits: z.array(z.string().min(1).max(64)).max(16),
      tone: z.string().min(1).max(128),
    })
    .optional(),
  goals: z.array(z.string().min(1).max(256)).max(16).optional(),
  contactFor: z.string().min(1).max(256).optional(),
  instructions: z.string().max(4096).optional(),
});
export type AgentTemplateSpec = z.infer<typeof AgentTemplateSpecSchema>;

// Squad template spec — N agents + an autonomy posture the squad runs at.
export const SquadTemplateSpecSchema = z.object({
  summary: z.string().min(1).max(512),
  proposedAutonomy: AutonomyPostureSchema,
  agents: z.array(AgentTemplateSpecSchema).max(64),
});
export type SquadTemplateSpec = z.infer<typeof SquadTemplateSpecSchema>;

// Connector + trigger specs reserved for WS4 Phase 2 / WS5; placeholder shapes.
export const ConnectorTemplateSpecSchema = z.object({ kind: z.string(), config: z.record(z.unknown()) });
export type ConnectorTemplateSpec = z.infer<typeof ConnectorTemplateSpecSchema>;

export const TriggerTemplateSpecSchema = z.object({ on: z.string(), do: z.string(), params: z.record(z.unknown()).optional() });
export type TriggerTemplateSpec = z.infer<typeof TriggerTemplateSpecSchema>;

export type TemplateSpec =
  | SquadTemplateSpec
  | AgentTemplateSpec
  | ConnectorTemplateSpec
  | TriggerTemplateSpec;

// One row from workspace.templates. spec is parsed lazily — Repository reads
// it as `unknown`, callers narrow with the per-kind schema.
export interface TemplateRow {
  id: string;
  workspaceId: string | null;
  kind: TemplateKind;
  slug: string;
  name: string;
  tagline: string | null;
  available: boolean;
  visibility: TemplateVisibility;
  spec: unknown;
  createdAt: string;
  updatedAt: string;
}

// CreateTemplate input — what the POST /templates endpoint accepts.
export const TemplateInsertSchema = z.object({
  kind: z.enum(TEMPLATE_KINDS),
  slug: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  name: z.string().min(1).max(128),
  tagline: z.string().max(512).optional(),
  available: z.boolean().optional(),
  visibility: z.enum(TEMPLATE_VISIBILITIES).optional(),
  spec: z.unknown(),
});
export type TemplateInsert = z.infer<typeof TemplateInsertSchema>;

// PATCH /templates/:id input.
export const TemplateUpdateSchema = z
  .object({
    name: z.string().min(1).max(128).optional(),
    tagline: z.string().max(512).optional(),
    available: z.boolean().optional(),
    visibility: z.enum(TEMPLATE_VISIBILITIES).optional(),
    spec: z.unknown().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field required' });
export type TemplateUpdate = z.infer<typeof TemplateUpdateSchema>;
