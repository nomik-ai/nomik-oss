// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): the LAZY-ORG tipping-point (IMPLEMENTATION-PLAN §110 + B's
// `OrgTippingPointPrompt`). Every non-personal workspace auto-mints a SOLO-ORG (named after the workspace)
// via workspace.ensure_solo_org (mig 212) — pure rollup machinery, one per workspace. Surfacing all of
// them in the org-home is noise: a solo user with 3 workspaces would see 3 "organizations".
//
// `promoted_at` splits the two states cleanly:
//   • LAZY   (promoted_at IS NULL)     — an implicit solo-org. Hidden from the org-home; the workspace is
//                                        "just a workspace". This is what ensure_solo_org's INSERT yields
//                                        (it doesn't set promoted_at → NULL).
//   • ACTIVE (promoted_at IS NOT NULL) — a real org the user manages: either explicitly created
//                                        (repo.create stamps now()) or PROMOTED from a solo-org
//                                        (POST /v1/organizations/:id/promote).
//
// `org_id` stays METADATA ONLY (§176) — promoted_at is a presentation/lifecycle flag, NEVER an RLS or
// NATS predicate. Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE identity.organization ADD COLUMN IF NOT EXISTS promoted_at TIMESTAMPTZ NULL;

    -- Backfill: every org that existed BEFORE the lazy/active split was already visible in the org-home,
    -- so treat them all as already promoted (active) — no surprise disappearances. The lazy/hidden
    -- behavior applies only to solo-orgs minted AFTER this migration (ensure_solo_org leaves it NULL).
    UPDATE identity.organization SET promoted_at = created_at WHERE promoted_at IS NULL;
  `);
};

exports.down = async function (pool) {
  return pool.query(`ALTER TABLE identity.organization DROP COLUMN IF EXISTS promoted_at;`);
};
