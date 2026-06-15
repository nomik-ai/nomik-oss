// 🔵 APPLICATION — shared module-install carry-out (SMB-SUITE-SPEC §3.3). Extracted from
// SuiteController so BOTH the owner route AND the agent-approval executor (ActionApprovalService,
// `module.manage`) apply an install IDENTICALLY. The ENTITLEMENT check is the CALLER's job (done at
// request time, where EntitlementService lives) — this is the idempotent STRUCTURAL carry-out only.
import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { MODULE_REGISTRY } from './registry';
import type { ModuleConfigRepository } from './ModuleConfigRepository';
import { CRM_SYSTEM_OBJECT_TYPES, type SystemObjectType } from '../records/domain/fieldSchema';
import { PostgresRecordsRepository } from '../records/infrastructure/PostgresRecordsRepository';
import { DefineObjectTypeUseCase } from '../records/application/RecordUseCases';
import { PostgresInvoicingRepository } from '../invoicing/infrastructure/PostgresInvoicingRepository';

// Which records-plane object_types a module provisions on install (SMB-SUITE-SPEC §3.3). A module is a
// package of existing primitives; installing it seeds the typed surfaces it needs (CRM → contact + the
// deal pipeline). Idempotent (defineObjectType upserts), so re-install / older workspaces self-heal.
export const MODULE_OBJECT_TYPES: Readonly<Record<string, readonly SystemObjectType[]>> = {
  crm: CRM_SYSTEM_OBJECT_TYPES,
};

// Modules whose object_types are MANAGED (module-written, sentinel-shaped — invoice/line_item/payment),
// which register via the engine's OWN idempotent `ensureTypes()` rather than a plain SystemObjectType
// define. Installing the module registers them up front, so `record_query{<type>}` returns an EMPTY LIST
// (not a 404 "unknown object_type") before the first write — the bug was that these types registered
// lazily on the first invoice write only, so a read-before-any-write 404'd. ensureTypes() is idempotent
// + add-only-evolution-aware (its sentinel check), so re-install / older workspaces self-heal.
const MODULE_MANAGED_TYPE_INSTALLERS: Readonly<Record<string, (db: Database, logger: Logger) => Promise<void>>> = {
  finance: (db, logger) => new PostgresInvoicingRepository(db, logger).ensureTypes(),
};

export const isKnownModule = (moduleId: string): boolean => MODULE_REGISTRY.some((m) => m.id === moduleId);

/** Idempotent structural install: activate the module config + provision its object_types through the
 *  use case (D7 auto-promotion — a STORED generated column + composite index per sortable/filterable
 *  field; the raw repo would leave them unpromoted and every sort/filter on them 422s). */
export async function applyModuleInstall(
  db: Database,
  logger: Logger,
  configs: ModuleConfigRepository,
  workspaceId: string,
  moduleId: string,
  principalId: string | null,
): Promise<{ installed: boolean; moduleId: string }> {
  await configs.install(workspaceId, moduleId);
  const types = MODULE_OBJECT_TYPES[moduleId];
  if (types?.length) {
    const define = new DefineObjectTypeUseCase(new PostgresRecordsRepository(db, logger), logger);
    await db.runInWorkspace({ workspaceId }, async () => {
      for (const ot of types) {
        await define.execute({ key: ot.key, label: ot.label, fields: [...ot.fields], system: true, principalId });
      }
    });
  }
  const installManaged = MODULE_MANAGED_TYPE_INSTALLERS[moduleId];
  if (installManaged) {
    await db.runInWorkspace({ workspaceId }, () => installManaged(db, logger));
  }
  return { installed: true, moduleId };
}
