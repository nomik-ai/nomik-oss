// 🟡 INFRASTRUCTURE — CLI backfill for the baseline skill catalog (@nomik/skills).
//
// New workspaces are seeded with the baseline skills automatically at create
// (SkillSeeder, wired into CreateWorkspaceUseCase). This script backfills the
// SAME catalog into EXISTING workspaces (and every training probe gets them for
// free, since a probe is a normal workspace create).
//
// Connects with MIGRATION_DATABASE_URL / SUPERUSER_DATABASE_URL — the migration-
// owner role (BYPASSRLS) — so a single cross-workspace pass can insert into every
// workspace.knowledge_item without binding app.current_workspace per row. The
// runtime app role is D50-demoted (NOBYPASSRLS) and would need per-workspace GUC.
//
// Idempotent: insert-if-absent by (workspace_id, type='skill', title) — safe to
// re-run after editing the catalog. Run from the workspaces-api directory:
//
//   MIGRATION_DATABASE_URL=$SUPERUSER_DATABASE_URL pnpm seed:skills
//
// Or just `pnpm seed:skills` if MIGRATION_DATABASE_URL is set in your .env.

import 'dotenv/config';
import { Database, createLogger } from '@nomik/platform';
import { BASELINE_SKILLS } from '@nomik/skills';

const logger = createLogger({ service: 'workspaces-api-seed-skills' });

async function run(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.SUPERUSER_DATABASE_URL || process.env.DATABASE_URL;
  const db = new Database(
    {
      host: process.env.POSTGRES_HOST || 'localhost',
      port: parseInt(process.env.POSTGRES_PORT || '15432', 10),
      database: process.env.POSTGRES_DB || 'agentworkspace_auth',
      user: process.env.POSTGRES_USER || 'agentworkspace',
      password: process.env.POSTGRES_PASSWORD || 'postgres',
      url,
    },
    logger,
  );
  try {
    // Active workspaces only — a soft-archived workspace (status != 'active')
    // doesn't need the catalog and would just bloat the dead rows.
    const ws = await db.query<{ id: string }>(
      `SELECT id FROM workspace.workspaces WHERE status = 'active'`,
    );
    let seeded = 0;
    let skipped = 0;
    for (const row of ws.rows) {
      for (const skill of BASELINE_SKILLS) {
        const res = await db.query<{ id: string }>(
          `INSERT INTO workspace.knowledge_item
             (workspace_id, type, scope, agent_id, title, body, tags, created_by_principal_id,
              skill_version, rules_hash, skill_source)
           SELECT $1, 'skill', 'workspace', NULL, $2, $3, $4::jsonb, NULL, $5, $6, $7
           WHERE NOT EXISTS (
             SELECT 1 FROM workspace.knowledge_item
             WHERE workspace_id = $1 AND type = 'skill' AND title = $2 AND status = 'active'
           )
           RETURNING id`,
          [row.id, skill.title, skill.body, JSON.stringify(skill.tags),
           skill.version, skill.rulesHash, `baseline:v${skill.version}`],
        );
        if (res.rows.length) seeded++;
        else skipped++;
        // Backfill: stamp version/hash onto an already-seeded skill row that predates the
        // versioning columns (skill_version IS NULL). Idempotent — touches null-version rows only.
        await db.query(
          `UPDATE workspace.knowledge_item
             SET skill_version = $3, rules_hash = $4, skill_source = $5
           WHERE workspace_id = $1 AND type = 'skill' AND title = $2
             AND status = 'active' AND skill_version IS NULL`,
          [row.id, skill.title, skill.version, skill.rulesHash, `baseline:v${skill.version}`],
        );
      }
    }
    logger.info('skills.backfilled', {
      workspaces: ws.rows.length,
      perWorkspace: BASELINE_SKILLS.length,
      seeded,
      skipped,
    });
  } finally {
    await db.close();
  }
}

run().catch((err: Error) => {
  logger.error('seed.failed', { err: err.message });
  process.exit(1);
});
