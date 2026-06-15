// 🔵 DOMAIN - Model → context-window size (max input tokens) lookup.
//
// Mirrors agent-runtime/agent-worker/src/resilience/compaction.ts WINDOWS — kept in sync by hand.
// Both lists MUST be edited together (if you change one, change the other) so the compaction
// trigger (worker) and the operator "free space" view (here) agree on what the cap is.
//
// Lookup is first-match substring on the lowercased model id, so MORE-SPECIFIC needles come
// first (e.g. 'sonnet-4-6' must precede 'sonnet'; 'grok-4' must precede 'grok'). Conservative
// floor: unknown models → 128k (smaller windows over-trigger compaction rather than overflow).

const WINDOWS: ReadonlyArray<readonly [string, number]> = [
  // Anthropic
  ['haiku', 200_000],
  ['sonnet-4-6', 1_000_000],
  ['sonnet', 200_000],
  ['opus', 1_000_000],
  // Google
  ['gemini', 1_000_000],
  // OpenAI
  ['gpt-5', 400_000],
  ['gpt-4', 128_000],
  ['o3', 200_000],
  ['o4', 200_000],
  ['codex', 400_000],
  // DeepSeek — v4-flash is a 1.048M-context model (measured); MUST precede the generic
  // 'deepseek-v4' needle (first-match wins). Mirror of resilience/compaction.ts WINDOWS.
  ['deepseek-v4-flash', 1_000_000],
  ['deepseek-v4', 128_000],
  ['deepseek-r1', 128_000],
  ['deepseek-v3', 128_000],
  ['deepseek', 128_000],
  // Moonshot Kimi
  ['kimi', 200_000],
  // xAI
  ['grok-4', 256_000],
  ['grok', 128_000],
  // Mistral
  ['codestral', 32_000],
  ['mixtral', 64_000],
  ['mistral-large', 128_000],
  ['mistral', 32_000],
  // Alibaba Qwen
  ['qwen', 128_000],
  // Meta Llama
  ['llama-3', 128_000],
  ['llama', 8_000],
  // Cohere
  ['command-r', 128_000],
  // Zhipu GLM
  ['glm-4', 128_000],
  // Microsoft Phi
  ['phi-3', 128_000],
  // Google Gemma
  ['gemma', 8_000],
];

export function windowForModel(model: string | undefined): number {
  const m = (model || '').toLowerCase();
  for (const [needle, win] of WINDOWS) if (m.includes(needle)) return win;
  return 128_000;
}
