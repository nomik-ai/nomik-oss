// 🟡 INFRASTRUCTURE LAYER — INVOICING ENGINE: the per-workspace seller identity + branding
// (INVOICING-ENGINE-SPEC §16 — "seller identity comes from workspace billing settings (P1)").
//
// Until now the human PDF showed only the customer (no "from"), and the Factur-X seller (BT-27/BT-31)
// was a hardcoded "Your Business" placeholder. This is the workspace's OWN company profile: legal name,
// address, tax/registration ids, contact + bank details, a tagline, and a logo — the seller half of an
// invoice. One row per workspace (PK = workspace_id), edited from the Finance → Company profile surface,
// read by the renderer to brand both the plain PDF and the Factur-X carrier.
//
// Tenancy: the table carries the same FORCE-RLS workspace isolation policy as workspace.number_sequence
// (mig 263) — the least-privilege app role can only see/write its own workspace's row. Unlike the number
// counter (writes via a SECURITY DEFINER function), the profile is written directly through the app role,
// so it gets INSERT/UPDATE grants (the upsert door), not just SELECT. The logo is stored as BYTEA bytes
// (the operator chose upload-and-store over a fetched URL — no network dependency at render time).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.invoice_company_profile (
      workspace_id        UUID        PRIMARY KEY,
      legal_name          TEXT,
      address             TEXT,        -- multi-line free text (street / city / country), shown on the PDF
      country_code        TEXT,        -- ISO-3166-1 alpha-2, for the Factur-X seller postal address
      vat_id              TEXT,        -- BT-31 — seller VAT registration
      registration_number TEXT,        -- company/registration number (e.g. BRN), shown in the footer
      email               TEXT,
      phone               TEXT,
      website             TEXT,
      account_holder      TEXT,        -- bank block: payee name + bank + IBAN/SWIFT, shown on the PDF
      bank_name           TEXT,
      iban                TEXT,
      swift_bic           TEXT,
      description         TEXT,        -- a short tagline shown under the company name
      logo                BYTEA,       -- PNG/JPEG bytes; embedded into the PDF header (null = no logo)
      logo_mime           TEXT,        -- 'image/png' | 'image/jpeg'
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE workspace.invoice_company_profile ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS invoice_company_profile_select ON workspace.invoice_company_profile;
    DROP POLICY IF EXISTS invoice_company_profile_insert ON workspace.invoice_company_profile;
    DROP POLICY IF EXISTS invoice_company_profile_update ON workspace.invoice_company_profile;
    CREATE POLICY invoice_company_profile_select ON workspace.invoice_company_profile FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY invoice_company_profile_insert ON workspace.invoice_company_profile FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    CREATE POLICY invoice_company_profile_update ON workspace.invoice_company_profile FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
    ALTER TABLE workspace.invoice_company_profile FORCE ROW LEVEL SECURITY;

    DO $grant$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE ON workspace.invoice_company_profile TO agentworkspace_app;
      END IF;
      -- The RLS-isolation test role probes FORCE-RLS tables directly; the grants-hygiene gate (pre-flight
      -- for test:isolation) requires every tenant table to carry full DML. Guarded: rls_tester is test-only.
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.invoice_company_profile TO rls_tester;
      END IF;
    END
    $grant$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS workspace.invoice_company_profile;`);
};
