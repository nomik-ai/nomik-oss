// Codex engine — cloud OpenAI (gpt-5-codex) on the shared OpenAI-chat-completions loop. Per the
// iso-perimeter grand rule ([[feedback-engine-iso-perimeter]]) codex + openai are the SAME engine
// behaviorally; they share `makeOpenAICompatEngine` and differ ONLY in config. codex is the cloud,
// metered path (priced); openai is the local/self-hosted hop (cost 0). The prior @openai/codex-sdk
// wrapper (which spawned the @openai/codex CLI binary) is gone from the deps + the sandbox image.
//
// The loop body, helpers, and the OpenSessionOpts shape live in ./openaiCompat — see that file.

import { makeOpenAICompatEngine } from './openaiCompat';

const codexEngine = makeOpenAICompatEngine({
  name: 'codex',
  defaultModel: 'gpt-5-codex',
  priced: true,
});

export default codexEngine;
// Re-exported for the Layer A helper tests + any callers that imported these from codex.engine.
export { mapFinishReason, toOpenAITools, trimTrailingToolCalls } from './openaiCompat';
