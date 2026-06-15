// 🟢 DOMAIN LAYER — B1 Records Plane: app-layer field validation (§3.2 layer 1).
//
// The DB trigger (migration 196) is the non-bypassable validation FLOOR. This is layer 1:
// the same JSON Schema (object_type.field_schema, the DEC-8 single source) compiled with
// ajv so a write fails FAST at the API boundary with rich, field-level errors — instead of
// the DB's opaque `record fields fail schema`. The two can never disagree: identical schema.
//
// Cross-field business rules (zod `.refine`) don't round-trip to JSON Schema, so they remain
// app-code only — neither this layer nor the DB enforces them yet (honest limit, §3.2).

import Ajv, { type ValidateFunction } from 'ajv';

// allErrors → every field problem at once; no coercion (records store typed JSON). strict:false
// for plain draft-07. validateFormats:false ON PURPOSE: `format` (email/uri/date-time) is ADVISORY
// — the DB validator (migration 196) ignores it too, so app + DB enforce the exact same surface
// (type/required/enum/range/length) and can never disagree. Format is a hint for the form renderer,
// validated in app code where a real cross-field/business rule belongs, not at the data floor.
const ajv = new Ajv({ allErrors: true, strict: false, coerceTypes: false, validateFormats: false });

const cache = new Map<string, ValidateFunction>();
const MAX_CACHE = 500; // object_types are few + stable; a flat bound is plenty

function compiled(schema: Record<string, unknown>): ValidateFunction {
  const key = JSON.stringify(schema);
  let v = cache.get(key);
  if (!v) {
    v = ajv.compile(schema);
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(key, v);
  }
  return v;
}

export class RecordValidationError extends Error {
  constructor(message: string, readonly fieldErrors: string[]) {
    super(message);
    this.name = 'RecordValidationError';
  }
}

/** Validate `fields` against an object_type's JSON Schema. Throws RecordValidationError with
 *  per-field detail on failure; returns silently on success. */
export function validateRecordFields(schema: Record<string, unknown>, fields: Record<string, unknown>): void {
  const validate = compiled(schema);
  if (validate(fields)) return;
  const errs = (validate.errors ?? []).map((e) => {
    const field = e.instancePath
      ? e.instancePath.replace(/^\//, '').replace(/\//g, '.')
      : (e.params as { missingProperty?: string })?.missingProperty ?? '(root)';
    return `${field} ${e.message ?? 'is invalid'}`.trim();
  });
  throw new RecordValidationError(`field validation failed: ${errs.join('; ')}`, errs);
}
