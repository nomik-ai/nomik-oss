// DeepSeek connector (LLM kind).
//
// DeepSeek exposes an Anthropic-compatible endpoint at
// https://api.deepseek.com/anthropic, so it needs NO new agent engine — the
// existing `claude` engine just points its baseURL there. This connector is
// therefore a thin credential holder: `api_key` only. The fixed baseURL is
// injected by ConnectorsController on create (users never type it), and on
// activate runtime-api auto-routes the workspace's FLEET agents to DeepSeek
// (claude engine + ANTHROPIC_BASE_URL override + AGENT_MODEL=deepseek-v4-flash).
//
// `wif`-style federation isn't offered (DeepSeek has no equivalent). Emits
// `threshold` for the same operational events as the other LLM connectors.

import { deepseekActions } from '../adapters/deepseek/actions';
import { buildLlmConnector } from './providers';

// kind/displayName/authModes/emits + the fixed Anthropic-compat baseURL come
// from the LLM_PROVIDERS descriptor. cost_card aggregates by model prefix.
export const deepseek = buildLlmConnector('deepseek', deepseekActions);
