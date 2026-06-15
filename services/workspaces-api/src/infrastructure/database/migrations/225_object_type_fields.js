// 🟡 INFRASTRUCTURE LAYER — B1 Records Plane: persist the SEMANTIC field definitions on object_type.
//
// object_type stored only `field_schema` — the DERIVED draft-07 JSON Schema (the DB validation floor).
// That projection is LOSSY for presentation: currency/percent/rating/duration all collapse to `number`,
// email/url/phone/single_select to `string`, and the sortable/filterable (promoted) flags vanish entirely.
// A generic, type-driven UI (the B2 records browser / view registry) needs the ORIGINAL FieldDef[] to
// render typed cells (currency formatting, select badges, right-aligned numbers) and to know which columns
// the list path carries. We persist the source-of-truth `fields` array alongside the derived schema.
//
// Additive + reversible. Existing rows default to '[]' and repopulate on their next define (the upsert
// in defineObjectType now writes `fields`). The column inherits object_type's existing RLS + app grants.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.object_type
      ADD COLUMN IF NOT EXISTS fields JSONB NOT NULL DEFAULT '[]'::jsonb;
  `);
};

exports.down = async function (pool) {
  return pool.query(`ALTER TABLE workspace.object_type DROP COLUMN IF EXISTS fields;`);
};
