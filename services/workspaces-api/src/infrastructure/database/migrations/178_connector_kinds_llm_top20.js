// 🟡 INFRASTRUCTURE LAYER — LLM top-20 connector kinds.
//
// Extends the `kind` CHECK constraint on workspace.connector_binding to admit
// the LLM-INTEGRATION-UNIFIED top-20 presets + the custom escape hatch, so a
// workspace can BIND them (without this, the connect flow's INSERT 500s on the
// constraint — same latent-omission class migrations 105/109/139/167 fixed).
//
// These are openai-compatible cloud aggregators + open-weight labs (engine
// 'codex', routed via the per-binding baseURL), an enterprise Azure-OpenAI kind,
// a self-hosted BYO-server kind, and `custom_llm` (any OpenAI- or Anthropic-
// compatible endpoint — operator picks URL/engine/model). Catalog metadata is
// descriptor-driven (modules/connectors/llm/providers.ts); this migration only
// keeps the DB CHECK in lock-step with CONNECTOR_KINDS. Vertex folds into
// google's vertex_wif auth mode; AWS Bedrock is deferred (needs SigV4).
//
// Same introspection-by-pattern technique as 167 (drop whatever kind-check
// exists, re-add the full list). Widening an IN-list CHECK can't violate any
// existing row. Idempotent.

const KINDS_UP = `
        'stripe','slack','github',
        'anthropic','openai','google','deepseek',
        'openrouter','groq','cerebras','together','fireworks','deepinfra',
        'mistral','xai','moonshot','zai','qwen','perplexity',
        'azure_openai','self_hosted','custom_llm',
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

// Pre-top20 list (migration 167) — what DOWN reverts to.
const KINDS_DOWN = `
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
