// 🟢 DOMAIN LAYER — B1 Records Plane: the field-type registry + DEC-8 single source.
//
// RECORDS-PLANE-SPEC §3.1/§3.2 + §16-D8. ONE zod schema per object_type is the single
// source of truth: `fieldsToJsonSchema()` derives the draft-07 JSON Schema that drives
// (a) the DB validation trigger (`object_type.field_schema`, enforced by the pure-SQL
// `workspace.validate_json_schema` in migration 196), (b) the MCP tool params (P0.3),
// and (c) the B2 form renderer. Same generator shape as the house helper at
// `agent-runtime/mcp-agent-server/src/schemas.ts:27-36`.
//
// The rule that defines an allowable field type (§3.1): it must be JSON-Schema-
// representable so it round-trips zod → JSON Schema → DB → MCP → form. That excludes
// `z.date()`/`z.bigint()` — dates are ISO-8601 strings, money is integer minor units.
// `format`/cross-field `.refine()` rules are app-layer only (the DB floor enforces
// type/required/enum/range/length/closed-field-set — the non-bypassable guarantee).

import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { PromotablePgType } from './types';

/** Semantic field type the user picks. Collapses onto a small base-value set (§3.1):
 *  currency/percent/rating/duration are all `number`; email/url/phone are `string`+format. */
export type SemanticFieldType =
  | 'text' | 'long_text' | 'rich_text'
  | 'number' | 'currency' | 'percent' | 'rating' | 'duration'
  | 'checkbox'
  | 'date' | 'datetime'
  | 'email' | 'url' | 'phone'
  | 'single_select' | 'multi_select' | 'file' | 'json'
  | 'relation' | 'rollup' | 'formula'; // §3.2-3.5 — relation surfaces record_link edges; rollup/formula derive computed values; file = an uploaded pointer; json = an arbitrary structured value

/** Identifier-safety contract — object_type keys, field keys and relation kinds all pass
 *  this before any of them can reach SQL text. Matches workspace.promote_record_field's
 *  guard (migration 197) exactly; the repository imports it (one source). */
export const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,40}$/;

/** Allowed operators for a filtered rollup's `where` predicate (§3.3-filter). */
export const ROLLUP_WHERE_OPS: ReadonlySet<string> = new Set(['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte']);

const SEMANTIC_FIELD_TYPES: ReadonlySet<string> = new Set([
  'text', 'long_text', 'rich_text', 'number', 'currency', 'percent', 'rating', 'duration',
  'checkbox', 'date', 'datetime', 'email', 'url', 'phone', 'single_select', 'multi_select', 'file', 'json',
  'relation', 'rollup', 'formula',
]);

/** Boundary guard (§3.1): every FieldDef must be shape-valid BEFORE it reaches the engine —
 *  a malformed def (missing key, unknown type) would otherwise surface as a PG identifier
 *  error deep inside auto-promotion. Messages start "invalid field" so the controller's
 *  VALIDATION_RE maps them to 422, not 500. */
export function assertFieldDefs(fields: readonly FieldDef[]): void {
  const seen = new Set<string>();
  for (const f of fields) {
    const key = (f as { key?: unknown } | null)?.key;
    if (typeof key !== 'string' || !FIELD_KEY_RE.test(key)) {
      throw new Error(`invalid field key ${JSON.stringify(key ?? null)} — keys are snake_case, ^[a-z][a-z0-9_]{0,40}$`);
    }
    if (!SEMANTIC_FIELD_TYPES.has(f.type)) throw new Error(`invalid field type "${String(f.type)}" on "${key}"`);
    if ((f.type === 'single_select' || f.type === 'multi_select') && (!f.options || f.options.length === 0)) {
      throw new Error(`invalid field "${key}" — ${f.type} requires non-empty options`);
    }
    if (f.type === 'relation' && (!f.relation || !FIELD_KEY_RE.test(f.relation.kind ?? '') || !FIELD_KEY_RE.test(f.relation.targetType ?? ''))) {
      throw new Error(`invalid field "${key}" — relation requires { kind, targetType } (snake_case)`);
    }
    if (f.type === 'rollup' && (!f.rollup || !FIELD_KEY_RE.test(f.rollup.via ?? '') || !FIELD_KEY_RE.test(f.rollup.field ?? ''))) {
      throw new Error(`invalid field "${key}" — rollup requires { via, field } (snake_case)`);
    }
    if (f.type === 'rollup' && f.rollup?.where && (!FIELD_KEY_RE.test(f.rollup.where.field ?? '') || !ROLLUP_WHERE_OPS.has(f.rollup.where.op))) {
      throw new Error(`invalid field "${key}" — rollup where requires { field (snake_case), op ∈ ${[...ROLLUP_WHERE_OPS].join('|')}, value }`);
    }
    if (f.type === 'formula' && (!f.formula || typeof f.formula.expr !== 'string' || !f.formula.expr.trim())) {
      throw new Error(`invalid field "${key}" — formula requires a non-empty expression`);
    }
    if (seen.has(key)) throw new Error(`invalid field "${key}" — duplicate key`);
    seen.add(key);
  }
}

export interface FieldDef {
  key: string;
  type: SemanticFieldType;
  label?: string;
  required?: boolean;
  /** single_select / multi_select enum members (required for those types). */
  options?: readonly string[];
  /** text / long_text upper bound. */
  maxLength?: number;
  /** number-family bounds (minor units for currency, seconds for duration, etc.). */
  minimum?: number;
  maximum?: number;
  /** D7: marking a field sortable/filterable makes the engine promote it to a STORED
   *  generated column + composite index (DefineObjectTypeUseCase auto-promotes on define). */
  sortable?: boolean;
  filterable?: boolean;
  /** relation (§3.2): surfaces record_link edges as a field — value = the linked records. NOT stored in
   *  `fields`; derived from record_link on read. `kind` = relation_kind; `direction` = which end this is. */
  relation?: { kind: string; targetType: string; direction?: 'out' | 'in' };
  /** rollup (§3.3): derive a value through a `via` relation field on THIS type. `fn` aggregates the target
   *  `field` over the linked records (count/sum/avg/min/max); omit `fn` to LOOK UP the first linked value.
   *  `where` (optional, §3.3-filter) aggregates only the linked records matching a predicate on one of
   *  their stored fields — Notion/Airtable-grade filtered rollups (e.g. sum amount WHERE stage ∉ {won,lost}
   *  = the OPEN pipeline). eq/neq/in/not_in compare as text; gt/gte/lt/lte cast to numeric. */
  rollup?: {
    via: string; field: string; fn?: 'count' | 'sum' | 'avg' | 'min' | 'max';
    where?: { field: string; op: 'eq' | 'neq' | 'in' | 'not_in' | 'gt' | 'gte' | 'lt' | 'lte'; value: string | number | ReadonlyArray<string | number> };
  };
  /** formula (§3.4): a sandboxed JSONata expression over this record's field + computed values, evaluated
   *  on read (never stored). e.g. `stage = "won" ? amount : 0` or `lifetime_value * 1.1`. */
  formula?: { expr: string };
  /** Render hint for a COMPUTED value (rollup/formula): the SemanticFieldType to FORMAT the result as —
   *  e.g. a currency rollup or a stage-weighted forecast formula → 'currency' (else a cents value renders
   *  as a raw integer). Display-only metadata: it lives in `object_type.fields`, never touches validation
   *  or the stored schema. Ignored for non-computed fields. */
  display?: SemanticFieldType;
}

/** The pinned pg type a semantic field promotes to (§5.1), or null when it can't be indexed.
 *  multi_select promotes to 'jsonb' (§3.8): a per-type partial GIN index — FILTER-only
 *  (has/has_any/has_all), never sortable; the query layer rejects it as a sort key. */
export function promotablePgType(type: SemanticFieldType): PromotablePgType | null {
  switch (type) {
    case 'text': case 'long_text': case 'email': case 'url': case 'phone': case 'single_select':
      return 'text';
    case 'number': case 'currency': case 'percent': case 'rating': case 'duration':
      return 'numeric';
    case 'checkbox':
      return 'boolean';
    case 'date':
      return 'date';
    case 'datetime':
      return 'timestamptz';
    case 'multi_select':
      return 'jsonb';   // §3.8 — GIN containment, filter-only
    case 'rich_text': // long-form page body — not a sort/filter key
    case 'file':      // an uploaded-file pointer object — not a sort/filter key
    case 'json':      // an arbitrary structured value — not a sort/filter key
    case 'relation': // edges live in record_link, not a scalar column
    case 'rollup':   // computed on read (materialization is a later slice)
    case 'formula':  // computed on read (sandboxed JSONata)
      return null;
  }
}

function asEnum(options: readonly string[] | undefined, key: string): [string, ...string[]] {
  if (!options || options.length === 0) {
    throw new Error(`field "${key}": single_select/multi_select requires non-empty options`);
  }
  return options as unknown as [string, ...string[]];
}

/** Map one semantic field to its base zod type (§3.1). */
function baseZod(f: FieldDef): z.ZodTypeAny {
  switch (f.type) {
    case 'text':
    case 'long_text':
    case 'rich_text': {                     // markdown page body — stored as a string
      const s = z.string();
      return f.maxLength != null ? s.max(f.maxLength) : s;
    }
    case 'number': {
      let s = z.number();
      if (f.minimum != null) s = s.min(f.minimum);
      if (f.maximum != null) s = s.max(f.maximum);
      return s;
    }
    case 'currency':                       // integer MINOR units — never a float
      return z.number().int();
    case 'percent':
      return z.number().min(0).max(f.maximum ?? 100);
    case 'rating':
      return z.number().int().min(0).max(f.maximum ?? 5);
    case 'duration':                       // seconds
      return z.number().int().min(0);
    case 'checkbox':
      return z.boolean();
    case 'date':                           // ISO-8601 calendar date
      return z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    case 'datetime':
      return z.string().datetime();
    case 'email':
      return z.string().email();
    case 'url':
      return z.string().url();
    case 'phone':                          // no universal format — loose, app-layer refines
      return z.string().min(1);
    case 'single_select':
      return z.enum(asEnum(f.options, f.key));
    case 'multi_select':
      return z.array(z.enum(asEnum(f.options, f.key)));
    case 'file':                            // §3.5 — an uploaded-file pointer stored in `fields` (bytes live in the workspace file store, not here)
      return z.object({ filename: z.string(), path: z.string(), size: z.number().optional(), mime: z.string().optional() });
    case 'json':                            // an arbitrary structured value (object/array/scalar/null) — stored as-is, shape-free
      return z.unknown();
    case 'relation':
    case 'rollup':
    case 'formula':
      // Excluded from the stored-`fields` schema (buildObjectZodSchema skips them) → never reached; this
      // case only satisfies switch exhaustiveness over SemanticFieldType.
      throw new Error(`field "${f.key}": ${f.type} is a computed/edge field, not stored in fields`);
  }
}

/** Build the closed zod object schema for an object_type's fields. Closed
 *  (additionalProperties:false in the JSON Schema) so the DB floor also enforces the
 *  registered field allowlist (§7.2 defense-in-depth) — an agent can't stuff arbitrary
 *  keys into `fields`. */
export function buildObjectZodSchema(fields: readonly FieldDef[]): z.ZodObject<z.ZodRawShape> {
  const shape: z.ZodRawShape = {};
  for (const f of fields) {
    if (f.type === 'relation' || f.type === 'rollup' || f.type === 'formula') continue; // edge/computed — not keys in `fields`
    const base = baseZod(f);
    shape[f.key] = f.required ? base : base.optional();
  }
  return z.object(shape);
}

/** DEC-8: one zod schema → the SAME inline-ref-free draft-07 JSON Schema that feeds the
 *  DB validation trigger, the MCP tool params, and the form renderer. */
export function fieldsToJsonSchema(fields: readonly FieldDef[]): Record<string, unknown> {
  const out = (zodToJsonSchema as unknown as (s: unknown, opts: unknown) => Record<string, unknown>)(
    buildObjectZodSchema(fields), { target: 'jsonSchema7', $refStrategy: 'none' },
  );
  delete out['$schema'];
  delete out['definitions'];
  return out;
}

// ── Seed system object_types ────────────────────────────────────────────────────
// B3 fleshes the §3 domain catalog out; P0.1 ships one canonical example so the
// engine + DEC-8 generator are exercised end-to-end.

export interface SystemObjectType {
  key: string;
  label: string;
  fields: readonly FieldDef[];
}

/** The field that identifies a record to a human — the "title" the list path always projects so EVERY
 *  type/view shows what a row IS, independent of which fields are promoted for sort/filter. Heuristic
 *  (kept in lockstep with the FE `recordViews.pickTitleField`, same as the FIELD_KEY_RE duplication):
 *  a `name`/`title`-keyed text field → else the first text field → else the first promoted field →
 *  else the first field. null only when the type declares no fields. */
export function pickTitleFieldKey(fields: readonly FieldDef[]): string | null {
  const isText = (f: FieldDef): boolean => f.type === 'text' || f.type === 'long_text';
  const f =
    fields.find((x) => isText(x) && /^(name|title)$/.test(x.key)) ??
    fields.find(isText) ??
    fields.find((x) => x.sortable || x.filterable) ??
    fields[0];
  return f?.key ?? null;
}

// The CRM is the SHOWCASE that the records engine's power fields (relation/rollup/formula) are USED,
// not merely available: a deal RELATES to its contact (an edge, not a copied name), a contact ROLLS UP
// its deals (live pipeline value + count, never hand-summed), and a deal computes its FORMULA forecast
// (stage-weighted). The single `deal_contact` edge (deal=from → contact=to) serves all three: the deal's
// forward relation, the contact's reverse relation, and the contact's rollups over it.
export const DEAL_CONTACT_REL = 'deal_contact';

export const CONTACT: SystemObjectType = {
  key: 'contact',
  label: 'Contact',
  fields: [
    // name + email are the contact's identity — promoted so the list/table can sort by name and filter by
    // email (a Gmail import lands name+email, so an un-promoted pair left every row blank; §5.1 hot fields).
    // Labels are carried so module-install/seed provisions a column-labelled type (the FE falls back to the
    // raw key otherwise); the FE crmView.CONTACT_FIELDS mirrors this set.
    { key: 'name', type: 'text', label: 'Name', required: true, maxLength: 200, sortable: true },
    { key: 'email', type: 'email', label: 'Email', filterable: true },
    { key: 'phone', type: 'phone', label: 'Phone' },
    { key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro', 'enterprise'], filterable: true },
    { key: 'lifetime_value', type: 'currency', label: 'Lifetime value', sortable: true }, // minor units
    // D-LOC-4 — the record's own ISO-4217 currency (the money fields above render in it; filterable so it
    // rides into the list projection where rowCurrency reads it). Unset → SYSTEM_DEFAULT_CURRENCY on display.
    { key: 'currency', type: 'text', label: 'Currency', maxLength: 3, filterable: true },
    // §3.2/§3.3 — the deals on this contact (reverse of deal.contact) + live rollups over them. Computed
    // on read from record_link; never stored, never hand-summed (the dealView.pipelineValueUsd JS sum was
    // the symptom this replaces). `deal_count`'s fn:'count' ignores the field; 'amount' satisfies the type.
    { key: 'deals', type: 'relation', label: 'Deals', relation: { kind: DEAL_CONTACT_REL, targetType: 'deal', direction: 'in' } },
    // Pipeline = OPEN deals only (exclude won/lost) — a FILTERED rollup, not a sum-of-everything that
    // overclaims the label. deal_count stays unfiltered (total deals on the relationship).
    { key: 'pipeline_value', type: 'rollup', label: 'Pipeline value', rollup: { via: 'deals', field: 'amount', fn: 'sum', where: { field: 'stage', op: 'not_in', value: ['won', 'lost'] } }, display: 'currency' },
    { key: 'deal_count', type: 'rollup', label: 'Deals', rollup: { via: 'deals', field: 'amount', fn: 'count' }, display: 'number' },
    // §3.6 — a markdown relationship-notes body (the Notion "every record has a body" feel).
    { key: 'notes', type: 'rich_text', label: 'Notes' },
  ],
};

// The CRM pipeline object (SMB-SUITE-SPEC §4 "board (deals)"). `stage` is a filterable single_select →
// it auto-promotes to a STORED generated column, which is exactly what the records-plane kanban board
// groups its lanes by (recordViews.pickGroupField), so a `deal` type lights a pipeline with no bespoke
// board code. `amount` is integer minor units (currency); `close_date` is sortable for forecasting.
export const DEAL: SystemObjectType = {
  key: 'deal',
  label: 'Deal',
  fields: [
    { key: 'title', type: 'text', label: 'Title', required: true, maxLength: 200, sortable: true }, // the deal's identity column
    { key: 'stage', type: 'single_select', label: 'Stage', options: ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'], filterable: true },
    { key: 'amount', type: 'currency', label: 'Amount', sortable: true },   // minor units
    // D-LOC-4 — the deal's own ISO-4217 currency (amount + weighted_amount render in it). Filterable so a
    // pipeline can hold EUR and USD deals side by side and filter by currency. Unset → SYSTEM_DEFAULT (USD).
    { key: 'currency', type: 'text', label: 'Currency', maxLength: 3, filterable: true },
    { key: 'company', type: 'text', label: 'Company', maxLength: 200 },
    // §3.8 — labels are MULTI_SELECT, filterable → a per-type partial GIN index; the FilterBuilder offers
    // has / has any of / has all of (@> / ?| / ?&). The only thing activating that whole engine feature.
    { key: 'tags', type: 'multi_select', label: 'Tags', options: ['enterprise', 'smb', 'inbound', 'outbound', 'renewal', 'expansion', 'at_risk', 'champion'], filterable: true },
    // §3.2 — the contact is a RELATION (an edge to the contact record), not a denormalized name string.
    { key: 'contact', type: 'relation', label: 'Contact', relation: { kind: DEAL_CONTACT_REL, targetType: 'contact', direction: 'out' } },
    { key: 'close_date', type: 'date', label: 'Close date', sortable: true },
    // §3.4 — stage-weighted forecast (sandboxed JSONata over this record's fields). 'won' = full amount,
    // 'lost' = 0, the open stages = their close-probability share. The product's one-line sales forecast.
    { key: 'weighted_amount', type: 'formula', label: 'Weighted forecast', display: 'currency', formula: {
      expr: 'stage = "won" ? amount : stage = "lost" ? 0 : stage = "negotiation" ? amount * 0.6 : stage = "proposal" ? amount * 0.4 : stage = "qualified" ? amount * 0.2 : amount * 0.1',
    } },
    // §3.6 — a markdown deal-notes body (call notes, next steps), rendered via the shared MarkdownPreview.
    { key: 'notes', type: 'rich_text', label: 'Notes' },
  ],
};

export const SYSTEM_OBJECT_TYPES: readonly SystemObjectType[] = [CONTACT];

/** The object_types the CRM suite module provisions on install (SMB-SUITE-SPEC §3.3): a customer list
 *  (contact) + the sales pipeline (deal). Seeded idempotently by SuiteController.installModule. */
export const CRM_SYSTEM_OBJECT_TYPES: readonly SystemObjectType[] = [CONTACT, DEAL];

// ── F2 Context graph — the resolved-graph entity catalog (CONTEXT-GENESIS §2.2) ──
// The nodes of the bi-temporal context graph: person · organization · saas_tool · invoice ·
// commitment. SCALAR attributes only (relations — person→org, invoice→counterparty — are
// bi-temporal edges in the context graph's edge store, never fields). Un-promoted by design: F2 only
// needs them REGISTERED (the schema floor); a downstream slice promotes a field when it adds a
// query that sorts/filters on it (avoids reserving global generated columns prematurely, §5.1).

export const PERSON: SystemObjectType = {
  key: 'person',
  label: 'Person',
  fields: [
    { key: 'name', type: 'text', required: true, maxLength: 200 },
    { key: 'primary_email', type: 'email' },
    { key: 'role', type: 'text', maxLength: 200 },
    { key: 'reply_rate', type: 'percent' },     // 0..100 — how often the owner replies (a real relationship)
    { key: 'is_client', type: 'checkbox' },
  ],
};

export const ORGANIZATION: SystemObjectType = {
  key: 'organization',
  label: 'Organization',
  fields: [
    { key: 'name', type: 'text', required: true, maxLength: 200 },
    { key: 'domain', type: 'text', maxLength: 253 },
    { key: 'org_type', type: 'single_select', options: ['client', 'vendor', 'partner', 'other'] },
    { key: 'balance_owed', type: 'currency' },   // minor units; +ve = owed to you
    // D-LOC-4 — currency for balance_owed. Un-promoted, matching this context type's convention (§322);
    // the detail drawer reads it via rowCurrency. Unset → SYSTEM_DEFAULT_CURRENCY (USD) on display.
    { key: 'currency', type: 'text', maxLength: 3 },
  ],
};

export const SAAS_TOOL: SystemObjectType = {
  key: 'saas_tool',
  label: 'SaaS Tool',
  fields: [
    { key: 'vendor', type: 'text', required: true, maxLength: 200 },
    { key: 'domain', type: 'text', maxLength: 253 },
    { key: 'connector_kind', type: 'text', maxLength: 80 },
    { key: 'state', type: 'single_select', options: ['active', 'dormant'] },
    { key: 'monthly_spend', type: 'currency' },  // minor units
    // D-LOC-4 — currency for monthly_spend. Un-promoted (context-type convention, §322). Unset → USD.
    { key: 'currency', type: 'text', maxLength: 3 },
    { key: 'last_receipt_at', type: 'datetime' },
  ],
};

// NOTE: the context `invoice` object_type was RETIRED (INVOICING-ENGINE-SPEC §15.1). It was a phantom —
// declared + seeded here, but never written (the sweep records `document` rows + graph edges, never an
// `invoice` record). The native invoicing engine (modules/invoicing) now OWNS `invoice` as a MANAGED
// type and would collide with a generic redefine, so the seed must not register an unmanaged one. If
// inbound/AP (vendor bills) is built later, it takes a distinct key (`bill`), not `invoice`.

export const COMMITMENT: SystemObjectType = {
  key: 'commitment',
  label: 'Commitment',
  fields: [
    { key: 'what', type: 'text', required: true, maxLength: 500 },
    { key: 'with_whom', type: 'text', maxLength: 200 },
    { key: 'due_at', type: 'date' },
    { key: 'kind', type: 'single_select', options: ['deliverable', 'appt', 'promise'] },
    { key: 'source', type: 'single_select', options: ['email', 'calendar'] },
  ],
};

// P3/G — an attachment promoted to a first-class artifact: an invoice/contract/statement parsed from the
// few distilled threads. SCALAR fields only; the extracted facts (amounts/dates/refs) live in the JSONB
// fields doc (un-promoted, like the rest). Bytes/full-text are NEVER stored (§7.2) — only filename, kind,
// the extracted facts, and a pointer (message_id/attachment_id) back to the source.
export const DOCUMENT: SystemObjectType = {
  key: 'document',
  label: 'Document',
  fields: [
    { key: 'filename', type: 'text', required: true, maxLength: 400 },
    { key: 'kind', type: 'single_select', options: ['invoice', 'contract', 'quote', 'statement', 'receipt', 'report', 'id', 'image', 'sheet', 'other'] },
    { key: 'mime_type', type: 'text', maxLength: 120 },
    { key: 'sensitivity', type: 'single_select', options: ['normal', 'financial', 'personal', 'sensitive'] },
    { key: 'message_id', type: 'text', maxLength: 200 },
  ],
};

/** The system ObjectTypes the Context graph resolves into (seeded per workspace by the sweep). */
export const CONTEXT_SYSTEM_OBJECT_TYPES: readonly SystemObjectType[] = [PERSON, ORGANIZATION, SAAS_TOOL, COMMITMENT, DOCUMENT];

// ── System-type field canonicalization (drift guard) ────────────────────────────
// Code is the single source of truth for a SYSTEM type's presentation + promotion metadata (each field's
// `label` + `sortable`/`filterable`). The per-workspace `object_type.fields` row persists these too, so it
// can DRIFT from the definitions above — a field promoted by a migration (or pre-dating a flag) but left
// un-flagged in an old stored row made the FE drop its table column / render a raw-key header. The overlay
// below re-pins the canonical metadata on read so that class of bug can never recur (no heal migration).
const CANONICAL_FIELD_META: ReadonlyMap<string, ReadonlyMap<string, Pick<FieldDef, 'label' | 'sortable' | 'filterable'>>> = (() => {
  const m = new Map<string, Map<string, Pick<FieldDef, 'label' | 'sortable' | 'filterable'>>>();
  for (const t of [...SYSTEM_OBJECT_TYPES, ...CRM_SYSTEM_OBJECT_TYPES, ...CONTEXT_SYSTEM_OBJECT_TYPES]) {
    const fm = m.get(t.key) ?? new Map();
    for (const f of t.fields) fm.set(f.key, { label: f.label, sortable: f.sortable, filterable: f.filterable });
    m.set(t.key, fm);
  }
  return m;
})();

/** Overlay the code-canonical `label` + `sortable`/`filterable` onto a SYSTEM type's stored fields (matched
 *  by key) so the FE's columns/headers can never drift from the definitions in this file. ONLY presentation
 *  + promotion metadata is overlaid — `type`/`options`/`required`/`maxLength` stay as stored (they're
 *  governed by `field_schema`, which the DB validation trigger enforces, so this can't change validation).
 *  User-added fields (no canonical match) and custom (non-system) types pass through untouched. */
export function overlayCanonicalSystemFields(key: string, system: boolean, fields: readonly FieldDef[]): FieldDef[] {
  if (!system) return [...fields];
  const meta = CANONICAL_FIELD_META.get(key);
  if (!meta) return [...fields];
  return fields.map((f) => {
    const c = meta.get(f.key);
    return c ? { ...f, label: c.label ?? f.label, sortable: c.sortable, filterable: c.filterable } : f;
  });
}
