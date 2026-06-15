// ORACLE-UNIFICATION Wave 3 (2026-06-03) — operator: "no more warden references".
//
// Backfill agent.agents.role: every row with role='warden' becomes role='oracle'. This is the
// schema-canonical value going forward; the kind column already carries 'oracle' since mig 020,
// so role and kind now agree.
//
// Also drops the legacy partial UNIQUE INDEX uniq_agents_warden_per_workspace if it survived from
// mig 006 (mig 020 created the canonical uniq_agents_oracle_per_workspace on kind='oracle', but a
// stale role-keyed index may still exist on older instances).
//
// The agent.name='Warden' → 'Nomik' display rename is in mig 028 (separate migration so the
// display change can be rolled back independently of the role-value rename).

exports.up = async (db) => {
  await db.query(`UPDATE agent.agents SET role = 'oracle' WHERE role = 'warden'`);
  await db.query(`DROP INDEX IF EXISTS agent.uniq_agents_warden_per_workspace`);
};

exports.down = async (db) => {
  await db.query(`UPDATE agent.agents SET role = 'warden' WHERE role = 'oracle' AND kind = 'oracle'`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_agents_warden_per_workspace
      ON agent.agents (workspace_id) WHERE role = 'warden'
  `);
};
