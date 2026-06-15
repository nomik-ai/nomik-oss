// 🟡 INFRASTRUCTURE — single-use action tokens for resolve-from-notification.
// NOTIFICATION-ENGINE.md §4 (actionable notifications).
//
// When the DeliveryDispatcher pushes an approval-class notification, it mints a
// high-entropy token, stores its SHA-256 here bound to (workspace, user, approval,
// allowed actions), and embeds the raw token in the push payload. The service
// worker can then POST it back to /v1/notifications/act to Approve/Deny straight
// from the notification — no app open. Possession of the token + an authenticated
// session that matches user_id is the authorization; the row is consumed (used_at)
// on first use so a token is good for exactly one action.
//
// Intentionally NOT row-level-secured: the lookup is a GLOBAL by-token-hash read
// (the /act caller doesn't yet know the workspace — the grant tells it), exactly
// like auth.users password-reset tokens. The unguessable token IS the capability;
// the user_id match is the second factor. expires_at bounds the blast radius.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.notification_action_grant (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id    UUID NOT NULL,
      user_id         UUID NOT NULL,
      notification_id UUID,
      token_hash      TEXT NOT NULL UNIQUE,
      approval_id     UUID,
      allowed_actions TEXT[] NOT NULL,
      expires_at      TIMESTAMPTZ NOT NULL,
      used_at         TIMESTAMPTZ,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Sweep expired/used rows cheaply (a periodic GC can DELETE WHERE expires_at < now()).
    CREATE INDEX IF NOT EXISTS idx_notif_action_grant_expiry
      ON workspace.notification_action_grant(expires_at);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_notif_action_grant_expiry;
    DROP TABLE IF EXISTS workspace.notification_action_grant;
  `);
};
