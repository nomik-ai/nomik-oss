// WS-CONNECTORS-LLM Phase 5c — Google Vertex Workload Identity Federation
// setup. Third concrete CredentialDeriver — completes the trio
// (OpenAI admin-mint, Anthropic WIF, Vertex WIF) the generic pattern was
// abstracted for. The LEAN "3-caller justification" is now lived-in.
//
// Provider-side setup the customer does ONCE in their own GCP project:
//   1. Create a Workload Identity Pool + Provider, configured to trust
//      Nomik's OIDC issuer (the JWKS endpoint accounts-api serves).
//   2. Create a service account (typically `aiplatform.user` role for
//      Vertex inference).
//   3. Grant the WIP the right to impersonate that service account
//      (`roles/iam.workloadIdentityUser` on the SA, bound to a principal
//      derived from the pool's attribute mapping — typically the
//      workspace_id from the assertion's `sub`).
//   4. Note the pool provider's full resource path — this IS the audience
//      Nomik's assertion must claim:
//      `https://iam.googleapis.com/projects/<num>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`
//
// Runtime flow (per session, via VertexWifExchanger):
//   A. Sign assertion JWT — iss=Nomik, sub=workspace_id, aud=the WIP
//      provider URL. RFC 7523 short-lived.
//   B. POST sts.googleapis.com/v1/token with grant_type=token-exchange +
//      subject_token=<JWT> → federated access token (1h).
//   C. POST iamcredentials.googleapis.com/.../<sa-email>:generateAccessToken
//      with the federated token as Bearer → impersonated SA token (default
//      1h). This is what the runtime injects as GOOGLE_API_KEY (for the
//      gemini engine adapter) or what the Vertex SDK consumes when invoked
//      with explicit credentials.
//
// Per D52 Google connector authModes = ['api_key', 'vertex_wif'] — no
// subscription mode (Feb-2026 ban on third-party use of Gemini Advanced
// tokens). Vertex WIF is the enterprise federation path; api_key (AI Studio)
// remains the simple-paste alternative.

import type { CredentialDeriver } from '../credentialDerivers';
import appConfig from '@config/environment';

export interface VertexWifSetupInput {
  /** Customer's GCP project ID (e.g., 'acme-prod-1234'). Surfaced for
   *  audit; the exchange dispatches by audience, not project id. */
  gcpProjectId: string;
  /** Full resource path of the Workload Identity Pool PROVIDER. This is
   *  the audience the assertion JWT must claim — set when the customer
   *  configured the WIP in their GCP project. Format:
   *  `https://iam.googleapis.com/projects/<num>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` */
  workloadIdentityPool: string;
  /** Service account the federated token impersonates. Format:
   *  `<name>@<project>.iam.gserviceaccount.com`. Must have the right
   *  Vertex roles (typically `aiplatform.user`). */
  serviceAccountEmail: string;
  /** Optional audience override. Defaults to `workloadIdentityPool` — the
   *  pool provider's URL IS the audience in the canonical setup. */
  audience?: string;
}

export interface VertexWifSetupPayload extends Record<string, unknown> {
  gcpProjectId: string;
  workloadIdentityPool: string;
  serviceAccountEmail: string;
  audience: string;
  issuerUrl: string;
}

const DEFAULT_ISSUER_URL = appConfig.publicIssuerUrl;

// Loose validation — the runtime exchange surfaces specific errors if the
// customer's setup is wrong (subject predicate, role binding, etc.). The
// deriver's job is to reject obviously-malformed input + persist the rest.
const SA_EMAIL_RE = /^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/;
const WIP_RE = /^https:\/\/iam\.googleapis\.com\/projects\/[^/]+\/locations\/[^/]+\/workloadIdentityPools\/[^/]+\/providers\/[^/]+$/;

export const vertexWifSetupDeriver: CredentialDeriver<VertexWifSetupInput, VertexWifSetupPayload> = {
  kind: 'google',
  authMode: 'vertex_wif',

  async derive(input, _ctx) {
    if (!input || typeof input !== 'object') {
      return { ok: false, reason: 'invalid_input' };
    }
    const gcpProjectId = typeof input.gcpProjectId === 'string' ? input.gcpProjectId.trim() : '';
    const wip = typeof input.workloadIdentityPool === 'string' ? input.workloadIdentityPool.trim() : '';
    const saEmail = typeof input.serviceAccountEmail === 'string' ? input.serviceAccountEmail.trim() : '';
    if (!gcpProjectId) {
      return { ok: false, reason: 'invalid_input', providerError: 'gcpProjectId is required' };
    }
    if (!wip || !WIP_RE.test(wip)) {
      return {
        ok: false,
        reason: 'invalid_input',
        providerError: 'workloadIdentityPool must be the full provider URL: https://iam.googleapis.com/projects/<num>/locations/global/workloadIdentityPools/<pool>/providers/<provider>',
      };
    }
    if (!saEmail || !SA_EMAIL_RE.test(saEmail)) {
      return {
        ok: false,
        reason: 'invalid_input',
        providerError: 'serviceAccountEmail must end in .iam.gserviceaccount.com',
      };
    }
    const audience = (typeof input.audience === 'string' && input.audience.trim()) || wip;

    return {
      ok: true,
      payload: {
        gcpProjectId,
        workloadIdentityPool: wip,
        serviceAccountEmail: saEmail,
        audience,
        issuerUrl: DEFAULT_ISSUER_URL,
      },
      // Surface the project name as the binding's tier label — what the
      // operator sees in the Integrations Index.
      tierDetected: `GCP: ${gcpProjectId}`,
    };
  },
};
