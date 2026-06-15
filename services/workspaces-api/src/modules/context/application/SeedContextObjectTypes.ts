// 🔵 APPLICATION LAYER — F2 Context Model: seed the resolved-graph entity catalog.
//
// Registers the system ObjectTypes the context graph resolves into (person · organization ·
// saas_tool · invoice · commitment) in a workspace, so the sweep (B0) + graph (F2) can create
// typed entity records. Idempotent — `defineObjectType` upserts ON CONFLICT (workspace_id, key),
// so re-running on an existing workspace is a no-op refresh. Marks them `system: true` so the UI
// treats them as platform-provided (not user-defined). Must run inside the workspace RLS context.

import type { Logger } from 'winston';
import type { RecordsRepository } from '../../records/domain/RecordsRepository';
import { CONTEXT_SYSTEM_OBJECT_TYPES } from '../../records/domain/fieldSchema';

export class SeedContextObjectTypes {
  constructor(private readonly repo: RecordsRepository, private readonly logger?: Logger) {}

  /** Define every context system ObjectType in the current workspace (idempotent). Returns the
   *  keys seeded. */
  async seed(principalId: string | null = null): Promise<{ seeded: string[] }> {
    const seeded: string[] = [];
    for (const ot of CONTEXT_SYSTEM_OBJECT_TYPES) {
      await this.repo.defineObjectType({ key: ot.key, label: ot.label, fields: ot.fields, system: true, principalId });
      seeded.push(ot.key);
    }
    this.logger?.info?.('context.seed.object_types', { seeded });
    return { seeded };
  }
}
