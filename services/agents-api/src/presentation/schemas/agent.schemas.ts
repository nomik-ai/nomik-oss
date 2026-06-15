// 🔴 PRESENTATION LAYER - Agent request schemas (Zod)
//
// Ported from the historical Joi schema (Joi is banned — see
// SERVICE-ARCHITECTURE-CANONICAL.md §9/§11). `name` pattern mirrors the Agent
// entity's isValidName (letters/digits/space/hyphen/underscore) so validation
// rejects with a 400 before the entity constructor throws. `templateId`
// short-circuits the direct-create shape: when present `name` is optional (the
// template supplies it); without it `name` is required (legacy direct create).

import { z } from 'zod';

const NAME_PATTERN = /^[A-Za-z0-9 _-]+$/;
const AGENT_TYPE = z.enum(['task', 'assistant', 'automation', 'monitor']);

const agentSpecSchema = z.object({
  badge: z
    .string()
    .min(2)
    .max(64)
    .regex(NAME_PATTERN, '"badge" may contain only letters, numbers, spaces, hyphens, or underscores'),
  role: z.string().min(1).max(128),
  model: z.string().min(1).max(128),
  engine: z.string().min(1).max(32).optional(),
  type: AGENT_TYPE,
  expertise: z.array(z.string().min(1).max(64)).max(32),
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

export const createAgentSchema = z
  .object({
    name: z
      .string()
      .min(2)
      .max(100)
      .regex(NAME_PATTERN, '"name" may contain only letters, numbers, spaces, hyphens, or underscores')
      .optional(),
    description: z.string().max(1000).optional(), // '' allowed (z.string() permits empty)
    type: AGENT_TYPE.optional(),
    priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    config: z
      .object({
        maxExecutions: z.number().int().min(1).optional(),
        timeout: z.number().int().min(1000).optional(),
        retryAttempts: z.number().int().min(0).max(10).optional(),
        memoryLimit: z.string().optional(),
        environment: z.record(z.unknown()).optional(),
      })
      .optional(),
    tags: z.array(z.string().min(1).max(50)).max(20).optional(),
    // Machine-routing skills (agents.skills TEXT[], GIN-indexed) on a DIRECT create — the build
    // wizard's skills editor. CreateAgentUseCase already persists agentData.skills; this opens the
    // HTTP boundary for it (without this the key is stripped by Zod). Same bound as the squad
    // agentSpecSchema.skills above.
    skills: z.array(z.string().min(1).max(64)).max(64).optional(),
    role: z.string().min(1).max(32).optional(),
    squadId: z.string().uuid().optional(),
    engine: z.string().min(1).max(32).optional(),
    model: z.string().min(1).max(128).optional(),
    persona: z.record(z.unknown()).optional(),
    // Rich identity paragraph on a DIRECT create (the worker's renderPersona reads identity_text). Without
    // this the key is stripped by Zod (same as `skills` above) so a harness/peer-create identity lands
    // null — the fleet specialists came up generic (INCIDENT-2026-06-02-multi-agent-roster-engagement,
    // agent_describe showed identity_text:null). CreateAgentUseCase persists agentData.identityText.
    identityText: z.string().max(8192).optional(),
    provisionSession: z.boolean().optional(),
    templateId: z.string().uuid().optional(),
    agents: z.array(agentSpecSchema).max(64).optional(),
    // next-UX P4 frame 22 (slice A1) — external-brain link. `externalBindingId` points at a
    // workspace.external_agent binding (mig 211); `grantedTools` is a display snapshot of the reach
    // the binding granted (dispatch re-reads the live binding under RLS — A3). engine:'external'
    // makes the binding REQUIRED (the refine below). Same grantedTools bound as the binding's column.
    externalBindingId: z.string().uuid().optional(),
    grantedTools: z.array(z.string().min(1).max(128)).max(256).optional(),
  })
  .superRefine((val, ctx) => {
    // name required UNLESS templateId supplies it (mirrors the Joi `.when`).
    if (!val.templateId && !val.name) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['name'], message: '"name" is required' });
    }
    // An external agent's brain lives off-sandbox — it MUST point at a binding.
    if (val.engine === 'external' && !val.externalBindingId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['externalBindingId'], message: 'engine="external" requires an externalBindingId' });
    }
  });

// PATCH /agents/:id body. Every field optional (partial update); the bounds mirror
// createAgentSchema so a bad value returns a clean 422 instead of reaching the entity
// setter / pg driver and surfacing as a 500. `.strict()` rejects unknown keys (e.g. an
// attempt to flip `status`/`workspaceId` here, which must go through the lifecycle routes).
export const updateAgentSchema = z
  .object({
    name: z
      .string()
      .min(2)
      .max(100)
      .regex(NAME_PATTERN, '"name" may contain only letters, numbers, spaces, hyphens, or underscores')
      .optional(),
    description: z.string().max(1000).optional(),
    priority: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    config: z
      .object({
        maxExecutions: z.number().int().min(1).optional(),
        timeout: z.number().int().min(1000).optional(),
        retryAttempts: z.number().int().min(0).max(10).optional(),
        memoryLimit: z.string().optional(),
        environment: z.record(z.unknown()).optional(),
      })
      .optional(),
    skills: z.array(z.string().min(1).max(64)).max(64).optional(),
  })
  .strict();
