// 🟡 INFRASTRUCTURE LAYER - WS8: notifications module (in-app inbox + per-user prefs).
//
// `notification`      per-user durable inbox (one row per workspace member per event,
//                     dedupe keyed by (workspace_id, user_id, event_ref) so the same
//                     source event arriving twice doesn't double-notify).
// `notification_pref` per (workspace_id, user_id) cognitive prefs — what reaches me,
//                     via which channel, quiet hours, digest cadence.
//
// Both tables under FORCEd RLS — same shape as the other tenant tables. The
// notifications consumer wraps inserts in `db.runInWorkspace({ workspaceId })`
// so the policy admits the row, never bypassing.
//
// Migration numbering (054) follows the per-feature-grouping convention
// (050-051 billing, 052-053 knowledge, 042 autonomy, 030-031 nats accounts).
// The spec's "016/017" plan is superseded; 052 was claimed by knowledge while
// WS8 built so notifications took the next free slot.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.notification (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      class TEXT NOT NULL CHECK (class IN ('approval', 'mention', 'threshold', 'routine')),
      event_ref TEXT NOT NULL,
      event_type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'critical')),
      needs_judgment BOOLEAN NOT NULL,
      status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'snoozed', 'dismissed')),
      snoozed_until TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ,
      CONSTRAINT uniq_notification_dedupe UNIQUE (workspace_id, user_id, event_ref)
    );

    CREATE INDEX IF NOT EXISTS idx_notification_inbox
      ON workspace.notification (workspace_id, user_id, status, created_at DESC);

    ALTER TABLE workspace.notification ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS notification_select ON workspace.notification;
    DROP POLICY IF EXISTS notification_insert ON workspace.notification;
    DROP POLICY IF EXISTS notification_update ON workspace.notification;
    DROP POLICY IF EXISTS notification_delete ON workspace.notification;
    CREATE POLICY notification_select ON workspace.notification FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY notification_insert ON workspace.notification FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY notification_update ON workspace.notification FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY notification_delete ON workspace.notification FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    ALTER TABLE workspace.notification FORCE ROW LEVEL SECURITY;

    CREATE TABLE IF NOT EXISTS workspace.notification_pref (
      workspace_id UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      per_class JSONB NOT NULL DEFAULT '{}'::jsonb,
      channels JSONB NOT NULL DEFAULT '["inapp"]'::jsonb,
      quiet_hours JSONB,
      digest_cadence TEXT NOT NULL DEFAULT 'daily-8am',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workspace_id, user_id)
    );

    ALTER TABLE workspace.notification_pref ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS notification_pref_select ON workspace.notification_pref;
    DROP POLICY IF EXISTS notification_pref_insert ON workspace.notification_pref;
    DROP POLICY IF EXISTS notification_pref_update ON workspace.notification_pref;
    DROP POLICY IF EXISTS notification_pref_delete ON workspace.notification_pref;
    CREATE POLICY notification_pref_select ON workspace.notification_pref FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY notification_pref_insert ON workspace.notification_pref FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY notification_pref_update ON workspace.notification_pref FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY notification_pref_delete ON workspace.notification_pref FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    ALTER TABLE workspace.notification_pref FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TABLE IF EXISTS workspace.notification_pref;
    DROP TABLE IF EXISTS workspace.notification;
  `);
};
