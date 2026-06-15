// 🟡 INFRASTRUCTURE LAYER — Default human display name to the email local-part.
//
// Product ask: a human without a chosen display name should read as the local-part of their email
// (gabriel@iner.io → "gabriel"), not their full email or a raw UUID. The runtime labels chat
// senders + DM peers from identity.principals.display_name (and the JWT, sourced from
// auth.users.display_name), so both need the default.
//
// Only fills the AUTO-DEFAULT case — display_name IS NULL, empty, or still equal to the full email
// (the historical seed default). A name the user actually chose (anything else) is never touched.
// Idempotent: re-running changes nothing once values are normalized.

exports.up = async function (pool) {
  await pool.query(`
    UPDATE auth.users
    SET display_name = split_part(email, '@', 1)
    WHERE email LIKE '%@%'
      AND (display_name IS NULL OR btrim(display_name) = '' OR display_name = email);

    UPDATE identity.principals p
    SET display_name = COALESCE(NULLIF(btrim(u.display_name), ''), split_part(u.email, '@', 1))
    FROM auth.users u
    WHERE p.type = 'human'
      AND p.user_id = u.id
      AND u.email LIKE '%@%'
      AND (p.display_name IS NULL OR btrim(p.display_name) = '' OR p.display_name = u.email);
  `);
};

exports.down = async function () {
  // Non-reversible: the prior values were the auto-default (full email / NULL) and carry no
  // information worth restoring. No-op.
};
