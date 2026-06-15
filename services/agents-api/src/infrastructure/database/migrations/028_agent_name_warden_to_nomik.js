// ORACLE-UNIFICATION Wave 3 (2026-06-03) — operator: "no more warden references".
//
// Backfill agent.agents.name: rename the seeded Oracle's display name from 'Warden' to 'Nomik'
// for every oracle (kind='oracle') row that still carries the seed default. Operators that
// renamed their oracle to something custom (any value != 'Warden') keep their value.
//
// The @-mention syntax in chat changes from @warden to @nomik. Existing references in chat
// history keep the old text; only NEW messages auto-complete to @nomik. The mentions resolver
// still accepts @warden as a back-compat alias for one release (mentions.ts ReservedToken set).

exports.up = async (db) => {
  await db.query(`UPDATE agent.agents SET name = 'Nomik' WHERE name = 'Warden' AND kind = 'oracle'`);
};

exports.down = async (db) => {
  await db.query(`UPDATE agent.agents SET name = 'Warden' WHERE name = 'Nomik' AND kind = 'oracle'`);
};
