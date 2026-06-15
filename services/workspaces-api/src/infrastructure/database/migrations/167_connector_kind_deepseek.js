// 🟡 INFRASTRUCTURE LAYER — DeepSeek LLM connector.
//
// Extends the `kind` CHECK constraint on workspace.connector_binding to admit
// 'deepseek' so a workspace can BIND it (without this, the connect flow's
// INSERT 500s on the constraint — the same latent-omission class migration 139
// fixed for the voice kinds).
//
// DeepSeek is an Anthropic-compatible LLM provider: its api_key binding stores
// { apiKey, baseURL: 'https://api.deepseek.com/anthropic' } and runtime-api
// auto-routes the workspace's fleet agents through the `claude` engine at that
// baseURL. See modules/connectors/llm/deepseek.ts + runtime-api
// CreateSessionUseCase fleet auto-route.
//
// Same introspection-by-pattern technique as 105-109/139 (drop whatever
// kind-check exists, re-add the full list). Widening an IN-list CHECK can't
// violate any existing row. Idempotent.

const KINDS_UP = `
        'stripe','slack','github',
        'anthropic','openai','google','deepseek',
        'hubspot','notion','linear','google_workspace',
        'salesforce','jira','intercom','zendesk',
        'whatsapp','twilio','vapi',
        'qonto','revolut','wise',
        'mercury','brex','ramp',
        'plaid','gocardless',
        'lemon_squeezy','paddle',
        'supabase','airtable','cloudflare',
        'zapier',
        'livekit_voice','deepgram','cartesia'
`;

const KINDS_DOWN = `
        'stripe','slack','github',
        'anthropic','openai','google',
        'hubspot','notion','linear','google_workspace',
        'salesforce','jira','intercom','zendesk',
        'whatsapp','twilio','vapi',
        'qonto','revolut','wise',
        'mercury','brex','ramp',
        'plaid','gocardless',
        'lemon_squeezy','paddle',
        'supabase','airtable','cloudflare',
        'zapier',
        'livekit_voice','deepgram','cartesia'
`;

exports.up = async function (pool) {
  return pool.query(`
    DO $kind_check$
    DECLARE
      ck_name TEXT;
    BEGIN
      FOR ck_name IN
        SELECT con.conname
          FROM pg_constraint con
          JOIN pg_class cls ON cls.oid = con.conrelid
          JOIN pg_namespace ns ON ns.oid = cls.relnamespace
         WHERE ns.nspname = 'workspace'
           AND cls.relname = 'connector_binding'
           AND con.contype = 'c'
           AND pg_get_constraintdef(con.oid) ILIKE '%kind%'
      LOOP
        EXECUTE format('ALTER TABLE workspace.connector_binding DROP CONSTRAINT %I', ck_name);
      END LOOP;
    END
    $kind_check$;

    ALTER TABLE workspace.connector_binding
      ADD CONSTRAINT connector_binding_kind_check
      CHECK (kind IN (${KINDS_UP}));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.connector_binding DROP CONSTRAINT IF EXISTS connector_binding_kind_check;
    ALTER TABLE workspace.connector_binding
      ADD CONSTRAINT connector_binding_kind_check
      CHECK (kind IN (${KINDS_DOWN}));
  `);
};
