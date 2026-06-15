// 🟡 INFRASTRUCTURE — richer recipe preview copy.
//
// Two narrative fields the preview surfaces so a user "really understands" a
// recipe before starting it:
//   proof          — a credible, honest one-liner that makes the pain real
//                    (qualitative — NOT a fabricated statistic).
//   what_youll_see — the lived experience: what lands in your feed / inbox and
//                    what reaches you, so "how it works FOR ME" is concrete.
//
// Both default '' — only the prioritized rewrite set populates them; the rest
// stay blank and the preview simply omits the section.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.recipes
      ADD COLUMN IF NOT EXISTS proof          TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS what_youll_see TEXT NOT NULL DEFAULT '';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.recipes
      DROP COLUMN IF EXISTS proof,
      DROP COLUMN IF EXISTS what_youll_see;
  `);
};
