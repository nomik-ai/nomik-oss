// 242 — COMPANY ENRICHMENT (track D): extend the per-domain typed-verdict cache (mig 238) with an
// `enrichment` JSONB — { legalName, industry, country, functionInLife }. Typed-once-per-domain + cached
// (like the type verdict), so "who is this org, and what are they TO me" (your bank · your lawyer · the
// tax authority) is reused across all of a domain's mail. Additive column; no new table.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.context_domain_type
      ADD COLUMN IF NOT EXISTS enrichment JSONB;
  `);
};

exports.down = async function (pool) {
  return pool.query(`ALTER TABLE workspace.context_domain_type DROP COLUMN IF EXISTS enrichment;`);
};
