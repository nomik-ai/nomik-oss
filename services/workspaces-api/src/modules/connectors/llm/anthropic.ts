// WS-CONNECTORS-LLM — Anthropic connector (kind #4).
//
// Anthropic supports TWO auth modes via D52: `api_key` (standard
// `sk-ant-api03-…` paste) and `wif` (Workload Identity Federation —
// jwt-bearer grant against api.anthropic.com/v1/oauth/token for short-lived
// sk-ant-oat01-… tokens, enterprise federation for customers with their own
// Anthropic org).
//
// `subscription` mode is STRUCTURALLY ABSENT — the connector does NOT export
// a handler for it, so no API path can ever invoke it. This is the
// load-bearing ToS guardrail: Claude Pro/Max subscription OAuth via a
// third-party SaaS is banned + enforced (Feb 2026 ToS, Jan 9 2026
// server-side block, OpenClaw legal letters). Don't add it. The connector
// card surfaces a "Why no Claude Pro/Max?" explainer instead.
//
// `oauth` is `undefined` because Anthropic's federation isn't the OAuth 2.0
// authorization-code grant the WS4 Phase 1 generic OAuth flow handles — it's
// RFC 7523 jwt-bearer. WIF wires through a separate code path (the
// connector's `payload` for the create endpoint carries the federation rule
// config). For Phase 2 we ship only `api_key`; WIF follows in Phase 5.
//
// Emits `threshold` for the three runtime-emitted operational events
// (tos_canary_tripped, quota_exhausted, rate_limit_hit) — they route through
// WS8 fanout to the workspace owners alongside Stripe-style payment events.

import { anthropicActions } from '../adapters/anthropic/actions';
import { buildLlmConnector } from './providers';

// kind/displayName/authModes/emits come from the LLM_PROVIDERS descriptor
// (single source of truth). This file only binds the cost_card action handler.
export const anthropic = buildLlmConnector('anthropic', anthropicActions);
