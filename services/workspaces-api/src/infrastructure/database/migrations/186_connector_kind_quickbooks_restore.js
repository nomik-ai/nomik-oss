// 🟡 INFRASTRUCTURE LAYER — restore 'quickbooks' to the connector_binding kind CHECK.
//
// REGRESSION FIX. Migration 169 widened the workspace.connector_binding `kind`
// CHECK to admit 'quickbooks'. Migration 178 (LLM top-20) — which runs LATER —
// uses the same "drop whatever kind-check exists, re-add the full list" idiom but
// its KINDS_UP list was forked from migration 167's snapshot, which PREDATES 169.
// So 178 silently re-added the constraint WITHOUT 'quickbooks', clobbering 169 on
// every DB that applied both. Symptom: POST /connectors/mock/bind {kind:'quickbooks'}
// → 500 "violates check constraint connector_binding_kind_check" (blocks the 4
// QuickBooks agents-training scenarios + any real bind once an adapter lands).
//
// This migration re-applies the SUPERSET (178's KINDS_UP ∪ {quickbooks}) so the
// fix survives 178 regardless of ordering. The durable lesson — any future kind
// CHECK rewrite MUST copy the LATEST cumulative list (this file), not an older
// snapshot. Widening an IN-list CHECK can't violate any existing row. Idempotent.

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
        'livekit_voice','deepgram','cartesia',
        'quickbooks'
`;

// DOWN reverts to 178's list (quickbooks omitted) — matches the pre-186 state.
const KINDS_DOWN = `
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
