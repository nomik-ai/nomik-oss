// 🟡 INFRASTRUCTURE LAYER — WhatsApp Tech-Provider (Model A) inbound routing.
//
// In the multi-tenant "Tech Provider" model, Nomik owns ONE Meta App and many
// customers connect their WhatsApp Business Account through it (Embedded
// Signup). Meta then posts EVERY customer's events to ONE app-level webhook
// URL (/v1/webhooks/whatsapp). The only tenant discriminator in the payload is
// `value.metadata.phone_number_id`. This table is the phone_number_id →
// (workspace, binding) routing index the receiver consults BEFORE it has any
// workspace context.
//
// 🔓 INTENTIONALLY NOT FORCE RLS. Every other connector table is workspace-RLS
// scoped, but this one is read on the inbound path where NO workspace context
// is bound yet — that's the whole point of the lookup. The data is non-secret
// routing metadata (a phone_number_id is public; the workspace UUID already
// appears in URLs). The actual credential stays in workspace.vault_secrets
// (FORCE RLS + AES-256-GCM AAD-bound). Compromising this table reveals only
// "which workspace owns which phone number" — and an event still has to pass
// the platform App-Secret HMAC to be accepted. Writes happen during connect/
// revoke under a bound workspace context; reads happen context-free.
//
// Lifecycle: UPSERT when a WhatsApp binding activates (OAuth or api_key — we
// always know the phone_number_id by then); DELETE when the binding is
// revoked. FK ON DELETE CASCADE covers hard binding/workspace deletion.
//
// Why a dedicated table and NOT the routing_metadata + SECURITY DEFINER helper
// that migration 112 built / 113 dropped: 113 invited "a future payload-routed
// receiver [to] re-introduce the helpers with shapes specific to that use
// case." Under D50 a SECURITY DEFINER function must be OWNED by a BYPASSRLS
// role (migration 122's chown dance + the CI/prod ownership contract) or it
// silently fails to bypass RLS. A purpose-built non-RLS index sidesteps that
// fragility entirely, and the data here is non-secret (HMAC + the RLS-scoped
// vault still gate every accepted event).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.whatsapp_inbound_routing (
      phone_number_id       TEXT PRIMARY KEY,
      workspace_id          UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      binding_id            UUID NOT NULL REFERENCES workspace.connector_binding(id) ON DELETE CASCADE,
      display_phone_number  TEXT,
      waba_id               TEXT,
      created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One binding owns at most a handful of numbers; index the reverse lookup
    -- so revoke (delete-by-binding) is a single index scan.
    CREATE INDEX IF NOT EXISTS idx_wa_routing_binding
      ON workspace.whatsapp_inbound_routing (binding_id);
    CREATE INDEX IF NOT EXISTS idx_wa_routing_ws
      ON workspace.whatsapp_inbound_routing (workspace_id);

    -- The app role reads this context-free on the inbound path; grant it
    -- explicitly. (No RLS, so no rls_tester grant needed — there is nothing
    -- tenant-private to prove invisible here.)
    DO $wa_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.whatsapp_inbound_routing TO agentworkspace_app';
      END IF;
    END
    $wa_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.whatsapp_inbound_routing;`);
};
