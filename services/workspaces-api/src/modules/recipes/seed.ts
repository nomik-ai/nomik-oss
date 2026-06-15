// 🟡 INFRASTRUCTURE — system-recipe seeder.
//
// Seeds the recipe catalog as workspace.recipes rows with workspace_id=NULL
// (system rows, visible to every workspace via the SELECT-policy carve-out in
// migration 171). Source data is docs/business/nomik-1000-use-cases.csv,
// pre-parsed into ./recipes-data.json (raw prose fields + normalized
// setup/autonomy). Each row's free-text tools are resolved here, at seed time,
// into connector_kinds / capabilities / unresolved_tools via the connector
// taxonomy (toolResolver.ts).
//
// Idempotent — ON CONFLICT DO UPDATE refreshes every field, and a trailing
// prune removes any system row whose slug we no longer seed. Runs out-of-process
// under the migration/superuser role (the runtime app role is D50-demoted and
// the RLS policy blocks NULL-workspace writes) — see seed-recipes.ts.
//
// NOTE: this file imports the ~900KB recipes-data.json. It is INTENTIONALLY not
// re-exported from index.ts so the server process never loads it — only the
// seed-recipes.ts CLI does.

import type { Database } from '@nomik/platform';
import { RecipeSeedSchema, type RecipeSeed } from './types';
import { resolveTools } from './toolResolver';
import recipesData from './recipes-data.json';

const SENTINEL = '00000000-0000-0000-0000-000000000000';

export async function seedSystemRecipes(db: Database): Promise<{ inserted: number; updated: number; total: number }> {
  const seeds: RecipeSeed[] = RecipeSeedSchema.array().parse(recipesData);
  let inserted = 0;
  let updated = 0;

  for (const r of seeds) {
    const { connectorKinds, capabilities, unresolvedTools } = resolveTools(r.toolsRaw);
    const result = await db.query<{ inserted: boolean }>(
      `
        INSERT INTO workspace.recipes
          (workspace_id, ordinal, slug, name, category, paid_hook, flow, who_for, pain,
           agents_do, value, tools_raw, setup, autonomy, connector_kinds, capabilities, unresolved_tools,
           proof, what_youll_see, template_id)
        VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                $14::text[], $15::text[], $16::text[], $17, $18, $19)
        ON CONFLICT ((COALESCE(workspace_id, '${SENTINEL}'::uuid)), slug)
        DO UPDATE SET
          ordinal          = EXCLUDED.ordinal,
          name             = EXCLUDED.name,
          category         = EXCLUDED.category,
          paid_hook        = EXCLUDED.paid_hook,
          flow             = EXCLUDED.flow,
          who_for          = EXCLUDED.who_for,
          pain             = EXCLUDED.pain,
          agents_do        = EXCLUDED.agents_do,
          value            = EXCLUDED.value,
          tools_raw        = EXCLUDED.tools_raw,
          setup            = EXCLUDED.setup,
          autonomy         = EXCLUDED.autonomy,
          connector_kinds  = EXCLUDED.connector_kinds,
          capabilities     = EXCLUDED.capabilities,
          unresolved_tools = EXCLUDED.unresolved_tools,
          proof            = EXCLUDED.proof,
          what_youll_see   = EXCLUDED.what_youll_see,
          template_id      = EXCLUDED.template_id
        RETURNING (xmax = 0) AS inserted
      `,
      [
        r.ordinal, r.slug, r.name, r.category, r.paidHook, r.flow, r.whoFor, r.pain,
        r.agentsDo, r.value, r.toolsRaw, r.setup, r.autonomy,
        connectorKinds, capabilities, unresolvedTools,
        r.proof, r.whatYoullSee, r.templateId ?? null,
      ],
    );
    if (result.rows[0]?.inserted) inserted++;
    else updated++;
  }

  // Prune system rows whose slug we no longer seed (so trimming the catalog
  // doesn't leave ghosts). Workspace-local rows are never touched.
  const slugs = seeds.map((s) => s.slug);
  await db.query(
    `DELETE FROM workspace.recipes WHERE workspace_id IS NULL AND slug <> ALL($1::text[])`,
    [slugs],
  );

  return { inserted, updated, total: seeds.length };
}
