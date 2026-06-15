// WS-CONNECTORS-LLM — OpenAI Admin-key → per-workspace svc-acct deriver.
//
// First concrete implementation of the generic CredentialDeriver pattern.
// Per D52 the OpenAI connector exposes `wif_admin_minted` as one of its three
// auth modes; this is the flow that takes the customer's one-shot admin key,
// uses it to create a per-workspace project + service-account key via the
// OpenAI Admin API, and returns the svc-acct key as the vault payload — the
// admin key itself NEVER persists.
//
// Why this matters: an admin key has org-wide read/write authority. Pasting
// it directly into a vault would make Nomik a trusted custodian for the
// customer's entire OpenAI org. Per-workspace svc-acct keys are scoped to
// one project; the customer can revoke per workspace without touching their
// org. The one-shot pattern keeps Nomik's blast radius small.
//
// Provider endpoints (verified against OpenAI Admin API docs 2026-05):
//   • POST /v1/organization/projects                                  → { id (proj_…), name, … }
//   • POST /v1/organization/projects/{project_id}/service_accounts    → { id (sa_…), api_key: { value: 'sk-svcacct-…', … }, … }
//
// The api_key.value is returned ONCE — we capture it and persist it in the
// vault as the binding's credential. The WorkspaceVaultReader treats
// wif_admin_minted-mode bindings identically to api_key bindings (the vault
// payload shape `{ apiKey: '…' }` is the same).
//
// Per WS-CONNECTORS-LLM §2.6 the customer's admin key is held in process
// memory ONLY for the duration of this function — try/finally explicitly
// zeroes the variable (Node's GC is lazy; defense-in-depth, not load-
// bearing). No log line, no DB write, no error path leaks it.

import type { CredentialDeriver, DeriverContext, DeriverResult } from '../credentialDerivers';

const ADMIN_API_BASE = 'https://api.openai.com/v1/organization';
const TIMEOUT_MS = 10_000; // Admin API operations are slower than inference

export interface OpenaiAdminMintInput {
  /** The customer's OpenAI admin key (Org Owner-minted). Used ONCE; not
   *  persisted. Format `sk-admin-…`. */
  adminKey: string;
  /** Optional project name override. Defaults to `nomik-ws-<workspaceId>`. */
  projectName?: string;
}

/** Persisted payload shape — JSON-encoded + AES-256-GCM AAD-bound at rest.
 *  `apiKey` is the svc-acct key the runtime reads via WorkspaceVaultReader's
 *  precedence walk; the other two fields are for audit / revoke flows (the
 *  binding's revoke can DELETE the project upstream if we ever want
 *  full-cleanup parity). */
export interface OpenaiAdminMintPayload extends Record<string, unknown> {
  apiKey: string;
  projectId: string;
  serviceAccountId: string;
  serviceAccountName: string;
}

export const openaiAdminMintDeriver: CredentialDeriver<OpenaiAdminMintInput, OpenaiAdminMintPayload> = {
  kind: 'openai',
  authMode: 'wif_admin_minted',

  async derive(input, ctx) {
    // Bind a mutable reference so the finally zero touches the SAME string
    // the body uses. JavaScript strings are immutable so this doesn't
    // actually overwrite memory — but it does drop the reference promptly,
    // letting GC collect on the next pass. Defensive, not load-bearing.
    let adminKey = input.adminKey;
    if (!adminKey || typeof adminKey !== 'string' || !adminKey.startsWith('sk-')) {
      return { ok: false, reason: 'invalid_input' };
    }

    const projectName = input.projectName?.trim() || `nomik-ws-${ctx.workspaceId}`;
    try {
      // ── Step 1: create a project ──────────────────────────────────────
      const projectRes = await fetch(`${ADMIN_API_BASE}/projects`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ name: projectName }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (projectRes.status === 401 || projectRes.status === 403) {
        return { ok: false, reason: 'invalid_credential', providerError: await readErr(projectRes) };
      }
      if (projectRes.status === 429) {
        return { ok: false, reason: 'rate_limited', providerError: await readErr(projectRes) };
      }
      if (!projectRes.ok) {
        return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(projectRes) };
      }
      const projectJson = (await projectRes.json()) as { id?: string; name?: string };
      if (!projectJson.id || !projectJson.id.startsWith('proj_')) {
        return { ok: false, reason: 'unexpected_provider_status', providerError: 'project create returned no id' };
      }
      const projectId = projectJson.id;

      // ── Step 2: create the service account inside that project ────────
      const saName = `nomik-runtime`;
      const saRes = await fetch(`${ADMIN_API_BASE}/projects/${encodeURIComponent(projectId)}/service_accounts`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ name: saName }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (saRes.status === 401 || saRes.status === 403) {
        return { ok: false, reason: 'invalid_credential', providerError: await readErr(saRes) };
      }
      if (saRes.status === 429) {
        return { ok: false, reason: 'rate_limited', providerError: await readErr(saRes) };
      }
      if (!saRes.ok) {
        return { ok: false, reason: 'unexpected_provider_status', providerError: await readErr(saRes) };
      }
      const saJson = (await saRes.json()) as {
        id?: string;
        api_key?: { value?: string };
      };
      const apiKeyValue = saJson.api_key?.value;
      if (!saJson.id || !apiKeyValue) {
        // Admin API returns api_key.value exactly once; if it's missing we
        // can't recover (the SA was created but we have no key for it).
        // The binding NOT being created here means the next attempt will
        // create a different SA — the orphan one sits in the customer's org
        // unused, but it's named consistently so they can clean up.
        return { ok: false, reason: 'unexpected_provider_status', providerError: 'service_account create returned no api_key.value' };
      }

      return {
        ok: true,
        payload: {
          apiKey: apiKeyValue,
          projectId,
          serviceAccountId: saJson.id,
          serviceAccountName: saName,
        },
        // Surface the project name as the binding's tier label — it's what
        // the operator sees in the Integrations Index.
        tierDetected: projectName,
      };
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        return { ok: false, reason: 'provider_unreachable', providerError: 'timeout' };
      }
      return {
        ok: false,
        reason: 'provider_unreachable',
        providerError: err instanceof Error ? err.message : String(err),
      };
    } finally {
      // Drop the ref so GC can collect. JS strings are immutable; this is
      // defense-in-depth, not memory wiping. No log line touches adminKey
      // — the only reference is this local, which goes out of scope here.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      adminKey = '';
    }
  },
};

async function readErr(r: Response): Promise<string> {
  try {
    const txt = await r.text();
    return txt.slice(0, 300);
  } catch {
    return `HTTP ${r.status}`;
  }
}
