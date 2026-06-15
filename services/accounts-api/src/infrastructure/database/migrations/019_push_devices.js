// 🟡 INFRASTRUCTURE LAYER — Web Push device registry (NOTIFICATION-ENGINE.md §2).
//
// Identity-scoped (a user has many browsers/devices; notifications are
// workspace-scoped EVENTS that fan to the user across ALL their devices). Lives
// beside auth.sessions because a push subscription is a device-identity fact, not
// a workspace fact — the same registry serves every workspace the user belongs to.
//
// One row per (user, endpoint). The browser's PushManager endpoint is the natural
// key: re-subscribing on the same device returns the same endpoint, so register is
// an UPSERT. `p256dh`/`auth` are the Web Push encryption keys (RFC 8291). Dead
// subscriptions (provider returns 404/410 at send) are revoked, not deleted, so the
// audit/last_success trail survives. ON DELETE CASCADE ties device lifetime to the
// user (GDPR erase drops the user → drops their devices).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS auth.push_device (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      kind            TEXT NOT NULL DEFAULT 'web' CHECK (kind IN ('web','ios','android')),
      endpoint        TEXT NOT NULL,
      p256dh          TEXT,
      auth            TEXT,
      user_agent      TEXT,
      label           TEXT,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_success_at TIMESTAMPTZ,
      failure_count   INTEGER NOT NULL DEFAULT 0,
      revoked_at      TIMESTAMPTZ,
      UNIQUE (user_id, endpoint)
    );

    -- Hot path: "every live device for this user" (delivery fan-out). Partial on
    -- revoked_at IS NULL so revoked rows don't bloat the scan.
    CREATE INDEX IF NOT EXISTS idx_push_device_user_live
      ON auth.push_device(user_id) WHERE revoked_at IS NULL;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS auth.idx_push_device_user_live;
    DROP TABLE IF EXISTS auth.push_device;
  `);
};
