// WS-CONNECTORS-LLM — Google Gemini connector (kind #6).
//
// Google supports TWO auth modes via D52: `api_key` (AI Studio's
// `AIza…` key, paste) and `vertex_wif` (Workload Identity Federation against
// Google Cloud STS for Vertex AI access — for customers who want their own
// GCP project to host the inference with `labels`-based cost attribution).
//
// `subscription` mode is STRUCTURALLY ABSENT — Google's Feb 2026 enforcement
// banned proxying `~/.gemini/tokens.json` from third-party servers, and
// suspended paying Google AI Ultra subscribers caught doing it. The
// connector does NOT export a handler for `subscription`; no API path
// can invoke it. The card surfaces a "Why no Gemini Advanced?" explainer.
//
// `vertex_wif` is the enterprise federation path: customer provides
// (gcp_project_id, workload_identity_pool, service_account_email); runtime
// exchanges Nomik's OIDC token at sts.googleapis.com for a federated token,
// impersonates the customer service account, and tags each generateContent
// request with `labels: { workspace_id, nomik_session }` for per-workspace
// cost split-out in the customer's GCP billing export.
//
// `oauth` is undefined for the same reason as Anthropic — neither mode uses
// the OAuth 2.0 code-grant flow.

import { googleActions } from '../adapters/google/actions';
import { buildLlmConnector } from './providers';

// kind/displayName/authModes/emits come from the LLM_PROVIDERS descriptor.
export const google = buildLlmConnector('google', googleActions);
