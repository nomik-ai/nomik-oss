// Minimal JSON Schema 7 type surface the auto-form renderer needs. Not a
// full spec — covers the subset zod-to-json-schema produces from the
// connector action schemas we ship (objects, primitives, enums, arrays).
// If a producer emits something we don't model (oneOf, allOf with complex
// composition, etc.) the renderer falls back to a raw-JSON textarea so
// nothing crashes.

export type JsonSchema7Type = JsonSchema7ObjectType | JsonSchema7PrimitiveType | JsonSchema7ArrayType | JsonSchema7UnknownType

export interface JsonSchema7Base {
  description?: string
  default?: unknown
  title?: string
}

export interface JsonSchema7ObjectType extends JsonSchema7Base {
  type: 'object'
  properties?: Record<string, JsonSchema7Type>
  required?: string[]
  additionalProperties?: boolean | JsonSchema7Type
}

export interface JsonSchema7PrimitiveType extends JsonSchema7Base {
  type: 'string' | 'number' | 'integer' | 'boolean'
  enum?: Array<string | number | boolean>
  format?: string
  minLength?: number
  maxLength?: number
  pattern?: string
  minimum?: number
  maximum?: number
}

export interface JsonSchema7ArrayType extends JsonSchema7Base {
  type: 'array'
  items?: JsonSchema7Type
  minItems?: number
  maxItems?: number
}

export interface JsonSchema7UnknownType extends JsonSchema7Base {
  type?: undefined
  // oneOf, anyOf, allOf, $ref, etc. — modelled loosely; renderer falls
  // back to a JSON textarea for any of these.
  oneOf?: JsonSchema7Type[]
  anyOf?: JsonSchema7Type[]
  allOf?: JsonSchema7Type[]
}

export function isObjectSchema(s: JsonSchema7Type | undefined): s is JsonSchema7ObjectType {
  return !!s && (s as JsonSchema7ObjectType).type === 'object'
}

export function isPrimitiveSchema(s: JsonSchema7Type | undefined): s is JsonSchema7PrimitiveType {
  if (!s || !(s as JsonSchema7PrimitiveType).type) return false
  const t = (s as JsonSchema7PrimitiveType).type
  return t === 'string' || t === 'number' || t === 'integer' || t === 'boolean'
}

export function isArraySchema(s: JsonSchema7Type | undefined): s is JsonSchema7ArrayType {
  return !!s && (s as JsonSchema7ArrayType).type === 'array'
}
