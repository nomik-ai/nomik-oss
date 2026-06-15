// 🟡 INFRASTRUCTURE LAYER — Agenda surface A0 (AGENDA-SURFACE.md §2.1).
//
// `workspace.calendar_event` — the per-space mirror of external provider calendar events
// (Google / Microsoft / CalDAV), plus native "blocks" (provider='native', no write-back).
// The Agenda time-plane OWNS exactly this table + calendar_source (mig 231); every other
// timeline source is read-only-aggregated from existing tables.
//
// Schema note: lives in the `workspace` schema (NOT a new `agenda` schema) — every peer
// tenant table (goal, record, notification, workflow) is `workspace.*`, so this inherits the
// D50 demoted-app-role grants + the records-plane FORCE-RLS idiom (mig 196/207) with zero
// extra GRANT plumbing.
//
//   audience       — NULL = public-in-space · {mode:'scoped',visibleTo:[principalId]} = the
//                    free-busy masking seam (§6): a personal-binding event is detail-restricted
//                    to its owner; everyone else sees only {busy,start,end}. Stamped server-side
//                    by the poller (A1) from the binding's bound_principal_id — never client-set.
//   sync_state     — synced|dirty|pushing|conflict|deleted_remote (the agent-overlay/write-back
//                    lifecycle, §2.1).
//   binding_id     — NULL for native blocks (no provider); set for synced rows.
//
// Additive + idempotent + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.calendar_event (
      id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id            UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      -- NULL for native blocks; the connector binding for synced rows. CASCADE: drop the binding ⇒ drop its mirror.
      binding_id              UUID REFERENCES workspace.connector_binding(id) ON DELETE CASCADE,
      provider                TEXT NOT NULL DEFAULT 'native'
                                CHECK (provider IN ('google_workspace','microsoft_365','caldav','native')),
      provider_calendar_id    TEXT,
      provider_event_id       TEXT,
      ical_uid                TEXT,                                   -- RFC 5545 UID — cross-domain/space dedup
      etag                    TEXT,                                   -- optimistic-concurrency for write-back
      -- denormalised, queryable
      title                   TEXT,
      starts_at               TIMESTAMPTZ,
      ends_at                 TIMESTAMPTZ,
      starts_on               DATE,                                   -- all-day
      all_day                 BOOLEAN NOT NULL DEFAULT false,
      tz                      TEXT,
      location                TEXT,
      status                  TEXT,                                   -- confirmed|tentative|cancelled
      response_status         TEXT,                                   -- accepted|tentative|declined|needsAction
      busy                    BOOLEAN NOT NULL DEFAULT true,
      organizer_email         TEXT,
      attendees               JSONB NOT NULL DEFAULT '[]',
      recurrence              JSONB,                                  -- {rrule, exdates, recurrenceId, masterEventId}
      is_recurring_master     BOOLEAN NOT NULL DEFAULT false,
      -- visibility (the masking seam, §6) — NULL = public-in-space
      audience                JSONB,
      -- agent overlay (proposed-but-not-yet-pushed local edits, §2.1)
      local_overlay           JSONB,
      sync_state              TEXT NOT NULL DEFAULT 'synced'
                                CHECK (sync_state IN ('synced','dirty','pushing','conflict','deleted_remote')),
      -- provenance
      source_principal_id     UUID,                                   -- whose calendar (the binding's principal)
      created_by_principal_id UUID,                                   -- who created it here (NULL = synced-in)
      last_synced_at          TIMESTAMPTZ,
      created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT calendar_event_attendees_is_array CHECK ( jsonb_typeof(attendees) = 'array' ),
      UNIQUE (binding_id, provider_calendar_id, provider_event_id)
    );

    -- workspace_id-leading indexes — the RLS predicate rides the leading column + the planner
    -- gets the tenant constant for the keyset window scan.
    CREATE INDEX IF NOT EXISTS idx_calendar_event_window  ON workspace.calendar_event (workspace_id, starts_at, id);
    CREATE INDEX IF NOT EXISTS idx_calendar_event_binding ON workspace.calendar_event (workspace_id, binding_id, starts_at);
    CREATE INDEX IF NOT EXISTS idx_calendar_event_dirty   ON workspace.calendar_event (workspace_id, sync_state) WHERE sync_state <> 'synced';
    CREATE INDEX IF NOT EXISTS idx_calendar_event_uid     ON workspace.calendar_event (workspace_id, ical_uid);

    -- RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (records-plane idiom, mig 196/207 §6.1).
    ALTER TABLE workspace.calendar_event ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.calendar_event FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS calendar_event_ws_isolation ON workspace.calendar_event;
    CREATE POLICY calendar_event_ws_isolation ON workspace.calendar_event FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    -- rls_tester (CI/test DBs only) needs DML so the db-isolation gate can probe this FORCE-RLS
    -- tenant table as a least-privilege role. Role-guarded + idempotent — no-op in prod (mig 207 shape).
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.calendar_event TO rls_tester;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.calendar_event;`);
};
