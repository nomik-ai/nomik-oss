// Templates module public surface. Construct one repo + controller per
// process; wire routes via createTemplateRoutes.
//
// Seeding system templates is a separate concern — see seedSystemTemplates
// (run from server.ts on boot, idempotent).

export { PostgresTemplateRepository } from './PostgresTemplateRepository';
export type { TemplateRepository } from './TemplateRepository';
export { TemplatesController } from './TemplatesController';
export { createTemplateRoutes } from './templateRoutes';
export { createTemplateS2SRoutes } from './templateS2SRoutes';
export { seedSystemTemplates } from './seed';

export type {
  TemplateKind,
  TemplateRow,
  TemplateSpec,
  TemplateInsert,
  TemplateUpdate,
  TemplateVisibility,
  AgentTemplateSpec,
  SquadTemplateSpec,
} from './types';

export {
  TEMPLATE_KINDS,
  TEMPLATE_VISIBILITIES,
  TemplateInsertSchema,
  TemplateUpdateSchema,
  AgentTemplateSpecSchema,
  SquadTemplateSpecSchema,
} from './types';
