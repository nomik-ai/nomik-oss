// 🟡 INFRASTRUCTURE — link a recipe to a runnable workflow template.
//
// The recipes gallery currently kicks off a recipe by DM-ing Nomik a brief.
// `template_id` lets a recipe ALSO point at a built-in workflow template
// (agent-runtime/templates/workflows/*.json, e.g. 'wf_stripe_dunning_recovery')
// so the gallery's "Start" can instantiate a real, runnable workflow in one
// click instead of relying on Nomik to synthesize one. NULL = no template
// (the Nomik-brief path stays the default for the long tail of recipes).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.recipes ADD COLUMN IF NOT EXISTS template_id TEXT;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.recipes DROP COLUMN IF EXISTS template_id;
  `);
};
