// 🔵 APPLICATION LAYER — B1 Records Plane use-cases.
//
// Only the writes that carry real orchestration get a use-case: Define (D7 auto-promotion),
// Create + Update (app-layer field validation, §3.2 layer 1, over the DB-trigger floor). Plain
// reads + promote are direct repo calls from the controller (no value in a pass-through layer).

import type { Logger } from 'winston';
import type { RecordsRepository } from '../domain/RecordsRepository';
import { assertFieldDefs, promotablePgType, FIELD_KEY_RE, type FieldDef } from '../domain/fieldSchema';
import { validateRecordFields } from '../domain/recordValidator';
import { fieldDelta, computeRevert } from '../domain/fieldDelta';
import { ManagedObjectTypeError, type ObjectTypeRow, type RecordRow, type RecordQuery, type RecordPage, type PromotablePgType, type AuditIntent } from '../domain/types';

export class DefineObjectTypeUseCase {
  constructor(private readonly repo: RecordsRepository, private readonly logger: Logger) {}
  async execute(input: {
    key: string; label: string; fields: FieldDef[]; system?: boolean; managed?: boolean; principalId?: string | null;
  }): Promise<ObjectTypeRow> {
    assertFieldDefs(input.fields); // boundary guard — malformed defs 422 here, never reach SQL
    const prev = await this.repo.getObjectType(input.key); // §3.7 — diff for field evolution
    // §7.1 managed types: a module-owned type's schema is the module's contract — a generic redefine
    // (input.managed unset) would let field evolution PURGE its data. Only the owning module (which
    // passes managed:true) may redefine. The HTTP controller never forwards `managed` from a body.
    if (prev?.managed && !input.managed) throw new ManagedObjectTypeError(input.key, 'redefining its schema');
    const ot = await this.repo.defineObjectType(input);
    // §3.7 field evolution: a field REMOVED in this redefinition is deleted (purge its data + drop its index);
    // a field whose TYPE changed has its stale index dropped (the auto-promote below rebuilds it).
    if (prev) {
      const next = new Map(input.fields.map((f) => [f.key, f.type]));
      for (const old of prev.fields) {
        const nextType = next.get(old.key);
        if (nextType === undefined) await this.repo.dropField(input.key, old.key);
        else if (nextType !== old.type) await this.repo.unpromoteField(input.key, old.key);
      }
    }
    // D7: every field flagged sortable/filterable gets a generated column + composite index.
    for (const f of input.fields) {
      if (!f.sortable && !f.filterable) continue;
      const pgType = promotablePgType(f.type);
      if (!pgType) { this.logger.warn?.('records.promote.skip', { field: f.key, type: f.type, reason: 'non-scalar field type' }); continue; }
      await this.repo.promoteField(input.key, f.key, pgType);
    }
    return ot;
  }
}

/** §3.7 field RENAME — the explicit old→new key op the builder's locked keys point at. Order is
 *  load-bearing: (1) swap the DEF first (the data-migration UPDATE fires the validation trigger, so
 *  migrated rows must validate against the schema that already knows the new key), (2) migrate this
 *  workspace's row data, (3) swap the promotion (drop the old key's per-type index, rebuild on the
 *  new key when the def is flagged). NEVER routed through DefineObjectTypeUseCase — its evolution
 *  diff would read the old key as REMOVED and purge the data this op exists to preserve. */
export class RenameFieldUseCase {
  constructor(private readonly repo: RecordsRepository, private readonly logger: Logger) {}
  async execute(objectType: string, from: string, to: string, principalId?: string | null): Promise<{ type: ObjectTypeRow; migratedRows: number; warnings: string[] }> {
    if (!FIELD_KEY_RE.test(to)) throw new Error(`invalid field key ${JSON.stringify(to)} — keys are snake_case, ^[a-z][a-z0-9_]{0,40}$`);
    const ot = await this.repo.getObjectType(objectType);
    if (!ot) throw new Error(`unknown object_type "${objectType}"`);
    if (ot.managed) throw new ManagedObjectTypeError(objectType, 'renaming its fields');
    const def = ot.fields.find((f) => f.key === from);
    if (!def) throw new Error(`invalid field "${from}" — not a field of "${objectType}"`);
    if (ot.fields.some((f) => f.key === to)) throw new Error(`invalid field "${to}" — "${objectType}" already has that key`);

    // Keep intra-type references coherent: a rollup whose `via` names the renamed relation follows it.
    // Formula EXPRESSIONS are opaque JSONata — never rewritten; surfaced as warnings instead.
    const next = ot.fields.map((f) => {
      const renamed = f.key === from ? { ...f, key: to } : f;
      return renamed.rollup?.via === from ? { ...renamed, rollup: { ...renamed.rollup, via: to } } : renamed;
    });
    const refRe = new RegExp(`\\b${from}\\b`);
    const warnings = ot.fields
      .filter((f) => f.type === 'formula' && f.formula?.expr && refRe.test(f.formula.expr))
      .map((f) => `formula "${f.key}" references "${from}" — update its expression to "${to}" manually`);

    const type = await this.repo.defineObjectType({ key: objectType, label: ot.label, fields: next, system: ot.system, principalId }); // def first (trigger contract above)
    // relation/rollup/formula store nothing under the key (edge/computed) — def-only rename.
    const stored = def.type !== 'relation' && def.type !== 'rollup' && def.type !== 'formula';
    const migratedRows = stored ? await this.repo.renameFieldData(objectType, from, to) : 0;
    if (stored) {
      await this.repo.unpromoteField(objectType, from); // same global-index semantics as dropField
      const pgType = promotablePgType(def.type);
      if ((def.sortable || def.filterable) && pgType) await this.repo.promoteField(objectType, to, pgType);
    }
    this.logger.info?.('records.field.renamed', { objectType, from, to, migratedRows, warnings: warnings.length });
    return { type, migratedRows, warnings };
  }
}

export class CreateRecordUseCase {
  constructor(private readonly repo: RecordsRepository) {}
  async execute(input: { objectType: string; fields: Record<string, unknown>; status?: string | null; ownerPrincipalId?: string | null; principalId?: string | null; audit?: AuditIntent }): Promise<RecordRow> {
    const ot = await this.repo.getObjectType(input.objectType);
    if (!ot) throw new Error(`unknown object_type "${input.objectType}"`); // fail-fast + matches the DB trigger
    // §7.1: a managed type's rows are written ONLY by its owning module's domain service (which has its
    // own SQL — it never passes through here), so module invariants can't be bypassed via the records API.
    if (ot.managed) throw new ManagedObjectTypeError(input.objectType, 'creating its records');
    validateRecordFields(ot.fieldSchema, input.fields);                    // app-layer floor (§3.2 layer 1)
    return this.repo.createRecord(input);                                  // audit (if given) commits in-txn (F4)
  }
}

export class UpdateRecordUseCase {
  constructor(private readonly repo: RecordsRepository) {}
  async execute(objectType: string, id: string, fields: Record<string, unknown>, actor: string | null = null, audit?: AuditIntent, expectedUpdatedAt?: string): Promise<RecordRow | null> {
    const rec = await this.repo.getRecord(id);
    // 404 on not-found OR a URL object_type that doesn't match the record's real type — so the
    // controller's gate + audit run against the true type, not the (possibly wrong) URL label.
    if (!rec || rec.objectType !== objectType) return null;
    const ot = await this.repo.getObjectType(rec.objectType);
    // Symmetric with Create: the type must exist to validate (an orphaned record can't be patched
    // through the rich app-layer floor; the DB trigger would still reject, but we fail fast + clear).
    if (!ot) throw new Error(`unknown object_type "${rec.objectType}"`);
    // §7.1: managed rows are module-written only (covers PATCH and revoke — revoke rides this use case).
    if (ot.managed) throw new ManagedObjectTypeError(rec.objectType, 'updating its records');
    validateRecordFields(ot.fieldSchema, fields);                          // validate against the record's real type
    // Field-delta for the timeline (§2.4) + the revoke feed: changed keys + before→after per key
    // (fields is a full replace). RECORDS-GOVERNANCE-SPEC.md §2.1 (prior-value capture).
    const { changed, delta } = fieldDelta((rec.fields as Record<string, unknown>) ?? {}, fields);
    // audit (if given) commits in-txn (F4); expectedUpdatedAt (if given) enforces optimistic concurrency (§7.3).
    return this.repo.updateRecord(id, fields, { actor, changed, delta }, audit, { expectedUpdatedAt });
  }
}

export class GetRecordUseCase {
  constructor(private readonly repo: RecordsRepository) {}
  execute(id: string, opts?: { withComputed?: boolean }): Promise<RecordRow | null> { return this.repo.getRecord(id, opts); }
}

export class QueryRecordsUseCase {
  constructor(private readonly repo: RecordsRepository) {}
  execute(q: RecordQuery): Promise<RecordPage> { return this.repo.listRecords(q); }
}

export class PromoteFieldUseCase {
  constructor(private readonly repo: RecordsRepository) {}
  async execute(objectType: string, field: string, pgType: PromotablePgType): Promise<void> {
    // Defense-in-depth: pin the requested pg type to the field's REGISTERED semantic type. The promotion
    // index is global-per-object_type (every tenant's rows of this type ride one partial index), so promoting
    // a text field as `numeric` would force a cast on every tenant's value — the safe-cast wrappers (mig 255)
    // make that fault-tolerant rather than a write-DoS, but a deliberately mistyped promotion is still nonsense
    // (the column would index as all-NULL). Reject it at the boundary when the registered type is knowable.
    const ot = await this.repo.getObjectType(objectType);
    const def = ot?.fields.find((f) => f.key === field);
    if (def) {
      const expected = promotablePgType(def.type);
      if (expected == null) throw new Error(`invalid field "${field}" — type "${def.type}" is not promotable (sortable/filterable)`);
      if (expected !== pgType) throw new Error(`invalid field "${field}" — registered as "${def.type}" (promotes to ${expected}), cannot promote as ${pgType}`);
    }
    return this.repo.promoteField(objectType, field, pgType);
  }
}

export interface RevokeOutcome {
  revoked: boolean;
  reason?: string;
  reverted: string[];
  skipped: string[];
}

// The before→after a record's 'updated' event captured (RECORDS-GOVERNANCE-SPEC.md §2.1) — null if the
// payload predates capture or is malformed.
function readDelta(payload: Record<string, unknown>): Record<string, { from: unknown; to: unknown }> | null {
  const d = payload?.delta;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  return d as Record<string, { from: unknown; to: unknown }>;
}

export class RevokeRecordEventUseCase {
  constructor(private readonly repo: RecordsRepository, private readonly update: UpdateRecordUseCase) {}
  /** Undo one 'updated' event: restore its captured `from` values for keys unchanged since (computeRevert),
   *  then re-use UpdateRecordUseCase so the revert is validated + emits its own 'updated' timeline event.
   *  null = the record/type doesn't match (→ 404); else an outcome (possibly revoked:false + a reason). */
  async execute(objectType: string, recordId: string, eventId: string, actor: string | null = null): Promise<RevokeOutcome | null> {
    const rec = await this.repo.getRecord(recordId);
    if (!rec || rec.objectType !== objectType) return null;
    const ev = await this.repo.getEvent(recordId, eventId);
    if (!ev || ev.kind !== 'updated') return { revoked: false, reason: 'not a revocable edit', reverted: [], skipped: [] };
    const delta = readDelta(ev.payload);
    if (!delta || Object.keys(delta).length === 0) {
      return { revoked: false, reason: 'this edit predates change-tracking, so it can’t be auto-reverted', reverted: [], skipped: [] };
    }
    const { next, reverted, skipped } = computeRevert(rec.fields ?? {}, delta);
    if (reverted.length === 0) {
      return { revoked: false, reason: 'every changed field was edited again since — nothing safe to revert', reverted, skipped };
    }
    await this.update.execute(objectType, recordId, next, actor); // validated write + emits the revert event
    return { revoked: true, reverted, skipped };
  }
}
