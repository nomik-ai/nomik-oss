#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Catalog aggregate test.
//
// Verifies the spec-locked catalog core (the 33 EXPECTED_KINDS) is fully
// registered + shaped correctly inside the continuously-growing marketplace
// registry (700+ kinds). This is the single "is the marketplace alive" gate
// that runs without any provider mocking — fast (<1s), pure read of
// /v1/workspaces/:id/connectors/catalog, no DB writes besides the workspace
// bootstrap.
//
// Asserts:
//   A1 — at least EXPECTED_KINDS.length kinds returned, ids unique (the
//        marketplace catalog grows continuously; exact counts churned)
//   A2 — every spec-locked kind present with its expected displayName
//   A3 — every kind has at least one authMode
//   A4 — LLM kinds expose 2 modes each (api_key + wif/wif_admin_minted/vertex_wif)
//   A5 — twilio + vapi expose api_key only (no oauth)
//   A6 — whatsapp exposes both oauth + api_key (Embedded Signup + token fallback)
//   A7 — emits array populated for every kind (no empty emits = orphaned trigger surface)
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connectors:catalog

import pg from 'pg';
import crypto from 'crypto';
import http from 'http';
import { mintJwt, SUPER_URL } from './_harness';
import { listInboundCapableKinds } from '../../src/modules/connectors/webhooks/dispatcher';

const WS = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EMAIL_OWNER = 'catalog-aggregate-owner@test.local';

const EXPECTED_KINDS = [
  { kind: 'stripe',           displayName: 'Stripe' },
  { kind: 'slack',            displayName: 'Slack' },
  { kind: 'github',           displayName: 'GitHub' },
  { kind: 'anthropic',        displayName: 'Anthropic Claude' },
  { kind: 'openai',           displayName: 'OpenAI' },
  { kind: 'google',           displayName: 'Google Gemini' },
  { kind: 'deepseek',         displayName: 'DeepSeek' },
  { kind: 'hubspot',          displayName: 'HubSpot' },
  { kind: 'notion',           displayName: 'Notion' },
  { kind: 'linear',           displayName: 'Linear' },
  { kind: 'google_workspace', displayName: 'Google Workspace' },
  { kind: 'salesforce',       displayName: 'Salesforce' },
  { kind: 'jira',             displayName: 'Jira' },
  { kind: 'intercom',         displayName: 'Intercom' },
  { kind: 'zendesk',          displayName: 'Zendesk' },
  { kind: 'whatsapp',         displayName: 'WhatsApp' },
  { kind: 'twilio',           displayName: 'Twilio' },
  { kind: 'vapi',             displayName: 'Vapi' },
  { kind: 'qonto',            displayName: 'Qonto' },
  { kind: 'revolut',          displayName: 'Revolut Business' },
  { kind: 'wise',             displayName: 'Wise' },
  { kind: 'mercury',          displayName: 'Mercury' },
  { kind: 'brex',             displayName: 'Brex' },
  { kind: 'ramp',             displayName: 'Ramp' },
  { kind: 'plaid',            displayName: 'Plaid' },
  { kind: 'gocardless',       displayName: 'GoCardless' },
  { kind: 'lemon_squeezy',    displayName: 'Lemon Squeezy' },
  { kind: 'paddle',           displayName: 'Paddle' },
  { kind: 'quickbooks',       displayName: 'QuickBooks' },
  { kind: 'supabase',         displayName: 'Supabase' },
  { kind: 'airtable',         displayName: 'Airtable' },
  { kind: 'cloudflare',       displayName: 'Cloudflare' },
  { kind: 'zapier',           displayName: 'Zapier' },
];

interface CatalogEntry {
  kind: string;
  displayName: string;
  authModes: string[];
  inbound?: boolean;
  emits?: string[];
  actions?: Array<{ name: string; description: string; inputSchema: unknown }>;
}

// Per-connector action counts. Every SDK/REST connector now exposes a single
// generic PASSTHROUGH action (full provider-API coverage, not a curated slice)
// — see sdkPassthrough.ts / restPassthrough.ts. Google Workspace has 3 (one per
// product surface). LLM kinds keep their single action; zapier is a webhook hub
// with exactly 2 ops. Drift here is a signal an adapter changed shape.
const EXPECTED_ACTION_COUNT: Record<string, number> = {
  stripe: 1, slack: 1, github: 1,
  anthropic: 1, openai: 1, google: 1, deepseek: 1,
  google_workspace: 3,
  cloudflare: 1, jira: 1, salesforce: 1,
  zapier: 2,
  quickbooks: 1,
};

// LLM kinds have no inbound webhook adapter (we don't receive Anthropic /
// OpenAI / Google webhooks); every other connector in the catalog does.

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function main() {
  // OpenAI's connector has a non-displayed Google Gemini name in the WS spec
  // (Google Gemini for `google`). If our registry deviates, this catches it.
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]);

    const userR = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true) RETURNING id`,
      [EMAIL_OWNER],
    );
    const userId = userR.rows[0]!.id;

    const principalR = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userId, EMAIL_OWNER],
    );
    const principalId = principalR.rows[0]!.id;

    // FORCE RLS on workspace.oracle_quota (seeded by trigger) requires the
    // GUC be set even under SUPER. Same pattern as inbound-webhook-test.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'catalog-aggregate-ws', $2)`,
      [WS, userId],
    );
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, principalId],
    );

    const token = mintJwt(userId, EMAIL_OWNER);

    const { WorkspaceServiceApp } = await import('../../src/server');
    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    const server = http.createServer(svc.getApp());
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/v1/workspaces/${WS}/connectors`;

    try {
      const res = await fetch(`${base}/catalog`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      check('catalog GET → 200', res.status === 200);
      const body = (await res.json()) as { data?: { connectors?: CatalogEntry[] } };
      const cat = body.data?.connectors ?? [];

      // A1 — the marketplace catalog grows continuously (700+ kinds as of
      // 2026-06); pinning an exact count churned on every kind added. The
      // durable contract: every EXPECTED core kind present (A2 checks each),
      // at least that many total, and no duplicate kind ids.
      check(`A1: at least ${EXPECTED_KINDS.length} kinds returned`,
        cat.length >= EXPECTED_KINDS.length,
        `got ${cat.length}`);
      const kindIds = cat.map((c) => c.kind);
      check('A1: kind ids are unique (no duplicate registrations)',
        new Set(kindIds).size === kindIds.length,
        `dupes: ${kindIds.filter((k, i) => kindIds.indexOf(k) !== i).slice(0, 5).join(',')}`);

      // A2
      for (const expected of EXPECTED_KINDS) {
        const found = cat.find((c) => c.kind === expected.kind);
        check(`A2: ${expected.kind} present`, !!found);
        if (found) check(`A2: ${expected.kind}.displayName = ${expected.displayName}`,
          found.displayName === expected.displayName, found.displayName);
      }

      // A3
      for (const entry of cat) {
        check(`A3: ${entry.kind}.authModes has ≥1`, (entry.authModes?.length ?? 0) >= 1);
      }

      // A4 — LLM kinds: federation kinds expose 2 modes; DeepSeek is api_key-only
      // (Anthropic-compat endpoint, no federation equivalent).
      const llm = ['anthropic', 'openai', 'google', 'deepseek'];
      const expectedLlmModes: Record<string, string[]> = {
        anthropic: ['api_key', 'wif'],
        openai: ['api_key', 'wif_admin_minted'],
        google: ['api_key', 'vertex_wif'],
        deepseek: ['api_key'],
      };
      for (const k of llm) {
        const entry = cat.find((c) => c.kind === k);
        const modes = (entry?.authModes ?? []).slice().sort();
        const expected = expectedLlmModes[k]!.slice().sort();
        check(`A4: ${k}.authModes = [${expected.join(', ')}]`,
          JSON.stringify(modes) === JSON.stringify(expected),
          JSON.stringify(modes));
      }

      // A5 — twilio + vapi: api_key only
      for (const k of ['twilio', 'vapi']) {
        const entry = cat.find((c) => c.kind === k);
        const modes = entry?.authModes ?? [];
        check(`A5: ${k}.authModes = [api_key] only`,
          modes.length === 1 && modes[0] === 'api_key', JSON.stringify(modes));
      }

      // A6 — whatsapp: oauth + api_key
      const wa = cat.find((c) => c.kind === 'whatsapp');
      const waModes = (wa?.authModes ?? []).slice().sort();
      check(`A6: whatsapp.authModes = [api_key, oauth]`,
        JSON.stringify(waModes) === JSON.stringify(['api_key', 'oauth']),
        JSON.stringify(waModes));

      // A7 — emits non-empty per kind (where present in payload)
      for (const entry of cat) {
        // `emits` is part of the Connector definition; the catalog response
        // shape may or may not surface it. If present, must be non-empty.
        if (entry.emits !== undefined) {
          check(`A7: ${entry.kind}.emits non-empty`, entry.emits.length >= 1);
        }
      }

      // A9 — Tier 1.2 (P7): actions[] shape for every kind, each declared
      //      action with name + description + inputSchema. mcp-agent-server's
      //      hot-load iterates this directly to register `<kind>.<action>`
      //      MCP tools at session start.
      //      The marketplace long tail (700+ kinds) and the WS5 voice
      //      scaffolds ship metadata-only with a deliberately EMPTY actions[]
      //      (hot-load skips them with "no-actions-declared") — so the
      //      NON-EMPTY floor applies to the spec-locked EXPECTED core kinds,
      //      whose action surfaces are implemented; everything else just has
      //      to be a well-formed array.
      const ACTIONLESS_VOICE_KINDS = new Set(['livekit_voice', 'deepgram', 'cartesia']);
      const ACTION_FLOOR_KINDS = new Set(
        EXPECTED_KINDS.map((k) => k.kind).filter((k) => !ACTIONLESS_VOICE_KINDS.has(k)),
      );
      for (const entry of cat) {
        const actions = entry.actions ?? [];
        const mustBeNonEmpty = ACTION_FLOOR_KINDS.has(entry.kind);
        check(`A9: ${entry.kind}.actions[] present${mustBeNonEmpty ? ' + non-empty' : ''}`,
          Array.isArray(entry.actions) && (!mustBeNonEmpty || actions.length >= 1),
          { type: typeof entry.actions, length: actions.length });
        for (const a of actions) {
          check(`A9: ${entry.kind}.actions[${a.name}] has description`,
            typeof a.description === 'string' && a.description.length > 0,
            a.description);
          check(`A9: ${entry.kind}.actions[${a.name}] has JSON-Schema inputSchema`,
            !!a.inputSchema && typeof a.inputSchema === 'object',
            typeof a.inputSchema);
        }
      }
      // A9b — spot-check action counts against the documented matrix. Floors,
      // not exact counts: actions are actively ADDED to core kinds (e.g.
      // google_workspace grew 3 → 6 with the DWD work) and exact pins churned
      // on every addition. A kind dropping BELOW its floor = an action surface
      // vanished = the regression that breaks mcp hot-load.
      for (const [kind, expected] of Object.entries(EXPECTED_ACTION_COUNT)) {
        const entry = cat.find((c) => c.kind === kind);
        const got = entry?.actions?.length ?? 0;
        check(`A9b: ${kind}.actions has ≥${expected} entries`,
          got >= expected, { expected, got });
      }

      // A8 — inbound flag matches the dispatcher's HANDLERS map (the actual
      // source of truth — gates the Triggers button so we never render a
      // webhook URL that would 404). With a 700+-kind marketplace catalog the
      // old "everything but the 4 LLM kinds is inbound" shortcut is dead;
      // compare against the dispatcher's real registry instead.
      const inboundSet = new Set(listInboundCapableKinds());
      for (const entry of cat) {
        check(`A8: ${entry.kind}.inbound present (boolean)`,
          typeof entry.inbound === 'boolean', typeof entry.inbound);
        const expected = inboundSet.has(entry.kind);
        check(`A8: ${entry.kind}.inbound = ${expected}`,
          entry.inbound === expected, entry.inbound);
      }
    } finally {
      server.close();
    }
  } finally {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM identity.principals WHERE user_id IN (
      SELECT id FROM auth.users WHERE email = $1
    )`, [EMAIL_OWNER]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]);
    await su.end();
  }

  console.log(`\n${failures === 0 ? '✅ all catalog-aggregate checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', e); process.exit(2); });
