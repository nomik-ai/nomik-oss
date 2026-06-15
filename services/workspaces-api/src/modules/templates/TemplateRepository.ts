// 🟢 DOMAIN LAYER — templates persistence contract (W9 repo-interface extraction).
//
// `PostgresTemplateRepository` (infrastructure) implements it; consumers
// (TemplatesController + the S2S routes) type their dependency as THIS interface.
// Flat module — the interface sits next to the impl. Pure TS — no pg/express.

import type { TemplateInsert, TemplateKind, TemplateRow, TemplateUpdate } from './types';

export interface TemplateRepository {
  list(opts?: { kind?: TemplateKind; availableOnly?: boolean }): Promise<TemplateRow[]>;
  getById(id: string): Promise<TemplateRow | null>;
  create(workspaceId: string, input: TemplateInsert): Promise<TemplateRow>;
  update(id: string, input: TemplateUpdate): Promise<TemplateRow | null>;
  delete(id: string): Promise<boolean>;
}
