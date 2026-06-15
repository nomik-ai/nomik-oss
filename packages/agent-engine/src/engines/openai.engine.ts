// OpenAI-compatible engine — the LOCAL/self-hosted hop (vLLM · Ollama · LM Studio · llama.cpp).
// Brought to ISO-PERIMETER parity with codex per the engine grand rule ([[feedback-engine-iso-
// perimeter]]): both vLLM and Ollama speak OpenAI-compatible function calling + multi-turn (verified
// 2026-05), so the local hop is NOT tool-limited and gets the SAME shared surface as every cloud
// engine — ToolRegistry + HookRegistry + recursive sub-agent + guarded session resume + the full
// agentic tool loop. It runs `makeOpenAICompatEngine` exactly like codex; the ONLY divergences are
// genuine deep limits of a local server:
//   • COST — local servers don't bill, so costUsd=0 (priced:false → mode='local' in the ledger).
//     Token VOLUME still flows through (the factory forwards `usage`) so tokens/task stays a metric.
//   • ENDPOINT — there is no default cloud URL; OPENAI_BASE_URL is required (requireBaseURL) and a
//     missing one surfaces a clear per-turn error instead of silently hitting api.openai.com.
//
// Config:
//   OPENAI_BASE_URL  — required. e.g. http://host.docker.internal:11434/v1 (Ollama) or
//                       http://localhost:8000/v1 (vLLM).
//   OPENAI_API_KEY   — optional; most local servers ignore it (falls back to 'local-no-key').
//   AGENT_MODEL      — model id (e.g. 'qwen3.6:32b', 'llama3.3:70b', 'mistral-small').

import { makeOpenAICompatEngine } from './openaiCompat';

const openaiEngine = makeOpenAICompatEngine({
  name: 'openai',
  defaultModel: 'gpt-oss-20b',
  modelEnvVar: 'AGENT_MODEL',
  priced: false, // local servers don't bill — mode='local', cost_usd=0
  baseURLEnvVar: 'OPENAI_BASE_URL',
  requireBaseURL: true,
  apiKeyFallback: 'local-no-key',
});

export default openaiEngine;
