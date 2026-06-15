// 🟡 INFRASTRUCTURE LAYER — next-UX P6 / P5 (org-as-billing-parent): the ORG subscription.
//
// A promoted org can carry a plan; a workspace's effective entitlements then = MAX(its own plan, its org's
// plan) — the org plan is a FLOOR covering every workspace, a workspace can still upgrade further.
//
// 🔑 §176 INVARIANT — `org_id` is METADATA ONLY (never an RLS predicate or NATS subject). An org spans
// workspaces, so this table CANNOT key its tenancy on `app.current_workspace`; it has **NO RLS**, exactly
// like identity.organization (accounts-api). Access is gated at the read sites instead:
//   • the entitlement/quota resolution JOINs through workspace.workspaces (FORCE RLS) on `org_id`, so the
//     per-workspace fence picks which org's plan you can reach (you only resolve YOUR workspace's org);
//   • the org-billing UI read is org-membership-gated in the controller (Slice B).
//
// Mirrors billing.subscription's columns; plan_id FKs the shared catalog. Additive + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS billing.org_subscription (
      org_id                 UUID PRIMARY KEY,              -- soft ref to identity.organization.id (metadata)
      stripe_customer_id     TEXT,
      stripe_subscription_id TEXT,
      plan_id                TEXT NOT NULL REFERENCES billing.plan(id),
      status                 TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active','trialing','past_due','canceled','incomplete')),
      current_period_start   TIMESTAMPTZ,
      current_period_end     TIMESTAMPTZ,
      cancel_at              TIMESTAMPTZ,
      created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- NO RLS (see header) — granted to the app role; every read is gated by the workspace-join fence or the
    -- org-membership controller.
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON billing.org_subscription TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS billing.org_subscription;`);
};
