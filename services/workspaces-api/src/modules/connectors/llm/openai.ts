// WS-CONNECTORS-LLM — OpenAI connector (kind #5).
//
// OpenAI supports TWO auth modes via D52 (reshaped 2026-05-24 to drop
// subscription mode → all three LLM providers are now SYMMETRIC):
//   • `api_key`           — paste `sk-…` / `sk-proj-…` / `sk-svcacct-…`.
//   • `wif_admin_minted`  — one-shot OpenAI Admin-key → per-workspace
//                           project + service-account-key mint. Admin key
//                           NEVER persists; only the resulting svc-acct key
//                           lives in the vault. Enterprise federation
//                           equivalent of Anthropic WIF + Vertex WIF.
//
// `subscription` mode was DROPPED 2026-05-24 (see D65). The original spec
// scoped it as Codex device-flow OAuth bound to a ChatGPT plan, but the
// resulting OAuth tokens are NOT interchangeable with standard OpenAI API
// keys — they only authenticate against OpenAI's internal Codex backend
// (a different request envelope). Making them usable would have required
// either (a) running codex CLI inside every fleet sandbox with the
// auth.json mounted in, or (b) building a brittle translating proxy. Both
// paths add significant architectural surface for a feature that's also
// ToS-fragile and one-OpenAI-policy-change away from breaking. Dropping
// it gives us a clean symmetric three-provider model:
//   • Anthropic: api_key + wif (federation)
//   • OpenAI:    api_key + wif_admin_minted (federation-equivalent)
//   • Google:    api_key + vertex_wif (federation)
//
// `oauth` field is undefined — none of the LLM connectors use the WS4-style
// OAuth code-grant; api_key is paste; wif_admin_minted is the Admin API
// mint flow (CredentialDeriver pattern).

import { openaiActions } from '../adapters/openai/actions';
import { buildLlmConnector } from './providers';

// kind/displayName/authModes/emits come from the LLM_PROVIDERS descriptor.
export const openai = buildLlmConnector('openai', openaiActions);
