// 🟢 APPLICATION LAYER — fleet LLM-channel resolution.
//
// Pure decision: given a workspace's provider bindings + the ModelPolicy
// result, which (apiKey, baseURL, engine, model) does a FLEET agent's LLM
// channel use? Extracted from CreateSessionUseCase so the precedence rule is
// unit-testable in isolation (no docker/vault/db).
//
// PER-AGENT resolution (keyed off the agent's ModelPolicy-resolved engine+model,
// NOT a workspace-wide rule) so different agents in one workspace can run on
// different providers:
//   • Non-claude engines (gemini/codex/openai) resolve via their OWN always-
//     injected keys (GOOGLE/OPENAI) + the engine column — the ANTHROPIC_* channel
//     is unused — so we pass policy values straight through.
//   • Claude lane (anthropic vs deepseek, both engine=claude) is decided by the
//     AGENT's model: a `deepseek-*` model routes to the DeepSeek binding (Anthropic-
//     compatible endpoint via ANTHROPIC_BASE_URL override); a `claude-*` model
//     routes to the Anthropic binding. So switching an agent back to Anthropic
//     actually takes effect even when a DeepSeek connector is also active.
//   • Workspace fallback: if the agent's chosen claude-lane provider has no key
//     but the OTHER claude-lane connector is active, route there so the fleet
//     still comes online (preserves "connect DeepSeek → default fleet online").
// The Oracle (kind='oracle', a.k.a. Oracle character) is never affected — it reads NOMIK_ORACLE_*
// from host env, never connectors — so the oracle kind always takes the policy passthrough path.

const DEEPSEEK_ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic';
const DEEPSEEK_FLEET_MODEL = 'deepseek-v4-flash';

export interface ProviderConfig {
  readonly apiKey: string;
  readonly baseURL?: string;
}

export interface FleetLlmChannel {
  /** Fills ANTHROPIC_API_KEY. */
  readonly apiKey: string;
  /** Fills ANTHROPIC_BASE_URL when non-empty (compat-endpoint override). */
  readonly baseURL: string;
  /** Fills AGENT_ENGINE for fleet sessions. */
  readonly engine: string;
  /** Fills AGENT_MODEL. */
  readonly model: string;
}

/** The agent's pinned LLM provider, resolved from its connector binding's vault
 *  config (LLM-INTEGRATION-UNIFIED per-agent pinning). When present + credentialed
 *  it wins over the claude-lane heuristics below — this is how an agent runs on
 *  any of the top-20 providers (Groq/OpenRouter/Mistral/…) or a custom endpoint,
 *  on whatever engine that provider uses. `engine`/`model` fall back to the
 *  ModelPolicy result when the binding didn't store them. */
export interface PinnedProvider {
  readonly engine?: string;
  readonly apiKey: string;
  readonly baseURL?: string;
  readonly model?: string;
}

export function resolveFleetLlmChannel(input: {
  readonly kind: 'oracle' | 'specialist';
  readonly anthropic: ProviderConfig;
  readonly deepseek: ProviderConfig;
  /** ModelPolicy-resolved defaults used when no DeepSeek override applies. */
  readonly policyModel: string;
  readonly policyEngine: string;
  /** The agent's explicitly-pinned provider (any lane), if it bound one. */
  readonly pinned?: PinnedProvider;
}): FleetLlmChannel {
  const passThrough: FleetLlmChannel = {
    apiKey: input.anthropic.apiKey,
    baseURL: input.anthropic.baseURL ?? '',
    engine: input.policyEngine,
    model: input.policyModel,
  };

  // Oracle (kind='oracle', the Oracle persona) never routes through connectors — host
  // NOMIK_ORACLE_* only.
  if (input.kind === 'oracle') return passThrough;

  // PER-AGENT PIN (any lane) wins: the agent bound a specific provider, so use
  // that binding's credential + endpoint + model, on the provider's engine. The
  // caller routes apiKey to the right env var by engine (claude→ANTHROPIC_*,
  // codex/openai→OPENAI_*, gemini→GOOGLE_*) and baseURL via the universal
  // ANTHROPIC_BASE_URL override the worker applies to every engine.
  if (input.pinned && input.pinned.apiKey) {
    return {
      apiKey: input.pinned.apiKey,
      baseURL: input.pinned.baseURL ?? '',
      engine: input.pinned.engine || input.policyEngine,
      model: input.pinned.model || input.policyModel,
    };
  }

  // Non-claude engines without a pin: the ANTHROPIC_* channel isn't the deciding
  // factor, so pass policy values through unchanged.
  if (input.policyEngine !== 'claude') {
    return passThrough;
  }

  const deepseekChannel = (model: string): FleetLlmChannel => ({
    apiKey: input.deepseek.apiKey,
    baseURL: input.deepseek.baseURL ?? DEEPSEEK_ANTHROPIC_BASE_URL,
    engine: 'claude',
    model,
  });

  // Claude lane — pick the connector matching the AGENT's model.
  const wantsDeepseek = /^deepseek/i.test(input.policyModel);
  if (wantsDeepseek && input.deepseek.apiKey) return deepseekChannel(input.policyModel);
  if (input.anthropic.apiKey) return passThrough;
  // Workspace fallback: agent didn't pick DeepSeek, but DeepSeek is the only
  // active claude-lane connector → route there so the fleet comes online. Adopt
  // a deepseek model (the compat endpoint would server-alias a claude-* model
  // anyway) so cost attribution stays correct.
  if (input.deepseek.apiKey) return deepseekChannel(wantsDeepseek ? input.policyModel : DEEPSEEK_FLEET_MODEL);
  // No claude-lane credential at all → empty (engine fails loud at call time).
  return passThrough;
}
